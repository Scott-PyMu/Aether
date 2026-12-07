# Aether Agent Operating Contract (English summary)

| Item | Content |
|---|---|
| Version | **v1.1 (2026-12-07, aligned with ADR-044 v1.1 single-maintainer stable; L0 auto-merge off until I7)** |
| Status | Approved operating contract; I1/I4/I5 complete; I2/I3/I7a/I7b/I8a/I6a landed; I6/I8 not fully closed |
| Canonical source | `docs/自动化开发流程.md` (Chinese) and `docs/adr/ADR-044-development-workflow-automation.md` |
| Scope | All AI coding/review agents and human contributors in this repository |

> This is a short English contract for agents. If it conflicts with the Chinese policy or ADR-044, the Chinese policy/ADR wins. If it conflicts with `AGENTS.md` hard constraints or the design document, stop and report. **Target state is not current state**: until I2–I8 pass their DoD, the current gates remain those in `AGENTS.md` §10.

## 1. Roles

- **Implementer**: writes code and unit tests; opens the PR; responds to verification failures. Does not write acceptance/integration tests, does not decide its own tier, does not modify frozen surfaces.
- **Verifier**: writes acceptance/integration tests from the spec/DoD/diff only; must not read the implementer's tests before writing; may reject. Different session and context from the implementer. Produces `docs/evidence/<task_id>/verifier-attestation.json` (session ID, model/provider, timestamp, spec hash, test PR/commit URL). The attestation must reference GitHub server-side author + event timestamp; squash-safe; local dates and self-written model fields are not trusted.
- **Adversarial reviewer**: reviews L2 ADRs and releases for counterexamples, security, rollback, and governance gaps. Advisory only; the user approves. Same-model review is preliminary only; L2 approval needs a different model/provider or a human adversarial review.
- **User**: confirms the spec once; merges L1/L2; approves L2 ADRs; publishes stable; resolves escalations.

## 2. Task contract

- Input: a manual prompt or task file, executed in a git worktree. No queue initially.
- One logical change per task.
- Spec fields: goal, non-goals, Given/When/Then acceptance, impact, tier, test plan, rollback. Store it at `docs/evidence/<task_id>/spec.md` with a SHA-256; the user's approval goes to `approval.json`.
- The user confirms the spec once. If the spec becomes ambiguous or acceptance must change, stop and escalate.
- No executable acceptance scenario = not automatable; return to the user.
- PR size decides **auto-merge eligibility**, not whether work can proceed:
  - first 50 tasks (human merge): no hard cap, soft target 400 lines/10 files;
  - L0: >400/10 automatically downgrades to L1;
  - L1: >800/20 requires stacked PRs or a recorded size exception;
  - L2: no line cap, but ADR + human review.
  - Generated files/lockfiles/fixtures are excluded.

## 3. Tiers (fail-closed)

| Tier | Scope | Merge authority |
|---|---|---|
| L0 | internal implementation/refactor/tests; no frozen surface; **explicit allowlist only** | auto-merge after trust thresholds |
| L1 | contract-adjacent module behavior/non-frozen internal API | human merge |
| L2 | frozen surface: migrations/schema, event types, wire protocol, command surface/generated artifacts, permission gateway, dependencies, release config, enforcement scripts/tests, contract thresholds | user approves ADR, then merge |
| L3 | secrets, security policy, public release | fully human; agent checklist only |

Tier is computed by machine-readable path rules. Agents must not self-classify. **Unknown path → L2**, never L0. Hitting an L2 path automatically raises the effective tier and lowers autonomy. Frozen surfaces include `**/Cargo.toml`, `**/package.json`, `crates/aether-core/src/event.rs` (there is no `events/**` directory), `crates/aether-control/src/permission.rs`, `crates/aether-app/src/adapter_executor.rs`, `packages/adapter-sdk/src/{framing,protocol}.ts`, `apps/desktop/electron/**`, `scripts/ci/**`, and gate-referenced `scripts/test/**`. Modifying an existing test assertion/gate is L2; adding a new non-frozen test file is L1 unless it weakens a gate. Contract thresholds (30min idle, startup budgets, 7d+1h, 64MB artifact, 30-day retention) are L2, not "constant tuning". Non-frozen product code not on the L0 allowlist defaults to L1; new top-level or unclassifiable paths are L2; governance docs (AGENTS/design/plans/ADRs/UI-UX) are L2 + user approval + local hash. The L0 allowlist is `docs/ops/l0-allowlist.json` (L1); expanding it is an L1 human-merged PR.

## 4. Verification

