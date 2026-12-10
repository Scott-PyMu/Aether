#!/usr/bin/env node
/** ADR-044-I7-context. Published migration bytes and names are immutable. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  migrationHashes,
  resolveMigrationBase,
  validateAgainstGitBase,
  validatePublishedMigrations,
} from "../../ci/published-migrations.mjs";

const temp = mkdtempSync(path.join(os.tmpdir(), "aether-published-migrations-"));

function fixture(files, name = "repo") {
  const repo = path.join(temp, name);
  mkdirSync(path.join(repo, "migrations"), { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(path.join(repo, "migrations", name), contents);
  }
  return repo;
}

const original = {
  "0001_init.sql": "CREATE TABLE sessions (id TEXT);\n",
  "0002_runtime.sql": "ALTER TABLE sessions ADD COLUMN runtime_id TEXT;\n",
};

try {
  const repo = fixture(original);
  const expected = {
    schema: "aether.m9-01.migrations-baseline.v1",
    files: Object.keys(original).sort(),
    file_sha256: migrationHashes(repo, Object.keys(original)),
  };
  assert.deepEqual(validatePublishedMigrations(repo, expected), []);
  console.log("PASS unchanged released migration bytes");

  writeFileSync(path.join(repo, "migrations", "0001_init.sql"), `${original["0001_init.sql"]}-- changed\n`);
  assert.ok(validatePublishedMigrations(repo, expected).some((message) => message.includes("content changed: 0001_init.sql")));
  console.log("PASS content mutation is rejected");

  rmSync(path.join(repo, "migrations", "0001_init.sql"));
  writeFileSync(path.join(repo, "migrations", "0003_reused.sql"), original["0001_init.sql"]);
  const renameErrors = validatePublishedMigrations(repo, expected);
  assert.ok(renameErrors.some((message) => message.includes("published migration is missing: 0001_init.sql")));
  assert.ok(renameErrors.some((message) => message.includes("migration has no published content baseline: 0003_reused.sql")));
  console.log("PASS published names cannot be removed, renumbered or reused");

  const appended = Object.fromEntries(Object.entries(expected.file_sha256));
  const addedName = "0003_append.sql";
  writeFileSync(path.join(repo, "migrations", "0001_init.sql"), original["0001_init.sql"]);
  writeFileSync(path.join(repo, "migrations", "0002_runtime.sql"), original["0002_runtime.sql"]);
  rmSync(path.join(repo, "migrations", "0003_reused.sql"));
  writeFileSync(path.join(repo, "migrations", addedName), "CREATE INDEX idx_sessions_runtime ON sessions(runtime_id);\n");
  appended[addedName] = migrationHashes(repo, [addedName])[addedName];
  const upgraded = { schema: expected.schema, files: Object.keys(appended).sort(), file_sha256: appended };
  assert.deepEqual(validatePublishedMigrations(repo, upgraded), []);
  console.log("PASS a newly appended migration receives its own frozen hash");

  const lfRoot = path.join(temp, "lf");
  const eolRoot = path.join(temp, "eol");
  mkdirSync(path.join(lfRoot, "migrations"), { recursive: true });
  mkdirSync(path.join(eolRoot, "migrations"), { recursive: true });
  const sql = "CREATE TABLE sessions (id TEXT);\n";
  writeFileSync(path.join(lfRoot, "migrations", "0001_init.sql"), sql);
  writeFileSync(path.join(eolRoot, "migrations", "0001_init.sql"), sql.replaceAll("\n", "\r\n"));
  const eolBaseline = {
    schema: expected.schema,
    files: ["0001_init.sql"],
    file_sha256: migrationHashes(lfRoot, ["0001_init.sql"]),
  };
  assert.ok(validatePublishedMigrations(eolRoot, eolBaseline).some((message) => message.includes("content changed: 0001_init.sql")));
  console.log("PASS line-ending rewrite of published migration bytes is rejected");

  const versioned = fixture(original, "versioned");
  const git = (args) => execFileSync("git", args, { cwd: versioned, encoding: "utf8" }).trim();
  git(["init", "--quiet"]);
  git(["config", "user.name", "Published migration fixture"]);
  git(["config", "user.email", "migration-fixture@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["add", "--all"]);
  git(["commit", "--quiet", "-m", "immutable published baseline"]);
  const base = git(["rev-parse", "HEAD"]);
  assert.deepEqual(validateAgainstGitBase(versioned, base), []);
  console.log("PASS Git base preserves all published migration bytes");

  assert.deepEqual(resolveMigrationBase(versioned, base), { base, error: null });
  assert.match(resolveMigrationBase(versioned, "HEAD").error, /full Git commit SHA/);
  assert.deepEqual(resolveMigrationBase(versioned, ""), { base: null, error: null });
  git(["update-ref", "refs/remotes/origin/main", base]);
  assert.deepEqual(resolveMigrationBase(versioned, ""), { base, error: null });
  console.log("PASS migration base resolution uses explicit SHA and origin/main fallback");

  writeFileSync(path.join(versioned, "migrations", "0001_init.sql"), `${original["0001_init.sql"]}-- edited after release\n`);
  assert.ok(validateAgainstGitBase(versioned, base).some((message) => message.includes("content changed: 0001_init.sql")));
  console.log("PASS Git base rejects content mutation even when the generated baseline is re-recorded");

  git(["checkout", "--", "migrations/0001_init.sql"]);
  git(["mv", "--", "migrations/0002_runtime.sql", "migrations/0003_runtime.sql"]);
  assert.ok(validateAgainstGitBase(versioned, base).some((message) => message.includes("missing, renamed, or renumbered: 0002_runtime.sql")));
  console.log("PASS Git base rejects migration rename or renumber");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
