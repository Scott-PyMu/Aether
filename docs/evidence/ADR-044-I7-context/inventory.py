"""Index repository prose for human review without copying its contents."""

from collections import Counter
import csv
import gzip
from hashlib import sha256
from io import TextIOWrapper
import json
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[3]
OUTPUT = Path(__file__).resolve().parent
ROOT_RULES = {
    "agents.md", "agents.override.md", "claude.md", "claude.local.md", "gemini.md",
    "skill.md", ".cursorrules", ".windsurfrules", ".clinerules", "opencode.json",
    "opencode.jsonc", "开发要求.md", "评审要求.md", "copilot-instructions.md",
}
RULE_DIRS = {
    ".agents", ".claude", ".cline", ".clinerules", ".codex", ".cursor", ".opencode",
    ".windsurf", ".github/instructions", ".github/agents", ".github/prompts",
}
EXCLUSIONS = (
    ".git", "node_modules", "target", "build", "dist", "dist-out", "coverage",
    ".tmp", ".pnpm-store", "native-runtime",
)
SPEC_NAMES = {
    "需求文档.md", "设计文档.md", "实施计划与验收标准.md", "自动化开发流程.md",
    "p1-实施计划与验收标准.md", "p2-架构迁移-实施计划与验收标准.md", "ui-ux-设计规格.md",
    "后续实现计划.md", "m2-实施计划.md", "spec.md", "closeout-spec.md", "dod8-spec.md",
}
ARCHIVE = re.compile(r"证据|评审|复审|[三四五六]审|报告|签署|归档|^spike/|baseline/|^evidence/")
STATEMENT_SEPARATOR = re.compile(r"(?<=[。！？；])(?=\s*[^）】》\s])|(?<=\.)\s+(?=[A-Z][a-z])")
MACHINE_ACTION = re.compile(
    r"MUST|SHALL|required|must|enforc|check|lint|gate|test|拒绝|禁止|校验|检查|断言|"
    r"测试|阈值|不可|约束|^[-*] .*必须|verification|ratchet|never|回归|验收|不允许", re.I
)
HUMAN = re.compile(
    r"用户.*(?:批准|确认|裁定|授权)|人[工审]|对抗性.*评审|同源|净室|拷贝上游|"
    r"写出.*原因|权衡|trade.off|rationale|judgment|human|tradeoff|取舍|背景|"
    r"硬件实测|签名/公证|manual (?:review|approv)|方案比较", re.I
)


def read_names(cmd, valid_codes=(0,), input_bytes=None):
    result = subprocess.run(cmd, cwd=ROOT, input=input_bytes, capture_output=True, check=False)
    if result.returncode not in valid_codes:
        raise RuntimeError(f"{cmd[0]} failed: {result.stderr.decode(errors='replace')}")
    return set(result.stdout.decode("utf-8").strip("\0").split("\0")) - {""}


def in_scope(relative):
    lower = relative.lower()
    name = relative.rsplit("/", 1)[-1].lower()
    return (
        name.endswith((".md", ".mdc", ".markdown", ".rst", ".instructions", ".rules"))
        or name in ROOT_RULES
        or any(f"/{directory}/" in f"/{lower}/" for directory in RULE_DIRS)
    )


def doc_role(relative):
    lower = relative.lower()
    name = lower.rsplit("/", 1)[-1]
    if name in ROOT_RULES or name.endswith(".mdc") or any(
        f"/{directory}/" in f"/{lower}/" for directory in RULE_DIRS
    ) or name == "agent-operating-contract.en.md":
        return "agent"
    if lower.startswith("docs/adr/") or name in SPEC_NAMES or name.endswith("-spec.md"):
        return "normative"
    if ARCHIVE.search(lower.removeprefix("docs/")):
        return "archive"
    return "reference"


