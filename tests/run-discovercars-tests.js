const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { chromium } = require("playwright");

const { loadConfig } = require("../src/discovercars/config");
const { normalizeWhitespace, parseMoney, toCsv } = require("../src/discovercars/utils");
const {
  buildGeoSearchPayload,
  createSharedBrowserProvider,
  dedupeOffers,
  DiscoverCarsScraper,
  extractOffersFromSearchApiPayload,
  resolveGeoLocationOverride,
  searchApiPayloadMatchesPeriod
} = require("../src/discovercars/scraper");
const { mergePricingRecommendations } = require("../src/mergePricingRecommendations");
const { buildLocationBreakdown, searchCheapestOffers } = require("../src/discoverCars");
const { buildPricingRecommendations } = require("../src/pricingRecommendations");
const { buildHtmlReport, buildReportData, generateReportFromFile } = require("../src/reportHtml");
const { buildPublicResultsPayload } = require("../src/publicResults");
const { buildTelegramSummary, formatDuration, summarizeNumberList } = require("../src/telegramSummary");
const {
  buildSanityComparison,
  enrichRecommendationsWithBaseline,
  selectSanitySample
} = require("../src/mmRateSanityCheck");
const { buildCalibrationUpdate } = require("../src/updateBrokerMarkupCalibration");
const { buildQualityReport, buildScrapeQualityReport } = require("../src/workflowQualityAlerts");
const { verifyActiveRecommendations } = require("../src/verifyActiveRecommendationsDom");
const { mergePayloads } = require("../src/mergeDiscovercarsResults");
const { parseArgs: parseChunkedArgs, runCommand } = require("../src/runDiscovercarsChunked");
const { createCheckpointController } = require("../src/index");
const {
  isChunkPayloadComplete,
  isRunPayloadComplete,
  isScenarioCheckpointComplete,
  resolveGlobalConcurrency
} = require("../src/executionPolicy");
const { buildGeoLocationOverrides, buildLocationZones, buildMmStationsByLocation, buildPinnedLocationIds, getDailyLocations, normalizeStationName, selectLocationCandidates } = require("../src/locationRegistry");
const {
  filterOffersByTransmission,
  findTransmissionInCandidate,
  normalizeTransmission
} = require("../src/extractors");

function runTest(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  }
}

runTest("parseMoney handles common currency formats", () => {
  assert.deepEqual(parseMoney("EUR 123.45"), {
    value: 123.45,
    currency: "EUR",
    raw: "EUR 123.45"
  });

  assert.deepEqual(parseMoney("1 234,56 zł"), {
    value: 1234.56,
    currency: "ZŁ",
    raw: "1 234,56 zł"
  });
});

runTest("parseMoney ignores rental duration before a currency-tagged total", () => {
  assert.deepEqual(parseMoney("Total for 3 days PLN 295.40"), {
    value: 295.4,
    currency: "PLN",
    raw: "Total for 3 days PLN 295.40"
  });
});

runTest("transmission helpers recognize automatic, manual, and ACRISS codes", () => {
  assert.equal(normalizeTransmission("Automatic Transmission"), "automatic");
  assert.equal(normalizeTransmission("Manual Transmission"), "manual");
  assert.equal(normalizeTransmission("CGAV"), "automatic");
  assert.equal(normalizeTransmission("CDMV"), "manual");
  assert.equal(findTransmissionInCandidate({ sipp: "CDAR" }), "automatic");
  assert.equal(findTransmissionInCandidate({ sipp: "CXMR" }), "manual");
  assert.equal(
    findTransmissionInCandidate({ vehicle: { specs: { gearboxType: "Automatic" } } }),
    "automatic"
  );
});

runTest("automatic transmission filter removes manual and unknown offers", () => {
  const filtered = filterOffersByTransmission(
    [
      { provider_name: "Manual Supplier", total_price: 100, transmission: "manual" },
      { provider_name: "Unknown Supplier", total_price: 110 },
      { provider_name: "Automatic Supplier", total_price: 120, transmission: "automatic" }
    ],
    "automatic"
  );

  assert.deepEqual(
    filtered.map((offer) => offer.provider_name),
    ["Automatic Supplier"]
  );
});

runTest("DiscoverCars search API parser uses data.offers, ignores filter pseudo-prices and keeps DiscoverCars choice", () => {
  const offers = extractOffersFromSearchApiPayload(
    {
      data: {
        offers: [
          {
            price: { raw: 120, formatted: "PLN 120.00" },
            supplier: { name: "Manual Supplier", rating: { score: "8.1" } },
            vehicle: {
              carName: "Toyota Yaris",
              sipp: "EDMR",
              specifications: { isAutomaticTransmission: 0 }
            }
          },
          {
            price: { raw: 150, formatted: "PLN 150.00" },
            supplier: { name: "Automatic Supplier", rating: { score: "8.8" } },
            vehicle: {
              carName: "Toyota Corolla",
              sipp: "CDAR",
              specifications: { isAutomaticTransmission: 1 }
            }
          },
          {
            price: { raw: 99, formatted: "PLN 99.00" },
            supplier: { name: "Discover Cars Choice", rating: { score: "9.0" } },
            vehicle: {
              carName: "Promo",
              sipp: "EDAR",
              specifications: { isAutomaticTransmission: 1 }
            }
          }
        ],
        filter: {
          supplier: [
            { title: "Fake Filter Supplier", min: "PLN 1.00" }
          ],
          carSpecifications: [
            { key: "transmission-a", min: "PLN 99.00", title: "Automatic Transmission" }
          ]
        }
      }
    },
    "Krakow Airport (KRK)",
    "https://www.discovercars.com/api/v2/search/test"
  );

  assert.deepEqual(
    offers.map((offer) => [offer.provider, offer.totalPrice, offer.transmission]),
    [
      ["Manual Supplier", 120, "manual"],
      ["Automatic Supplier", 150, "automatic"],
      ["DiscoverCars choice", 99, "automatic"]
    ]
  );
  assert.equal(filterOffersByTransmission(offers, "automatic")[0].provider, "Automatic Supplier");
});

runTest("DiscoverCars API outcome preserves automatic and all offer views", () => {
  const scraper = new DiscoverCarsScraper({
    pickupDate: "2026-07-20",
    pickupTime: "11:00",
    dropoffDate: "2026-07-22",
    dropoffTime: "11:00",
    transmissionFilter: "automatic",
    maxProvidersPerLocation: 10
  });
  const period = {
    pickupDatetime: "2026-07-20T11:00:00+02:00",
    dropoffDatetime: "2026-07-22T11:00:00+02:00"
  };
  const outcome = scraper.buildApiOutcome({
    data: {
      offers: [
        {
          price: { raw: 100, formatted: "PLN 100.00" },
          supplier: { name: "Manual Supplier" },
          vehicle: { sipp: "EDMR", specifications: { isAutomaticTransmission: 0 } },
          pickupClosingInfo: period
        },
        {
          price: { raw: 120, formatted: "PLN 120.00" },
          supplier: { name: "Automatic Supplier" },
          vehicle: { sipp: "EDAR", specifications: { isAutomaticTransmission: 1 } },
          pickupClosingInfo: period
        }
      ]
    }
  }, "Warsaw", "api");

  assert.equal(outcome.results.length, 1);
  assert.equal(outcome.offerViews.automatic.length, 1);
  assert.equal(outcome.offerViews.all.length, 2);
});

runTest("location breakdown counts offers cheaper than MM before limiting providers to top3", () => {
  const breakdown = buildLocationBreakdown("Warsaw", [
    { provider_name: "Supplier A", total_price: 80, currency: "PLN", car_name: "A1" },
    { provider_name: "Supplier A", total_price: 90, currency: "PLN", car_name: "A2" },
    { provider_name: "Supplier B", total_price: 95, currency: "PLN", car_name: "B1" },
    { provider_name: "MM Cars Rental", total_price: 100, currency: "PLN", car_name: "MM1" },
    { provider_name: "Supplier C", total_price: 110, currency: "PLN", car_name: "C1" }
  ]);

  assert.equal(breakdown.mm_provider_rank, 3);
  assert.equal(breakdown.cheaper_offer_count, 3);
  assert.equal(breakdown.top_3_offers.length, 3);
});

runTest("explicit geo points use the direct geo-search payload", () => {
  assert.equal(resolveGeoLocationOverride("Galeria Krakowska Shopping Mall"), null);
  const geoLocation = resolveGeoLocationOverride("Fixture Geo Point", { "Fixture Geo Point": {
    latitude: 50.0662682, longitude: 19.9461205, radiusMeters: 20000, geoLocationName: "Pawia 5, 31-154 Krakow, Poland" } });
  assert.equal(geoLocation.latitude, 50.0662682);
  assert.equal(geoLocation.longitude, 19.9461205);

  const payload = buildGeoSearchPayload({
    pickupDate: "2026-07-20",
    pickupTime: "11:00",
    dropoffDate: "2026-07-22",
    dropoffTime: "11:00",
    residenceCountry: "Poland",
    driverAge: 30
  }, geoLocation);
  assert.equal(payload.pickup_from, "2026-07-20 11:00");
  assert.equal(payload.pickup_to, "2026-07-22 11:00");
  assert.equal(payload.radius_meters, 20000);
  assert.equal(payload.residence_country, "PL");
});

runTest("DiscoverCars API period guard rejects stale search results", () => {
  const config = {
    pickupDate: "2026-07-20",
    pickupTime: "11:00",
    dropoffDate: "2026-07-22",
    dropoffTime: "11:00"
  };
  const payload = {
    data: {
      offers: [{
        pickupClosingInfo: {
          pickupDatetime: "2026-07-20T11:00:00+02:00",
          dropoffDatetime: "2026-07-22T11:00:00+02:00"
        }
      }]
    }
  };
  assert.equal(searchApiPayloadMatchesPeriod(payload, config), true);
  payload.data.offers[0].pickupClosingInfo.pickupDatetime = "2026-07-12T11:00:00+02:00";
  assert.equal(searchApiPayloadMatchesPeriod(payload, config), false);
});

runTest("mergePayloads combines chunked scenarios in date and duration order", () => {
  const merged = mergePayloads([
    {
      generated_at: "2026-06-29T10:00:00.000Z",
      locations: ["Krakow Airport (KRK)"],
      scenarios: [
        {
          scenario_id: "date-20260708-3d",
          start_date: "2026-07-08",
          rental_days: 3,
          results: [],
          errors: [],
          top_3_plus_mm_by_location: {}
        }
      ]
    },
    {
      generated_at: "2026-06-29T11:00:00.000Z",
      locations: ["Krakow Airport (KRK)"],
      scenarios: [
        {
          scenario_id: "date-20260701-2d",
          start_date: "2026-07-01",
          rental_days: 2,
          results: [],
          errors: [],
          top_3_plus_mm_by_location: {}
        }
      ]
    }
  ], ["chunk-2.json", "chunk-1.json"]);

  assert.deepEqual(
    merged.scenarios.map((scenario) => scenario.scenario_id),
    ["date-20260701-2d", "date-20260708-3d"]
  );
  assert.deepEqual(merged.start_dates, ["2026-07-01", "2026-07-08"]);
  assert.equal(merged.merge_meta.source_files.length, 2);
});

runTest("mergePayloads refreshes only locations present in a partial update", () => {
  const base = {
    generated_at: "2026-07-09T01:00:00.000Z",
    locations: ["Airport", "City"],
    scenarios: [{
      scenario_id: "date-20260710-2d",
      start_date: "2026-07-10",
      rental_days: 2,
      generated_at: "2026-07-09T01:00:00.000Z",
      results: [{ location: "Airport", total_price: 100 }, { location: "City", total_price: 110 }],
      errors: [],
      top_3_plus_mm_by_location: {
        Airport: { top_3: [{ total_price: 100 }] },
        City: { top_3: [{ total_price: 110 }] }
      }
    }]
  };
  const update = {
    generated_at: "2026-07-09T05:00:00.000Z",
    locations: ["Airport"],
    scenarios: [{
      scenario_id: "date-20260710-2d",
      start_date: "2026-07-10",
      rental_days: 2,
      results: [{ location: "Airport", total_price: 90 }],
      errors: [],
      top_3_plus_mm_by_location: { Airport: { top_3: [{ total_price: 90 }] } }
    }]
  };

  const merged = mergePayloads([base, update], ["base/results.json", "update/results.json"]);
  const scenario = merged.scenarios[0];
  assert.equal(scenario.top_3_plus_mm_by_location.Airport.top_3[0].total_price, 90);
  assert.equal(scenario.top_3_plus_mm_by_location.City.top_3[0].total_price, 110);
  assert.equal(scenario.source_generated_at_by_location.Airport, "2026-07-09T05:00:00.000Z");
  assert.equal(scenario.source_generated_at_by_location.City, "2026-07-09T01:00:00.000Z");
  assert.equal(merged.merge_meta.partial_scenario_merge_count, 1);
});

runTest("API DOM sanity prefers browser when comparable prices differ materially", () => {
  const scraper = new DiscoverCarsScraper({ pickupDate: "2026-07-10", dropoffDate: "2026-07-12" });
  const api = [
    { provider: "MM Cars Rental", totalPrice: 100, currency: "PLN" },
    { provider: "Other", totalPrice: 110, currency: "PLN" },
    { provider: "Third", totalPrice: 120, currency: "PLN" }
  ];
  for (const offer of api) Object.assign(offer, { source: "api", transmission: "automatic" });
  const browser = api.map((item) => ({ ...item, source: "dom" }));
  assert.equal(scraper.compareApiAndBrowserOutcomes(api, browser).preferBrowser, false);
  browser[0].totalPrice = 120;
  assert.equal(scraper.compareApiAndBrowserOutcomes(api, browser).preferBrowser, true);
});

runTest("API DOM comparison cannot confirm a missing ranking provider", () => {
  const scraper = new DiscoverCarsScraper({ pickupDate: "2026-07-10", dropoffDate: "2026-07-12" });
  const api = [
    { provider: "MM Cars Rental", totalPrice: 100, currency: "PLN" },
    { provider: "Other", totalPrice: 110, currency: "PLN" },
    { provider: "Third", totalPrice: 120, currency: "PLN" }
  ];
  for (const offer of api) Object.assign(offer, { source: "api", transmission: "automatic" });
  const comparison = scraper.compareApiAndBrowserOutcomes(api, api.slice(0, 2).map(item => ({ ...item, source: "dom" })));
  assert.equal(comparison.preferBrowser, false);
  assert.equal(comparison.confirmed, false);
  assert(comparison.reasons.includes("dom_required_provider_missing"));
});

runTest("API DOM sanity increases DOM validation after repeated drift", () => {
  const scraper = new DiscoverCarsScraper({
    pickupDate: "2026-07-10",
    dropoffDate: "2026-07-12",
    apiDomSanityRate: 0.05,
    apiDomDriftMinComparisons: 20,
    apiDomDriftState: { by_location: {} }
  });
  for (let index = 0; index < 20; index += 1) {
    scraper.recordApiDomComparison("Warsaw", { reasons: index < 6 ? ["mm_price_mismatch"] : [] });
  }
  assert.equal(scraper.getLocationValidationRate("Warsaw"), 0.2);
  assert.equal(scraper.getLocationValidationRate("Krakow"), 0.05);
  assert.equal(scraper.apiDomTelemetry.adaptive_validation_triggered, true);
  assert.equal(scraper.buildApiDomTelemetrySummary().drift_rate_percent, 30);
});

runTest("sparse API results use the adaptive sample rate without throwing", () => {
  const scraper = new DiscoverCarsScraper({
    pickupDate: "2026-08-27",
    dropoffDate: "2026-08-29",
    apiDomSanityRate: 0,
    apiDomDriftState: { by_location: {} }
  });
  let shouldValidate = null;
  assert.doesNotThrow(() => {
    shouldValidate = scraper.shouldValidateApiOutcome("Warsaw Airport (WAW)", [
      { provider: "Provider A", totalPrice: 100 },
      { provider: "Provider B", totalPrice: 110 }
    ]);
  });
  assert.equal(typeof shouldValidate, "boolean");
});

runTest("pricing candidates wait for final recommendation DOM validation", () => {
  const scraper = new DiscoverCarsScraper({
    pickupDate: "2026-07-10",
    dropoffDate: "2026-07-12",
    apiDomSanityRate: 0,
    apiDomDriftState: { by_location: {} }
  });
  const activeTop1Gap = [
    { provider: "MM Cars Rental", totalPrice: 200, currency: "PLN" },
    { provider: "Other", totalPrice: 240, currency: "PLN" },
    { provider: "Third", totalPrice: 260, currency: "PLN" }
  ];
  const inactiveTop1Gap = activeTop1Gap.map((item) => ({ ...item }));
  inactiveTop1Gap[1].totalPrice = 218;
  assert.equal(scraper.shouldValidateApiOutcome("Warsaw", activeTop1Gap), false);
  assert.equal(scraper.shouldValidateApiOutcome("Krakow", inactiveTop1Gap), false);
});

runTest("sparse API results respect the per-location DOM validation cap", () => {
  const scraper = new DiscoverCarsScraper({
    pickupDate: "2026-07-10",
    dropoffDate: "2026-07-12",
    apiDomSanityRate: 0.05,
    apiDomMaxValidationsPerLocation: 50,
    apiDomDriftState: { by_location: {} }
  });
  scraper.getLocationDriftState("Gdansk Downtown").validation_count = 50;
  const sparseOffers = [{ provider: "Autounion", totalPrice: 120, currency: "PLN" }];
  assert.equal(scraper.shouldValidateApiOutcome("Gdansk Downtown", sparseOffers), false);
});

runTest("chunked runner expands rolling days into ISO start dates", () => {
  const options = parseChunkedArgs([
    "--rolling-days=3",
    "--durations=2",
    "--locations=Warsaw",
    "--chunk-stall-timeout=120000",
    "--skip-postprocess"
  ]);

  assert.equal(options.startDates.length, 3);
  assert.deepEqual(options.durations, [2]);
  assert.deepEqual(options.locations, ["Warsaw"]);
  assert.equal(options.locationConcurrency, 3);
  assert.equal(options.chunkStallTimeoutMs, 120000);
  for (const startDate of options.startDates) {
    assert.match(startDate, /^\d{4}-\d{2}-\d{2}$/);
  }
});

runTest("loadConfig merges repeated locations and validates required fields", () => {
  const config = loadConfig([
    "--location",
    "Warsaw",
    "--location",
    "Krakow",
    "--pickup-date",
    "2026-05-15",
    "--pickup-time",
    "10:00",
    "--dropoff-date",
    "2026-05-18",
    "--dropoff-time",
    "10:00"
  ]);

  assert.deepEqual(config.locations, ["Warsaw", "Krakow"]);
  assert.equal(config.pickupDate, "2026-05-15");
  assert.equal(config.dropoffTime, "10:00");
  assert.equal(config.apiTimeoutMs, 20000);
});

