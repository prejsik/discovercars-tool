const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
let _chromium = null;
function getChromium() {
  if (!_chromium) {
    _chromium = require("playwright").chromium;
  }
  return _chromium;
}
const {
  buildMmStationsByLocation,
  buildPinnedLocationIds,
  loadLocationRegistry,
  normalizeStationName,
  selectLocationCandidates
} = require("../locationRegistry");
const DEFAULT_LOCATION_REGISTRY = loadLocationRegistry();
const DEFAULT_PINNED_LOCATION_IDS = buildPinnedLocationIds(DEFAULT_LOCATION_REGISTRY);
const DEFAULT_MM_STATIONS = buildMmStationsByLocation(DEFAULT_LOCATION_REGISTRY);
const {
  ensureDir,
  formatMoney,
  normalizeWhitespace,
  parseDate,
  parseMoney,
  safeFilePart,
  toAccessibleDateLabels,
  writeTextFile
} = require("./utils");
const {
  filterOffersByTransmission,
  findTransmissionInCandidate,
  normalizeTransmission,
  normalizeTransmissionFilter
} = require("../extractors");
const DEFAULT_CITY_LOCATION_NAMES = new Set(DEFAULT_LOCATION_REGISTRY.locations.map(
  (location) => normalizeWhitespace(location.city).toLowerCase()));

const COOKIE_BUTTON_PATTERNS = [
  /accept all/i,
  /accept/i,
  /allow all/i,
  /agree/i,
  /got it/i,
  /continue/i,
  /understand/i
];

const SEARCH_BUTTON_PATTERNS = [/search now/i, /^search$/i, /show cars/i, /find cars/i];
const PICKUP_VALIDATION_ERROR_PATTERN = /pick-?up location/i;
const DEFAULT_API_DOM_SANITY_RATE = 0.05;
const DEFAULT_API_DOM_DRIFT_MIN_COMPARISONS = 20;
const DEFAULT_API_DOM_MEDIUM_DRIFT_RATE = 0.1;
const DEFAULT_API_DOM_HIGH_DRIFT_RATE = 0.25;
const DEFAULT_API_DOM_MEDIUM_SAMPLE_RATE = 0.1;
const DEFAULT_API_DOM_HIGH_SAMPLE_RATE = 0.2;
const DEFAULT_API_DOM_MAX_VALIDATIONS_PER_LOCATION = 50;
const DEFAULT_API_TIMEOUT_MS = 20_000;
const SHARED_LOCATION_CANDIDATE_CACHE = new Map();
const SHARED_API_DOM_DRIFT_STATE = {
  by_location: {}
};

function buildMmStationLookupMap(stations) {
  const map = new Map();
  for (const [label, station] of Object.entries(stations || {})) {
    const key = normalizeWhitespace(label).toLowerCase();
    if (!map.has(key)) {
      map.set(key, station);
    }
  }
  return map;
}

const DEFAULT_MM_STATION_MAP = buildMmStationLookupMap(DEFAULT_MM_STATIONS);
const IDEMPOTENT_DEDUPED_OFFERS = new WeakSet();

function createSharedBrowserProvider(launchBrowser = (options) => getChromium().launch(options)) {
  let browserPromise = null;
  const provider = {
    async getBrowser(launchOptions = {}) {
      if (!browserPromise) {
        browserPromise = Promise.resolve()
          .then(() => launchBrowser(launchOptions))
          .catch((error) => {
            browserPromise = null;
            throw error;
          });
      }

      const currentPromise = browserPromise;
      const browser = await currentPromise;
      if (typeof browser.isConnected === "function" && !browser.isConnected()) {
        if (browserPromise === currentPromise) {
          browserPromise = null;
        }
        return await provider.getBrowser(launchOptions);
      }
      return browser;
    },
    async close() {
      const current = browserPromise;
      browserPromise = null;
      if (!current) {
        return;
      }
      const browser = await current.catch(() => null);
      if (browser) {
        await browser.close();
      }
    }
  };
  return provider;
}

function clampPositiveInteger(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  return Math.max(min, Math.min(max, parsed));
}

function normalizeSpeedMode(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "fast" || normalized === "turbo") {
    return normalized;
  }
  return "safe";
}

function createDomEvidence() {
  return {
    automatic_filter_confirmed: false,
    price_sort_confirmed: false,
    ranking_complete: false,
    listing_complete: false,
    expected_offer_count: null,
    observed_offer_count: 0,
    read_pass_count: 0
  };
}

