import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export function migrationHashes(root, migrations) {
  return Object.fromEntries(
    [...migrations].sort().map((name) => [
      name,
      createHash("sha256")
        .update(readFileSync(path.join(root, "migrations", name)))
        .digest("hex"),
    ]),
  );
}

export function currentMigrations(root) {
  return readdirSync(path.join(root, "migrations"))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();
}

export function resolveMigrationBase(root, requested = "", fallbackRef = "origin/main") {
  const explicit = typeof requested === "string" ? requested.trim() : "";
  if (explicit) {
    return /^[0-9a-f]{40}$/.test(explicit)
      ? { base: explicit, error: null }
      : { base: null, error: `AETHER_MIGRATION_BASE_REF must be a full Git commit SHA, actual ${explicit}` };
  }
  try {
    const base = execFileSync("git", ["rev-parse", "--verify", `${fallbackRef}^{commit}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{40}$/.test(base)
      ? { base, error: null }
      : { base: null, error: `${fallbackRef} must identify a full Git commit SHA, actual ${base}` };
  } catch {
    return { base: null, error: null };
  }
}

export function validatePublishedMigrations(root, expected, baseRef) {
  if (baseRef) return validateAgainstGitBase(root, baseRef);
  const errors = [];
  const hashes = expected?.file_sha256;
  if (!hashes || typeof hashes !== "object" || Array.isArray(hashes)) {
    return ["migration baseline must contain a file_sha256 object"];
  }

  const actualNames = currentMigrations(root);
  const expectedNames = Object.keys(hashes).sort();
  for (const name of expectedNames) {
    if (!/^\d{4}_.+\.sql$/.test(name)) {
      errors.push(`invalid published migration path ${name}`);
      continue;
    }
    const file = path.join(root, "migrations", name);
    let info;
    try {
      info = lstatSync(file);
    } catch {
      errors.push(`published migration is missing: ${name}`);
      continue;
    }
    if (!info.isFile()) {
      errors.push(`published migration must remain a regular file: ${name}`);
      continue;
    }
    const actual = migrationHashes(root, [name])[name];
    if (!/^[0-9a-f]{64}$/.test(hashes[name] ?? "") || actual !== hashes[name]) {
      errors.push(`published migration content changed: ${name}`);
    }
  }

  for (const name of actualNames) {
    if (!(name in hashes)) {
      errors.push(`migration has no published content baseline: ${name}`);
    }
  }
  return errors;
}

export function validateAgainstGitBase(root, baseRef) {
  const base = execFileSync(
    "git",
    ["rev-parse", "--verify", `${baseRef}^{commit}`],
    { cwd: root, encoding: "utf8" },
  ).trim();
  const listing = execFileSync(
    "git",
    ["ls-tree", "-rz", "--name-only", base, "--", "migrations"],
    { cwd: root, encoding: "buffer" },
  );
  const publishedNames = listing
    .toString("utf8")
    .split("\0")
    .filter((name) => /^migrations\/\d{4}_.+\.sql$/.test(name))
    .map((name) => name.slice("migrations/".length))
    .sort();
  const currentNames = new Set(currentMigrations(root));
  const errors = [];

  for (const name of publishedNames) {
    if (!currentNames.has(name)) {
      errors.push(`published migration is missing, renamed, or renumbered: ${name}`);
      continue;
    }
    const published = execFileSync(
      "git",
      ["show", `${base}:migrations/${name}`],
      { cwd: root, encoding: "buffer" },
    );
    const current = readFileSync(path.join(root, "migrations", name));
    if (!published.equals(current)) {
      errors.push(`published migration content changed: ${name}`);
    }
  }

  return errors;
}