runTest("location registry is the source for daily locations, zones, and geo overrides", () => {
  const dailyLocations = getDailyLocations();
  const zones = buildLocationZones();
  const geoOverrides = buildGeoLocationOverrides();
  const registry = JSON.parse(fs.readFileSync(path.join(__dirname, '../locations.config.json'), 'utf8'));
  assert.deepEqual(dailyLocations, registry.profiles.daily.map(id => {
    const point = registry.locations.find(entry => entry.id === id);
    assert.ok(point, `daily profile references registered point: ${id}`);
    return point.scraper_label;
  }));
  assert.equal(new Set(dailyLocations).size, dailyLocations.length);
  assert(dailyLocations.includes("Wroclaw Train Station"));
  assert.ok(zones["Wroclaw Train Station"].includes("WR2"));
  assert.ok(zones["Wroclaw Downtown"].includes("WR1"));
  assert(dailyLocations.includes("Galeria Krakowska Shopping Mall"));
  assert(dailyLocations.includes("Bydgoszcz Airport (BZG)"));
  assert(dailyLocations.includes("Lodz Downtown"));
  assert(dailyLocations.includes("Lodz Lublinek Airport (LCJ)"));
  assert(dailyLocations.includes("Lubin Downtown"));
  assert(dailyLocations.includes("Olsztyn Downtown"));
  assert(dailyLocations.includes("Opole Downtown"));
  assert(dailyLocations.includes("Torun Downtown"));
  assert(dailyLocations.includes("Warsaw Downtown"));
  assert(!dailyLocations.includes("Warsaw West Train Station"));
  // Live 20.12.2026 prices: Centralna sells WA1, Downtown sells WA2, Zachodnia sells WSTW.
  assert.deepEqual(zones["Warsaw Train Station"], ["WA1"]);
  assert.deepEqual(zones["Warsaw Downtown"], ["WA2"]);
  assert.deepEqual(zones["Warsaw West Railway Station"], ["WSTW"]);
  assert.ok(["KRLO", "KRTI"].every(zone => zones["Krakow Airport (KRK)"].includes(zone)));
  assert.deepEqual(zones["Warsaw"], ["WA1", "WA2", "WALO"]);
  assert.deepEqual(geoOverrides, {});
  const mmStations = buildMmStationsByLocation();
  // Live 2027 rate shapes tie KRGA to DiscoverCars "Krakow Centrum" and KRDW to "Krakow Train Station".
  assert.equal(mmStations["Galeria Krakowska Shopping Mall"], "krakow centrum");
  assert.equal(mmStations["Krakow Train Station"], "krakow train station");
  assert.equal(mmStations["Warsaw Train Station"], "warsaw train station");
  assert.equal(mmStations["Warsaw Downtown"], "downtown");
  assert.equal(mmStations["Warsaw West Railway Station"], "warsaw west train station");
  for (const point of registry.locations) {
    assert.equal(Boolean(mmStations[point.scraper_label]), point.kind === "city", `MM point for ${point.scraper_label}`);
  }

  const config = loadConfig(["--config", "discovercars.config.example.json"]);
  assert.equal(config.pinnedLocationIds["Wroclaw Train Station"], 8507);
  assert.equal(config.pinnedLocationIds["Galeria Krakowska Shopping Mall"], 360234);
  assert.equal(config.geoLocationOverrides["Galeria Krakowska Shopping Mall"], undefined);
  assert.equal(config.mmStationByLocation["Katowice Downtown"], "katowice centrum");
});

runTest("Szczecin searches select the exact airport, downtown and station with distinct Excel zones", () => {
  const locations = getDailyLocations();
  const config = loadConfig(["--config", "discovercars.config.example.json"]);
  const zones = buildLocationZones();
  const candidates = [
    { placeID: 389, place: "Szczecin (all locations)", city: "Szczecin" },
    { placeID: 3445, place: "Szczecin Downtown", city: "Szczecin" },
    { placeID: 1943, place: "Szczecin Goleniow Airport (SZZ)", city: "Szczecin" },
    { placeID: 355153, place: "Szczecin Train Station", city: "Szczecin" }
  ];
  for (const [label, zone, placeId] of [
    ["Szczecin Goleniow Airport (SZZ)", "SZLO", 1943],
    ["Szczecin Downtown", "SZO1", 3445],
    ["Szczecin Train Station", "SZ1", 355153]
  ]) {
    assert(locations.includes(label));
    assert.ok(zones[label].includes(zone));
    for (const other of ["Szczecin Goleniow Airport (SZZ)", "Szczecin Downtown", "Szczecin Train Station"]) {
      if (other !== label) assert.ok(!zones[other].includes(zone), `${zone} belongs only to its registered Szczecin point`);
    }
    assert.equal(config.pinnedLocationIds[label], placeId);
    assert.deepEqual(selectLocationCandidates(label, candidates, config.pinnedLocationIds).map((point) => point.placeID), [placeId]);
    assert.deepEqual(selectLocationCandidates(label, [], config.pinnedLocationIds).map((point) => point.placeID), [placeId]);
  }
});

runTest("toCsv writes stable header and row data", () => {
  const csv = toCsv([
    {
      location: "Warsaw",
      provider: "Alamo",
      providerRating: 8.7,
      totalPrice: 199.99,
      currency: "EUR",
      source: "network"
    }
  ]);

  assert.match(csv, /^location,duration_days,pickup_date,dropoff_date,provider,provider_rating,total_price,currency,source/);
  assert.match(csv, /Warsaw,,,,Alamo,8\.7,199\.99,EUR,network/);
});

runTest("buildHtmlReport renders compact tables and MM Cars Rental highlight", () => {
  const payload = {
    generated_at: "2026-05-04T15:00:00.000Z",
    time_zone: "Europe/Warsaw",
    locations: ["Warsaw"],
    scenarios: [
      {
        scenario_id: "2026-05-05-2",
        start_day_label: "2026-05-05 (Tuesday)",
        pickup_date: "2026-05-05T10:00:00+02:00",
        dropoff_date: "2026-05-07T10:00:00+02:00",
        rental_days: 2,
        top_3_plus_mm_by_location: {
          Warsaw: {
            top_3: [
              { provider_name: "Alamo", provider_rating: 8.7, total_price: 100, currency: "PLN", rental_days: 2 },
              { provider_name: "MM Cars Rental", provider_rating: 8.8, total_price: 115, currency: "PLN", rental_days: 2 }
            ],
            mm_cars_rental: {
              provider_name: "MM Cars Rental",
              provider_rating: 8.8,
              total_price: 115,
              currency: "PLN",
              rental_days: 2
            }
          }
        }
      }
    ]
  };
  const html = buildHtmlReport(payload);
  const automatic = buildReportData(payload).scenarios[0].rows[0][2];

  assert.match(html, /<table aria-label="Porównanie cen:/);
  assert.match(html, /Top 1 firma/);
  assert.match(html, /Top 1 PLN\/d/);
  assert.equal(automatic[0], "Alamo (8.7)");
  assert.equal(automatic[2], "50,00 PLN/d");
  assert.equal(automatic[5], "MM Cars Rental (8.8)");
  assert.equal(automatic[6], "mm mm-close");
  assert.match(html, /bez MM Cars Rental/);
  assert.match(html, /Kontrola cen DiscoverCars/);
  assert.match(html, /Wygenerowano:/);
  assert.match(html, /Legenda oznaczeń/);
  assert.doesNotMatch(html, /Not available|Scenario \d|rental_days|\/day/);
});

runTest("buildHtmlReport marks MM Cars Rental when top2 is at least 10 PLN per day above MM top1", () => {
  const payload = {
    generated_at: "2026-05-04T15:00:00.000Z",
    time_zone: "Europe/Warsaw",
    locations: ["Warsaw"],
    scenarios: [
      {
        scenario_id: "2026-05-05-2",
        start_day_label: "2026-05-05 (Tuesday)",
        pickup_date: "2026-05-05T10:00:00+02:00",
        dropoff_date: "2026-05-07T10:00:00+02:00",
        rental_days: 2,
        top_3_plus_mm_by_location: {
          Warsaw: {
            top_3: [
              { provider_name: "MM Cars Rental", provider_rating: 8.8, total_price: 100, currency: "PLN", rental_days: 2 },
              { provider_name: "Alamo", provider_rating: 8.7, total_price: 120, currency: "PLN", rental_days: 2 }
            ],
            mm_cars_rental: {
              provider_name: "MM Cars Rental",
              provider_rating: 8.8,
              total_price: 100,
              currency: "PLN",
              rental_days: 2
            }
          }
        }
      }
    ]
  };
  const automatic = buildReportData(payload).scenarios[0].rows[0][2];

  assert.equal(automatic[0], "MM Cars Rental (8.8)");
  assert.equal(automatic[1], "mm mm-top1-gap");
  assert.equal(automatic[2], "50,00 PLN/d");
  assert.equal(automatic[12], "mm mm-top1-gap");
  assert.match(buildHtmlReport(payload), /MM Cars Rental jest Top1; kolejna firma jest droższa o 10-19,99 PLN\/d/);
});

runTest("public results keep report views while removing duplicated technical payload", () => {
  const automaticMm = {
    provider_name: "MM Cars Rental",
    provider_rating: 8.8,
    total_price: 220,
    currency: "PLN",
    rental_days: 2,
    car_name: "Kia Rio",
    source: "api",
    source_url: "https://example.test/private-search"
  };
  const compact = buildPublicResultsPayload({
    generated_at: "2026-08-19T05:00:00.000Z",
    locations: ["Warsaw Chopin Airport (WAW)"],
    scenarios: [{
      scenario_id: "2026-08-20__2",
      start_date: "2026-08-20",
      rental_days: 2,
      results: [automaticMm],
      top_3_by_location: { "Warsaw Chopin Airport (WAW)": [automaticMm] },
      top_3_plus_mm_by_location: {
        "Warsaw Chopin Airport (WAW)": { top_3: [automaticMm], mm_cars_rental: automaticMm }
      },
      offer_views_by_location: {
        "Warsaw Chopin Airport (WAW)": {
          automatic: { top_3: [automaticMm], mm_cars_rental: automaticMm, mm_provider_rank: 1, cheaper_offer_count: 0 },
          all: { top_3: [{ ...automaticMm, total_price: 200 }], mm_cars_rental: automaticMm, mm_provider_rank: 2, cheaper_offer_count: 3 }
        }
      }
    }]
  });

  const scenario = compact.scenarios[0];
  const views = scenario.offer_views_by_location["Warsaw Chopin Airport (WAW)"];
  assert.equal(compact.schema_version, 2);
  assert.equal(views.automatic.mm_provider_rank, 1);
  assert.equal(views.all.cheaper_offer_count, 3);
  assert.equal(views.all.top_3[0].total_price, 200);
  assert.equal(views.automatic.mm_cars_rental.provider_rating, 8.8);
  const withoutMm = buildPublicResultsPayload({ locations: ["A"], scenarios: [{ offer_views_by_location: {
    A: { automatic: { top_3: [], mm_cars_rental: null, cheaper_offer_count: null } } } }] });
  assert.equal(withoutMm.scenarios[0].offer_views_by_location.A.automatic.cheaper_offer_count, null);
  assert.equal("results" in scenario, false);
  assert.equal("top_3_by_location" in scenario, false);
  assert.equal("top_3_plus_mm_by_location" in scenario, false);
  assert.doesNotMatch(JSON.stringify(compact), /source_url|private-search|car_name/);
});

runTest("GitHub Pages publishes compact results while Actions keeps the full artifact", () => {
  const githubDir = path.join(__dirname, "..", ".github");
  const workflow = fs.readFileSync(path.join(githubDir, "workflows", "discovercars-daily.yml"), "utf8");
  const publication = fs.readFileSync(path.join(githubDir, "actions", "publish-discovercars-pages", "action.yml"), "utf8");
  assert.match(workflow, /uses: \.\/\.github\/actions\/publish-discovercars-pages/);
  assert.match(publication, /node src\/publicResults\.js output\/results-latest\.json output\/results-public\.json/);
  assert.match(publication, /cp output\/results-public\.json "pages\/\$run_dir\/results-latest\.json"/);
  assert.match(workflow, /name: Upload scraper results[\s\S]*output\/results-latest\.json/);
});

runTest("Playwright installation avoids apt and cannot block the workflow for hours", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "discovercars-daily.yml"), "utf8");
  const installStep = workflow.match(/- name: Install Playwright Chromium[\s\S]*?(?=\n      - name:)/)?.[0] || "";

  assert.match(installStep, /timeout-minutes: 10/);
  assert.match(installStep, /for attempt in 1 2 3/);
  assert.match(installStep, /timeout --kill-after=15s 180s npx playwright install chromium/);
  assert.doesNotMatch(installStep, /--with-deps/);
});

runTest("scheduled daily runs skip Node tests and retain the date-sensitive Excel preflight", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "discovercars-daily.yml"), "utf8");
  const regressionStep = workflow.match(/- name: Run regression tests[\s\S]*?(?=\n      - name:)/)?.[0] || "";
  const excelPreflightStep = workflow.match(/- name: Run scheduled Excel preflight[\s\S]*?(?=\n      - name:)/)?.[0] || "";

  assert.match(regressionStep, /needs\.gate\.outputs\.schedule_key == ''/);
  assert.match(excelPreflightStep, /needs\.gate\.outputs\.schedule_key != ''/);
  assert.match(excelPreflightStep, /python tests\/run-excel-rate-updater-tests\.py/);
});

runTest("every executed run notifies Telegram even if later fallback triggers skipped it", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "discovercars-daily.yml"), "utf8");
  const notifyStep = workflow.match(/- name: Notify Telegram[\s\S]*?(?=\n      - name:)/)?.[0] || "";

  assert.match(notifyStep, /if: always\(\) && needs\.scrape\.outputs\.should_run == 'true'/);
  assert.doesNotMatch(notifyStep.split("shell: bash")[0], /github\.event\.schedule|quality_status/);
});

runTest("location breakdown uses the requested point for supplier pickup labels without altering prices", () => {
  for (const [requested, supplierLabel] of [
    ["Warsaw Chopin Airport (WAW)", "Warsaw Airport (WAW)"],
    ["Warsaw West Train Station", "Warsaw Novotel Hotel"],
    ["Warsaw Train Station", "Warsaw Hotel Mercure"]
  ]) {
    const offers = [
      { location: supplierLabel, provider_name: "Other", total_price: 61.17, currency: "PLN", transmission: "automatic" },
      { location: supplierLabel, provider_name: "MM Cars Rental", total_price: 70, currency: "PLN", transmission: "automatic" }
    ];
    const before = JSON.parse(JSON.stringify(offers));
    const result = buildLocationBreakdown(requested, offers);
    assert.equal(result.location, requested);
    for (const offer of [result.cheapest_offer, ...result.top_3_offers, result.mm_cars_rental_offer]) {
      assert.equal(offer.location, requested);
    }
    assert.deepEqual(result.top_3_offers.map(offer => offer.total_price), [61.17, 70]);
    assert.equal(result.mm_provider_rank, 2);
    assert.equal(result.cheaper_offer_count, 1);
    assert.deepEqual(offers, before);
  }
});

function resolveWorkflowBash() {
  if (process.platform !== "win32") {
    return "bash";
  }
  const programFiles = process.env.ProgramW6432 || process.env.ProgramFiles || "C:\\Program Files";
  const candidates = [
    process.env.GIT_BASH_PATH,
    path.join(programFiles, "Git", "bin", "bash.exe"),
    path.join(programFiles, "Git", "usr", "bin", "bash.exe"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe")
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function extractWorkflowRunScript(stepName) {
  const workflow = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "discovercars-daily.yml"), "utf8")
    .replaceAll("\r\n", "\n");
  const stepMarker = `      - name: ${stepName}\n`;
  const stepStart = workflow.indexOf(stepMarker);
  assert.notEqual(stepStart, -1, `Workflow step not found: ${stepName}`);
  const runMarker = "        run: |\n";
  const runStart = workflow.indexOf(runMarker, stepStart);
  assert.notEqual(runStart, -1, `Run script not found for workflow step: ${stepName}`);
  const scriptStart = runStart + runMarker.length;
  const nextStep = workflow.indexOf("\n      - name:", scriptStart);
  const block = workflow.slice(scriptStart, nextStep === -1 ? workflow.length : nextStep + 1);
  return `${block.split("\n").map((line) => line.startsWith("          ") ? line.slice(10) : line).join("\n").trimEnd()}\n`;
}

function withExcelWorkflowStep(mode, verify) {
  const bash = resolveWorkflowBash();
  assert(bash, "Git Bash is required on Windows to execute the Excel workflow regression test.");
  const probe = spawnSync(bash, ["--version"], { encoding: "utf8" });
  assert.equal(probe.status, 0, `Bash is required to execute the Excel workflow regression test: ${probe.error?.message || probe.stderr}`);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discovercars-excel-workflow-"));
  try {
    const outputDir = path.join(tempDir, "output");
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, "final-pricing-recommendations.json"), "{}\n", "utf8");
    const pythonStub = `
python() {
  case "$EXCEL_STUB_MODE" in
    failure)
      : > output/rates-updated.xlsx
      : > output/rates-import-ready.xlsx
      printf '%s\\n' 'Traceback (most recent call last):' 'ValueError: floor 150 PLN przekracza cap 130 PLN' >&2
      return 7
      ;;
    success)
      : > output/rates-updated.xlsx
      : > output/rates-import-ready.xlsx
      printf '%s\\n' '{"change_count":2,"validation":[]}'
      return 0
      ;;
    invalid-json)
      : > output/rates-updated.xlsx
      : > output/rates-import-ready.xlsx
      printf '%s\\n' 'not-json'
      return 0
      ;;
    *)
      printf '%s\\n' "Unknown Excel stub mode: $EXCEL_STUB_MODE" >&2
      return 99
      ;;
  esac
}
`;
    const result = spawnSync(bash, [], {
      cwd: tempDir,
      encoding: "utf8",
      env: { ...process.env, EXCEL_STUB_MODE: mode },
      input: `${pythonStub}\n${extractWorkflowRunScript("Generate Excel import workbook")}`,
      maxBuffer: 1024 * 1024
    });
    verify({ outputDir, result });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runTest("Excel workflow turns a generator failure into a structured retained error", () => {
  withExcelWorkflowStep("failure", ({ outputDir, result }) => {
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(fs.readFileSync(path.join(outputDir, "excel-rate-update-summary.json"), "utf8"));
    assert.deepEqual(summary, {
      status: "error",
      change_count: 0,
      error: {
        stage: "excel_generation",
        exit_code: 7,
        message: "ValueError: floor 150 PLN przekracza cap 130 PLN",
        stderr_log: "excel-rate-update-error.log"
      }
    });
    assert.match(fs.readFileSync(path.join(outputDir, "excel-rate-update-error.log"), "utf8"), /Traceback[\s\S]*ValueError: floor 150 PLN przekracza cap 130 PLN/);
    assert.equal(fs.existsSync(path.join(outputDir, "rates-updated.xlsx")), false);
    assert.equal(fs.existsSync(path.join(outputDir, "rates-import-ready.xlsx")), false);
    assert.equal(fs.existsSync(path.join(outputDir, "excel-rate-update-summary.tmp.json")), false);
  });
});

runTest("Excel workflow promotes valid generator JSON and keeps completed workbooks", () => {
  withExcelWorkflowStep("success", ({ outputDir, result }) => {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(outputDir, "excel-rate-update-summary.json"), "utf8")),
      { change_count: 2, validation: [] }
    );
    assert.equal(fs.existsSync(path.join(outputDir, "rates-updated.xlsx")), true);
    assert.equal(fs.existsSync(path.join(outputDir, "rates-import-ready.xlsx")), true);
    assert.equal(fs.existsSync(path.join(outputDir, "excel-rate-update-error.log")), false);
    assert.equal(fs.existsSync(path.join(outputDir, "excel-rate-update-summary.tmp.json")), false);
  });
});

runTest("Excel workflow rejects invalid zero-exit JSON without retaining stale workbooks", () => {
  withExcelWorkflowStep("invalid-json", ({ outputDir, result }) => {
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(fs.readFileSync(path.join(outputDir, "excel-rate-update-summary.json"), "utf8"));
    assert.equal(summary.status, "error");
    assert.equal(summary.change_count, 0);
    assert.equal(summary.error.stage, "excel_generation");
    assert.equal(summary.error.exit_code, 1);
    assert.equal(summary.error.message, "Generator Excel zwrocil puste lub nieprawidlowe podsumowanie JSON.");
    assert.equal(fs.readFileSync(path.join(outputDir, "excel-rate-update-error.log"), "utf8").trim(), summary.error.message);
    assert.equal(fs.existsSync(path.join(outputDir, "rates-updated.xlsx")), false);
    assert.equal(fs.existsSync(path.join(outputDir, "rates-import-ready.xlsx")), false);
    assert.equal(fs.existsSync(path.join(outputDir, "excel-rate-update-summary.tmp.json")), false);
  });
});

runTest("daily workflow checkpoints scraping and verifies matrix shards before publication", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "discovercars-daily.yml"), "utf8");
  const verificationStep = workflow.match(/- name: Verify active recommendations in DOM[\s\S]*?(?=\n      - name:)/)?.[0] || "";

  assert.match(workflow, /name: Download scraper checkpoint/);
  assert.match(workflow, /node src\/recommendationDomShards\.js split/);
  assert.match(verificationStep, /timeout --kill-after=30s 9300s node src\/verifyActiveRecommendationsDom\.js/);
  assert.match(verificationStep, /--max-duration-ms=9000000/);
  assert.match(verificationStep, /--concurrency=1/);
});

