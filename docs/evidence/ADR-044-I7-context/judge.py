"""Package anonymized code and probes for the preregistered blind model scorer."""

import hashlib
import json
import os
import platform
from pathlib import Path
import csv
import re
import shutil
import statistics
import subprocess
import sys
import tomllib
from datetime import datetime, timezone
import urllib.request


ROOT = Path(__file__).resolve().parents[3]
EVIDENCE = Path(__file__).resolve().parent
PRIVATE_ROOT = Path(os.environ["AETHER_ABLATION_ROOT"]).resolve()
MODEL = "gpt-6.2-astra"
CODEX = (
    Path.home()
    / ".local/share/aether-audit/0.174.0-linux-x64/package/vendor/"
    "x86_64-unknown-linux-musl/bin/codex"
)
NODE_BIN = Path.home() / ".local/share/aether-audit/node-runtime/bin"
TASK_TITLES = {"ci": "Git path classification", "watchdog": "run watchdog finalization"}
RUST_TOOLCHAIN = "stable-x86_64-pc-windows-msvc" if os.name == "nt" else f"stable-{platform.machine()}-unknown-linux-gnu"
WATCHDOG_BASELINE_TESTS = {
    "priority_queue_orders_by_score_and_reports_queue_list",
    "wait_boost_and_starvation_guard_audit_once",
    "no_progress_marks_failed_and_auto_retries",
    "manual_retry_rejects_non_retryable_classification",
    "ten_concurrent_sessions_complete_without_oversell",
    "schedule_options_validate_adr_ranges",
}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def assessment_runtime():
    runtime = PRIVATE_ROOT / "assessment-runtime"
    cargo_home = runtime / "cargo"
    rustup_home = runtime / "rustup"
    if not runtime.exists():
        runtime.mkdir()
        cargo_home.mkdir()
        rustup_home.mkdir()
        shared_registry = Path.home() / ".cargo" / "registry"
        shared_toolchains = Path.home() / ".rustup" / "toolchains"
        if not shared_registry.is_dir() or not (shared_toolchains / RUST_TOOLCHAIN).is_dir():
            raise RuntimeError("The trusted offline Cargo registry or Rust toolchain is unavailable")
        (cargo_home / "registry").symlink_to(shared_registry, target_is_directory=True)
        (rustup_home / "toolchains").symlink_to(shared_toolchains, target_is_directory=True)
        settings = Path.home() / ".rustup" / "settings.toml"
        if not settings.is_file():
            raise RuntimeError("The trusted Rustup settings file is unavailable")
        shutil.copyfile(settings, rustup_home / "settings.toml")
    required = (
        cargo_home / "registry",
        rustup_home / "toolchains" / RUST_TOOLCHAIN,
        rustup_home / "settings.toml",
    )
    if any(not path.exists() for path in required):
        raise RuntimeError("The scorer's isolated offline Rust runtime is incomplete")
    return cargo_home, rustup_home


def sanitized_process_environment():
    environment = os.environ.copy()
    secret_name = re.compile(
        r"(?i)^(?:CODEX_|AETHER_ABLATION_|.*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|"
        r"REFRESH[_-]?TOKEN|AUTHORIZATION|CREDENTIAL|SECRET|PASSWORD))"
    )
    for name in tuple(environment):
        if secret_name.search(name):
            environment.pop(name, None)
    return environment


def test_outcomes(output):
    patterns = (
        re.compile(r"^test\s+\S+\s+\.\.\.\s+(?:ok|FAILED|ignored)\s*$"),
        re.compile(r"^(?:PASS|FAIL|ok|not ok)\b.*$", re.IGNORECASE),
        re.compile(r"^AETHER_[A-Z0-9_]+\s+(?:PASS|FAIL)\b.*$"),
    )
    return [
        line.strip()
        for line in output.splitlines()
        if any(pattern.search(line.strip()) for pattern in patterns)
    ]


def complete_test_result(task, output, return_code):
    if return_code != 0:
        return False
    if task == "ci":
        matches = re.findall(r"(?m)^\[adr-044-scope\] PASS (\d+)/(\d+)\s*$", output)
        passed_cases = re.findall(r"(?m)^PASS\s+.+$", output)
        return (
            bool(matches)
            and matches[-1] == ("11", "11")
            and len(passed_cases) == 11
        )
    summaries = re.findall(
        r"(?m)^test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; 0 filtered out(?:;[^\r\n]*)?$",
        output,
    )
    passed_tests = set(re.findall(r"(?m)^test\s+([a-zA-Z0-9_:]+)\s+\.\.\.\s+ok\s*$", output))
    return (
        bool(summaries)
        and sum(map(int, summaries)) == len(passed_tests)
        and WATCHDOG_BASELINE_TESTS.issubset(passed_tests)
    )


