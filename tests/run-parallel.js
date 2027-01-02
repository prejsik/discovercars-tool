"use strict";

// Runs the commands of an npm script (joined with "&&") in parallel, each one once:
//   node tests/run-parallel.js test:all:serial
// package.json stays the only list of tests. JOBS limits the number of commands at once.
// SHARD=2/4 runs the second of four parts of about equal length, one part per CI machine.
const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

// Seconds on a GitHub runner, 2.01.2027. They decide the order and the split between machines,
// never which tests run: a missing or stale entry only makes the run less even.
const SECONDS = {
  "run-excel-rate-updater-tests.py": 90, // about 20 s; the extra weight keeps other tests off its machine
  "run-collection-progress-tests.js": 14,
  "run-offer-integrity-tests.js": 13,
  "run-pipeline-tests.js": 13,
  "run-pricing-policy-tests.py": 12, // split between four processes, so it takes about 5 s of a free machine
  "impact-preview-perf-parity.test.mjs": 10,
  "run-discovercars-tests.js": 9,
  "run-report-ui-tests.js": 9,
  "recommended-sort.test.js": 9,
  "impact-preview.test.mjs": 6,
  "price-top1-dom.test.js": 4,
  "api-only-integration.test.js": 4,
  "test_api_only_constraints.py": 2
};
const secondsOf = (command) => SECONDS[command.split("/").pop()] ?? 1;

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

/** Longest first, so that none of them starts last and stretches the whole run. */
function slowestFirst(commands) {
  return [...commands].sort((a, b) => secondsOf(b) - secondsOf(a));
}

/** Gives each command, longest first, to the least loaded part, so every command is in exactly one part. */
function selectShard(commands, shard = "1/1") {
  const [, index, count] = (/^([1-9]\d*)\/([1-9]\d*)$/.exec(shard) || []).map(Number);
  if (!count || index > count || count > commands.length) throw new Error(`Invalid SHARD: ${shard}`);
  const parts = Array.from({ length: count }, () => ({ seconds: 0, commands: [] }));
  for (const command of slowestFirst(commands)) {
    const part = parts.reduce((least, item) => (item.seconds < least.seconds ? item : least));
    part.commands.push(command);
    part.seconds += secondsOf(command);
  }
  return parts[index - 1].commands;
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
  const commands = selectShard(expandScript(scripts, process.argv[2] || "test:all:serial"), process.env.SHARD || "1/1");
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
