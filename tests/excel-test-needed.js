"use strict";

// Prints "needed=false" when no file changed by the pull request can affect
// tests/run-excel-rate-updater-tests.py, the longest test. That test reads only tools/, input/,
// the root JSON files and its own Python files. Anything not listed here means "needed=true".
const { execFileSync } = require("node:child_process");

const UNRELATED = [/^rules-panel\//, /^src\//, /^docs\//, /^manual-reports\//, /^tests\/[^/]+\.m?js$/, /^[^/]+\.md$/];

function excelTestNeeded(files) {
  return !files.length || files.some((file) => !UNRELATED.some((pattern) => pattern.test(file)));
}

/** In a pull request GitHub checks out a merge commit; its first parent is the base branch. */
function changedFiles(cwd = process.cwd()) {
  // --no-renames lists the old path too, so moving a file out of tools/ still counts.
  return execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"], { cwd, encoding: "utf8" })
    .split("\0").filter(Boolean);
}

if (require.main === module) {
  let needed = true;
  try {
    const files = changedFiles();
    needed = excelTestNeeded(files);
    console.error(`${files.length} changed files, Excel test ${needed ? "runs" : "skipped"}`);
  } catch (error) {
    console.error(`Cannot compare with the base branch, the Excel test runs: ${error.message}`);
  }
  console.log(`needed=${needed}`);
}

module.exports = { excelTestNeeded };
