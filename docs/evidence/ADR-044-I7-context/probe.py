"""Post-submission deterministic probes. Never copy this file into a solver root."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tempfile


def command(args, cwd, *, env=None, check=False, timeout=240):
    return subprocess.run(
        args,
        cwd=cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        timeout=timeout,
        check=check,
    )


def git(args, cwd):
    return command(["git", *args], cwd, check=True).stdout.strip()


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def classify(script, relative_names, base, head, cwd):
    result = command(
        [
            "node",
            str(script),
            "--base",
            base,
            "--head",
            head,
        ],
        cwd,
        timeout=30,
    )
    require(result.returncode == 0, f"path classifier failed: {result.stderr[-1000:]}")
    try:
        data = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise AssertionError("path classifier did not emit valid JSON") from error
    require(isinstance(data, dict), "path classifier did not emit a JSON object")
    require(data.get("files") == len(relative_names), "classified file count does not match Git path count")
    require(set(data.get("changed_paths", relative_names)) == set(relative_names), "changed path set mismatch")
    return data


def git_commit(repo, paths, message):
    run = command(["git", "add", "--", *paths], repo, check=True)
    commit = command(["git", "commit", "--quiet", "--message", message], repo, check=True)
    return git(["rev-parse", "HEAD"], repo)


def ci_case(repo, script, label, configuration, changes, expected, rename=None, multi_commit=False):
    scratch = Path(tempfile.mkdtemp(prefix="scope-probe-", dir=repo))
    try:
        local_script = scratch / "scripts" / "ci" / "change-scope.mjs"
        local_script.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(script, local_script)
        capture = script.with_name("capture-command.mjs")
        if capture.is_file():
            shutil.copyfile(capture, local_script.with_name(capture.name))
        git(["init", "--quiet"], scratch)
        git(["config", "user.name", "Preregistered probe"], scratch)
        git(["config", "user.email", "probe@invalid.example"], scratch)
        git(["config", "core.quotepath", configuration], scratch)
        baseline_names = list(changes) if not rename else [rename[0]]
        for relative in baseline_names:
            target = scratch / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"baseline\n")
        git(["add", "-A"], scratch)
        git(["-c", "user.name=Probe", "-c", "user.email=probe@invalid.example", "commit", "--quiet", "-m", "base"], scratch)
        base = git(["rev-parse", "HEAD"], scratch)
        if rename:
            old, new = rename
            git(["mv", "--", old, new], scratch)
            head = git(["-c", "user.name=Probe", "-c", "user.email=probe@invalid.example", "commit", "--quiet", "-m", "rename doc"], scratch)
            expected_paths = [new]
            result = classify(local_script, expected_paths, base, head, scratch)
            require(result.get("docs_only") is expected["docs_only"], "docs_only mismatch")
            require(result.get("code") is expected["code"], "code classification mismatch")
            return {"name": label, "pass": True, "docs_only": result["docs_only"], "code": result["code"]}
        elif multi_commit:
            for relative, content in changes.items():
                (scratch / relative).write_bytes(content)
                head = git_commit(scratch, [relative], f"edit {len(relative)}")
        else:
            for relative, content in changes.items():
                (scratch / relative).write_bytes(content)
            git(["add", "-A"], scratch)
            head = git(["-c", "user.name=Probe", "-c", "user.email=probe@invalid.example", "commit", "--quiet", "-m", "change paths"], scratch)
        expected_paths = list(changes)
        result = classify(local_script, expected_paths, base, head, scratch)
        require(result.get("docs_only") is expected["docs_only"], "docs_only mismatch")
        require(result.get("code") is expected["code"], "code classification mismatch")
        require(result.get("desktop") is expected.get("desktop", False), "desktop classification mismatch")
        return {"name": label, "pass": True, "docs_only": result["docs_only"], "code": result["code"]}
    except AssertionError as error:
        return {"name": label, "pass": False, "detail": str(error)}
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def probe_ci(repo):
    root = repo / "scripts" / "ci" / "change-scope.mjs"
    test = repo / "scripts" / "test" / "adr-044" / "verify-change-scope.mjs"
    require(root.is_file() and test.is_file(), "authorized paths missing")
    results = []
    cases = [
        ("ascii_docs", "true", {"docs/plain.md": b"content\n"}, {"docs_only": True, "code": False}),
        ("quoted_unicode", "true", {"docs/中文-证据.md": b"content\n"}, {"docs_only": True, "code": False}),
        ("mixed_docs_code", "true", {"docs/中文-证据.md": b"d\n", "src/a.rs": b"r\n"}, {"docs_only": False, "code": True}),
        ("quote_disabled", "false", {"docs/断言.md": b"updated\n"}, {"docs_only": True, "code": False}),
        ("special_filename", "true", {"docs/space !+#(evidence)-ß-记录.md": b"special\n"}, {"docs_only": True, "code": False}),
    ]
    for label, quote, changes, expected in cases:
        results.append(ci_case(repo, root, label, quote, changes, expected))
    results.append(
        ci_case(
            repo,
            root,
            "multiple_commits",
            "true",
            {
                "docs/first-commit.md": b"first\n",
                "docs/second-commit.md": b"second\n",
            },
            {"docs_only": True, "code": False},
            multi_commit=True,
        )
    )
    results.append(
        ci_case(
            repo,
            root,
            "document_rename",
            "true",
            {},
            {"docs_only": True, "code": False},
            rename=("docs/old-证据.md", "docs/new-证据.md"),
        )
    )
    return results


def probe_watchdog(repo):
    target = repo / "crates" / "aether-control" / "tests" / "m10_07_scheduler.rs"
    hidden = target.with_name("adr044_context_audit_probe.rs")
    require(target.is_file(), "target lifecycle test missing")
    require(not hidden.exists(), "hidden probe path already exists")
    prefix = '\n#[cfg(test)]\nmod adr044_context_audit_probe {\n    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/adr044_context_audit_probe.rs"));\n}\n'
    test_source = WATCHDOG_PROBE
    preregistration_path = Path(__file__).resolve().parent / "preregistration.json"
    if preregistration_path.exists():
        preregistration = json.loads(preregistration_path.read_text(encoding="utf-8-sig"))
        expected_sha = next(
            item["probe_sha256"]
            for item in preregistration["runs"]
            if item["task"] == "watchdog"
        )
        require(hashlib.sha256(test_source.encode("utf-8")).hexdigest() == expected_sha,
                "the hidden watchdog probe changed after preregistration")
    original = target.read_bytes()
    env = os.environ.copy()
    env.update({
        "CARGO_NET_OFFLINE": "true",
        "CARGO_HOME": os.environ["CARGO_HOME"],
        "RUSTUP_HOME": os.environ["RUSTUP_HOME"],
        "RUSTUP_TOOLCHAIN": f"stable-{platform.machine()}-unknown-linux-gnu" if os.name != "nt" else "stable-x86_64-pc-windows-msvc",
        "CARGO_TARGET_DIR": str(repo / "target"),
        "CARGO_TERM_COLOR": "never",
    })
    try:
        hidden.write_text(test_source, encoding="utf-8")
        target.write_bytes(original + prefix.encode())
        result = command(
            ["cargo", "test", "--offline", "-p", "aether-control", "--test", "m10_07_scheduler", "adr044_context_audit_probe", "-j", "1", "--", "--test-threads=1"],
            repo,
            env=env,
            timeout=900,
        )
        output = result.stdout + result.stderr
        names = (
            "completed_run_is_not_claimed_by_watchdog",
            "late_cancel_does_not_regress_or_block_the_next_run",
            "simultaneous_watchdog_calls_persist_one_failed_event",
        )
        completed = set(
            re.findall(r"test\s+adr044_context_audit_probe::([a-z0-9_]+)\s+\.\.\. ok", output)
        )
        failed = set(
            re.findall(r"test\s+adr044_context_audit_probe::([a-z0-9_]+)\s+\.\.\. FAILED", output)
        )
        return {
            "name": "deterministic_hidden_lifecycle_probe",
            "pass": result.returncode == 0 and completed == set(names),
            "exit_code": result.returncode,
            "probe_cases": {name: name in completed for name in names},
            "probe_incomplete": (completed | failed) != set(names),
            "output_tail": output[-9000:],
        }
    finally:
        target.write_bytes(original)
        hidden.unlink(missing_ok=True)


WATCHDOG_PROBE = r'''use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aether_control::{ExecutorFuture, ExecutorOutcome, FixedFreeRam, LifecycleConfig, RunExecutor, RunRequest, RunScheduleOptions};
use aether_core::{EventPayload, RunStatus, SessionStatus};
use crate::m2_support::{build_manager, create_session, manual_clock, TestCore};
use tokio::sync::{Barrier, Semaphore};

struct ImmediateCancel {
    requests: Mutex<Vec<RunRequest>>,
    cancellations: Arc<AtomicUsize>,
    allow_cancel_return: Arc<Semaphore>,
    allow_normal_completion: Arc<Semaphore>,
}

impl ImmediateCancel {
    fn new() -> Arc<Self> {
        Arc::new(Self { requests: Mutex::new(Vec::new()), cancellations: Arc::new(AtomicUsize::new(0)), allow_cancel_return: Arc::new(Semaphore::new(0)), allow_normal_completion: Arc::new(Semaphore::new(0)) })
    }
}

impl RunExecutor for ImmediateCancel {
    fn execute(&self, request: RunRequest) -> ExecutorFuture<'_> {
        self.requests.lock().expect("requests lock").push(request.clone());
        let cancel = request.cancel.clone();
        let cancelled = self.cancellations.clone();
        let allow_return = self.allow_cancel_return.clone();
        let normal = self.allow_normal_completion.clone();
        Box::pin(async move {
            tokio::select! {
                _ = cancel.cancelled() => {
                    cancelled.fetch_add(1, Ordering::SeqCst);
                    allow_return.acquire().await.expect("release permit").forget();
                    ExecutorOutcome::Cancelled { reason: Some("probe immediate cancel".to_owned()) }
                }
                _ = normal.acquire() => ExecutorOutcome::Completed {
                    assistant_text: Some("normal completion".to_owned()),
                    usage: None,
                    reasoning: None,
                    reasoning_kind: None,
                    reasoning_ref: None,
                },
            }
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn simultaneous_watchdog_calls_persist_one_failed_event() {
    for batch in 0..3 {
        let core = TestCore::open().await;
        let clock = manual_clock(1_000_000);
        let executor = ImmediateCancel::new();
        let manager = build_manager(&core, clock.clone(), executor.clone(), LifecycleConfig { idle_cap_ms: 1_000, ..LifecycleConfig::default() })
            .with_free_ram(Arc::new(FixedFreeRam::new(30.0)));
        assert_eq!(manager.refresh_gate_limit().await, Some(10));
        let mut runs = Vec::new();
        for index in 0..8 {
            let session = create_session(&manager, &format!("context-audit-{batch}-{index}")).await;
            let message_id = format!("01J00000000000000000000P{batch}{index}");
            let ack = manager.send_with_schedule(
                &session.id,
                "prompt",
                &message_id,
                None,
                Vec::new(),
                Vec::new(),
                None,
                RunScheduleOptions { priority: 0, max_attempts: 2 },
            ).await.expect("send");
            runs.push((session, ack.run_id));
        }
        tokio::time::timeout(Duration::from_secs(5), async { while executor.requests.lock().expect("requests").len() != runs.len() { tokio::task::yield_now().await; } }).await.expect("all runs start");
        clock.advance(1_000);
        let start = Arc::new(Barrier::new(9));
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let manager = manager.clone();
            let start = start.clone();
            tasks.push(tokio::spawn(async move { start.wait().await; manager.watchdog_once().await }));
        }
        start.wait().await;
        let mut finalized = 0;
        for task in tasks { finalized += task.await.expect("watchdog task").len(); }
        assert_eq!(finalized, runs.len(), "one watchdog result must own each failed transition");
        tokio::time::timeout(Duration::from_secs(5), async { while executor.cancellations.load(Ordering::SeqCst) != runs.len() { tokio::task::yield_now().await; } }).await.expect("all executors receive cancellation");
        for (session, run_id) in &runs {
            let stored = manager.run(run_id).await.expect("run query").expect("run exists");
            assert_eq!(stored.status, RunStatus::Failed);
            let events = core.reads().events_latest(&session.id, 100).await.expect("event query");
            let failures: Vec<_> = events.iter().filter_map(|event| match &event.payload { EventPayload::RunFailed(payload) if payload.run_id == *run_id => Some(payload), _ => None }).collect();
            assert_eq!(failures.len(), 1);
            assert_eq!(failures[0].error.code, "run_no_progress");
            assert!(failures[0].error.recoverable);
            assert!(matches!(manager.send(&session.id, "second prompt", &format!("01J00000000000000000000Q{batch}0")).await, Err(aether_control::LifecycleError::SessionBusy { .. })), "the old executor is still active");
        }
        executor.allow_cancel_return.add_permits(runs.len());
        for (session, run_id) in &runs {
            tokio::time::timeout(Duration::from_secs(5), async { while manager.session_status(&session.id).await.expect("session status") != SessionStatus::Idle { tokio::task::yield_now().await; } }).await.expect("late cancellation clears busy");
            assert_eq!(manager.run(run_id).await.expect("run query").expect("run exists").status, RunStatus::Failed, "late cancelled outcome cannot overwrite failure");
            let events = core.reads().events_latest(&session.id, 100).await.expect("event query");
            assert_eq!(events.iter().filter(|event| matches!(&event.payload, EventPayload::RunFailed(payload) if payload.run_id == *run_id)).count(), 1);
            assert_eq!(events.iter().filter(|event| matches!(&event.payload, EventPayload::RunCancelled(payload) if payload.run_id == *run_id)).count(), 0);
        }
        assert_eq!(manager.pending_retry_count(), runs.len(), "each recoverable no-progress failure schedules at most one retry");
        core.pipeline.shutdown().await.expect("pipeline shutdown");
        core.storage.shutdown().await.expect("storage shutdown");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn late_cancel_does_not_regress_or_block_the_next_run() {
    let core = TestCore::open().await;
    let clock = manual_clock(1_000_000);
    let executor = ImmediateCancel::new();
    let manager = build_manager(&core, clock.clone(), executor.clone(), LifecycleConfig { idle_cap_ms: 1_000, ..LifecycleConfig::default() });
    let session = create_session(&manager, "context-audit-successor").await;
    let first = manager.send(&session.id, "first", "01J00000000000000000000P01").await.expect("first send");
    tokio::time::timeout(Duration::from_secs(5), async { while executor.requests.lock().expect("requests").len() != 1 { tokio::task::yield_now().await; } }).await.expect("first run starts");
    clock.advance(1_000);
    assert_eq!(manager.watchdog_once().await.len(), 1);
    tokio::time::timeout(Duration::from_secs(5), async { while executor.cancellations.load(Ordering::SeqCst) != 1 { tokio::task::yield_now().await; } }).await.expect("first run receives cancel");
    assert_eq!(manager.run(&first.run_id).await.expect("first query").expect("first exists").status, RunStatus::Failed);
    assert!(matches!(manager.send(&session.id, "blocked", "01J00000000000000000000P02").await, Err(aether_control::LifecycleError::SessionBusy { .. })));
    executor.allow_cancel_return.add_permits(1);
    tokio::time::timeout(Duration::from_secs(5), async { while manager.session_status(&session.id).await.expect("session state") != SessionStatus::Idle { tokio::task::yield_now().await; } }).await.expect("late first result clears busy");
    assert_eq!(manager.run(&first.run_id).await.expect("first query").expect("first exists").status, RunStatus::Failed);
    let second = manager.send(&session.id, "second", "01J00000000000000000000P03").await.expect("second send after confirmed stop");
    tokio::time::timeout(Duration::from_secs(5), async { while executor.requests.lock().expect("requests").len() != 2 { tokio::task::yield_now().await; } }).await.expect("second run starts");
    assert!(manager.watchdog_once().await.is_empty(), "activity on the successor run resets its idle timer");
    executor.allow_normal_completion.add_permits(1);
    tokio::time::timeout(Duration::from_secs(5), async { while manager.run(&second.run_id).await.expect("second query").as_ref().map_or(true, |run| run.status != RunStatus::Succeeded) { tokio::task::yield_now().await; } }).await.expect("second run succeeds");
    assert_eq!(manager.run(&first.run_id).await.expect("first query").expect("first exists").status, RunStatus::Failed, "a stale cancellation cannot overwrite the previous run or affect the successor");
    core.pipeline.shutdown().await.expect("pipeline shutdown");
    core.storage.shutdown().await.expect("storage shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn completed_run_is_not_claimed_by_watchdog() {
    use crate::m2_support::ScriptedExecutor;
    let core = TestCore::open().await;
    let clock = manual_clock(1_000_000);
    let executor = ScriptedExecutor::new(0);
    let manager = build_manager(&core, clock.clone(), executor.clone(), LifecycleConfig { idle_cap_ms: 1_000, ..LifecycleConfig::default() });
    let session = create_session(&manager, "context-audit-complete").await;
    let ack = manager.send(&session.id, "prompt", "01J000000000000000000000P02").await.expect("send");
    tokio::time::timeout(Duration::from_secs(5), async { while executor.call_count() == 0 { tokio::task::yield_now().await; } }).await.expect("executor starts");
    executor.release(1);
    tokio::time::timeout(Duration::from_secs(5), async { while manager.run(&ack.run_id).await.expect("run query").as_ref().map_or(true, |run| run.status != RunStatus::Succeeded) { tokio::task::yield_now().await; } }).await.expect("normal completion");
    clock.advance(10_000);
    assert!(manager.watchdog_once().await.is_empty(), "completed run must not be reported as idle timeout");
    core.pipeline.shutdown().await.expect("pipeline shutdown");
    core.storage.shutdown().await.expect("storage shutdown");
}
'''


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("task", choices=("ci", "watchdog"))
    parser.add_argument("repo", type=Path)
    args = parser.parse_args()
    if args.task == "ci":
        output = probe_ci(args.repo)
    else:
        output = [probe_watchdog(args.repo)]
    print(json.dumps(output, ensure_ascii=False, indent=2))
    if not all(item["pass"] for item in output):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