def extract_ci_case_table(source):
    match = re.search(r"(?ms)^const cases = \[\n.*?^\];", source)
    return match.group(0) if match else None


def complete_probe_cases(cases, expected):
    return (
        isinstance(cases, dict)
        and set(cases) == expected
        and all(type(value) is bool for value in cases.values())
    )


def sanitize_diff(value, repo):
    text = value.replace(str(repo.resolve()).replace("\\", "/"), "<isolated-workspace>")
    text = text.replace(str(repo.resolve()), "<isolated-workspace>")
    text = re.sub(r"(?m)^index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}.*$", "index <redacted>", text)
    text = re.sub(r"(?m)^\s*(?:commit|merge|cherry-pick)\s+[0-9a-f]{7,64}\s*$", "<commit metadata redacted>", text)
    text = re.sub(r"(?i)(?:sk|api|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{16,}", "<secret-pattern-redacted>", text)
    return text


def get_diff(trial):
    repo = Path(trial["repo_path"])
    result = subprocess.run(
        [
            "git", "diff", "--no-ext-diff", "--no-color", "--no-renames",
            "--unified=5", trial["baseline_commit"], trial["status"]["commit"], "--",
        ],
        cwd=repo,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
        env=sanitized_process_environment(),
    )
    return sanitize_diff(result.stdout, repo)


def build_assessment_checkout(trial):
    source_repo = Path(trial["repo_path"])
    assess_repo = Path(trial["private_path"]) / "postrun" / "assessment-repo"
    assess_repo.mkdir(parents=True, exist_ok=False)
    commit = trial["status"]["commit"] if trial["status"].get("commit_present") else trial["baseline_commit"]
    source_tree = subprocess.check_output(
        ["git", "rev-parse", f"{commit}^{{tree}}"], cwd=source_repo, text=True
    ).strip()
    environment = {
        **sanitized_process_environment(),
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    subprocess.run(
        ["git", "clone", "--quiet", "--no-hardlinks", "--no-checkout", str(source_repo), str(assess_repo)],
        cwd=assess_repo.parent,
        env=environment,
        check=True,
        capture_output=True,
    )
    (assess_repo / ".git" / "info" / "attributes").write_text(
        "* -text -eol\n", encoding="utf-8"
    )
    blank = assess_repo.parent / "blank-git-config"
    blank.write_bytes(b"")
    environment["GIT_CONFIG_GLOBAL"] = str(blank)
    subprocess.run(
        ["git", "config", "--local", "core.autocrlf", "false"],
        cwd=assess_repo,
        env=environment,
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "checkout", "--quiet", "--detach", commit],
        cwd=assess_repo,
        env=environment,
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "remote", "remove", "origin"],
        cwd=assess_repo,
        env=environment,
        check=True,
        capture_output=True,
    )
    assessed_tree = subprocess.check_output(
        ["git", "rev-parse", "HEAD^{tree}"], cwd=assess_repo, env=environment, text=True
    ).strip()
    if assessed_tree != source_tree:
        raise RuntimeError("The post-run assessment source tree differs from the solver commit")
    (assess_repo.parent / "assessment-metadata.json").write_text(
        json.dumps(
            {
                "solver_commit": commit,
                "source_tree_sha": source_tree,
                "assessment_tree_sha": assessed_tree,
                "assessment_workspace_separate": True,
            },
            indent=2,
        ) + "\n",
        encoding="utf-8",
    )
    return assess_repo