**PR layer (merge gate)**

- All user-visible features run on Mock Electron + real `aetherd`.
- `ui-feature-manifest` must cover all 29 UI-UX anchors and all P0–P2 user-visible flows. An unregistered UI path fails; orphan tests fail. Every manifest entry must have a test that passes. Features touching tools/permissions also need a denial/error path.
- Key screens use Playwright `toHaveScreenshot` (`test-results/screenshots`, human-reviewed, not pixel-perfect).
- A PR touching renderer/UI must add/update a manifest entry and test, or explicitly assert "no user-visible change".

**Nightly layer (does not block PRs)**

- Claude: full UI every night.
- Codex/DSH: adapter-sensitive subset nightly; each gets one full-UI night per week.
- An adapter-touching PR runs the affected adapter's full UI or affected feature set before merge.
- Until the real Electron + real `aetherd` + real adapter harness exists, use the existing wire-level real-adapter scripts.
- Schedule: 00:00 UTC+8 = 16:00 UTC, GitHub scheduled workflow; Windows first; macOS only release/canary.
- Assertions: terminal state, sentinel, delta concatenation, 300s harness/test timeout (not product run timeout), N=20 runs ≥95%. No golden transcripts. Provider outage is `infra`, not an adapter regression. N runs are independent statistical runs, not retries.

**Adapter PR smoke**

- Real CLI + local fake upstream; no secret; 5–15 minutes.
- Path mapping: specific adapter package → that adapter; `adapter-sdk`/`adapter-host`/`aether-adapters`/protocol → all three.

**No silent green**

- `AETHER_REQUIRE_*_ADAPTER=1` in CI; no `--skip-*` in the PR gate.
- Every `#[ignore]` needs owner/reason/expiry; a new skip fails. I2 backfills the **19** existing ignore attributes (7 comment mentions are not counted); I3 adds an ignore-count ratchet.
- Zero executed tests fails; touched-crate coverage must not drop; test-count ratchet; baseline in `docs/ops/ratchets.json`.
- Zero automatic retries. Any retry is explicit and must record a reason. Pass-on-retry is a flake, not green. Two consecutive flakes → quarantine with owner/expiry.

**Independent + reverse verification**

- Implementer writes unit tests only; verifier writes acceptance/integration tests from the spec.
- The verifier attestation must reference a GitHub server-side PR/commit URL + author + event timestamp; squash-safe. Local dates and self-written model fields are not trusted.
- **L0 auto-merge is off until I7.** After I7, it requires server-side attestation + a human spot-check; same-model verification is only allowed for L1/L2 with human merge.
- Every new acceptance/integration test must fail when the implementation is reverted; mandatory for L0/L1 user-visible changes.

## 5. CI and merge trust

- Target (after I3): branch protection requires one `gate` check, fanning out to:
  - `harness`: protocol/generated artifacts/lint/typecheck/tier/manifest;
  - `test`: unit + integration + coverage diff + reverse verification + ignore/test-count ratchets;
  - `e2e`: Mock E2E + adapter smoke (when affected).
- Path filters skip heavy jobs; `gate` always runs. Skipped counts as success only for explicitly excluded paths.
- I7 must snapshot branch protection to `docs/ops/branch-protection.json` before auto-merge is enabled.
- First 20 tasks serial; then at most 2 concurrent tasks, each in its own worktree, with path locks; L2 runs alone.
- First 50 tasks are human-merged. **L0 auto-merge remains off until I7**; I7 also snapshots branch protection. After I7, L0 auto-merge requires:
  - the last 30 merges with zero reverts;
  - zero nightly escapes (excluding infra);
  - a GitHub server-side verifier attestation or human spot-check;
  - a `merge-eligibility.json` snapshot.
  - One revert downgrades one level. The L0 allowlist starts narrow.
- Main red: auto-revert or freeze + incident. Audit chain: task → spec → PR → checks → merge → revert through the fixed evidence paths and commit hashes.
- No merge queue initially; add it above 5 PRs/day.
- Classify all 114 `verify:*` scripts into gate/nightly/release/retire; retire needs owner + reason. Do not delete tests to go faster.

## 6. Failure handling

**In-task (pre-merge)**

- Verifier rejection or red CI triggers an automatic fix loop; no re-confirmation of the spec; max 3 cycles.
- Stop immediately on: L2 path, spec ambiguity, missing credentials, two identical failures, untestable acceptance scenario.
- Escalation packet: spec excerpt, failing scenario, diff summary, evidence, options, cost so far.

**Post-merge**