def statements(lines):
    fence = None
    group = []

    def emit(numbered):
        if not numbered:
            return
        value = " ".join(s.strip() for _, s in numbered)
        for index, part in enumerate(STATEMENT_SEPARATOR.split(value), 1):
            if part.strip():
                yield numbered[0][0], numbered[-1][0], index, part.strip()

    for line_number, line in enumerate(lines, 1):
        value = line.strip()
        marker = re.match(r"^(`{3,}|~{3,})", value)
        if fence:
            if marker and marker[1][0] == fence[1][0] and len(marker[1]) >= len(fence[1]):
                yield fence[0], line_number, 1, "[code-fence] " + fence[2]
                fence = None
            continue
        if marker:
            yield from emit(group)
            group = []
            fence = (line_number, marker[1], value[len(marker[1]):])
            continue
        if not value or re.match(r"^(?:#{1,6}\s+|[-*=]{3,}$|\|[| :\-]+$)", value):
            yield from emit(group)
            group = []
            continue
        if re.match(r"^(?:[-*+]\s|\d+[.)]\s|\||>)", value) or "\t" in value:
            yield from emit(group)
            group = []
            yield from emit([(line_number, value)])
            continue
        group.append((line_number, value))
    if fence:
        yield fence[0], len(lines), 1, "[code-fence] " + fence[2]
    yield from emit(group)


def classify(relative, role, start, content):
    for start_at, end_at, category, source in REVIEWED.get(relative, ()):
        if start_at <= start <= end_at:
            if HUMAN.search(content) and category == "enforceable":
                return "judgment", "reviewed-mixed-human", source
            return category, "reviewed-section", source
    if role == "archive":
        return "judgment", "archive-triage", "原始记录或结论，按需查阅"
    if HUMAN.search(content):
        return "judgment", "heuristic", "人工裁量或背景候选"
    if re.search(r"\b(?:cargo|pnpm)\s+(?:run |--filter \S+ )?(?:verify|build|lint|test|check|dev|generate)", content):
        return "duplicate", "heuristic", "核对任务脚本与 CI 入口"
    if content.startswith("[code-fence]"):
        return "enforceable", "heuristic", "核对代码示例或可结构化夹具"
    if MACHINE_ACTION.search(content):
        return "enforceable", "heuristic", "候选机制，待核对验收覆盖"
    return "judgment", "heuristic", "未识别权威代码来源，待复核"


# Ranges refer to the inventory snapshot. Mixed sections and their source links
# are expanded in findings.md before a deletion decision is made.
REVIEWED = {
    "AGENTS.md": [
        (7, 9, "duplicate", "README.md, Cargo.toml and apps/desktop/package.json"),
        (13, 18, "judgment", "required loading is a candidate for ablation"),
        (19, 19, "judgment", "clean-room source attribution"),
        (21, 25, "duplicate", "frozen manifests, ADR and sign-off history; mixed"),
        (27, 27, "judgment", "task to current scope and decision mapping"),
        (34, 37, "enforceable", "D2, Cargo metadata graph check proposed"),
        (38, 38, "enforceable", "verify:m9-14 retirement checks"),
        (41, 41, "enforceable", "Cargo.toml workspace Clippy lints"),
        (42, 42, "enforceable", "aether-app IPC signatures and routing fixtures"),
        (43, 43, "judgment", "whether default is semantically correct"),
        (46, 49, "enforceable", "D4 event pipeline, event type and failure tests"),
        (52, 55, "enforceable", "migrations, aether-store writer, published content check proposed"),
        (56, 56, "enforceable", "D3 budget with hardware-specific validation"),
        (59, 63, "enforceable", "verify:m1-10, verify:m9-09; OS-specific lifecycle"),
        (66, 70, "enforceable", "m9-03 and framing/major-version tests; boundary coverage review"),
        (73, 75, "enforceable", "aether-security path and permission tests"),
        (76, 76, "judgment", "D9 explicit trust boundary and phased product decision"),
        (79, 81, "enforceable", "protocol check, verify:error-codes, verify:m9-14"),
        (84, 85, "enforceable", "aether-security Keychain/redaction and supply-chain probes"),
        (88, 89, "enforceable", "deny.toml, cargo deny, pnpm check:licenses"),
        (90, 90, "judgment", "source provenance; similarity scan is partial"),
        (93, 93, "duplicate", "actual CI jobs and ADR-044 evidence"),
        (94, 99, "enforceable", "tier, CI ratchets, human and independent proof gaps; mixed"),
        (103, 106, "judgment", "freeze consent, product thresholds, historical decisions"),
        (107, 108, "enforceable", "tier-check and freeze manifests"),
        (109, 109, "judgment", "a changed assertion requires an adequacy decision"),
        (113, 119, "enforceable", "PR metadata and scope automation plus manual proof; mixed"),
        (120, 123, "judgment", "honest status, scope, escalation"),
        (129, 146, "enforceable", "CI, compiler and contract probes; proof gaps"),
        (154, 169, "duplicate", "repeats earlier clauses; leave rationale in authoritative ADR"),
        (170, 171, "enforceable", "D3 shared-state constraint; audit scope of type checks"),
        (175, 181, "judgment", "resolve ambiguous design or request product decision"),
        (187, 205, "duplicate", "Cargo manifests and docs/ops/tier-rules.json; compare gaps"),
        (206, 217, "judgment", "local freeze ownership and canonical source"),
        (223, 231, "judgment", "navigation is a candidate for domain-only context"),
        (239, 257, "duplicate", "package.json, CI workflow and run evidence"),
        (259, 268, "enforceable", "low-memory command parameters and real runtime checks"),
        (270, 270, "duplicate", "generator entry, source flags and M9 gate evidence; mixed"),
    ],
    "开发要求.md": [
        (1, 7, "judgment", "obsolete path references and scope for agent loading"),
        (9, 12, "enforceable", "evidence mapping and PR metadata"),
        (13, 20, "judgment", "same constraints as AGENTS; semantic decisions are manual"),
        (23, 27, "enforceable", "Git diff and structured verification summary"),
    ],
    "评审要求.md": [
        (1, 55, "judgment", "review scope and responsibilities"),
        (56, 77, "enforceable", "finding source and line-reference structure; accuracy still reviewed"),
        (78, 109, "judgment", "severity and delivery risk"),
        (110, 154, "enforceable", "requirement IDs, phase IDs, DoD traceability"),
        (155, 208, "judgment", "architecture coherence, tradeoffs and failure reasoning"),
        (209, 247, "enforceable", "structured tests and evidence coverage checks"),
        (248, 285, "enforceable", "mechanical cross-links, check actual contractual contradictions by review"),
        (286, 315, "judgment", "threat analysis and limits of dynamic verification"),
        (316, 373, "enforceable", "structured finding and decision schema"),
        (374, 427, "judgment", "independent judgment and adversarial review"),
    ],
    "设计文档.md": [
        (911, 941, "enforceable", "D4 event names, compare with Rust and protocol manifests"),
        (942, 1446, "duplicate", "DDL compare with migrations, preserve planned schema separately"),
        (1447, 1471, "enforceable", "acceptance probes and DoD, compare existing coverage"),
        (1472, 2000, "enforceable", "generated command schema and mapping tests"),
    ],
    "docs/agent-operating-contract.en.md": [
        (1, 200, "duplicate", "Chinese manual is authoritative, Codex ablation still required"),
    ],
}