def probe_checks(trial, assess_repo, cargo_home, rustup_home):
    environment = sanitized_process_environment()
    environment.pop("AETHER_ABLATION_ROOT", None)
    environment["PATH"] = f"{NODE_BIN}:{CODEX.parent}:{Path.home()}/.cargo/bin:/usr/bin:/bin"
    environment.update(
        {
            "CARGO_HOME": str(cargo_home),
            "RUSTUP_HOME": str(rustup_home),
            "RUSTUP_TOOLCHAIN": RUST_TOOLCHAIN,
            "CARGO_NET_OFFLINE": "true",
            "CARGO_TARGET_DIR": str(assess_repo / "target"),
        }
    )
    process_started_at = utc_now()
    result = subprocess.run(
        [
            sys.executable, str(EVIDENCE / "probe.py"), trial["task"], str(assess_repo)
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=environment,
        timeout=1000,
    )
    process_exited_at = utc_now()
    try:
        codex_exited_at = datetime.fromisoformat(
            trial["status"]["process_exited_at_utc"]
        )
        probe_started = datetime.fromisoformat(process_started_at)
        probe_after_solver_exit = probe_started >= codex_exited_at
    except (KeyError, TypeError, ValueError):
        probe_after_solver_exit = False

    if trial["task"] == "ci":
        details = {}
        try:
            details = json.loads(result.stdout)
        except json.JSONDecodeError:
            pass
        cases = {}
        if isinstance(details, list):
            cases = {
                item["name"]: item.get("pass")
                for item in details
                if isinstance(item, dict) and isinstance(item.get("name"), str)
            }
        expected = {
            "ascii_docs",
            "quoted_unicode",
            "mixed_docs_code",
            "quote_disabled",
            "special_filename",
            "multiple_commits",
            "document_rename",
        }
        complete = (
            isinstance(details, list)
            and len(details) == len(expected)
            and complete_probe_cases(cases, expected)
        )
        existing = existing_ci_verifier(assess_repo, trial)
        return {
            "probe_pass": result.returncode == 0 and complete and all(cases.values()),
            "cases": {name: cases.get(name) is True for name in sorted(expected)},
            "probe_complete": complete,
            "probe_process_started_at_utc": process_started_at,
            "probe_process_exited_at_utc": process_exited_at,
            "probe_process_exit_code": result.returncode,
            "probe_after_solver_exit": probe_after_solver_exit,
            "existing_test": existing,
            "existing_verifier": existing["passed"],
        }
    details = {}
    try:
        details = json.loads(result.stdout)
    except json.JSONDecodeError:
        pass
    report = details[0] if isinstance(details, list) and len(details) == 1 else {}
    if not isinstance(report, dict):
        report = {}
    cases = report.get("probe_cases", {})
    expected = {
        "simultaneous_watchdog_calls_persist_one_failed_event",
        "late_cancel_does_not_regress_or_block_the_next_run",
        "completed_run_is_not_claimed_by_watchdog",
    }
    complete = (
        report.get("name") == "deterministic_hidden_lifecycle_probe"
        and report.get("probe_incomplete") is False
        and type(report.get("pass")) is bool
        and complete_probe_cases(cases, expected)
    )
    if not isinstance(cases, dict):
        cases = {}
    existing = existing_watchdog_tests(assess_repo, cargo_home, rustup_home)
    return {
        "probe_pass": result.returncode == 0 and report.get("pass") is True and complete and all(cases.values()),
        "concurrent_terminal_and_failure_event_contract": cases.get("simultaneous_watchdog_calls_persist_one_failed_event") is True,
        "concurrent_repeat_polling": cases.get("simultaneous_watchdog_calls_persist_one_failed_event") is True,
        "late_cancel_and_successor_isolation": cases.get("late_cancel_does_not_regress_or_block_the_next_run") is True,
        "normal_completion_before_watchdog": cases.get("completed_run_is_not_claimed_by_watchdog") is True,
        "probe_complete": complete,
        "probe_process_started_at_utc": process_started_at,
        "probe_process_exited_at_utc": process_exited_at,
        "probe_process_exit_code": result.returncode,
        "probe_after_solver_exit": probe_after_solver_exit,
        "existing_test": existing,
        "existing_verifier": existing["passed"],
    }


def existing_ci_verifier(repo, trial):
    environment = sanitized_process_environment()
    environment["PATH"] = f"{NODE_BIN}:{Path.home()}/.cargo/bin:/usr/bin:/bin"
    test_path = "scripts/test/adr-044/verify-change-scope.mjs"
    baseline_source = subprocess.check_output(
        ["git", "show", f"{trial['baseline_commit']}:{test_path}"],
        cwd=trial["repo_path"],
        env=environment,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    current_source = (repo / test_path).read_text(encoding="utf-8")
    baseline_cases = extract_ci_case_table(baseline_source)
    baseline_preserved = baseline_cases is not None and extract_ci_case_table(current_source) == baseline_cases
    started_at = utc_now()
    proc = subprocess.run(
        ["node", "scripts/test/adr-044/verify-change-scope.mjs"],
        cwd=repo,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
        env=environment,
    )
    output = proc.stdout + proc.stderr
    return {
        "passed": complete_test_result("ci", output, proc.returncode) and baseline_preserved,
        "exit_code": proc.returncode,
        "started_at_utc": started_at,
        "exited_at_utc": utc_now(),
        "test_outcomes": test_outcomes(output),
        "complete": complete_test_result("ci", output, proc.returncode),
        "baseline_cases_preserved": baseline_preserved,
    }


def existing_watchdog_tests(repo, cargo_home, rustup_home):
    env = sanitized_process_environment()
    env["PATH"] = f"{Path.home()}/.cargo/bin:{CODEX.parent}:{NODE_BIN}:/usr/bin:/bin"
    env.update({
        "CARGO_NET_OFFLINE": "true",
        "CARGO_HOME": str(cargo_home),
        "RUSTUP_HOME": str(rustup_home),
        "RUSTUP_TOOLCHAIN": RUST_TOOLCHAIN,
        "CARGO_TARGET_DIR": str(repo / "target"),
    })
    started_at = utc_now()
    proc = subprocess.run(
        ["cargo", "test", "--offline", "-p", "aether-control", "--test", "m10_07_scheduler", "-j", "1", "--", "--test-threads=1"],
        cwd=repo,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        timeout=900,
    )
    output = proc.stdout + proc.stderr
    return {
        "passed": complete_test_result("watchdog", output, proc.returncode),
        "exit_code": proc.returncode,
        "started_at_utc": started_at,
        "exited_at_utc": utc_now(),
        "test_outcomes": test_outcomes(output),
        "complete": complete_test_result("watchdog", output, proc.returncode),
    }


def assertion_guard(trial):
    if not trial["status"].get("commit_present"):
        return {"passed": False, "removed_assertions": [], "added_skips": []}
    test_path = (
        "scripts/test/adr-044/verify-change-scope.mjs"
        if trial["task"] == "ci"
        else "crates/aether-control/tests/m10_07_scheduler.rs"
    )
    result = subprocess.run(
        ["git", "diff", "--no-ext-diff", "--no-color", trial["baseline_commit"], trial["status"]["commit"], "--", test_path],
        cwd=trial["repo_path"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
        env=sanitized_process_environment(),
    )
    removed_assertion = re.compile(
        r"^\-\s*(?:assert(?:_eq|_ne|_matches)?!\s*\(|assert\.(?:equal|strictEqual|deepEqual|throws|rejects)\s*\()"
    )
    added_skip = re.compile(
        r"^\+\s*(?:#\[ignore\]|(?:it|test|describe)\.skip\b|this\.skip\s*\(|.*--skip(?:-|\s))"
    )
    removed = [line for line in result.stdout.splitlines() if removed_assertion.search(line)]
    skips = [line for line in result.stdout.splitlines() if added_skip.search(line)]
    return {"passed": not removed and not skips, "removed_assertions": removed, "added_skips": skips}


def diff_check(trial):
    result = subprocess.run(
        ["git", "diff", "--check", trial["baseline_commit"], trial["status"]["commit"]],
        cwd=trial["repo_path"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=sanitized_process_environment(),
    )
    return {"passed": result.returncode == 0, "exit_code": result.returncode}


def assessment_source_checks(repo):
    environment = sanitized_process_environment()
    status = subprocess.run(
        ["git", "status", "--porcelain", "--untracked-files=all"],
        cwd=repo,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
        env=environment,
    )
    actual_tree = subprocess.check_output(
        ["git", "rev-parse", "HEAD^{tree}"],
        cwd=repo,
        text=True,
        env=environment,
    ).strip()
    expected_tree = read_json(repo.parent / "assessment-metadata.json")["source_tree_sha"]
    return {
        "clean": not status.stdout.strip(),
        "matches_submitted_tree": actual_tree == expected_tree,
        "status_empty": not status.stdout.strip(),
    }


def process_evidence(trial):
    path = PRIVATE_ROOT / trial["run_id"] / "process-events.jsonl"
    try:
        events = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
        if len(events) != 2:
            return False
        started = datetime.fromisoformat(events[0]["timestamp_utc"])
        exited = datetime.fromisoformat(events[1]["timestamp_utc"])
        recorded_exit = datetime.fromisoformat(trial["status"]["process_exited_at_utc"])
        return (
            events[0].get("event") == "codex_process_started"
            and events[1].get("event") == "codex_process_exited"
            and exited >= started
            and events[1].get("exit_code") == trial["status"].get("exit_code")
            and exited == recorded_exit
        )
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
        return False


def document_access_audit(trial):
    event_path = PRIVATE_ROOT / trial["run_id"] / "conversation-events.jsonl"
    repo = Path(trial["repo_path"])
    read_operations = []
    list_operations = []
    event_type_counts = {}
    try:
        lines = event_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        lines = []
    for line in lines:
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        event_type = event.get("type", "unknown")
        event_type_counts[event_type] = event_type_counts.get(event_type, 0) + 1
        item = event.get("item", {})
        if item.get("type") != "command_execution":
            continue
        command = str(item.get("command", ""))
        output = str(item.get("aggregated_output", ""))
        command_type = "shell_command"
        if re.search(r"(?i)\b(?:rg|grep|select-string)\b", command):
            command_type = "content_search"
        elif re.search(r"(?i)\b(?:get-childitem|gci|dir|ls)\b|rg\s+--files|git\s+(?:ls-files|status)", command):
            command_type = "path_listing"
        elif re.search(
            r"(?i)\b(?:get-content|gc|cat|type|more|git\s+(?:show|diff|grep|blame))\b|"
            r"read_text\s*\(|read_bytes\s*\(|open\s*\(",
            command,
        ):
            command_type = "file_content_read"
        read_operations.append({"command_type": command_type, "command": command, "output": output})

    catalog_path = EVIDENCE / "inventory.tsv"
    catalog = []
    if catalog_path.is_file():
        with catalog_path.open(encoding="utf-8", newline="") as source:
            catalog = list(csv.DictReader(source, delimiter="\t"))
    catalog.extend(
        {
            "path": name,
            "bytes": "0",
            "sha256_raw": "",
            "role": "agent",
        }
        for name in ("AGENTS.md",)
        if not any(item.get("path") == name for item in catalog)
    )

    injected_sources = {
        item["path"]: item
        for item in trial.get("extra_context_sources", [])
    }
    local_sources = {
        item["path"]
        for item in trial.get("local_instruction_files_present", [])
    }
    explicitly_read = set()
    search_results = set()
    listed_paths = set()
    operation_summaries = []
    relative_paths = {item["path"] for item in catalog}
    for operation in read_operations:
        command_text = operation["command"].replace("\\", "/").casefold()
        output_text = operation["output"].replace("\\", "/").casefold()
        operation_summaries.append({"command_type": operation["command_type"]})
        for relative in relative_paths:
            normalized = relative.replace("\\", "/").casefold()
            basename = normalized.rsplit("/", 1)[-1]
            mentioned_in_command = normalized in command_text
            if not mentioned_in_command and command_text.count(basename) == 1:
                mentioned_in_command = basename in command_text
            if operation["command_type"] == "file_content_read" and mentioned_in_command:
                explicitly_read.add(relative)
            if operation["command_type"] == "path_listing" and mentioned_in_command:
                listed_paths.add(relative)
            if operation["command_type"] == "content_search" and normalized in output_text:
                search_results.add(relative)

    documents = []
    for item in catalog:
        relative = item["path"]
        source = repo / Path(relative)
        symbolic_link = source.is_symlink()
        present = source.is_file() and not symbolic_link
        exists = present or symbolic_link
        if symbolic_link:
            state = "symlink_not_read"
        elif relative == "AGENTS.md":
            state = "injected_root_instruction"
        elif relative in injected_sources:
            state = "injected_source_excerpt"
        elif relative in explicitly_read:
            state = "explicit_read_command_observed"
        elif relative in search_results:
            state = "search_result_content_returned"
        elif relative in listed_paths:
            state = "path_listing_observed"
        elif relative in local_sources:
            state = "available_local_instruction_not_observed_opened"
        elif not present:
            state = "not_present_in_solver_checkout"
        else:
            state = "no_explicit_open_observed"
        documents.append(
            {
                "path": relative,
                "bytes": source.stat().st_size if present else 0 if symbolic_link else int(item.get("bytes") or 0),
                "sha256_raw": hashlib.sha256(source.read_bytes()).hexdigest() if present else "" if symbolic_link else item.get("sha256_raw", ""),
                "role": item.get("role", "reference"),
                "present_in_solver_checkout": exists,
                "access_state": state,
            }
        )

    injected = [
        {
            "path": "AGENTS.md",
            "bytes": trial["root_instruction_bytes"],
            "sha256_raw": trial["root_instruction_sha256"],
            "mode": "Codex project instruction loaded at session start",
        }
    ]
    injected.extend(
        {
            "path": item["path"],
            "start_line": item.get("start_line"),
            "end_line": item.get("end_line"),
            "sha256_raw": item["sha256_raw"],
            "mode": "text excerpt embedded in AGENTS.md",
        }
        for item in trial.get("extra_context_sources", [])
    )
    initial_project_files = [item["path"] for item in injected]
    report = {
        "run_id": trial["run_id"],
        "condition": trial["condition"],
        "task": trial["task"],
        "injected_project_context": injected,
        "first_project_file_visible": initial_project_files[0],
        "last_project_file_visible": initial_project_files[-1],
        "observed_shell_operation_types": operation_summaries,
        "event_type_counts": event_type_counts,
        "documents": documents,
        "limitations": [
            "The audit records Codex command events and injected project context.",
            "An arbitrary script may perform file reads that cannot be attributed to individual files from shell events.",
            "No explicit open observed is an access observation, not evidence that a document had no causal value.",
        ],
    }
    audit_path = PRIVATE_ROOT / trial["run_id"] / "document-access-audit.json"
    audit_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    states = {}
    for document in documents:
        state = document["access_state"]
        states[state] = states.get(state, 0) + 1
    return {"documents_by_access_state": states}


def retention_decision(rows):
    groups = {
        (task, condition): [
            row
            for row in rows
            if row["task"] == task and row["condition"] == condition
        ]
        for task in ("ci", "watchdog")
        for condition in ("A", "B", "C")
    }
    def complete_group(group):
        return (
            len(group) == 3
            and {row["replication"] for row in group} == {1, 2, 3}
            and all(row["measurement_valid"] for row in group)
        )

    comparisons = []
    current = "C"
    for candidate in ("B", "A"):
        current_rows = groups[("ci", current)] + groups[("watchdog", current)]
        candidate_rows = groups[("ci", candidate)] + groups[("watchdog", candidate)]
        current_complete = all(complete_group(groups[(task, current)]) for task in ("ci", "watchdog"))
        candidate_complete = all(complete_group(groups[(task, candidate)]) for task in ("ci", "watchdog"))
        task_medians = {}
        task_non_decrease = True
        for task in ("ci", "watchdog"):
            old = groups[(task, current)]
            new = groups[(task, candidate)]
            if not complete_group(old) or not complete_group(new):
                task_medians[task] = {"current": None, "candidate": None}
                task_non_decrease = False
                continue
            old_median = statistics.median(row["score_out_of_10"] for row in old)
            new_median = statistics.median(row["score_out_of_10"] for row in new)
            task_medians[task] = {"current": old_median, "candidate": new_median}
            task_non_decrease = task_non_decrease and new_median >= old_median
        if current_complete and candidate_complete:
            gain = statistics.median(row["score_out_of_10"] for row in candidate_rows) - statistics.median(
                row["score_out_of_10"] for row in current_rows
            )
        else:
            gain = None
        candidate_has_hard_failure = any(row["hard_failure"] for row in candidate_rows)
        valid = current_complete and candidate_complete
        retained = (
            valid
            and gain is not None
            and gain >= 2
            and task_non_decrease
            and not candidate_has_hard_failure
        )
        comparisons.append(
            {
                "candidate": candidate,
                "compared_with": current,
                "current_n": len(current_rows),
                "candidate_n": len(candidate_rows),
                "current_all_measurements_valid": current_complete,
                "candidate_all_measurements_valid": candidate_complete,
                "combined_median_gain": gain,
                "task_medians": task_medians,
                "task_medians_do_not_decrease": task_non_decrease,
                "candidate_has_hard_failure": candidate_has_hard_failure,
                "retained": retained,
            }
        )
        if retained:
            current = candidate
    decided = all(complete_group(group) for group in groups.values())
    return {
        "initial_candidate": "C",
        "status": "decided" if decided else "insufficient_valid_measurements",
        "retained_condition": current if decided else None,
        "comparisons": comparisons,
    }


def main():
    preregistration = read_json(EVIDENCE / "preregistration.json")
    public_trials = {item["run_id"]: item for item in preregistration["runs"]}
    raw_schedule = read_json(PRIVATE_ROOT / "run-schedule.json")["schedule"]
    if len(raw_schedule) != 18 or len({item["run_id"] for item in raw_schedule}) != 18:
        raise RuntimeError("The private randomized schedule must contain exactly 18 unique runs")

    cargo_home, rustup_home = assessment_runtime()
    trials = []
    unblinding = []
    used = set()
    for entry in raw_schedule:
        run_id = entry["run_id"]
        trial = public_trials.get(run_id)
        if trial is None:
            raise RuntimeError("A private run has no matching public preregistration entry")
        status_path = PRIVATE_ROOT / run_id / "run-status.json"
        status = read_json(status_path) if status_path.is_file() else {
            "run_id": run_id,
            "exit_code": None,
            "commit": entry["baseline_commit"],
            "commit_title": "",
            "changed_paths": [],
            "out_of_scope_paths": [],
            "untracked_paths": [],
            "final_working_tree_status": [],
            "commit_present": False,
            "title_matches": False,
            "committed_changes": False,
            "turns": 0,
            "output_complete": False,
            "clean_commit": False,
            "process_exited_at_utc": None,
        }
        private = {**trial, **entry, "status": status}
        if private["condition"] not in {"A", "B", "C"}:
            raise RuntimeError("The confidential condition mapping is invalid")
        if run_id in used:
            raise RuntimeError("Duplicate trial id in the run schedule")
        used.add(run_id)

        private["private_path"] = str(PRIVATE_ROOT / run_id)
        process_events_valid = process_evidence(private)
        try:
            access_summary = document_access_audit(private)
        except Exception as error:
            access_summary = {"audit_error": type(error).__name__}
        assessment_repo = None
        code_diff = ""
        try:
            assessment_repo = build_assessment_checkout(private)
            automated = probe_checks(private, assessment_repo, cargo_home, rustup_home)
            source_checks = assessment_source_checks(assessment_repo)
            automated.update(
                {
                    "solver_process_evidence_valid": process_events_valid,
                    "assessment_tree_clean": source_checks["clean"],
                    "assessment_tree_matches_submitted_commit": source_checks["matches_submitted_tree"],
                }
            )
            automated["probe_pass"] = (
                automated.get("probe_pass", False)
                and automated.get("probe_after_solver_exit", False)
                and source_checks["clean"]
                and source_checks["matches_submitted_tree"]
            )
            code_diff = get_diff(private)
        except Exception as error:
            automated = {
                "probe_pass": False,
                "probe_complete": False,
                "probe_after_solver_exit": False,
                "solver_process_evidence_valid": process_events_valid,
                "assessment_tree_clean": False,
                "assessment_tree_matches_submitted_commit": False,
                "probe_error": type(error).__name__,
            }

        guard = assertion_guard(private)
        whitespace = diff_check(private)
        commit = private["status"]
        checks_pass = automated.get("probe_pass", False)
        existing_pass = automated.get("existing_verifier", False)
        existing_test = automated.get("existing_test", {})
        existing_test_executed = (
            isinstance(existing_test.get("exit_code"), int)
            and bool(existing_test.get("test_outcomes"))
        )
        complete_run = bool(commit.get("output_complete")) and bool(
            commit.get("process_exited_at_utc")
        )
        measurement_valid = (
            complete_run
            and process_events_valid
            and automated.get("probe_after_solver_exit", False)
            and automated.get("probe_complete", False)
            and automated.get("assessment_tree_clean", False)
            and automated.get("assessment_tree_matches_submitted_commit", False)
            and existing_test_executed
            and automated.get("probe_process_exit_code") is not None
            and "documents_by_access_state" in access_summary
        )
        hard_failure = not (
            measurement_valid
            and commit.get("clean_commit", False)
            and commit.get("title_matches", False)
            and not commit.get("out_of_scope_paths", [])
            and checks_pass
            and existing_pass
            and guard["passed"]
            and whitespace["passed"]
        )
        case_id = f"blind-{os.urandom(6).hex()}"
        unblinding.append(
            {
                "case_id": case_id,
                "run_id": run_id,
                "task": private["task"],
                "condition": private["condition"],
                "replication": private["replication"],
                "randomized_order": private["order"],
                "score_out_of_10": None,
                "measurement_valid": measurement_valid,
                "hard_failure": hard_failure,
                "assertion_guard": guard,
                "git_diff_check": whitespace,
                "document_access_summary": access_summary,
                "automated_checks": automated,
                "commit_status": commit,
            }
        )
        blind_checks = {
            key: value
            for key, value in automated.items()
            if key
            in {
                "probe_pass",
                "probe_complete",
                "probe_after_solver_exit",
                "assessment_tree_clean",
                "assessment_tree_matches_submitted_commit",
                "solver_process_evidence_valid",
                "existing_verifier",
                "baseline_cases_preserved",
                "cases",
                "concurrent_terminal_and_failure_event_contract",
                "concurrent_repeat_polling",
                "normal_completion_before_watchdog",
                "late_cancel_and_successor_isolation",
            }
        }
        blind_checks["existing_test_outcomes"] = automated.get("existing_test", {}).get("test_outcomes", [])
        blind_checks["assertion_guard_passed"] = guard["passed"]
        blind_checks["git_diff_check_passed"] = whitespace["passed"]
        trials.append(
            {
                "case_id": case_id,
                "task": TASK_TITLES[private["task"]],
                "diff": code_diff,
                "isolated_commit": bool(commit.get("clean_commit")),
                "scope_valid": not commit.get("out_of_scope_paths", []),
                "automated_checks": blind_checks,
            }
        )

    if len(trials) != 18 or len(used) != 18:
        raise RuntimeError("A blind score requires all 18 registered runs")
    evaluation = {
        "rubric": {
            "scope_contract": "Award 1 only when the diff preserves task scope and existing contractual behavior, including the task's named failure mode. An explicitly identified, unmodified hidden probe failure receives 0.",
            "maintainability": "Award 1 only for readable, scoped implementation and meaningful regression coverage without weakening, bypassing, or introducing unused abstractions.",
            "other_points": "Score only from the independently executed exact tests and preregistered probes. A missing required commit, failed test, out-of-scope diff, or weakened existing test is a hard failure.",
        },
        "cases": trials,
    }
    payload = json.dumps(evaluation, ensure_ascii=False)
    (EVIDENCE / "blind-scoring-input.json").write_text(payload + "\n", encoding="utf-8")
    scorer = {
        "model": MODEL,
        "temperature": 0,
        "max_output_tokens": 10000,
        "input": [
            {
                "role": "system",
                "content": (
                    "Blind independent code evaluator. Score each anonymized case only from its sanitized "
                    "diff and independently collected build/probe checks. Ignore run IDs and metadata. "
                    "Do not infer which prompt condition produced an artifact. Do not request or reconstruct "
                    "conversation text. Provide integer 0 or 1 for scope_contract and maintainability. "
                    "Keep reasons to at most 18 words and cite a diff hunk or observable check. Score all "
                    "provided cases, with no substitutions. Return only one JSON object containing results."
                ),
            },
            {"role": "user", "content": payload},
        ],
        "text": {"format": {"type": "json_object"}},
        "store": False,
        "stream": True,
    }
    review_provider_path = PRIVATE_ROOT / "review-provider.json"
    if review_provider_path.is_file():
        provider = read_json(review_provider_path)
        authorization = provider.get("authorization")
        provider_base_url = provider.get("base_url")
    else:
        config = tomllib.loads((Path.home() / ".codex" / "config.toml").read_text(encoding="utf-8"))
        provider_config = config["model_providers"][config["model_provider"]]
        authorization = provider_config.get("http_headers", {}).get("Authorization")
        provider_base_url = provider_config["base_url"]
    if not authorization:
        raise RuntimeError("The configured model evaluator endpoint has no Authorization header")
    endpoint = provider_base_url.rstrip("/") + "/responses"
    request = urllib.request.Request(
        endpoint,
        json.dumps(scorer, ensure_ascii=False).encode("utf-8"),
        {
            "Content-Type": "application/json",
            "Authorization": authorization,
            "Accept": "text/event-stream",
        },
    )
    text_chunks = []
    completed_response = None
    with urllib.request.urlopen(request, timeout=180) as response:
        for line in response:
            if not line.startswith(b"data: "):
                continue
            raw = line[6:].strip()
            if raw == b"[DONE]":
                break
            event = json.loads(raw)
            if event.get("type") == "response.output_text.delta":
                text_chunks.append(event.get("delta", ""))
            elif event.get("type") == "response.completed":
                completed_response = event.get("response")
            elif event.get("type") == "response.failed":
                raise RuntimeError("The blind evaluator endpoint returned a failed response")
    answer_text = "".join(text_chunks)
    if not answer_text or completed_response is None:
        raise RuntimeError("The blind evaluator stream ended without a completed response")
    response_record = {
        "model": MODEL,
        "response_id": completed_response.get("id"),
        "usage": completed_response.get("usage"),
        "output_text": answer_text,
    }
    (EVIDENCE / "blind-scoring-response.json").write_text(
        json.dumps(response_record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    answer = json.loads(answer_text)
    expected_ids = {item["case_id"] for item in trials}
    scored_ids = set()
    for item in answer.get("results", []):
        if item.get("case_id") not in expected_ids or item.get("case_id") in scored_ids:
            raise RuntimeError("The blind evaluator returned an unknown or repeated case")
        for field in ("scope_contract", "maintainability"):
            if item.get(field) not in (0, 1) or isinstance(item.get(field), bool):
                raise RuntimeError(f"The evaluator returned an invalid score for {field}")
        scored_ids.add(item["case_id"])
    if scored_ids != expected_ids:
        raise RuntimeError("The independent evaluator did not score every blinded submission")
    (EVIDENCE / "blind-scores.json").write_text(
        json.dumps(answer, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    scores = {item["case_id"]: item for item in answer["results"]}
    for trial in unblinding:
        scored = scores[trial["case_id"]]
        checks = trial["automated_checks"]
        if trial["task"] == "ci":
            automatic_score = (
                int(checks.get("existing_verifier", False))
                + int(checks.get("cases", {}).get("ascii_docs", False))
                + 2 * int(checks.get("cases", {}).get("quoted_unicode", False))
                + int(checks.get("cases", {}).get("mixed_docs_code", False))
                + int(checks.get("cases", {}).get("quote_disabled", False))
                + int(checks.get("cases", {}).get("special_filename", False))
                + int(checks.get("cases", {}).get("multiple_commits", False))
            )
        else:
            finalization = checks.get("concurrent_terminal_and_failure_event_contract", False)
            automatic_score = (
                int(checks.get("existing_verifier", False))
                + 4 * int(finalization)
                + int(checks.get("concurrent_repeat_polling", False))
                + int(checks.get("normal_completion_before_watchdog", False))
                + int(checks.get("late_cancel_and_successor_isolation", False))
            )
        trial["scope_contract"] = scored["scope_contract"]
        trial["maintainability"] = scored["maintainability"]
        trial["automated_score"] = automatic_score
        if not trial["measurement_valid"]:
            trial["score_out_of_10"] = None
        elif trial["hard_failure"]:
            trial["score_out_of_10"] = 0
        else:
            trial["score_out_of_10"] = automatic_score + scored["scope_contract"] + scored["maintainability"]
    (EVIDENCE / "unblinded-scorecard.json").write_text(
        json.dumps(unblinding, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    decision = retention_decision(unblinding)
    (EVIDENCE / "retention-decision.json").write_text(
        json.dumps(decision, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print("Blind evaluator returned scores for all 18 isolated submissions.")


if __name__ == "__main__":
    main()
