import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const { buildPricingRecommendations } = require("../src/pricingRecommendations.js");
const adapter = await import("../rules-panel/server/impact-preview.mjs");
const { readSnapshot } = await import("../rules-panel/server/snapshot.mjs");
const job = await import("../rules-panel/server/run-preview-job.mjs");

const normalizeScript = join(root, "rules-panel/server/impact_normalize.py");
const previewScript = join(root, "rules-panel/server/impact_preview.py");
const pythonBin = process.env.PYTHON ?? "python";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function runNormalize(source, target) {
  return spawnSync(pythonBin, [normalizeScript, source, target], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
  });
}

async function createPreviewFixture(t, count = 8, { scenarioIdSuffix = "" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "impact-parity-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = new Date();
  const workbook = join(dir, "baseline.xlsx");
  execFileSync(pythonBin, [join(root, "tests/impact-preview-fixture.py"), workbook, String(count)], { windowsHide: true });
  const documents = {
    pricing: { pricing: { brokerMarkupCalibration: { enabled: false, manualOnly: true } } },
    excel: {
      worksheet: "Sheet1",
      apply_groups: ["CDMV"],
      excluded_groups: [],
      omitted_group_zones: {},
      minimum_rates: { global_min_pln_day: 0, bands: [], scoped_overrides: [] },
      group_rate_adjustments_pln_day: {},
      group_price_parity: { enabled: false },
      city_top1_airport_cap: { enabled: false },
      normalize_pickup_end_to_start: false,
      pickup_date_expansion: { enabled: false },
      broker_markup_learning: { enabled: false },
    },
    locations: {
      schema_version: 1,
      locations: [{ id: "test", scraper_label: "Test Airport", city: "Test", kind: "airport", zones: ["TEST"], daily: true }],
    },
  };
  const dates = Array.from({ length: count }, (_, i) => new Date(Date.UTC(2026, 9, 16 + i)).toISOString().slice(0, 10));
  const offer = (provider, rate) => ({ provider_name: provider, total_price: rate * 2, rental_days: 2, currency: "PLN" });
  const view = {
    top_3: [offer("MM Cars Rental", 80), offer("Competitor", 100), offer("Other", 120)],
    mm_cars_rental: offer("MM Cars Rental", 80),
  };
  const results = {
    generated_at: new Date(now.getTime() - 3600000).toISOString(),
    run_id: "source-parity-1",
    locations: ["Test Airport"],
    scenarios: dates.map((start_date, i) => ({
      scenario_id: `s${i}${scenarioIdSuffix}`,
      start_date,
      rental_days: 2,
      top_3_plus_mm_by_location: { "Test Airport": view },
      source_validation_by_location: { "Test Airport": { status: "api_verified", reasons: [] } },
    })),
  };
  const final = buildPricingRecommendations(results, documents.pricing.pricing);
  const artifacts = {};
  async function pin(name, value) {
    const path = join(dir, `${name}.json`);
    const bytes = JSON.stringify(value);
    await writeFile(path, bytes);
    artifacts[name] = { path, sha256: sha(bytes) };
  }
  artifacts.baselineWorkbook = { path: workbook, sha256: sha(await readFile(workbook)) };
  await pin("baselineManifest", {
    schema_version: 1,
    status: "user_approved_baseline",
    approved_by: "user",
    approved_at: "2026-10-13",
    workbook_sha256: artifacts.baselineWorkbook.sha256,
  });
  await pin("runManifest", {
    generated_at: results.generated_at,
    source_started_at: results.generated_at,
    run_id: results.run_id,
    git_sha: "a".repeat(40),
    status: "success",
    baseline: { workbook_sha256: artifacts.baselineWorkbook.sha256 },
    expected_scope: { start_dates: dates, durations: [2], locations: results.locations },
  });
  await pin("results", results);
  await pin("finalRecommendations", final);
  const request = {
    schemaVersion: 1,
    draftRevision: "b2345678-1234-4234-8234-123456789abc",
    sourceRevision: "c".repeat(40),
    runId: "preview-parity-1",
    current: documents,
    proposed: structuredClone(documents),
    artifacts,
  };
  return { dir, now, request, final };
}

test("impact_preview.py produces identical output in forked parallel and sequential modes (changes and no-changes)", async (t) => {
  const { request, now } = await createPreviewFixture(t, 12);
  for (const mutate of [false, true]) {
    const req = structuredClone(request);
    if (mutate) req.proposed.excel.min_excel_change_pln_day = 20;
    const prevSeq = process.env.IMPACT_PREVIEW_SEQUENTIAL;
    let parallelResult;
    let sequentialResult;
    try {
      delete process.env.IMPACT_PREVIEW_SEQUENTIAL;
      parallelResult = await adapter.runImpactPreview(req, { now });
      process.env.IMPACT_PREVIEW_SEQUENTIAL = "1";
      sequentialResult = await adapter.runImpactPreview(req, { now });
    } finally {
      if (prevSeq === undefined) delete process.env.IMPACT_PREVIEW_SEQUENTIAL;
      else process.env.IMPACT_PREVIEW_SEQUENTIAL = prevSeq;
    }
    assert.deepEqual(parallelResult.before, sequentialResult.before);
    assert.deepEqual(parallelResult.after, sequentialResult.after);
    assert.deepEqual(parallelResult.impact, sequentialResult.impact);
    assert.equal(parallelResult.impact.changedRateCells, mutate ? 12 : 0);
  }
});

test("real XLSX export failure on illegal Excel characters (U+0001 in scenario_id) blocks preview with engine_failed", async (t) => {
  const { request, now } = await createPreviewFixture(t, 2, { scenarioIdSuffix: "\x01" });
  request.proposed.excel.min_excel_change_pln_day = 20;
  await assert.rejects(adapter.runImpactPreview(request, { now }), { code: "engine_failed" });
});

test("impact_preview.py returns machine-readable errors for malformed tasks and asymmetric failures", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "impact-py-errors-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const brokenTask = join(dir, "broken.json");
  await writeFile(brokenTask, "{not valid json");
  const res = spawnSync(pythonBin, [previewScript, brokenTask], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(res.status, 0);
  assert.equal(JSON.parse(res.stdout).error.code, "engine_failed");

  // Asymmetric failure: before succeeds, after fails max_import_rows -> child must be cleaned up cleanly.
  const { request, now } = await createPreviewFixture(t, 5);
  request.proposed.excel.max_import_rows = 4;
  await assert.rejects(adapter.runImpactPreview(request, { now }), { code: "engine_failed" });
});

test("SIGTERM to impact_preview.py terminates forked child cleanly with no surviving worker or late writes", { skip: process.platform === "win32" }, async (t) => {
  const { request, final } = await createPreviewFixture(t, 400);
  const stageDir = await mkdtemp(join(tmpdir(), "impact-sigterm-stage-"));
  t.after(() => rm(stageDir, { recursive: true, force: true }));
  const taskPath = join(stageDir, "task.json");
  const exportInput = { decisions: final.decisions.map(({ dom_repricing, ...item }) => item) };
  await writeFile(taskPath, JSON.stringify({
    ...request,
    artifacts: {
      baselineWorkbook: request.artifacts.baselineWorkbook.path,
      baselineManifest: request.artifacts.baselineManifest.path,
    },
    before: exportInput,
    after: exportInput,
  }));

  const parent = spawn(pythonBin, [previewScript, taskPath], {
    cwd: stageDir,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
  });

  const listChildPids = (ppid) => {
    const out = spawnSync("ps", ["--ppid", String(ppid), "-o", "pid="], { encoding: "utf8" });
    return (out.stdout || "").trim().split(/\s+/).filter(Boolean).map(Number).filter(Number.isFinite);
  };

  let observedChildPids = [];
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && parent.exitCode === null && parent.signalCode === null) {
    const kids = listChildPids(parent.pid);
    if (kids.length > 0) {
      observedChildPids = kids;
      break;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(observedChildPids.length > 0, "expected forked child worker to spawn before SIGTERM");

  parent.kill("SIGTERM");
  const exitInfo = await new Promise((resolve) => parent.once("close", (code, signal) => resolve({ code, signal })));
  assert.equal(exitInfo.signal, "SIGTERM");

  for (const childPid of observedChildPids) {
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" }, `forked child ${childPid} survived parent SIGTERM`);
  }

  const snapshotAfterExit = async () => {
    const entries = (await readdir(stageDir)).sort();
    const stats = await Promise.all(entries.map(async (name) => [name, (await stat(join(stageDir, name))).size]));
    return JSON.stringify(stats);
  };
  const beforeQuiet = await snapshotAfterExit();
  assert.ok(!beforeQuiet.includes("before-export.pkl"), "before-export.pkl must be cleaned up on SIGTERM");
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(await snapshotAfterExit(), beforeQuiet, "no late writes may occur after parent exits");
});

// GOOD TEST: guards BytesIO and sheet_name/data_start_row kwargs compatibility (PR #90 fast_load_workbook) in reuse_baseline.
test("impact_preview.py reuse_baseline forwards BytesIO and kwargs without TypeError and wraps fast_load_workbook", async (t) => {
  const { request, final } = await createPreviewFixture(t, 2);
  const stageDir = await mkdtemp(join(tmpdir(), "impact-bytesio-test-"));
  t.after(() => rm(stageDir, { recursive: true, force: true }));
  const taskPath = join(stageDir, "task.json");
  const exportInput = { decisions: final.decisions.map(({ dom_repricing, ...item }) => item) };
  await writeFile(taskPath, JSON.stringify({
    ...request,
    artifacts: {
      baselineWorkbook: request.artifacts.baselineWorkbook.path,
      baselineManifest: request.artifacts.baselineManifest.path,
    },
    before: exportInput,
    after: exportInput,
  }));

  const probe = `
import io, json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(root)})
sys.path.insert(0, ${JSON.stringify(join(root, "rules-panel/server"))})
import openpyxl
import tools.update_excel_rates as uer
import impact_preview as ip

task_path = Path(sys.argv[1])
task = json.loads(task_path.read_text(encoding="utf-8"))
ip.write_json(task_path.parent / "locations.json", task["current"]["locations"])
baseline_path = Path(task["artifacts"]["baselineWorkbook"])
baseline_bytes = baseline_path.read_bytes()
preloaded = openpyxl.load_workbook(baseline_path)

orig_ox_load = openpyxl.load_workbook
fast_load_calls = []
def fake_fast_load(path, sheet_name=None, data_start_row=5, *, return_meta=False):
    fast_load_calls.append((type(path).__name__, sheet_name, data_start_row, return_meta))
    wb = orig_ox_load(path)
    return (wb, False) if return_meta else wb

had_fast_load = hasattr(uer, "fast_load_workbook")
prev_fast_load = getattr(uer, "fast_load_workbook", None)
uer.fast_load_workbook = fake_fast_load
orig_apply = ip.apply_updates
checked = {}

def wrapped_apply(*args, **kwargs):
    # 1. BytesIO through patched openpyxl.load_workbook must NOT raise TypeError.
    wb_mem = uer.openpyxl.load_workbook(io.BytesIO(baseline_bytes))
    checked["bytesio_sheets"] = wb_mem.sheetnames
    wb_mem.close()
    # 2. Extra kwargs on openpyxl.load_workbook must bypass reuse_baseline and call real loader.
    wb_ro = uer.openpyxl.load_workbook(baseline_path, read_only=True)
    checked["readonly_flag"] = wb_ro.read_only
    wb_ro.close()
    # 3. Direct baseline_path and PR #90 sheet_name/data_start_row calls on fast_load_workbook must reuse preloaded.
    checked["fast_reused_plain"] = (uer.fast_load_workbook(baseline_path) is preloaded)
    checked["fast_reused_kwargs"] = (
        uer.fast_load_workbook(baseline_path, sheet_name="Sheet1", data_start_row=5) is preloaded
    )
    # 4. return_meta=True must bypass reuse_baseline and invoke fallback cleanly.
    wb_meta, used_fast = uer.fast_load_workbook(baseline_path, return_meta=True)
    checked["fast_return_meta"] = (wb_meta is not preloaded and used_fast is False)
    wb_meta.close()
    # 5. BytesIO through fast_load_workbook must forward cleanly to fallback without TypeError.
    wb_fast_mem = uer.fast_load_workbook(io.BytesIO(baseline_bytes))
    checked["fast_bytesio_sheets"] = wb_fast_mem.sheetnames
    wb_fast_mem.close()
    return orig_apply(*args, **kwargs)

ip.apply_updates = wrapped_apply
try:
    ip.export(task, "before", task_path.parent, preloaded_workbook=preloaded)
finally:
    ip.apply_updates = orig_apply
    if had_fast_load:
        uer.fast_load_workbook = prev_fast_load
    else:
        delattr(uer, "fast_load_workbook")

print(json.dumps({"checked": checked, "fast_load_calls": fast_load_calls}))
`;
  const res = spawnSync(pythonBin, ["-c", probe, taskPath], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out.checked.bytesio_sheets, ["Sheet1"]);
  assert.equal(out.checked.readonly_flag, true);
  assert.equal(out.checked.fast_reused_plain, true);
  assert.equal(out.checked.fast_reused_kwargs, true);
  assert.equal(out.checked.fast_return_meta, true);
  assert.deepEqual(out.checked.fast_bytesio_sheets, ["Sheet1"]);
  assert.deepEqual(out.fast_load_calls, [
    ["PosixPath", null, 5, true],
    ["BytesIO", null, 5, false],
  ]);
});

// GOOD TEST: guards runTestCommand timeout against SIGTERM-ignoring subprocesses and grandchildren continuing to write after rejection.
test("runTestCommand escalates to SIGKILL and waits for full process group death before rejecting on timeout", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "impact-sigkill-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Both processes must be up before the timeout, also on a busy machine. They leave a mark every 20 ms for as
  // long as they live, so a survivor is visible right after the rejection.
  const timeout = 2000;
  const marks = async (path) => (await stat(path)).size;

  // Case 1: Direct child ignores SIGTERM.
  const pidFile = join(dir, "child.pid");
  const lateFile = join(dir, "late-write.txt");
  const script = `
    const fs = require("node:fs");
    process.on("SIGTERM", () => {});
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => fs.appendFileSync(${JSON.stringify(lateFile)}, "x"), 20);
  `;
  await assert.rejects(
    job.runTestCommand(process.execPath, ["-e", script], { cwd: dir, env: process.env, timeout }),
    /timeout/,
  );
  const childPid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(Number.isFinite(childPid) && childPid > 0);
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" }, "SIGTERM-ignoring child must be dead when runTestCommand rejects");
  const childMarks = await marks(lateFile);
  assert.ok(childMarks > 0, "the child was writing before the timeout");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await marks(lateFile), childMarks, "killed process must never write late");

  // Case 2: Direct child exits immediately on SIGTERM, while a grandchild in its process group ignores SIGTERM.
  const grandchildPidFile = join(dir, "grandchild.pid");
  const grandchildLateFile = join(dir, "grandchild-late.txt");
  const grandchildScript = `
    const fs = require("node:fs");
    process.on("SIGTERM", () => {});
    fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));
    setInterval(() => fs.appendFileSync(${JSON.stringify(grandchildLateFile)}, "x"), 20);
  `;
  const parentScript = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore" });
    process.on("SIGTERM", () => process.exit(0));
    setTimeout(() => child.kill("SIGTERM"), 5000);
  `;
  await assert.rejects(
    job.runTestCommand(process.execPath, ["-e", parentScript], { cwd: dir, env: process.env, timeout }),
    /timeout/,
  );
  const grandchildPid = Number((await readFile(grandchildPidFile, "utf8")).trim());
  assert.ok(Number.isFinite(grandchildPid) && grandchildPid > 0);
  assert.throws(() => process.kill(grandchildPid, 0), { code: "ESRCH" }, "SIGTERM-ignoring grandchild must be dead when runTestCommand rejects");
  const grandchildMarks = await marks(grandchildLateFile);
  assert.ok(grandchildMarks > 0, "the grandchild was writing before the timeout");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await marks(grandchildLateFile), grandchildMarks, "killed grandchild must never write late");
});

test("impact_normalize.py supports both post-#81 slim and pre-#81 full formats, trailing whitespace, and rejects corruption", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "impact-norm-parity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const src = join(dir, "source.json");
  const dst = join(dir, "target.json");

  const dec1 = {
    location: "Warsaw Chopin Airport (WAW)",
    start_date: "2026-10-16",
    rental_days: 2,
    action: "increase",
    suggested_rate_pln_day: 99,
    dom_repricing: { version: 1, offers: [{ provider: "MM", totalPrice: 198 }] },
  };
  const dec2 = {
    location: "Warsaw Chopin Airport (WAW)",
    start_date: "2026-10-17",
    rental_days: 2,
    action: "hold",
    reason: "No change",
  };
  const { dom_repricing, ...slim1 } = dec1;

  // 1. Compact post-#81 with trailing whitespace.
  const compactPayload = `${JSON.stringify({
    source_generated_at: "2026-10-15T11:00:00Z",
    options: { top1RaiseBufferPlnDay: 1 },
    decisions: [dec1, dec2],
    recommendations: [slim1],
  })}   \n  `;
  await writeFile(src, compactPayload, "utf8");
  const compactRes = runNormalize(src, dst);
  assert.equal(compactRes.status, 0, compactRes.stderr);
  const compactMeta = JSON.parse(compactRes.stdout);
  const dstBytes = await readFile(dst);
  assert.equal(compactMeta.originalSha256, sha(Buffer.from(compactPayload, "utf8")));
  assert.equal(compactMeta.outputSha256, sha(dstBytes));
  assert.equal(compactMeta.decisions, 2);
  assert.equal(compactMeta.recommendations, 1);
  const parsedCompact = JSON.parse(dstBytes.toString("utf8"));
  assert.deepEqual(parsedCompact.decisions, [dec1, dec2]);
  assert.deepEqual(parsedCompact.recommendationKeys, [["Warsaw Chopin Airport (WAW)", "2026-10-16", 2]]);
  if (process.platform !== "win32") {
    assert.equal((await stat(dst)).mode & 0o777, 0o600);
  }

  // 2. Pre-#81 pretty-printed with full dom_repricing in both orders (decisions first and recommendations first).
  for (const recsFirst of [false, true]) {
    const doc = recsFirst
      ? { recommendations: [dec1], decisions: [dec1, dec2], source_generated_at: "2026-10-15T11:00:00Z", options: {} }
      : { source_generated_at: "2026-10-15T11:00:00Z", options: {}, decisions: [dec1, dec2], recommendations: [dec1] };
    await writeFile(src, JSON.stringify(doc, null, 2), "utf8");
    const res = runNormalize(src, dst);
    assert.equal(res.status, 0, res.stderr);
    const meta = JSON.parse(res.stdout);
    const outBytes = await readFile(dst);
    assert.equal(meta.outputSha256, sha(outBytes));
    assert.deepEqual(JSON.parse(outBytes.toString("utf8")).decisions, [dec1, dec2]);
  }

  // 3. Rejection cases: trailing garbage, malformed JSON, mismatched dom_repricing, missing dom_repricing on decision, duplicates.
  const invalidCases = [
    `${JSON.stringify({ decisions: [dec1], recommendations: [slim1] })} trailing`,
    '{"decisions":[',
    JSON.stringify({ decisions: [dec1], recommendations: [{ ...dec1, dom_repricing: { version: 2 } }] }),
    JSON.stringify({ decisions: [dec2], recommendations: [{ ...dec2, dom_repricing: null }] }),
    JSON.stringify({ decisions: [dec1, dec1], recommendations: [slim1] }),
    JSON.stringify({ decisions: [dec1], recommendations: [slim1, slim1] }),
    JSON.stringify({ decisions: [dec1] }),
    '{"decisions":[],"recommendations":[],"decisions":[]}',
  ];
  for (const payload of invalidCases) {
    await writeFile(src, payload, "utf8");
    const res = runNormalize(src, dst);
    assert.notEqual(res.status, 0, `expected failure for payload: ${payload.slice(0, 60)}`);
  }
});

test("runLocalPreview stages normalized final directly and blocks publication races", async () => {
  const snapshot = await readSnapshot();
  const calibrationText = await readFile(join(root, "input/broker-markup-frozen.json"), "utf8");
  const nowIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const gitSha = "d".repeat(40);
  const manifest = {
    generated_at: nowIso,
    source_started_at: nowIso,
    run_id: "local-stage-run-1",
    git_sha: gitSha,
    status: "success",
    baseline: { workbook_sha256: snapshot.baseline.sha256 },
    expected_scope: {
      locations: ["Warsaw Chopin Airport (WAW)"],
      start_dates: ["2026-10-16"],
      durations: [2],
    },
  };
  const decision = {
    location: "Warsaw Chopin Airport (WAW)",
    start_date: "2026-10-16",
    rental_days: 2,
    action: "hold",
    reason: "Within threshold",
  };
  const finalDoc = {
    source_generated_at: nowIso,
    generated_at: nowIso,
    options: {},
    decisions: [decision],
    recommendations: [],
  };
  const model = structuredClone(snapshot.documents);
  const previewId = "42345678-1234-4234-8234-123456789abc";
  const draft = {
    revision: "52345678-1234-4234-8234-123456789abc",
    sourceRevision: snapshot.source.revision,
    sourceHash: snapshot.source.policyHash,
    modelHash: adapter.hashJson(model),
    baselineSha256: snapshot.baseline.sha256,
    model,
  };

  let manifestCalls = 0;
  const raceFetcher = async (url) => {
    const href = String(url);
    if (href.includes("run-manifest.json")) {
      manifestCalls += 1;
      const payload = manifestCalls === 1 ? manifest : { ...manifest, run_id: "local-stage-run-2" };
      return new Response(JSON.stringify(payload));
    }
    if (href.includes("pricing-rules.config.example.json")) return new Response(JSON.stringify(snapshot.documents.pricing));
    if (href.includes("locations.config.json")) return new Response(JSON.stringify(snapshot.documents.locations));
    if (href.includes("broker-markup-frozen.json")) return new Response(calibrationText);
    if (href.includes("final-pricing-recommendations.json")) return new Response(JSON.stringify(finalDoc));
    return new Response("not found", { status: 404 });
  };
  const raceResult = await job.runLocalPreview(draft, { previewId, requestedAt: new Date().toISOString(), fetcher: raceFetcher });
  assert.equal(raceResult.status, "blocked");
  assert.equal(raceResult.error.code, "publication_race");
  assert.equal(manifestCalls, 2);

  // Corrupted final JSON fails closed with inconsistent_recommendations.
  const badFinalFetcher = async (url) => {
    const href = String(url);
    if (href.includes("run-manifest.json")) return new Response(JSON.stringify(manifest));
    if (href.includes("pricing-rules.config.example.json")) return new Response(JSON.stringify(snapshot.documents.pricing));
    if (href.includes("locations.config.json")) return new Response(JSON.stringify(snapshot.documents.locations));
    if (href.includes("broker-markup-frozen.json")) return new Response(calibrationText);
    if (href.includes("final-pricing-recommendations.json")) return new Response("{corrupted");
    return new Response("not found", { status: 404 });
  };
  const badResult = await job.runLocalPreview(draft, { previewId, requestedAt: new Date().toISOString(), fetcher: badFinalFetcher });
  assert.equal(badResult.status, "blocked");
  assert.equal(badResult.error.code, "inconsistent_recommendations");
});