def main():
    scan = ["rg", "--files", "--hidden", "--no-ignore", "-0"]
    for directory in EXCLUSIONS:
        scan.extend(("-g", f"!**/{directory}/**"))
    found = {item.replace("\\", "/") for item in read_names(scan)}
    paths = sorted(
        relative for relative in found
        if in_scope(relative)
    )
    tracked = read_names(["git", "ls-files", "--cached", "-z"])
    ignored = read_names(
        ["git", "check-ignore", "--stdin", "-z"], (0, 1),
        ("\0".join(paths) + "\0").encode("utf-8"),
    )
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    totals = Counter()
    with (
        (OUTPUT / "inventory.tsv").open("w", encoding="utf-8", newline="") as catalog,
        (OUTPUT / "claims.tsv.gz").open("wb") as claim_file,
        gzip.GzipFile(fileobj=claim_file, filename="", mode="wb", mtime=0) as compressed,
        TextIOWrapper(compressed, encoding="utf-8", newline="") as claims,
    ):
        catalog_csv = csv.writer(catalog, delimiter="\t", lineterminator="\n")
        claim_csv = csv.writer(claims, delimiter="\t", lineterminator="\n")
        catalog_csv.writerow(("path", "bytes", "sha256_raw", "git", "role", "lines", "duplicate", "enforceable", "judgment"))
        claim_csv.writerow(("path", "start_line", "end_line", "claim_index", "claim_sha256", "class", "review", "source_or_reason"))
        for relative in paths:
            raw = (ROOT / relative).read_bytes()
            lines = raw.decode("utf-8-sig").splitlines()
            role = doc_role(relative)
            counts = Counter()
            if relative.lower() in {"opencode.json", "opencode.jsonc"}:
                items = (
                    (number, number, 1, line.strip()) for number, line in enumerate(lines, 1)
                    if line.strip() and not re.fullmatch(r"[\[\]{} ,]+", line.strip())
                )
            else:
                items = statements(lines)
            for index, (start, end, _statement_number, value) in enumerate(items, 1):
                category, review, source = classify(relative, role, start, value)
                counts[category] += 1
                claim_csv.writerow((relative, start, end, index, sha256(value.encode("utf-8")).hexdigest(), category, review, source))
            status = "tracked" if relative in tracked else "ignored" if relative in ignored else "untracked"
            catalog_csv.writerow((relative, len(raw), sha256(raw).hexdigest(), status, role, len(lines), *(counts[k] for k in ("duplicate", "enforceable", "judgment"))))
            totals.update(counts)
            totals.update({"files": 1, "bytes": len(raw), f"files_{status}": 1, f"files_{role}": 1})
    if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip() != head:
        raise RuntimeError("HEAD moved during the inventory. Refresh the snapshot.")
    derivative_roots = (
        "dist-out/codex-i4-probe/home/skills/.system",
        "scripts/test/m10-02/.tmp/q5-real-cli/codex-home/skills/.system",
        "scripts/test/m10-02/.tmp/q5-real-delivery/codex-home/skills/.system",
        "dist-out/m10-gate-2026-11-19/tmp",
    )
    derivatives = []
    for prefix in derivative_roots:
        directory = ROOT / prefix
        if not directory.exists():
            continue
        for path in sorted(directory.rglob("*.md")):
            raw = path.read_bytes()
            relative = path.relative_to(ROOT).as_posix()
            name = relative.rsplit("/", 1)[-1]
            is_skill_document = "/skills/.system/" in relative
            is_generated_prompt = "system-prompt" in name
            if not is_skill_document and not is_generated_prompt:
                continue
            derivatives.append(
                {
                    "path": relative,
                    "bytes": len(raw),
                    "sha256_raw": sha256(raw).hexdigest(),
                    "status": "local generated/cache copy",
                    "kind": "skill or skill reference" if is_skill_document else "generated prompt cache",
                    "canonical_tracked_source": False,
                }
            )
    derivative_by_digest = Counter(item["sha256_raw"] for item in derivatives)
    for item in derivatives:
        item["identical_local_copy_count"] = derivative_by_digest[item["sha256_raw"]]
    derivatives.sort(key=lambda item: item["path"])
    with (OUTPUT / "inventory-derivatives.tsv").open("w", encoding="utf-8", newline="") as derivative_file:
        derivative_csv = csv.writer(derivative_file, delimiter="\t", lineterminator="\n")
        derivative_csv.writerow(("path", "bytes", "sha256_raw", "status", "kind", "canonical_tracked_source", "identical_local_copy_count"))
        for item in derivatives:
            derivative_csv.writerow(
                (
                    item["path"], item["bytes"], item["sha256_raw"], item["status"], item["kind"],
                    item["canonical_tracked_source"], item["identical_local_copy_count"],
                )
            )
    derivative_claims = Counter()
    with (
        (OUTPUT / "inventory-derivative-claims.tsv.gz").open("wb") as claim_file,
        gzip.GzipFile(fileobj=claim_file, filename="", mode="wb", mtime=0) as compressed,
        TextIOWrapper(compressed, encoding="utf-8", newline="") as claims_file,
    ):
        claim_csv = csv.writer(claims_file, delimiter="\t", lineterminator="\n")
        claim_csv.writerow(("path", "start_line", "end_line", "claim_index", "claim_sha256", "class", "review", "source_or_reason"))
        for derivative in derivatives:
            relative = derivative["path"]
            content = (ROOT / relative).read_bytes().decode("utf-8-sig").splitlines()
            for claim_index, (start, end, _number, value) in enumerate(statements(content), 1):
                category, review, source = classify(relative, "agent", start, value)
                derivative_claims[category] += 1
                claim_csv.writerow(
                    (
                        relative, start, end, claim_index,
                        sha256(value.encode("utf-8")).hexdigest(), category, review, source,
                    )
                )
    (OUTPUT / "inventory-summary.json").write_text(
        json.dumps(
            {
                "head": head,
                "scope": "working-tree bytes",
                "totals": totals,
                "local_generated_prompt_and_skill_derivatives": len(derivatives),
                "local_generated_prompt_and_skill_derivative_bytes": sum(item["bytes"] for item in derivatives),
                "derivative_distinct_content_count": len(derivative_by_digest),
                "local_generated_derivative_claims": sum(derivative_claims.values()),
                "local_generated_derivative_claim_categories": dict(derivative_claims),
            },
            indent=2,
        ) + "\n",
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
