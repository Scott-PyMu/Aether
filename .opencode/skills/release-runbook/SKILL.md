---
name: release-runbook
description: Use when preparing or executing an Aether beta/stable release, checking release gates, installers, environment approval, rollback, cost ledger, or quarantine.
---

# Aether Release Runbook Skill

Read `docs/ops/release-runbook.md` before doing anything release-related.

Hard rules:

1. Beta is weekly and has **no human gate**; failures block publish, not merge.
2. Stable publish requires:
   - `workflow_dispatch` + `inputs.publish=true`;
   - a `v*` tag ref;
   - GitHub `environment: release` required reviewers (single maintainer may self-review);
   - the user's release checklist;
   - the single-maintainer risk acceptance `docs/evidence/ADR-044/single-maintainer-stable-release.json`; a second human reviewer is recommended, not a hard blocker.
3. Tag push only builds/smokes; it never publishes.
4. Do not put a human gate on the nightly/beta cron path.
5. Record provider + CI cost in `docs/ops/cost-ledger.json`.
6. `docs/ops/quarantine.json` entries need owner + expiry; expired entries fail the quarantine check.
7. Never hide a failed beta/stable run; report infra/provider/adapter/regression classification.
8. Revert is manual; `scripts/ci/revert-plan.mjs` only prints a plan.
9. **Agents must never dispatch the release workflow, approve pending deployments, or create a GitHub Release.** Only the user does.
10. Stable scope is Windows/Linux only; **macOS is temporarily unsupported and DMG must not be published**. Future enablement needs signing/notarization + a new approval/ADR and `release-support.json` update.
11. Publish preflight must pass: `ref_type == tag`, `v*`, tag ancestor of `main`, `release-blockers.json` clear, signed risk acceptance with review verdict != fail.

If a required secret/environment/risk acceptance is missing, stop and report — do not simulate a release. A second person is recommended; if absent, single-maintainer stable is allowed only after v1.1 risk acceptance.