runTest("DOM sharding keeps date-duration groups together and merge fails closed", () => {
  const {
    listShardOutputFiles,
    readShardPayloads,
    mergeVerifiedRecommendationShards,
    splitActiveRecommendations
  } = require("../src/recommendationDomShards");
  const { inputFingerprint } = require("../src/verifyActiveRecommendationsDom");
  const base = {
    decisions: [
      { action: "increase", location: "Warsaw Airport", start_date: "2026-08-23", rental_days: 2, source_validation_status: "api_unverified" },
      { action: "decrease", location: "Gdansk Airport", start_date: "2026-08-23", rental_days: 2, source_validation_status: "api_unverified" },
      { action: "increase", location: "Krakow Airport", start_date: "2026-08-24", rental_days: 3, source_validation_status: "dom_confirmed", source_generated_at: new Date().toISOString() },
      { action: "hold", location: "Poznan Airport", start_date: "2026-08-25", rental_days: 4 }
    ]
  };

  const shards = splitActiveRecommendations(base, 4);
  assert.deepEqual(
    listShardOutputFiles(["shard-0-output.json", "shard-0-summary.json", "notes.json", "shard-3-output.json"]),
    ["shard-0-output.json", "shard-3-output.json"]
  );
  const shardDir = fs.mkdtempSync(path.join(os.tmpdir(), "discovercars-dom-shards-"));
  try {
    fs.writeFileSync(path.join(shardDir, "shard-0-output.json"), JSON.stringify({ decisions: [] }));
    fs.writeFileSync(path.join(shardDir, "shard-1-output.json"), "{invalid json");
    const loaded = readShardPayloads(shardDir);
    assert.equal(loaded.payloads.length, 1);
    assert.deepEqual(loaded.corruptFiles, ["shard-1-output.json"]);
  } finally {
    fs.rmSync(shardDir, { recursive: true, force: true });
  }
  assert.equal(shards.length, 4);
  const assigned = shards.filter((shard) => shard.decisions.length > 0);
  assert.equal(assigned.length, 1);
  assert.deepEqual(
    assigned[0].decisions.map((item) => item.location).sort(),
    ["Gdansk Airport", "Warsaw Airport"]
  );

  const verifiedAt = new Date().toISOString();
  const verifiedShard = {
    ...assigned[0],
    decisions: [{
      ...assigned[0].decisions[0],
      source_validation_status: "dom_recommendation_verified",
      dom_verification_status: "confirmed",
      dom_verification_reasons: [],
      dom_verified_at: verifiedAt
    }],
    dom_verification: {
      input_fingerprint: inputFingerprint(assigned[0]),
      extractor_hash: assigned[0].dom_shard.extractor_hash,
      started_at: assigned[0].dom_shard.created_at,
      completed_at: verifiedAt,
      processed_live_dom_group_count: 1,
      skipped_live_dom_group_count: 0,
      budget_exhausted_count: 0,
      elapsed_ms: 1200
    }
  };
  const merged = mergeVerifiedRecommendationShards(base, [verifiedShard]);
  const warsaw = merged.decisions.find((item) => item.location === "Warsaw Airport");
  const gdansk = merged.decisions.find((item) => item.location === "Gdansk Airport");
  assert.equal(warsaw.dom_verification_status, "confirmed");
  assert.equal(gdansk.action, "hold");
  assert.equal(gdansk.dom_verification_status, "dom_verification_shard_missing");
  assert.equal(merged.dom_verification.missing_output_count, 1);
  assert.equal(merged.recommendation_count, 2);
});

runTest("recommendation workload forecasts four shards and detects growth above 100 percent", () => {
  const {
    buildRecommendationWorkload,
    finalizeRecommendationWorkload
  } = require("../src/recommendationWorkload");
  const current = {
    decisions: [
      { action: "increase", location: "A", start_date: "2026-08-23", rental_days: 2, source_validation_status: "api_unverified" },
      { action: "increase", location: "B", start_date: "2026-08-23", rental_days: 2, source_validation_status: "api_unverified" },
      { action: "decrease", location: "C", start_date: "2026-08-24", rental_days: 3, source_validation_status: "api_unverified" },
      { action: "increase", location: "D", start_date: "2026-08-25", rental_days: 4, source_validation_status: "dom_confirmed", source_generated_at: new Date().toISOString() },
      { action: "increase", location: "E", start_date: "2026-08-26", rental_days: 5, source_validation_status: "api_unverified" }
    ]
  };
  const previous = { recommendations: [{ action: "increase" }, { action: "decrease" }] };
  const report = buildRecommendationWorkload({
    current,
    previous,
    previousDom: {
      processed_live_dom_group_count: 8,
      shard_count: 4,
      elapsed_ms: 120000
    },
    shardCount: 4
  });

  assert.equal(report.active_recommendation_count, 5);
  assert.equal(report.pending_dom_group_count, 3);
  assert.equal(report.estimated_dom_duration_seconds, 60);
  assert.equal(report.estimated_budget_usage_percent, 0.7);
  assert.equal(report.over_budget, false);

  const finalized = finalizeRecommendationWorkload(report, {
    current,
    previous,
    runType: "full"
  });
  assert.equal(finalized.final_active_recommendation_count, 5);
  assert.equal(finalized.recommendation_growth_percent, 150);
  assert.equal(finalized.recommendation_surge, true);
  assert.match(finalized.alert, /wzrosla o 150%/);

  const exactDouble = finalizeRecommendationWorkload(report, {
    current: { recommendations: Array.from({ length: 4 }, () => ({ action: "increase" })) },
    previous,
    runType: "full"
  });
  assert.equal(exactDouble.recommendation_surge, false);
  const manual = finalizeRecommendationWorkload(report, { current, previous, runType: "manual" });
  assert.equal(manual.recommendation_surge, false);
  const withoutBaseline = finalizeRecommendationWorkload(report, {
    current,
    previous: { recommendations: [] },
    runType: "full"
  });
  assert.equal(withoutBaseline.recommendation_surge, false);
});

runTest("global concurrency budget caps nested chunk, scenario, and location workers", () => {
  assert.deepEqual(resolveGlobalConcurrency({
    maxActivePages: 8,
    chunkConcurrency: 2,
    scenarioConcurrency: 2,
    locationConcurrency: 3
  }), {
    maxActivePages: 8,
    chunkConcurrency: 2,
    scenarioConcurrency: 2,
    locationConcurrency: 2,
    activePageLimit: 8
  });
});

runTest("checkpoint resumes only complete scenarios without location errors", () => {
  const complete = {
    results: [{ location: "Warsaw" }, { location: "Krakow" }],
    errors: [],
    top_3_by_location: { Warsaw: [{ total_price: 100 }], Krakow: [{ total_price: 110 }] }
  };
  assert.equal(isScenarioCheckpointComplete(complete, ["Warsaw", "Krakow"]), true);
  assert.equal(isScenarioCheckpointComplete(complete, ["Warsaw", "Krakow", "Gdansk"]), false);
  assert.equal(isScenarioCheckpointComplete({ ...complete, errors: [{ location: "Krakow" }] }, ["Warsaw", "Krakow"]), false);
  assert.equal(isScenarioCheckpointComplete({ results: [], errors: [{ location: "Warsaw" }] }, ["Warsaw"]), false);
  assert.equal(isRunPayloadComplete({ locations: ["Warsaw", "Krakow"], scenarios: [complete] }), true);
  assert.equal(isRunPayloadComplete({ locations: ["Warsaw", "Krakow", "Gdansk"], scenarios: [complete] }), false);

  const chunkPayload = {
    locations: ["Warsaw", "Krakow"],
    scenarios: [
      { ...complete, start_date: "2026-08-16", rental_days: 2 },
      { ...complete, start_date: "2026-08-16", rental_days: 3 }
    ]
  };
  assert.equal(isChunkPayloadComplete(chunkPayload, {
    startDates: ["2026-08-16"],
    durations: [2, 3],
    locations: ["Krakow", "Warsaw"]
  }), true);
  assert.equal(isChunkPayloadComplete(chunkPayload, {
    startDates: ["2026-08-16", "2026-08-17"],
    durations: [2, 3],
    locations: ["Krakow", "Warsaw"]
  }), false);
  assert.equal(isChunkPayloadComplete(chunkPayload, {
    startDates: ["2026-08-16"],
    durations: [2, 3],
    locations: ["Krakow", "Warsaw", "Gdansk"]
  }), false);

  const flatChunkPayload = { ...complete, pickup_date: "2026-08-16T11:00:00+02:00", rental_days: 2 };
  assert.equal(isChunkPayloadComplete(flatChunkPayload, {
    startDates: ["2026-08-16"],
    durations: [2],
    locations: ["Krakow", "Warsaw"]
  }), true);
});

runTest("buildHtmlReport separates MM top1 gaps of at least 20 and 30 PLN per day", () => {
  const buildPayload = (runnerUpTotalPrice) => ({
    generated_at: "2026-05-04T15:00:00.000Z",
    time_zone: "Europe/Warsaw",
    locations: ["Warsaw"],
    scenarios: [{
      start_date: "2026-05-05",
      rental_days: 2,
      top_3_plus_mm_by_location: {
        Warsaw: {
          top_3: [
            { provider_name: "MM Cars Rental", total_price: 100, currency: "PLN", rental_days: 2 },
            { provider_name: "Alamo", total_price: runnerUpTotalPrice, currency: "PLN", rental_days: 2 }
          ],
          mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 100, currency: "PLN", rental_days: 2 }
        }
      }
    }]
  });

  const gap20Payload = buildPayload(140);
  const gap20Html = buildHtmlReport(gap20Payload);
  const gap20View = buildReportData(gap20Payload).scenarios[0].rows[0][2];
  assert.equal(gap20View[15], "top1-gap-20");
  assert.equal(gap20View[1], "mm mm-top1-gap-20");
  assert.match(gap20Html, /type="checkbox" value="top1-gap-20"/);

  const gap30Payload = buildPayload(160);
  const gap30Html = buildHtmlReport(gap30Payload);
  const gap30View = buildReportData(gap30Payload).scenarios[0].rows[0][2];
  assert.equal(gap30View[15], "top1-gap-30");
  assert.equal(gap30View[1], "mm mm-top1-gap-30");
  assert.match(gap30Html, /type="checkbox" value="top1-gap-30"/);
});

runTest("top1 above 150 PLN per day is highlighted without blocking recommendations", () => {
  const payload = {
    locations: ["Warsaw"],
    scenarios: [{
    scenario_id: "2026-07-10-2",
    start_date: "2026-07-10",
    rental_days: 2,
    top_3_plus_mm_by_location: {
      Warsaw: {
        top_3: [
          { provider_name: "Competitor", total_price: 400, currency: "PLN", rental_days: 2 },
          { provider_name: "MM Cars Rental", total_price: 410, currency: "PLN", rental_days: 2 }
        ],
        mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 410, currency: "PLN", rental_days: 2 }
      }
    }
  }]};
  const recommendations = buildPricingRecommendations(payload);
  const target = recommendations.decisions[0];
  assert.equal(target.action, "decrease");
  assert.equal(target.top1_high_rate, true);

  const html = buildHtmlReport(payload, {
    quality: { status: "failure", alerts: ["Testowa blokada Excela."] }
  });
  const automatic = buildReportData(payload).scenarios[0].rows[0][2];
  assert.equal(automatic[16], true);
  assert.equal(automatic[3], "top1-high");
  assert.match(html, /type="checkbox" value="high"><span>Powyżej 150 PLN\/d/);
  assert.match(html, /nowy Excel zablokowała kontrola jakości/);
});

runTest("quality banner shows blocking causes instead of missing MM warnings", () => {
  const html = buildHtmlReport({ locations: [], scenarios: [] }, {
    quality: {
      status: "failure",
      alerts: [
        "Brak MM Cars Rental dla Gdansk Downtown: 195/195 scenariuszy.",
        "Brak obowiazkowego sanity checku MM po potwierdzonym imporcie baseline."
      ],
      blocking_alerts: ["Brak obowiazkowego sanity checku MM po potwierdzonym imporcie baseline."]
    }
  });

  assert.match(html, /Brak obowiazkowego sanity checku MM/);
  assert.doesNotMatch(html, /Brak MM Cars Rental dla Gdansk Downtown/);
});

runTest("buildHtmlReport defaults to all cars and airports with optional automatic and branch filters", () => {
  const automaticMm = { provider_name: "MM Cars Rental", total_price: 220, currency: "PLN", rental_days: 2 };
  const payload = {
    locations: ["Warsaw"],
    scenarios: [{
      scenario_id: "2026-07-12-2",
      start_date: "2026-07-12",
      rental_days: 2,
      top_3_plus_mm_by_location: {
        Warsaw: {
          top_3: [{ provider_name: "Auto One", total_price: 200, currency: "PLN", rental_days: 2 }, automaticMm],
          mm_cars_rental: automaticMm
        }
      },
      offer_views_by_location: {
        Warsaw: {
          automatic: {
            top_3: [{ provider_name: "Auto One", total_price: 200, currency: "PLN", rental_days: 2 }, automaticMm],
            mm_cars_rental: automaticMm,
            mm_provider_rank: 2,
            cheaper_offer_count: 1
          },
          all: {
            top_3: [
              { provider_name: "Manual One", total_price: 160, currency: "PLN", rental_days: 2 },
              { provider_name: "Auto One", total_price: 200, currency: "PLN", rental_days: 2 },
              automaticMm
            ],
            mm_cars_rental: automaticMm,
            mm_provider_rank: 3,
            cheaper_offer_count: 4
          }
        }
      }
    }]
  };
  const html = buildHtmlReport(payload);
  const row = buildReportData(payload).scenarios[0].rows[0];
  const automatic = row[2];
  const all = row[3];

  assert.match(html, /<body data-offer-view="all">/);
  assert.match(html, /id="filter-transmission"><option value="all">Wszystkie auta/);
  assert.match(html, /value="automatic">Tylko automaty/);
  assert.match(html, /id="filter-location-type"><option value="airport">Lotniska/);
  assert.match(html, /value="all">Wszystkie oddziały/);
  assert.match(html, /id="view-feedback"[^>]*aria-live="polite"/);
  assert.match(html, /id="toggle-filters"[^>]*aria-controls="report-filters"/);
  assert.match(html, /id="results-status"[^>]*aria-live="polite"/);
  assert.equal(row[1], "branch");
  assert.equal(automatic[0], "Auto One");
  assert.equal(all[0], "Manual One");
  assert.equal(automatic[13], "Top 2");
  assert.equal(all[13], "Top 3");
  assert.equal(automatic[14], "1");
  assert.equal(all[14], "4");
  assert.equal(buildReportData(payload).scenarios[0].title, "12.07.2026 · 2 dni");

  const airportPayload = {
    locations: ["Warsaw Chopin Airport (WAW)"],
    scenarios: [{
      start_date: "2026-07-12",
      rental_days: 2,
      top_3_plus_mm_by_location: {
        "Warsaw Chopin Airport (WAW)": {
          top_3: [{ provider_name: "Other", total_price: 200, currency: "PLN", rental_days: 2 }]
        }
      }
    }]
  };
  assert.equal(buildReportData(airportPayload).scenarios[0].rows[0][1], "airport");

  const multiDurationHtml = buildHtmlReport({
    locations: ["Warsaw Chopin Airport (WAW)"],
    scenarios: [2, 5].map((rentalDays) => ({
      start_date: "2026-07-12",
      rental_days: rentalDays,
      top_3_plus_mm_by_location: {
        "Warsaw Chopin Airport (WAW)": {
          top_3: [{ provider_name: "Other", total_price: 100 * rentalDays, currency: "PLN", rental_days: rentalDays }]
        }
      }
    }))
  });
  assert.match(multiDurationHtml, /type="checkbox" value="2"/);
  assert.match(multiDurationHtml, /type="checkbox" value="5"/);
});

runTest("generateReportFromFile explains a damaged JSON file", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discovercars-report-"));
  const inputPath = path.join(tempDir, "broken.json");
  const outputPath = path.join(tempDir, "report.html");
  try {
    fs.writeFileSync(inputPath, "{", "utf8");
    assert.throws(
      () => generateReportFromFile(inputPath, outputPath),
      /plik JSON jest uszkodzony lub niepełny/
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

runTest("generateReportFromFile distinguishes a missing JSON file", () => {
  const missingPath = path.join(os.tmpdir(), `discovercars-missing-${Date.now()}.json`);
  assert.throws(
    () => generateReportFromFile(missingPath, path.join(os.tmpdir(), "unused-report.html")),
    /Nie znaleziono pliku danych raportu/
  );
});

runTest("report CLI falls back when the quality JSON is damaged", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discovercars-quality-fallback-"));
  const inputPath = path.join(tempDir, "results.json");
  const qualityPath = path.join(tempDir, "quality.json");
  const outputPath = path.join(tempDir, "report.html");
  try {
    fs.writeFileSync(inputPath, JSON.stringify({ locations: [], scenarios: [] }), "utf8");
    fs.writeFileSync(qualityPath, "{damaged", "utf8");
    const result = spawnSync(process.execPath, [
      path.resolve(__dirname, "../src/reportHtml.js"),
      inputPath,
      outputPath,
      `--quality=${qualityPath}`
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(outputPath), true);
    assert.match(fs.readFileSync(outputPath, "utf8"), /Kontrola cen DiscoverCars/);
    assert.match(result.stderr, /bez statusu kontroli jakości/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

runTest("buildHtmlReport keeps an empty run empty", () => {
  const html = buildHtmlReport({ locations: [], scenarios: [] });
  assert.match(html, /<main id="report-results"><\/main>/);
  assert.match(html, /"scenarios":\[\]/);
  assert.match(html, /Brak wyników dla wybranych filtrów/);
});

runTest("Telegram summary keeps durations and elapsed time compact", () => {
  assert.equal(summarizeNumberList("2,3,4,5,6,7,8,9,10,11,12,13,14"), "2-14");
  assert.equal(summarizeNumberList("2,5,10"), "2, 5, 10");
  assert.equal(formatDuration(15120), "4 h 12 min");
});

runTest("Telegram uses Polish local time and source readings for the first fourteen pickup days", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", RUN_STARTED_EPOCH: String(Date.parse("2026-10-16T23:10:00Z") / 1000),
      PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel" },
    nowEpoch: Date.parse("2026-10-17T06:00:00Z") / 1000,
    expectedScope: { start_dates: ["2026-10-18", "2026-10-31", "2026-11-01"] },
    results: { generated_at: "2026-10-17T05:59:00Z", scenarios: [
      { start_date: "2026-11-01", generated_at: "2026-10-17T00:00:00Z",
        results: [{ location: "Warsaw", total_price: 200 }] },
      { start_date: "2026-10-31", generated_at: "2026-10-17T05:00:00Z",
        source_generated_at_by_location: { Warsaw: "2026-10-17T01:30:00Z", Krakow: "2026-10-17T02:30:00Z" },
        top_3_by_location: { Warsaw: [{ total_price: 200 }], Krakow: [{ total_price: 190 }] } },
      { start_date: "2026-10-18", generated_at: "2026-10-17T03:45:00Z",
        results: [{ location: "Warsaw", total_price: 200 }] }
    ] },
    qualityAlerts: { status: "success" }
  });
  assert.match(message, /Start procesu: 17\.10\.2026, 01:10 \(czas polski\)/);
  assert.match(message, /Odczyty cen \(starty 18\.10\.2026, 31\.10\.2026\): 17\.10\.2026, 03:30 – 17\.10\.2026, 05:45/);
  assert.doesNotMatch(message, /01:30|07:00|07:59/);
});

runTest("Telegram never substitutes publication time or failed searches for price reading times", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel" },
    nowEpoch: Date.parse("2026-10-17T06:00:00Z") / 1000,
    results: { generated_at: "2026-10-17T05:59:00Z", scenarios: [
      { start_date: "2026-10-18", generated_at: "2026-10-17T01:00:00Z", results: [], errors: [{ location: "Warsaw" }] },
      { start_date: "2026-10-19", results: [{ location: "Warsaw", total_price: 200 }] }
    ] },
    qualityAlerts: { status: "success" }
  });
  assert.match(message, /Start procesu: brak danych/);
  assert.match(message, /Odczyty cen \(starty 18–19\.10\.2026\): brak danych/);
  assert.doesNotMatch(message, /03:00|07:59|1970|Invalid Date/);
});

runTest("Telegram source time ranges cross midnight and the Polish winter time change", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "failure", RUN_STARTED_EPOCH: String(Date.parse("2026-10-24T21:00:00Z") / 1000) },
    nowEpoch: Date.parse("2026-10-25T06:00:00Z") / 1000,
    results: { scenarios: [
      { start_date: "2026-10-25", generated_at: "2026-10-24T21:30:00Z", results: [{ location: "Warsaw", total_price: 200 }] },
      { start_date: "2026-10-26", generated_at: "2026-10-25T04:10:00Z", results: [{ location: "Warsaw", total_price: 200 }] }
    ] }
  });
  assert.match(message, /Start procesu: 24\.10\.2026, 23:00 \(czas polski\)/);
  assert.match(message, /Odczyty cen \(starty 25–26\.10\.2026\): 24\.10\.2026, 23:30 – 25\.10\.2026, 05:10/);
});

