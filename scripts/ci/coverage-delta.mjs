#!/usr/bin/env node
/**
 * ADR-044 I3d: per-crate Rust line-coverage delta.
 *
 * Usage:
 *   node scripts/ci/coverage-delta.mjs --report <llvm-cov.json> \
 *     --base origin/main --head HEAD
 *   node scripts/ci/coverage-delta.mjs --report <llvm-cov.json> \
 *     --files "crates/aether-app/src/lib.rs,crates/aether-core/src/lib.rs"
 *   node scripts/ci/coverage-delta.mjs --report <llvm-cov.json> --update \
 *     --source "nightly coverage 2026-11-28"
 *
 * Input report: `cargo llvm-cov report --json --summary-only` (data[].files[]).
 * Baseline: docs/ops/coverage-baseline.json. A touched crate may not drop more
 * than `tolerance_pp` percentage points. Missing report/baseline is fail-closed.
 * Non-Rust paths (apps/desktop, packages/*) are covered by the TS coverage gate.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const reportPath = getArg("--report", "scripts/test/.tmp/m9-12/coverage/llvm-cov.json");
const baselinePath = getArg("--baseline", "docs/ops/coverage-baseline.json");
const base = getArg("--base", "main");
const head = getArg("--head", "HEAD");
const filesArg = getArg("--files", "");
const hasFiles = process.argv.includes("--files");
const update = process.argv.includes("--update");
const source = getArg("--source", `coverage-delta ${new Date().toISOString()}`);
const toleranceRaw = getArg("--tolerance", "");
const tolerance = toleranceRaw === "" ? null : Number(toleranceRaw);
const allowMissingBaseline = process.argv.includes("--allow-missing-baseline");

const reportAbsolute = path.resolve(root, reportPath);
if (!existsSync(reportAbsolute)) {
  console.error(`[adr-044-coverage] missing report: ${reportAbsolute}`);
  process.exit(2);
}
const current = aggregate(readReport(reportAbsolute));
const baseline = existsSync(path.resolve(root, baselinePath))
  ? JSON.parse(readFileSync(path.resolve(root, baselinePath), "utf8"))
  : null;
const tolerancePp =
  tolerance !== null && Number.isFinite(tolerance)
    ? tolerance
    : Number(baseline?.tolerance_pp ?? 0.5);

if (update) {
  const output = {
    schema: "aether.coverage-baseline.v1",
    source,
    generated_at: new Date().toISOString(),
    tolerance_pp: tolerancePp,
    crates: current,
  };
  writeFileSync(path.resolve(root, baselinePath), `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(`[adr-044-coverage] wrote ${Object.keys(current).length} crates to ${baselinePath}`);
  process.exit(0);
}

if (!baseline) {
  if (allowMissingBaseline) {
    console.log("[adr-044-coverage] NOTE baseline missing; allowed by --allow-missing-baseline");
    process.exit(0);
  }
  console.error(`[adr-044-coverage] missing baseline: ${baselinePath}`);
  process.exit(2);
}

const changed = hasFiles
  ? filesArg.split(",").map((item) => item.trim()).filter(Boolean)
  : gitChanged(base, head);
const touched = touchedCrates(changed);
if (touched.length === 0) {
  console.log("[adr-044-coverage] PASS no touched Rust crates");
  process.exit(0);
}

const failures = [];
for (const crate of touched) {
  const now = current[crate];
  const was = baseline.crates?.[crate];
  if (!now) {
    failures.push(`${crate}: missing from current coverage report`);
    continue;
  }
  if (!was) {
    failures.push(`${crate}: missing from baseline (run --update on main)`);
    continue;
  }
  const drop = Number((was.lines_percent - now.lines_percent).toFixed(2));
  if (drop > tolerancePp) {
    failures.push(
      `${crate}: ${now.lines_percent}% < baseline ${was.lines_percent}% (drop ${drop}pp > ${tolerancePp}pp)`,
    );
  } else {
    console.log(
      `PASS  ${crate}  ${now.lines_percent}%  baseline ${was.lines_percent}%  drop ${drop}pp`,
    );
  }
}

if (failures.length > 0) {
  console.error(`[adr-044-coverage] ${failures.length} failure(s):`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(
    `[adr-044-coverage] PASS touched=${touched.length} baseline=${baseline.source ?? "unknown"} tolerance=${tolerancePp}pp`,
  );
}

function readReport(file) {
  const raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  const data = Array.isArray(raw.data) ? raw.data : [];
  return data.flatMap((item) => (Array.isArray(item.files) ? item.files : []));
}

function aggregate(files) {
  const byCrate = new Map();
  for (const file of files) {
    const crate = crateOf(file.filename);
    if (!crate) continue;
    const lines = file.summary?.lines ?? {};
    const covered = Number(lines.covered ?? 0);
    const total = Number(lines.count ?? 0);
    const entry = byCrate.get(crate) ?? { lines_covered: 0, lines_total: 0 };
    entry.lines_covered += covered;
    entry.lines_total += total;
    byCrate.set(crate, entry);
  }
  const result = {};
  for (const [crate, entry] of byCrate) {
    result[crate] = {
      lines_covered: entry.lines_covered,
      lines_total: entry.lines_total,
      lines_percent:
        entry.lines_total === 0
          ? 0
          : Number(((entry.lines_covered / entry.lines_total) * 100).toFixed(2)),
    };
  }
  return result;
}

function crateOf(filename) {
  const value = String(filename).replace(/\\/g, "/");
  const match = value.match(/(?:^|\/)crates\/([^/]+)\//);
  return match ? match[1] : null;
}

function touchedCrates(files) {
  const set = new Set();
  for (const file of files) {
    const value = file.replace(/\\/g, "/");
    if (value === "Cargo.toml" || value === "Cargo.lock" || value.startsWith("migrations/")) {
      for (const crate of Object.keys(current)) set.add(crate);
      continue;
    }
    const match = value.match(/^crates\/([^/]+)\//);
    if (match) set.add(match[1]);
  }
  return [...set].sort();
}

function gitChanged(from, to) {
  const zero = /^0+$/.test(from ?? "");
  const range = from && !zero ? `${from}...${to}` : `${to}^..${to}`;
  try {
    return execFileSync("git", ["diff", "--name-only", range], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function getArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
