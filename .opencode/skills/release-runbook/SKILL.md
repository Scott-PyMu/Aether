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
   - GitHub `environment: release` required reviewers;
   - the user's release checklist;
   - a second human reviewer (if absent, stable public release is blocked).
3. Tag push only builds/smokes; it never publishes.
4. Do not put a human gate on the nightly/beta cron path.
5. Record provider + CI cost in `docs/ops/cost-ledger.json`.
6. `docs/ops/quarantine.json` entries need owner + expiry; expired entries fail the quarantine check.
7. Never hide a failed beta/stable run; report infra/provider/adapter/regression classification.
8. Revert is manual; `scripts/ci/revert-plan.mjs` only prints a plan.

If a required secret/environment/second person is missing, stop and report — do not simulate a release.