runTest("Telegram does not replace an invalid location timestamp with a newer scenario timestamp", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel", RUN_STARTED_EPOCH: "invalid" },
    nowEpoch: Date.parse("2026-10-17T06:00:00Z") / 1000,
    results: { scenarios: [{ start_date: "2026-10-18", generated_at: "2026-10-17T03:00:00Z",
      source_generated_at_by_location: { Warsaw: "invalid", Krakow: "2026-10-17T07:00:00Z", Gdansk: "2026-10-17T02:00:00Z" },
      results: [{ location: "Warsaw", total_price: 200 }, { location: "Krakow", total_price: 200 }, { location: "Gdansk", total_price: 200 }] }] },
    qualityAlerts: { status: "success" }
  });
  assert.match(message, /Start procesu: brak danych/);
  assert.match(message, /Odczyty cen \(starty 18\.10\.2026\): 17\.10\.2026, 04:00 \(część odczytów bez czasu\)/);
  assert.doesNotMatch(message, /05:00|09:00|Invalid Date/);
});

runTest("Telegram still reports a collection failure when the price payload is malformed", () => {
  const options = { env: { QUALITY_STATUS: "failure" },
    results: { scenarios: [{ start_date: "2026-10-18", results: [null],
      top_3_by_location: { Warsaw: {} },
      top_3_plus_mm_by_location: { Warsaw: { top_3: {} } },
      offer_views_by_location: { Warsaw: { automatic: { top_3: {} } } } }] } };
  let message;
  assert.doesNotThrow(() => { message = buildTelegramSummary(options); });
  assert.match(message, /^DiscoverCars \| BŁĄD/);
  assert.match(message, /Odczyty cen \(starty 18\.10\.2026\): brak danych/);
});

runTest("Telegram success summary reports actual Excel changes instead of candidate counts", () => {
  const message = buildTelegramSummary({
    env: {
      QUALITY_STATUS: "success",
      ROLLING_DAYS: "2",
      START_DATES: "2026-10-04,2026-10-05",
      DURATIONS: "2,3,4,5,6,7,8,9,10,11,12,13,14",
      RUN_STARTED_EPOCH: "1000",
      SCRAPER_DURATION_SECONDS: "13800",
      PAGE_URL: "https://example.test/report.html",
      PAGES_EXCEL_URL: "https://example.test/import.xlsx",
      EXCEL_ARTIFACT_URL: "https://example.test/import-artifact"
    },
    nowEpoch: 16120,
    excelAvailable: true,
    recommendations: {
      recommendation_count: 2,
      recommendations: [
        { action: "increase" },
        { action: "decrease" },
        { action: "hold" }
      ]
    },
    excelSummary: {
      change_count: 6,
      change_statistics: {
        increase_count: 0,
        decrease_count: 6,
        average_increase_pln_day: null,
        average_decrease_pln_day: -33.16
      }
    },
    qualityAlerts: { status: "degraded", publication_status: "partial", alerts: ["Brak potwierdzenia cen."],
      expected_location_check_count: 650, missing_top3_count: 13 }
  });

  assert.equal(message, [
    "DiscoverCars",
    "",
    "Start procesu: 01.01.1970, 01:16 (czas polski)",
    "Odczyty cen (starty 04–05.10.2026): brak danych",
    "Daty startu: 04–05.10.2026",
    "Czas trwania: 2–14 dni",
    "Dane cenowe uzyskano dla 637/650 sprawdzeń (98%).",
    "Tam, gdzie nie znaleziono lub nie potwierdzono ceny, nie zmieniano stawek.",
    "",
    "Zmiany w Excelu: 0 podwyżek i 6 obniżek stawek.",
    "Średnia obniżka względem bazy: 33,16 PLN/dobę.",
    "",
    "Import (XLSX, najnowszy opublikowany plik): https://example.test/import.xlsx",
    "Panel: https://discovercars-rules-panel.bartek-prejs.workers.dev/?view=prices",
    "Uzasadnienie: Stawki w Excelu → wybierz pozycję → Dlaczego?"
  ].join("\n"));
});

runTest("Telegram start dates retain the planned scope when a whole date has no results", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", DURATIONS: "2,3", PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel" },
    expectedScope: { start_dates: ["2026-10-30", "2026-10-31", "2026-11-01"], durations: [2, 3] },
    results: { start_dates: ["2026-10-30"], scenarios: [{ start_date: "2026-10-30" }] },
    qualityAlerts: { status: "degraded", expected_location_check_count: 6, missing_top3_count: 4 },
    excelSummary: { change_statistics: { increase_count: 0, decrease_count: 0 } }
  });
  assert.match(message, /Daty startu: 30\.10–01\.11\.2026/);
  assert.match(message, /Dane cenowe uzyskano dla 2\/6 sprawdzeń \(33,33%\)/);
  assert.doesNotMatch(message, /Średnia (podwyżka|obniżka)/);
});

runTest("Telegram sparse dates do not imply checking the days in between", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", START_DATES: "2026-10-06,2026-10-04", DURATIONS: "2,5", PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel" },
    qualityAlerts: { status: "success" }, excelSummary: { change_statistics: { increase_count: 0, decrease_count: 0 } }
  });
  assert.match(message, /Daty startu: 04\.10\.2026, 06\.10\.2026/);
  assert.match(message, /Czas trwania: 2, 5 dni/);
});

runTest("Telegram displays both average magnitudes from the actual changed Excel cells", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel" },
    qualityAlerts: { status: "success" },
    excelSummary: { change_statistics: { increase_count: 8, decrease_count: 6,
      average_increase_pln_day: 12.345, average_decrease_pln_day: -8.2 } }
  });
  assert.match(message, /Średnia podwyżka względem bazy: 12,35 PLN\/dobę\./);
  assert.match(message, /Średnia obniżka względem bazy: 8,20 PLN\/dobę\./);
});

runTest("Telegram separates mandatory floor raises outside the scraped date scope from market recommendations", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel" },
    qualityAlerts: { status: "success" },
    expectedScope: { start_dates: ["2026-10-05"], durations: [2, 3] },
    excelSummary: {
      change_statistics: { increase_count: 60, decrease_count: 0, average_increase_pln_day: 40 },
      mandatory_zone_floor_change_count: 54, mandatory_zone_floor_zones: ["SZLO"],
      mandatory_zone_floor_date_scope: { start_date: "2026-10-05", end_date: "2027-01-12", date_count: 100 }
    }
  });
  assert.match(message, /Minima SZLO: 54 podwyżek niezależnie od scrapera/);
  assert.match(message, /Zakres korekt minimum: 05\.10\.2026–12\.01\.2027/);
  assert.match(message, /60 podwyżek i 0 obniżek/);
  assert.doesNotMatch(message, /nie potwierdzono ceny, nie zmieniano stawek\./);
});

runTest("Telegram reports mandatory class floor raises separately from market recommendations", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel" },
    qualityAlerts: { status: "success" },
    expectedScope: { start_dates: ["2026-10-05"], durations: [2, 3] },
    excelSummary: {
      change_statistics: { increase_count: 6, decrease_count: 0 },
      mandatory_group_floor_change_count: 6,
      mandatory_group_floor_groups: ["PDAH"],
      mandatory_group_floor_date_scope: { start_date: "2026-10-05", end_date: "2027-01-12", date_count: 100 }
    }
  });
  assert.match(message, /wyjątkiem są obowiązkowe minima klas\./);
  assert.match(message, /Minimum PDAH: 6 podwyżek niezależnie od scrapera, także poza jego zakresem dat\./);
  assert.match(message, /Zakres korekt minimum PDAH: 05\.10\.2026–12\.01\.2027/);
  assert.doesNotMatch(message, /Tam, gdzie nie znaleziono lub nie potwierdzono ceny, nie zmieniano stawek\./);
});

runTest("Telegram keeps mandatory class and location floor counts and date scopes distinct", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel" },
    qualityAlerts: { status: "success" },
    excelSummary: {
      change_statistics: { increase_count: 60, decrease_count: 0 },
      mandatory_zone_floor_change_count: 54,
      mandatory_zone_floor_zones: ["SZLO"],
      mandatory_zone_floor_date_scope: { start_date: "2026-10-05", end_date: "2027-01-12", date_count: 100 },
      mandatory_group_floor_change_count: 6,
      mandatory_group_floor_groups: ["PDAH"],
      mandatory_group_floor_date_scope: { start_date: "2026-10-06", end_date: "2027-01-13", date_count: 100 }
    }
  });
  assert.match(message, /wyjątkiem są obowiązkowe minima lokalizacji i klas\./);
  assert.match(message, /Minima SZLO: 54 podwyżek niezależnie od scrapera/);
  assert.match(message, /Zakres korekt minimum: 05\.10\.2026–12\.01\.2027/);
  assert.match(message, /Minimum PDAH: 6 podwyżek niezależnie od scrapera/);
  assert.match(message, /Zakres korekt minimum PDAH: 06\.10\.2026–13\.01\.2027/);
});

runTest("Telegram cannot invent zero Excel changes or full coverage from absent statistics", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel" },
    qualityAlerts: { status: "success" }, recommendations: { recommendations: [{ action: "increase" }] }, excelSummary: {}
  });
  assert.match(message, /Dane cenowe: brak danych/);
  assert.match(message, /Zmiany w Excelu: brak danych/);
  assert.doesNotMatch(message, /100%|0 podwyżek|0 obniżek|Średnia/);
});

runTest("Telegram coverage cannot round one missing price up to 100 percent", () => {
  const message = buildTelegramSummary({
    env: { QUALITY_STATUS: "success", PAGE_URL: "report", EXCEL_ARTIFACT_URL: "excel" },
    qualityAlerts: { status: "degraded", expected_location_check_count: 100000, missing_top3_count: 1 }
  });
  assert.match(message, /99999\/100000 sprawdzeń \(99,99%\)/);
  assert.doesNotMatch(message, /\(100%\)/);
});

runTest("Telegram successful publication leaves candidate surge diagnostics in the report", () => {
  const message = buildTelegramSummary({
    env: {
      QUALITY_STATUS: "success",
      ROLLING_DAYS: "60",
      DURATIONS: "2,3,4,5,6,7",
      PAGE_URL: "https://example.test/report.html",
      PAGES_EXCEL_URL: "https://example.test/import.xlsx",
      EXCEL_ARTIFACT_URL: "https://example.test/import-artifact"
    },
    excelAvailable: true,
    recommendations: { recommendations: [] },
    excelSummary: { change_count: 0 },
    qualityAlerts: { alerts: [] },
    recommendationWorkload: {
      recommendation_surge: true,
      alert: "ALERT: liczba aktywnych rekomendacji wzrosla o 150% (2 -> 5)."
    }
  });

  assert.doesNotMatch(message, /liczba aktywnych rekomendacji|150%/);
});

runTest("Telegram successful publication summarizes policy skips without technical details", () => {
  const conflicts = Array.from({ length: 5 }, (_, index) => ({
    zone: `Warsaw City ${index + 1}`,
    pickup_date: `2026-10-${String(index + 1).padStart(2, "0")}`,
    duration_band: "1-3",
    groups: ["CDMV", "EDAV"],
    skip_reason: `Floor ${150 + index} PLN przekracza cap ${130 + index} PLN.`
  }));
  const options = {
    env: {
      QUALITY_STATUS: "success",
      ROLLING_DAYS: "7",
      DURATIONS: "2,3",
      PAGE_URL: "https://example.test/report.html",
      PAGES_EXCEL_URL: "https://example.test/import.xlsx",
      EXCEL_ARTIFACT_URL: "https://example.test/import-artifact"
    },
    excelAvailable: true,
    recommendations: { recommendations: [] },
    excelSummary: {
      change_count: 4,
      city_top1_airport_cap_conflict_count: 5,
      city_top1_airport_cap_conflicts: conflicts
    },
    qualityAlerts: { alerts: [] }
  };
  const message = buildTelegramSummary(options);

  assert.match(message, /^DiscoverCars\n/);
  assert.match(message, /Pominięto 5 przedziałów stawek ze względu na zasady cenowe\./);
  assert.doesNotMatch(message, /floor\/cap|Warsaw City/);
  assert(message.length < 4096);

  const oversizedMessage = buildTelegramSummary({
    ...options,
    excelSummary: {
      ...options.excelSummary,
      city_top1_airport_cap_conflicts: conflicts.map((conflict) => ({
        ...conflict,
        zone: conflict.zone.repeat(400),
        pickup_date: "data".repeat(1200),
        duration_band: "1-3".repeat(1200),
        groups: ["CDMV".repeat(1000), "EDAV".repeat(1000)],
        skip_reason: `${conflict.skip_reason} ${"Szczegoly ".repeat(1000)}`
      }))
    }
  });
  assert.match(oversizedMessage, /Pominięto 5 przedziałów stawek/);
  assert(oversizedMessage.length < 4096);
});

runTest("Telegram alerts only when MM is absent everywhere for a start date", () => {
  const mm = { provider_name: "MM Cars Rental", total_price: 200, currency: "PLN", rental_days: 2 };
  const message = buildTelegramSummary({
    env: {
      QUALITY_STATUS: "success",
      ROLLING_DAYS: "3",
      DURATIONS: "2,3",
      PAGE_URL: "https://example.test/report.html",
      PAGES_EXCEL_URL: "https://example.test/import.xlsx",
      EXCEL_ARTIFACT_URL: "https://example.test/import-artifact"
    },
    excelAvailable: true,
    recommendations: [],
    excelSummary: { change_count: 0 },
    qualityAlerts: { alerts: [] },
    results: {
      scenarios: [
        { start_date: "2026-08-20", rental_days: 2, offer_views_by_location: { Airport: { automatic: { mm_cars_rental: null }, all: { mm_cars_rental: null } } } },
        { start_date: "2026-08-20", rental_days: 3, top_3_plus_mm_by_location: { City: { mm_cars_rental: null } } },
        { start_date: "2026-08-21", rental_days: 2, offer_views_by_location: { Airport: { automatic: { mm_cars_rental: null }, all: { mm_cars_rental: mm } } } },
        { start_date: "2026-08-21", rental_days: 3, top_3_plus_mm_by_location: { City: { mm_cars_rental: null } } },
        { start_date: "2026-08-22", rental_days: 2, top_3_plus_mm_by_location: { Airport: { mm_cars_rental: mm } } }
      ]
    }
  });

  const alertLine = message.split("\n").find((line) => line.startsWith("ALERT:"));
  assert.match(alertLine, /MM Cars Rental.*20\.08\.2026/);
  assert.doesNotMatch(alertLine, /21\.08\.2026|22\.08\.2026/);
});

runTest("Telegram failure summary leads with the blocking reason", () => {
  const message = buildTelegramSummary({
    env: {
      QUALITY_STATUS: "failure",
      START_DATES: "2026-08-16,2026-08-17",
      START_DATE_COUNT: "2",
      DURATIONS: "2,5,10",
      RUN_STARTED_EPOCH: "1000",
      SCRAPER_DURATION_SECONDS: "120",
      ARTIFACT_URL: "https://example.test/artifact",
      RUN_URL: "https://example.test/actions/1"
    },
    nowEpoch: 1300,
    excelAvailable: false,
    qualityAlerts: {
      alerts: ["Ostrzeżenie dodatkowe."],
      blocking_alerts: ["Brak obowiązkowego sanity checku.", "Drugi powód."]
    }
  });

  assert.match(message, /^DiscoverCars \| BŁĄD/);
  assert.match(message, /Excel nie został opublikowany\./);
  assert.match(message, /Powód: Brak obowiązkowego sanity checku\./);
  assert.match(message, /Zakres: 2 konkretnych dat · najem 2, 5, 10 dni/);
  assert.doesNotMatch(message, /Drugi powód|^Import:|^Rekomendacje:/m);
});

runTest("Telegram degraded summary keeps safe Excel links without generic warning counts", () => {
  const message = buildTelegramSummary({
    env: {
      QUALITY_STATUS: "degraded",
      ROLLING_DAYS: "14",
      DURATIONS: "2,3,4",
      PAGE_URL: "https://example.test/report.html",
      PAGES_EXCEL_URL: "https://example.test/import.xlsx",
      EXCEL_ARTIFACT_URL: "https://example.test/import-artifact"
    },
    excelAvailable: true,
    recommendations: [],
    excelSummary: { change_count: 0 },
    qualityAlerts: { alerts: ["Pierwsze.", "Drugie."] }
  });

  assert.match(message, /^DiscoverCars\n/);
  assert.match(message, /^Import \(XLSX, najnowszy opublikowany plik\): https:\/\/example\.test\/import\.xlsx$/m);
});

runTest("Telegram links to the import artifact when this run has no Pages links", () => {
  const message = buildTelegramSummary({
    env: {
      QUALITY_STATUS: "success",
      ROLLING_DAYS: "7",
      DURATIONS: "2,3",
      ARTIFACT_URL: "https://example.test/results-artifact",
      EXCEL_ARTIFACT_URL: "https://example.test/excel-artifact"
    },
    reportAvailable: true,
    excelAvailable: true,
    recommendations: [],
    excelSummary: { change_count: 0 },
    qualityAlerts: { alerts: [] }
  });

  assert.match(message, /^DiscoverCars\n/);
  assert.match(message, /^Import \(ZIP z GitHuba, wymaga logowania\): https:\/\/example\.test\/excel-artifact$/m);
  assert.doesNotMatch(message, /results-artifact|załącznik|^Rekomendacje:/m);
});

runTest("Telegram reports publication failure instead of false success", () => {
  const message = buildTelegramSummary({
    env: {
      QUALITY_STATUS: "success",
      ROLLING_DAYS: "7",
      DURATIONS: "2,3",
      RUN_URL: "https://example.test/actions/2"
    },
    reportAvailable: true,
    excelAvailable: true,
    recommendations: [],
    excelSummary: { change_count: 0 },
    qualityAlerts: { alerts: [] }
  });

  assert.match(message, /^DiscoverCars \| BŁĄD PUBLIKACJI/);
  assert.match(message, /Powód: brak linku do pliku importowego\./);
});

runTest("buildPricingRecommendations forceTop1 undercuts top1 even when MM is outside top3", () => {
  const payload = {
    locations: ["Warsaw"],
    scenarios: [{
      scenario_id: "2026-08-16-3",
      start_date: "2026-08-16",
      rental_days: 3,
      top_3_plus_mm_by_location: {
        Warsaw: {
          top_3: [
            { provider_name: "Competitor A", total_price: 300, currency: "PLN", rental_days: 3 },
            { provider_name: "Competitor B", total_price: 330, currency: "PLN", rental_days: 3 },
            { provider_name: "Competitor C", total_price: 360, currency: "PLN", rental_days: 3 }
          ],
          mm_cars_rental: {
            provider_name: "MM Cars Rental",
            total_price: 450,
            currency: "PLN",
            rental_days: 3
          }
        }
      }
    }]
  };

  const output = buildPricingRecommendations(payload, { forceTop1: true });
  assert.equal(output.recommendations[0].action, "decrease");
  assert.equal(output.recommendations[0].recommendation_type, "force_top1_undercut");
  assert.equal(output.recommendations[0].target_rank, 1);
  assert.equal(output.recommendations[0].site_target_rate_pln_day, 99);
  assert.equal(output.recommendations[0].suggested_rate_pln_day, 99);
});

runTest("buildPricingRecommendations forceTop1 uses competitor top1 when MM is missing", () => {
  const output = buildPricingRecommendations({
    locations: ["Warsaw"],
    scenarios: [{
      scenario_id: "2026-09-20-3",
      start_date: "2026-09-20",
      rental_days: 3,
      top_3_plus_mm_by_location: {
        Warsaw: {
          top_3: [
            { provider_name: "Competitor A", total_price: 300, currency: "PLN", rental_days: 3 },
            { provider_name: "Competitor B", total_price: 330, currency: "PLN", rental_days: 3 }
          ],
          mm_cars_rental: null
        }
      }
    }]
  }, { forceTop1: true });

  assert.equal(output.recommendation_count, 1);
  assert.equal(output.recommendations[0].recommendation_type, "force_top1_undercut");
  assert.equal(output.recommendations[0].site_target_rate_pln_day, 99);
  assert.equal(output.recommendations[0].suggested_rate_pln_day, 99);
  assert.equal(output.recommendations[0].mm_rate_pln_day, null);
  assert.equal(output.recommendations[0].change_pln_day, null);
  assert.match(output.recommendations[0].reason, /nie jest widoczne/);
});