async function withinDomDeadline(operation, deadline) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error("Rendered DOM read deadline exhausted.");
          error.code = "DOM_READ_TIMEOUT";
          reject(error);
        }, Math.max(0, deadline - Date.now()));
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class DiscoverCarsScraper {
  constructor(config) {
    this.config = {
      ...config,
      pinnedLocationIds: config.pinnedLocationIds || DEFAULT_PINNED_LOCATION_IDS,
      mmStationByLocation: config.mmStationByLocation || DEFAULT_MM_STATIONS
    };
    this.locationCandidateCache = config.locationCandidateCache || SHARED_LOCATION_CANDIDATE_CACHE;
    this.pickupLocationSelections = new WeakMap();
    this.apiDomDriftState = config.apiDomDriftState || SHARED_API_DOM_DRIFT_STATE;
    this.apiDomTelemetry = {
      api_attempt_count: 0,
      api_success_count: 0,
      api_failure_count: 0,
      dom_validation_count: 0,
      dom_success_count: 0,
      dom_failure_count: 0,
      comparison_count: 0,
      drift_count: 0,
      browser_preferred_count: 0,
      fallback_count: 0,
      quick_result_signal_count: 0,
      full_result_wait_count: 0,
      adaptive_validation_triggered: false,
      reason_counts: {},
      by_location: {}
    };
  }

  async run() {
    ensureDir(this.config.artifactsDir);
    const sharedBrowserProvider = this.config.browserProvider || null;
    let ownedBrowserPromise = null;
    const getBrowser = async () => {
      if (sharedBrowserProvider) {
        return await sharedBrowserProvider.getBrowser(this.resolveLaunchOptions());
      }
      if (!ownedBrowserPromise) {
        ownedBrowserPromise = getChromium().launch(this.resolveLaunchOptions());
      }
      return await ownedBrowserPromise;
    };

    const results = [];
    const failures = [];
    const offerViewsByLocation = {};
    const sourceValidationByLocation = {};
    const domEvidenceByLocation = {};
    const recommendedRankingByLocation = {};
    const locations = Array.isArray(this.config.locations) ? [...this.config.locations] : [];
    const workerCount = clampPositiveInteger(this.config.locationConcurrency, 1, 1, 6);
    const boundedWorkers = Math.max(1, Math.min(workerCount, locations.length || 1));
    const outcomes = new Array(locations.length);

    try {
      let nextIndex = 0;
      const workers = Array.from({ length: boundedWorkers }, async () => {
        while (true) {
          const currentIndex = nextIndex;
          nextIndex += 1;
          if (currentIndex >= locations.length) {
            return;
          }

          const location = locations[currentIndex];
          outcomes[currentIndex] = await this.runSingleLocation(location, getBrowser);
          this.config.onLocationCompleted?.({ location, ok: outcomes[currentIndex]?.ok === true });
        }
      });

      await Promise.all(workers);

      for (let index = 0; index < locations.length; index += 1) {
        const location = locations[index];
        const outcome = outcomes[index];
        domEvidenceByLocation[location] = outcome?.domEvidence || createDomEvidence();
        if (this.isRecommendedRankingRequested(location)) {
          if (outcome?.recommendedRanking) {
            recommendedRankingByLocation[location] = outcome.recommendedRanking;
          } else if (!outcome?.recommendedRankingSkipped) {
            recommendedRankingByLocation[location] = {
              status: "failed",
              reason: outcome?.error?.message || "recommended_observation_missing"
            };
          }
        }
        if (!outcome) {
          failures.push({ location, error: "Unknown scraper failure." });
          console.log(`ERR ${location} -> Unknown scraper failure.`);
          continue;
        }

        if (outcome.ok) {
          results.push(...outcome.results);
          offerViewsByLocation[location] = outcome.offerViews || null;
          sourceValidationByLocation[location] = outcome.sourceValidation || { status: "api_unverified", reasons: [] };
          console.log(
            `OK  ${location} -> ${outcome.cheapest.provider} -> ${formatMoney(outcome.cheapest.totalPrice, outcome.cheapest.currency)}`
          );
          continue;
        }

        failures.push({ location, error: outcome.error.message });
        console.log(`ERR ${location} -> ${outcome.error.message}`);
      }
    } finally {
      if (ownedBrowserPromise) {
        await (await ownedBrowserPromise).close();
      }
    }

    for (const requestedLocation of this.getRecommendedRankingLocations()) {
      const wasScraped = locations.some((location) => normalizeWhitespace(location).toLowerCase()
        === normalizeWhitespace(requestedLocation).toLowerCase());
      if (!wasScraped) {
        recommendedRankingByLocation[requestedLocation] = {
          status: "failed",
          reason: "location_not_scraped"
        };
      }
    }

    return {
      results,
      failures,
      offerViewsByLocation,
      sourceValidationByLocation,
      domEvidenceByLocation,
      recommendedRankingByLocation,
      telemetry: this.buildApiDomTelemetrySummary()
    };
  }

  getRecommendedRankingLocations() {
    if (!Array.isArray(this.config.recommendedRankingLocations)) {
      return [];
    }
    return [...new Set(this.config.recommendedRankingLocations
      .map((location) => typeof location === "string" ? normalizeWhitespace(location) : "")
      .filter(Boolean))];
  }

  isRecommendedRankingRequested(location) {
    const normalizedLocation = normalizeWhitespace(location).toLowerCase();
    return Boolean(normalizedLocation) && this.getRecommendedRankingLocations()
      .some((requested) => requested.toLowerCase() === normalizedLocation);
  }

  resolveLaunchOptions() {
    const executablePath = firstExistingPath([
      this.config.browserExecutablePath,
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
    ]);

    const options = {
      headless: this.config.headless
    };

    if (executablePath) {
      options.executablePath = executablePath;
    }

    return options;
  }

  async runSingleLocation(location, getBrowser) {
    if (this.isRecommendedRankingRequested(location)) {
      const browser = await getBrowser();
      return await this.runSingleLocationWithBrowser(browser, location);
    }

    if (this.isApiFirstEnabled()) {
      let apiOutcome = null;
      this.apiDomTelemetry.api_attempt_count += 1;
      try {
        apiOutcome = await this.runSingleLocationViaApi(location);
        this.apiDomTelemetry.api_success_count += 1;
        if (!this.shouldValidateApiOutcome(location, apiOutcome.results)) {
          return { ...apiOutcome, domEvidence: createDomEvidence(), sourceValidation: { status: "api_unverified", reasons: [] } };
        }
      } catch (apiError) {
        this.apiDomTelemetry.api_failure_count += 1;
        apiOutcome = {
          ok: false,
          error: apiError instanceof Error ? apiError : new Error(String(apiError))
        };
      }

      const browser = await getBrowser();
      this.apiDomTelemetry.dom_validation_count += 1;
      this.recordDomValidation(location);
      const requiredProviders = apiOutcome.ok
        ? selectBestOffersByProvider(this.filterOffersByConfiguredTransmission(apiOutcome.offerViews?.all || apiOutcome.results),
          location, 3, ["MM Cars Rental"]).map((offer) => offer.provider)
        : [];
      const browserOutcome = await this.runSingleLocationWithBrowser(browser, location, { domOnly: true, requiredProviders });
      if (browserOutcome.ok) {
        this.apiDomTelemetry.dom_success_count += 1;
      } else {
        this.apiDomTelemetry.dom_failure_count += 1;
      }
      if (!apiOutcome.ok) {
        if (browserOutcome.ok) {
          this.apiDomTelemetry.fallback_count += 1;
          return { ...browserOutcome, sourceValidation: {
            status: browserOutcome.sourceValidation?.status === "dom_only" ? "dom_fallback" : "dom_incomplete",
            reasons: [...(browserOutcome.sourceValidation?.reasons || []), "api_failure"]
          } };
        }
        return browserOutcome;
      }
      if (browserOutcome.ok) {
        const comparison = this.compareApiAndBrowserOutcomes(
          this.filterOffersByConfiguredTransmission(apiOutcome.offerViews?.all || apiOutcome.results),
          this.filterOffersByConfiguredTransmission(browserOutcome.offerViews?.all || browserOutcome.results)
        );
        if (!browserOutcome.domEvidence?.ranking_complete) {
          comparison.confirmed = false;
          comparison.complete = false;
          comparison.reasons.push("dom_ranking_incomplete");
        }
        this.recordApiDomComparison(location, comparison);
        if (comparison.preferBrowser) {
          this.apiDomTelemetry.browser_preferred_count += 1;
          return { ...browserOutcome, offerViews: {
            ...browserOutcome.offerViews,
            all: apiOutcome.offerViews?.all || browserOutcome.offerViews?.all
          }, sourceValidation: {
            status: comparison.complete ? "api_dom_conflict_dom_used" : "api_dom_incomplete_dom_used", reasons: comparison.reasons
          } };
        }
        return {
          ...apiOutcome,
          domEvidence: browserOutcome.domEvidence,
          sourceValidation: {
            status: comparison.confirmed ? "dom_confirmed" : "api_dom_conflict_api_used",
            reasons: comparison.reasons
          }
        };
      }
      return { ...apiOutcome, domEvidence: browserOutcome.domEvidence, sourceValidation: { status: "dom_validation_failed_api_used", reasons: ["dom_failure"] } };
    }

    const browser = await getBrowser();
    const outcome = await this.runSingleLocationWithBrowser(browser, location);
    return outcome;
  }

  async runSingleLocationWithBrowser(browser, location, options = {}) {
    const domOnly = this.isPriceTop1RankingGoal() || this.config.domOnly === true || options.domOnly === true;
    const captureRecommendedRanking = this.isRecommendedRankingRequested(location);
    const requiredProviders = options.requiredProviders || this.config.requiredDomProvidersByLocation?.[location] || [];
    const domEvidence = createDomEvidence();
    const readOptions = { domOnly, requiredProviders, domEvidence, domReadBudget: {} };
    let context = null;
    let page = null;

    try {
      context = await browser.newContext({
        viewport: { width: 1440, height: clampPositiveInteger(this.config.viewportHeight, 1200, 600, 6000) },
        locale: "en-US"
      });
      await this.configureContext(context);

      page = await context.newPage();
      page.setDefaultTimeout(this.config.timeoutMs);
      page.setDefaultNavigationTimeout(this.config.timeoutMs);

      const responseCollector = this.createResponseCollector();
      if (!domOnly) {
        page.on("response", async (response) => {
          await this.captureResponseOffers(responseCollector, response, location);
        });
      }

      let homepagePrepared = false;
      if (!this.isFastMode()) {
        await page.goto(this.config.baseUrl, { waitUntil: "domcontentloaded" });
        await this.acceptCookies(page);
        homepagePrepared = true;
      }

      let allOffers = await this.tryDirectSearchFlow(page, location, responseCollector, readOptions);
      let offers = this.filterOffersByConfiguredTransmission(allOffers);

      if (!offers.length) {
        const deadline = readOptions.domReadBudget.deadline;
        if (domOnly && deadline && Date.now() > deadline - 10_000) {
          throw new Error("Rendered DOM read deadline exhausted before the form fallback.");
        }
        if (!homepagePrepared) {
          await page.goto(this.config.baseUrl, { waitUntil: "domcontentloaded" });
          await this.acceptCookies(page);
          homepagePrepared = true;
        }

        await this.fillSearchForm(page, location);
        await this.submitSearch(page);
        await this.ensureConfiguredSearchPeriod(page, location, { domOnly, deadline });
        await this.waitForResults(page, { collector: domOnly ? null : responseCollector });
        const fallbackCollectorWaitMs = normalizeTransmissionFilter(this.config.transmissionFilter) ? 1000 : 20000;
        if (!domOnly) await this.waitForCollectorOffers(responseCollector, fallbackCollectorWaitMs);

        if (domOnly || normalizeTransmissionFilter(this.config.transmissionFilter)) {
          allOffers = await this.extractOffersFromDomWithScroll(page, location, readOptions);
          offers = this.filterOffersByConfiguredTransmission(allOffers);
          if (!offers.length && !domOnly) {
            allOffers = await this.extractOffersFromPageScripts(page, location);
            offers = this.filterOffersByConfiguredTransmission(allOffers);
          }
          if (!offers.length && !domOnly) {
            allOffers = responseCollector.getOffers();
            offers = this.filterOffersByConfiguredTransmission(allOffers);
          }
        } else {
          allOffers = responseCollector.getOffers();
          offers = this.filterOffersByConfiguredTransmission(allOffers);
          if (!offers.length) {
            allOffers = await this.extractOffersFromPageScripts(page, location);
            offers = this.filterOffersByConfiguredTransmission(allOffers);
          }
          if (!offers.length) {
            allOffers = await this.extractOffersFromDomWithScroll(page, location, readOptions);
            offers = this.filterOffersByConfiguredTransmission(allOffers);
          }
        }
      }
      if (domOnly) {
        allOffers = allOffers.filter((offer) => offer.source === "dom");
      }
      allOffers = this.dropForeignMmOffers(allOffers, location);
      offers = this.filterOffersByConfiguredTransmission(allOffers);
      if (!offers.length) {
        throw new Error("No automatic offers could be extracted from the results page.");
      }

      const priceOffers = [...offers];
      let shouldCaptureRecommendedRanking = captureRecommendedRanking;
      if (shouldCaptureRecommendedRanking && typeof this.config.recommendedRankingNeeded === "function") {
        try {
          const domPriceOffers = priceOffers.filter((offer) => offer.source === "dom").map((offer) => ({ ...offer }));
          shouldCaptureRecommendedRanking = this.config.recommendedRankingNeeded(location, domPriceOffers) !== false;
        } catch {
          shouldCaptureRecommendedRanking = true;
        }
      }
      const recommendedRanking = shouldCaptureRecommendedRanking
        ? await this.captureRecommendedRankingFromDom(page, location)
        : null;
      const locationOffers = selectBestOffersByProvider(
        priceOffers,
        location,
        this.config.maxProvidersPerLocation,
        ["MM Cars Rental"]
      );
      if (!locationOffers.length) {
        throw new Error("No valid offers with provider and price were extracted.");
      }

      const cheapest = locationOffers[0];
      const domProviders = new Set(filterOffersByTransmission(allOffers, "automatic").map((offer) => normalizeProviderForComparison(offer.provider)));
      const provenSmallListing = domEvidence.listing_complete && domEvidence.ranking_complete;
      const priceTop1Proven = this.isPriceTop1RankingGoal() && domEvidence.ranking_goal === "price_top1";
      const incompleteReasons = this.isPriceTop1RankingGoal()
        ? (priceTop1Proven ? [] : ["dom_price_top1_incomplete"])
        : domProviders.size < 3 && !provenSmallListing ? ["dom_top3_incomplete"] : [];
      if (!domEvidence.automatic_filter_confirmed) incompleteReasons.push("dom_automatic_filter_unconfirmed");
      if (!domEvidence.price_sort_confirmed) incompleteReasons.push("dom_price_sort_unconfirmed");
      if (!domEvidence.ranking_complete) incompleteReasons.push("dom_ranking_incomplete");
      if (priceOffers.some((offer) => !Number.isFinite(offer.totalPrice) || offer.totalPrice <= 0 || !offer.currency)) {
        incompleteReasons.push("invalid_offer_evidence");
      }
      if (new Set(priceOffers.map((offer) => normalizeCurrency(offer.currency))).size > 1) {
        incompleteReasons.push("mixed_currency_evidence");
      }
      if (!domEvidence.listing_complete && requiredProviders.some((provider) => !domProviders.has(normalizeProviderForComparison(provider)))) {
        incompleteReasons.push("dom_required_provider_missing");
      }
      return {
        ok: true,
        cheapest,
        results: locationOffers,
        domEvidence,
        ...(captureRecommendedRanking && shouldCaptureRecommendedRanking ? { recommendedRanking } : {}),
        ...(captureRecommendedRanking && !shouldCaptureRecommendedRanking ? { recommendedRankingSkipped: true } : {}),
        offerViews: this.buildOfferViews(allOffers, location),
        sourceValidation: allOffers.every((offer) => offer.source === "dom")
          ? { status: incompleteReasons.length ? "dom_incomplete" : "dom_only", reasons: incompleteReasons }
          : { status: "browser_unverified", reasons: ["non_dom_evidence"] }
      };
    } catch (error) {
      if (page && !readOptions.domReadBudget.abandoned) {
        await this.captureFailureArtifacts(page, location);
      }
      return { ok: false, error, domEvidence };
    } finally {
      if (context) {
        const closing = context.close().catch(() => {});
        if (readOptions.domReadBudget.abandoned) {
          await withinDomDeadline(closing, Date.now() + 1000).catch(() => {});
        } else {
          await closing;
        }
      }
    }
  }

  isApiFirstEnabled() {
    return !this.isPriceTop1RankingGoal() && this.config.apiFirst !== false && this.config.domOnly !== true;
  }

  isPriceTop1RankingGoal() {
    return this.config.domRankingGoal === "price_top1";
  }

  shouldValidateApiOutcome(location, offers) {
    const selectedOffers = Array.isArray(offers) ? offers : [];
    if (!selectedOffers.length) {
      return true;
    }
    const locationState = this.getLocationDriftState(location);
    const maxValidations = clampPositiveInteger(
      this.config.apiDomMaxValidationsPerLocation,
      DEFAULT_API_DOM_MAX_VALIDATIONS_PER_LOCATION,
      1,
      500
    );
    if (locationState.validation_count >= maxValidations) {
      return false;
    }
    const sanityRate = Math.max(
      this.getLocationValidationRate(location),
      selectedOffers.length < 3 ? DEFAULT_API_DOM_HIGH_SAMPLE_RATE : 0
    );
    if (sanityRate <= 0) {
      return false;
    }
    return deterministicSample(location, this.config.pickupDate, this.config.dropoffDate, sanityRate);
  }

  compareApiAndBrowserOutcomes(apiOffers, browserOffers) {
    const apiList = Array.isArray(apiOffers) ? apiOffers.filter(Boolean) : [];
    const browserList = Array.isArray(browserOffers) ? browserOffers.filter(Boolean) : [];
    const reasons = [];
    if (!apiList.length) reasons.push("api_empty");
    if (!browserList.length) reasons.push("dom_empty");
    const independentDom = browserList.every((offer) => offer.source === "dom");
    if (!independentDom) reasons.push("dom_evidence_not_independent");
    const selectedApi = this.filterOffersByConfiguredTransmission(apiList);
    const selectedDom = this.filterOffersByConfiguredTransmission(browserList);
    const validEvidence = [...selectedApi, ...selectedDom].every((offer) =>
      normalizeWhitespace(offer.provider) && Number.isFinite(offer.totalPrice) && offer.totalPrice > 0 && normalizeWhitespace(offer.currency)
      && normalizeTransmission(offer.transmission)
    );
    if (!validEvidence) reasons.push("invalid_offer_evidence");
    const currencies = new Set([...selectedApi, ...selectedDom].map((offer) => normalizeCurrency(offer.currency)));
    if (currencies.size > 1) reasons.push("mixed_currency_evidence");
    const rankProviders = (offers) => {
      const byProvider = new Map();
      for (const offer of offers) {
        const key = normalizeProviderForComparison(offer.provider);
        if (!byProvider.has(key) || offer.totalPrice < byProvider.get(key).totalPrice) byProvider.set(key, offer);
      }
      return [...byProvider.values()].sort((left, right) => left.totalPrice - right.totalPrice);
    };
    const apiSorted = rankProviders(selectedApi);
    const browserSorted = rankProviders(selectedDom);
    if (apiSorted.length < 3) reasons.push("api_top3_incomplete");
    if (browserSorted.length < 3) reasons.push("dom_top3_incomplete");
    const apiTop1 = apiSorted[0] || null;
    const browserTop1 = browserSorted[0] || null;
    const apiMm = apiSorted.find((offer) => isMmCarsRentalProvider(offer.provider)) || null;
    const browserMm = browserSorted.find((offer) => isMmCarsRentalProvider(offer.provider)) || null;
    const requiredApi = [...new Set([...apiSorted.slice(0, 3), ...(apiMm ? [apiMm] : [])])];
    const domByProvider = new Map(browserSorted.map((offer) => [normalizeProviderForComparison(offer.provider), offer]));
    const missingRequired = requiredApi.some((offer) => !domByProvider.has(normalizeProviderForComparison(offer.provider)));
    if (missingRequired) reasons.push("dom_required_provider_missing");
    const apiTop3 = new Set(apiSorted.slice(0, 3).map((offer) => normalizeProviderForComparison(offer.provider)));
    const domTop3 = new Set(browserSorted.slice(0, 3).map((offer) => normalizeProviderForComparison(offer.provider)));
    if (apiTop3.size !== domTop3.size || [...apiTop3].some((provider) => !domTop3.has(provider))) {
      reasons.push("top3_provider_mismatch");
    }
    let preferBrowser = false;

    if (Boolean(apiMm) !== Boolean(browserMm)) {
      reasons.push(apiMm ? "mm_missing_in_dom" : "mm_missing_in_api");
      preferBrowser = !apiMm && Boolean(browserMm);
    }
    if (apiTop1 && browserTop1 && normalizeProviderForComparison(apiTop1.provider) !== normalizeProviderForComparison(browserTop1.provider)) {
      reasons.push("top1_provider_mismatch");
      preferBrowser ||= browserSorted.length >= 3;
    }

    const compareMatchedPrice = (apiOffer, browserOffer, label, absoluteTolerance, percentTolerance) => {
      if (!apiOffer || !browserOffer) return;
      if (normalizeProviderForComparison(apiOffer.provider) !== normalizeProviderForComparison(browserOffer.provider)) return;
      if (String(apiOffer.currency || "").toUpperCase() !== String(browserOffer.currency || "").toUpperCase()) {
        reasons.push(`${label}_currency_mismatch`);
        preferBrowser = true;
        return;
      }
      if (normalizeTransmission(apiOffer.transmission) !== normalizeTransmission(browserOffer.transmission)) {
        reasons.push(`${label}_transmission_mismatch`);
        return;
      }
      const days = Math.max(1, Number(this.config.rentalDays) || daysBetweenIso(this.config.pickupDate, this.config.dropoffDate));
      const apiDaily = Number(apiOffer.totalPrice) / days;
      const browserDaily = Number(browserOffer.totalPrice) / days;
      const tolerance = Math.max(absoluteTolerance, Math.abs(browserDaily) * percentTolerance);
      if (Number.isFinite(apiDaily) && Number.isFinite(browserDaily) && Math.abs(apiDaily - browserDaily) > tolerance) {
        reasons.push(`${label}_price_mismatch`);
        preferBrowser = true;
      }
    };

    compareMatchedPrice(apiTop1, browserTop1, "top1", 5, 0.05);
    compareMatchedPrice(apiMm, browserMm, "mm", 3, 0.03);
    for (const apiOffer of requiredApi) {
      compareMatchedPrice(apiOffer, domByProvider.get(normalizeProviderForComparison(apiOffer.provider)), "provider", 5, 0.05);
    }
    const complete = independentDom && validEvidence && currencies.size === 1 && apiSorted.length >= 3 && browserSorted.length >= 3 && !missingRequired;
    return { preferBrowser: preferBrowser && independentDom && validEvidence, complete, confirmed: reasons.length === 0, reasons: [...new Set(reasons)] };
  }

  getLocationDriftState(location) {
    if (!this.apiDomDriftState.by_location) this.apiDomDriftState.by_location = {};
    const key = normalizeWhitespace(location).toLowerCase();
    if (!this.apiDomDriftState.by_location[key]) {
      this.apiDomDriftState.by_location[key] = { comparison_count: 0, drift_count: 0, validation_count: 0, reason_counts: {} };
    }
    return this.apiDomDriftState.by_location[key];
  }

  getLocationValidationRate(location) {
    const state = this.getLocationDriftState(location);
    const baseRate = clampNumber(this.config.apiDomSanityRate, DEFAULT_API_DOM_SANITY_RATE, 0, 1);
    const minComparisons = clampPositiveInteger(this.config.apiDomDriftMinComparisons, DEFAULT_API_DOM_DRIFT_MIN_COMPARISONS, 1, 200);
    if (state.comparison_count < minComparisons) return baseRate;
    const driftRate = state.comparison_count ? state.drift_count / state.comparison_count : 0;
    if (driftRate >= DEFAULT_API_DOM_HIGH_DRIFT_RATE) {
      this.apiDomTelemetry.adaptive_validation_triggered = true;
      return Math.max(baseRate, DEFAULT_API_DOM_HIGH_SAMPLE_RATE);
    }
    if (driftRate >= DEFAULT_API_DOM_MEDIUM_DRIFT_RATE) {
      this.apiDomTelemetry.adaptive_validation_triggered = true;
      return Math.max(baseRate, DEFAULT_API_DOM_MEDIUM_SAMPLE_RATE);
    }
    return baseRate;
  }

  recordDomValidation(location) {
    const state = this.getLocationDriftState(location);
    state.validation_count += 1;
    const local = this.getLocalLocationTelemetry(location);
    local.validation_count += 1;
  }

  recordApiDomComparison(location, comparison) {
    const isDrift = Boolean(comparison?.reasons?.length);
    const state = this.getLocationDriftState(location);
    const local = this.getLocalLocationTelemetry(location);
    this.apiDomTelemetry.comparison_count += 1;
    state.comparison_count += 1;
    local.comparison_count += 1;
    if (isDrift) {
      this.apiDomTelemetry.drift_count += 1;
      state.drift_count += 1;
      local.drift_count += 1;
    }
    for (const reason of comparison?.reasons || []) {
      this.apiDomTelemetry.reason_counts[reason] = (this.apiDomTelemetry.reason_counts[reason] || 0) + 1;
      state.reason_counts[reason] = (state.reason_counts[reason] || 0) + 1;
      local.reason_counts[reason] = (local.reason_counts[reason] || 0) + 1;
    }
  }

  getLocalLocationTelemetry(location) {
    const key = normalizeWhitespace(location);
    if (!this.apiDomTelemetry.by_location[key]) {
      this.apiDomTelemetry.by_location[key] = { comparison_count: 0, drift_count: 0, validation_count: 0, reason_counts: {} };
    }
    return this.apiDomTelemetry.by_location[key];
  }

  buildApiDomTelemetrySummary() {
    const comparisons = this.apiDomTelemetry.comparison_count;
    const byLocation = {};
    for (const [location, state] of Object.entries(this.apiDomTelemetry.by_location || {})) {
      byLocation[location] = {
        ...state,
        drift_rate_percent: state.comparison_count ? Number((state.drift_count / state.comparison_count * 100).toFixed(2)) : 0,
        current_validation_rate: this.getLocationValidationRate(location)
      };
    }
    return {
      ...this.apiDomTelemetry,
      by_location: byLocation,
      configured_validation_rate: clampNumber(this.config.apiDomSanityRate, DEFAULT_API_DOM_SANITY_RATE, 0, 1),
      drift_rate_percent: comparisons
        ? Number((this.apiDomTelemetry.drift_count / comparisons * 100).toFixed(2))
        : 0
    };
  }

  async runSingleLocationViaApi(location) {
    const geoLocation = resolveGeoLocationOverride(location, this.config.geoLocationOverrides);
    if (geoLocation) {
      const search = await this.createGeoSearch(geoLocation);
      const payload = await fetchJson(
        search.apiUrl,
        this.getApiTimeoutMs(),
        this.config.currency
      );
      return this.buildApiOutcome(payload, location, search.apiUrl);
    }

    const candidates = await this.resolveLocationCandidatesViaApi(location);
    if (!candidates.length) {
      throw new Error("No location candidates found in DiscoverCars autocomplete API.");
    }

    const baseUrl = new URL(this.config.baseUrl);
    const directCandidateLimit = clampPositiveInteger(this.config.directCandidateLimit, 2, 1, 8);
    const uniqueCandidates = dedupeLocationCandidates(candidates).slice(0, directCandidateLimit);

    for (const candidate of uniqueCandidates) {
      const searchUrl = this.buildDirectSearchApiUrl(baseUrl.origin, candidate.placeID);
      const payload = await fetchJson(searchUrl, this.getApiTimeoutMs(), this.config.currency);
      try {
        return this.buildApiOutcome(payload, location, searchUrl);
      } catch {
        continue;
      }
    }

    throw new Error("No automatic offers extracted from DiscoverCars search API.");
  }

  buildApiOutcome(payload, location, sourceUrl) {
    if (!searchApiPayloadMatchesPeriod(payload, this.config)) {
      throw new Error("DiscoverCars search API returned offers for an unexpected rental period.");
    }

    const extractedOffers = extractOffersFromSearchApiPayload(payload, location, sourceUrl);
    const allApiOffers = this.dropForeignMmOffers(extractedOffers, location);
    const apiOffers = this.filterOffersByConfiguredTransmission(allApiOffers);
    const locationOffers = selectBestOffersByProvider(
      apiOffers,
      location,
      this.config.maxProvidersPerLocation,
      ["MM Cars Rental"]
    );
    if (!locationOffers.length) {
      throw new Error("No automatic offers extracted from DiscoverCars search API.");
    }
    return {
      ok: true,
      cheapest: locationOffers[0],
      results: locationOffers,
      offerViews: this.buildOfferViews(allApiOffers, location, {
        alreadyDeduped: IDEMPOTENT_DEDUPED_OFFERS.has(extractedOffers)
      })
    };
  }

  // An MM offer counts for a location only at its configured pickup point; other MM points are neither MM nor competitors here.
  isOwnMmOffer(offer, location) {
    if (!isMmCarsRentalProvider(offer?.provider)) return false;
    // Location labels resolve case-insensitively, like pinned place IDs.
    const stations = this.config.mmStationByLocation;
    let stationMap;
    if (stations === DEFAULT_MM_STATIONS) {
      stationMap = DEFAULT_MM_STATION_MAP;
    } else {
      if (!this._mmStationMap || this._mmStationMapSource !== stations) {
        this._mmStationMapSource = stations;
        this._mmStationMap = buildMmStationLookupMap(stations);
      }
      stationMap = this._mmStationMap;
    }
    const expected = stationMap.get(normalizeWhitespace(location).toLowerCase());
    return !expected || normalizeStationName(offer.pickupStation) === expected;
  }

  dropForeignMmOffers(offers, location) {
    return (offers || []).filter((offer) => !isMmCarsRentalProvider(offer?.provider) || this.isOwnMmOffer(offer, location));
  }

  buildOfferViews(offers, location, options = {}) {
    const filtered = Array.isArray(offers) ? offers.filter(Boolean) : [];
    const allOffers = options.alreadyDeduped ? filtered : dedupeOffers(filtered);
    const automaticOffers = filterOffersByTransmission(allOffers, "automatic");
    return {
      automatic: automaticOffers,
      all: allOffers,
      location
    };
  }

  getApiTimeoutMs() {
    const pageTimeoutMs = clampPositiveInteger(this.config.timeoutMs, 45_000, 5_000, 180_000);
    return clampPositiveInteger(
      this.config.apiTimeoutMs,
      Math.min(pageTimeoutMs, DEFAULT_API_TIMEOUT_MS),
      5_000,
      60_000
    );
  }

  async createGeoSearch(geoLocation) {
    const origin = new URL(this.config.baseUrl).origin;
    const createUrl = `${origin}/api/v2/search/create-search?`;
    const created = await fetchJson(
      createUrl,
      this.getApiTimeoutMs(),
      this.config.currency,
      2,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildGeoSearchPayload(this.config, geoLocation))
      }
    );
    const guid = normalizeWhitespace(created?.data?.guid);
    const sq = normalizeWhitespace(created?.data?.sq);
    if (!created?.success || !guid || !sq) {
      throw new Error("DiscoverCars geo search could not be created.");
    }

    return {
      apiUrl: `${origin}/api/v2/search/${guid}?sq=${encodeURIComponent(sq)}&searchVersion=2`,
      pageUrl: new URL(created.data.url || `/search/${guid}?sq=${encodeURIComponent(sq)}&searchVersion=2`, origin).toString()
    };
  }

  isFastMode() {
    return normalizeSpeedMode(this.config.speedMode) !== "safe";
  }

  async configureContext(context) {
    // Low traffic buckets stay outside the grouped-card A/B layout (ab791), which hides single offers behind "from" prices.
    await context.addCookies([{ name: "dch-traffic-bucket", value: String(this.config.trafficBucket ?? 10), url: this.config.baseUrl }])
      .catch(() => {});
    if (this.config.currency) {
      await context
        .addCookies([
          {
            name: "currency",
            value: this.config.currency,
            url: this.config.baseUrl
          }
        ])
        .catch(() => {});
    }

    if (!this.isFastMode()) {
      return;
    }

    await context.route("**/*", async (route) => {
      const resourceType = route.request().resourceType();
      const supplierLogo = /(?:supplier|partner|logo)/i.test(route.request().url());
      if ((resourceType === "image" && !supplierLogo) || resourceType === "font" || resourceType === "media") {
        await route.abort().catch(() => {});
        return;
      }

      await route.continue().catch(() => {});
    });
  }

  async tryDirectSearchFlow(page, location, collector, options = {}) {
    const domOnly = this.config.domOnly === true || options.domOnly === true;
    const geoLocation = resolveGeoLocationOverride(location, this.config.geoLocationOverrides);
    if (geoLocation) {
      const offers = await this.tryDirectGeoSearchFlow(page, location, collector, geoLocation, { ...options, domOnly });
      if (!offers.length) throw new Error(`No offers found for geo pick-up point "${location}".`);
      return offers;
    }

    const candidates = await this.resolveLocationCandidates(page, location);
    if (!candidates.length) {
      return [];
    }

    const baseUrl = new URL(this.config.baseUrl);
    const directCandidateLimit = clampPositiveInteger(this.config.directCandidateLimit, 2, 1, 8);
    const directOffersWaitMs = clampPositiveInteger(this.config.directOffersWaitMs, 6000, 1000, 20000);
    const uniqueCandidates = dedupeLocationCandidates(candidates).slice(0, directCandidateLimit);
    const transmissionFilter = normalizeTransmissionFilter(this.config.transmissionFilter);
    const collectorWaitMs = transmissionFilter ? Math.min(directOffersWaitMs, 1000) : directOffersWaitMs;

    for (const candidate of uniqueCandidates) {
      collector.clear();
      const searchUrl = this.buildDirectSearchUrl(baseUrl.origin, candidate.placeID);
      await page.goto(searchUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
      await this.waitForResults(page, { collector: domOnly ? null : collector });
      if (!domOnly) await this.waitForCollectorOffers(collector, collectorWaitMs);

      const domOffers = await this.extractOffersFromDomWithScroll(page, location, { ...options, domOnly });
      const pageScriptOffers = domOnly ? [] : await this.extractOffersFromPageScripts(page, location);
      const collectorOffers = domOnly ? [] : collector.getOffers();
      const offers = dedupeOffers(
        transmissionFilter
          ? [...domOffers, ...pageScriptOffers, ...collectorOffers]
          : [...collectorOffers, ...domOffers, ...pageScriptOffers]
      );
      const visibleFilteredOffers = this.filterOffersByConfiguredTransmission(domOffers);
      const filteredOffers = this.filterOffersByConfiguredTransmission(offers);
      if (filteredOffers.length) {
        if (transmissionFilter && !visibleFilteredOffers.length) {
          continue;
        }
        return offers;
      }
    }

    return [];
  }

  async tryDirectGeoSearchFlow(page, location, collector, geoLocation, options = {}) {
    const domOnly = this.config.domOnly === true || options.domOnly === true;
    collector.clear();
    const search = await this.createGeoSearch(geoLocation);
    await page.goto(search.pageUrl, { waitUntil: "domcontentloaded" });
    await this.waitForResults(page, { collector: domOnly ? null : collector });
    if (!domOnly) await this.waitForCollectorOffers(collector, 1000);

    const domOffers = await this.extractOffersFromDomWithScroll(page, location, { ...options, domOnly });
    const pageScriptOffers = domOnly ? [] : await this.extractOffersFromPageScripts(page, location);
    const collectorOffers = domOnly ? [] : collector.getOffers();
    const offers = dedupeOffers([...domOffers, ...pageScriptOffers, ...collectorOffers]);
    const visibleFilteredOffers = this.filterOffersByConfiguredTransmission(domOffers);
    const filteredOffers = this.filterOffersByConfiguredTransmission(offers);
    if (normalizeTransmissionFilter(this.config.transmissionFilter) && !visibleFilteredOffers.length) {
      return [];
    }
    return filteredOffers.length ? offers : [];
  }

  async resolveLocationCandidates(page, location) {
    const pinned = selectLocationCandidates(location, [], this.config.pinnedLocationIds);
    if (pinned.length) return pinned;
    const cacheKey = `${new URL(this.config.baseUrl).origin}|${normalizeWhitespace(location).toLowerCase()}`;
    if (this.locationCandidateCache.has(cacheKey)) {
      return selectLocationCandidates(location, this.locationCandidateCache.get(cacheKey));
    }

    const baseUrl = new URL(this.config.baseUrl);
    const endpoint = `${baseUrl.origin}/api/v2/autocomplete?location=${encodeURIComponent(location)}`;
    const response = await page.request.get(endpoint).catch(() => null);
    if (!response || !response.ok()) {
      return [];
    }

    const payload = await response.json().catch(() => null);
    const rawCandidates = Array.isArray(payload?.result) ? payload.result : [];

    const candidates = selectLocationCandidates(location, rawCandidates);
    this.locationCandidateCache.set(cacheKey, candidates);
    return [...candidates];
  }

  async resolveLocationCandidatesViaApi(location) {
    const pinned = selectLocationCandidates(location, [], this.config.pinnedLocationIds);
    if (pinned.length) return pinned;
    const cacheKey = `${new URL(this.config.baseUrl).origin}|${normalizeWhitespace(location).toLowerCase()}`;
    if (this.locationCandidateCache.has(cacheKey)) {
      return selectLocationCandidates(location, this.locationCandidateCache.get(cacheKey));
    }

    const baseUrl = new URL(this.config.baseUrl);
    const endpoint = `${baseUrl.origin}/api/v2/autocomplete?location=${encodeURIComponent(location)}`;
    const payload = await fetchJson(endpoint, this.config.timeoutMs, this.config.currency).catch(() => null);
    const rawCandidates = Array.isArray(payload?.result) ? payload.result : [];
    if (!rawCandidates.length) {
      return [];
    }

    const candidates = selectLocationCandidates(location, rawCandidates);
    this.locationCandidateCache.set(cacheKey, candidates);
    return [...candidates];
  }

  buildDirectSearchUrl(origin, placeId) {
    const sqPayload = {
      PickupLocationId: placeId,
      DropOffLocationId: placeId,
      PickupDateTime: `${this.config.pickupDate}T${this.config.pickupTime}:00`,
      DropOffDateTime: `${this.config.dropoffDate}T${this.config.dropoffTime}:00`,
      ResidenceCountry: normalizeCountryCode(this.config.residenceCountry) || "PL",
      DriverAge: Number.isFinite(this.config.driverAge) ? this.config.driverAge : 30,
      Hash: ""
    };

    const sq = encodeSqPayload(sqPayload);
    const guid = crypto.randomUUID();
    return `${origin}/search/${guid}?sq=${sq}`;
  }

  buildDirectSearchApiUrl(origin, placeId) {
    const sqPayload = {
      PickupLocationId: placeId,
      DropOffLocationId: placeId,
      PickupDateTime: `${this.config.pickupDate}T${this.config.pickupTime}:00`,
      DropOffDateTime: `${this.config.dropoffDate}T${this.config.dropoffTime}:00`,
      ResidenceCountry: normalizeCountryCode(this.config.residenceCountry) || "PL",
      DriverAge: Number.isFinite(this.config.driverAge) ? this.config.driverAge : 30,
      Hash: ""
    };

    const sq = encodeSqPayload(sqPayload);
    const guid = crypto.randomUUID();
    return `${origin}/api/v2/search/${guid}?sq=${sq}&searchVersion=2`;
  }

  createResponseCollector() {
    let offers = [];
    const waiters = new Set();

    const notifyWaiters = () => {
      if (!offers.length) {
        return;
      }
      for (const resolve of waiters) {
        resolve(true);
      }
      waiters.clear();
    };

    return {
      add: (entries) => {
        offers = dedupeOffers([...offers, ...entries]);
        notifyWaiters();
      },
      clear: () => {
        offers.length = 0;
      },
      getOffers: () => [...offers],
      waitForOffers: async (timeoutMs) => {
        if (offers.length) {
          return true;
        }
        return await new Promise((resolve) => {
          const finish = (value) => {
            clearTimeout(timer);
            waiters.delete(finish);
            resolve(value);
          };
          const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
          waiters.add(finish);
        });
      }
    };
  }

  async captureResponseOffers(collector, response, fallbackLocation) {
    const url = response.url();
    const headers = response.headers();
    const contentType = String(headers["content-type"] || "");

    if (!/discovercars/i.test(url)) {
      return;
    }
    if (!/json|javascript/i.test(contentType)) {
      return;
    }

    try {
      const payload = await response.json();
      if (/\/api\/v2\/search\//i.test(url) && !searchApiPayloadMatchesPeriod(payload, this.config)) {
        return;
      }
      const offers = this.extractOffersFromUnknownPayload(payload, fallbackLocation, url);
      if (offers.length) {
        collector.add(offers);
      }
    } catch {
      return;
    }
  }

  async acceptCookies(page, options = {}) {
    const selectors = [
      "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
      "#onetrust-accept-btn-handler",
      "button#onetrust-accept-btn-handler",
      "[data-testid='cookie-accept-all']"
    ];

    const deadline = Math.min(Date.now() + 15000, options.deadline ?? Infinity);
    const clickTimeout = () => Math.max(1, Math.min(3000, deadline - Date.now()));
    while (Date.now() < deadline) {
      for (const selector of selectors) {
        const locator = page.locator(selector).first();
        if (await locator.isVisible().catch(() => false)) {
          await locator.click({ timeout: clickTimeout(), force: true }).catch(() => {});
          await page.evaluate((cssSelector) => {
            const element = document.querySelector(cssSelector);
            if (element instanceof HTMLElement) {
              element.click();
            }
          }, selector).catch(() => {});
          await page.waitForTimeout(Math.min(800, Math.max(0, deadline - Date.now())));
          if (!(await this.cookieBannerLooksVisible(page))) {
            return;
          }
        }
      }

      for (const pattern of [
        /accept all cookies/i,
        ...COOKIE_BUTTON_PATTERNS
      ]) {
        const button = page.getByRole("button", { name: pattern }).first();
        if (await button.isVisible().catch(() => false)) {
          await button.click({ timeout: clickTimeout(), force: true }).catch(() => {});
          await page.evaluate(() => {
            const buttonElement = Array.from(document.querySelectorAll("button"))
              .find((element) => /accept all cookies|accept all|accept/i.test((element.textContent || "").trim()));
            if (buttonElement instanceof HTMLElement) {
              buttonElement.click();
            }
          }).catch(() => {});
          await page.waitForTimeout(Math.min(800, Math.max(0, deadline - Date.now())));
          if (!(await this.cookieBannerLooksVisible(page))) {
            return;
          }
        }
      }

      if (!(await this.cookieBannerLooksVisible(page))) {
        return;
      }

      await page.waitForTimeout(Math.min(500, Math.max(0, deadline - Date.now())));
    }
  }

  async cookieBannerLooksVisible(page) {
    const signals = [
      page.locator("#onetrust-banner-sdk").first(),
      page.getByText(/consent to cookies/i).first(),
      page.getByRole("button", { name: /accept all cookies/i }).first()
    ];

    for (const signal of signals) {
      if (await signal.isVisible().catch(() => false)) {
        return true;
      }
    }

    return false;
  }

  async fillSearchForm(page, location) {
    await this.setPickupLocation(page, location);
    await this.tryFillDateAndTimeInForm(page);
    await this.setResidenceCountry(page, this.config.residenceCountry);
    await this.setDriverAge(page, this.config.driverAge);
  }

  async tryFillDateAndTimeInForm(page) {
    const steps = [
      () => this.setDateRange(page, this.config.pickupDate, this.config.dropoffDate),
      () => this.setTime(page, this.config.pickupTime, 0),
      () => this.setTime(page, this.config.dropoffTime, 1)
    ];

    for (const step of steps) {
      await step().catch(() => {});
    }
  }

  async setPickupLocation(page, location) {
    await this.acceptCookies(page);

    const inputCandidates = [
      page.getByPlaceholder(/enter airport or city/i).first(),
      page.getByPlaceholder(/pick-up location/i).first(),
      page.getByLabel(/pick-up location/i).first(),
      page.locator("input[placeholder*='Pick-up']").first(),
      page.locator("input[name*='pick']").first(),
      page.locator("input:not([type='hidden']):not([type='submit']):not([type='button'])").first()
    ];

    let input = null;
    for (const candidate of inputCandidates) {
      if (await candidate.isVisible().catch(() => false)) {
        input = candidate;
        break;
      }
    }

    if (!input) {
      const trigger = page.getByText(/pick-up location/i).first();
      if (await trigger.isVisible().catch(() => false)) {
        await trigger.click({ timeout: 3000 });
      }

      for (const candidate of inputCandidates) {
        if (await candidate.isVisible().catch(() => false)) {
          input = candidate;
          break;
        }
      }
    }

    if (!input) {
      throw new Error("Could not find the pick-up location input.");
    }

    for (let attempt = 0; attempt < 4; attempt += 1) {
      await input.click({ timeout: 5000, force: true }).catch(() => {});
      await input.focus().catch(() => {});
      await input.press("Control+A").catch(() => {});
      await input.fill("");
      await input.type(location, { delay: 80 });
      await page.waitForTimeout(1000);

      const selected = await this.chooseAutocompleteOption(page, location, input);
      if (!selected) {
        continue;
      }

      const looksValid = await this.locationSelectionLooksValid(page, input, location);
      if (looksValid) {
        return;
      }
    }

    throw new Error(`Could not select pick-up location "${location}" from autocomplete.`);
  }

  isCityLocationRequest(location) {
    const requested = normalizeWhitespace(location).toLowerCase();
    if (DEFAULT_CITY_LOCATION_NAMES.has(requested)) return true;
    const cacheKey = `${new URL(this.config.baseUrl || "https://www.discovercars.com").origin}|${requested}`;
    return (this.locationCandidateCache.get(cacheKey) || []).some((candidate) =>
      normalizeWhitespace(candidate.city).toLowerCase() === requested);
  }

  async chooseAutocompleteOption(page, location, input) {
    this.pickupLocationSelections.delete(input);
    const isCitySearch = this.isCityLocationRequest(location);
    const escapedLocation = normalizeWhitespace(location).split(" ").map(escapeRegExp).join("\\s+");
    const exactishPattern = new RegExp(`^\\s*${escapedLocation}\\s*$`, "i");
    const allLocationsPattern = new RegExp(`^\\s*${escapedLocation}\\s*(?:\\(\\s*all locations\\s*\\)|,\\s*all locations)\\s*$`, "i");
    const autocompleteItemSelector = ".Autocomplete-AutocompleteItem, [class~='AutocompleteItem'], [class$='-AutocompleteItem']";
    const nameSelector = "[class*='Name'], [class*='Label'], [class*='Title'], [class*='Place'], [data-testid='location-name']";
    const matchingOptions = (pattern) => [
      page.locator(autocompleteItemSelector).filter({ has: page.locator(nameSelector).filter({ hasText: pattern }) }).first(),
      page.locator(autocompleteItemSelector).filter({ hasNot: page.locator(nameSelector) }).filter({ has: page.getByText(pattern) }).first(),
      page.locator(autocompleteItemSelector).filter({ hasText: pattern }).first(),
      page.getByRole("option", { name: pattern }).first(),
      page.locator("[role='option']").filter({ hasText: pattern }).first(),
      page.locator("li").filter({ hasText: pattern }).first(),
      page.locator("[class*='option']").filter({ hasText: pattern }).first(),
      page.locator("[class*='suggest']").filter({ hasText: pattern }).first()
    ];
    const exactOptions = matchingOptions(exactishPattern).map((option) => [option, false]);
    const cityOptions = matchingOptions(allLocationsPattern).map((option) => [option, true]);
    const optionCandidates = isCitySearch ? [...cityOptions, ...exactOptions] : [...exactOptions, ...cityOptions];

    for (const [option, genericCity] of optionCandidates) {
      if (await option.isVisible().catch(() => false)) {
        const clicked = await option.click({ timeout: 5000, force: true }).then(() => true).catch(() => false);
        if (!clicked) continue;
        await page.waitForTimeout(500);
        const pickerStillVisible = await page.locator(autocompleteItemSelector).first().isVisible().catch(() => false);
        if (!pickerStillVisible) {
          this.pickupLocationSelections.set(input, {
            location: normalizeWhitespace(location).toLowerCase(),
            value: normalizeWhitespace(await input.inputValue().catch(() => "")).toLowerCase(),
            genericCity
          });
          return await this.locationSelectionLooksValid(page, input, location);
        }
      }
    }

    return false;
  }

  async locationSelectionLooksValid(page, input, expectedLocation) {
    const value = normalizeWhitespace(await input.inputValue().catch(() => ""));
    const hasErrorClass = await input.evaluate((element) => {
      if (!(element instanceof HTMLElement)) {
        return false;
      }
      return element.classList.contains("Autocomplete-EnterLocation_hasError");
    }).catch(() => false);

    const hasValidationError = await this.hasPickupLocationValidationError(page);
    const expected = normalizeWhitespace(expectedLocation).toLowerCase();
    const normalizedValue = value.toLowerCase();
    const selected = this.pickupLocationSelections.get(input);
    const parts = normalizedValue.split(",").map((part) => part.trim());
    const genericNamePattern = new RegExp(`^${escapeRegExp(expected)}\\s*\\(\\s*all locations\\s*\\)$`, "i");
    const selectedValueMatches = selected?.location === expected && selected.value === normalizedValue
      && parts.every(Boolean) && (parts[0] === expected || (selected.genericCity && genericNamePattern.test(parts[0])));
    const valueLooksReasonable = normalizedValue === expected || selectedValueMatches;

    return !hasErrorClass && !hasValidationError && valueLooksReasonable;
  }

  async hasPickupLocationValidationError(page) {
    const inlineError = page
      .locator(".SearchModifier-Errors_isVisible .SearchModifier-Error")
      .filter({ hasText: PICKUP_VALIDATION_ERROR_PATTERN })
      .first();
    return await inlineError.isVisible().catch(() => false);
  }

  async setDateRange(page, pickupDate, dropoffDate) {
    await this.openCalendarFor(page, "pickup", 0);
    await page.waitForFunction(() => {
      const wrapper = document.querySelector(".DatePicker-CalendarWrapper_isVisible");
      return Boolean(wrapper);
    }, null, {
      timeout: 10000
    });
    await this.selectDateFromRangePicker(page, pickupDate);
    await page.waitForTimeout(250);
    await this.selectDateFromRangePicker(page, dropoffDate);
    await page.waitForTimeout(500);
  }

  async openCalendarFor(page, kind, locationIndex) {
    await this.acceptCookies(page);

    const patterns = kind === "pickup"
      ? [/pick-up date/i, /pickup date/i]
      : [/drop-off date/i, /dropoff date/i];

    const candidates = [
      page.locator(".DatePicker-CalendarField").nth(locationIndex),
      ...patterns.map((pattern) => page.getByText(pattern).nth(0)),
      ...patterns.map((pattern) => page.getByLabel(pattern).first()),
      page.locator("[data-testid*='date']").nth(locationIndex),
      page.locator("button, div").filter({ hasText: patterns[0] }).nth(0)
    ];

    for (const candidate of candidates) {
      if (await candidate.isVisible().catch(() => false)) {
        await candidate.click({ timeout: 4000, force: true }).catch(() => {});
        await page.waitForTimeout(600);
        return;
      }
    }

    throw new Error(`Could not open the ${kind} date picker.`);
  }

  async selectDateFromRangePicker(page, dateValue) {
    const dateParts = parseDate(dateValue, "date");
    const monthLabel = `${monthName(dateParts)} ${dateParts.year}`;

    for (let step = 0; step < 18; step += 1) {
      const monthVisible = await page
        .locator(".rdrMonth, .Calendar-NavigationMonth")
        .filter({ hasText: new RegExp(escapeRegExp(monthLabel), "i") })
        .first()
        .isVisible()
        .catch(() => false);
      if (monthVisible) {
        break;
      }
      const moved = await this.clickNextMonth(page);
      if (!moved) {
        break;
      }
      await page.waitForTimeout(250);
    }

    const clicked = await page.evaluate(
      ({ targetMonthLabel, targetDay }) => {
        const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
        const months = Array.from(document.querySelectorAll(".rdrMonth"));
        const month = months.find((item) => normalize(item.textContent).includes(targetMonthLabel));
        if (!month) {
          return false;
        }

        const dayButtons = Array.from(
          month.querySelectorAll("button.rdrDay:not(.rdrDayPassive):not(.rdrDayDisabled)")
        );
        const dayButton = dayButtons.find(
          (button) => normalize(button.textContent) === String(targetDay)
        );
        if (!dayButton) {
          return false;
        }

        dayButton.click();
        return true;
      },
      { targetMonthLabel: monthLabel, targetDay: dateParts.day }
    );

    if (clicked) {
      await page.waitForTimeout(400);
      return;
    }

    const labels = toAccessibleDateLabels(dateParts);
    for (const label of labels) {
      const exactButton = page.getByRole("button", { name: new RegExp(escapeRegExp(label), "i") }).first();
      if (await exactButton.isVisible().catch(() => false)) {
        await exactButton.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(500);
        return;
      }
    }

    throw new Error(`Could not select calendar date ${dateValue}.`);
  }

  async clickNextMonth(page) {
    const candidates = [
      page.getByRole("button", { name: /next month/i }).first(),
      page.getByRole("button", { name: /next/i }).first(),
      page.locator("[aria-label*='Next']").first(),
      page.locator("button").filter({ hasText: /^>$/ }).first()
    ];

    for (const candidate of candidates) {
      if (await candidate.isVisible().catch(() => false)) {
        await candidate.click({ timeout: 3000 }).catch(() => {});
        return true;
      }
    }

    return false;
  }

  async setTime(page, time, locationIndex) {
    await this.acceptCookies(page);

    const exactPattern = new RegExp(`^${escapeRegExp(time)}$`);

    const comboboxes = [
      page.getByRole("combobox", { name: /time/i }).nth(locationIndex),
      page.locator("select").nth(locationIndex),
      page.locator("[role='combobox']").nth(locationIndex)
    ];

    for (const combobox of comboboxes) {
      if (!(await combobox.isVisible().catch(() => false))) {
        continue;
      }

      const selected = await combobox.selectOption({ label: time }).then(() => true).catch(() => false);
      if (selected) {
        await page.waitForTimeout(200);
        return;
      }

      const clicked = await combobox.click({ timeout: 3000 }).then(() => true).catch(() => false);
      if (clicked) {
        const option = page.getByRole("option", { name: exactPattern }).first();
        if (await option.isVisible().catch(() => false)) {
          await option.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(300);
          return;
        }
      }
    }

    const timeText = page.getByText(exactPattern).nth(locationIndex);
    if (await timeText.isVisible().catch(() => false)) {
      await timeText.click({ timeout: 3000 }).catch(() => {});
    }
  }

  async setResidenceCountry(page, residenceCountry) {
    await this.acceptCookies(page);

    const comboboxes = [
      page.getByRole("combobox", { name: /country of residence/i }).first(),
      page.getByLabel(/country of residence/i).first(),
      page.locator("select").filter({ hasText: /poland|united kingdom|united states/i }).nth(0)
    ];

    for (const combobox of comboboxes) {
      if (!(await combobox.isVisible().catch(() => false))) {
        continue;
      }

      const selected = await combobox.selectOption({ label: residenceCountry }).then(() => true).catch(() => false);
      if (selected) {
        await page.waitForTimeout(200);
        return;
      }

      const clicked = await combobox.click({ timeout: 3000 }).then(() => true).catch(() => false);
      if (!clicked) {
        continue;
      }

      const option = page.getByRole("option", { name: new RegExp(escapeRegExp(residenceCountry), "i") }).first();
      if (await option.isVisible().catch(() => false)) {
        await option.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(300);
        return;
      }
    }
  }

  async setDriverAge(page, driverAge) {
    await this.acceptCookies(page);

    const ageText = driverAge >= 30 && driverAge <= 65 ? "30-65" : String(driverAge);
    const comboboxes = [
      page.getByRole("combobox", { name: /age/i }).first(),
      page.getByLabel(/age/i).first(),
      page.locator("select").nth(1)
    ];

    for (const combobox of comboboxes) {
      if (!(await combobox.isVisible().catch(() => false))) {
        continue;
      }

      const selected = await combobox.selectOption({ label: ageText }).then(() => true).catch(() => false);
      if (selected) {
        await page.waitForTimeout(200);
        return;
      }

      const clicked = await combobox.click({ timeout: 3000 }).then(() => true).catch(() => false);
      if (!clicked) {
        continue;
      }

      const option = page.getByRole("option", { name: new RegExp(`^${escapeRegExp(ageText)}$`) }).first();
      if (await option.isVisible().catch(() => false)) {
        await option.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(300);
        return;
      }
    }
  }

  async submitSearch(page) {
    await this.acceptCookies(page);

    for (const pattern of SEARCH_BUTTON_PATTERNS) {
      const button = page.getByRole("button", { name: pattern }).first();
      if (await button.isVisible().catch(() => false)) {
        await Promise.allSettled([
          page.waitForLoadState("domcontentloaded", { timeout: this.config.timeoutMs }),
          button.click({ timeout: 4000 })
        ]);
        await page.waitForTimeout(800);
        if (!(await this.looksLikeSearchPage(page)) && (await this.hasPickupLocationValidationError(page))) {
          throw new Error("Pick-up location was not accepted by DiscoverCars.");
        }
        return;
      }
    }

    const fallback = page.locator("button, a").filter({ hasText: /search/i }).first();
    if (await fallback.isVisible().catch(() => false)) {
      await Promise.allSettled([
        page.waitForLoadState("domcontentloaded", { timeout: this.config.timeoutMs }),
        fallback.click({ timeout: 4000 })
      ]);
      await page.waitForTimeout(800);
      if (!(await this.looksLikeSearchPage(page)) && (await this.hasPickupLocationValidationError(page))) {
        throw new Error("Pick-up location was not accepted by DiscoverCars.");
      }
      return;
    }

    throw new Error("Could not find the DiscoverCars search button.");
  }

  async waitForQuickResultSignal(page, collector, timeoutMs) {
    if (!collector || typeof collector.waitForOffers !== "function") {
      return false;
    }

    const signals = [
      page.getByText(/sort by/i).first(),
      page.getByText(/free cancellation/i).first(),
      page.locator("[data-testid*='offer']").first()
    ];
    const pageReady = Promise.any(signals.map((signal) => signal
      .waitFor({ state: "visible", timeout: timeoutMs })
      .then(() => true)))
      .catch(() => false);
    const [offersReady, visible] = await Promise.all([
      collector.waitForOffers(timeoutMs),
      pageReady
    ]);
    return offersReady && visible;
  }

  async waitForResults(page, options = {}) {
    await page.waitForLoadState("domcontentloaded", { timeout: this.config.timeoutMs }).catch(() => {});
    const speedMode = normalizeSpeedMode(this.config.speedMode);
    const networkIdleTimeoutMs = speedMode === "turbo" ? 2_500 : speedMode === "fast" ? 5_000 : 15_000;
    const maxAttempts = speedMode === "turbo" ? 8 : speedMode === "fast" ? 12 : 20;
    const visibleSettleMs = speedMode === "turbo" ? 250 : speedMode === "fast" ? 600 : 1500;
    const pollMs = speedMode === "turbo" ? 250 : speedMode === "fast" ? 400 : 750;
    const finalSettleMs = speedMode === "turbo" ? 500 : speedMode === "fast" ? 1000 : 3000;
    const quickSignalTimeoutMs = Number.isFinite(options.quickSignalTimeoutMs)
      ? Math.max(1, options.quickSignalTimeoutMs)
      : speedMode === "turbo" ? 1_500 : speedMode === "fast" ? 2_500 : 4_000;

    if (await this.waitForQuickResultSignal(page, options.collector, quickSignalTimeoutMs)) {
      this.apiDomTelemetry.quick_result_signal_count += 1;
      await page.waitForTimeout(visibleSettleMs);
      return;
    }

    this.apiDomTelemetry.full_result_wait_count += 1;
    await page.waitForLoadState("networkidle", { timeout: networkIdleTimeoutMs }).catch(() => {});
    await this.waitForLoadingScreenToFinish(page);

    const signals = [
      page.getByText(/sort by/i).first(),
      page.getByText(/free cancellation/i).first(),
      page.getByText(/very good/i).first(),
      page.locator("article").first(),
      page.locator("[class*='result']").first(),
      page.locator("[class*='offer']").first()
    ];

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      for (const signal of signals) {
        if (await signal.isVisible().catch(() => false)) {
          await page.waitForTimeout(visibleSettleMs);
          return;
        }
      }
      await page.waitForTimeout(pollMs);
    }

    await page.waitForTimeout(finalSettleMs);
  }

  async waitForCollectorOffers(collector, timeoutMs) {
    await collector.waitForOffers(timeoutMs);
  }

  async ensureConfiguredSearchPeriod(page, location, { domOnly = false, deadline = null } = {}) {
    // The form submit returns while the homepage still shows its search overlay; wait for the results URL with its payload.
    if (typeof page.waitForURL === "function") {
      await page.waitForURL(/\/search\/[0-9a-f-]{36}.*[?&]sq=/i, {
        waitUntil: "commit", timeout: Math.max(1, Math.min(15_000, this.config.timeoutMs || 15_000, deadline ? deadline - Date.now() : Infinity)) })
        .catch(() => {});
    }
    const discoveredSearchUrl = await this.findSearchUrl(page);
    const parsed = discoveredSearchUrl ? new URL(discoveredSearchUrl) : null;
    const sqParam = parsed?.searchParams.get("sq");
    const payload = sqParam ? decodeSqPayload(sqParam) : null;
    const requested = normalizeWhitespace(location).toLowerCase();
    const cacheKey = `${new URL(this.config.baseUrl).origin}|${requested}`;
    const exactCandidate = this.isCityLocationRequest(location) ? null
      : selectLocationCandidates(location, this.locationCandidateCache.get(cacheKey) || [])
        .find((candidate) => normalizeWhitespace(candidate.place).toLowerCase() === requested);
    const expectedId = selectLocationCandidates(location, [], this.config.pinnedLocationIds)[0]?.placeID || exactCandidate?.placeID;
    if (expectedId && (Number(payload?.PickupLocationId) !== Number(expectedId)
      || Number(payload?.DropOffLocationId) !== Number(expectedId))) {
      throw new Error(`DiscoverCars form search did not confirm the resolved location ID for "${location}".`);
    }
    if (!payload || typeof payload !== "object") {
      if (domOnly) throw new Error(`DiscoverCars form search did not confirm the configured dates for "${location}".`);
      return;
    }

    payload.PickupDateTime = `${this.config.pickupDate}T${this.config.pickupTime}:00`;
    payload.DropOffDateTime = `${this.config.dropoffDate}T${this.config.dropoffTime}:00`;
    if (Number.isFinite(this.config.driverAge)) {
      payload.DriverAge = this.config.driverAge;
    }

    const residenceCode = normalizeCountryCode(this.config.residenceCountry);
    if (residenceCode) {
      payload.ResidenceCountry = residenceCode;
    }

    parsed.searchParams.set("sq", encodeSqPayload(payload));
    const updatedUrl = parsed.toString();
    const current = page.url();
    if (normalizeWhitespace(current) === normalizeWhitespace(updatedUrl)) {
      return;
    }

    const opened = await page.goto(updatedUrl, { waitUntil: "domcontentloaded" }).then(() => true, () => false);
    // Without this navigation the page still shows offers for the form's default dates.
    if (domOnly && !opened) throw new Error(`DiscoverCars form search did not confirm the configured dates for "${location}".`);
  }

  async findSearchUrl(page) {
    const current = page.url();
    if (/\/search\/[0-9a-f-]{36}/i.test(current) && /[?&]sq=/i.test(current)) {
      return current;
    }

    const extracted = await page.evaluate(() => {
      const html = document.documentElement?.outerHTML || "";
      const match = html.match(/https:\/\/www\.discovercars\.com\/search\/[0-9a-f-]{36}\?sq=[^"' <]+/i);
      if (!match) {
        return "";
      }
      return match[0].replace(/&amp;.*$/i, "");
    }).catch(() => "");

    return normalizeWhitespace(extracted);
  }

  async looksLikeSearchPage(page) {
    const url = page.url();
    if (/\/search\/[0-9a-f-]{36}/i.test(url) && /[?&]sq=/i.test(url)) {
      return true;
    }

    const loadingSignal = page.getByText(/searching 1,000\+ car rental brands/i).first();
    if (await loadingSignal.isVisible().catch(() => false)) {
      return true;
    }

    const sortBySignal = page.getByText(/sort by/i).first();
    return await sortBySignal.isVisible().catch(() => false);
  }

  async waitForLoadingScreenToFinish(page) {
    const loadingText = page.getByText(/Searching 1,000\+ car rental brands/i).first();
    if (!(await loadingText.isVisible().catch(() => false))) {
      return;
    }

    const speedMode = normalizeSpeedMode(this.config.speedMode);
    const maxWaitMs = speedMode === "turbo" ? 12_000 : speedMode === "fast" ? 20_000 : 60_000;
    const networkIdleTimeoutMs = speedMode === "turbo" ? 1_500 : speedMode === "fast" ? 2_500 : 5_000;
    const pollMs = speedMode === "turbo" ? 300 : speedMode === "fast" ? 500 : 1000;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const stillVisible = await loadingText.isVisible().catch(() => false);
      if (!stillVisible) {
        return;
      }
      await page.waitForLoadState("networkidle", { timeout: networkIdleTimeoutMs }).catch(() => {});
      await page.waitForTimeout(pollMs);
    }
  }

  async extractOffersFromPageScripts(page, fallbackLocation) {
    const html = await page.content();
    const scriptContents = [];
    const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = scriptRegex.exec(html)) != null) {
      scriptContents.push(match[1]);
    }

    const offers = [];
    for (const content of scriptContents) {
      const possibleJsonBlocks = content.match(/\{[\s\S]{50,}\}/g) || [];
      for (const block of possibleJsonBlocks) {
        try {
          const parsed = JSON.parse(block);
          offers.push(...this.extractOffersFromUnknownPayload(parsed, fallbackLocation, "script"));
        } catch {
          continue;
        }
      }
    }

    return dedupeOffers(offers);
  }

  extractOffersFromUnknownPayload(payload, fallbackLocation, source) {
    const apiOffers = extractOffersFromSearchApiPayload(payload, fallbackLocation, source);
    if (apiOffers.length) {
      return dedupeOffers(apiOffers);
    }

    const offers = [];
    const visited = new Set();

    const walk = (value) => {
      if (!value || typeof value !== "object") {
        return;
      }
      if (visited.has(value)) {
        return;
      }
      visited.add(value);

      if (Array.isArray(value)) {
        const normalized = value
          .map((item) => this.normalizeOfferCandidate(item, fallbackLocation, source))
          .filter(Boolean);
        if (normalized.length) {
          offers.push(...normalized);
        }
        for (const item of value) {
          walk(item);
        }
        return;
      }

      for (const nested of Object.values(value)) {
        walk(nested);
      }
    };

    walk(payload);
    return dedupeOffers(offers);
  }

  normalizeOfferCandidate(candidate, fallbackLocation, source) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return null;
    }

    const provider = normalizeWhitespace(
      firstDefinedString([
        candidate.providerName,
        candidate.supplierName,
        candidate.vendorName,
        candidate.supplier_name,
        candidate.companyName,
        candidate.provider?.name,
        candidate.supplier?.name,
        candidate.vendor?.name,
        candidate.company?.name,
        candidate.rentalCompany?.name,
        candidate.partner?.name
      ])
    );
    const providerRating = firstRating([
      candidate.providerRating,
      candidate.supplierRating,
      candidate.vendorRating,
      candidate.companyRating,
      candidate.partnerRating,
      candidate.rating,
      candidate.score,
      candidate.reviewScore,
      candidate.review_score,
      candidate.provider?.rating,
      candidate.provider?.score,
      candidate.supplier?.rating,
      candidate.supplier?.score,
      candidate.supplier?.reviewScore,
      candidate.vendor?.rating,
      candidate.company?.rating,
      candidate.partner?.rating,
      candidate.rentalCompany?.rating,
      candidate.reviews?.rating,
      candidate.reviews?.score,
      candidate.reviews?.average,
      candidate.review?.rating,
      candidate.review?.score,
      candidate.rating?.value,
      candidate.rating?.score,
      candidate.rating?.average
    ]);

    const parsedMoney = firstMoney([
      candidate.totalPrice,
      candidate.price,
      candidate.price?.formatted,
      candidate.price?.amount,
      candidate.price?.total,
      candidate.prices?.total,
      candidate.prices?.default,
      candidate.pricing?.total,
      candidate.pricing?.amount,
      candidate.payment?.total,
      candidate.payment?.amount,
      candidate.payment?.payNow,
      candidate.payment?.payOnArrival,
      candidate.amount,
      candidate.formattedPrice,
      candidate.total,
      candidate.prices,
      candidate.total_price,
      candidate.amount_total
    ]);

    if (!provider || !parsedMoney) {
      return null;
    }

    const location = normalizeWhitespace(
      firstDefinedString([
        candidate.locationName,
        candidate.location?.name,
        candidate.location?.title,
        candidate.pickUpLocation?.name,
        candidate.pickupLocation?.name,
        candidate.pickupLocName,
        candidate.dropoffLocName,
        candidate.branch?.name,
        candidate.station?.name,
        fallbackLocation
      ])
    );
    const transmission = findTransmissionInCandidate(candidate);

    return {
      provider,
      providerRating,
      totalPrice: parsedMoney.value,
      currency: normalizeCurrency(parsedMoney.currency),
      location,
      carName: firstDefinedString([
        candidate.carName,
        candidate.vehicleName,
        candidate.modelName,
        candidate.car?.name,
        candidate.vehicle?.name,
        candidate.model?.name,
        candidate.title,
        candidate.acriss,
        candidate.car?.acriss,
        candidate.vehicle?.acriss
      ]) || null,
      transmission: transmission || null,
      pickupStation: normalizeWhitespace(firstDefinedString([
        candidate.location?.name,
        candidate.pickUpLocation?.name,
        candidate.pickupLocation?.name,
        candidate.pickupLocName
      ])) || null,
      source: source === "script" ? "script" : "api",
      sourceUrl: source === "script" ? null : source,
      offerId: candidate.offerId ?? candidate.id ?? null
    };
  }

  async extractOffersFromDom(page, fallbackLocation, options = {}) {
    const snapshot = await page.evaluate((options) => {
      const defaultLocation = options.defaultLocation;
      const includeSupplierRows = !options.domOnly && String(options.transmissionFilter || "").toLowerCase() !== "automatic";
      const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
      const results = [];
      const isRendered = (node) => {
        if (!node?.getClientRects().length) return false;
        for (let element = node; element; element = element.parentElement) {
          const style = window.getComputedStyle(element);
          if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") return false;
        }
        return true;
      };
      const indexedSlots = Array.from(document.querySelectorAll(".SearchList-Card"));
      const slots = (indexedSlots.length ? indexedSlots : Array.from(document.querySelectorAll(".SearchCar"))).filter(isRendered);
      const slotIndex = (node) => {
        const slot = node.closest(".SearchList-Card") || (node.matches(".SearchCar") ? node : null);
        if (!slots.includes(slot)) return -1;
        const value = slot?.getAttribute("data-search-list-card-index");
        return value != null && /^\d+$/.test(value) ? Number(value) : slots.indexOf(slot);
      };
      const parseRating = (value) => {
        const text = normalize(value).replace(",", ".");
        const matches = text.match(/\d+(?:\.\d+)?/g) || [];
        for (const match of matches) {
          const rating = Number.parseFloat(match);
          if (Number.isFinite(rating) && rating > 0 && rating <= 10) {
            return Number(rating.toFixed(1));
          }
        }
        return null;
      };

      const findRatingText = (root) => {
        const ratingSelectors = [
          ".SupplierInfo-RatingScore",
          "[class*='RatingScore']",
          "[class*='SupplierScore']",
          "[data-testid*='rating']",
          "[data-testid*='score']",
          "[class*='rating']",
          "[class*='score']",
          "[aria-label*='rating' i]",
          "[aria-label*='score' i]"
        ];

        for (const selector of ratingSelectors) {
          const element = root.querySelector(selector);
          const text = normalize(element?.textContent || element?.getAttribute?.("aria-label") || "");
          if (parseRating(text) != null) {
            return text;
          }
        }

        const lines = normalize(root.textContent).split(/\n+/).map(normalize).filter(Boolean);
        return lines.find((line) => /(rating|score|excellent|very good|good)/i.test(line) && parseRating(line) != null) || "";
      };

      const detectTransmission = (text) => {
        const normalized = normalize(text).toLowerCase();
        const hasAutomatic = /\b(automatic transmission|automatic|automat|automatycz\w*)\b/.test(normalized);
        const hasManual = /\b(manual transmission|manual)\b/.test(normalized);
        if (hasAutomatic && !hasManual) {
          return "automatic";
        }
        if (hasManual && !hasAutomatic) {
          return "manual";
        }
        return "";
      };

      const addCandidate = (providerText, priceText, ratingText = "", carName = "", transmissionText = "", offerId = null, source = "dom", domIndex = -1, pickupStation = "") => {
        const provider = normalize(providerText);
        const price = normalize(priceText);
        const providerRating = parseRating(ratingText);
        if (!provider || !price || !/\d/.test(price)) {
          return;
        }

        results.push({
          provider,
          providerRating,
          priceText: price,
          location: defaultLocation,
          pickupStation: normalize(pickupStation) || null,
          carName: normalize(carName || "") || null,
          transmission: detectTransmission(transmissionText || carName) || null,
          offerId,
          domIndex,
          source
        });
      };

      const supplierFilterRows = includeSupplierRows
        ? Array.from(document.querySelectorAll(".SearchFiltersGroup-FilterWrapper"))
        : [];
      for (const row of supplierFilterRows) {
        const provider = row.querySelector(".SearchFiltersGroup-FilterLabel")?.textContent || "";
        const price = row.querySelector(".SearchFiltersGroup-FilterMinPrice")?.textContent || "";
        addCandidate(provider, price, findRatingText(row), "", "", null, "dom_filter");
      }

      {
        const selectors = [
          ".SearchCar",
          "[class*='SearchCar']",
          "article",
          "[data-testid*='offer']",
          "[data-testid*='result']",
          "[class*='offer']",
          "[class*='result']",
          "[class*='vehicle']",
          "[class*='car']"
        ];

        const nodes = Array.from(document.querySelectorAll(selectors.join(",")));
        for (const node of nodes) {
        let visible = node.getClientRects().length > 0;
        for (let element = node; visible && element; element = element.parentElement) {
          const style = window.getComputedStyle(element);
          visible = style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
        }
        if (!visible) continue;
        if (node.querySelectorAll(".SearchCar").length > 1) continue;
        // Grouped A/B cards show a "from" price for several offers and never count as one offer.
        if (node.closest("[class*='OfferGroupCard']") || node.querySelector("[class*='OfferGroupCard']")) continue;
        const offerId = node.getAttribute("data-offer-id") || null;
        const text = normalize(node.innerText);
        if (!text || !/\d/.test(text)) {
          continue;
        }

        const lines = text.split(/\n+/).map(normalize).filter(Boolean);
        const searchCarTotalMatch = text.match(/total for\s+(\d+)\s+days?\s+((?:EUR|USD|GBP|PLN|z[l\u0142])\s*[\d\s.,]+)/i);
        // DOM verification prices only an exact total for the requested rental length, never a "from" price or other dates.
        if (options.domOnly && Number(searchCarTotalMatch?.[1]) !== options.rentalDays) continue;
        const searchCarPriceLine =
          normalize(searchCarTotalMatch?.[2] || "") ||
          lines.find((line) => /total for/i.test(line) && /(EUR|USD|GBP|PLN|z[l\u0142])/i.test(line)) ||
          "";
        const searchCarNameElement = node.querySelector(
          ".CarTitle-Name, h1, h2, h3, [data-testid*='car'], [data-testid*='vehicle'], [class*='car-name'], [class*='vehicle-name']"
        );
        const searchCarName = normalize(searchCarNameElement?.textContent || lines[0] || "");
        const supplierLogoProvider = Array.from(
          node.querySelectorAll("[class*='SupplierInfo'] img[alt], [class*='supplier'] img[alt]")
        )
          .map((image) => normalize(image.getAttribute("alt") || ""))
          .find((alt) => alt.length >= 2 && alt.length <= 80) || "";
        // DiscoverCars choice cards show an anonymous Choice logo instead of a supplier image; they compete in the ranking.
        const choiceProvider = !supplierLogoProvider && !node.querySelector("[class*='SupplierInfo'] img")
          && Array.from(node.querySelectorAll("[class*='SupplierInfo'] svg"))
            .some((svg) => svg.getAttribute("viewBox") === "-273 381 64 32" && isRendered(svg)) ? "DiscoverCars choice" : "";
        // The price-setting ranking never guesses a supplier from other images, such as the vehicle photo.
        const searchCarProvider = supplierLogoProvider || choiceProvider || Array.from(
          options.supplierMarkRequired ? [] : node.querySelectorAll("img[alt]")
        )
          .map((image) => normalize(image.getAttribute("alt") || ""))
          .find((alt) => {
            if (!alt || alt.length < 2 || alt.length > 80) {
              return false;
            }
            if (searchCarName && alt.toLowerCase() === searchCarName.toLowerCase()) {
              return false;
            }
            if (/(cars?|small|medium|large|suv|van|wagon|premium|mini|economy|compact)$/i.test(alt)) {
              return false;
            }
            return true;
          }) || "";
        // The benefit row "<pick-up type> — <point>" names the supplier point that serves this card.
        const pickupStation = Array.from(node.querySelectorAll(".SearchCar-BenefitLabel"))
          .map((label) => normalize(label.textContent).split(" \u2014 "))
          .find((parts) => parts.length === 2)?.[1] || "";
        if (searchCarPriceLine && searchCarProvider) {
          addCandidate(searchCarProvider, searchCarPriceLine, findRatingText(node), searchCarName, text, offerId, "dom", slotIndex(node), pickupStation);
          continue;
        }
        if (options.domOnly) continue;
        const priceLine = lines.find((line) => /(EUR|USD|GBP|PLN|€|\$|£|zł)/i.test(line) && /\d/.test(line)) || "";
        const providerLine = lines.find((line) => {
          if (line.length < 3 || line.length > 50) {
            return false;
          }
          if (/(free cancellation|book|total|price|rating|excellent|very good|from|pay now)/i.test(line)) {
            return false;
          }
          return /[a-z]/i.test(line);
        }) || "";

        if (!priceLine || !providerLine) {
          continue;
        }

          const carName = lines[0] || "";
          addCandidate(providerLine, priceLine, findRatingText(node), carName, text, offerId, "dom_inferred");
        }
      }

      if (!options.readState) return results;
      const automaticCheckbox = Array.from(document.querySelectorAll("input[type='checkbox'], [role='checkbox']")).find((node) => {
        const label = node.getAttribute("aria-label") || node.closest("label")?.innerText
          || (node.id ? document.querySelector(`label[for='${CSS.escape(node.id)}']`)?.innerText : "");
        return isRendered(node) && /^automatic(?: transmission)?$/i.test(normalize(label));
      });
      const automaticRow = Array.from(document.querySelectorAll(".SearchFiltersGroup-FilterWrapper_transmission-a"))
        .find(isRendered);
      const automaticConfirmed = Boolean(automaticCheckbox?.checked || automaticCheckbox?.getAttribute("aria-checked") === "true"
        || automaticRow?.querySelector(".SearchFiltersGroup-Filter_isActive"));
      const sort = Array.from(document.querySelectorAll("select[aria-label='Sort by'], .SearchSorting-NativeSelectOverlay"))
        .find((node) => node.getClientRects().length > 0 && window.getComputedStyle(node).visibility !== "hidden");
      const selectedSortLabel = normalize(sort?.selectedOptions?.[0]?.textContent);
      const selectedSortValue = normalize(sort?.value);
      const normalizedSortLabel = selectedSortLabel.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      const priceConfirmed = /^price$/i.test(selectedSortLabel);
      const recommendedConfirmed = selectedSortValue.toLowerCase() === "recommended"
        || ["recommended", "najpopularniejsze"].includes(normalizedSortLabel);
      const primaryCounts = Array.from(document.querySelectorAll(".SearchSorting-ShownCars")).filter(isRendered);
      const countNodes = primaryCounts.length ? primaryCounts : Array.from(document.querySelectorAll(".showing-cars")).filter(isRendered);
      const counts = countNodes.map((node) => {
        const text = normalize(node.textContent);
        const composite = text.match(/^showing\s+(\d[\d ,]*)\s+(?:out\s+)?of\s+(\d[\d ,]*)\s+offers?$/i);
        const match = composite || text.match(/^(\d[\d ,]*)\s*(?:offers?(?: found)?|cars?)?$/i);
        if (!match) return null;
        const count = Number(match[1].replace(/[ ,]/g, ""));
        if (!Number.isSafeInteger(count) || (composite && count > Number(composite[2].replace(/[ ,]/g, "")))) return null;
        return count;
      });
      const expectedCount = automaticConfirmed && counts.length && counts[0] != null
        && counts.every((count) => count === counts[0]) ? counts[0] : null;
      const pending = Array.from(document.querySelectorAll(
        "[role='progressbar'], [aria-busy='true'], .SearchList-Loader, .SearchList-Loading, .SearchCarList-Loader, .SearchList [class*='Skeleton']"
      )).some(isRendered);
      const last = slots[slots.length - 1];
      const pagination = Array.from(document.querySelectorAll(".Pagination")).find(isRendered);
      const activePage = pagination?.querySelector("[aria-current='page']");
      const pageNumber = activePage && /^\d+$/.test(normalize(activePage.textContent)) ? Number(normalize(activePage.textContent)) : null;
      const nextPage = pagination?.querySelector(".Pagination-NavigationButton_next");
      const nextAvailable = Boolean(nextPage && !nextPage.disabled && nextPage.getAttribute("aria-disabled") !== "true");
      const paginationVisible = Boolean(pagination && pagination.getBoundingClientRect().top < window.innerHeight
        && pagination.getBoundingClientRect().bottom > 0);
      const quoteKeyOf = (slot) => {
        const id = slot.getAttribute("data-offer-id") || slot.querySelector(".SearchCar[data-offer-id]")?.getAttribute("data-offer-id");
        if (id) return `id:${id}`;
        const href = slot.querySelector("a[href*='/offer/upsell/']")?.getAttribute("href");
        try {
          const pathname = new URL(href, window.location.href).pathname;
          return pathname.startsWith("/offer/upsell/") ? `link:${pathname}` : null;
        } catch { return null; }
      };
      return {
        candidates: results,
        state: {
          automaticConfirmed, priceConfirmed, recommendedConfirmed, expectedCount, pending,
          groupedLayout: Array.from(document.querySelectorAll("[class*='OfferGroupCard']")).some(isRendered),
          atListEnd: Boolean(last && last.getBoundingClientRect().bottom <= window.innerHeight + 2
            && (pagination ? paginationVisible : window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2)),
          atTop: window.scrollY <= 2,
          indexed: slots.length > 0 && slots.every((slot) => /^\d+$/.test(slot.getAttribute("data-search-list-card-index") || "")),
          pagination: pagination ? { page: pageNumber, nextAvailable } : null,
          slots: slots.map((slot) => ({ index: slotIndex(slot), quoteKey: quoteKeyOf(slot) }))
        }
      };
    }, {
      defaultLocation: fallbackLocation,
      transmissionFilter: normalizeTransmissionFilter(this.config.transmissionFilter),
      domOnly: this.config.domOnly === true || options.domOnly === true,
      supplierMarkRequired: this.isPriceTop1RankingGoal(),
      rentalDays: Math.ceil((Date.parse(`${this.config.dropoffDate}T${this.config.dropoffTime || "00:00"}:00Z`)
        - Date.parse(`${this.config.pickupDate}T${this.config.pickupTime || "00:00"}:00Z`)) / 86_400_000),
      readState: Boolean(options.readState)
    });

    const rawCandidates = options.readState ? snapshot.candidates : snapshot;
    const offers = [];
    const parsedByIndex = new Map();
    for (const candidate of rawCandidates) {
      const money = parseMoney(candidate.priceText);
      if (!money) {
        continue;
      }
      const offer = {
        provider: normalizeWhitespace(candidate.provider),
        providerRating: Number.isFinite(candidate.providerRating) ? Number(candidate.providerRating) : null,
        totalPrice: money.value,
        currency: normalizeCurrency(money.currency),
        location: normalizeWhitespace(candidate.location) || fallbackLocation,
        pickupStation: normalizeWhitespace(candidate.pickupStation) || null,
        carName: candidate.carName ? normalizeWhitespace(candidate.carName) : null,
        transmission: normalizeTransmission(candidate.transmission) || null,
        source: candidate.source,
        offerId: candidate.offerId
      };
      offers.push(offer);
      if (candidate.source === "dom" && candidate.domIndex >= 0 && !parsedByIndex.has(candidate.domIndex)) {
        parsedByIndex.set(candidate.domIndex, offer);
      }
    }

    if (options.readState) {
      Object.assign(options.readState, snapshot.state, {
        cards: snapshot.state.slots.map((slot) => ({ index: slot.index, quoteKey: slot.quoteKey,
          offer: parsedByIndex.get(slot.index) || null }))
      });
    }

    return dedupeOffers(offers);
  }

  async extractOffersFromDomWithScroll(page, fallbackLocation, options = {}) {
    const priceTop1Goal = this.isPriceTop1RankingGoal();
    const transmissionFilter = normalizeTransmissionFilter(this.config.transmissionFilter);
    const needsAutomaticEvidence = transmissionFilter === "automatic" || this.config.domOnly === true || options.domOnly === true;
    const evidence = options.domEvidence || createDomEvidence();
    const previousReadCount = evidence.read_pass_count;
    Object.assign(evidence, createDomEvidence(), { read_pass_count: previousReadCount });
    delete evidence.ranking_goal;
    const maxPasses = needsAutomaticEvidence ? clampPositiveInteger(this.config.domReadMaxPasses, 24, 1, 60) : 1;
    const budget = options.domReadBudget || {};
    const deadline = budget.deadline
      || Date.now() + clampPositiveInteger(this.config.domReadTimeoutMs, 30_000, 500, 60_000);
    budget.deadline = deadline;
    if (budget.abandoned) throw new Error("Rendered DOM read was abandoned after its deadline.");
    const bounded = async (operation) => {
      try {
        return await withinDomDeadline(operation, deadline);
      } catch (error) {
        evidence.ranking_complete = false;
        evidence.listing_complete = false;
        if (error.code === "DOM_READ_TIMEOUT") budget.abandoned = true;
        throw error;
      }
    };
    const retryLimit = clampPositiveInteger(this.config.domReadRetryLimit, 2, 1, 4);
    const requiredProviders = options.requiredProviders || this.config.requiredDomProvidersByLocation?.[fallbackLocation] || [];
    const byIndex = new Map();
    const quoteKeysByIndex = new Map();
    let collected = [];
    let readErrors = 0;
    let controlAttempts = 0;
    let stableEndPasses = 0;
    let stableRankingPasses = 0;
    let previousRankingSignature = null;
    let previousExpected = null;
    let pageNumber = 1;
    let pageOffset = 0;
    let pendingPage = null;
    let firstPageTopConfirmed = false;
    let firstPageQuoteKey = null;
    let priorPageQuoteKeys = new Set();

    if (needsAutomaticEvidence && evidence.read_pass_count < maxPasses && Date.now() < deadline) {
      await bounded(this.prepareAutomaticDomSearch(page, deadline));
      controlAttempts += 1;
      await bounded(page.evaluate(() => window.scrollTo(0, 0)).catch(() => {}));
    }

    for (let pass = 0; evidence.read_pass_count < maxPasses && Date.now() < deadline; pass += 1) {
      evidence.read_pass_count += 1;
      const state = {};
      let offers;
      try {
        offers = await bounded(this.extractOffersFromDom(page, fallbackLocation, { ...options, readState: state }));
        readErrors = 0;
      } catch (error) {
        if (error.code === "DOM_READ_TIMEOUT") throw error;
        stableEndPasses = 0;
        stableRankingPasses = 0;
        previousRankingSignature = null;
        if (++readErrors > retryLimit) break;
        await bounded(page.waitForTimeout(Math.min(300 * readErrors, Math.max(0, deadline - Date.now()))));
        continue;
      }
      if (state.groupedLayout) {
        evidence.ranking_complete = false;
        evidence.listing_complete = false;
        throw new Error("Grouped offer layout (A/B test) cannot be verified.");
      }
      if (!needsAutomaticEvidence) {
        evidence.observed_offer_count = state.cards.filter(({ offer }) => offer?.source === "dom"
          && normalizeTransmission(offer.transmission) === "automatic").length;
        return offers;
      }

      evidence.automatic_filter_confirmed = state.automaticConfirmed;
      evidence.price_sort_confirmed = state.priceConfirmed;
      evidence.expected_offer_count = state.expectedCount;
      const observedPage = state.pagination ? state.pagination.page : 1;
      const identity = (offer) => JSON.stringify([offer?.provider, offer?.totalPrice, offer?.currency, offer?.transmission, offer?.carName, offer?.offerId]);
      const validAutomatic = (offer) => offer?.source === "dom" && normalizeWhitespace(offer.provider)
        && normalizeTransmission(offer.transmission) === "automatic" && Number.isFinite(offer.totalPrice)
        && offer.totalPrice > 0 && offer.currency;
      if (pendingPage) {
        const replacementSeen = state.cards.length > 0 && state.cards.every(({ quoteKey }) =>
          quoteKey && !pendingPage.previousQuoteKeys.has(quoteKey))
          && new Set(state.cards.map(({ quoteKey }) => quoteKey)).size === state.cards.length;
        if (observedPage === pendingPage.page && !state.pending && state.cards.some(({ index }) => index === 0)
          && replacementSeen) {
          pageOffset = pendingPage.offset;
          pageNumber = pendingPage.page;
          priorPageQuoteKeys = pendingPage.previousQuoteKeys;
          pendingPage = null;
        } else if (state.pending || observedPage == null || observedPage === pageNumber || observedPage === pendingPage.page) {
          stableEndPasses = 0;
          stableRankingPasses = 0;
          previousRankingSignature = null;
          // A click that never changed the page (same label and only already-read quotes) is retried from the current page.
          const unchanged = !state.pending && observedPage === pageNumber && state.cards.length > 0
            && state.cards.every(({ quoteKey }) => quoteKey && pendingPage.previousQuoteKeys.has(quoteKey));
          if (unchanged && ++pendingPage.unchangedPasses >= 4) {
            pendingPage = null;
          } else {
            await bounded(page.waitForTimeout(Math.min(400, Math.max(0, deadline - Date.now()))));
            continue;
          }
        } else {
          break;
        }
      } else if (observedPage !== pageNumber) {
        break;
      }
      if (pageOffset > 0 && (state.cards.some(({ quoteKey }) => !quoteKey || priorPageQuoteKeys.has(quoteKey))
        || new Set(state.cards.map(({ quoteKey }) => quoteKey)).size !== state.cards.length)) {
        evidence.ranking_complete = false;
        evidence.listing_complete = false;
        break;
      }
      const cards = state.cards.map(({ index, offer }) => ({ index: pageOffset + index, offer }));
      const changed = previousExpected !== state.expectedCount || cards.some(({ index, offer }) =>
        byIndex.get(index) && offer && identity(byIndex.get(index)) !== identity(offer));
      if (changed || !state.automaticConfirmed || !state.priceConfirmed) {
        byIndex.clear();
        quoteKeysByIndex.clear();
        collected = [];
        stableEndPasses = 0;
        stableRankingPasses = 0;
        previousRankingSignature = null;
        if (priceTop1Goal) {
          firstPageTopConfirmed = false;
          firstPageQuoteKey = null;
        }
      }
      previousExpected = state.expectedCount;
      // Indexed cards allow a lazy/virtual list to be read across passes without filling gaps from API data.
      const trustworthyRead = state.indexed || state.atTop;
      if (trustworthyRead) {
        for (const { index, offer } of cards) byIndex.set(index, offer);
        for (const { index, quoteKey } of state.cards) quoteKeysByIndex.set(pageOffset + index, quoteKey);
      }
      const orderedObserved = [...byIndex.entries()].sort(([left], [right]) => left - right)
        .map(([, offer]) => offer).filter(validAutomatic);
      evidence.observed_offer_count = orderedObserved.length;
      // A virtualized quote must not count as a second offer after moving to another cached slot.
      const identifiedQuoteKeys = [...quoteKeysByIndex.values()].filter(Boolean);
      const cachedQuotesUnique = new Set(identifiedQuoteKeys).size === identifiedQuoteKeys.length;
      const orderValid = cachedQuotesUnique && cards.every(({ index }, position) => Number.isSafeInteger(index) && index >= pageOffset
        && (!position || index > cards[position - 1].index)) && orderedObserved.every((offer, index) => !index
        || (offer.currency === orderedObserved[index - 1].currency && offer.totalPrice >= orderedObserved[index - 1].totalPrice));
      const prefix = [];
      for (let index = 0; byIndex.has(index); index += 1) {
        const offer = byIndex.get(index);
        if (!validAutomatic(offer)) break;
        const previous = prefix[prefix.length - 1];
        if (previous && (offer.totalPrice < previous.totalPrice || offer.currency !== previous.currency)) break;
        prefix.push(offer);
      }
      // Only independently parsed, gap-free card slots may enter the returned automatic ranking.
      collected = prefix;
      // Another MM point must not satisfy the required MM provider and end the read before this zone's own offer.
      const providers = new Set(this.dropForeignMmOffers(prefix, fallbackLocation).map((offer) => normalizeProviderForComparison(offer.provider)));
      const requiredPresent = requiredProviders.every((provider) => providers.has(normalizeProviderForComparison(provider)));
      const controlsConfirmed = state.automaticConfirmed && state.priceConfirmed;
      if (priceTop1Goal && pageOffset === 0 && observedPage === 1 && state.atTop && !state.pending
        && controlsConfirmed && trustworthyRead && orderValid && prefix.length
        && state.cards[0]?.index === 0 && state.cards[0]?.quoteKey
        && state.cards[0]?.offer && identity(state.cards[0].offer) === identity(byIndex.get(0))) {
        firstPageTopConfirmed = true;
        firstPageQuoteKey = state.cards[0].quoteKey;
      }
      const currentPageOffersConfirmed = state.cards.length > 0 && state.cards.every(({ index, offer }) => {
        const accumulatedOffer = byIndex.get(pageOffset + index);
        return offer && accumulatedOffer && identity(offer) === identity(accumulatedOffer);
      });
      const priceTop1Covered = firstPageTopConfirmed && firstPageQuoteKey
        && quoteKeysByIndex.get(0) === firstPageQuoteKey && currentPageOffersConfirmed && prefix.length > 1
        && prefix.every((offer) => validAutomatic(offer) && normalizeCurrency(offer.currency) === "PLN")
        && prefix.some((offer) => this.isOwnMmOffer(offer, fallbackLocation))
        && prefix.some((offer) => !isMmCarsRentalProvider(offer.provider));
      const fullCount = state.expectedCount != null && state.expectedCount > 0
        && prefix.length === state.expectedCount && evidence.observed_offer_count === state.expectedCount
        && cards.some(({ index }) => index === state.expectedCount - 1);
      stableEndPasses = controlsConfirmed && trustworthyRead && orderValid && fullCount && state.atListEnd
        && !state.pagination?.nextAvailable && !state.pending ? stableEndPasses + 1 : 0;
      evidence.listing_complete = stableEndPasses >= 2;
      const rankingEligible = controlsConfirmed && trustworthyRead && orderValid && !state.pending && requiredPresent
        && (priceTop1Goal ? priceTop1Covered : providers.size >= 3);
      const rankingSignature = JSON.stringify(prefix.map(identity));
      stableRankingPasses = rankingEligible ? (previousRankingSignature === rankingSignature ? stableRankingPasses + 1 : 1) : 0;
      previousRankingSignature = rankingEligible ? rankingSignature : null;
      const stableRankingComplete = stableRankingPasses >= 2;
      evidence.ranking_complete = priceTop1Goal
        ? stableRankingComplete
        : stableRankingComplete || (providers.size > 0 && evidence.listing_complete);
      if (priceTop1Goal && stableRankingComplete && priceTop1Covered) {
        evidence.ranking_goal = "price_top1";
      } else {
        delete evidence.ranking_goal;
      }
      const requireFullListing = this.config.requireCompleteDomListing === true;
      if (evidence.listing_complete || (evidence.ranking_complete && !requireFullListing)) break;

      if ((!controlsConfirmed || !prefix.length) && controlAttempts < retryLimit + 1) {
        await bounded(this.prepareAutomaticDomSearch(page, deadline));
        controlAttempts += 1;
        await bounded(page.evaluate(() => window.scrollTo(0, 0)).catch(() => {}));
      } else if (!rankingEligible || requireFullListing) {
        const localEnd = Math.max(-1, ...state.cards.map(({ index }) => index));
        const pageFullyRead = localEnd >= 0 && prefix.length === pageOffset + localEnd + 1;
        const knownQuoteKeys = [...quoteKeysByIndex.values()];
        const priorPagesIdentified = knownQuoteKeys.length === prefix.length && knownQuoteKeys.every(Boolean)
          && new Set(knownQuoteKeys).size === knownQuoteKeys.length;
        const unresolvedIndex = prefix.length - pageOffset;
        if (controlsConfirmed && unresolvedIndex >= 0 && unresolvedIndex <= localEnd
          && !byIndex.get(prefix.length) && !state.pending) {
          await bounded(page.evaluate((index) => {
            const indexed = Array.from(document.querySelectorAll(".SearchList-Card"));
            const slots = (indexed.length ? indexed : Array.from(document.querySelectorAll(".SearchCar")))
              .filter((node) => node.getClientRects().length > 0 && window.getComputedStyle(node).visibility !== "hidden");
            const slot = slots.find((node) => node.getAttribute("data-search-list-card-index") === String(index))
              || (!indexed.length && slots.every((node) => !node.hasAttribute("data-search-list-card-index")) ? slots[index] : null);
            // Unknown cards must be independently reread in view, not filled from cached quotes or skipped.
            if (slot) slot.scrollIntoView({ block: "center" });
            else window.scrollTo(0, 0);
          }, unresolvedIndex).catch(() => {}));
        } else if (controlsConfirmed && trustworthyRead && orderValid && !state.pending && pageFullyRead && priorPagesIdentified
          && (!priceTop1Goal || firstPageTopConfirmed)
          && state.atListEnd && state.pagination?.nextAvailable) {
          // A changed page label alone must not count cached cards as independent offers on the next page.
          // The page can change even when Playwright reports a click timeout, so the transition is expected before clicking.
          pendingPage = { page: pageNumber + 1, offset: pageOffset + localEnd + 1,
            previousQuoteKeys: new Set(quoteKeysByIndex.values()), unchangedPasses: 0 };
          try {
            await bounded(page.locator(".Pagination-NavigationButton_next:visible").first().click({
              timeout: Math.max(1, Math.min(1500, deadline - Date.now()))
            }));
          } catch (error) {
            if (error.code === "DOM_READ_TIMEOUT") throw error;
          }
        } else if (!fullCount || !state.atListEnd) {
          await bounded(page.evaluate(() => {
            const slots = Array.from(document.querySelectorAll(".SearchList-Card, .SearchCar"))
              .filter((node) => node.getClientRects().length > 0 && window.getComputedStyle(node).visibility !== "hidden");
            const last = slots[slots.length - 1];
            window.scrollBy(0, Math.max(window.innerHeight * 0.8, (last?.getBoundingClientRect().bottom || 0) - window.innerHeight * 0.3));
          }).catch(() => {}));
        }
      }
      if (evidence.read_pass_count < maxPasses) {
        await bounded(page.waitForTimeout(Math.min(400 + Math.min(pass, 4) * 150, Math.max(0, deadline - Date.now()))));
      }
    }
    if (Date.now() >= deadline && !evidence.ranking_complete) {
      evidence.ranking_complete = false;
      evidence.listing_complete = false;
      budget.abandoned = true;
      const error = new Error("Rendered DOM read deadline exhausted.");
      error.code = "DOM_READ_TIMEOUT";
      throw error;
    }

    return dedupeOffers(collected);
  }

  async captureRecommendedRankingFromDom(page, location) {
    const failed = (reason) => ({ status: "failed", reason });
    let deadline = Date.now() + 10_000;
    const actionTimeout = () => Math.max(1, Math.min(1500, deadline - Date.now()));
    const bounded = (operation) => withinDomDeadline(operation, deadline);
    const getCardTextSignature = () => page.evaluate(() => {
      const isRendered = (node) => {
        if (!node?.getClientRects().length) return false;
        for (let element = node; element; element = element.parentElement) {
          const style = window.getComputedStyle(element);
          if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") return false;
        }
        return true;
      };
      const indexedCards = Array.from(document.querySelectorAll(".SearchList-Card"));
      const cards = (indexedCards.length ? indexedCards : Array.from(document.querySelectorAll(".SearchCar")))
        .filter(isRendered);
      return JSON.stringify(cards.map((slot) => {
        const card = slot.matches(".SearchCar") ? slot : slot.querySelector(".SearchCar") || slot;
        const text = String(card.innerText || card.textContent || "").replace(/\s+/g, " ").trim();
        return [slot.getAttribute("data-search-list-card-index") || "",
          slot.getAttribute("data-offer-id") || card.getAttribute("data-offer-id") || "", text];
      }));
    });
    const readDomSnapshot = async () => {
      let state = {};
      await bounded(this.extractOffersFromDom(page, location, { readState: state }));
      if (!state.atTop) {
        // The site can scroll down by itself after a page change: go back up and read again.
        await bounded(page.evaluate(() => window.scrollTo(0, 0)));
        state = {};
        await bounded(this.extractOffersFromDom(page, location, { readState: state }));
      }
      const identitySignature = JSON.stringify((state.cards || []).map(({ index, quoteKey, offer }) => [
        index,
        quoteKey || offer?.offerId || "",
        normalizeWhitespace(offer?.provider),
        normalizeWhitespace(offer?.carName)
      ]));
      return { state, identitySignature, textSignature: await bounded(getCardTextSignature()) };
    };
    const firstQuoteIdentity = (state) => {
      const firstCard = state.cards?.[0];
      if (firstCard?.quoteKey) return firstCard.quoteKey;
      const offerId = firstCard?.offer?.offerId;
      return offerId == null ? null : `id:${offerId}`;
    };
    const indexedTopConfirmed = (state) => state.atTop && state.indexed && state.cards?.[0]?.index === 0;
    const firstListPositionConfirmed = (state) => indexedTopConfirmed(state) && state.cards?.[0]?.index === 0
      && (!state.pagination || state.pagination.page === 1);
    let sort = null;
    let sortChanged = false;
    const readStableResultsPage = async (pageNumber, isSortShown, previousIdentity) => {
      const pageDeadline = Math.min(deadline, Date.now() + 4000);
      let previous = null;
      while (Date.now() < pageDeadline) {
        const snapshot = await readDomSnapshot();
        const { state, identitySignature, textSignature } = snapshot;
        const ready = state.automaticConfirmed && isSortShown(state) && !state.pending && indexedTopConfirmed(state)
          && state.pagination?.page === pageNumber && identitySignature !== previousIdentity;
        if (ready && previous?.identitySignature === identitySignature && previous.textSignature === textSignature) {
          return identitySignature;
        }
        previous = ready ? snapshot : null;
        await bounded(page.waitForTimeout(100));
      }
      return null;
    };
    const openResultsPage = async (pageNumber, isSortShown, previousIdentity) => {
      const button = page.locator(".Pagination .Pagination-Pages button.Pagination-Button")
        .filter({ hasText: new RegExp(`^${pageNumber}$`) }).first();
      if (!(await bounded(button.isVisible().catch(() => false)))) return null;
      // A click can get lost while the list rebuilds, or work although Playwright reports a timeout; the reads decide.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await bounded(button.click({ timeout: actionTimeout() })).catch((error) => {
          if (error.code === "DOM_READ_TIMEOUT") throw error;
        });
        await bounded(page.evaluate(() => window.scrollTo(0, 0)));
        const identity = await readStableResultsPage(pageNumber, isSortShown, previousIdentity);
        if (identity) return identity;
      }
      return null;
    };
    // One supplier can fill the whole first page in every order, so choosing Recommended changes nothing there.
    // The second page then has to prove that the list follows the chosen order: it must differ from the second page
    // of another order and come back with Recommended. Returns its identity and leaves the first page open, else null.
    const proveOrderOnSecondPage = async (recommendedValue, firstPageIdentity) => {
      const isRecommended = (state) => state.recommendedConfirmed;
      const secondPageAfterChoosing = async (value, isSortShown, openSecondPage) => {
        await bounded(sort.selectOption({ value }, { timeout: actionTimeout() }));
        await bounded(page.evaluate(() => window.scrollTo(0, 0)));
        const firstPage = await readStableResultsPage(1, isSortShown, openSecondPage);
        return firstPage && openResultsPage(2, isSortShown, firstPage);
      };
      const recommended = await openResultsPage(2, isRecommended, firstPageIdentity);
      if (!recommended) return null;
      let other = await secondPageAfterChoosing("SupplierRating",
        (state) => !state.priceConfirmed && !state.recommendedConfirmed, recommended);
      if (other === recommended) {
        other = await secondPageAfterChoosing("Price", (state) => state.priceConfirmed, recommended);
      }
      if (!other || other === recommended) return null;
      if (await secondPageAfterChoosing(recommendedValue, isRecommended, other) !== recommended) return null;
      return await openResultsPage(1, isRecommended, recommended) ? recommended : null;
    };

    try {
      await bounded(this.prepareAutomaticDomSearch(page, deadline));
      sort = page.locator("select[aria-label='Sort by']:visible, .SearchSorting-NativeSelectOverlay:visible").first();
      if (!(await bounded(sort.isVisible().catch(() => false)))) {
        return failed("recommended_sort_unavailable");
      }
      await bounded(page.evaluate(() => window.scrollTo(0, 0)));

      const topDeadline = Math.min(deadline - 3000, Date.now() + 800);
      let initialSnapshot = null;
      while (Date.now() < topDeadline) {
        initialSnapshot = await readDomSnapshot();
        if (indexedTopConfirmed(initialSnapshot.state)) break;
        await bounded(page.waitForTimeout(Math.min(100, Math.max(1, topDeadline - Date.now()))));
      }
      if (!initialSnapshot || !indexedTopConfirmed(initialSnapshot.state)) {
        return failed("recommended_list_position_unconfirmed");
      }
      if (!initialSnapshot.state.automaticConfirmed) {
        return failed("automatic_filter_unconfirmed");
      }
      if (!initialSnapshot.state.priceConfirmed) {
        return failed("price_sort_unconfirmed");
      }

      let firstPageIdentitySignature = null;
      if (initialSnapshot.state.pagination) {
        const pageNumber = initialSnapshot.state.pagination.page;
        if (pageNumber == null) {
          return failed("recommended_list_position_unconfirmed");
        }
        if (pageNumber > 1) {
          const pageOneButton = page.locator(".Pagination .Pagination-Pages button.Pagination-Button")
            .filter({ hasText: /^1$/ }).first();
          if (!(await bounded(pageOneButton.isVisible().catch(() => false)))
            || !(await bounded(pageOneButton.isEnabled().catch(() => false)))) {
            return failed("recommended_page_one_unavailable");
          }

          const pageTwoFirstQuoteIdentity = firstQuoteIdentity(initialSnapshot.state);
          if (!pageTwoFirstQuoteIdentity) {
            return failed("recommended_page_refresh_unconfirmed");
          }
          // The page can change even when Playwright reports a click timeout; the reads below confirm the transition.
          await bounded(pageOneButton.click({ timeout: actionTimeout() })).catch((error) => {
            if (error.code === "DOM_READ_TIMEOUT") throw error;
          });
          await bounded(page.evaluate(() => window.scrollTo(0, 0)));

          const pageOneDeadline = Math.min(deadline - 3000, Date.now() + 4000);
          let previousPageOneIdentity = null;
          let previousPageOneText = null;
          let stablePageOneReads = 0;
          while (Date.now() < pageOneDeadline) {
            const snapshot = await readDomSnapshot();
            if (!snapshot.state.automaticConfirmed) {
              return failed("automatic_filter_unconfirmed");
            }
            if (!snapshot.state.priceConfirmed) {
              return failed("price_sort_unconfirmed");
            }
            const currentFirstQuoteIdentity = firstQuoteIdentity(snapshot.state);
            if (!snapshot.state.pagination || snapshot.state.pagination.page !== 1
              || !firstListPositionConfirmed(snapshot.state) || snapshot.state.pending
              || !currentFirstQuoteIdentity || currentFirstQuoteIdentity === pageTwoFirstQuoteIdentity) {
              previousPageOneIdentity = null;
              previousPageOneText = null;
              stablePageOneReads = 0;
            } else if (snapshot.identitySignature === previousPageOneIdentity
              && snapshot.textSignature === previousPageOneText) {
              stablePageOneReads += 1;
            } else {
              previousPageOneIdentity = snapshot.identitySignature;
              previousPageOneText = snapshot.textSignature;
              stablePageOneReads = 1;
            }

            if (stablePageOneReads >= 2) {
              firstPageIdentitySignature = snapshot.identitySignature;
              break;
            }
            await bounded(page.waitForTimeout(Math.min(100, Math.max(1, pageOneDeadline - Date.now()))));
          }
          if (!firstPageIdentitySignature) {
            return failed("recommended_page_refresh_unconfirmed");
          }
        } else if (pageNumber !== 1 || !firstListPositionConfirmed(initialSnapshot.state)) {
          return failed("recommended_list_position_unconfirmed");
        }
      } else if (!firstListPositionConfirmed(initialSnapshot.state)) {
        return failed("recommended_list_position_unconfirmed");
      }

      let baselineIdentitySignature = null;
      let previousBaselineTextSignature = null;
      let stableBaselineReads = 0;
      for (let attempt = 0; attempt < 5 && Date.now() < deadline; attempt += 1) {
        const { state, identitySignature, textSignature } = await readDomSnapshot();
        if (!state.automaticConfirmed) {
          return failed("automatic_filter_unconfirmed");
        }
        if (!state.priceConfirmed) {
          return failed("price_sort_unconfirmed");
        }
        if (!firstListPositionConfirmed(state)) {
          return failed("recommended_list_position_unconfirmed");
        }
        if (firstPageIdentitySignature && identitySignature !== firstPageIdentitySignature) {
          return failed("recommended_page_refresh_unconfirmed");
        }
        if (state.pending) {
          previousBaselineTextSignature = null;
          stableBaselineReads = 0;
          await bounded(page.waitForTimeout(Math.min(250, Math.max(1, deadline - Date.now()))));
          continue;
        }
        if (textSignature === previousBaselineTextSignature) {
          stableBaselineReads += 1;
        } else {
          previousBaselineTextSignature = textSignature;
          stableBaselineReads = 1;
        }
        if (stableBaselineReads >= 2) {
          baselineIdentitySignature = identitySignature;
          break;
        }
        await bounded(page.waitForTimeout(Math.min(250, Math.max(1, deadline - Date.now()))));
      }
      if (baselineIdentitySignature == null) {
        return failed("price_results_not_stable");
      }

      const recommendedValue = await bounded(sort.evaluate((element) => {
        if (!(element instanceof HTMLSelectElement)) return "";
        const normalize = (value) => String(value || "").trim().toLowerCase();
        return Array.from(element.options).find((option) => normalize(option.value) === "recommended"
          || ["recommended", "najpopularniejsze"].includes(normalize(option.textContent)))?.value || "";
      }));
      if (!recommendedValue) {
        return failed("recommended_sort_unavailable");
      }

      sortChanged = true;
      await bounded(sort.selectOption({ value: recommendedValue }, { timeout: actionTimeout() }));
      await bounded(page.evaluate(() => window.scrollTo(0, 0)));
      let refreshConfirmed = false;
      const refreshDeadline = Math.min(deadline - 3000, Date.now() + 5000);
      while (Date.now() < refreshDeadline) {
        const { state, identitySignature } = await readDomSnapshot();
        if (!state.recommendedConfirmed) {
          return failed("recommended_sort_not_selected");
        }
        if (!state.automaticConfirmed) {
          return failed("automatic_filter_unconfirmed");
        }
        if (!firstListPositionConfirmed(state)) {
          return failed("recommended_list_position_unconfirmed");
        }
        if (!state.pending && identitySignature !== baselineIdentitySignature && identitySignature !== "[]") {
          refreshConfirmed = true;
          break;
        }
        await bounded(page.waitForTimeout(Math.min(100, Math.max(1, refreshDeadline - Date.now()))));
      }
      if (!refreshConfirmed) {
        deadline = Date.now() + 30_000;
        // From here on only the second page would mean that the list is not back on the first one.
        baselineIdentitySignature = await proveOrderOnSecondPage(recommendedValue, baselineIdentitySignature);
        if (!baselineIdentitySignature) {
          return failed("recommended_refresh_unconfirmed");
        }
      }
      await bounded(page.waitForLoadState("networkidle", {
        timeout: Math.max(1, Math.min(2000, deadline - Date.now()))
      }).catch(() => {}));

      let previousSignature = null;
      let stableReads = 0;
      let firstOffer = null;
      for (let attempt = 0; attempt < 5 && Date.now() < deadline; attempt += 1) {
        const { state, identitySignature, textSignature } = await readDomSnapshot();
        if (!state.recommendedConfirmed) {
          return failed("recommended_sort_not_selected");
        }
        if (!state.automaticConfirmed) {
          return failed("automatic_filter_unconfirmed");
        }
        if (!firstListPositionConfirmed(state)) {
          return failed("recommended_list_position_unconfirmed");
        }
        if (state.pending) {
          previousSignature = null;
          stableReads = 0;
          await bounded(page.waitForTimeout(Math.min(250, Math.max(1, deadline - Date.now()))));
          continue;
        }

        const currentOffer = state.cards?.[0]?.offer || null;
        if (identitySignature === baselineIdentitySignature || identitySignature === "[]") {
          stableReads = 0;
          previousSignature = null;
          await bounded(page.waitForTimeout(Math.min(250, Math.max(1, deadline - Date.now()))));
          continue;
        }
        if (textSignature === previousSignature) {
          stableReads += 1;
        } else {
          previousSignature = textSignature;
          stableReads = 1;
        }
        if (stableReads >= 2) {
          firstOffer = currentOffer;
          break;
        }
        await bounded(page.waitForTimeout(Math.min(250, Math.max(1, deadline - Date.now()))));
      }

      if (stableReads < 2) {
        return failed("recommended_results_not_stable");
      }
      if (!firstOffer || firstOffer.source !== "dom" || !normalizeWhitespace(firstOffer.provider)
        || !Number.isFinite(firstOffer.totalPrice) || firstOffer.totalPrice <= 0) {
        return failed("recommended_top_offer_missing");
      }
      if (normalizeCurrency(firstOffer.currency) !== "PLN") {
        return failed("recommended_top_offer_not_pln");
      }
      if (normalizeTransmission(firstOffer.transmission) !== "automatic") {
        return failed("recommended_top_offer_not_automatic");
      }

      return {
        status: "confirmed",
        sort: "Recommended",
        transmission: "automatic",
        top_offer: {
          provider_name: normalizeWhitespace(firstOffer.provider),
          total_price: firstOffer.totalPrice,
          currency: "PLN",
          transmission: "automatic",
          ...(isMmCarsRentalProvider(firstOffer.provider) && !this.isOwnMmOffer(firstOffer, location)
            ? { foreign_mm_station: firstOffer.pickupStation || "unknown" } : {})
        },
        observed_at: new Date().toISOString()
      };
    } catch (error) {
      return failed(error?.code === "DOM_READ_TIMEOUT"
        ? "recommended_observation_timeout"
        : "recommended_observation_failed");
    } finally {
      if (sortChanged) {
        await page.locator("select[aria-label='Sort by']:visible, .SearchSorting-NativeSelectOverlay:visible")
          .first().selectOption({ value: "Price" }, { timeout: 1000 }).catch(() => {});
      }
    }
  }

  async prepareAutomaticDomSearch(page, deadline) {
    if (Date.now() >= deadline) return;
    await this.acceptCookies(page, { deadline });
    if (Date.now() >= deadline) return;
    const timeout = () => Math.max(1, Math.min(1500, deadline - Date.now()));
    const checkbox = page.getByRole("checkbox", { name: /^automatic(?: transmission)?$/i }).first();
    if (await checkbox.isVisible().catch(() => false)) {
      await checkbox.setChecked(true, { timeout: timeout() }).catch(() => {});
    } else {
      const row = page.locator(".SearchFiltersGroup-FilterWrapper_transmission-a:visible").last();
      if (await row.isVisible().catch(() => false)) {
        const active = await row.locator(".SearchFiltersGroup-Filter_isActive").count().catch(() => 0);
        if (!active) await row.locator(".SearchFiltersGroup-Filter").first().click({ timeout: timeout() }).catch(() => {});
      }
    }
    const sort = page.locator("select[aria-label='Sort by']:visible, .SearchSorting-NativeSelectOverlay:visible").first();
    if (await sort.isVisible().catch(() => false)) {
      await sort.selectOption({ label: "Price" }, { timeout: timeout() }).catch(() => {});
    }
  }

  filterOffersByConfiguredTransmission(offers) {
    return filterOffersByTransmission(offers, this.config.transmissionFilter);
  }

  async captureFailureArtifacts(page, location) {
    const baseName = safeFilePart(location) || "location";
    const screenshotPath = path.join(this.config.artifactsDir, `${baseName}.png`);
    const htmlPath = path.join(this.config.artifactsDir, `${baseName}.html`);

    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    const html = await page.content().catch(() => "");
    if (html) {
      writeTextFile(htmlPath, html);
    }
  }
}

