#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function listFiles(relDir, ext) {
  const full = path.join(ROOT, relDir);
  if (!fs.existsSync(full)) return [];
  return fs
    .readdirSync(full, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(ext))
    .map((d) => path.join(full, d.name));
}

function run(cmd, args) {
  execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
}

const jsFiles = [
  ...listFiles("bin", ".mjs"),
  ...listFiles("lib", ".mjs"),
  ...listFiles("scripts", ".mjs"),
  ...listFiles("test", ".mjs"),
];
for (const file of jsFiles) {
  run(process.execPath, ["--check", file]);
}

const shFiles = [
  path.join(ROOT, "install.sh"),
  ...listFiles(path.join("skills", "crucible", "scripts"), ".sh"),
];
for (const file of shFiles) {
  run("sh", ["-n", file]);
}

const jsonFiles = [path.join(ROOT, "package.json"), ...listFiles("schemas", ".json")];
for (const file of jsonFiles) {
  JSON.parse(fs.readFileSync(file, "utf8"));
}

const jqFile = path.join(ROOT, "skills", "crucible", "scripts", "report.jq");
try {
  execFileSync("jq", ["--version"], { stdio: "ignore" });
  execFileSync("jq", ["--arg", "me", "check", "-f", jqFile], {
    cwd: ROOT,
    input: "[]",
    stdio: ["pipe", "ignore", "inherit"],
  });
} catch (err) {
  if (err?.code !== "ENOENT") throw err;
}

process.stdout.write(
  `check ok: ${jsFiles.length} js, ${shFiles.length} sh, ${jsonFiles.length} json\n`
);