runTest("buildPricingRecommendations updates duration 8-20 but excludes duration 21", () => {
  for (const days of [8, 14, 20, 21]) {
  const output = buildPricingRecommendations({
    locations: ["Krakow"],
    scenarios: [{
      scenario_id: "2026-09-20-8",
      start_date: "2026-09-20",
      rental_days: days,
      top_3_plus_mm_by_location: {
        Krakow: {
          top_3: [
            { provider_name: "MM Cars Rental", total_price: 100*days, currency: "PLN", rental_days: days },
            { provider_name: "Competitor A", total_price: 120*days, currency: "PLN", rental_days: days }
          ],
          mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 100*days, currency: "PLN", rental_days: days }
        }
      }
    }]
  });

  if (days <= 20) {
    assert.equal(output.recommendation_count, 1);
    assert.equal(output.decisions[0].action, "increase");
    assert.equal(output.decisions[0].site_target_rate_pln_day, 119);
  } else {
    assert.equal(output.recommendation_count, 0);
    assert.equal(output.decisions[0].action, "hold");
    assert.equal(output.decisions[0].data_quality_status, "duration_excluded");
    assert.match(output.decisions[0].reason, /od 21 dni/);
  }
  }
});

runTest("buildPricingRecommendations raises MM top1 when top2 gap is exactly 10 PLN per day", () => {
  const output = buildPricingRecommendations({
    generated_at: "2026-06-09T07:00:00.000Z",
    locations: ["Krakow"],
    scenarios: [
      {
        scenario_id: "2026-06-10-2",
        start_date: "2026-06-10",
        pickup_date: "2026-06-10T10:00:00+02:00",
        dropoff_date: "2026-06-12T10:00:00+02:00",
        rental_days: 2,
        top_3_plus_mm_by_location: {
          Krakow: {
            top_3: [
              { provider_name: "MM Cars Rental", total_price: 140, currency: "PLN", rental_days: 2 },
              { provider_name: "Flex To Go", total_price: 160, currency: "PLN", rental_days: 2 }
            ],
            mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 140, currency: "PLN", rental_days: 2 }
          }
        }
      }
    ]
  });

  assert.equal(output.recommendation_count, 1);
  assert.equal(output.recommendations[0].action, "increase");
  assert.equal(output.recommendations[0].recommendation_type, "top1_gap");
  assert.equal(output.recommendations[0].target_rank, 1);
  assert.equal(output.recommendations[0].suggested_rate_pln_day, 79);
  assert.match(output.recommendations[0].reason, /co najmniej 10 PLN/);
});

runTest("buildPricingRecommendations blocks mixed currencies and keeps a decision constraint", () => {
  const output = buildPricingRecommendations({
    generated_at: "2026-07-09T07:00:00.000Z",
    locations: ["Warsaw"],
    scenarios: [{
      scenario_id: "date-20260710-2d",
      start_date: "2026-07-10",
      rental_days: 2,
      top_3_plus_mm_by_location: {
        Warsaw: {
          top_3: [
            { provider_name: "MM Cars Rental", total_price: 140, currency: "PLN", rental_days: 2 },
            { provider_name: "Other", total_price: 80, currency: "EUR", rental_days: 2 }
          ],
          mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 140, currency: "PLN", rental_days: 2 }
        }
      }
    }]
  });

  assert.equal(output.recommendation_count, 0);
  assert.equal(output.decisions.length, 1);
  assert.equal(output.decisions[0].action, "hold");
  assert.equal(output.decisions[0].data_quality_status, "invalid_currency");
});

runTest("buildPricingRecommendations uses top1 undercut when MM is top2 and less than 10 PLN per day from top1", () => {
  const output = buildPricingRecommendations({
    generated_at: "2026-06-09T07:00:00.000Z",
    locations: ["Warsaw"],
    scenarios: [
      {
        scenario_id: "2026-06-10-2",
        start_date: "2026-06-10",
        pickup_date: "2026-06-10T10:00:00+02:00",
        dropoff_date: "2026-06-12T10:00:00+02:00",
        rental_days: 2,
        top_3_plus_mm_by_location: {
          Warsaw: {
            top_3: [
              { provider_name: "Car24", total_price: 180, currency: "PLN", rental_days: 2 },
              { provider_name: "MM Cars Rental", total_price: 196, currency: "PLN", rental_days: 2 }
            ],
            mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 196, currency: "PLN", rental_days: 2 }
          }
        }
      }
    ]
  });

  assert.equal(output.recommendation_count, 1);
  assert.equal(output.recommendations[0].action, "decrease");
  assert.equal(output.recommendations[0].recommendation_type, "top1_undercut");
  assert.equal(output.recommendations[0].target_rank, 1);
  assert.equal(output.recommendations[0].suggested_rate_pln_day, 89);
  assert.match(output.recommendations[0].reason, /jest top2/);
});

runTest("buildPricingRecommendations skips top1 undercut when MM top2 needs at least 10 PLN per day", () => {
  const output = buildPricingRecommendations({
    generated_at: "2026-06-09T07:00:00.000Z",
    locations: ["Warsaw"],
    scenarios: [
      {
        scenario_id: "2026-06-10-2",
        start_date: "2026-06-10",
        pickup_date: "2026-06-10T10:00:00+02:00",
        dropoff_date: "2026-06-12T10:00:00+02:00",
        rental_days: 2,
        top_3_plus_mm_by_location: {
          Warsaw: {
            top_3: [
              { provider_name: "Car24", total_price: 180, currency: "PLN", rental_days: 2 },
              { provider_name: "MM Cars Rental", total_price: 198, currency: "PLN", rental_days: 2 }
            ],
            mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 198, currency: "PLN", rental_days: 2 }
          }
        }
      }
    ]
  });

  assert.equal(output.recommendation_count, 0);
});

runTest("buildPricingRecommendations flags a small decrease needed to enter top3", () => {
  const output = buildPricingRecommendations({
    generated_at: "2026-06-09T07:00:00.000Z",
    locations: ["Gdansk"],
    scenarios: [
      {
        scenario_id: "2026-06-10-2",
        start_date: "2026-06-10",
        pickup_date: "2026-06-10T10:00:00+02:00",
        dropoff_date: "2026-06-12T10:00:00+02:00",
        rental_days: 2,
        top_3_plus_mm_by_location: {
          Gdansk: {
            top_3: [
              { provider_name: "Car24", total_price: 200, currency: "PLN", rental_days: 2 },
              { provider_name: "Flex To Go", total_price: 220, currency: "PLN", rental_days: 2 },
              { provider_name: "Kaizen Rent", total_price: 240, currency: "PLN", rental_days: 2 }
            ],
            mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 250, currency: "PLN", rental_days: 2 }
          }
        }
      }
    ]
  });

  assert.equal(output.recommendation_count, 1);
  assert.equal(output.recommendations[0].action, "decrease");
  assert.equal(output.recommendations[0].recommendation_type, "top3_small_decrease");
  assert.equal(output.recommendations[0].benchmark_provider, "Kaizen Rent");
  assert.equal(output.recommendations[0].target_rank, 3);
  assert.equal(output.recommendations[0].suggested_rate_pln_day, 119);
});

runTest("buildPricingRecommendations uses top1 undercut for a small decrease from top2 to top1", () => {
  const output = buildPricingRecommendations({
    generated_at: "2026-06-09T07:00:00.000Z",
    locations: ["Poznan"],
    scenarios: [
      {
        scenario_id: "2026-06-10-2",
        start_date: "2026-06-10",
        pickup_date: "2026-06-10T10:00:00+02:00",
        dropoff_date: "2026-06-12T10:00:00+02:00",
        rental_days: 2,
        top_3_plus_mm_by_location: {
          Poznan: {
            top_3: [
              { provider_name: "Car24", total_price: 200, currency: "PLN", rental_days: 2 },
              { provider_name: "MM Cars Rental", total_price: 210, currency: "PLN", rental_days: 2 },
              { provider_name: "Flex To Go", total_price: 230, currency: "PLN", rental_days: 2 }
            ],
            mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 210, currency: "PLN", rental_days: 2 }
          }
        }
      }
    ]
  });

  assert.equal(output.recommendation_count, 1);
  assert.equal(output.recommendations[0].action, "decrease");
  assert.equal(output.recommendations[0].recommendation_type, "top1_undercut");
  assert.equal(output.recommendations[0].target_rank, 1);
  assert.equal(output.recommendations[0].benchmark_provider, "Car24");
  assert.equal(output.recommendations[0].suggested_rate_pln_day, 99);
});

runTest("buildPricingRecommendations converts site target to import rate with broker markup calibration", () => {
  const output = buildPricingRecommendations(
    {
      generated_at: "2026-06-09T07:00:00.000Z",
      locations: ["Poznan"],
      scenarios: [
        {
          scenario_id: "2026-06-10-2",
          start_date: "2026-06-10",
          pickup_date: "2026-06-10T10:00:00+02:00",
          dropoff_date: "2026-06-12T10:00:00+02:00",
          rental_days: 2,
          top_3_plus_mm_by_location: {
            Poznan: {
              top_3: [
                { provider_name: "Car24", total_price: 200, currency: "PLN", rental_days: 2 },
                { provider_name: "MM Cars Rental", total_price: 210, currency: "PLN", rental_days: 2 }
              ],
              mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 210, currency: "PLN", rental_days: 2 }
            }
          }
        }
      ]
    },
    {
      brokerMarkupCalibration: {
        enabled: true,
        defaultMultiplier: 1.075,
        locationMultipliers: {
          Poznan: 1.1
        }
      }
    }
  );

  assert.equal(output.recommendation_count, 1);
  assert.equal(output.recommendations[0].site_target_rate_pln_day, 99);
  assert.equal(output.recommendations[0].suggested_rate_pln_day, 90);
  assert.equal(output.recommendations[0].predicted_site_rate_pln_day, 99);
  assert.equal(output.recommendations[0].broker_markup_multiplier, 1.1);
  assert.equal(output.recommendations[0].broker_markup_source, "location:Poznan");
  assert.equal(output.recommendations[0].change_pln_day, -6);
});

runTest("buildPricingRecommendations uses small decrease to pass a top2 rival when MM is top3", () => {
  const output = buildPricingRecommendations({
    generated_at: "2026-06-09T07:00:00.000Z",
    locations: ["Poznan"],
    scenarios: [
      {
        scenario_id: "2026-06-10-2",
        start_date: "2026-06-10",
        pickup_date: "2026-06-10T10:00:00+02:00",
        dropoff_date: "2026-06-12T10:00:00+02:00",
        rental_days: 2,
        top_3_plus_mm_by_location: {
          Poznan: {
            top_3: [
              { provider_name: "Car24", total_price: 190, currency: "PLN", rental_days: 2 },
              { provider_name: "Flex To Go", total_price: 200, currency: "PLN", rental_days: 2 },
              { provider_name: "MM Cars Rental", total_price: 210, currency: "PLN", rental_days: 2 }
            ],
            mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 210, currency: "PLN", rental_days: 2 }
          }
        }
      }
    ]
  });

  assert.equal(output.recommendation_count, 1);
  assert.equal(output.recommendations[0].action, "decrease");
  assert.equal(output.recommendations[0].recommendation_type, "top3_small_decrease");
  assert.equal(output.recommendations[0].target_rank, 2);
  assert.equal(output.recommendations[0].benchmark_provider, "Flex To Go");
  assert.equal(output.recommendations[0].suggested_rate_pln_day, 99);
});

runTest("mergePricingRecommendations lets short run replace matching full-run recommendations", () => {
  const output = mergePricingRecommendations(
    {
      generated_at: "2026-06-12T01:00:00.000Z",
      recommendations: [
        {
          action: "increase",
          location: "Warsaw",
          start_date: "2026-06-13",
          rental_days: 2,
          suggested_rate_pln_day: 100
        },
        {
          action: "decrease",
          location: "Krakow",
          start_date: "2026-07-20",
          rental_days: 7,
          suggested_rate_pln_day: 90
        },
        {
          action: "increase",
          location: "Gdansk",
          start_date: "2026-06-14",
          rental_days: 1,
          suggested_rate_pln_day: 110
        }
      ]
    },
    {
      generated_at: "2026-06-12T07:00:00.000Z",
      recommendations: [
        {
          action: "decrease",
          location: "Warsaw",
          pickup_date: "2026-06-13T10:00:00+02:00",
          rental_days: 2,
          suggested_rate_pln_day: 95
        },
        {
          action: "hold",
          location: "Gdansk",
          start_date: "2026-06-14",
          rental_days: 1,
          suggested_rate_pln_day: null
        }
      ]
    },
    new Date("2026-06-12T07:05:00.000Z")
  );

  assert.equal(output.merge.base_count, 3);
  assert.equal(output.merge.update_count, 2);
  assert.equal(output.merge.replaced_count, 2);
  assert.equal(output.recommendation_count, 2);
  assert.equal(output.recommendations.length, 3);
  assert.equal(output.recommendations[0].location, "Warsaw");
  assert.equal(output.recommendations[0].suggested_rate_pln_day, 95);
  assert.equal(output.recommendations[1].location, "Gdansk");
  assert.equal(output.recommendations[1].action, "hold");
  assert.equal(output.recommendations[2].location, "Krakow");
});

runTest("mergePricingRecommendations removes a stale active recommendation when fresh decision is hold", () => {
  const output = mergePricingRecommendations(
    {
      decisions: [{ action: "increase", location: "Warsaw", start_date: "2026-07-10", rental_days: 2 }],
      recommendations: [{ action: "increase", location: "Warsaw", start_date: "2026-07-10", rental_days: 2 }]
    },
    {
      decisions: [{ action: "hold", location: "Warsaw", start_date: "2026-07-10", rental_days: 2 }],
      recommendations: []
    }
  );

  assert.equal(output.decisions.length, 1);
  assert.equal(output.decisions[0].action, "hold");
  assert.equal(output.recommendations.length, 0);
  assert.equal(output.recommendation_count, 0);
});

runTest("buildQualityReport reports missing city data and workbook warnings", () => {
  const { alerts } = buildQualityReport({
    expectedLocations: "Warsaw,Krakow",
    results: {
      scenarios: [
        {
          top_3_plus_mm_by_location: {
            Warsaw: {
              top_3: [{ provider_name: "MM Cars Rental" }]
            }
          }
        }
      ]
    },
    recommendations: {
      recommendations: []
    },
    excelSummary: {
      change_count: 0,
      validation: [
        {
          check: "Zmienione stawki ponizej floor cenowego",
          status: "WARNING",
          issue_count: 3
        }
      ]
    }
  });

  assert(alerts.some((item) => item.includes("Brak danych dla Krakow")));
  assert(alerts.some((item) => item.includes("Brak aktywnych rekomendacji")));
  assert(alerts.some((item) => item.includes("Excel nie zawiera zmian")));
  assert(alerts.some((item) => item.includes("Validation WARNING")));
});

runTest("Excel generator errors block publication with the captured stderr reason", () => {
  const report = buildQualityReport({
    expectedLocations: "Warsaw",
    results: {
      locations: ["Warsaw"],
      scenarios: [{
        results: [{ location: "Warsaw" }],
        errors: [],
        top_3_plus_mm_by_location: {
          Warsaw: {
            top_3: [{ provider_name: "Other", currency: "PLN" }],
            mm_cars_rental: { provider_name: "MM Cars Rental", currency: "PLN" }
          }
        }
      }]
    },
    recommendations: { recommendations: [{ action: "increase" }] },
    excelSummary: {
      status: "error",
      change_count: 0,
      error: {
        stage: "excel_generation",
        exit_code: 1,
        message: "ValueError: floor 150 PLN przekracza cap 130 PLN"
      }
    }
  });

  assert.equal(report.status, "failure");
  assert.deepEqual(report.blocking_alerts, [
    "Blad generowania pliku Excel: ValueError: floor 150 PLN przekracza cap 130 PLN"
  ]);

  const message = buildTelegramSummary({
    env: {
      QUALITY_STATUS: report.status,
      ROLLING_DAYS: "7",
      DURATIONS: "2,3",
      RUN_URL: "https://example.test/actions/3"
    },
    excelAvailable: false,
    excelSummary: {
      status: "error",
      error: { message: "ValueError: floor 150 PLN przekracza cap 130 PLN" }
    },
    qualityAlerts: report
  });
  assert.match(message, /Powód: Blad generowania pliku Excel: ValueError: floor 150 PLN przekracza cap 130 PLN/);
  assert.doesNotMatch(message, /Brak pliku excel-rate-update-summary\.json|brak szczegółów/);
});

runTest("buildScrapeQualityReport distinguishes missing MM from missing top3 and rejects non-PLN", () => {
  const degraded = buildScrapeQualityReport({
    expectedLocations: "Warsaw",
    results: {
      scenarios: [{
        results: [{ location: "Warsaw" }],
        errors: [],
        top_3_plus_mm_by_location: {
          Warsaw: { top_3: [{ provider_name: "Other", currency: "PLN" }], mm_cars_rental: null }
        }
      }]
    }
  });
  assert.equal(degraded.status, "degraded");
  assert.equal(degraded.missing_top3_count, 0);
  assert.equal(degraded.missing_mm_count, 1);

  const failed = buildScrapeQualityReport({
    expectedLocations: "Warsaw",
    results: {
      scenarios: [{
        results: [{ location: "Warsaw" }],
        errors: [],
        top_3_plus_mm_by_location: {
          Warsaw: { top_3: [{ provider_name: "Other", currency: "EUR" }], mm_cars_rental: null }
        }
      }]
    }
  });
  assert.equal(failed.status, "failure");
  assert.equal(failed.invalid_currency_count, 1);
});

runTest("selectSanitySample picks active unique recommendation scenarios", () => {
  const sample = selectSanitySample({
    recommendations: [
      { action: "hold", location: "Warsaw", start_date: "2026-06-20", rental_days: 2, mm_rate_pln_day: 90 },
      { action: "decrease", location: "Warsaw", start_date: "2026-06-20", rental_days: 2, mm_rate_pln_day: 90 },
      { action: "decrease", location: "Warsaw", start_date: "2026-06-20", rental_days: 2, mm_rate_pln_day: 91 },
      { action: "increase", location: "Gdansk", start_date: "2026-06-21", rental_days: 3, mm_rate_pln_day: 110 },
      { action: "increase", location: "Poznan", start_date: "2026-06-22", rental_days: 4, mm_rate_pln_day: null }
    ]
  }, 3);

  assert.equal(sample.length, 2);
  assert.deepEqual(sample.map((item) => `${item.location}-${item.start_date}-${item.rental_days}`), [
    "Gdansk-2026-06-21-3",
    "Warsaw-2026-06-20-2"
  ]);
});

runTest("selectSanitySample spreads a six-item sample across locations", () => {
  const recommendations = {
    recommendations: ["Gdansk Airport", "Katowice Downtown", "Krakow Airport", "Poznan Downtown", "Warsaw Airport", "Wroclaw Downtown"]
      .flatMap((location, locationIndex) => [2, 5, 10].map((rentalDays) => ({
        action: "increase",
        recommendation_type: locationIndex % 2 ? "top1_gap" : "top1_undercut",
        location,
        start_date: `2026-07-${String(10 + locationIndex).padStart(2, "0")}`,
        rental_days: rentalDays,
        mm_rate_pln_day: 100
      })))
  };
  const sample = selectSanitySample(recommendations, 6);
  assert.equal(sample.length, 6);
  assert.equal(new Set(sample.map((item) => item.location)).size, 6);
});

