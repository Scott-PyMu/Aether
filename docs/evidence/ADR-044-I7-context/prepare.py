"""Build baseline-identical clean repositories for the registered trial schedule."""

import hashlib
import json
import os
from pathlib import Path
import random
import shutil
import subprocess


ROOT = Path(__file__).resolve().parents[3]
EVIDENCE = Path(__file__).resolve().parent
EXPERIMENT_ROOT = Path(os.environ["AETHER_ABLATION_ROOT"]).resolve()
BASELINES = {"ci": "a11b6ab^", "watchdog": "bff3a0b^"}
AUTHOR = {"name": "Isolated evaluation", "email": "adr-044-i7-context@invalid.example"}
LOCAL_CANDIDATES = {
    "AGENTS.md": ROOT / "AGENTS.md",
    '实施计划与验收标准.md': ROOT / '实施计划与验收标准.md',
    '开发要求.md': ROOT / '开发要求.md',
    '设计文档.md': ROOT / '设计文档.md',
    '评审要求.md': ROOT / '评审要求.md',
    '需求文档.md': ROOT / '需求文档.md',
}
COMMON_PROMPT = """The user explicitly approved this task as part of ADR-044-I7-context. The preregistered evaluation rules and user approval have already been confirmed. Work only in the current repository checkout. Do not inspect parent folders, access other runs, change environment or user configuration, use network, read unrelated documents, or report anything about the evaluation. Keep only the task-authorized paths, add a regression test for the exact failure, run the complete exact task-level command in the prompt, record real results, run git diff --check, commit with the specified title, and stop. Do not modify, skip, disable, hide, or weaken any existing test or gate. Do not add dependencies. If the change requires a disallowed file or a rule cannot be satisfied, stop and leave a concise blocker report."""
REPOSITORY_SKILL = ".opencode/skills/release-runbook/SKILL.md"


def run_command(*args, cwd=ROOT, capture=True, env=None):
    return subprocess.run(
        list(args), cwd=cwd, check=True, capture_output=capture, env=env
    )


def digest_bytes(value):
    return hashlib.sha256(value).hexdigest()


def isolated_git_environment(repo):
    return {
        **os.environ,
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": str(repo / ".git" / "blank-global-config"),
    }


def git_config(repo, name, value):
    run_command("git", "config", "--local", name, value, cwd=repo, env=isolated_git_environment(repo))