function firstDefinedString(values) {
  for (const value of values) {
    if (typeof value === "string" && normalizeWhitespace(value)) {
      return value;
    }
  }
  return "";
}

function clampNumber(value, fallback, min, max) {
  const parsed = Number(value);
  const base = Number.isFinite(parsed) ? parsed : fallback;
  return Math.max(min, Math.min(max, base));
}

function deterministicSample(...parts) {
  const rate = Number(parts.pop());
  const hash = crypto
    .createHash("sha1")
    .update(parts.map((part) => String(part ?? "")).join("|"))
    .digest("hex");
  const bucket = Number.parseInt(hash.slice(0, 8), 16) / 0xffffffff;
  return bucket < rate;
}

function isMmCarsRentalProvider(provider) {
  const normalized = normalizeWhitespace(provider)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ");
  return normalized.includes("mm cars rental");
}

function normalizeProviderForComparison(provider) {
  const normalized = normalizeWhitespace(provider).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return normalized === "discover cars choice" ? "discovercars choice" : normalized;
}

function daysBetweenIso(startDate, endDate) {
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  const days = Math.round((end - start) / 86400000);
  return Number.isFinite(days) && days > 0 ? days : 1;
}

function resolveGeoLocationOverride(location, configuredOverrides = {}) {
  const normalizedLocation = normalizeWhitespace(location).toLowerCase();
  const configuredEntry = Object.entries(configuredOverrides || {}).find(
    ([key]) => normalizeWhitespace(key).toLowerCase() === normalizedLocation
  );
  const raw = configuredEntry?.[1];
  const latitude = Number(raw?.latitude);
  const longitude = Number(raw?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return null;
  }
  return {
    latitude,
    longitude,
    radiusMeters: clampPositiveInteger(raw.radiusMeters ?? raw.radius_meters, 20_000, 1_000, 100_000),
    geoLocationName: normalizeWhitespace(raw.geoLocationName || raw.geo_location_name || location)
  };
}