runTest("buildSanityComparison warns when live MM rate differs from recommendation source", () => {
  const comparison = buildSanityComparison({
    thresholdPlnDay: 10,
    recommendation: {
      location: "Katowice",
      start_date: "2026-06-17",
      rental_days: 10,
      recommendation_type: "top3_small_decrease",
      mm_rate_pln_day: 85.5,
      suggested_rate_pln_day: 80,
      site_target_rate_pln_day: 86,
      predicted_site_rate_pln_day: 85.6,
      broker_markup_multiplier: 1.07,
      broker_markup_percent: 7,
      broker_markup_source: "default",
      baseline_import_rate_pln_day: 100,
      source_generated_at: "2026-06-15T02:41:25.842Z"
    },
    livePayload: {
      generated_at: "2026-06-15T08:45:18.668Z",
      mm_cars_rental_by_location: {
        Katowice: {
          provider_name: "MM Cars Rental",
          total_price: 1064,
          rental_days: 10
        }
      },
      top_3_by_location: {
        Katowice: [
          { provider_name: "Kaizen Rent" },
          { provider_name: "GO Rental Cars" },
          { provider_name: "CarFree Rent a Car" }
        ]
      }
    }
  });

  assert.equal(comparison.status, "WARNING");
  assert.equal(comparison.live_mm_rate_pln_day, 106.4);
  assert.equal(comparison.delta_pln_day, 20.9);
  assert.equal(comparison.site_target_rate_pln_day, 86);
  assert.equal(comparison.predicted_site_rate_pln_day, 85.6);
  assert.equal(comparison.live_minus_site_target_pln_day, 20.4);
  assert.equal(comparison.live_minus_predicted_site_pln_day, 20.8);
  assert.equal(comparison.broker_markup_multiplier, 1.07);
  assert.equal(comparison.observed_broker_markup_multiplier, 1.064);
  assert.equal(comparison.live_mm_rank, "outside_top3");
});

runTest("sanity recommendations use confirmed baseline import rates from Excel summary", () => {
  const recommendations = {
    recommendations: [{
      action: "increase",
      location: "Warsaw",
      start_date: "2026-07-11",
      rental_days: 3,
      mm_rate_pln_day: 110
    }]
  };
  const enriched = enrichRecommendationsWithBaseline(recommendations, {
    broker_markup_observations: {
      observations: [{
        location: "Warsaw",
        pickup_date: "2026-07-11",
        duration_days: 3,
        old_import_rate_pln_day: 100,
        live_mm_rate_pln_day: 110
      }]
    }
  });
  assert.equal(enriched[0].baseline_import_rate_pln_day, 100);
  assert.equal(enriched[0].baseline_live_mm_rate_pln_day, 110);
});

runTest("required sanity check blocks missing verification but keeps warnings degraded", () => {
  const input = {
    expectedLocations: "Warsaw",
    results: {
      locations: ["Warsaw"],
      scenarios: [{
        results: [{ location: "Warsaw" }],
        errors: [],
        top_3_plus_mm_by_location: {
          Warsaw: {
            top_3: [{ provider_name: "Other", currency: "PLN" }],
            mm_cars_rental: { provider_name: "MM Cars Rental", currency: "PLN" }
          }
        }
      }]
    },
    recommendations: { recommendations: [{ action: "increase" }] },
    excelSummary: { change_count: 1, validation: [] },
    requireSanity: true
  };

  const missingSanity = buildQualityReport({ ...input, sanityCheck: null });
  assert.equal(missingSanity.status, "failure");
  assert.deepEqual(missingSanity.blocking_alerts, [
    "Brak obowiazkowego sanity checku MM po potwierdzonym imporcie baseline."
  ]);
  assert.equal(buildQualityReport({
    ...input,
    sanityCheck: {
      checked_count: 1,
      warning_count: 1,
      baseline_verification_required: true,
      baseline_verified_count: 1,
      checks: [{ status: "WARNING", warning_reasons: ["live_rate_changed_since_full_scrape"] }]
    }
  }).status, "degraded");
  assert.equal(buildQualityReport({
    ...input,
    sanityCheck: {
      checked_count: 1,
      warning_count: 1,
      baseline_verification_required: true,
      baseline_verified_count: 0,
      checks: [{ status: "WARNING", warning_reasons: ["live_rate_unavailable"] }]
    }
  }).status, "failure");
  assert.equal(buildQualityReport({
    ...input,
    sanityCheck: {
      checked_count: 13,
      warning_count: 3,
      baseline_verification_required: true,
      baseline_verified_count: 10,
      checks: [
        { status: "WARNING", warning_reasons: ["live_rate_changed_since_full_scrape"] },
        { status: "WARNING", warning_reasons: ["baseline_markup_outside_allowed_range"] },
        { status: "WARNING", warning_reasons: ["live_rate_changed_since_full_scrape"] }
      ]
    }
  }).status, "degraded");
  assert.equal(buildQualityReport({
    ...input,
    sanityCheck: {
      checked_count: 1,
      warning_count: 0,
      baseline_verification_required: true,
      baseline_verified_count: 1,
      checks: [{ status: "OK" }]
    }
  }).status, "success");
});

runTest("buildCalibrationUpdate learns broker markup from Excel observations with smoothing", () => {
  const output = buildCalibrationUpdate({
    baseConfig: {
      pricing: {
        brokerMarkupCalibration: {
          enabled: true,
          defaultMultiplier: 1.075,
          minMultiplier: 1,
          maxMultiplier: 1.2,
          locationMultipliers: {
            Poznan: 1.09
          }
        }
      }
    },
    excelSummary: {
      broker_markup_observations: {
        enabled: true,
        count: 3,
        average_multiplier: 1.1,
        median_multiplier: 1.1,
        average_markup_percent: 10,
        by_location: {
          Poznan: {
            count: 3,
            average_multiplier: 1.12,
            median_multiplier: 1.12,
            average_markup_percent: 12
          }
        },
        by_duration: {
          3: {
            count: 3,
            average_multiplier: 1.08,
            median_multiplier: 1.08,
            average_markup_percent: 8
          }
        },
        by_location_duration: {
          Poznan: {
            3: {
              count: 3,
              average_multiplier: 1.11,
              median_multiplier: 1.11
            }
          }
        }
      }
    },
    alpha: 0.5
  });

  assert.equal(output.learning.observation_count, 3);
  assert.equal(output.brokerMarkupCalibration.defaultMultiplier, 1.0875);
  assert.equal(output.brokerMarkupCalibration.locationMultipliers.Poznan, 1.105);
  assert.equal(output.brokerMarkupCalibration.durationMultipliers["3"], 1.08);
  assert.equal(output.brokerMarkupCalibration.locationDurationMultipliers.Poznan["3"], 1.11);
});

runTest("buildCalibrationUpdate ignores segments below the minimum sample count", () => {
  const output = buildCalibrationUpdate({
    baseConfig: { pricing: { brokerMarkupCalibration: { enabled: true, defaultMultiplier: 1.075 } } },
    excelSummary: {
      broker_markup_observations: {
        enabled: true,
        count: 1,
        median_multiplier: 1.2,
        by_location: { Warsaw: { count: 1, median_multiplier: 1.2 } }
      }
    },
    minSamples: 3
  });
  assert.equal(output.brokerMarkupCalibration.defaultMultiplier, 1.075);
  assert.equal(output.brokerMarkupCalibration.locationMultipliers.Warsaw, undefined);
});

runTest("buildQualityReport includes MM sanity check warnings", () => {
  const { alerts } = buildQualityReport({
    expectedLocations: "",
    results: { scenarios: [] },
    recommendations: { recommendations: [{ action: "increase" }] },
    excelSummary: { change_count: 1, validation: [] },
    sanityCheck: {
      threshold_pln_day: 10,
      checked_count: 1,
      warning_count: 1,
      checks: [
        {
          status: "WARNING",
          location: "Katowice",
          start_date: "2026-06-17",
          rental_days: 10,
          delta_pln_day: 20.9
        }
      ]
    }
  });

  assert(alerts.some((item) => item.includes("Sanity check MM")));
  assert(alerts.some((item) => item.includes("Katowice 2026-06-17 10d")));
});

runTest("buildScrapeQualityReport exposes API DOM drift monitoring", () => {
  const report = buildScrapeQualityReport({
    expectedLocations: "Warsaw",
    results: {
      locations: ["Warsaw"],
      api_dom_monitoring: {
        comparison_count: 5,
        drift_count: 2,
        drift_rate_percent: 40,
        browser_preferred_count: 2,
        adaptive_validation_triggered: true
      },
      scenarios: [{
        results: [{ location: "Warsaw" }],
        errors: [],
        top_3_plus_mm_by_location: {
          Warsaw: {
            top_3: [{ provider_name: "Other", currency: "PLN" }],
            mm_cars_rental: { provider_name: "MM Cars Rental", currency: "PLN" }
          }
        }
      }]
    }
  });
  assert.equal(report.status, "degraded");
  assert.equal(report.api_dom_monitoring.drift_count, 2);
  assert.equal(report.api_dom_monitoring.adaptive_validation_triggered, true);
});

const registeredPointCases = [
  ["Bydgoszcz Airport (BZG)", 5827],
  ["Gdansk Downtown", 3451],
  ["Gdansk Airport (GDN)", 2106],
  ["Katowice Downtown", 4145],
  ["Katowice Airport (KTW)", 4144],
  ["Krakow Train Station", 8504],
  ["Krakow Airport (KRK)", 4146],
  ["Lodz Downtown", 3446],
  ["Lodz Lublinek Airport (LCJ)", 1942],
  ["Lubin Downtown", 7306],
  ["Olsztyn Downtown", 5856],
  ["Opole Downtown", 6089],
  ["Poznan Downtown", 3449],
  ["Poznan Airport (POZ)", 1663],
  ["Torun Downtown", 5829],
  ["Warsaw Train Station", 8305],
  ["Warsaw Downtown", 3447],
  ["Warsaw Chopin Airport (WAW)", 1664],
  ["Wroclaw Downtown", 3459],
  ["Wroclaw Train Station", 8507],
  ["Wroclaw Airport (WRO)", 2103]
];

function readSearchLocationIds(url) {
  const sq = new URL(url).searchParams.get("sq");
  const payload = JSON.parse(Buffer.from(sq, "base64").toString("utf8"));
  return [payload.PickupLocationId, payload.DropOffLocationId];
}

// Runs fn with a page that shows no offers. Its waits return at once and move Date.now instead,
// so the scraper still reaches its read deadline, without spinning on it for 15 real seconds.
async function withEmptyDomPage(candidates, fn) {
  const realNow = Date.now;
  let skippedMs = 0;
  Date.now = () => realNow() + skippedMs;
  try {
    return await fn(createEmptyDomPage(candidates, (ms) => { skippedMs += ms; }));
  } finally {
    Date.now = realNow;
  }
}

function createEmptyDomPage(candidates, onWait) {
  const signal = { first: () => signal, isVisible: async () => true };
  const hidden = { first: () => hidden, last: () => hidden, isVisible: async () => false };
  let currentUrl = "";
  return {
    request: { get: async () => ({ ok: () => true, json: async () => ({ result: candidates }) }) },
    goto: async (url) => { currentUrl = url; },
    url: () => currentUrl,
    waitForLoadState: async () => {},
    waitForTimeout: async (ms) => onWait(ms),
    getByText: (pattern) => pattern.test("Searching 1,000+ car rental brands") ? hidden : signal,
    getByRole: () => hidden,
    locator: (selector) => /cookie|onetrust|SearchFilters|SearchSorting|Sort by/i.test(selector) ? hidden : signal,
    evaluate: async () => []
  };
}

function createDirectCollectorFixture(candidates) {
  const searchedUrls = [];
  const autocompleteUrls = [];
  const handlers = new Map();
  const signal = { first: () => signal, isVisible: async () => true };
  let currentUrl = "";
  const page = {
    request: { get: async (url) => {
      autocompleteUrls.push(url);
      return { ok: () => true, json: async () => ({ result: candidates }) };
    } },
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    on: (event, handler) => handlers.set(event, handler),
    off: (event) => handlers.delete(event),
    goto: async (url) => {
      currentUrl = url;
      searchedUrls.push(url);
      await handlers.get("response")?.({
        url: () => "https://www.discovercars.com/api/v2/search/fixture",
        headers: () => ({ "content-type": "application/json" }),
        json: async () => ({ data: { offers: [{
          supplier: { name: "Fixture Supplier", rating: { score: "8.8" } },
          price: { raw: 120, formatted: "PLN 120.00" },
          vehicle: { carName: "Toyota Corolla", sipp: "CDAR", specifications: { isAutomaticTransmission: 1 } }
        }] } })
      });
    },
    url: () => currentUrl,
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    getByText: () => signal,
    locator: () => signal,
    evaluate: async () => [],
    content: async () => ""
  };
  const browser = { newContext: async () => ({
    route: async () => {},
    addCookies: async () => {},
    newPage: async () => page,
    close: async () => {}
  }) };
  return { searchedUrls, autocompleteUrls, browser };
}

