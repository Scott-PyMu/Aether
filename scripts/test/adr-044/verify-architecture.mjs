#!/usr/bin/env node
import assert from "node:assert/strict";
import process from "node:process";

import { checkDependencyGraph } from "../../ci/verify-architecture.mjs";

const rules = {
  internal_package_prefixes: ["aether-"],
  allowed_internal_dependencies: {
    "aether-core": [],
    "aether-store": ["aether-core"],
    "aether-adapters": ["aether-core"],
    "aether-control": ["aether-core", "aether-store", "aether-security"],
    "aether-security": ["aether-core"],
    "aether-app": ["aether-core", "aether-store", "aether-security", "aether-adapters", "aether-control"],
    "aether-rpc": [],
    "aether-daemon": ["aether-app", "aether-core", "aether-rpc", "aether-store"],
  },
  packages_without_internal_dependencies: ["aether-core"],
  leaf_internal_packages: ["aether-rpc"],
  forbidden_internal_edges: [{ from: "aether-app", to: "aether-daemon" }],
  forbidden_internal_packages: ["aether-tauri"],
};

function metadata(graph) {
  const actualArchitecture = {
    "aether-core": [],
    "aether-store": ["aether-core"],
    "aether-adapters": ["aether-core"],
    "aether-security": ["aether-core"],
    "aether-control": ["aether-core", "aether-store", "aether-security"],
    "aether-app": ["aether-core", "aether-store", "aether-security", "aether-adapters", "aether-control"],
    "aether-rpc": [],
    "aether-daemon": ["aether-app", "aether-core", "aether-rpc", "aether-store"],
    ...graph,
  };
  const packages = Object.entries(actualArchitecture).map(([name, dependencies], index) => ({
    id: `${name} ${index}.0.0`,
    name,
    dependencies: dependencies.map((dependency) => ({ name: dependency })),
  }));
  return {
    packages,
    workspace_members: packages.map((pkg) => pkg.id),
  };
}

const cases = [
  ["actual architecture exceptions are allowed", {}, []],
  ["core internal dependency is rejected", { "aether-core": ["aether-store"] }, ["aether-core has unlisted internal dependency aether-store", "aether-core must not depend on aether-store"]],
  ["RPC package internal dependency is rejected", { "aether-core": [], "aether-rpc": ["aether-app"] }, ["aether-rpc has unlisted internal dependency aether-app", "aether-rpc must remain a leaf and not depend on aether-app"]],
  ["reverse storage-to-app edge is rejected", { "aether-store": ["aether-core", "aether-app"] }, ["aether-store has unlisted internal dependency aether-app"]],
  ["unlisted adapter-to-daemon edge is rejected", { "aether-adapters": ["aether-core", "aether-daemon"] }, ["aether-adapters has unlisted internal dependency aether-daemon"]],
  ["app daemon cycle edge is rejected", { "aether-core": [], "aether-rpc": [], "aether-app": ["aether-daemon"] }, ["aether-app has unlisted internal dependency aether-daemon", "forbidden dependency edge aether-app -> aether-daemon"]],
  ["retired Tauri crate is rejected", { "aether-core": [], "aether-app": ["aether-tauri"] }, ["aether-app has unlisted internal dependency aether-tauri", "aether-app must not depend on retired crate aether-tauri"]],
];

const failures = [];
for (const [name, graph, expected] of cases) {
  try {
    assert.deepEqual(checkDependencyGraph(metadata(graph), rules), expected);
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL ${name}\n${error.message}`);
  }
}

if (failures.length > 0) {
  console.error(`[architecture fixtures] FAIL ${failures.length}/${cases.length}`);
  process.exitCode = 1;
} else {
  console.log(`[architecture fixtures] PASS ${cases.length}/${cases.length}`);
}
