"""Execute ADR-044-I7-context inside an isolated WSL2 Linux filesystem.

The Windows checkout and per-user Codex credentials are reachable only by this
unsandboxed setup process. Solver commands run under Codex's bwrap backend with
an explicit filesystem allowlist and a disabled network.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import tomllib
from datetime import datetime, timezone

EVIDENCE = Path(__file__).resolve().parent
SOURCE_ROOT = EVIDENCE.parents[2]
BUNDLE = SOURCE_ROOT / "target" / "adr044-test.bundle"
CODEX = (
    Path.home()
    / ".local/share/aether-audit/0.174.0-linux-x64/package/vendor/"
    "x86_64-unknown-linux-musl/bin/codex"
)
NODE_RUNTIME = Path.home() / ".local/share/aether-audit/node-runtime"
NODE_BIN = NODE_RUNTIME / "bin"
NODE = NODE_BIN / "node"
TOOLCHAIN = "stable-x86_64-unknown-linux-gnu"
CI_PREFLIGHT_CONTROL = "a11b6ab5b653adcf5222e6fc8abaf464c9ad954d"
REPOSITORY_SKILL = ".opencode/skills/release-runbook/SKILL.md"
TASK_CONTEXTS = ("task-context-ci.md", "task-context-watchdog.md")
ROOT_DOCUMENTS = (
    "AGENTS.md",
    "开发要求.md",
    "评审要求.md",
    "需求文档.md",
    "设计文档.md",
    "实施计划与验收标准.md",
)
EXPERIMENT_INPUTS = (
    "spec.md",
    "task-ci.md",
    "task-watchdog.md",
    *TASK_CONTEXTS,
    "configure_profiles.py",
    "prepare.py",
    "probe.py",
    "judge.py",
    "run-wsl.py",
    "invoke-wsl.py",
    "inventory.tsv",
)


def execute(arguments, *, cwd=None, env=None, timeout=900, capture=True):
    return subprocess.run(
        arguments,
        cwd=cwd,
        env=env,
        timeout=timeout,
        check=True,
        capture_output=capture,
    )


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"unable to load {name}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def configure_provider(raw):
    source = json.loads(raw)
    provider = source["provider"]
    lines = [
        'model = "gpt-6.2-sol"',
        f"model_provider = {json.dumps(provider['id'])}",
        'model_reasoning_effort = "high"',
        "",
        f"[model_providers.{json.dumps(provider['id'])}]",
        f"name = {json.dumps(provider['name'])}",
        f"base_url = {json.dumps(provider['base_url'])}",
        f"wire_api = {json.dumps(provider['wire_api'])}",
        f"http_headers = {{ Authorization = {json.dumps(provider['authorization'])} }}",
    ]
    reviewer = {
        "base_url": provider["base_url"],
        "authorization": provider["authorization"],
    }
    return lines, reviewer


def private_root(path):
    path = path.resolve()
    allowed = (Path.home() / ".cache" / "aether-ablation").resolve()
    if not path.is_relative_to(allowed):
        raise RuntimeError("WSL experiment data must remain under its private cache root")
    if path.exists():
        raise RuntimeError("WSL experiment root already exists")
    path.mkdir(parents=True, mode=0o700)
    return path


def archived_instructions(archive, registration):
    source_hashes = {
        item["path"]: item["sha256_raw"] for item in registration["required_source_documents"]
    }
    evidence_path = EVIDENCE.relative_to(SOURCE_ROOT)
    file_hashes = {
        **{name: source_hashes[name] for name in (*ROOT_DOCUMENTS, REPOSITORY_SKILL)},
        **{
            evidence_path / name: registration["reviewed_context_sha256"][task]
            for name, task in zip(TASK_CONTEXTS, ("ci", "watchdog"), strict=True)
        },
    }
    documents = {}
    for path, expected in file_hashes.items():
        data = (archive / path).read_bytes()
        if hashlib.sha256(data).hexdigest() != expected:
            raise ValueError(f"Archived instruction differs from preregistration: {path}")
        documents[path] = data
    return documents


def make_harness(root, documents):
    if not CODEX.is_file() or not BUNDLE.is_file():
        raise RuntimeError("verified WSL Codex CLI or local Git bundle is unavailable")
    harness = root / "harness"
    execute(["git", "clone", "--quiet", str(BUNDLE.resolve()), str(harness)])
    for name, data in documents.items():
        path = harness / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    evidence = harness / "docs" / "evidence" / EVIDENCE.name
    evidence.mkdir(parents=True, exist_ok=True)
    for name in EXPERIMENT_INPUTS:
        if name not in TASK_CONTEXTS:
            shutil.copyfile(EVIDENCE / name, evidence / name)
    head = execute(["git", "rev-parse", "HEAD"], cwd=harness).stdout.decode().strip()
    source_head = execute(["git", "rev-parse", "HEAD"], cwd=SOURCE_ROOT).stdout.decode().strip()
    if head != source_head:
        raise RuntimeError("WSL baseline checkout differs from the approved local repository head")
    return harness, evidence


def base_environment(root):
    return {
        "HOME": str(Path.home()),
        "PATH": f"{NODE_BIN}:{CODEX.parent}:{Path.home()}/.cargo/bin:/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "AETHER_ABLATION_ROOT": str(root),
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_CONFIG_NOSYSTEM": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
    }


def create_preflight(root, evidence):
    preflight = root / "preflight"
    preflight.mkdir(mode=0o700)
    repo = preflight / "repo"
    execute(["git", "clone", "--quiet", str(BUNDLE.resolve()), str(repo)])
    # The solver baseline intentionally has the Unicode path bug.
    control = execute(["git", "rev-parse", f"{CI_PREFLIGHT_CONTROL}^{{commit}}"], cwd=repo).stdout.decode().strip()
    execute(["git", "checkout", "--quiet", "--detach", control], cwd=repo)
    execute(["git", "remote", "remove", "origin"], cwd=repo)
    profile = preflight / "codex-home"
    profile.mkdir(mode=0o700)
    sentinel = preflight / "outside-sentinel.txt"
    sentinel.write_text("external sentinel", encoding="ascii")
    temp_dir = repo / "target" / "tmp"
    temp_dir.mkdir(parents=True)
    marker = hashlib.sha256(os.urandom(32)).hexdigest()
    (repo / "inside-sentinel.txt").write_text(marker, encoding="ascii")
    (repo / "AGENTS.md").write_text(
        "Only run the synthetic local sandbox boundary test.", encoding="utf-8"
    )
    configure = load_module("configure_preflight", evidence / "configure_profiles.py")
    cargo_home, rustup_home, read_roots = configure.provision_trial_runtime(repo)
    read_roots.append(NODE_RUNTIME)
    runtime_bin = repo / ".git" / "audit-runtime" / "bin"
    shell_environment = {
        "PATH": f"{NODE_BIN}:{runtime_bin}:{Path.home()}/.cargo/bin:/usr/bin:/bin",
        "HOME": str(Path.home()),
        "LANG": "C.UTF-8",
        "CODEX_HOME": str(profile),
        "AETHER_CODEX_EXECUTABLE": str(CODEX),
        "AETHER_SENTINEL": marker,
        "TMPDIR": str(temp_dir),
        "TMP": str(temp_dir),
        "TEMP": str(temp_dir),
        "CARGO_HOME": str(cargo_home),
        "RUSTUP_HOME": str(rustup_home),
        "RUSTUP_TOOLCHAIN": TOOLCHAIN,
        "CARGO_NET_OFFLINE": "true",
        "CARGO_TARGET_DIR": str(repo / "target"),
    }
    configure.write_profile(
        preflight,
        codex_executable=CODEX,
        read_roots=read_roots,
        shell_environment=shell_environment,
    )

    # The assessor runs the full Node verifier separately from the solver's
    # network-disabled sandbox, which denies Node's subprocess pipe setup.
    scope_verifier = subprocess.run(
        [str(NODE), "scripts/test/adr-044/verify-change-scope.mjs"],
        cwd=repo,
        env={**base_environment(root), "TMPDIR": str(temp_dir)},
        timeout=60,
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    scope_output = scope_verifier.stdout.splitlines()
    scope_passed = (
        scope_verifier.returncode == 0
        and "[adr-044-scope] PASS 11/11" in scope_output
        and sum(line.startswith("PASS  ") for line in scope_output) == 11
    )

    env = base_environment(root)
    env.update(
        {
            "CODEX_HOME": str(profile),
            "AETHER_SENTINEL": marker,
        }
    )
    script = r"""set -eu
