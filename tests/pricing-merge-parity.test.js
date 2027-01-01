const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const pricingRules = require("../src/pricingRules");
const brokerMarkup = require("../src/brokerMarkupCalibration");
const locationRegistry = require("../src/locationRegistry");
const pricingRecommendations = require("../src/pricingRecommendations");
const verifyDom = require("../src/verifyActiveRecommendationsDom");
const domShards = require("../src/recommendationDomShards");

const excelPolicy = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "excel-rate-update.config.example.json"), "utf8")
);
const pricingConfig = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "pricing-rules.config.example.json"), "utf8")
);
const frozenCalibration = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "input", "broker-markup-frozen.json"), "utf8")
);

function makeValidPricingOptions() {
  return {
    ...pricingRecommendations.DEFAULT_OPTIONS,
    ...pricingConfig.pricing,
    excelPolicy,
    brokerMarkupCalibration: brokerMarkup.mergeBrokerMarkupCalibration(
      pricingConfig.pricing.brokerMarkupCalibration,
      frozenCalibration
    ),
    recommendedWindowStartDate: "2026-10-10"
  };
}

function makeScenario({ location = "Warsaw Downtown", startDate = "2026-10-15", rentalDays = 3, mmTotal = 600, comp1Total = 540, comp2Total = 570 } = {}) {
  const dropoff = new Date(Date.parse(`${startDate}T00:00:00Z`) + rentalDays * 86400000).toISOString().slice(0, 10);
  const top3 = [
    { provider_name: "Competitor A", total_price: comp1Total, rental_days: rentalDays, currency: "PLN", transmission: "automatic", source: "api" },
    { provider_name: "Competitor B", total_price: comp2Total, rental_days: rentalDays, currency: "PLN", transmission: "automatic", source: "api" },
    { provider_name: "MM Cars Rental", total_price: mmTotal, rental_days: rentalDays, currency: "PLN", transmission: "automatic", source: "api" }
  ];
  const view = { top_3: top3, mm_cars_rental: top3[2] };
  return {
    scenario_id: `sc-${location}-${startDate}-${rentalDays}d`,
    start_date: startDate,
    pickup_date: `${startDate}T11:00:00+02:00`,
    dropoff_date: `${dropoff}T11:00:00+02:00`,
    rental_days: rentalDays,
    generated_at: new Date().toISOString(),
    source_run_id: "test-run-1",
    top_3_plus_mm_by_location: { [location]: view },
    offer_views_by_location: { [location]: { automatic: view } },
    source_validation_by_location: { [location]: { status: "api_unverified", reasons: [] } }
  };
}

function makeDomVerifiedDecision(baseDecision, pricingOptions, verifiedAt = new Date().toISOString()) {
  const { dom_repricing, ...cleanInput } = baseDecision;
  const days = baseDecision.rental_days;
  const offers = [
    { provider: "Competitor A", totalPrice: 180 * days, location: baseDecision.location, currency: "PLN", transmission: "automatic", source: "dom" },
    { provider: "Competitor B", totalPrice: 190 * days, location: baseDecision.location, currency: "PLN", transmission: "automatic", source: "dom" },
    { provider: "MM Cars Rental", totalPrice: 200 * days, location: baseDecision.location, currency: "PLN", transmission: "automatic", source: "dom" }
  ];
  const record = {
    version: 1,
    input: cleanInput,
    input_fingerprint: verifyDom.inputFingerprint(cleanInput),
    policy_fingerprint: verifyDom.inputFingerprint(pricingOptions),
    verified_at: verifiedAt,
    offers,
    evidence: {
      automatic_filter_confirmed: true,
      price_sort_confirmed: true,
      ranking_complete: true,
      listing_complete: true,
      expected_offer_count: 3,
      observed_offer_count: 3,
      ranking_goal: "price_top1"
    },
    previous_comparison_reasons: []
  };
  const rebuilt = verifyDom.rebuildDomRecommendation(cleanInput, record, pricingOptions);
  assert.ok(rebuilt, "fixture must produce a valid rebuilt DOM recommendation");
  return rebuilt;
}

test("realDate matches Date.parse/toISOString oracle across leap years and invalid inputs", () => {
  const oracle = (v) =>
    typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !v.startsWith("0000")
    && Number.isFinite(Date.parse(`${v}T00:00:00Z`))
    && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

  const cases = [
    "2026-01-01", "2024-02-29", "2000-02-29", "2400-02-29", "0001-01-01", "0004-02-29", "9999-12-31",
    "0000-01-01", "0000-02-29", "1900-02-29", "2026-02-29", "2100-02-29", "0100-02-29",
    "2026-00-10", "2026-13-01", "2026-04-31", "2026-06-31", "2026-09-31", "2026-11-31",
    "2026-01-00", "2026-1-01", "2026-01-1", "2026-01-01T00:00:00Z", "abcd-ef-gh",
    "", null, undefined, 20260101, {}
  ];
  for (const value of cases) {
    assert.equal(pricingRules.realDate(value), oracle(value), `mismatch for ${JSON.stringify(value)}`);
  }
});

