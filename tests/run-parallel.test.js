"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { expandScript, runAll, selectShard, slowestFirst } = require("./run-parallel.js");
const { scripts } = require("../package.json");

test("nested scripts are expanded, node --test files are split and repeats run once", () => {
  assert.deepEqual(expandScript({
    all: "npm test && npm run ui && node --test tests/a.test.js",
    test: "node tests/one.js && node --test tests/a.test.js tests/b.test.mjs",
    ui: "python tests/two.py && node tests/one.js"
  }, "all"), ["node tests/one.js", "node --test tests/a.test.js", "node --test tests/b.test.mjs", "python tests/two.py"]);
  assert.throws(() => expandScript({ a: "npm run missing" }, "a"), /Unknown npm script: missing/);
  assert.throws(() => expandScript({ a: "npm run b", b: "npm run a" }, "a"), /calls itself/);
});

test("the full set keeps every command of the serial scripts and never starts itself", () => {
  const all = expandScript(scripts, "test:all:serial");
  for (const name of ["test:serial", "test:report-ui", "test:excel", "test:rules-panel", "test:diagnostics"]) {
    for (const command of expandScript(scripts, name)) assert.ok(all.includes(command), `${name}: ${command}`);
  }
  assert.ok(all.every((command) => !/^npm |run-parallel\.js/.test(command)), all.join("\n"));
  assert.deepEqual([...slowestFirst(all)].sort(), [...all].sort());
});

test("the two CI machines together run every command exactly once", () => {
  const all = expandScript(scripts, "test:all:serial");
  assert.deepEqual(selectShard(all, "excel"), ["python tests/run-excel-rate-updater-tests.py"]);
  assert.deepEqual([...selectShard(all, "excel"), ...selectShard(all, "rest")].sort(), [...all].sort());
  assert.deepEqual(selectShard(all), all);
  assert.throws(() => selectShard(all, "excle"), /Unknown or empty SHARD/);
  assert.throws(() => selectShard(["node tests/one.js"], "excel"), /Unknown or empty SHARD/);
});

test("a failing or missing command is reported and does not stop the others", async () => {
  const results = await runAll(["node -e \"process.exit(3)\"", "node -e \"console.log('fine')\"", "no-such-command-here"],
    { jobs: 2, cwd: __dirname, log: () => {} });
  const byCommand = Object.fromEntries(results.map((result) => [result.command, result]));
  assert.equal(results.length, 3);
  assert.equal(byCommand["node -e \"process.exit(3)\""].code, 3);
  assert.equal(byCommand["node -e \"console.log('fine')\""].ok, true);
  assert.equal(byCommand["no-such-command-here"].ok, false);
});