async function runLocationResolutionTests() {
  async function check(name, fn) {
    try {
      await fn();
      console.log(`PASS ${name}`);
    } catch (error) {
      console.error(`FAIL ${name}`);
      console.error(error instanceof Error ? error.stack : String(error));
      process.exitCode = 1;
    }
  }

  const config = { ...loadConfig(["--config", "discovercars.config.example.json"]),
    baseUrl: "https://www.discovercars.com", locationCandidateCache: new Map() };
  const directOptions = {
    strategy: "direct-only", speedMode: "fast", retries: 1, timeoutMs: 1000,
    currency: "PLN", residenceCountry: "PL", transmissionFilter: "automatic",
    weekend: { pickupIso: "2026-07-20T11:00:00", dropoffIso: "2026-07-22T11:00:00", rentalDays: 2, timeZone: "Europe/Warsaw" },
    logger: { info() {}, warn() {}, error() {} }
  };
  const originalFetch = global.fetch;
  try {
    for (const [location, expectedId] of registeredPointCases) {
      await check(`canonical point ${location} uses its verified ID in both resolvers despite a stale city cache`, async () => {
        const cacheKey = `https://www.discovercars.com|${location.toLowerCase()}`;
        const scraper = new DiscoverCarsScraper({ ...config,
          locationCandidateCache: new Map([[cacheKey, [{ placeID: 123, place: "Warsaw (all locations)", city: "Warsaw" }]]]) });
        assert.deepEqual((await scraper.resolveLocationCandidates({}, location)).map(item => item.placeID), [expectedId]);
        assert.deepEqual((await scraper.resolveLocationCandidatesViaApi(location)).map(item => item.placeID), [expectedId]);
      });
      await check(`direct collector emits the verified pickup and dropoff IDs for ${location}`, async () => {
        const fixture = createDirectCollectorFixture([
          { placeID: 123, place: "Warsaw (all locations)", city: "Warsaw" },
          { placeID: expectedId, place: location, city: "Warsaw" }
        ]);
        const result = await searchCheapestOffers({ ...directOptions, locations: [location],
          browserProvider: { getBrowser: async () => fixture.browser } });
        assert.deepEqual(result.errors, []);
        assert.equal(result.results[0].location, location);
        assert.deepEqual(fixture.searchedUrls.map(readSearchLocationIds), [[expectedId, expectedId]]);
        assert.deepEqual(fixture.autocompleteUrls, []);
      });
    }

    const lookupCases = [
      { name: "normalized canonical WA2 cannot be replaced by a mismatched point", location: "  WARSAW   TRAIN STATION  ", expected: [8305], candidates: [
        { placeID: 123, place: "Warsaw (all locations)", city: "Warsaw" },
        { placeID: 356108, place: "Warsaw West Train Station", city: "Warsaw" }
      ] },
      { name: "custom exact point excludes generic and longer mismatched names", location: " Berlin   Train Station ", expected: [901], candidates: [
        { placeID: 900, place: "Berlin (all locations)", city: "Berlin" },
        { placeID: 902, place: "Berlin Train Station West", city: "Berlin" },
        { placeID: 901, place: "BERLIN TRAIN STATION", city: "Berlin" }
      ] },
      { name: "custom city keeps all-locations ahead of its specific points", location: "Berlin", expected: [900, 901, 902], candidates: [
        { placeID: 901, place: "Berlin Downtown", city: "Berlin" },
        { placeID: 900, place: "Berlin (all locations)", city: "Berlin" },
        { placeID: 902, place: "Berlin Airport", city: "Berlin" }
      ] },
      { name: "legacy Warsaw alias remains city-wide", location: "Warsaw", expected: [123, 8305, 1664], candidates: [
        { placeID: 8305, place: "Warsaw Train Station", city: "Warsaw" },
        { placeID: 123, place: "Warsaw (all locations)", city: "Warsaw" },
        { placeID: 1664, place: "Warsaw Chopin Airport (WAW)", city: "Warsaw" }
      ] },
      { name: "unknown point is unsupported instead of relabelling another station", location: "Berlin East Train Station", expected: [], candidates: [
        { placeID: 900, place: "Berlin (all locations)", city: "Berlin" },
        { placeID: 902, place: "Berlin West Train Station", city: "Berlin" }
      ] },
      { name: "partial point name cannot select a different specific point", location: "Berlin Train Station", expected: [], candidates: [
        { placeID: 902, place: "Berlin Train Station West", city: "Berlin" }
      ] }
    ];
    for (const testCase of lookupCases) {
      for (const route of ["browser", "api", "cached"]) {
        await check(`${route} resolution: ${testCase.name}`, async () => {
          global.fetch = async () => ({ ok: true, json: async () => ({ result: testCase.candidates }) });
          const scraper = new DiscoverCarsScraper({ ...config, locationCandidateCache: new Map() });
          if (route === "cached") scraper.locationCandidateCache.set(
            `https://www.discovercars.com|${testCase.location.trim().replace(/\s+/g, " ").toLowerCase()}`, testCase.candidates);
          const page = { request: { get: async () => ({ ok: () => true, json: async () => ({ result: testCase.candidates }) }) } };
          const result = route === "api" ? await scraper.resolveLocationCandidatesViaApi(testCase.location)
            : await scraper.resolveLocationCandidates(page, testCase.location);
          assert.deepEqual(result.map(item => item.placeID), testCase.expected);
        });
      }
      await check(`direct collector: ${testCase.name}`, async () => {
        const fixture = createDirectCollectorFixture(testCase.candidates);
        const result = await searchCheapestOffers({ ...directOptions, locations: [testCase.location],
          browserProvider: { getBrowser: async () => fixture.browser } });
        if (!testCase.expected.length) {
          assert.deepEqual(result.results, []);
          assert.equal(result.errors.length, 1);
          assert.deepEqual(fixture.searchedUrls, []);
        } else {
          assert.deepEqual(result.errors, []);
          assert.deepEqual(fixture.searchedUrls.map(readSearchLocationIds), [[testCase.expected[0], testCase.expected[0]]]);
        }
      });
    }

    await check("API exact-point search never retries the generic city after empty exact offers", async () => {
      const searchedIds = [];
      global.fetch = async (url) => {
        const isAutocomplete = new URL(url).pathname.includes("autocomplete");
        if (!isAutocomplete) searchedIds.push(readSearchLocationIds(url)[0]);
        return { ok: true, json: async () => isAutocomplete ? { result: lookupCases[1].candidates } : { data: { offers: [] } } };
      };
      const scraper = new DiscoverCarsScraper({ ...config, locationCandidateCache: new Map() });
      await assert.rejects(scraper.runSingleLocationViaApi("Berlin Train Station"), /No automatic offers/);
      assert.deepEqual(searchedIds, [901]);
    });

    await check("missing autocomplete API permits exact-identity form fallback", async () => {
      const scraper = new DiscoverCarsScraper({ ...config, locationCandidateCache: new Map() });
      const page = { request: { get: async () => ({ ok: () => true, json: async () => ({ result: [] }) }) } };
      assert.deepEqual(await scraper.tryDirectSearchFlow(page, "Berlin East Train Station", {}), []);
    });

    await check("empty exact-point DOM results retain identity-checked form fallback", async () => {
      const scraper = new DiscoverCarsScraper({ ...config, domOnly: true, locationCandidateCache: new Map() });
      await withEmptyDomPage(lookupCases[1].candidates, async (page) => {
        assert.deepEqual(await scraper.tryDirectSearchFlow(page, "Berlin Train Station", scraper.createResponseCollector()), []);
      });
    });

    await check("legacy city aliases retain form fallback when autocomplete is unavailable", async () => {
      for (const location of ["Warsaw", "Krakow", "Gdansk", "Katowice", "Wroclaw", "Poznan", "Lodz", "Bydgoszcz", "Torun"]) {
        const scraper = new DiscoverCarsScraper({ ...config, locationCandidateCache: new Map() });
        await withEmptyDomPage([], async (page) => {
          assert.deepEqual(await scraper.tryDirectSearchFlow(page, location, {}), []);
        });
      }
    });

    await check("empty geo results cannot fall back to a different specific point", async () => {
      global.fetch = async () => ({ ok: true, json: async () => ({ success: true,
        data: { guid: "geo-fixture", sq: "geo-query", url: "/search/geo-fixture?sq=geo-query" } }) });
      const scraper = new DiscoverCarsScraper({ ...config, domOnly: true, locationCandidateCache: new Map(),
        geoLocationOverrides: { "Fixture Geo Point": { latitude: 50.0662682, longitude: 19.9461205, radiusMeters: 20000 } } });
      await withEmptyDomPage([], (page) => assert.rejects(scraper.tryDirectSearchFlow(page, "Fixture Geo Point",
        scraper.createResponseCollector()), /geo.*point|point.*geo/i));
    });

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.route("**/*", route => route.abort());
      const input = page.locator("input");
      const formHtml = (options) => `<input value="Berlin Train Station"><div>${options.map(([id, label]) =>
        `<button class="Autocomplete-AutocompleteItem" data-place-id="${id}" onclick="const input=document.querySelector('input');input.value=this.textContent;input.dataset.placeId=this.dataset.placeId;document.querySelectorAll('.Autocomplete-AutocompleteItem').forEach(item=>item.remove())">${label}</button>`).join("")}</div>`;
      for (const [name, options, expectedId] of [
        ["form selects only the normalized exact custom point", [[900, "Berlin (all locations)"], [902, "Berlin Train Station West"], [901, "BERLIN   TRAIN STATION"]], "901"],
        ["form refuses a different specific point", [[902, "Berlin Train Station West"]], null],
        ["typed text alone cannot establish an autocomplete selection", [], null]
      ]) {
        await check(name, async () => {
          await page.setContent(formHtml(options));
          const scraper = new DiscoverCarsScraper({ ...config, locationCandidateCache: new Map() });
          assert.equal(await scraper.chooseAutocompleteOption(page, "Berlin Train Station", input), expectedId !== null);
          assert.equal(await input.getAttribute("data-place-id"), expectedId);
        });
      }
      const detailedFormHtml = (options) => `<input><div>${options.map(([id, label, details, selectedValue]) =>
        `<button class="Autocomplete-AutocompleteItem" data-place-id="${id}" data-selected-value="${selectedValue}" onclick="const input=document.querySelector('input');input.value=this.dataset.selectedValue;input.dataset.placeId=this.dataset.placeId;document.querySelectorAll('.Autocomplete-AutocompleteItem').forEach(item=>item.remove())"><span class="Autocomplete-AutocompleteItemName" style="display:block">${label}</span><span class="Autocomplete-AutocompleteItemAddress" style="display:block">${details}</span></button>`).join("")}</div>`;
      for (const [name, location, options, expectedId] of [
        ["canonical form matches the exact name descendant despite city and address text", "Warsaw Train Station", [
          [123, "Warsaw (all locations)", "Warsaw, Poland", "Warsaw (all locations), Poland"],
          [356108, "Warsaw West Train Station", "Aleje Jerozolimskie, Warsaw, Poland", "Warsaw West Train Station, Warsaw, Poland"],
          [8305, "Warsaw Train Station", "Warsaw, Poland", "Warsaw Train Station, Warsaw, Poland"]
        ], "8305"],
        ["custom form matches the normalized exact name descendant with a comma-delimited selected value", "Berlin Train Station", [
          [902, "Berlin Train Station West", "Berlin, Germany", "Berlin Train Station West, Berlin, Germany"],
          [901, "BERLIN   TRAIN STATION", "Berlin, Germany", "Berlin Train Station, Berlin, Germany"]
        ], "901"],
        ["metadata rows cannot select Station West for Station", "Berlin Train Station", [
          [902, "Berlin Train Station West", "Berlin, Germany", "Berlin Train Station, Berlin, Germany"]
        ], null],
        ["an address mentioning the requested station is not an exact name match", "Berlin Train Station", [
          [902, "Berlin Train Station West", "Berlin Train Station", "Berlin Train Station, Berlin, Germany"]
        ], null],
        ["an exact row label cannot validate a different selected point before the comma", "Berlin Train Station", [
          [901, "Berlin Train Station", "Berlin, Germany", "Berlin Train Station West, Berlin, Germany"]
        ], null]
      ]) {
        await check(name, async () => {
          await page.setContent(detailedFormHtml(options));
          const scraper = new DiscoverCarsScraper({ ...config, locationCandidateCache: new Map() });
          assert.equal(await scraper.chooseAutocompleteOption(page, location, input), expectedId !== null);
          if (expectedId !== null) {
            assert.equal(await input.getAttribute("data-place-id"), expectedId);
            assert.equal(await scraper.locationSelectionLooksValid(page, input, location), true);
          }
        });
      }
      await check("typed comma-delimited text is not proof of exact point selection", async () => {
        await page.setContent('<input value="Warsaw Train Station, Warsaw, Poland">');
        const scraper = new DiscoverCarsScraper(config);
        assert.equal(await scraper.locationSelectionLooksValid(page, input, "Warsaw Train Station"), false);
      });
      await check("editing a selected comma suffix invalidates its selection evidence", async () => {
        await page.setContent(detailedFormHtml([[901, "Berlin Train Station", "Berlin, Germany", "Berlin Train Station, Berlin, Germany"]]));
        const scraper = new DiscoverCarsScraper(config);
        assert.equal(await scraper.chooseAutocompleteOption(page, "Berlin Train Station", input), true);
        await input.fill("Berlin Train Station, Hamburg, Germany");
        assert.equal(await scraper.locationSelectionLooksValid(page, input, "Berlin Train Station"), false);
      });
      await check("a selected point suffix without a comma is rejected", async () => {
        await page.setContent(detailedFormHtml([[901, "Berlin Train Station", "Berlin, Germany", "Berlin Train Station Berlin Germany"]]));
        const scraper = new DiscoverCarsScraper(config);
        assert.equal(await scraper.chooseAutocompleteOption(page, "Berlin Train Station", input), false);
        assert.equal(await scraper.locationSelectionLooksValid(page, input, "Berlin Train Station"), false);
      });
      await check("an uncached custom city selects its exact all-locations label with metadata", async () => {
        await page.setContent(detailedFormHtml([
          [901, "Berlin Airport", "Berlin, Germany", "Berlin Airport, Berlin, Germany"],
          [900, "Berlin (all locations)", "Berlin, Germany", "Berlin (all locations), Berlin, Germany"]
        ]));
        const scraper = new DiscoverCarsScraper({ ...config, locationCandidateCache: new Map() });
        assert.equal(await scraper.chooseAutocompleteOption(page, "Berlin", input), true);
        assert.equal(await input.getAttribute("data-place-id"), "900");
        assert.equal(await scraper.locationSelectionLooksValid(page, input, "Berlin"), true);
      });
      for (const label of ["Berlin Airport", "Berlin Airport (all locations)"]) {
        await check(`uncached city Berlin does not select the prefix-related label ${label}`, async () => {
          await page.setContent(detailedFormHtml([[901, label, "Berlin, Germany", "Berlin (all locations), Berlin, Germany"]]));
          const scraper = new DiscoverCarsScraper({ ...config, locationCandidateCache: new Map() });
          assert.equal(await scraper.chooseAutocompleteOption(page, "Berlin", input), false);
          assert.equal(await input.getAttribute("data-place-id"), null);
        });
      }
      await check("form validation rejects a mismatched station value", async () => {
        await page.setContent('<input value="Berlin Train Station West">');
        const scraper = new DiscoverCarsScraper(config);
        assert.equal(await scraper.locationSelectionLooksValid(page, input, "Berlin Train Station"), false);
      });
      await check("legacy city form still selects its all-locations entry", async () => {
        await page.setContent(formHtml([[8305, "Warsaw Train Station"], [123, "Warsaw (all locations)"]]));
        const scraper = new DiscoverCarsScraper(config);
        assert.equal(await scraper.chooseAutocompleteOption(page, "Warsaw", input), true);
        assert.equal(await input.getAttribute("data-place-id"), "123");
      });
    } finally {
      await browser.close();
    }

    await check("canonical form search rejects a different pickup or dropoff ID", async () => {
      const scraper = new DiscoverCarsScraper(config);
      for (const [pickupId, dropoffId] of [[123, 123], [8305, 123]]) {
        const sq = Buffer.from(JSON.stringify({ PickupLocationId: pickupId, DropOffLocationId: dropoffId }), "utf8").toString("base64");
        const url = `https://www.discovercars.com/search/00000000-0000-4000-8000-000000000000?sq=${encodeURIComponent(sq)}`;
        const page = { url: () => url, goto: async () => {}, evaluate: async () => "" };
        await assert.rejects(scraper.ensureConfiguredSearchPeriod(page, "Warsaw Train Station"), /location.*ID|ID.*location/i);
      }
      await assert.rejects(scraper.ensureConfiguredSearchPeriod({ url: () => "about:blank", evaluate: async () => "" },
        "Warsaw Train Station"), /location.*ID|ID.*location/i);
      await scraper.ensureConfiguredSearchPeriod({ url: () => scraper.buildDirectSearchUrl("https://www.discovercars.com", 8305),
        goto: async () => {} }, "Warsaw Train Station");
    });
    await check("cached custom point 901 rejects a submitted generic-city ID900", async () => {
      const scraper = new DiscoverCarsScraper({ ...config, locationCandidateCache: new Map([
        ["https://www.discovercars.com|berlin train station", [{ placeID: 901, place: "Berlin Train Station", city: "Berlin" }]]
      ]) });
      for (const [pickupId, dropoffId] of [[900, 900], [901, 900]]) {
        const sq = Buffer.from(JSON.stringify({ PickupLocationId: pickupId, DropOffLocationId: dropoffId }), "utf8").toString("base64");
        const url = `https://www.discovercars.com/search/00000000-0000-4000-8000-000000000000?sq=${encodeURIComponent(sq)}`;
        await assert.rejects(scraper.ensureConfiguredSearchPeriod({ url: () => url, goto: async () => {} },
          "Berlin Train Station"), /location.*ID|ID.*location/i);
      }
      await scraper.ensureConfiguredSearchPeriod({ url: () => scraper.buildDirectSearchUrl("https://www.discovercars.com", 901),
        goto: async () => {} }, "Berlin Train Station");
    });

    await check("Galeria searches Krakow Centrum and prices MM only from its own point", async () => {
      assert.equal(buildPinnedLocationIds()["Galeria Krakowska Shopping Mall"], 360234);
      assert.equal(buildPinnedLocationIds().Warsaw, undefined);
      const searchedIds = [];
      const offer = (name, station, raw) => ({ supplier: { name }, location: { name: station },
        price: { raw, formatted: `PLN ${raw}` }, vehicle: { sipp: "CDAR", specifications: { isAutomaticTransmission: 1 } } });
      global.fetch = async (url) => {
        assert.equal(new URL(url).pathname.endsWith("create-search"), false);
        searchedIds.push(readSearchLocationIds(url));
        return { ok: true, json: async () => ({ data: { offers: [
          offer("MM Cars Rental", "Kraków Train Station", 619.24),
          offer("MM Cars Rental", "Krakow Centrum", 800.12),
          offer("MM Cars Rental", "Krakow Airport (KRK)", 246.02),
          offer("Fixture Supplier", "Downtown", 700)
        ] } }) };
      };
      const scraper = new DiscoverCarsScraper({ ...config, locationCandidateCache: new Map() });
      const galeria = await scraper.runSingleLocationViaApi("Galeria Krakowska Shopping Mall");
      const station = await scraper.runSingleLocationViaApi("Krakow Train Station");
      const airport = await scraper.runSingleLocationViaApi("Krakow Airport (KRK)");
      assert.deepEqual(searchedIds, [[360234, 360234], [8504, 8504], [4146, 4146]]);
      const mmPrices = (offers) => offers.filter((item) => /MM Cars/.test(item.provider)).map((item) => item.totalPrice);
      assert.deepEqual(mmPrices(galeria.results), [800.12]);
      assert.deepEqual(mmPrices(galeria.offerViews.all), [800.12]);
      assert.deepEqual(mmPrices(station.results), [619.24]);
      // Airports list only their own point, so they keep the unfiltered behaviour.
      assert.deepEqual(mmPrices(airport.results), [246.02]);
      assert.equal(scraper.isOwnMmOffer({ provider: "MM Cars Rental" }, "Galeria Krakowska Shopping Mall"), false);
      assert.equal(scraper.isOwnMmOffer({ provider: "MM Cars Rental", pickupStation: "Krakow  Centrum" },
        "Galeria Krakowska Shopping Mall"), true);
      assert.deepEqual(scraper.dropForeignMmOffers([{ provider: "MM Cars Rental", pickupStation: "Kraków Train Station" }],
        "galeria  krakowska shopping MALL"), []);
    });

    await check("explicit geo points stay geo-only in API and direct collector searches", async () => {
      const geoPoint = { latitude: 50.0662682, longitude: 19.9461205, radiusMeters: 20000,
        geoLocationName: "Pawia 5, 31-154 Krakow, Poland" };
      const geoOverrides = { "Fixture Geo Point": geoPoint };
      const geoRequests = [];
      global.fetch = async (url, options) => {
        if (new URL(url).pathname.endsWith("create-search")) {
          geoRequests.push(JSON.parse(options.body));
          return { ok: true, json: async () => ({ success: true,
            data: { guid: "geo-fixture", sq: "geo-query", url: "/search/geo-fixture?sq=geo-query" } }) };
        }
        assert.equal(new URL(url).pathname, "/api/v2/search/geo-fixture");
        return { ok: true, json: async () => ({ data: { offers: [{
          supplier: { name: "Fixture Supplier" }, price: { raw: 120, formatted: "PLN 120.00" },
          vehicle: { sipp: "CDAR", specifications: { isAutomaticTransmission: 1 } }
        }] } }) };
      };
      const scraper = new DiscoverCarsScraper({ ...config, geoLocationOverrides: geoOverrides, locationCandidateCache: new Map() });
      assert.equal((await scraper.runSingleLocationViaApi("Fixture Geo Point")).ok, true);
      const fixture = createDirectCollectorFixture([{ placeID: 8504, place: "Krakow Train Station", city: "Krakow" }]);
      const result = await searchCheapestOffers({ ...directOptions, driverAge: 47, residenceCountry: "Germany",
        weekend: { ...directOptions.weekend, pickupIso: "2026-07-20T09:30:00", dropoffIso: "2026-07-22T17:45:00" },
        locations: ["Fixture Geo Point"], geoLocationOverrides: geoOverrides,
        browserProvider: { getBrowser: async () => fixture.browser } });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(fixture.autocompleteUrls, []);
      assert.deepEqual(fixture.searchedUrls, ["https://www.discovercars.com/search/geo-fixture?sq=geo-query"]);
      assert.equal(geoRequests.length, 2);
      assert.equal(geoRequests[1].driver_age, "47");
      assert.equal(geoRequests[1].residence_country, "DE");
      assert.equal(geoRequests[1].pickup_from, "2026-07-20 09:30");
      assert.equal(geoRequests[1].pickup_to, "2026-07-22 17:45");
      assert.equal(geoRequests[1].pick_time, "09:30");
      assert.equal(geoRequests[1].drop_time, "17:45");
      for (const payload of geoRequests) {
        assert.equal(payload.latitude, 50.0662682);
        assert.equal(payload.longitude, 19.9461205);
        assert.equal(payload.radius_meters, 20000);
        assert.equal(payload.pickup_id, 0);
        assert.equal(payload.geo_location_name, "Pawia 5, 31-154 Krakow, Poland");
      }
    });
  } finally {
    global.fetch = originalFetch;
  }
}

/** The child must outlive a 6 s watchdog, so this case waits 8 s of real time. */
async function testWatchdogKeepsProgressingChild() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "discovercars-watchdog-progress-"));
  try {
    const progressPath = path.join(dir, "state.json");
    const progressScript = [
      "const fs=require('fs')",
      "const p=process.argv[1]",
      "let count=0",
      "const write=()=>fs.writeFileSync(p,String(++count))",
      "write()",
      "const timer=setInterval(write,100)",
      "setTimeout(()=>{clearInterval(timer);process.exit(0)},8000)"
    ].join(";");
    await runCommand(process.execPath, ["-e", progressScript, progressPath], {
      cwd: process.cwd(),
      logPath: path.join(dir, "run.log"),
      label: "progress-test",
      progressPath,
      stallTimeoutMs: 6000,
      progressCheckIntervalMs: 100
    });
    console.log("PASS chunk watchdog preserves a child with checkpoint progress");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function referenceDedupeOffers(offers) {
  const seen = new Map();
  const unique = [];
  const normCurrency = (value) => {
    if (!value) return "";
    const normalized = String(value).toUpperCase();
    if (normalized === "ZŁ" || normalized === "Z\u0139\u0081" || normalized === "ZL") return "PLN";
    if (value === "$") return "USD";
    if (value === "€" || value === "â‚¬") return "EUR";
    if (value === "£" || value === "ÂŁ") return "GBP";
    return normalized;
  };
  for (const offer of offers) {
    const provider = normalizeWhitespace(offer.provider);
    if (!provider || !Number.isFinite(offer.totalPrice)) continue;
    const key = JSON.stringify([provider.toLowerCase(), normalizeWhitespace(offer.location).toLowerCase(),
      normCurrency(offer.currency), normalizeTransmission(offer.transmission),
      normalizeWhitespace(offer.carName || offer.car_name).toLowerCase()]);
    const offerId = offer.offerId ?? null;
    const candidates = seen.get(key) || [];
    const duplicate = candidates.find((index) => {
      const existing = unique[index];
      const compatibleSipp = !offer.sipp || !existing.sipp || normalizeWhitespace(offer.sipp).toUpperCase() === normalizeWhitespace(existing.sipp).toUpperCase();
      const sameId = offerId != null && existing.offerId != null && String(existing.offerId) === String(offerId);
      const compatibleStation = !offer.pickupStation || !existing.pickupStation
        || normalizeStationName(offer.pickupStation) === normalizeStationName(existing.pickupStation);
      return compatibleSipp && (sameId || (compatibleStation && offer.totalPrice === existing.totalPrice && (offerId == null || existing.offerId == null)));
    });
    if (duplicate != null) {
      const existing = unique[duplicate];
      if (offer.source === "dom" || existing.source !== "dom") {
        unique[duplicate] = { ...existing, ...offer, provider, location: normalizeWhitespace(offer.location), offerId: offerId ?? existing.offerId,
          pickupStation: offer.pickupStation || (offer.source === "dom" && existing.source !== "dom" ? null : existing.pickupStation) || null };
      } else if (existing.offerId == null && offerId != null) {
        existing.offerId = offerId;
      }
      continue;
    }
    candidates.push(unique.length);
    seen.set(key, candidates);
    unique.push({
      ...offer,
      provider,
      providerRating: Number.isFinite(offer.providerRating) ? Number(offer.providerRating) : null,
      location: normalizeWhitespace(offer.location),
      offerId
    });
  }
  return unique;
}

runTest("dedupeOffers O(1) index matches reference across tricky edge cases and tie-breakers", () => {
  const base = {
    provider: "MM Cars Rental",
    location: "Warsaw Chopin Airport (WAW)",
    currency: "PLN",
    transmission: "automatic",
    carName: "Toyota Corolla",
    providerRating: 8.8,
    source: "api"
  };

  const scenarios = [
    // Duplicate offerId (string and numeric 0) with price change and DOM/API precedence
    [
      { ...base, offerId: "id-1", totalPrice: 200, pickupStation: "Warsaw Chopin Airport (WAW)", sipp: "CDAR" },
      { ...base, offerId: "id-1", totalPrice: 215, source: "dom", pickupStation: null, sipp: "CDAR" },
      { ...base, offerId: "id-1", totalPrice: 180, source: "api", pickupStation: "Warsaw Downtown", sipp: "CDAR" },
      { ...base, offerId: 0, totalPrice: 300, sipp: "EDAR" },
      { ...base, offerId: "0", totalPrice: 310, sipp: "EDAR" }
    ],
    // Earliest-index tie-breaker: earlier null-offerId price match beats later same-offerId match
    [
      { ...base, offerId: null, totalPrice: 200, sipp: "CDAR" },
      { ...base, offerId: "id-tie", totalPrice: 250, sipp: "CDAR" },
      { ...base, offerId: "id-tie", totalPrice: 200, sipp: "CDAR", source: "dom" }
    ],
    // Sorted index invariant after an earlier entry's totalPrice changes on merge
    [
      { ...base, offerId: "id-shift", totalPrice: 100, sipp: "CDAR" },
      { ...base, offerId: null, totalPrice: 200, sipp: "CDAR" },
      { ...base, offerId: "id-shift", totalPrice: 200, source: "dom", sipp: "CDAR" },
      { ...base, offerId: null, totalPrice: 200, source: "dom", sipp: "CDAR", carLabel: "second-merge" }
    ],
    // Compatible vs incompatible SIPP, including whitespace-only SIPP and null SIPP
    [
      { ...base, offerId: null, totalPrice: 220, sipp: "CDAR" },
      { ...base, offerId: null, totalPrice: 220, sipp: "EDAR" },
      { ...base, offerId: null, totalPrice: 220, sipp: "   " },
      { ...base, offerId: null, totalPrice: 220, sipp: null },
      { ...base, offerId: "sipp-id", totalPrice: 220, sipp: "EDAR" }
    ],
    // Accented Polish station names (NFC vs NFD) compatible vs incompatible
    [
      { ...base, offerId: null, totalPrice: 240, pickupStation: "Łódź Centrum", sipp: "CDAR" },
      { ...base, offerId: null, totalPrice: 240, pickupStation: "L\u006fdz\u0301  Centrum", sipp: "CDAR", source: "dom" },
      { ...base, offerId: null, totalPrice: 240, pickupStation: "Kraków  Balice", sipp: "CDAR" },
      { ...base, offerId: null, totalPrice: 240, pickupStation: "Krakow Balice", sipp: "CDAR" },
      { ...base, offerId: null, totalPrice: 240, pickupStation: "Gdańsk Lotnisko", sipp: "CDAR" }
    ],
    // DOM offer with null offerId backfills offerId from later API offer without overwriting DOM fields
    [
      { ...base, offerId: null, totalPrice: 260, source: "dom", pickupStation: null, sipp: "CDAR" },
      { ...base, offerId: "backfilled-99", totalPrice: 260, source: "api", pickupStation: "Warsaw Downtown", sipp: "CDAR" },
      { ...base, offerId: "backfilled-99", totalPrice: 270, source: "api", pickupStation: "Warsaw Downtown", sipp: "CDAR" }
    ],
    // Bucket key collision regression: NUL bytes and delimiter characters across field boundaries must not collide
    [
      { ...base, provider: "A\0B", location: "C", carName: "X", offerId: null, totalPrice: 200 },
      { ...base, provider: "A", location: "B\0C", carName: "X", offerId: null, totalPrice: 200 },
      { ...base, provider: "A|1:B", location: "C", carName: "X", offerId: null, totalPrice: 200 },
      { ...base, provider: "A", location: "B|1:C", carName: "X", offerId: null, totalPrice: 200 }
    ]
  ];

  for (const input of scenarios) {
    const actual = dedupeOffers(input.map((item) => ({ ...item })));
    const expected = referenceDedupeOffers(input.map((item) => ({ ...item })));
    assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  }

  // Deterministic pseudo-random fuzzing across dense colliding buckets
  let seed = 1337;
  const nextInt = (max) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed % max;
  };
  const offerIds = [null, null, "id-a", "id-b", "id-c", 0];
  const sipps = [null, "CDAR", "EDAR", "   "];
  const stations = [null, "Łódź Centrum", "L\u006fdz\u0301 Centrum", "Kraków Centrum", "Warsaw Downtown"];
  const prices = [100, 120, 150];
  const sources = ["api", "dom"];
  const fuzzed = Array.from({ length: 250 }, (_, idx) => ({
    ...base,
    provider: idx % 2 === 0 ? "MM Cars Rental" : "Alamo",
    offerId: offerIds[nextInt(offerIds.length)],
    totalPrice: prices[nextInt(prices.length)],
    sipp: sipps[nextInt(sipps.length)],
    pickupStation: stations[nextInt(stations.length)],
    source: sources[nextInt(sources.length)],
    seq: idx
  }));
  assert.equal(
    JSON.stringify(dedupeOffers(fuzzed.map((item) => ({ ...item })))),
    JSON.stringify(referenceDedupeOffers(fuzzed.map((item) => ({ ...item }))))
  );
});