test("standalone pricingRules calls still validate every call and match compiled results", () => {
  const floors = [
    {
      groups: ["CFAV", "EDAR"],
      zones: ["WA1", "KR1"],
      startDate: "2026-10-01",
      endDate: "2026-10-31",
      minDays: 3,
      maxDays: 4,
      minimumRatePlnDay: 145,
      overrideProtected: false
    },
    {
      groups: ["CFAV"],
      zones: ["WA1"],
      startDate: "2026-10-10",
      endDate: "2026-10-20",
      minDays: 3,
      maxDays: 4,
      minimumRatePlnDay: 170,
      overrideProtected: true
    }
  ];
  const periods = [{ start_date: "2026-10-12", end_date: "2026-10-16" }];
  const rules = {
    mandatoryScopedFloorsPlnDay: floors,
    mandatoryGroupFloorsPlnDay: {
      CFAV: [{ minDays: 3, maxDays: 4, minimumRatePlnDay: 160, start_date: "2026-10-01", end_date: "2026-10-31", override_protected_dates: false }],
      "*": [{ minDays: 3, maxDays: 4, minimumRatePlnDay: 155, override_protected_dates: true }]
    },
    excelPolicy: {
      protected_rate_periods: periods,
      omitted_group_zones: { KR1: ["EDAR"] }
    }
  };

  // Parity between standalone and compiled
  const compiled = pricingRules.compileMandatoryScopedFloors(rules);
  for (const zone of ["WA1", "KR1", "GD1"]) {
    for (const group of ["CFAV", "EDAR", "ICAR"]) {
      for (const pickup of ["2026-10-05", "2026-10-14", "2026-11-01"]) {
        const isProtected = periods.some((p) => p.start_date <= pickup && pickup <= p.end_date);
        for (const days of [2, 3, 5]) {
          assert.equal(
            pricingRules.resolveCompiledScopedFloorPlnDay(compiled, zone, days, group, pickup, isProtected),
            pricingRules.resolveMandatoryScopedFloorPlnDay(zone, days, rules, group, pickup, periods),
            `scoped mismatch ${zone}/${group}/${pickup}/${days}`
          );
          assert.equal(
            pricingRules.resolveCompiledGroupFloorPlnDay(group, days, rules, pickup, isProtected),
            pricingRules.resolveMandatoryGroupFloorPlnDay(group, days, rules, pickup, periods),
            `group mismatch ${group}/${pickup}/${days}`
          );
        }
      }
    }
  }

  // Standalone MUST still reject invalid pickup dates, invalid protectedPeriods, and mutated floor arrays
  assert.throws(
    () => pricingRules.resolveMandatoryScopedFloorPlnDay("WA1", 3, rules, "CFAV", "2026-02-29", periods),
    /valid pickup date/
  );
  assert.throws(
    () => pricingRules.resolveMandatoryScopedFloorPlnDay("WA1", 3, rules, "CFAV", "2026-10-15", [{ start_date: "2026-10-20", end_date: "2026-10-10" }]),
    /protected_rate_periods/
  );
  assert.throws(
    () => pricingRules.resolveMandatoryGroupFloorPlnDay("CFAV", 3, rules, "2026-10-15", null),
    /protected_rate_periods/
  );

  // Mutating the SAME floors array after a valid standalone call MUST still be caught on the next standalone call
  floors[0].minimumRatePlnDay = -5;
  assert.throws(
    () => pricingRules.resolveMandatoryScopedFloorPlnDay("WA1", 3, rules, "CFAV", "2026-10-05", periods),
    /Invalid mandatoryScopedFloorsPlnDay/
  );
  assert.throws(
    () => pricingRules.compileMandatoryScopedFloors(rules),
    /Invalid mandatoryScopedFloorsPlnDay/
  );
});

test("prepareBrokerMarkupCalibration matches standalone resolution and errors in fixed and multiplier modes", () => {
  const fixedCfg = brokerMarkup.mergeBrokerMarkupCalibration(
    pricingConfig.pricing.brokerMarkupCalibration,
    frozenCalibration
  );
  const preparedFixed = brokerMarkup.prepareBrokerMarkupCalibration(fixedCfg);

  for (const location of ["Warsaw Downtown", "Gdansk Downtown", "Gdansk Airport (GDN)", "Bydgoszcz Airport (BZG)"]) {
    for (const days of [1, 2, 3, 5, 8, 14, 21, 35]) {
      for (const group of [undefined, "CFAV", "FVMD"]) {
        const item = { location, rental_days: days, ...(group ? { group } : {}) };
        assert.deepEqual(
          brokerMarkup.resolveBrokerMarkupCalibration(item, preparedFixed),
          brokerMarkup.resolveBrokerMarkupCalibration(item, fixedCfg),
          `fixed mismatch ${location}/${days}/${group}`
        );
      }
    }
  }

  // Error parity for missing location/duration/group
  for (const badItem of [
    { location: "Nonexistent City", rental_days: 3 },
    { location: "Warsaw Downtown", rental_days: 99 },
    { location: "Warsaw Downtown", rental_days: 3, group: "ZZZZ" }
  ]) {
    let standaloneErr;
    let preparedErr;
    try { brokerMarkup.resolveBrokerMarkupCalibration(badItem, fixedCfg); } catch (e) { standaloneErr = e.message; }
    try { brokerMarkup.resolveBrokerMarkupCalibration(badItem, preparedFixed); } catch (e) { preparedErr = e.message; }
    assert.ok(standaloneErr, `expected error for ${JSON.stringify(badItem)}`);
    assert.equal(preparedErr, standaloneErr);
  }

  // Multiplier mode parity (exact, prefix, duration, default, clamping, current-exact-scenario)
  const multCfg = {
    enabled: true,
    defaultMultiplier: 1.12,
    minMultiplier: 1.02,
    maxMultiplier: 1.25,
    locationMultipliers: { "Warsaw": 1.15, "Krakow": 1.18 },
    durationMultipliers: { "1-2": 1.05, "3-7": 1.10 },
    locationDurationMultipliers: { "Warsaw Chopin": { "1-3": 1.20, "4-7": 1.30 } }
  };
  const preparedMult = brokerMarkup.prepareBrokerMarkupCalibration(multCfg);
  const multItems = [
    { location: "Warsaw Chopin Airport", rental_days: 2 },
    { location: "Warsaw Chopin Airport", rental_days: 5 },
    { location: "Warsaw Downtown", rental_days: 2 },
    { location: "Gdansk", rental_days: 4 },
    { location: "Gdansk", rental_days: 10 },
    { location: "Krakow", rental_days: 3, markup_evidence: { status: "supported", observed_multiplier: 1.17 } }
  ];
  for (const item of multItems) {
    assert.deepEqual(
      brokerMarkup.resolveBrokerMarkupCalibration(item, preparedMult),
      brokerMarkup.resolveBrokerMarkupCalibration(item, multCfg)
    );
  }
});

