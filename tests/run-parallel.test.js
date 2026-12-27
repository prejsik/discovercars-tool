"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const YAML = require("yaml");
const { expandScript, runAll, selectShard, slowestFirst } = require("./run-parallel.js");
const { excelTestNeeded } = require("./excel-test-needed.js");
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

test("the CI machines together run every command exactly once", () => {
  const all = expandScript(scripts, "test:all:serial");
  const workflow = fs.readFileSync(path.join(__dirname, "../.github/workflows/discovercars-ci.yml"), "utf8");
  const shards = YAML.parse(workflow).jobs.test.strategy.matrix.shard;
  assert.deepEqual(shards, shards.map((_, index) => `${index + 1}/${shards.length}`), "the workflow starts every part");
  assert.deepEqual(shards.flatMap((shard) => selectShard(all, shard)).sort(), [...all].sort());
  assert.deepEqual(selectShard(all, "1/3"), ["python tests/run-excel-rate-updater-tests.py baseline"], "the machine without a browser gets only the full tariff test");
  assert.deepEqual(selectShard(all), slowestFirst(all));
  for (const shard of ["0/3", "4/3", "3", "excel", "1/0", `1/${all.length + 1}`]) {
    assert.throws(() => selectShard(all, shard), /Invalid SHARD/, shard);
  }
});

test("the Excel test is skipped only when every changed file is unrelated to it", () => {
  assert.equal(excelTestNeeded(["rules-panel/src/App.jsx", "src/reportHtml.js", "tests/run-pipeline-tests.js", "README.md"]), false);
  for (const file of ["tools/update_excel_rates.py", "input/mm-cars-rental-rates-inclusive-fp.xlsx", "excel-rate-update.config.example.json",
    "locations.config.json", "package.json", "tests/run-excel-rate-updater-tests.py", "tests/excel_test_fixtures.py",
    ".github/workflows/discovercars-ci.yml", "new-folder/file.js", "input/README.md"]) {
    assert.equal(excelTestNeeded(["src/reportHtml.js", file]), true, file);
  }
  assert.equal(excelTestNeeded([]), true, "an empty comparison runs the test");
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
