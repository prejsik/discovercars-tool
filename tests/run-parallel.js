"use strict";

// Runs the commands of an npm script (joined with "&&") in parallel, each one once:
//   node tests/run-parallel.js test:all:serial
// package.json stays the only list of tests. JOBS limits the number of commands at once.
// SHARD=excel runs only the longest command and SHARD=rest all the others, for two CI machines.
const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

// Longest first, so that none of them starts last and stretches the whole run.
const SLOWEST_FIRST = [
  "run-excel-rate-updater-tests.py",
  "run-collection-progress-tests.js",
  "run-discovercars-tests.js",
  "run-pricing-policy-tests.py",
  "run-offer-integrity-tests.js",
  "run-excel-preflight-isolation-tests.py",
  "price-top1-dom.test.js",
  "recommended-sort.test.js",
  "impact-preview.test.mjs"
];

/** Expands nested "npm run x" and splits "node --test a b" into one command per file; repeats are dropped. */
function expandScript(scripts, name, seen = new Set()) {
  if (!Object.hasOwn(scripts, name)) throw new Error(`Unknown npm script: ${name}`);
  if (seen.has(name)) throw new Error(`npm script calls itself: ${name}`);
  const commands = scripts[name].split("&&").map((part) => part.trim()).flatMap((command) => {
    const nested = command.match(/^npm (?:run )?([\w:-]+)$/);
    if (nested) return expandScript(scripts, nested[1], new Set([...seen, name]));
    const files = command.match(/^node --test ((?:[^\s-]\S*\s*)+)$/);
    return files ? files[1].trim().split(/\s+/).map((file) => `node --test ${file}`) : [command];
  });
  return [...new Set(commands)];
}

function slowestFirst(commands) {
  const rank = (command) => {
    const index = SLOWEST_FIRST.findIndex((file) => command.endsWith(`/${file}`));
    return index === -1 ? SLOWEST_FIRST.length : index;
  };
  return [...commands].sort((a, b) => rank(a) - rank(b));
}

/** Every command is in exactly one of "excel" and "rest", so a new test can never be left out. */
function selectShard(commands, shard = "all") {
  const isExcel = (command) => command.endsWith(`/${SLOWEST_FIRST[0]}`);
  const shards = { all: commands, excel: commands.filter(isExcel), rest: commands.filter((command) => !isExcel(command)) };
  if (!Object.hasOwn(shards, shard) || !shards[shard].length) throw new Error(`Unknown or empty SHARD: ${shard}`);
  return shards[shard];
}

function runCommand(command, cwd) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const chunks = [];
    const child = spawn(command, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    const finish = (code) => resolve({
      command, ok: code === 0, code, seconds: (Date.now() - startedAt) / 1000, output: Buffer.concat(chunks).toString("utf8")
    });
    child.on("error", (error) => { chunks.push(Buffer.from(`${error.stack}\n`)); finish(-1); });
    child.on("close", finish);
  });
}

async function runAll(commands, { jobs, cwd, log = console.log }) {
  const queue = [...commands];
  const results = [];
  await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    while (queue.length) {
      const result = await runCommand(queue.shift(), cwd);
      results.push(result);
      log(`${result.ok ? "PASS" : "FAIL"} ${result.seconds.toFixed(1).padStart(6)} s  ${result.command}`);
    }
  }));
  return results;
}

async function main() {
  const root = path.resolve(__dirname, "..");
  const { scripts } = require(path.join(root, "package.json"));
  const commands = selectShard(slowestFirst(expandScript(scripts, process.argv[2] || "test:all:serial")), process.env.SHARD || "all");
  const jobs = Number(process.env.JOBS) || Math.max(2, Math.min(6, os.availableParallelism()));
  const startedAt = Date.now();
  const results = await runAll(commands, { jobs, cwd: root });
  const failed = results.filter((result) => !result.ok);
  for (const result of failed) console.log(`\n--- ${result.command} (exit ${result.code})\n${result.output}`);
  console.log(`\n${results.length - failed.length}/${commands.length} passed in ${((Date.now() - startedAt) / 1000).toFixed(1)} s (${jobs} at once)`);
  for (const result of failed) console.log(`FAILED ${result.command}`);
  if (failed.length || results.length !== commands.length) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack || error);
    process.exitCode = 1;
  });
}

module.exports = { expandScript, runAll, selectShard, slowestFirst };