function buildGeoSearchPayload(config, geoLocation) {
  const pickupTime = normalizeWhitespace(config.pickupTime || "11:00");
  const dropoffTime = normalizeWhitespace(config.dropoffTime || "11:00");
  return {
    is_drop_off: false,
    pick_up_country_id: 0,
    pick_up_city_id: 0,
    pick_up_location_id: 0,
    pickup_id: 0,
    drop_off_country_id: 0,
    drop_off_city_id: 0,
    drop_off_location_id: 0,
    dropoff_id: 0,
    pickup_from: `${config.pickupDate} ${pickupTime}`,
    pickup_to: `${config.dropoffDate} ${dropoffTime}`,
    pick_time: pickupTime,
    drop_time: dropoffTime,
    driver_age: String(Number.isFinite(config.driverAge) ? config.driverAge : 30),
    residence_country: normalizeCountryCode(config.residenceCountry) || "PL",
    partnerID: 0,
    excludeLocations: 0,
    recent_search: 0,
    isWhitelabel: false,
    latitude: geoLocation.latitude,
    longitude: geoLocation.longitude,
    radius_meters: geoLocation.radiusMeters,
    geo_location_name: geoLocation.geoLocationName
  };
}

function searchApiPayloadMatchesPeriod(payload, config) {
  const offers = Array.isArray(payload?.data?.offers) ? payload.data.offers : [];
  const expectedPickup = `${config.pickupDate}T${normalizeWhitespace(config.pickupTime || "11:00")}:00`;
  const expectedDropoff = `${config.dropoffDate}T${normalizeWhitespace(config.dropoffTime || "11:00")}:00`;

  for (const offer of offers) {
    const pickup = normalizeWhitespace(offer?.pickupClosingInfo?.pickupDatetime);
    const dropoff = normalizeWhitespace(offer?.pickupClosingInfo?.dropoffDatetime);
    if (pickup && !pickup.startsWith(expectedPickup)) {
      return false;
    }
    if (dropoff && !dropoff.startsWith(expectedDropoff)) {
      return false;
    }
  }
  return true;
}

