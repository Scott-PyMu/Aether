#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rules = JSON.parse(readFileSync(path.join(root, "docs/ops/architecture-rules.json"), "utf8"));
  const output = execFileSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version", "1"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const metadata = JSON.parse(output);
  const failures = checkDependencyGraph(metadata, rules);

  if (failures.length > 0) {
    console.error(`[architecture] FAIL ${failures.length} violation(s)`);
    for (const failure of failures) console.error(`  ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`[architecture] PASS workspace=${metadata.workspace_members.length} nodes`);
  }
}

export function checkDependencyGraph(metadata, policy) {
  const packages = Array.isArray(metadata?.packages) ? metadata.packages : [];
  const workspaceIds = new Set(metadata?.workspace_members ?? []);
  const workspacePackages = packages.filter((pkg) => workspaceIds.has(pkg.id));
  const byName = new Map(workspacePackages.map((pkg) => [pkg.name, pkg]));
  const failures = [];
  if (workspacePackages.length === 0) failures.push("workspace has no local packages");

  const allowedDependencies = policy.allowed_internal_dependencies;
  if (!allowedDependencies || typeof allowedDependencies !== "object" || Array.isArray(allowedDependencies)) {
    failures.push("architecture policy must list allowed internal dependencies for every package");
  } else {
    const knownInternalPackages = new Set(
      workspacePackages
        .map((pkg) => pkg.name)
        .filter((name) => (policy.internal_package_prefixes ?? []).some((prefix) => name.startsWith(prefix))),
    );
    for (const packageName of Object.keys(allowedDependencies)) {
      if (!byName.has(packageName)) failures.push(`architecture policy references missing package: ${packageName}`);
      if (!Array.isArray(allowedDependencies[packageName])) {
        failures.push(`architecture policy dependencies must be an array: ${packageName}`);
      }
      for (const dependency of allowedDependencies[packageName] ?? []) {
        if (!knownInternalPackages.has(dependency)) {
          failures.push(`architecture policy references missing internal dependency: ${packageName} -> ${dependency}`);
        }
      }
    }
    for (const packageName of knownInternalPackages) {
      if (!Object.hasOwn(allowedDependencies, packageName)) {
        failures.push(`architecture policy has no dependency rule for ${packageName}`);
      }
    }
    for (const workspacePackage of workspacePackages) {
      const allowed = new Set(allowedDependencies[workspacePackage.name] ?? []);
      for (const dependency of internalDependencies(workspacePackage, policy, byName)) {
        if (!allowed.has(dependency)) {
          failures.push(`${workspacePackage.name} has unlisted internal dependency ${dependency}`);
        }
      }
    }
  }

  for (const packageName of policy.packages_without_internal_dependencies ?? []) {
    if (!byName.has(packageName)) {
      failures.push(`required package is missing: ${packageName}`);
      continue;
    }
    for (const dependency of internalDependencies(byName.get(packageName), policy, byName)) {
      failures.push(`${packageName} must not depend on ${dependency}`);
    }
  }

  for (const packageName of policy.leaf_internal_packages ?? []) {
    if (!byName.has(packageName)) {
      failures.push(`required leaf package is missing: ${packageName}`);
      continue;
    }
    for (const dependency of internalDependencies(byName.get(packageName), policy, byName)) {
      failures.push(`${packageName} must remain a leaf and not depend on ${dependency}`);
    }
  }

  const forbidden = new Set(policy.forbidden_internal_packages ?? []);
  for (const workspacePackage of workspacePackages) {
    for (const dependency of internalDependencies(workspacePackage, policy, byName)) {
      if (forbidden.has(dependency)) {
        failures.push(`${workspacePackage.name} must not depend on retired crate ${dependency}`);
      }
    }
  }

  for (const edge of policy.forbidden_internal_edges ?? []) {
    const source = byName.get(edge.from);
    if (!source) {
      failures.push(`required package is missing: ${edge.from}`);
      continue;
    }
    if (internalDependencies(source, policy, byName).includes(edge.to)) {
      failures.push(`forbidden dependency edge ${edge.from} -> ${edge.to}`);
    }
  }

  return [...new Set(failures)].sort();
}

function internalDependencies(pkg, policy, workspacePackages) {
  const prefixes = policy.internal_package_prefixes ?? [];
  const forbiddenPackages = new Set(policy.forbidden_internal_packages ?? []);
  const workspaceNames = new Set(
    pkg.dependencies
      .map((dependency) => dependency.name)
      .filter((name) =>
        (workspacePackages.has(name) || forbiddenPackages.has(name))
        && prefixes.some((prefix) => name.startsWith(prefix)),
      ),
  );
  return [...workspaceNames].sort();
}