runTest("dedupeOffers and buildApiOutcome stay byte-identical on 1200-offer payloads", () => {
  const suppliers = ["MM Cars Rental", "Alamo", "Sixt", "Hertz", "Avis", "Budget", "Europcar", "Enterprise"];
  const cars = ["Toyota Corolla", "Skoda Octavia", "VW Golf", "Hyundai i30", "Kia Ceed"];
  const stations = ["Warsaw Chopin Airport (WAW)", "Kraków Balice", "Łódź Centrum", "Gdańsk Lotnisko"];
  const rawOffers = Array.from({ length: 1200 }, (_, i) => ({
    offerId: i % 19 === 0 ? null : `offer-${i % 1080}`,
    supplier: { name: suppliers[i % suppliers.length], rating: { score: 8.5 } },
    price: { raw: 200 + (i % 300) * 1.5, currency: "PLN" },
    location: { name: i % 8 === 0 ? "Warsaw Chopin Airport (WAW)" : stations[i % stations.length], city: "Warsaw" },
    vehicle: {
      carName: cars[i % cars.length],
      sipp: i % 3 === 0 ? "CDMR" : "CDAR",
      specifications: { isAutomaticTransmission: i % 3 === 0 ? 0 : 1 }
    },
    pickupClosingInfo: {
      pickupDatetime: "2026-12-28T11:00:00",
      dropoffDatetime: "2027-01-02T11:00:00"
    }
  }));

  const rawNormalized = rawOffers.map((item) => ({
    provider: item.supplier.name,
    providerRating: item.supplier.rating.score,
    totalPrice: item.price.raw,
    currency: item.price.currency,
    location: item.location.name,
    pickupStation: item.location.name,
    carName: item.vehicle.carName,
    transmission: item.vehicle.specifications.isAutomaticTransmission ? "automatic" : "manual",
    source: "api",
    sourceUrl: "https://api",
    offerId: item.offerId,
    sipp: item.vehicle.sipp
  }));
  const expectedRawDeduped = referenceDedupeOffers(rawNormalized.map((item) => ({ ...item })));
  assert.equal(
    JSON.stringify(dedupeOffers(rawNormalized.map((item) => ({ ...item })))),
    JSON.stringify(expectedRawDeduped)
  );

  const extracted = extractOffersFromSearchApiPayload({ data: { offers: rawOffers } }, "Warsaw Chopin Airport (WAW)", "https://api");
  assert.equal(JSON.stringify(extracted), JSON.stringify(expectedRawDeduped));

  const scraper = new DiscoverCarsScraper({
    pickupDate: "2026-12-28",
    pickupTime: "11:00",
    dropoffDate: "2027-01-02",
    dropoffTime: "11:00",
    currency: "PLN",
    transmissionFilter: "automatic",
    maxProvidersPerLocation: 30
  });
  const outcome = scraper.buildApiOutcome({ data: { offers: rawOffers } }, "Warsaw Chopin Airport (WAW)", "https://api");
  assert.equal(outcome.ok, true);
  assert.equal(
    JSON.stringify(outcome.offerViews),
    JSON.stringify(scraper.buildOfferViews(extracted, "Warsaw Chopin Airport (WAW)"))
  );

  // Standard payload without mutated match keys takes the idempotent single-dedupe fast path
  const uniqueIdOffers = rawOffers.map((item, idx) => ({ ...item, offerId: `unique-${idx}` }));
  const extractedUnique = extractOffersFromSearchApiPayload({ data: { offers: uniqueIdOffers } }, "Warsaw Chopin Airport (WAW)", "https://api");
  const uniqueOutcome = scraper.buildApiOutcome({ data: { offers: uniqueIdOffers } }, "Warsaw Chopin Airport (WAW)", "https://api");
  assert.equal(uniqueOutcome.ok, true);
  assert.equal(uniqueOutcome.offerViews.all.length, extractedUnique.length);
  assert.equal(
    JSON.stringify(uniqueOutcome.offerViews),
    JSON.stringify(scraper.buildOfferViews(extractedUnique, "Warsaw Chopin Airport (WAW)"))
  );
});

runTest("normalizeWhitespace and normalizeTransmission fast-paths preserve Unicode and edge-case parity", () => {
  const wsInputs = [
    "",
    "clean",
    "Warsaw Chopin Airport (WAW)",
    "  leading",
    "trailing  ",
    "double  space",
    "tab\there",
    "line\nbreak",
    "nbsp\u00a0here",
    "narrow\u202fnbsp",
    "thin\u2009space",
    "\ufeffbom",
    null,
    undefined,
    12345
  ];
  for (const input of wsInputs) {
    const expected = String(input ?? "").replace(/\s+/g, " ").trim();
    assert.equal(normalizeWhitespace(input), expected, `normalizeWhitespace mismatch for ${JSON.stringify(input)}`);
  }

  assert.equal(normalizeTransmission("automatic"), "automatic");
  assert.equal(normalizeTransmission("manual"), "manual");
  assert.equal(normalizeTransmission("AUTOMATIC"), "automatic");
  assert.equal(normalizeTransmission("Automatyczna"), "automatic");
  assert.equal(normalizeTransmission("Ręczna"), "manual");
  assert.equal(normalizeTransmission(""), "");
  assert.equal(normalizeTransmission(null), "");
});

runTest("isOwnMmOffer handles undefined and custom mmStationByLocation without throwing", () => {
  const scraper = new DiscoverCarsScraper({
    pickupDate: "2026-12-28",
    dropoffDate: "2027-01-02"
  });
  scraper.config.mmStationByLocation = undefined;
  assert.equal(scraper.isOwnMmOffer({ provider: "MM Cars Rental", pickupStation: "Any Station" }, "Warsaw"), true);
  scraper.config.mmStationByLocation = { "Kraków Downtown": "krakow centrum" };
  assert.equal(scraper.isOwnMmOffer({ provider: "MM Cars Rental", pickupStation: "Kraków  Centrum" }, "kraków downtown"), true);
  assert.equal(scraper.isOwnMmOffer({ provider: "MM Cars Rental", pickupStation: "Warsaw Downtown" }, "kraków downtown"), false);
});

runTest("requiring scraper and non-browser CLI modules does not eagerly load playwright", () => {
  const probeScript = `
    const path = require("node:path");
    const root = process.argv[1];
    const { DiscoverCarsScraper } = require(path.join(root, "src/discovercars/scraper.js"));
    require(path.join(root, "src/recommendationDomShards.js"));
    require(path.join(root, "src/recommendationWorkload.js"));
    require(path.join(root, "src/mergePricingRecommendations.js"));
    const scraper = new DiscoverCarsScraper({
      pickupDate: "2026-12-28",
      pickupTime: "11:00",
      dropoffDate: "2027-01-02",
      dropoffTime: "11:00",
      currency: "PLN",
      transmissionFilter: "automatic"
    });
    const out = scraper.buildApiOutcome({
      data: {
        offers: [{
          offerId: "probe-1",
          supplier: { name: "Alamo", rating: { score: 8.5 } },
          price: { raw: 200, currency: "PLN" },
          location: { name: "Warsaw Chopin Airport (WAW)" },
          vehicle: { carName: "Toyota Corolla", sipp: "CDAR", specifications: { isAutomaticTransmission: 1 } },
          pickupClosingInfo: { pickupDatetime: "2026-12-28T11:00:00", dropoffDatetime: "2027-01-02T11:00:00" }
        }]
      }
    }, "Warsaw Chopin Airport (WAW)", "api");
    const loadedPlaywright = Object.keys(require.cache).some((entry) =>
      entry.includes(path.sep + "node_modules" + path.sep + "playwright")
    );
    console.log(JSON.stringify({ ok: out.ok, loadedPlaywright }));
  `;
  const probe = spawnSync(process.execPath, ["-e", probeScript, path.resolve(__dirname, "..")], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.deepEqual(JSON.parse(probe.stdout.trim()), { ok: true, loadedPlaywright: false });
});

async function runAsyncTests() {
  await runLocationResolutionTests();
  const originalScraperRun = DiscoverCarsScraper.prototype.run;
  let expiredBudgetScrapeCalls = 0;
  DiscoverCarsScraper.prototype.run = async function runExpiredBudgetProbe() {
    expiredBudgetScrapeCalls += 1;
    throw new Error("DOM scrape should not start after the verification budget expires");
  };
  try {
    const expiredBudgetOutput = await verifyActiveRecommendations({
      decisions: [{
        action: "increase",
        location: "Warsaw Train Station",
        start_date: "2026-08-22",
        rental_days: 2,
        source_validation_status: "api_unverified",
        suggested_rate_pln_day: 100
      }],
      recommendations: []
    }, {
      concurrency: 2,
      maxDurationMs: 0,
      speedMode: "fast",
      timeoutMs: 1,
      workDir: os.tmpdir()
    });
    assert.equal(expiredBudgetScrapeCalls, 0);
    assert.equal(expiredBudgetOutput.recommendations.length, 0);
    assert.equal(expiredBudgetOutput.decisions[0].action, "hold");
    assert.equal(expiredBudgetOutput.decisions[0].dom_verification_status, "dom_verification_budget_exhausted");
    assert.equal(expiredBudgetOutput.dom_verification.budget_exhausted_count, 1);
    assert.equal(expiredBudgetOutput.dom_verification.budget_exhausted, true);
    console.log("PASS DOM recommendation verification blocks unchecked changes when its time budget expires");
  } finally {
    DiscoverCarsScraper.prototype.run = originalScraperRun;
  }

  const checkpointWrites = [];
  const checkpointController = createCheckpointController({
    enabled: true,
    checkpointPath: path.join(os.tmpdir(), `discovercars-checkpoint-${process.pid}.json`),
    runSignature: "checkpoint-batch-test",
    cli: { resetState: false, locations: ["Warsaw"] },
    scenarios: [],
    maxPendingCompletions: 3,
    maxWriteDelayMs: 60_000,
    writeState: (_filePath, state) => {
      checkpointWrites.push(JSON.parse(JSON.stringify(state)));
    }
  });
  const completedPayload = (scenarioId) => ({
    scenario_id: scenarioId,
    results: [{ location: "Warsaw" }],
    errors: [],
    top_3_by_location: { Warsaw: [{ total_price: 100 }] }
  });

  await checkpointController.markScenarioCompleted(completedPayload("scenario-1"));
  assert.equal(checkpointWrites.length, 1);
  await checkpointController.markScenarioCompleted(completedPayload("scenario-2"));
  await checkpointController.markScenarioCompleted(completedPayload("scenario-3"));
  assert.equal(checkpointWrites.length, 1);
  await checkpointController.markScenarioCompleted(completedPayload("scenario-4"));
  assert.equal(checkpointWrites.length, 2);
  assert.equal(checkpointWrites.at(-1).completed_count, 4);
  await checkpointController.markScenarioCompleted(completedPayload("scenario-5"));
  await checkpointController.flush();
  assert.equal(checkpointWrites.length, 3);
  assert.equal(checkpointWrites.at(-1).completed_count, 5);
  console.log("PASS checkpoint batches writes and flushes pending scenarios");

  let checkpointWriteAttempts = 0;
  const retriedCheckpointWrites = [];
  const retryingCheckpointController = createCheckpointController({
    enabled: true,
    checkpointPath: path.join(os.tmpdir(), `discovercars-checkpoint-retry-${process.pid}.json`),
    runSignature: "checkpoint-retry-test",
    cli: { resetState: false, locations: ["Warsaw"] },
    scenarios: [],
    maxPendingCompletions: 10,
    maxWriteDelayMs: 5,
    writeState: async (_filePath, state) => {
      checkpointWriteAttempts += 1;
      if (checkpointWriteAttempts === 2) {
        throw new Error("simulated checkpoint failure");
      }
      retriedCheckpointWrites.push(JSON.parse(JSON.stringify(state)));
    }
  });
  await retryingCheckpointController.markScenarioCompleted(completedPayload("retry-1"));
  await retryingCheckpointController.markScenarioCompleted(completedPayload("retry-2"));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(checkpointWriteAttempts, 2);
  await retryingCheckpointController.flush();
  assert.equal(checkpointWriteAttempts, 3);
  assert.equal(retriedCheckpointWrites.at(-1).completed_count, 2);
  console.log("PASS checkpoint flush retries a failed background write");

  const failingCheckpointController = createCheckpointController({
    enabled: true,
    checkpointPath: path.join(os.tmpdir(), `discovercars-checkpoint-failure-${process.pid}.json`),
    runSignature: "checkpoint-failure-test",
    cli: { resetState: false, locations: ["Warsaw"] },
    scenarios: [],
    writeState: async () => {
      throw new Error("persistent checkpoint failure");
    }
  });
  await assert.rejects(
    failingCheckpointController.markScenarioCompleted(completedPayload("failure-1")),
    /persistent checkpoint failure/
  );
  await assert.rejects(failingCheckpointController.flush(), /persistent checkpoint failure/);
  console.log("PASS checkpoint flush surfaces a persistent write failure");

  const watchdogDir = fs.mkdtempSync(path.join(os.tmpdir(), "discovercars-watchdog-"));
  const watchdogLog = path.join(watchdogDir, "run.log");
  try {
    await assert.rejects(
      runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        cwd: process.cwd(),
        logPath: watchdogLog,
        label: "stalled-test",
        stallTimeoutMs: 100,
        progressCheckIntervalMs: 25
      }),
      /made no progress/
    );
    assert.match(fs.readFileSync(watchdogLog, "utf8"), /terminating process tree/);
    console.log("PASS chunk watchdog terminates a stalled child process");
  } finally {
    fs.rmSync(watchdogDir, { recursive: true, force: true });
  }

  let launchCount = 0;
  let closeCount = 0;
  const fakeBrowser = {
    isConnected: () => true,
    close: async () => {
      closeCount += 1;
    }
  };
  const provider = createSharedBrowserProvider(async () => {
    launchCount += 1;
    return fakeBrowser;
  });

  const [first, second] = await Promise.all([
    provider.getBrowser({ headless: true }),
    provider.getBrowser({ headless: true })
  ]);
  assert.equal(first, fakeBrowser);
  assert.equal(second, fakeBrowser);
  assert.equal(launchCount, 1);
  await provider.close();
  assert.equal(closeCount, 1);
  console.log("PASS shared browser provider reuses and closes one browser");

  let reconnectLaunchCount = 0;
  let reconnectedCloseCount = 0;
  const disconnectedBrowser = { isConnected: () => false, close: async () => {} };
  const reconnectedBrowser = {
    isConnected: () => true,
    close: async () => {
      reconnectedCloseCount += 1;
    }
  };
  const reconnectingProvider = createSharedBrowserProvider(async () => {
    reconnectLaunchCount += 1;
    return reconnectLaunchCount === 1 ? disconnectedBrowser : reconnectedBrowser;
  });
  const reconnected = await Promise.all(Array.from({ length: 4 }, () => reconnectingProvider.getBrowser()));
  assert.equal(reconnectLaunchCount, 2);
  assert.ok(reconnected.every((browser) => browser === reconnectedBrowser));
  await reconnectingProvider.close();
  assert.equal(reconnectedCloseCount, 1);
  console.log("PASS shared browser provider serializes concurrent reconnects");

  let networkIdleCalls = 0;
  const visibleSignal = {
    first: () => visibleSignal,
    waitFor: async () => {},
    isVisible: async () => true
  };
  const quickPage = {
    getByText: () => visibleSignal,
    locator: () => visibleSignal,
    waitForLoadState: async (state) => {
      if (state === "networkidle") networkIdleCalls += 1;
    },
    waitForTimeout: async () => {}
  };
  const quickScraper = new DiscoverCarsScraper({ timeoutMs: 1000, speedMode: "fast" });
  await quickScraper.waitForResults(quickPage, {
    collector: { waitForOffers: async () => true },
    quickSignalTimeoutMs: 5
  });
  assert.equal(networkIdleCalls, 0);
  console.log("PASS ready DOM signal skips networkidle wait");

  let fallbackNetworkIdleCalls = 0;
  const hiddenSignal = {
    first: () => hiddenSignal,
    waitFor: async () => {
      throw new Error("not visible");
    },
    isVisible: async () => false
  };
  const fallbackPage = {
    getByText: () => hiddenSignal,
    locator: () => hiddenSignal,
    waitForLoadState: async (state) => {
      if (state === "networkidle") fallbackNetworkIdleCalls += 1;
    },
    waitForTimeout: async () => {}
  };
  await quickScraper.waitForResults(fallbackPage, {
    collector: { waitForOffers: async () => false },
    quickSignalTimeoutMs: 1
  });
  assert.equal(fallbackNetworkIdleCalls, 1);
  console.log("PASS missing quick DOM signal preserves networkidle fallback");
}

Promise.all([runAsyncTests(), testWatchdogKeepsProgressingChild()]).then(() => {
  if (!process.exitCode) {
    console.log("All DiscoverCars tests passed.");
  }
}).catch((error) => {
  console.error("FAIL DiscoverCars async tests");
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