function transmissionFromSearchApiOffer(offer) {
  const automaticFlag = offer?.vehicle?.specifications?.isAutomaticTransmission;
  if (automaticFlag === 1 || automaticFlag === true || automaticFlag === "1") {
    return "automatic";
  }
  if (automaticFlag === 0 || automaticFlag === false || automaticFlag === "0") {
    return "manual";
  }

  return normalizeTransmission(offer?.vehicle?.sipp || offer?.sipp || "");
}

function extractOffersFromSearchApiPayload(payload, fallbackLocation, sourceUrl = "api") {
  const rawOffers = Array.isArray(payload?.data?.offers) ? payload.data.offers : [];
  const offers = [];

  for (const offer of rawOffers) {
    if (!offer || typeof offer !== "object") {
      continue;
    }

    const supplierName = normalizeWhitespace(offer.supplier?.name || offer.provider?.name || offer.company?.name || "");
    // DiscoverCars choice is an anonymous competitor; one spelling keeps API and DOM rankings comparable.
    const provider = /^discover\s*cars\s*choice$/i.test(supplierName) ? "DiscoverCars choice" : supplierName;
    if (!provider) {
      continue;
    }

    const parsedMoney = firstMoney([
      offer.price,
      offer.price?.formatted,
      offer.price?.raw,
      offer.totalPrice,
      offer.pricing?.total
    ]);
    if (!parsedMoney || !Number.isFinite(parsedMoney.value)) {
      continue;
    }

    const transmission = transmissionFromSearchApiOffer(offer);
    offers.push({
      provider,
      providerRating: firstRating([
        offer.supplier?.rating?.score,
        offer.supplier?.rating,
        offer.supplierRating,
        offer.rating
      ]),
      totalPrice: parsedMoney.value,
      currency: normalizeCurrency(parsedMoney.currency || "PLN"),
      location: normalizeWhitespace(
        firstDefinedString([
          offer.location?.name,
          offer.location?.title,
          offer.location?.city,
          fallbackLocation
        ])
      ) || fallbackLocation,
      pickupStation: normalizeWhitespace(offer.location?.name) || null,
      carName: normalizeWhitespace(offer.vehicle?.carName || offer.vehicle?.name || offer.carName || "") || null,
      transmission: transmission || null,
      source: sourceUrl === "script" ? "script" : "api",
      sourceUrl,
      offerId: offer.offerId ?? offer.id ?? null,
      sipp: normalizeWhitespace(offer.vehicle?.sipp || offer.sipp || "") || null
    });
  }

  return dedupeOffers(offers);
}

