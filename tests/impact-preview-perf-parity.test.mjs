import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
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

async function createPreviewFixture(t, count = 8) {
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
      scenario_id: `s${i}`,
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
  return { dir, now, request };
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

test("impact_preview.py returns identical machine-readable errors for malformed tasks and failed exports", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "impact-py-errors-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const brokenTask = join(dir, "broken.json");
  await writeFile(brokenTask, "{not valid json");
  for (const seq of ["0", "1"]) {
    const res = spawnSync(pythonBin, [previewScript, brokenTask], {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, IMPACT_PREVIEW_SEQUENTIAL: seq, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
    });
    assert.equal(res.status, 0);
    assert.equal(JSON.parse(res.stdout).error.code, "engine_failed");
  }

  // Asymmetric failure: before succeeds, after fails max_import_rows -> child must be cleaned up cleanly.
  const { request, now } = await createPreviewFixture(t, 5);
  request.proposed.excel.max_import_rows = 4;
  await assert.rejects(adapter.runImpactPreview(request, { now }), { code: "engine_failed" });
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