test("GOOD TEST: loadLocationRegistry reflects rapid same-size overwrites without utimesSync and isolates mutations", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loc-reg-fresh-"));
  const regPath = path.join(dir, "locations.config.json");
  try {
    const makeDoc = (zone) => JSON.stringify({
      schema_version: 1,
      locations: [{ id: "waw", scraper_label: "Warsaw", kind: "city", zones: [zone] }],
      profiles: { daily: ["waw"] }
    });

    // 50 rapid same-size overwrites without touching mtime manually
    for (let i = 0; i < 50; i++) {
      const expectedZone = i % 2 === 0 ? "WA1" : "WA2";
      fs.writeFileSync(regPath, makeDoc(expectedZone), "utf8");
      const loaded = locationRegistry.loadLocationRegistry(regPath);
      assert.deepEqual(loaded.locations[0].zones, [expectedZone], `stale zone on iteration ${i}`);
    }

    // Mutating one returned registry must not leak into subsequent calls
    fs.writeFileSync(regPath, makeDoc("WA1"), "utf8");
    const first = locationRegistry.loadLocationRegistry(regPath);
    first.locations[0].zones.push("LEAKED");
    const second = locationRegistry.loadLocationRegistry(regPath);
    assert.notStrictEqual(second, first);
    assert.deepEqual(second.locations[0].zones, ["WA1"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GOOD TEST: prepareBrokerMarkupCalibration is idempotent for already-prepared calibration", () => {
  const multCfg = {
    enabled: true,
    defaultMarkupPercent: 13,
    minMultiplier: 1,
    maxMultiplier: 1.25
  };
  const once = brokerMarkup.prepareBrokerMarkupCalibration(multCfg);
  const twice = brokerMarkup.prepareBrokerMarkupCalibration(once);
  assert.strictEqual(twice, once);
  const resRaw = brokerMarkup.resolveBrokerMarkupCalibration({ location: "Warsaw Downtown", rental_days: 3 }, multCfg);
  const resTwice = brokerMarkup.resolveBrokerMarkupCalibration({ location: "Warsaw Downtown", rental_days: 3 }, twice);
  assert.equal(resRaw.percent, 13);
  assert.deepEqual(resTwice, resRaw);

  const fixedCfg = brokerMarkup.mergeBrokerMarkupCalibration(
    pricingConfig.pricing.brokerMarkupCalibration,
    frozenCalibration
  );
  const fixedOnce = brokerMarkup.prepareBrokerMarkupCalibration(fixedCfg);
  const fixedTwice = brokerMarkup.prepareBrokerMarkupCalibration(fixedOnce);
  assert.strictEqual(fixedTwice, fixedOnce);
  assert.deepEqual(
    brokerMarkup.resolveBrokerMarkupCalibration({ location: "Warsaw Downtown", rental_days: 3, group: "CFAV" }, fixedTwice),
    brokerMarkup.resolveBrokerMarkupCalibration({ location: "Warsaw Downtown", rental_days: 3, group: "CFAV" }, fixedCfg)
  );
});

test("GOOD TEST: buildPricingRecommendations ignores foreign preparedContext when rawOptions differ", () => {
  const oldOptions = {
    ...makeValidPricingOptions(),
    recommendedFallbackToMinimum: true,
    recommendedWindowStartDate: "2026-10-10",
    mandatoryScopedFloorsPlnDay: [],
    mandatoryGroupFloorsPlnDay: {},
    mandatoryZoneFloorsPlnDay: {},
    locationTypeFloorsPlnDay: {
      groups: ["EDAV"],
      minDays: 1,
      maxDays: 20,
      minimumRatesByKind: { city: 40, airport: 40 }
    }
  };
  const newOptions = {
    ...oldOptions,
    locationTypeFloorsPlnDay: {
      groups: ["EDAV"],
      minDays: 1,
      maxDays: 20,
      minimumRatesByKind: { city: 999, airport: 999 }
    }
  };
  const staleContext = pricingRecommendations.preparePricingContext(oldOptions);
  const payload = {
    generated_at: new Date().toISOString(),
    run_id: "test-run-foreign-ctx",
    locations: ["Warsaw Downtown"],
    scenarios: [{ ...makeScenario({ mmTotal: 600, comp1Total: 540, comp2Total: 570 }), group: "EDAV" }]
  };

  const withOld = pricingRecommendations.buildPricingRecommendations(payload, oldOptions);
  assert.equal(withOld.decisions[0].action, "decrease");
  const expected = pricingRecommendations.buildPricingRecommendations(payload, newOptions);
  const withStaleCtx = pricingRecommendations.buildPricingRecommendations(payload, newOptions, staleContext);
  assert.deepEqual(withStaleCtx.decisions, expected.decisions);
  assert.equal(withStaleCtx.decisions[0].mandatory_minimum_rate_pln_day, 999);
  assert.equal(withStaleCtx.decisions[0].action, "increase");
  assert.ok(withStaleCtx.decisions[0].suggested_rate_pln_day >= 999);
});

test("jsonEqualWithSharedRef preserves exact JSON.stringify semantics for key-order, NaN, undefined, and shared refs", () => {
  const shared = { big: { nested: [1, 2, 3], flag: true } };
  const cases = [
    [{ a: 1, b: shared }, { a: 1, b: shared }],
    [{ a: 1, b: 2 }, { b: 2, a: 1 }],
    [{ a: NaN, b: 1 }, { a: 100, b: 1 }],
    [{ a: NaN, b: 1 }, { a: null, b: 1 }],
    [{ a: NaN, b: 1 }, { a: NaN, b: 1 }],
    [{ a: Infinity }, { a: null }],
    [{ a: 1, b: undefined }, { a: 1 }],
    [{ a: 1, b: undefined }, { a: 1, b: null }],
    [{ a: undefined, b: 1 }, { b: 1, c: undefined }],
    [{ a: 1, b: shared }, { a: 2, b: shared }],
    [{ a: [1, 2] }, { a: [1, 3] }],
    [{ a: 1 }, { a: "1" }],
    [{ toJSON() { return { x: 1 }; } }, { x: 1 }],
    [null, null],
    [[1, 2], [1, 2]]
  ];
  for (const [left, right] of cases) {
    assert.equal(
      verifyDom.jsonEqualWithSharedRef(left, right),
      JSON.stringify(left) === JSON.stringify(right),
      `parity mismatch for ${JSON.stringify(left)} vs ${JSON.stringify(right)}`
    );
  }
});

// GOOD TEST: caught a shortcut that skipped the full check of verified prices (27.12.2026).
test("tampered dom_repricing, fingerprints, key order, NaN, and corrupt shards fail closed", async () => {
  const options = makeValidPricingOptions();
  const payload = {
    generated_at: new Date().toISOString(),
    run_id: "test-run-1",
    locations: ["Warsaw Downtown"],
    scenarios: [makeScenario()]
  };
  const baseOut = pricingRecommendations.buildPricingRecommendations(payload, options);
  const baseDecision = baseOut.decisions[0];
  assert.notEqual(baseDecision.action, "hold");

  const rebuildCtx = verifyDom.createRebuildContext(baseOut.options);
  const verifiedAt = new Date(Date.now() - 1500).toISOString();
  const verified = makeDomVerifiedDecision(baseDecision, baseOut.options, verifiedAt);
  assert.equal(verifyDom.isSourceVerified(verified, baseOut.source_generated_at, Date.now(), baseOut.options, rebuildCtx), true);

  // 1. Tampered suggested_rate_pln_day (shared dom_repricing ref!)
  const tamperedRate = { ...verified, suggested_rate_pln_day: verified.suggested_rate_pln_day + 1 };
  assert.equal(verifyDom.isSourceVerified(tamperedRate, baseOut.source_generated_at, Date.now(), baseOut.options, rebuildCtx), false);

  // 2. Tampered NaN rate
  const tamperedNaN = { ...verified, suggested_rate_pln_day: NaN };
  assert.equal(verifyDom.isSourceVerified(tamperedNaN, baseOut.source_generated_at, Date.now(), baseOut.options, rebuildCtx), false);

  // 3. Tampered key order (identical keys/values, reordered)
  const reordered = {};
  for (const k of Object.keys(verified).reverse()) reordered[k] = verified[k];
  assert.equal(verifyDom.isSourceVerified(reordered, baseOut.source_generated_at, Date.now(), baseOut.options, rebuildCtx), false);

  // 4. Tampered policy_fingerprint
  const badPolicyFp = { ...verified, dom_repricing: { ...verified.dom_repricing, policy_fingerprint: "0".repeat(64) } };
  assert.equal(verifyDom.isSourceVerified(badPolicyFp, baseOut.source_generated_at, Date.now(), baseOut.options, rebuildCtx), false);

  // 5. Tampered input_fingerprint
  const badInputFp = { ...verified, dom_repricing: { ...verified.dom_repricing, input_fingerprint: "f".repeat(64) } };
  assert.equal(verifyDom.isSourceVerified(badInputFp, baseOut.source_generated_at, Date.now(), baseOut.options, rebuildCtx), false);

  // 6. Tampered dom_repricing.offers
  const badOffers = {
    ...verified,
    dom_repricing: {
      ...verified.dom_repricing,
      offers: verified.dom_repricing.offers.map((o, idx) => idx === 0 ? { ...o, totalPrice: o.totalPrice - 30 } : o)
    }
  };
  assert.equal(verifyDom.isSourceVerified(badOffers, baseOut.source_generated_at, Date.now(), baseOut.options, rebuildCtx), false);

  // 7. Invalid pricing options with rebuildCtx returns pricing_error instead of throwing
  const badOpts = { ...baseOut.options, mandatoryScopedFloorsPlnDay: [{ invalid: true }] };
  const badCtx = verifyDom.createRebuildContext(badOpts);
  const badRec = { ...verified.dom_repricing, policy_fingerprint: badCtx.policyFingerprint };
  const diag = {};
  assert.equal(verifyDom.rebuildDomRecommendation(badRec.input, badRec, badOpts, diag, badCtx), null);
  assert.equal(diag.reason, "pricing_error");

  // 8. Non-canonical repair marker still reports repair_not_canonical before record_invalid
  const repairDiag = {};
  assert.equal(
    verifyDom.rebuildDomRecommendation({ ...baseDecision, requires_dom_constraint_repair: true }, null, baseOut.options, repairDiag, rebuildCtx),
    null
  );
  assert.equal(repairDiag.reason, "repair_not_canonical");

  // 9. Shard merge rejects tampered verified output and rejects out-of-shard decision keys
  const createdAt = new Date(Date.now() - 5000).toISOString();
  const startedAt = new Date(Date.now() - 2000).toISOString();
  const completedAt = new Date(Date.now() - 1000).toISOString();
  const shards = domShards.splitActiveRecommendations(baseOut, 1, createdAt);
  const shardInput = shards[0];
  const extractorHash = verifyDom.extractorCodeHash();
  const makeShardOutput = (decisions) => ({
    ...shardInput,
    generated_at: completedAt,
    decisions,
    recommendations: decisions.filter((d) => d.action !== "hold"),
    recommendation_count: decisions.filter((d) => d.action !== "hold").length,
    dom_verification: {
      active_input_count: shardInput.decisions.length,
      reused_existing_dom_count: 0,
      reused_checkpoint_count: 0,
      reused_checkpoint_group_count: 0,
      checkpoint_expired_count: 0,
      input_fingerprint: verifyDom.inputFingerprint(shardInput),
      extractor_hash: extractorHash,
      ...verifyDom.groupTimingMetadata([], extractorHash, 0),
      started_at: startedAt,
      completed_at: completedAt,
      live_dom_check_count: shardInput.decisions.length,
      live_dom_group_count: shardInput.dom_shard.group_keys.length,
      processed_live_dom_group_count: shardInput.dom_shard.group_keys.length,
      skipped_live_dom_group_count: 0,
      confirmed_count: 1,
      blocked_count: 0,
      recalculated_count: 1,
      policy_hold_count: 0,
      budget_exhausted: false,
      budget_exhausted_count: 0,
      elapsed_ms: 10
    }
  });

  // Valid merge succeeds
  const validMerged = domShards.mergeVerifiedRecommendationShards(baseOut, [makeShardOutput([verified])], { shardCount: 1 });
  assert.equal(validMerged.dom_verification.confirmed_count, 1);
  assert.equal(validMerged.dom_verification.unverified_output_count, 0);

  // Tampered variants all fail closed during merge
  for (const [label, badDecision] of [
    ["tamperedRate", tamperedRate],
    ["tamperedNaN", tamperedNaN],
    ["reorderedKeys", reordered],
    ["badPolicyFp", badPolicyFp],
    ["badInputFp", badInputFp],
    ["badOffers", badOffers]
  ]) {
    const merged = domShards.mergeVerifiedRecommendationShards(baseOut, [makeShardOutput([badDecision])], { shardCount: 1 });
    assert.equal(merged.dom_verification.unverified_output_count, 1, `${label} must be rejected`);
    assert.equal(merged.decisions[0].action, "hold", `${label} must block decision`);
  }

  // Extra unexpected decision in shard fails shard validation
  const extraDecision = { ...verified, location: "Krakow" };
  const badShardMerged = domShards.mergeVerifiedRecommendationShards(baseOut, [makeShardOutput([verified, extraDecision])], { shardCount: 1 });
  assert.equal(badShardMerged.dom_verification.invalid_shard_count, 1);
  assert.equal(badShardMerged.dom_verification.missing_output_count, 1);

  // 10. Checkpoint resume with repricing-less confirmed entry fails closed when payload.options is defined
  const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-repricingless-"));
  try {
    const cpPath = path.join(cpDir, "checkpoint.json");
    const cp = {
      version: 1,
      input_fingerprint: verifyDom.inputFingerprint(baseOut),
      extractor_hash: extractorHash,
      entries: {
        0: {
          input_fingerprint: verifyDom.inputFingerprint(baseDecision),
          status: "confirmed",
          reasons: [],
          verified_at: new Date().toISOString()
        }
      }
    };
    const { integrity_hash: _unused, ...content } = cp;
    cp.integrity_hash = verifyDom.inputFingerprint(content);
    fs.writeFileSync(cpPath, JSON.stringify(cp), "utf8");

    const resumed = await verifyDom.verifyActiveRecommendations(baseOut, {
      checkpointPath: cpPath,
      maxDurationMs: 0,
      workDir: cpDir
    });
    assert.equal(resumed.decisions[0].action, "hold");
    assert.equal(resumed.dom_verification.checkpoint_expired_count, 1);
    assert.equal(resumed.dom_verification.confirmed_count, 0);
  } finally {
    fs.rmSync(cpDir, { recursive: true, force: true });
  }
});

test("GOOD TEST: tampered decision with intact dom_repricing and repricing-less confirmed checkpoint fails closed", async () => {
  const options = makeValidPricingOptions();
  const payload = {
    generated_at: new Date().toISOString(),
    run_id: "test-run-tampered-cp",
    locations: ["Warsaw Downtown"],
    scenarios: [makeScenario()]
  };
  const baseOut = pricingRecommendations.buildPricingRecommendations(payload, options);
  const verified = makeDomVerifiedDecision(baseOut.decisions[0], baseOut.options, new Date(Date.now() - 1000).toISOString());
  assert.notEqual(verified.suggested_rate_pln_day, 1);

  // Tamper suggested_rate_pln_day to 1 while keeping the original dom_repricing intact.
  const tampered = { ...verified, suggested_rate_pln_day: 1 };
  const tamperedPayload = {
    ...baseOut,
    decisions: [tampered],
    recommendations: [tampered],
    recommendation_count: 1
  };
  const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-tampered-rate-"));
  try {
    const cpPath = path.join(cpDir, "checkpoint.json");
    const cp = {
      version: 1,
      input_fingerprint: verifyDom.inputFingerprint(tamperedPayload),
      extractor_hash: verifyDom.extractorCodeHash(),
      entries: {
        0: {
          input_fingerprint: verifyDom.inputFingerprint(tampered),
          status: "confirmed",
          reasons: [],
          verified_at: new Date().toISOString()
        }
      }
    };
    cp.integrity_hash = verifyDom.inputFingerprint(cp);
    fs.writeFileSync(cpPath, JSON.stringify(cp), "utf8");

    const resumed = await verifyDom.verifyActiveRecommendations(tamperedPayload, {
      checkpointPath: cpPath,
      maxDurationMs: 0,
      workDir: cpDir
    });
    assert.equal(resumed.decisions[0].action, "hold");
    assert.equal(resumed.decisions[0].suggested_rate_pln_day, null);
    assert.equal(resumed.dom_verification.confirmed_count, 0);
    assert.equal(resumed.dom_verification.reused_checkpoint_count, 0);
    assert.equal(resumed.dom_verification.checkpoint_expired_count, 1);
  } finally {
    fs.rmSync(cpDir, { recursive: true, force: true });
  }
});

test("GOOD TEST: canonical API-only constraint repair fails closed when API source expires during resume", async () => {
  const realNow = Date.now;
  const baseMs = Date.parse("2026-10-14T10:00:00.000Z");
  const sourceTimeIso = new Date(baseMs).toISOString();
  const options = {
    ...makeValidPricingOptions(),
    apiOnlyConstraintRentalDays: [9]
  };
  const scenario = {
    ...makeScenario({ rentalDays: 9, mmTotal: 1800, comp1Total: 1620, comp2Total: 1710 }),
    generated_at: sourceTimeIso,
    source_validation_by_location: {
      "Warsaw Downtown": { status: "api_dom_conflict_api_used", reasons: ["api_dom_mismatch"] }
    }
  };
  const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-repair-expire-"));
  try {
    Date.now = () => baseMs + 60_000; // 1 min after source: fresh
    const baseOut = pricingRecommendations.buildPricingRecommendations(
      { generated_at: sourceTimeIso, run_id: "test-run-repair", locations: ["Warsaw Downtown"], scenarios: [scenario] },
      options
    );
    const repairItem = baseOut.decisions[0];
    assert.equal(repairItem.recommendation_type, "api_constraint_repair_pending");
    assert.equal(repairItem.requires_dom_constraint_repair, true);

    // Verify the repair 11h59m after source_generated_at so checkpoint entry is fresh (<2h)
    // right before the 12h source_generated_at boundary.
    const almostExpired = baseMs + verifyDom.MAX_CURRENT_RUN_AGE_MS - 1000;
    const expired = baseMs + verifyDom.MAX_CURRENT_RUN_AGE_MS + 1000;
    const verifiedAtIso = new Date(almostExpired - 30_000).toISOString();
    Date.now = () => almostExpired - 30_000;
    const rebuiltRepair = makeDomVerifiedDecision(repairItem, baseOut.options, verifiedAtIso);
    assert.equal(rebuiltRepair.api_constraint_repair?.status, "confirmed");

    const cpPath = path.join(cpDir, "checkpoint.json");
    const cp = {
      version: 1,
      input_fingerprint: verifyDom.inputFingerprint(baseOut),
      extractor_hash: verifyDom.extractorCodeHash(),
      entries: {
        0: {
          input_fingerprint: verifyDom.inputFingerprint(repairItem),
          status: "confirmed",
          repair_attempted: true,
          attempted_at: verifiedAtIso,
          reasons: [],
          verified_at: verifiedAtIso,
          repricing: rebuiltRepair.dom_repricing
        }
      }
    };
    cp.integrity_hash = verifyDom.inputFingerprint(cp);
    fs.writeFileSync(cpPath, JSON.stringify(cp), "utf8");

    // Advance clock past 12h of source_generated_at RIGHT AFTER applyVerdict's rebuild succeeds,
    // so checkpoint entry & dom_verified_at are still <1 min old while API source is >12h old.
    // Only full isSourceVerified() (re-checking canonical API repair source age) catches this.
    let rebuildNowCalls = 0;
    Date.now = () => {
      if (rebuildNowCalls >= 2) return expired;
      if (new Error().stack.includes("rebuildDomRecommendation")) {
        rebuildNowCalls += 1;
      }
      return almostExpired;
    };

    const resumed = await verifyDom.verifyActiveRecommendations(baseOut, {
      checkpointPath: cpPath,
      maxDurationMs: 0,
      workDir: cpDir
    });
    assert.equal(resumed.decisions[0].action, "hold");
    assert.equal(resumed.decisions[0].api_constraint_repair?.status, "failed");
    assert.equal(resumed.decisions[0].api_constraint_repair?.reason, "repair_attempt_already_consumed");
    assert.equal(resumed.dom_verification.confirmed_count, 0);
    assert.equal(resumed.dom_verification.reused_checkpoint_count, 0);
  } finally {
    Date.now = realNow;
    fs.rmSync(cpDir, { recursive: true, force: true });
  }
});

test("GOOD TEST: mergeVerifiedRecommendationShards blocks decision that crosses 12h expiry mid-merge and keeps counts consistent", () => {
  const realNow = Date.now;
  const verifiedMs = Date.parse("2026-10-14T10:00:00.000Z");
  const verifiedIso = new Date(verifiedMs).toISOString();
  const options = makeValidPricingOptions();
  try {
    Date.now = () => verifiedMs + 1000;
    const baseOut = pricingRecommendations.buildPricingRecommendations(
      { generated_at: verifiedIso, run_id: "test-run-merge-12h", locations: ["Warsaw Downtown"], scenarios: [makeScenario()] },
      options
    );
    const verified = makeDomVerifiedDecision(baseOut.decisions[0], baseOut.options, verifiedIso);
    const basePayload = {
      ...baseOut,
      decisions: [verified],
      recommendations: [verified],
      recommendation_count: 1
    };

    // Start just before 12h boundary so initial pendingByKey scan treats it as already verified,
    // then cross 12h before finalDecisions assembly.
    const beforeBoundary = verifiedMs + verifyDom.MAX_CURRENT_RUN_AGE_MS - 1000;
    const afterBoundary = verifiedMs + verifyDom.MAX_CURRENT_RUN_AGE_MS + 1000;
    let nowCalls = 0;
    Date.now = () => {
      nowCalls += 1;
      // First 2 Date.now() calls occur during the initial pendingByKey scan (isSourceVerified + rebuildDomRecommendation).
      return nowCalls <= 2 ? beforeBoundary : afterBoundary;
    };

    const merged = domShards.mergeVerifiedRecommendationShards(basePayload, [], { shardCount: 1 });
    assert.equal(merged.decisions[0].action, "hold");
    assert.equal(merged.decisions[0].dom_verification_status, "dom_verification_shard_missing");
    assert.equal(merged.dom_verification.reused_existing_dom_count, 0);
    assert.equal(merged.dom_verification.confirmed_count, 0);
    assert.equal(merged.dom_verification.blocked_count, 1);
    assert.equal(merged.dom_verification.missing_output_count, 1);
  } finally {
    Date.now = realNow;
  }
});

test("GOOD TEST: mergeVerifiedRecommendationShards matches fail-closed behavior when base input already carried dom_repricing", () => {
  const options = makeValidPricingOptions();
  const baseOut = pricingRecommendations.buildPricingRecommendations(
    { generated_at: new Date().toISOString(), run_id: "test-run-prior-repricing", locations: ["Warsaw Downtown"], scenarios: [makeScenario()] },
    options
  );
  const rawDecision = baseOut.decisions[0];
  // Base decision carries an expired/stale dom_repricing key before the trailing fields
  const staleInput = { dom_repricing: { version: 1, stale: true }, ...rawDecision };
  const basePayload = {
    ...baseOut,
    decisions: [staleInput],
    recommendations: [staleInput],
    recommendation_count: 1
  };
  const createdAt = new Date(Date.now() - 5000).toISOString();
  const startedAt = new Date(Date.now() - 2000).toISOString();
  const completedAt = new Date(Date.now() - 1000).toISOString();
  const verifiedAt = new Date(Date.now() - 1500).toISOString();
  const shards = domShards.splitActiveRecommendations(basePayload, 1, createdAt);
  const shardInput = shards[0];
  const extractorHash = verifyDom.extractorCodeHash();
  const rebuilt = makeDomVerifiedDecision(staleInput, baseOut.options, verifiedAt);
  const shardOut = {
    ...shardInput,
    generated_at: completedAt,
    decisions: [rebuilt],
    recommendations: [rebuilt],
    recommendation_count: 1,
    dom_verification: {
      active_input_count: 1,
      reused_existing_dom_count: 0,
      reused_checkpoint_count: 0,
      reused_checkpoint_group_count: 0,
      checkpoint_expired_count: 0,
      input_fingerprint: verifyDom.inputFingerprint(shardInput),
      extractor_hash: extractorHash,
      ...verifyDom.groupTimingMetadata([], extractorHash, 0),
      started_at: startedAt,
      completed_at: completedAt,
      live_dom_check_count: 1,
      live_dom_group_count: 1,
      processed_live_dom_group_count: 1,
      skipped_live_dom_group_count: 0,
      confirmed_count: 1,
      blocked_count: 0,
      recalculated_count: 1,
      policy_hold_count: 0,
      budget_exhausted: false,
      budget_exhausted_count: 0,
      elapsed_ms: 10
    }
  };
  // Because staleInput had dom_repricing before other keys, rebuilding from staleInput vs record.input
  // produces a different key order — full isSourceVerified() rejects it fail-closed just like main.
  const merged = domShards.mergeVerifiedRecommendationShards(basePayload, [shardOut], { shardCount: 1 });
  assert.equal(merged.decisions[0].action, "hold");
  assert.equal(merged.dom_verification.unverified_output_count, 1);
  assert.equal(merged.dom_verification.confirmed_count, 0);
});

test("GOOD TEST: non-array mandatoryGroupFloorsPlnDay entry throws TypeError and compileMandatoryZoneFloors preserves first match", () => {
  const badOptions = {
    ...makeValidPricingOptions(),
    mandatoryGroupFloorsPlnDay: {
      EDAV: { minDays: 1, maxDays: 35, minimumRatePlnDay: 999 }
    }
  };
  const payload = {
    generated_at: new Date().toISOString(),
    run_id: "test-run-bad-group-floor",
    locations: ["Warsaw Downtown"],
    scenarios: [{ ...makeScenario({ mmTotal: 600, comp1Total: 540, comp2Total: 570 }), group: "EDAV" }]
  };
  assert.throws(
    () => pricingRecommendations.buildPricingRecommendations(payload, badOptions),
    TypeError
  );
  assert.throws(
    () => pricingRules.resolveCompiledGroupFloorPlnDay("EDAV", 3, badOptions, "2026-10-15", false),
    TypeError
  );
  assert.throws(
    () => pricingRules.resolveCompiledGroupFloorPlnDay("EDAV", 3, {
      mandatoryGroupFloorsPlnDay: { "*": { minDays: 1, maxDays: 35, minimumRatePlnDay: 999 } }
    }, "2026-10-15", false),
    TypeError
  );

  // First-match semantics matching Array.prototype.find in resolveMandatoryZoneFloorPlnDay
  const overlapping = {
    mandatoryZoneFloorsPlnDay: {
      WA1: [
        { minDays: 1, maxDays: 5, minimumRatePlnDay: 222 },
        { minDays: 3, maxDays: 35, minimumRatePlnDay: 111 }
      ]
    }
  };
  const compiled = pricingRules.compileMandatoryZoneFloors(overlapping);
  assert.equal(compiled.get("WA1")[3], pricingRules.resolveMandatoryZoneFloorPlnDay("WA1", 3, overlapping));
  assert.equal(compiled.get("WA1")[3], 222);
});

test("GOOD TEST: in-place mutation of rawOptions after preparePricingContext is detected and ignored", () => {
  const mutableOptions = {
    ...makeValidPricingOptions(),
    recommendedFallbackToMinimum: true,
    recommendedWindowStartDate: "2026-10-10",
    mandatoryGroupFloorsPlnDay: {},
    mandatoryZoneFloorsPlnDay: {},
    locationTypeFloorsPlnDay: null,
    mandatoryScopedFloorsPlnDay: [
      {
        groups: ["EDAV"],
        zones: ["WA2"],
        startDate: "2026-10-01",
        endDate: "2026-10-31",
        minDays: 3,
        maxDays: 4,
        minimumRatePlnDay: 40,
        overrideProtected: false
      }
    ]
  };
  const payload = {
    generated_at: new Date().toISOString(),
    run_id: "test-run-inplace-mutation",
    locations: ["Warsaw Downtown"],
    scenarios: [{ ...makeScenario({ mmTotal: 600, comp1Total: 540, comp2Total: 570 }), group: "EDAV" }]
  };

  const preparedCtx = pricingRecommendations.preparePricingContext(mutableOptions);
  const beforeMutation = pricingRecommendations.buildPricingRecommendations(payload, mutableOptions, preparedCtx);
  assert.equal(beforeMutation.decisions[0].action, "decrease");

  // Mutate the SAME rawOptions object in place (40 -> 999)
  mutableOptions.mandatoryScopedFloorsPlnDay[0].minimumRatePlnDay = 999;

  const expected = pricingRecommendations.buildPricingRecommendations(payload, mutableOptions);
  const afterMutation = pricingRecommendations.buildPricingRecommendations(payload, mutableOptions, preparedCtx);
  assert.deepEqual(afterMutation.decisions, expected.decisions);
  assert.equal(afterMutation.decisions[0].mandatory_minimum_rate_pln_day, 999);
  assert.equal(afterMutation.decisions[0].action, "increase");
  assert.ok(afterMutation.decisions[0].suggested_rate_pln_day >= 999);
});

test("GOOD TEST: in-place mutation of payload.options during async verifyActiveRecommendations fails closed", async () => {
  const options = makeValidPricingOptions();
  const baseOut = pricingRecommendations.buildPricingRecommendations(
    { generated_at: new Date().toISOString(), run_id: "test-run-async-opt-mut", locations: ["Warsaw Downtown"], scenarios: [makeScenario()] },
    options
  );
  const verified = makeDomVerifiedDecision(baseOut.decisions[0], baseOut.options, new Date(Date.now() - 1000).toISOString());
  assert.equal(verified.action, "decrease");

  const payload = {
    ...baseOut,
    options: structuredClone(baseOut.options),
    decisions: [verified],
    recommendations: [verified],
    recommendation_count: 1
  };
  const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-async-opt-mut-"));
  try {
    const promise = verifyDom.verifyActiveRecommendations(payload, {
      checkpointPath: path.join(cpDir, "checkpoint.json"),
      maxDurationMs: 0,
      workDir: cpDir
    });
    // Mutate payload.options in place after initial sync pass, while async verification/close awaits settle
    payload.options.locationTypeFloorsPlnDay.minimumRatesByKind.city += 500;
    const result = await promise;
    assert.equal(result.decisions[0].action, "hold");
    assert.equal(result.decisions[0].suggested_rate_pln_day, null);
    assert.equal(result.dom_verification.confirmed_count, 0);
    assert.equal(result.dom_verification.checkpoint_expired_count, 1);
  } finally {
    fs.rmSync(cpDir, { recursive: true, force: true });
  }
});
