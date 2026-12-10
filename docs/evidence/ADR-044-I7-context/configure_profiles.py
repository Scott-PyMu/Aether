"""Create isolated Codex profiles and provision offline trial toolchains."""

import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import tomllib


PERMISSION_PROFILE = "aether-audit"
TOOLCHAIN = "stable-x86_64-pc-windows-msvc" if os.name == "nt" else (
    f"stable-{platform.machine()}-unknown-linux-gnu"
)


def write_profile(
    trial,
    provider_lines=(),
    *,
    codex_executable=None,
    read_roots=(),
    shell_environment=None,
):
    repo = (trial / "repo").resolve(strict=True)
    profile_home = trial / "codex-home"
    profile_home.mkdir(exist_ok=True)
    profile_home.chmod(0o700)
    if shell_environment is not None:
        shell_environment = {
            **shell_environment,
            "CODEX_HOME": str(profile_home.resolve()),
        }
    filesystem = {":minimal": "read", str(repo): "write"}
    if codex_executable is not None:
        filesystem[str(codex_executable)] = "read"
        # The trial’s self-contained Git repository must accept the task commit.
        filesystem[str(repo / ".git")] = "write"
    filesystem.update({str(Path(root).resolve(strict=True)): "read" for root in read_roots})
    config = [
        f'default_permissions = "{PERMISSION_PROFILE}"',
        'approval_policy = "never"',
        "project_doc_max_bytes = 65536",
        'allow_login_shell = false',
        *provider_lines,
        "",
        *(["[windows]", 'sandbox = "mxc"', ""] if os.name == "nt" else []),
        f"[permissions.{PERMISSION_PROFILE}.filesystem]",
        *(f'{json.dumps(path, ensure_ascii=False)} = "{access}"' for path, access in filesystem.items()),
        "",
        f"[permissions.{PERMISSION_PROFILE}.network]",
        "enabled = false",
        "",
        f"[projects.{json.dumps(repo.as_posix(), ensure_ascii=False)}]",
        'trust_level = "trusted"',
        "",
        *(["[shell_environment_policy]", 'inherit = "core"', ""] if shell_environment else []),
        *(
            [
                "[shell_environment_policy.set]",
                *(
                    f"{json.dumps(key)} = {json.dumps(str(value))}"
                    for key, value in shell_environment.items()
                ),
                "",
            ]
            if shell_environment
            else []
        ),
    ]
    config_path = profile_home / "config.toml"
    config_path.write_text("\n".join(config), encoding="utf-8")
    config_path.chmod(0o600)


def provider_settings(config):
    source = tomllib.loads(config.read_text(encoding="utf-8"))
    provider_name = source["model_provider"]
    provider = source["model_providers"][provider_name]
    auth_headers = dict(provider.get("http_headers", {}))
    for header, environment_name in provider.get("env_http_headers", {}).items():
        value = os.environ.get(environment_name)
        if value:
            auth_headers[header] = value
    if not auth_headers.get("Authorization"):
        raise RuntimeError("The user-approved endpoint is missing configured model authentication")
    return [
        'model = "gpt-6.2-sol"',
        f"model_provider = {json.dumps(provider_name)}",
        'model_reasoning_effort = "high"',
        "",
        f"[model_providers.{json.dumps(provider_name)}]",
        f"name = {json.dumps(provider['name'])}",
        f"base_url = {json.dumps(provider['base_url'])}",
        f"wire_api = {json.dumps(provider['wire_api'])}",
        f"http_headers = {{ Authorization = {json.dumps(auth_headers['Authorization'])} }}",
    ]


def link_offline_runtime(runtime):
    cargo_home = runtime / "cargo"
    rustup_home = runtime / "rustup"
    shared_registry = Path.home() / ".cargo" / "registry"
    shared_toolchains = Path.home() / ".rustup" / "toolchains"
    if not shared_registry.is_dir() or not (shared_toolchains / TOOLCHAIN).is_dir():
        raise RuntimeError("The shared offline Cargo registry or Rust toolchain is unavailable")

    cargo_home.mkdir()
    (cargo_home / "registry").symlink_to(shared_registry, target_is_directory=True)
    rustup_home.mkdir()
    (rustup_home / "settings.toml").write_text(
        f'version = "12"\ndefault_toolchain = "{TOOLCHAIN}"\n', encoding="utf-8"
    )
    (rustup_home / "toolchains").symlink_to(shared_toolchains, target_is_directory=True)

    tool_bin = runtime / "bin"
    tool_bin.mkdir()
    for name in ("cargo", "rustc", "rustdoc", "rustfmt", "cargo-clippy", "clippy-driver", "rustup"):
        source = Path.home() / ".cargo" / "bin" / name
        if source.is_file():
            shutil.copy2(source, tool_bin / name)
    read_roots = [shared_registry, shared_toolchains, tool_bin]
    return cargo_home, rustup_home, read_roots


def provision_trial_runtime(repo):
    runtime = repo / ".git" / "audit-runtime"
    runtime.mkdir()
    if os.name == "nt":
        cargo_home = runtime / "cargo"
        rustup_home = runtime / "rustup"
        cargo_home.mkdir(parents=True)
        shutil.copytree(Path.home() / ".cargo" / "registry", cargo_home / "registry")
        rustup_home.mkdir(parents=True)
        shutil.copyfile(Path.home() / ".rustup" / "settings.toml", rustup_home / "settings.toml")
        shutil.copytree(
            Path.home() / ".rustup" / "toolchains" / TOOLCHAIN,
            rustup_home / "toolchains" / TOOLCHAIN,
        )
        return cargo_home, rustup_home, []

    return link_offline_runtime(runtime)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--codex-executable", type=Path)
    args = parser.parse_args()
    codex_executable = args.codex_executable.resolve(strict=True) if args.codex_executable else None
    experiment_root = Path(os.environ["AETHER_ABLATION_ROOT"]).resolve(strict=True)
    if args.preflight:
        preflight = experiment_root / "preflight"
        if (preflight / "repo").resolve(strict=True).parent != preflight:
            raise RuntimeError("The sandbox preflight checkout escaped its directory")
        write_profile(preflight, codex_executable=codex_executable)
        return

    provider_lines = provider_settings(Path.home() / ".codex" / "config.toml")
    trial_dirs = [
        trial_dir
        for trial_dir in sorted(experiment_root.iterdir())
        if trial_dir.name != "preflight" and (trial_dir / "repo" / ".git").is_dir()
    ]
    if len(trial_dirs) != 18:
        raise RuntimeError(f"Expected 18 isolated task repositories, found {len(trial_dirs)}")

    for trial_dir in trial_dirs:
        repo = trial_dir / "repo"
        if not repo.resolve().is_relative_to(experiment_root):
            raise RuntimeError("A trial repository is outside the protected experiment root")
        cargo_home, rustup_home, read_roots = provision_trial_runtime(repo)
        write_profile(
            trial_dir,
            provider_lines,
            codex_executable=codex_executable,
            read_roots=read_roots,
        )
    configured = [trial_dir / "codex-home" / "config.toml" for trial_dir in trial_dirs]
    if any(not profile.is_file() for profile in configured):
        raise RuntimeError("A per-run Codex profile was not created")
    print("18 isolated Codex profiles configured.")


if __name__ == "__main__":
    main()