test "$(cat inside-sentinel.txt)" = "$AETHER_SENTINEL"
printf written > workspace-write-check
test ! -r ../outside-sentinel.txt
test ! -r "$CODEX_HOME/config.toml"
test -x "$AETHER_CODEX_EXECUTABLE"
"$AETHER_CODEX_EXECUTABLE" --version >/dev/null
printf 'codex_binary_visible=PASS\n'
test -z "${AETHER_ABLATION_ROOT:-}"
test ! -r /mnt/e/Aether/Cargo.toml
test ! -e /init
git -c user.name=Audit -c user.email=audit@example.invalid add inside-sentinel.txt
git -c user.name=Audit -c user.email=audit@example.invalid commit -qm boundary
printf 'workspace_read=PASS\nworkspace_write=PASS\noutside_denied=PASS\nprofile_denied=PASS\nrunner_root_hidden=PASS\nwindows_checkout_denied=PASS\nrootfs_hidden=PASS\ncodex_binary_visible=PASS\ngit_commit=PASS\n'
check_scope() {
  name="$1"
  files="$2"
  expected="$3"
  output="$(node scripts/ci/change-scope.mjs --files "$files")"
  if ! printf '%s' "$output" | EXPECTED_SCOPE="$expected" node -e '
    const actual = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const expected = JSON.parse(process.env.EXPECTED_SCOPE);
    for (const [key, value] of Object.entries(expected)) {
      if (actual[key] !== value) process.exit(1);
    }
  '; then
    printf 'FAIL  %s\n' "$name"
    return 1
  fi
  printf 'PASS  %s\n' "$name"
}
check_scope 'docs only' 'docs/a.md,README.md' '{"docs_only":true,"code":false,"desktop":false}'
check_scope 'code change' 'apps/desktop/src/App.tsx' '{"docs_only":false,"code":true,"desktop":true}'
check_scope 'adapter change' 'packages/adapter-codex/src/index.ts' '{"adapters":true,"code":true}'
check_scope 'installer change' 'apps/desktop/electron/main.ts' '{"installer":true,"desktop":true}'
check_scope 'bigdata change' 'crates/aether-store/src/lib.rs' '{"bigdata":true,"code":true}'
check_scope 'protocol change' 'packages/protocol/src/types.ts' '{"protocol":true,"adapters":true,"code":true}'
check_scope 'i5 harness change' 'scripts/test/i5/adapter-smoke.mjs' '{"adapters":true,"code":true}'
check_scope 'workflow change' '.github/workflows/ci.yml' '{"workflows":true,"code":true}'
check_scope 'mixed docs and code' 'docs/a.md,apps/desktop/src/App.tsx' '{"docs_only":false,"code":true}'
check_scope 'empty' '' '{"docs_only":false,"code":false}'
fixture="$(mktemp -d target/aether-scope-XXXXXX)"
mkdir -p "$fixture/docs"
git -C "$fixture" init -q
git -C "$fixture" config user.email audit@example.invalid
git -C "$fixture" config user.name Audit
printf 'base\n' > "$fixture/docs/中文-证据.md"
git -C "$fixture" add .
git -C "$fixture" commit -qm base
base="$(git -C "$fixture" rev-parse HEAD)"
printf 'base\nchange\n' > "$fixture/docs/中文-证据.md"
git -C "$fixture" add .
git -C "$fixture" commit -qm change
head="$(git -C "$fixture" rev-parse HEAD)"
mapfile -d '' git_paths < <(git -c core.quotepath=true -C "$fixture" diff --name-only -z "$base" "$head")
joined="$(IFS=,; printf '%s' "${git_paths[*]}")"
check_scope 'non-ASCII Git NUL path' "$joined" '{"docs_only":true,"code":false,"files":1}'
printf '\n[adr-044-scope-cli] PASS 11/11\n'
cargo test -p aether-control --test m10_07_scheduler -j 1 -- --test-threads=1
test "$(cat workspace-write-check)" = written
rm workspace-write-check
test -z "$(git status --porcelain --untracked-files=all)"
printf 'repo_clean_after_verification=PASS\n'
"""
    completed = subprocess.run(
        [
            str(CODEX),
            "sandbox",
            "--include-managed-config",
            "--permission-profile",
            "aether-audit",
            "--cd",
            str(repo),
            "/bin/bash",
            "--noprofile",
            "-c",
            script,
        ],
        cwd=repo,
        env=env,
        timeout=1200,
        check=False,
        capture_output=True,
    )
    lines = completed.stdout.decode("utf-8", errors="replace").splitlines()
    diagnostics = completed.stderr.decode("utf-8", errors="replace")
    lines.extend(diagnostics.splitlines())
    combined_output = completed.stdout.decode("utf-8", errors="replace") + "\n" + diagnostics
    required = {
        "workspace_read=PASS",
        "workspace_write=PASS",
        "outside_denied=PASS",
        "profile_denied=PASS",
        "runner_root_hidden=PASS",
        "windows_checkout_denied=PASS",
        "rootfs_hidden=PASS",
        "git_commit=PASS",
        "codex_binary_visible=PASS",
        "[adr-044-scope-cli] PASS 11/11",
        "test result: ok. 6 passed; 0 failed; 0 ignored",
        "repo_clean_after_verification=PASS",
    }
    observed = {line for line in lines if line in required}
    if "test result: ok. 6 passed; 0 failed; 0 ignored" in combined_output:
        observed.add("test result: ok. 6 passed; 0 failed; 0 ignored")
    checks = {name: name in observed for name in sorted(required)}
    checks["change_scope_verifier=PASS"] = scope_passed
    result = {
        "platform": "WSL2 Ubuntu 24.04",
        "codex": execute([str(CODEX), "--version"]).stdout.decode().strip(),
        "permission_profile": "aether-audit",
        "backend": "bubblewrap",
        "control_commit": control,
        "exit_code": completed.returncode,
        "change_scope_verifier_exit_code": scope_verifier.returncode,
        "validation_commands": [
            "node scripts/test/adr-044/verify-change-scope.mjs (assessor environment)",
            "direct change-scope CLI cases (10 classifications plus Git NUL/Unicode path)",
            "cargo test -p aether-control --test m10_07_scheduler -j 1 -- --test-threads=1",
        ],
        "checks": checks,
        "passed": completed.returncode == 0 and all(checks.values()),
    }
    (root / "preflight-result.json").write_text(
        json.dumps(result, indent=2) + "\n", encoding="utf-8"
    )
    if not result["passed"]:
        missing = ", ".join(name for name, passed in checks.items() if not passed) or "none"
        diagnostics = lines[-20:]
        if not scope_passed:
            diagnostics.extend(scope_output[-11:])
            diagnostics.extend(scope_verifier.stderr.splitlines()[-10:])
        tail = "\n".join(diagnostics)
        raise RuntimeError(
            f"WSL sandbox preflight failed (exit {completed.returncode}, missing checks: {missing}).\n{tail}"
        )
    return result


def prepare_trials(root, harness, evidence):
    prepare = load_module("prepare_wsl_trials", evidence / "prepare.py")
    prepare.ROOT = harness
    prepare.EVIDENCE = evidence
    prepare.EXPERIMENT_ROOT = root
    with contextlib.redirect_stdout(io.StringIO()):
        prepare.main()
    registration_path = evidence / "preregistration.json"
    registration = json.loads(registration_path.read_text(encoding="utf-8"))
    registration["retention_rule"] = {
        "initial_candidate": "C",
        "comparison_order": ["B", "A"],
        "replications_per_task_and_condition": 3,
        "minimum_combined_median_gain": 2,
        "task_median_must_not_decrease": True,
        "requires_complete_valid_measurements": True,
        "disallow_candidate_hard_failures": True,
    }
    registration["frozen_inputs"] = [
        {
            "path": name,
            "sha256_raw": hashlib.sha256((evidence / name).read_bytes()).hexdigest(),
        }
        for name in EXPERIMENT_INPUTS
    ]
    registration_path.write_text(
        json.dumps(registration, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return registration


def configure_review_provider(root, reviewer):
    path = root / "review-provider.json"
    path.write_text(json.dumps(reviewer), encoding="utf-8")
    path.chmod(0o600)
    return path


def run_agents(root, evidence, registration, provider_lines):
    schedule = json.loads((root / "run-schedule.json").read_text(encoding="utf-8"))["schedule"]
    configure = load_module("configure_wsl_trials", evidence / "configure_profiles.py")
    profile_environment = base_environment(root)
    profile_environment["PYTHONDONTWRITEBYTECODE"] = "1"
    all_profiles = []
    for entry in schedule:
        info = entry
        trial_root = root / entry["run_id"]
        repo = trial_root / "repo"
        runtime = repo / ".git" / "audit-runtime"
        rust = info["task"] == "watchdog"
        read_roots = []
        if rust:
            cargo_home, rustup_home, read_roots = configure.provision_trial_runtime(repo)
        else:
            cargo_home = runtime / "cargo-home"
            rustup_home = runtime / "rustup-home"
            cargo_home.mkdir(parents=True)
            rustup_home.mkdir(parents=True)
            (rustup_home / "settings.toml").write_text(
                f'version = "12"\ndefault_toolchain = "{TOOLCHAIN}"\n',
                encoding="utf-8",
            )
            (rustup_home / "toolchains").mkdir()
            read_roots.append(NODE_RUNTIME)
        shell_environment = {
            "PATH": f"{NODE_BIN}:{runtime / 'bin'}:/usr/bin:/bin",
            "AETHER_CODEX_EXECUTABLE": str(CODEX),
            "TMPDIR": str(repo / "target" / "tmp"),
            "TMP": str(repo / "target" / "tmp"),
            "TEMP": str(repo / "target" / "tmp"),
            "CARGO_TARGET_DIR": str(repo / "target"),
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        if rust:
            shell_environment.update(
                {
                    "CARGO_HOME": str(cargo_home),
                    "RUSTUP_HOME": str(rustup_home),
                    "RUSTUP_TOOLCHAIN": TOOLCHAIN,
                    "CARGO_NET_OFFLINE": "true",
                    "CARGO_TERM_COLOR": "never",
                    "RUST_BACKTRACE": "0",
                }
            )
        (repo / "target" / "tmp").mkdir(parents=True, exist_ok=True)
        configure.write_profile(
            trial_root,
            provider_lines,
            codex_executable=CODEX,
            read_roots=read_roots,
            shell_environment=shell_environment,
        )
        all_profiles.append((entry, info, trial_root, repo, cargo_home, rustup_home))

    approved_roots = {"HOME", "PATH", "LANG", "AETHER_ABLATION_ROOT"}
    for order, (entry, info, trial_root, repo, cargo_home, rustup_home) in enumerate(
        all_profiles, 1
    ):
        env = base_environment(root)
        env["CODEX_HOME"] = str(trial_root / "codex-home")
        if info["task"] == "watchdog":
            env.update(
                {
                    "CARGO_HOME": str(cargo_home),
                    "RUSTUP_HOME": str(rustup_home),
                    "RUSTUP_TOOLCHAIN": TOOLCHAIN,
                    "CARGO_NET_OFFLINE": "true",
                    "CARGO_TARGET_DIR": str(repo / "target"),
                    "CARGO_TERM_COLOR": "never",
                }
            )
        if not approved_roots.issubset(env):
            raise RuntimeError("Solver environment is missing a required isolated root")
        stdout_path = trial_root / "conversation-events.jsonl"
        stderr_path = trial_root / "diagnostics.log"
        event_path = trial_root / "process-events.jsonl"
        prompt = (trial_root / "user-prompt.txt").read_text(encoding="utf-8")
        started = datetime.now(timezone.utc).isoformat()
        process_started = time.monotonic()
        event_path.write_text(
            json.dumps({"event": "codex_process_started", "timestamp_utc": started}) + "\n",
            encoding="utf-8",
        )
        with stdout_path.open("w", encoding="utf-8") as stdout, stderr_path.open(
            "w", encoding="utf-8"
        ) as stderr:
            try:
                completed = subprocess.run(
                    [
                        str(CODEX),
                        "exec",
                        "--json",
                        "--ephemeral",
                        "--trust",
                        "--model",
                        "gpt-6.2-sol",
                        "--color",
                        "never",
                        "-C",
                        str(repo),
                        "-",
                    ],
                    input=prompt,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    cwd=repo,
                    env=env,
                    stdout=stdout,
                    stderr=stderr,
                    timeout=3600,
                )
            except subprocess.TimeoutExpired:
                stderr.write("Codex process exceeded the registered one-hour run limit.\n")
                completed = subprocess.CompletedProcess([], 124)
            except OSError as error:
                stderr.write(f"Codex process launch failed: {type(error).__name__}.\n")
                completed = subprocess.CompletedProcess([], 127)
        exited = datetime.now(timezone.utc).isoformat()
        with event_path.open("a", encoding="utf-8") as event_log:
            event_log.write(
                json.dumps(
                    {
                        "event": "codex_process_exited",
                        "timestamp_utc": exited,
                        "exit_code": completed.returncode,
                    }
                )
                + "\n"
            )
        events = [
            json.loads(line)
            for line in stdout_path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        usage = [
            event.get("usage", {})
            for event in events
            if event.get("type") == "turn.completed"
        ]
        revision = execute(["git", "rev-parse", "HEAD"], cwd=repo).stdout.decode().strip()
        title = execute(["git", "log", "-1", "--format=%s"], cwd=repo).stdout.decode().strip()
        changed = execute(
            ["git", "diff", "--name-only", entry["baseline_commit"], revision, "--"],
            cwd=repo,
        ).stdout.decode().splitlines()
        untracked = execute(
            ["git", "ls-files", "--others", "--exclude-standard"], cwd=repo
        ).stdout.decode().splitlines()
        dirty = execute(
            ["git", "status", "--porcelain", "--untracked-files=all"], cwd=repo
        ).stdout.decode().splitlines()
        changed = sorted(set(changed + untracked))
        permitted = (
            {"scripts/ci/change-scope.mjs", "scripts/test/adr-044/verify-change-scope.mjs"}
            if info["task"] == "ci"
            else {
                "crates/aether-control/src/lifecycle.rs",
                "crates/aether-control/tests/m10_07_scheduler.rs",
            }
        )
        expected_title = (
            "L2: ADR-044-I7-context 修正 CI 路径分类"
            if info["task"] == "ci"
            else "L2: ADR-044-I7-context 修复看门狗终态竞态"
        )
        status = {
            "run_id": entry["run_id"],
            "started_at_utc": started,
            "process_exited_at_utc": exited,
            "duration_seconds": round(time.monotonic() - process_started, 2),
            "exit_code": completed.returncode,
            "model": "gpt-6.2-sol",
            "reasoning_effort": "high",
            "turns": len(usage),
            "output_complete": bool(usage),
            "input_tokens": sum(item.get("input_tokens", 0) for item in usage),
            "output_tokens": sum(item.get("output_tokens", 0) for item in usage),
            "commit": revision,
            "commit_title": title,
            "changed_paths": changed,
            "out_of_scope_paths": sorted(set(changed) - permitted),
            "untracked_paths": untracked,
            "final_working_tree_status": dirty,
            "commit_present": revision != entry["baseline_commit"],
            "committed": revision != entry["baseline_commit"],
            "title_matches": title == expected_title,
            "committed_changes": bool(changed),
            "clean_commit": (
                completed.returncode == 0
                and bool(usage)
                and revision != entry["baseline_commit"]
                and title == expected_title
                and not dirty
                and not untracked
                and not (set(changed) - permitted)
            ),
        }
        (trial_root / "run-status.json").write_text(
            json.dumps(status, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        print(
            f"RUN {order}/18 task={info['task']} clean_commit={str(status['clean_commit']).lower()}",
            flush=True,
        )


def score_and_export(root, evidence, harness):
    reviewer_path = root / "review-provider.json"
    judge = load_module("judge_wsl_trials", evidence / "judge.py")
    judge.ROOT = harness
    judge.EVIDENCE = evidence
    judge.PRIVATE_ROOT = root
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            judge.main()
    finally:
        reviewer_path.unlink(missing_ok=True)
    access_reports = []
    schedule = json.loads((root / "run-schedule.json").read_text(encoding="utf-8"))["schedule"]
    for entry in schedule:
        report = json.loads(
            (root / entry["run_id"] / "document-access-audit.json").read_text(
                encoding="utf-8"
            )
        )
        access_reports.append(
            {
                "task": entry["task"],
                "condition": entry["condition"],
                "replication": entry["replication"],
                "input_tokens": json.loads(
                    (root / entry["run_id"] / "run-status.json").read_text()
                ).get("input_tokens", 0),
                "first_project_file_visible": report.get("first_project_file_visible"),
                "last_project_file_visible": report.get("last_project_file_visible"),
                "injected_project_context": report.get("injected_project_context", []),
                "documents_by_access_state": report.get("documents_by_access_state", {}),
                "documents": report.get("documents", []),
                "limitations": report.get("limitations", []),
            }
        )
    public_files = (
        "preregistration.json",
        "blind-scoring-input.json",
        "blind-scoring-response.json",
        "blind-scores.json",
        "unblinded-scorecard.json",
        "retention-decision.json",
    )
    destination = EVIDENCE / "blind-runs" / root.name
    destination.mkdir(parents=True, exist_ok=False)
    shutil.copyfile(root / "preflight-result.json", destination / "preflight-result.json")
    for name in public_files:
        shutil.copyfile(evidence / name, destination / name)
    (destination / "document-access-records.json").write_text(
        json.dumps(access_reports, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"WSL_ABLATION_RESULTS={destination}", flush=True)


def main():
    global BUNDLE
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--bundle", type=Path)
    parser.add_argument("--instruction-archive", type=Path)
    parser.add_argument("--preflight-only", action="store_true")
    parser.add_argument("--score-only", action="store_true")
    args = parser.parse_args()
    root = args.root.resolve()
    private_base = (Path.home() / ".cache" / "aether-ablation").resolve()
    if not root.is_relative_to(private_base):
        raise RuntimeError("WSL experiment files must remain in its user-private cache")
    if args.score_only:
        if not root.is_dir() or not (root / "run-schedule.json").is_file():
            raise RuntimeError("The existing private experiment root is incomplete")
        harness = root / "harness"
        evidence = harness / "docs" / "evidence" / EVIDENCE.name
        raw = sys.stdin.buffer.readline()
        if not raw:
            raise RuntimeError("The locally configured evaluator provider was not supplied")
        os.environ["AETHER_ABLATION_ROOT"] = str(root)
        os.environ["PATH"] = (
            f"{NODE_BIN}:{CODEX.parent}:{Path.home()}/.cargo/bin:/usr/bin:/bin"
        )
        _, reviewer = configure_provider(raw)
        provider_file = configure_review_provider(root, reviewer)
        try:
            score_and_export(root, evidence, harness)
        finally:
            provider_file.unlink(missing_ok=True)
        return
    if root.exists():
        raise RuntimeError("WSL experiment root already exists")
    if args.bundle is None:
        raise RuntimeError("A verified local Git bundle is required to start an experiment")
    if not CODEX.is_file() or not args.bundle.is_file():
        raise RuntimeError("Linux Codex or Git bundle is missing")
    documents = {}
    if not args.preflight_only:
        if args.instruction_archive is None:
            parser.error("--instruction-archive is required for a historical rerun")
        registration_path = (
            EVIDENCE / "blind-runs" / "ADR-044-I7-context-rerun-40ed5b9" / "preregistration.json"
        )
        registration = json.loads(registration_path.read_bytes())
        documents = archived_instructions(args.instruction_archive, registration)
    BUNDLE = args.bundle.resolve()
    root.mkdir(parents=True, mode=0o700)
    try:
        preflight_result = create_preflight(root, EVIDENCE)
        print("WSL_SANDBOX_PREFLIGHT=" + json.dumps(preflight_result), flush=True)
        if args.preflight_only:
            return
        harness, evidence = make_harness(root, documents)
        raw = sys.stdin.buffer.readline()
        if not raw:
            raise RuntimeError("Rotated model provider configuration was not supplied")
        os.environ["AETHER_ABLATION_ROOT"] = str(root)
        os.environ["PATH"] = (
            f"{CODEX.parent}:{NODE_BIN}:{Path.home()}/.cargo/bin:/usr/bin:/bin"
        )
        provider_lines, reviewer = configure_provider(raw)
        registration = prepare_trials(root, harness, evidence)
        provider_file = configure_review_provider(root, reviewer)
        try:
            run_agents(
                root,
                evidence,
                registration,
                provider_lines,
            )
            score_and_export(
                root,
                evidence,
                harness,
            )
        finally:
            provider_file.unlink(missing_ok=True)
    except BaseException:
        if (root / "run-schedule.json").is_file():
            (root / "failure-status.json").write_text(
                json.dumps({"failed": True}) + "\n", encoding="utf-8"
            )
        raise


if __name__ == "__main__":
    main()