| Situation | Action |
|---|---|
| infra/provider/flake | report only; quarantine |
| reproducible regression attributed to an auto-merged L0 PR | auto-revert first; then create a fix task; fix task needs one user spec confirmation |
| human-merged or attribution unclear | do not auto-revert; report + prepare revert branch + fix task; user decides |
| P0 path failure | freeze merges until the user decides |
| beta/stable failure | block publish; report only; fix via normal task |

Auto-revert applies only to auto-merged L0 PRs. L1/L2 revert authority stays with the user.

## 7. Release

- Channels: `main` nightly (Mock full + real adapter nightly) → weekly beta (real adapters full + installer smoke) → stable (Windows/Linux only; macOS temporarily unsupported and DMG not published; clean VM, 5.22GiB data).
- **Stable publish requires `workflow_dispatch` + `inputs.publish=true` + GitHub `environment: release` with required reviewers.** A single maintainer may self-review (`prevent_self_review=false`) with the risk acceptance `docs/evidence/ADR-044/single-maintainer-stable-release.json` and compensating controls; a second reviewer is recommended, not a hard blocker. Tag pushes build/smoke only and must not publish. The publish job must validate `GITHUB_REF_NAME` is `v*` and upload only the merged `SHA256SUMS.txt` (not per-platform same-named checksums). The environment reviewers are an external GitHub setting; I8 verifies them.
- Heavy tests never run on PRs. Release PR merges first, then tag.
- **Agents must never dispatch the release workflow, approve pending deployments, or create a GitHub Release.** Only the user performs those actions.
- The publish job must preflight: `ref_type == tag`, `v*` prefix, tag ancestor of `main`, `release-blockers.json blocked=false`, and a signed single-maintainer risk acceptance with review verdict != fail.
- Residual manual work: macOS stable is temporarily unsupported (DMG not published; signing/notarization required before future enablement), clean VM/no WebView2, real hardware boundaries, multi-GB data. AI generates the checklist; the user signs.
- Gate evidence reports are generated from machine evidence; the human writes the verdict.
- Human gates only on publish, never on cron.

## 8. Governance

- ADR is mandatory only for L2+; L0/L1 use a lightweight change record (PR description + evidence).
- The frozen-surface list is derived from the design document and machine-readable. Agents must not self-classify; unknown paths are L2.
- **Four-role scope**: future ADRs/releases no longer add a four-role gate. Existing references in `设计文档.md:827`, P2 `:679`, UI-UX `:10`, and ADR-039/040/043 are historical/already satisfied and are not retroactively rewritten. Already-scheduled M12/P2 exit clauses are satisfied by the existing ADR-043 signature; do not require a new four-role sign-off. Removing them retroactively requires a version-bump ADR.
- ADR-039/040/043 get a note only; signatures/body are not rewritten.
- L2 ADR: user's named approval + a different-source adversarial AI review. Same-source review is preliminary only.
- Release: user's named approval + different-source adversarial review + release checklist.
- Chinese remains the single source of truth. This English contract is a summary; machine-readable manifests take precedence over prose. Do not retro-translate frozen documents.
- Bus factor: single-maintainer risk is accepted and recorded in ADR-044. Stable release no longer requires a second human as a hard blocker; it requires the single-maintainer risk acceptance + self-review environment + compensating controls. A second reviewer is recommended and should be restored when available. Release runbook is a repo skill; credentials have a recovery path.
- Local gitignored docs (AGENTS/design/review requirements) are governance-level: user approval + freeze hash + local verification. CI absence is a known boundary; I7 decides whether to track/fail closed. Local docs cannot be git-reverted; rollback uses a pre-edit snapshot (`docs/ops/local-docs-backup-2026-11-28/`).
- Governance changes use ADRs and `ADR-044-I*` items. Product tasks continue to use `M<milestone>-<seq>`. AGENTS changes after this one need a new governance ADR or an ADR-044 amendment.

## 9. Pilot

- 20-task pilot, human-merged; record baseline; review after tasks 20 and 50.
- Task entry is manual for the pilot; evaluate GitHub Issues after 20 tasks.
- No hard cost cap during the pilot; record cost.
- Metrics: manifest pass rate 100%; manifest coverage ≥90% in 3 months; escaped regressions ≤ baseline; revert rate ≤5%; nightly green rate ≥90% excluding infra; human time per merged PR ≤50% of baseline.
- Baseline is measured during the pilot: human time = spec confirmation + merge + escalation response (minutes); escape = nightly/release defect attributed to a merged PR; infra = provider 5xx/timeout/auth/network/runner failures with recorded error codes.
