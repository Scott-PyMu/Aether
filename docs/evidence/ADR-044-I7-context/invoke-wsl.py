"""Launch WSL preflight or trials, releasing provider credentials only after preflight."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tomllib
import uuid


HERE = Path(__file__).resolve().parent
REPOSITORY = HERE.parents[2]
BUNDLE = REPOSITORY / "target" / "adr044-wsl-ablation.bundle"
RUNNER = HERE / "run-wsl.py"
DISTRIBUTION = "Ubuntu"


def wsl_home() -> str:
    completed = subprocess.run(
        ["wsl.exe", "--distribution", DISTRIBUTION, "--exec", "python3", "-c", "from pathlib import Path; print(Path.home())"],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return completed.stdout.strip()


def provider_payload() -> bytes:
    source = tomllib.loads(
        (Path.home() / ".codex" / "config.toml").read_text(encoding="utf-8")
    )
    name = source["model_provider"]
    provider = source["model_providers"][name]
    headers = dict(provider.get("http_headers", {}))
    for header, environment_name in provider.get("env_http_headers", {}).items():
        value = os.environ.get(environment_name)
        if value:
            headers[header] = value
    authorization = headers.get("Authorization")
    if not authorization:
        raise RuntimeError("The locally configured model provider has no Authorization header")
    return (
        json.dumps(
            {
                "provider": {
                    "id": name,
                    "name": provider["name"],
                    "base_url": provider["base_url"],
                    "wire_api": provider["wire_api"],
                    "authorization": authorization,
                }
            },
            ensure_ascii=False,
        )
        + "\n"
    ).encode("utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("preflight-only", "run-trials", "score-only"))
    parser.add_argument("--root")
    parser.add_argument("--instruction-archive", help="Path to the historical harness on the WSL host")
    args = parser.parse_args()
    if args.mode == "run-trials" and not args.instruction_archive:
        parser.error("run-trials requires --instruction-archive")
    if not BUNDLE.is_file():
        subprocess.run(
            [
                "git",
                "bundle",
                "create",
                str(BUNDLE),
                "HEAD",
                "origin/main",
                "a11b6ab^",
                "bff3a0b^",
            ],
            cwd=REPOSITORY,
            check=True,
            capture_output=True,
        )
    subprocess.run(
        ["git", "bundle", "verify", str(BUNDLE)],
        cwd=REPOSITORY,
        check=True,
        capture_output=True,
    )
    current_head = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=REPOSITORY,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    bundle_heads = subprocess.run(
        ["git", "bundle", "list-heads", str(BUNDLE)],
        cwd=REPOSITORY,
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    if current_head not in bundle_heads:
        raise RuntimeError("The local baseline bundle does not contain the current source commit")
    if not RUNNER.is_file():
        raise RuntimeError("WSL runner source is missing")
    if args.mode == "score-only":
        if not args.root:
            raise RuntimeError("Score-only mode requires the existing private experiment root")
        root = args.root
    else:
        run_name = "ADR-044-I7-context-" + uuid.uuid4().hex
        root = f"{wsl_home()}/.cache/aether-ablation/{run_name}"
    wsl_runner = str(RUNNER).replace("E:\\", "/mnt/e/").replace("\\", "/")
    wsl_bundle = str(BUNDLE).replace("E:\\", "/mnt/e/").replace("\\", "/")
    command = [
        "wsl.exe",
        "--distribution",
        DISTRIBUTION,
        "--exec",
        "python3",
        wsl_runner,
        "--root",
        root,
        "--bundle",
        wsl_bundle,
    ]
    if args.mode == "preflight-only":
        command.append("--preflight-only")
        completed = subprocess.run(command, check=False)
        if completed.returncode:
            raise SystemExit(completed.returncode)
        return

    if args.mode == "score-only":
        command.append("--score-only")
        subprocess.run(command, input=provider_payload(), check=True)
        return

    command.extend(["--instruction-archive", args.instruction_archive])
    process = subprocess.Popen(
        command,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )
    assert process.stdin is not None
    assert process.stdout is not None
    try:
        preflight_passed = False
        for line in process.stdout:
            print(line, end="", flush=True)
            if line.startswith("WSL_SANDBOX_PREFLIGHT="):
                result = json.loads(line.split("=", 1)[1])
                preflight_passed = result.get("passed") is True
                if not preflight_passed:
                    break
                payload = provider_payload()
                process.stdin.buffer.write(payload)
                process.stdin.flush()
                process.stdin.close()
        if not preflight_passed:
            if process.poll() is None:
                process.stdin.close()
            raise RuntimeError("WSL sandbox preflight did not pass. No solver started.")
        exit_code = process.wait()
        if exit_code:
            raise SystemExit(exit_code)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        if not process.stdin.closed:
            process.stdin.close()


if __name__ == "__main__":
    main()