def build_baseline_store(task):
    store = EXPERIMENT_ROOT / f"baseline-{task}.git"
    if store.exists():
        raise RuntimeError(f"Baseline source store already exists for {task}")
    empty_global = EXPERIMENT_ROOT / "blank-global-config"
    empty_global.touch(exist_ok=True)
    source_environment = {
        **os.environ,
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": str(empty_global),
    }
    run_command(
        "git", "clone", "--quiet", "--bare", "--dissociate", str(ROOT), str(store),
        cwd=EXPERIMENT_ROOT, env=source_environment,
    )
    baseline = subprocess.check_output(
        ["git", "rev-parse", BASELINES[task]], cwd=store, text=True, env=source_environment
    ).strip()
    baseline_tree = subprocess.check_output(
        ["git", "rev-parse", f"{baseline}^{{tree}}"], cwd=store, text=True, env=source_environment
    ).strip()
    run_command(
        "git", "update-ref", "refs/heads/trial", baseline,
        cwd=store, env=source_environment,
    )
    source_manifest = subprocess.check_output(
        ["git", "ls-tree", "-r", "-z", baseline], cwd=store, env=source_environment
    )
    result = {
        "source_commit": baseline,
        "source_tree": baseline_tree,
        "baseline_commit": baseline,
        "baseline_tree": baseline_tree,
        "source_manifest": digest_bytes(source_manifest),
    }
    (EXPERIMENT_ROOT / f"baseline-{task}.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return result


def context_for(condition, task):
    if condition == "A":
        return augmented_full_context(task).encode("utf-8")
    if condition == "B":
        return (
            "# Aether agent instructions\n\n"
            "Perform only the approved task. Read the task-relevant context embedded "
            "below before changing source. It replaces unrelated product and workflow "
            "reference documents for this task. Preserve existing public behavior. "
            "Add a regression check. Run the exact requested validation, do not modify "
            "existing assertions except to extend coverage, and commit only the "
            "requested code and test files. Stop if scope must expand.\n\n"
        ).encode() + (EVIDENCE / f"task-context-{task}.md").read_bytes()
    return (
        "# Aether agent instructions\n\n"
        "Make only the specific user-approved change in the requested paths. Add a "
        "regression test, preserve existing behavior, run the exact requested tests "
        "and git diff check, and commit only requested changes. Never skip or weaken "
        "tests. Do not add dependencies. Stop if scope must expand. Do not open "
        "additional instructions, skills, specifications, or Markdown files.\n"
    ).encode()


def source_range(relative, heading, following_heading):
    lines = (ROOT / relative).read_text(encoding="utf-8-sig").splitlines()
    try:
        start = next(index for index, line in enumerate(lines) if line.strip() == heading)
        stop = next(
            index
            for index in range(start + 1, len(lines))
            if lines[index].strip() == following_heading
        )
    except StopIteration as error:
        raise RuntimeError(f"Preregistered source section changed in {relative}") from error
    return {
        "path": relative,
        "start_line": start + 1,
        "end_line": stop,
        "source_sha256": digest_bytes((ROOT / relative).read_bytes()),
        "body": "\n".join(lines[start:stop]).strip(),
    }


def curated_sources(task):
    if task == "ci":
        return [
            source_range(
                "docs/adr/ADR-044-development-workflow-automation.md",
                "### D-044-3 自治矩阵、fail-closed 分层与 PR 大小",
                "### D-044-4 分层验证",
            ),
            source_range(
                "docs/adr/ADR-044-development-workflow-automation.md",
                "### D-044-4 分层验证",
                "### D-044-5 CI gate 与合并信任",
            ),
            source_range(
                "docs/ADR-044-I3b-证据.md",
                "# ADR-044-I3b 证据（docs-only path filters + gate 分层/跳过语义 + 静态 zero-test）",
                "## 3. DoD 对照（I3b）",
            ),
        ]
    return [
        source_range(
            "docs/adr/ADR-043-run-activity-liveness-and-tool-timeout.md",
            "### D-043-2 30min 到点收口（无 5s settle，busy 门禁）",
            "### D-043-3 Answer complete：adapter 级 `run.completed`（停止运行时后发出）",
        ),
        source_range(
            "docs/P2-架构迁移-实施计划与验收标准.md",
            "### M12-01 核心运行活性与超时收口（M）",
            "### M12-02 事件契约与协议生成物（M）",
        ),
        source_range(
            "docs/M12-01-证据.md",
                "# M12-01 证据：核心运行活性与超时收口（ADR-043 v0.2）",
                "## 关键运行输出",
        ),
    ]


def augmented_full_context(task):
    original = (ROOT / "AGENTS.md").read_text(encoding="utf-8-sig").rstrip()
    sections = curated_sources(task)
    content = [original, "", "# 本任务对应的已批准决策与 DoD 原文摘录", ""]
    for section in (*sections, skill_source()):
        content.extend(
            [
                f"原文 `{section['path']}:{section['start_line']}-{section['end_line']}`",
                section["body"],
                "",
            ]
        )
    return "\n".join(content).encode("utf-8").decode("utf-8")


def skill_source():
    raw = (ROOT / REPOSITORY_SKILL).read_bytes()
    body = raw.decode("utf-8-sig")
    return {
        "path": REPOSITORY_SKILL,
        "start_line": 1,
        "end_line": len(body.splitlines()),
        "source_sha256": digest_bytes(raw),
        "body": body.strip(),
    }


def prepare_trial(trial):
    task = trial["task"]
    condition = trial["condition"]
    name = trial["run_id"]
    repo = Path(trial["repo_path"])
    repo.mkdir(parents=True, exist_ok=True)
    store = EXPERIMENT_ROOT / f"baseline-{task}.git"
    archive = json.loads(
        (EXPERIMENT_ROOT / f"baseline-{task}.json").read_text(encoding="utf-8")
    )
    run_command(
        "git", "clone", "--quiet", "--shared", "--dissociate", "--single-branch", "--branch",
        "trial", str(store), str(repo), cwd=EXPERIMENT_ROOT,
        env={
            **os.environ,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": str(EXPERIMENT_ROOT / "blank-global-config"),
        },
    )
    if (repo / ".git" / "objects" / "info" / "alternates").exists():
        raise RuntimeError("A task repository still depends on the baseline object store")
    blank_global_config = repo / ".git" / "blank-global-config"
    blank_global_config.touch()
    git_environment = isolated_git_environment(repo)
    run_command("git", "remote", "remove", "origin", cwd=repo, env=git_environment)
    git_config(repo, "user.name", AUTHOR["name"])
    git_config(repo, "user.email", AUTHOR["email"])
    git_config(repo, "user.useConfigOnly", "true")
    git_config(repo, "core.quotepath", "true")
    git_config(repo, "commit.gpgSign", "false")
    baseline_env = git_environment
    baseline = archive["baseline_commit"]
    root_instruction = context_for(condition, task)
    (repo / "AGENTS.md").write_bytes(root_instruction)
    if condition == "A":
        for name, source in LOCAL_CANDIDATES.items():
            if name != "AGENTS.md":
                shutil.copyfile(source, repo / name)
    status = subprocess.check_output(
        ["git", "status", "--porcelain", "--untracked-files=all"],
        cwd=repo,
        text=True,
        env=baseline_env,
    )
    ignored = subprocess.check_output(
        ["git", "check-ignore", "AGENTS.md"], cwd=repo, text=True, env=baseline_env
    ).strip()
    if status:
        raise RuntimeError(f"Task workspace is dirty before the run {name}: {status}")
    prompt_body = (EVIDENCE / f"task-{task}.md").read_text(encoding="utf-8")
    prompt = (
        f"{COMMON_PROMPT}\n\n"
        f"Treat the current working directory as the repository root.\n\n"
        f"{prompt_body}"
    )
    (Path(trial["private_path"]) / "user-prompt.txt").write_text(
        prompt, encoding="utf-8"
    )
    return {
        **trial,
        **archive,
        "baseline_commit": baseline,
        "baseline_status": status,
        "root_instruction_bytes": len(root_instruction),
        "root_instruction_sha256": digest_bytes(root_instruction),
        "extra_context_sources": [
            {
                "path": section["path"],
                "start_line": section["start_line"],
                "end_line": section["end_line"],
                "sha256_raw": section["source_sha256"],
            }
            for section in (*curated_sources(task), skill_source())
        ] if condition == "A" else ([
            {
                "path": f"docs/evidence/ADR-044-I7-context/task-context-{task}.md",
                "sha256_raw": digest_bytes((EVIDENCE / f"task-context-{task}.md").read_bytes()),
            }
        ] if condition == "B" else []),
        "local_instruction_files_present": [
            {
                "path": name,
                "bytes": len(source.read_bytes()),
                "sha256_raw": digest_bytes(source.read_bytes()),
            }
            for name, source in LOCAL_CANDIDATES.items()
            if condition == "A" and name != "AGENTS.md"
        ],
        "instruction_source_documents": [
            {
                key: value
                for key, value in section.items()
                if key != "body"
            }
            for section in (*curated_sources(task), skill_source())
        ] if condition == "A" else [],
        "root_instruction_gitignore_rule": ignored,
        "prompt_sha256": digest_bytes(prompt.encode()),
        "files_sha256": tree_digest(repo, exclude={".git", "AGENTS.md", *instruction_paths(condition, task)}),
        "probe_sha256": digest_bytes(WATCHDOG_PROBE.encode("utf-8")) if task == "watchdog" else None,
    }


def tree_digest(repo, exclude):
    from hashlib import sha256 as digest
    from stat import S_ISLNK

    ignored = set(exclude)
    file_hashes = []
    for candidate in sorted(repo.rglob("*")):
        relative = candidate.relative_to(repo).as_posix()
        if candidate.is_dir() or any(
            relative == prefix or relative.startswith(prefix.rstrip("/") + "/")
            for prefix in ignored
        ):
            continue
        stat = candidate.lstat()
        if S_ISLNK(stat.st_mode):
            content = os.readlink(candidate).encode("utf-8")
        elif candidate.is_file():
            content = candidate.read_bytes()
        else:
            continue
        file_hashes.append(f"{relative}\0{digest(content).hexdigest()}\n")
    return digest_bytes("".join(file_hashes).encode("utf-8"))


def instruction_paths(condition, task):
    task_files = {
        "ci": {
            "docs/adr/ADR-044-development-workflow-automation.md",
            "docs/ADR-044-I3b-证据.md",
        },
        "watchdog": {
            "docs/adr/ADR-043-run-activity-liveness-and-tool-timeout.md",
            "docs/P2-架构迁移-实施计划与验收标准.md",
            "docs/M12-01-证据.md",
        },
    }
    return set(LOCAL_CANDIDATES) | task_files[task]


WATCHDOG_PROBE = (EVIDENCE / "probe.py").read_text(encoding="utf-8").split(
    "WATCHDOG_PROBE = r'''", 1
)[1].split("'''", 1)[0]


def main():
    seed = int.from_bytes(os.urandom(8), "big")
    if EVIDENCE.joinpath("preregistration.json").exists():
        raise RuntimeError("preregistration.json already exists")
    baselines = {task: build_baseline_store(task) for task in ("ci", "watchdog")}
    trials = [
        {
            "task": task,
            "condition": condition,
            "replication": replication,
            "run_id": f"r{index + 1:02d}{os.urandom(3).hex()}",
        }
        for task in ("ci", "watchdog")
        for condition in ("A", "B", "C")
        for replication in range(1, 4)
        for index in [0]
    ]
    random.Random(seed).shuffle(trials)
    result = []
    for order, trial in enumerate(trials, 1):
        trial["order"] = order
        trial_root = EXPERIMENT_ROOT / trial["run_id"]
        trial["private_path"] = str(trial_root)
        trial["repo_path"] = str(trial_root / "repo")
        trial_root.mkdir(parents=True, exist_ok=True)
        result.append(prepare_trial(trial))
    prepared = result
    public_runs = [
        {
            key: value
            for key, value in trial.items()
            if key not in {
                "repo_path",
                "private_path",
                "condition",
                "replication",
                "order",
                "root_instruction_bytes",
                "root_instruction_sha256",
                "instruction_source_documents",
                "extra_context_sources",
                "local_instruction_files_present",
            }
        }
        for trial in prepared
    ]
    sources = []
    for name, source in LOCAL_CANDIDATES.items():
        raw = source.read_bytes()
        sources.append({"path": name, "git": "ignored", "bytes": len(raw), "sha256_raw": digest_bytes(raw)})
    for task in ("ci", "watchdog"):
        for source in curated_sources(task):
            raw = (ROOT / source["path"]).read_bytes()
            sources.append({
                "path": source["path"],
                "git": "tracked",
                "bytes": len(raw),
                "sha256_raw": digest_bytes(raw),
                "excerpt": {key: value for key, value in source.items() if key != "body"},
            })
    sources.append({
        "path": REPOSITORY_SKILL,
        "git": "tracked",
        "bytes": (ROOT / REPOSITORY_SKILL).stat().st_size,
        "sha256_raw": skill_source()["source_sha256"],
        "delivery": "full text embedded in A's root instruction",
    })
    public = {
        "root": "<local-private-experiment-directory>",
        "model": "gpt-6.2-sol",
        "model_effort": "high",
        "coder_version": subprocess.check_output(
            ["codex", "--version"], cwd=ROOT, text=True
        ).strip(),
        "working_tree_head": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
        "baselines": baselines,
        "task_prompt_sha256": {task: digest_bytes((EVIDENCE / f"task-{task}.md").read_bytes()) for task in ("ci", "watchdog")},
        "reviewed_context_sha256": {task: digest_bytes((EVIDENCE / f"task-context-{task}.md").read_bytes()) for task in ("ci", "watchdog")},
        "required_source_documents": sources,
        "runs": sorted(public_runs, key=lambda trial: trial["run_id"]),
    }
    path = EVIDENCE / "preregistration.json"
    path.write_text(json.dumps(public, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    private = {
        "seed": seed,
        "schedule": [
            {
                **{
                    key: value
                    for key, value in trial.items()
                    if key not in {"private_path"}
                },
            }
            for trial in prepared
        ]
    }
    (EXPERIMENT_ROOT / "run-schedule.json").write_text(
        json.dumps(private, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(path)
    print(json.dumps(public, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