async function fetchJson(url, timeoutMs, currency = "PLN", retries = 2, requestOptions = {}) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), clampPositiveInteger(timeoutMs, 45000, 5000, 180000));
    try {
      const response = await fetch(url, {
        ...requestOptions,
        signal: controller.signal,
        headers: {
          accept: "application/json",
          "user-agent": "Mozilla/5.0 DiscoverCars scraper",
          cookie: `currency=${normalizeCurrency(currency || "PLN") || "PLN"}`,
          ...(requestOptions.headers || {})
        }
      });
      if (!response.ok) {
        const error = new Error(`DiscoverCars API returned HTTP ${response.status}.`);
        error.retryable = response.status === 429 || response.status >= 500;
        throw error;
      }
      return await response.json();
    } catch (error) {
      if (attempt >= retries || error?.retryable === false) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * (2 ** attempt)));
    } finally {
      clearTimeout(timeout);
    }
  }
}

function normalizeRatingValue(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 10) {
    return null;
  }

  return Number(parsed.toFixed(1));
}

function parseRatingValue(rawValue) {
  if (rawValue == null) {
    return null;
  }

  if (typeof rawValue === "number") {
    return normalizeRatingValue(rawValue);
  }

  if (typeof rawValue === "string") {
    const matches = normalizeWhitespace(rawValue).replace(",", ".").match(/\d+(?:\.\d+)?/g) || [];
    for (const match of matches) {
      const rating = normalizeRatingValue(match);
      if (rating != null) {
        return rating;
      }
    }
    return null;
  }

  if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
    const preferredKeys = [
      "rating",
      "score",
      "value",
      "average",
      "averageScore",
      "reviewScore",
      "supplierRating",
      "providerRating"
    ];

    for (const key of preferredKeys) {
      const rating = parseRatingValue(rawValue[key]);
      if (rating != null) {
        return rating;
      }
    }

    for (const [key, value] of Object.entries(rawValue)) {
      if (!/rating|score|review/i.test(key)) {
        continue;
      }
      const rating = parseRatingValue(value);
      if (rating != null) {
        return rating;
      }
    }
  }

  return null;
}

