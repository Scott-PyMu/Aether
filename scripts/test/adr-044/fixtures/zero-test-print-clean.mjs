import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
process.stdout.write(readFileSync(path.join(root, "scripts", "test", "adr-044", "fixtures", "zero-test-clean.log"), "utf8"));