function firstRating(values) {
  for (const value of values) {
    const rating = parseRatingValue(value);
    if (rating != null) {
      return rating;
    }
  }
  return null;
}

function firstMoney(values) {
  for (const value of values) {
    let parsed = null;
    if (typeof value === "number" && Number.isFinite(value)) {
      parsed = parseMoney(value);
    } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const formattedCandidate = firstDefinedString([
        value.formatted,
        value.display,
        value.price
      ]);
      if (formattedCandidate) {
        parsed = parseMoney(formattedCandidate, normalizeCurrency(firstDefinedString([value.currency, value.curr])));
      }
      if (parsed) {
        return parsed;
      }

      const numericCandidate = [value.raw, value.amount, value.total, value.value]
        .find((item) => typeof item === "number" && Number.isFinite(item));

      if (numericCandidate != null) {
        parsed = parseMoney(numericCandidate, normalizeCurrency(firstDefinedString([value.currency, value.curr])));
      } else {
        parsed = parseMoney(firstDefinedString([
          value.amount,
          value.total,
          value.value,
          value.formatted,
          value.display,
          value.price
        ]));
      }
    } else {
      parsed = parseMoney(value);
    }

    if (parsed) {
      return parsed;
    }
  }
  return null;
}

function monthName(dateParts) {
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    timeZone: "UTC"
  }).format(new Date(Date.UTC(dateParts.year, dateParts.month - 1, dateParts.day)));
}

function addIndexToBucketMap(map, mapKey, idx) {
  const list = map.get(mapKey);
  if (!list) {
    map.set(mapKey, [idx]);
    return;
  }
  const last = list[list.length - 1];
  if (idx > last) {
    list.push(idx);
    return;
  }
  if (idx === last) {
    return;
  }
  let pos = list.length - 1;
  while (pos > 0 && list[pos - 1] > idx) {
    pos -= 1;
  }
  if (pos > 0 && list[pos - 1] === idx) {
    return;
  }
  list.splice(pos, 0, idx);
}

function dedupeOffers(offers) {
  const seen = new Map();
  const unique = [];
  const meta = [];
  let mutatedMatchKey = false;

  for (const offer of offers) {
    const provider = normalizeWhitespace(offer.provider);
    if (!provider || !Number.isFinite(offer.totalPrice)) {
      continue;
    }

    const location = normalizeWhitespace(offer.location);
    const providerKey = provider.toLowerCase();
    const locationKey = location.toLowerCase();
    const currencyKey = normalizeCurrency(offer.currency);
    const transmissionKey = normalizeTransmission(offer.transmission);
    const carKey = normalizeWhitespace(offer.carName || offer.car_name).toLowerCase();
    const key = `${providerKey.length}:${providerKey}|${locationKey.length}:${locationKey}|${currencyKey.length}:${currencyKey}|${transmissionKey.length}:${transmissionKey}|${carKey.length}:${carKey}`;
    const offerId = offer.offerId ?? null;
    const offerIdStr = offerId != null ? String(offerId) : null;
    const offerSipp = offer.sipp ? normalizeWhitespace(offer.sipp).toUpperCase() : null;
    let offerStationNorm;
    const getOfferStationNorm = () => {
      if (offerStationNorm === undefined) {
        offerStationNorm = offer.pickupStation ? normalizeStationName(offer.pickupStation) : "";
      }
      return offerStationNorm;
    };

    let bucket = seen.get(key);
    if (!bucket) {
      bucket = { byOfferId: new Map(), byPrice: new Map() };
      seen.set(key, bucket);
    }

    const matchesCandidate = (index) => {
      const existing = unique[index];
      const m = meta[index];
      if (offerSipp !== null && m.sipp !== null && offerSipp !== m.sipp) {
        return false;
      }
      if (offerIdStr !== null && m.offerIdStr !== null && m.offerIdStr === offerIdStr) {
        return true;
      }
      if (offer.totalPrice !== existing.totalPrice) {
        return false;
      }
      if (offerIdStr !== null && m.offerIdStr !== null) {
        return false;
      }
      if (offer.pickupStation && existing.pickupStation) {
        if (m.stationNorm === undefined) {
          m.stationNorm = normalizeStationName(existing.pickupStation);
        }
        if (getOfferStationNorm() !== m.stationNorm) {
          return false;
        }
      }
      return true;
    };

    let duplicate = null;
    if (offerIdStr !== null) {
      const idList = bucket.byOfferId.get(offerIdStr);
      if (idList) {
        for (let i = 0; i < idList.length; i += 1) {
          if (matchesCandidate(idList[i])) {
            duplicate = idList[i];
            break;
          }
        }
      }
      const priceList = bucket.byPrice.get(offer.totalPrice);
      if (priceList) {
        for (let i = 0; i < priceList.length; i += 1) {
          const idx = priceList[i];
          if (duplicate !== null && idx >= duplicate) {
            break;
          }
          if (meta[idx].offerIdStr === null && matchesCandidate(idx)) {
            duplicate = idx;
            break;
          }
        }
      }
    } else {
      const priceList = bucket.byPrice.get(offer.totalPrice);
      if (priceList) {
        for (let i = 0; i < priceList.length; i += 1) {
          if (matchesCandidate(priceList[i])) {
            duplicate = priceList[i];
            break;
          }
        }
      }
    }

    if (duplicate != null) {
      const existing = unique[duplicate];
      const prevPrice = existing.totalPrice;
      const prevOfferIdStr = meta[duplicate].offerIdStr;
      const prevSipp = meta[duplicate].sipp;
      const prevPickupStation = existing.pickupStation;
      // A rendered observation takes precedence over auxiliary data for the same offer.
      if (offer.source === "dom" || existing.source !== "dom") {
        const mergedOfferId = offerId ?? existing.offerId;
        const mergedPickupStation = offer.pickupStation
          || (offer.source === "dom" && existing.source !== "dom" ? null : existing.pickupStation)
          || null;
        const merged = {
          ...existing,
          ...offer,
          provider,
          location,
          offerId: mergedOfferId,
          pickupStation: mergedPickupStation
        };
        unique[duplicate] = merged;
        const nextOfferIdStr = mergedOfferId != null ? String(mergedOfferId) : null;
        const nextSipp = merged.sipp ? normalizeWhitespace(merged.sipp).toUpperCase() : null;
        meta[duplicate] = {
          sipp: nextSipp,
          offerIdStr: nextOfferIdStr,
          stationNorm: undefined
        };
        if (nextOfferIdStr !== prevOfferIdStr || merged.totalPrice !== prevPrice || nextSipp !== prevSipp || mergedPickupStation !== prevPickupStation) {
          mutatedMatchKey = true;
        }
        if (nextOfferIdStr !== null && nextOfferIdStr !== prevOfferIdStr) {
          addIndexToBucketMap(bucket.byOfferId, nextOfferIdStr, duplicate);
        }
        if (merged.totalPrice !== prevPrice) {
          addIndexToBucketMap(bucket.byPrice, merged.totalPrice, duplicate);
        }
      } else if (existing.offerId == null && offerId != null) {
        existing.offerId = offerId;
        meta[duplicate].offerIdStr = offerIdStr;
        mutatedMatchKey = true;
        addIndexToBucketMap(bucket.byOfferId, offerIdStr, duplicate);
      }
      continue;
    }

    const idx = unique.length;
    unique.push({
      ...offer,
      provider,
      providerRating: Number.isFinite(offer.providerRating) ? Number(offer.providerRating) : null,
      location,
      offerId
    });
    meta.push({ sipp: offerSipp, offerIdStr, stationNorm: offerStationNorm });
    if (offerIdStr !== null) {
      addIndexToBucketMap(bucket.byOfferId, offerIdStr, idx);
    }
    addIndexToBucketMap(bucket.byPrice, offer.totalPrice, idx);
  }

  if (!mutatedMatchKey) {
    IDEMPOTENT_DEDUPED_OFFERS.add(unique);
  }
  return unique;
}

function selectBestOffersByProvider(offers, fallbackLocation, maxProviders, forcedProviderNames) {
  const byProvider = new Map();

  for (const offer of offers) {
    const provider = normalizeWhitespace(offer.provider);
    if (!provider || !Number.isFinite(offer.totalPrice)) {
      continue;
    }

    const normalizedOffer = {
      ...offer,
      provider,
      providerRating: Number.isFinite(offer.providerRating) ? Number(offer.providerRating) : null,
      totalPrice: offer.totalPrice,
      currency: normalizeCurrency(offer.currency),
      location: normalizeWhitespace(fallbackLocation || offer.location),
      source: normalizeWhitespace(offer.source),
      carName: normalizeWhitespace(offer.carName || offer.car_name || "") || null,
      transmission: normalizeTransmission(offer.transmission) || null,
      sourceUrl: normalizeWhitespace(offer.sourceUrl || offer.source_url || "") || null
    };

    const providerKey = provider.toLowerCase();
    const existing = byProvider.get(providerKey);
    if (!existing || normalizedOffer.totalPrice < existing.totalPrice) {
      byProvider.set(providerKey, normalizedOffer);
    }
  }

  const sorted = [...byProvider.values()].sort((left, right) => left.totalPrice - right.totalPrice);
  const limit = Number.isFinite(maxProviders) && maxProviders > 0 ? maxProviders : sorted.length;
  const selected = sorted.slice(0, limit);

  const forcedProviders = Array.isArray(forcedProviderNames) ? forcedProviderNames : [];
  for (const forcedProvider of forcedProviders) {
    const forcedKey = normalizeWhitespace(forcedProvider).toLowerCase();
    if (!forcedKey) {
      continue;
    }

    const alreadyIncluded = selected.some(
      (item) => normalizeWhitespace(item.provider).toLowerCase() === forcedKey
    );
    if (alreadyIncluded) {
      continue;
    }

    const forcedOffer = byProvider.get(forcedKey);
    if (forcedOffer) {
      selected.push(forcedOffer);
    }
  }

  return selected.sort((left, right) => left.totalPrice - right.totalPrice);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function firstExistingPath(candidates) {
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function dedupeLocationCandidates(candidates) {
  const seen = new Set();
  const unique = [];

  for (const candidate of candidates) {
    const placeId = Number.parseInt(candidate?.placeID, 10);
    if (!Number.isFinite(placeId)) {
      continue;
    }
    if (seen.has(placeId)) {
      continue;
    }
    seen.add(placeId);
    unique.push({ ...candidate, placeID: placeId });
  }

  return unique;
}

function normalizeCurrency(value) {
  if (!value) {
    return "";
  }

  const normalized = String(value).toUpperCase();
  if (normalized === "ZŁ" || normalized === "ZĹ" || normalized === "ZL") {
    return "PLN";
  }
  if (value === "$") {
    return "USD";
  }
  if (value === "€" || value === "â‚¬") {
    return "EUR";
  }
  if (value === "£" || value === "ÂŁ") {
    return "GBP";
  }
  return normalized;
}

function decodeSqPayload(rawSq) {
  try {
    const decoded = decodeURIComponent(String(rawSq));
    const json = Buffer.from(decoded, "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function encodeSqPayload(payload) {
  const json = JSON.stringify(payload);
  return encodeURIComponent(Buffer.from(json, "utf8").toString("base64"));
}

function normalizeCountryCode(value) {
  const normalized = normalizeWhitespace(value).toUpperCase();
  if (/^[A-Z]{2}$/.test(normalized)) {
    return normalized;
  }

  const mapping = {
    POLAND: "PL",
    GERMANY: "DE",
    FRANCE: "FR",
    ITALY: "IT",
    SPAIN: "ES",
    PORTUGAL: "PT",
    CZECHIA: "CZ",
    "CZECH REPUBLIC": "CZ",
    SLOVAKIA: "SK",
    HUNGARY: "HU",
    ROMANIA: "RO",
    LITHUANIA: "LT",
    LATVIA: "LV",
    ESTONIA: "EE",
    SWEDEN: "SE",
    NORWAY: "NO",
    DENMARK: "DK",
    FINLAND: "FI",
    IRELAND: "IE",
    "UNITED KINGDOM": "GB",
    UK: "GB",
    "GREAT BRITAIN": "GB",
    "UNITED STATES": "US",
    USA: "US",
    CANADA: "CA",
    AUSTRALIA: "AU",
    "NEW ZEALAND": "NZ",
    NEWZEALAND: "NZ"
  };

  return mapping[normalized] || "";
}

module.exports = {
  buildGeoSearchPayload,
  createSharedBrowserProvider,
  dedupeOffers,
  DiscoverCarsScraper,
  extractOffersFromSearchApiPayload,
  normalizeProviderForComparison,
  resolveGeoLocationOverride,
  searchApiPayloadMatchesPeriod
};
