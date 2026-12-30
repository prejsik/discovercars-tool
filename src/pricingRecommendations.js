const fs = require("fs");
const path = require("path");
const {
  mergeBrokerMarkupCalibration,
  prepareBrokerMarkupCalibration,
  resolveBrokerMarkupCalibration,
  siteToImportRate, importToSiteRate, fixedMarkupFields
} = require("./brokerMarkupCalibration");
const {
  DEFAULT_PRICING_RULES, compileMandatoryScopedFloors, compileMandatoryZoneFloors, realDate,
  resolveCompiledGroupFloorPlnDay, resolveCompiledScopedFloorPlnDay,
  resolveMandatoryZoneFloorPlnDay, validateMandatoryZoneFloorsPlnDay,
  resolveLocationTypeFloorPlnDay, validateLocationTypeFloorsPlnDay,
  validateMandatoryGroupFloorsPlnDay,
  resolveMandatoryScopedFloorPlnDay, validateMandatoryScopedFloorsPlnDay, prepareMandatoryScopedFloors,
  resolveMandatoryGroupFloorPlnDay
} = require("./pricingRules");
const { buildLocationZones, loadLocationRegistry } = require("./locationRegistry");
const { buildCurrentMarkupEvidence, hasMarkupConflict, keyOf: markupKey } = require("./currentBrokerMarkup");
const { buildObservationKey, buildTop1RateSignalIndex } = require("./top1RateSignals");

const DEFAULT_OPTIONS = {
  ...DEFAULT_PRICING_RULES,
  forceTop1: false,
  brokerMarkupCalibration: {
    enabled: false,
    defaultMultiplier: 1
  },
};

const API_ONLY_CONSTRAINT_RENTAL_DAYS = new Set([9, 11, 12]);
const API_ONLY_CONSTRAINT_SOURCE_STATUSES = new Set([
  "api_unverified", "dom_confirmed", "dom_fallback", "dom_only", "api_dom_conflict_dom_used"
]);
const API_ONLY_CONSTRAINT_REPAIR_SOURCE_STATUSES = new Set([
  "api_dom_conflict_api_used", "dom_validation_failed_api_used"
]);
const API_ONLY_CONSTRAINT_PRIOR_TYPES = new Set(["force_top1_maintain", "force_top1_undercut", "minimum_fallback"]);
const MAX_API_ONLY_CONSTRAINT_SOURCE_AGE_MS = 12 * 60 * 60 * 1000;

function normalizeProviderName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ");
}

function isMmCarsProvider(value) {
  return normalizeProviderName(value).includes("mm cars rental");
}

function normalizeScenarios(payload) {
  if (Array.isArray(payload?.scenarios) && payload.scenarios.length) {
    return payload.scenarios;
  }
  return payload ? [payload] : [];
}

function pickupDay(value) {
  const date = String(value || '').slice(0, 10);
  if (!realDate(date)) return null;
  const y = +date.slice(0, 4);
  if (y < 100) return Date.parse(`${date}T00:00:00Z`) / 86400000;
  return Date.UTC(y, +date.slice(5, 7) - 1, +date.slice(8, 10)) / 86400000;
}

function isRecommendedDateInScope(date, options) {
  const first = pickupDay(options?.recommendedWindowStartDate);
  const day = pickupDay(date);
  return first !== null && day !== null && day >= first && day < first + 20;
}

function toDailyRate(offer) {
  const totalPrice = Number(offer?.total_price);
  if (!Number.isFinite(totalPrice)) {
    return null;
  }

  const rentalDays = Number(offer?.rental_days);
  const divisor = Number.isFinite(rentalDays) && rentalDays > 0 ? rentalDays : 1;
  return totalPrice / divisor;
}

function roundRate(value, options) {
  const increment = Number(options.roundingIncrementPlnDay);
  if (!Number.isFinite(increment) || increment <= 0) {
    return Number(value.toFixed(2));
  }

  return Number((Math.floor((value + Number.EPSILON * 100) / increment) * increment).toFixed(2));
}

function validateApiOnlyConstraintRentalDays(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || new Set(value).size !== value.length
    || Array.from(value).some((days) => !Number.isSafeInteger(days) || !API_ONLY_CONSTRAINT_RENTAL_DAYS.has(days))) {
    throw new Error("apiOnlyConstraintRentalDays must be a unique array of integer values from 9, 11 and 12.");
  }
  return value;
}

function hasValidApiOnlyConstraintEvidence(recommendation, now) {
  const repairAudit = recommendation.api_constraint_repair || {};
  const recommendationType = recommendation.api_recommendation_type
    || repairAudit.original_recommendation_type || recommendation.recommendation_type;
  const siteCap = repairAudit.original_site_cap_rate_pln_day ?? recommendation.site_cap_rate_pln_day;
  const maximumImport = repairAudit.original_maximum_import_rate_pln_day ?? recommendation.maximum_import_rate_pln_day;
  const generatedAt = recommendation.source_generated_at;
  const timezoneDateTime = typeof generatedAt === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(generatedAt)
    ? Date.parse(generatedAt) : NaN;
  const age = (Number.isFinite(now) ? now : NaN) - timezoneDateTime;
  const positiveFields = [
    siteCap,
    maximumImport,
    recommendation.mm_rate_pln_day,
    recommendation.benchmark_rate_pln_day
  ];
  return API_ONLY_CONSTRAINT_PRIOR_TYPES.has(recommendationType)
    && typeof recommendation.mm_provider === "string" && isMmCarsProvider(recommendation.mm_provider)
    && typeof recommendation.benchmark_provider === "string" && Boolean(recommendation.benchmark_provider.trim())
    && !isMmCarsProvider(recommendation.benchmark_provider)
    && Number.isFinite(timezoneDateTime) && age >= 0 && age <= MAX_API_ONLY_CONSTRAINT_SOURCE_AGE_MS
    && typeof recommendation.source_run_id === "string" && Boolean(recommendation.source_run_id.trim())
    && String(recommendation.currency || "").trim().toUpperCase() === "PLN"
    && positiveFields.every((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
}

function hasValidApiOnlyConstraintSource(recommendation, now) {
  const status = typeof recommendation.source_validation_status === "string"
    ? recommendation.source_validation_status.trim() : "";
  return API_ONLY_CONSTRAINT_SOURCE_STATUSES.has(status)
    && hasValidApiOnlyConstraintEvidence(recommendation, now);
}

function isApiOnlyConstraintRepairEligible(item, options = {}, now = Date.now()) {
  const selectedDays = validateApiOnlyConstraintRentalDays(options?.apiOnlyConstraintRentalDays);
  const sourceStatus = typeof item?.source_validation_status === "string"
    ? item.source_validation_status.trim() : "";
  const policy = options?.excelPolicy;
  const date = String(item?.start_date || item?.pickup_date || "").slice(0, 10);
  if (!item || options?.recommendedFallbackToMinimum !== true
    || !Number.isSafeInteger(item.rental_days) || !selectedDays.includes(item.rental_days)
    || !["increase", "decrease"].includes(item.action)
    || !API_ONLY_CONSTRAINT_REPAIR_SOURCE_STATUSES.has(sourceStatus)
    || !policy || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || policy.protected_rate_periods?.some(period => period.start_date <= date && date <= period.end_date)
    || (item.group && (!policy.apply_groups?.includes(item.group) || policy.excluded_groups?.includes(item.group)))) {
    return false;
  }
  const repairAudit = item.api_constraint_repair;
  if (item.recommendation_type === "api_constraint_repair_pending"
    && (repairAudit?.status !== "pending"
      || repairAudit.source_validation_status !== sourceStatus
      || repairAudit.source_run_id !== item.source_run_id
      || repairAudit.original_recommendation_type !== item.api_recommendation_type)) return false;
  return hasValidApiOnlyConstraintEvidence(item, now);
}

function hasApiOnlyConstraintRepairMarker(item) {
  return Boolean(item && (item.requires_dom_constraint_repair === true
    || item.recommendation_type === "api_constraint_repair_pending"
    || item.data_quality_status === "api_constraint_repair_pending"
    || item.verification_scope === "api_constraint_dom_repair"
    || item.api_constraint_repair?.status === "pending"));
}

function isCanonicalApiOnlyConstraintRepairPending(item, options = {}, now = Date.now()) {
  const audit = item?.api_constraint_repair;
  return hasApiOnlyConstraintRepairMarker(item)
    && ["increase", "decrease"].includes(item.action)
    && item.recommendation_type === "api_constraint_repair_pending"
    && item.data_quality_status === "api_constraint_repair_pending"
    && item.requires_dom_constraint_repair === true
    && item.verification_scope === "api_constraint_dom_repair"
    && item.requires_popularity_verification === false
    && typeof item.api_requires_popularity_verification === "boolean"
    && item.api_recommendation_type === audit?.original_recommendation_type
    && item.source_validation_status === audit?.source_validation_status
    && item.source_run_id === audit?.source_run_id
    && audit?.status === "pending"
    && Array.isArray(audit.source_validation_reasons)
    && item.suggested_rate_pln_day === null
    && item.maximum_import_rate_pln_day === null
    && item.site_target_rate_pln_day === null
    && item.site_cap_rate_pln_day === null
    && item.predicted_site_rate_pln_day === null
    && item.target_rank === null
    && item.change_pln_day === null
    && isApiOnlyConstraintRepairEligible(item, options, now);
}

function buildApiOnlyConstraintRepairPending(item) {
  const originalType = item.recommendation_type ?? null;
  const originalPopularityVerification = item.requires_popularity_verification === true;
  const result = { ...item };
  for (const key of Object.keys(result)) {
    if (/^dom_.*(?:verif|status|repric)/i.test(key)) delete result[key];
  }
  return {
    ...result,
    action: item.action,
    recommendation_type: "api_constraint_repair_pending",
    data_quality_status: "api_constraint_repair_pending",
    requires_dom_constraint_repair: true,
    verification_scope: "api_constraint_dom_repair",
    api_recommendation_type: originalType,
    api_requires_popularity_verification: originalPopularityVerification,
    api_constraint_repair: {
      status: "pending",
      source_validation_status: item.source_validation_status,
      source_validation_reasons: Array.isArray(item.source_validation_reasons) ? [...item.source_validation_reasons] : [],
      source_run_id: item.source_run_id,
      original_recommendation_type: originalType,
      original_site_cap_rate_pln_day: item.site_cap_rate_pln_day,
      original_maximum_import_rate_pln_day: item.maximum_import_rate_pln_day
    },
    target_rank: null,
    reason: "API-only source validation failed; one bounded DOM repair is required before these prices can be used.",
    suggested_rate_pln_day: null,
    site_target_rate_pln_day: null,
    site_cap_rate_pln_day: null,
    maximum_import_rate_pln_day: null,
    predicted_site_rate_pln_day: null,
    requires_popularity_verification: false,
    change_pln_day: null
  };
}

function applyApiOnlyConstraintPolicy(item, options = {}, now = Date.now()) {
  const selectedDays = validateApiOnlyConstraintRentalDays(options?.apiOnlyConstraintRentalDays);
  if (hasApiOnlyConstraintRepairMarker(item)) {
    if (isCanonicalApiOnlyConstraintRepairPending(item, options, now)) return item;
    const result = { ...item };
    for (const key of Object.keys(result)) {
      if (/^dom_.*(?:verif|status|repric)/i.test(key)) delete result[key];
    }
    const originalType = item.api_recommendation_type
      ?? item.api_constraint_repair?.original_recommendation_type
      ?? (item.recommendation_type === "api_constraint_repair_pending" ? null : item.recommendation_type ?? null);
    delete result.requires_dom_constraint_repair;
    delete result.api_constraint_repair;
    return {
      ...result,
      action: "hold",
      recommendation_type: "api_constraint_only",
      verification_scope: "api_only_constraint",
      api_recommendation_type: originalType,
      api_requires_popularity_verification: item.api_requires_popularity_verification === true
        || (item.recommendation_type !== "api_constraint_repair_pending" && item.requires_popularity_verification === true),
      target_rank: null,
      reason: "API-only constraint unavailable: malformed DOM repair metadata; price authorization is blocked.",
      suggested_rate_pln_day: null,
      site_target_rate_pln_day: null,
      site_cap_rate_pln_day: null,
      maximum_import_rate_pln_day: null,
      predicted_site_rate_pln_day: null,
      data_quality_status: "api_constraint_unavailable",
      requires_popularity_verification: false,
      change_pln_day: 0
    };
  }
  if (!item || typeof item !== "object" || options?.recommendedFallbackToMinimum !== true
    || !Number.isSafeInteger(item.rental_days) || !selectedDays.includes(item.rental_days)
    || !["increase", "decrease"].includes(item.action)) {
    return item;
  }

  if (isApiOnlyConstraintRepairEligible(item, options, now)) {
    return buildApiOnlyConstraintRepairPending(item);
  }

  const sourceAvailable = hasValidApiOnlyConstraintSource(item, now);
  const apiRecommendationType = item.recommendation_type ?? null;
  const apiRequiresPopularityVerification = item.requires_popularity_verification === true;
  const result = { ...item };
  for (const key of Object.keys(result)) {
    if (/^dom_.*(?:verif|status|repric)/i.test(key)) delete result[key];
  }

  return {
    ...result,
    source_validation_status: typeof item.source_validation_status === "string" ? item.source_validation_status : null,
    action: "hold",
    recommendation_type: "api_constraint_only",
    verification_scope: "api_only_constraint",
    api_recommendation_type: apiRecommendationType,
    api_requires_popularity_verification: apiRequiresPopularityVerification,
    target_rank: null,
    reason: sourceAvailable
      ? "Ograniczenie API-only ze zredukowanego zrodla; niezweryfikowane w DOM ani na zywo, nie jest celem importu."
      : "Ograniczenie API-only niedostepne: zrodlo brakujace, nieaktualne lub sprzeczne; nie sprawdzono DOM ani na zywo. Zachowaj baze.",
    suggested_rate_pln_day: null,
    site_target_rate_pln_day: null,
    predicted_site_rate_pln_day: null,
    site_cap_rate_pln_day: sourceAvailable ? item.site_cap_rate_pln_day : null,
    maximum_import_rate_pln_day: sourceAvailable ? item.maximum_import_rate_pln_day : null,
    data_quality_status: sourceAvailable ? "api_constraint_only" : "api_constraint_unavailable",
    requires_popularity_verification: false,
    change_pln_day: 0
  };
}

function formatProviderName(offer) {
  return String(offer?.provider_name || "").trim();
}

function getScenarioLocationData(scenario, location) {
  return scenario?.top_3_plus_mm_by_location?.[location] || null;
}

function listScenarioLocations(rootPayload, scenario) {
  const rootLocations = Array.isArray(rootPayload?.locations) ? rootPayload.locations : [];
  if (rootLocations.length) {
    return rootLocations;
  }

  return Object.keys(scenario?.top_3_plus_mm_by_location || {}).sort((a, b) => a.localeCompare(b));
}

function buildNoopRecommendation(base, reason, options, siteCapRate = null, dataQualityStatus = "ok", preparedCalibration = null) {
  const calibration = resolveBrokerMarkupCalibration(base, preparedCalibration || options.brokerMarkupCalibration);
  if (dataQualityStatus === 'floor_blocks_top3' && base.markup_evidence && base.markup_evidence.status !== 'supported') {
    dataQualityStatus = 'markup_needs_review';
    reason = 'Historyczny narzut blokuje cel rankingowy, ale nie zostal potwierdzony dla aktualnej klasy i taryfy. Zachowaj stawke bazowa i zweryfikuj przelicznik.';
  }
  const fallbackSiteCap = Number(base.mm_rate_pln_day);
  const resolvedSiteCap = Number.isFinite(Number(siteCapRate))
    ? Number(siteCapRate)
    : Number.isFinite(fallbackSiteCap)
      ? fallbackSiteCap
      : null;
  const maximumImportRate = resolvedSiteCap == null
    ? null
    : roundRate(siteToImportRate(resolvedSiteCap, calibration), options);
  const mandatoryFloorBlocked = base.mandatory_minimum_rate_pln_day > 0 && (
    dataQualityStatus === "floor_blocks_top3" || dataQualityStatus === "mandatory_floor_blocks_target"
    || (maximumImportRate != null && maximumImportRate < base.mandatory_minimum_rate_pln_day)
  );
  if (mandatoryFloorBlocked && dataQualityStatus === "ok") {
    dataQualityStatus = "mandatory_floor_blocks_target";
    reason = "Cel rankingowy jest ponizej obowiazkowego minimum strefy po przeliczeniu narzutu brokera; brak osiagalnego celu.";
  }

  return {
    ...base,
    action: "hold",
    reason,
    suggested_rate_pln_day: null,
    site_cap_rate_pln_day: mandatoryFloorBlocked || dataQualityStatus === 'markup_needs_review' || resolvedSiteCap == null ? null : Number(resolvedSiteCap.toFixed(2)),
    maximum_import_rate_pln_day: mandatoryFloorBlocked || dataQualityStatus === 'markup_needs_review' ? null : maximumImportRate,
    broker_markup_multiplier: calibration.multiplier,
    broker_markup_percent: calibration.percent,
    broker_markup_source: calibration.source,
    ...fixedMarkupFields(calibration),
    ...(base.markup_evidence ? { broker_markup_confidence: calibration.source === 'current-exact-scenario' ? 'supported_current' : 'historical_unverified' } : {}),
    data_quality_status: dataQualityStatus,
    change_pln_day: 0
  };
}

function buildActiveRecommendation({ base, options, action, recommendationType, targetRank, reason, benchmarkOffer, siteTarget, preparedCalibration = null }) {
  const benchmarkRate = toDailyRate(benchmarkOffer);
  const calibration = resolveBrokerMarkupCalibration(base, preparedCalibration || options.brokerMarkupCalibration);
  const suggestedImportRate = roundRate(siteToImportRate(siteTarget, calibration), options);
  if (base.mandatory_minimum_rate_pln_day > 0 && suggestedImportRate < base.mandatory_minimum_rate_pln_day) {
    return buildNoopRecommendation(base,
      "Cel rankingowy jest ponizej obowiazkowego minimum strefy po przeliczeniu narzutu brokera; brak osiagalnego celu.",
      options, null, "mandatory_floor_blocks_target", preparedCalibration);
  }
  const predictedSiteRate = Number(importToSiteRate(suggestedImportRate, calibration).toFixed(2));
  const mmRate = base.mm_rate_pln_day == null ? null : Number(base.mm_rate_pln_day);
  const siteChange = Number.isFinite(mmRate) ? siteTarget - mmRate : null;

  return {
    ...base,
    action,
    recommendation_type: recommendationType,
    target_rank: targetRank,
    reason,
    benchmark_provider: formatProviderName(benchmarkOffer),
    benchmark_rate_pln_day: benchmarkRate == null ? null : Number(benchmarkRate.toFixed(2)),
    site_target_rate_pln_day: Number(siteTarget.toFixed(2)),
    site_cap_rate_pln_day: Number(siteTarget.toFixed(2)),
    suggested_rate_pln_day: suggestedImportRate,
    maximum_import_rate_pln_day: suggestedImportRate,
    predicted_site_rate_pln_day: predictedSiteRate,
    broker_markup_multiplier: calibration.multiplier,
    broker_markup_percent: calibration.percent,
    broker_markup_source: calibration.source,
    ...fixedMarkupFields(calibration),
    ...(base.markup_evidence ? { broker_markup_confidence: calibration.source === 'current-exact-scenario' ? 'supported_current' : 'historical_unverified' } : {}),
    data_quality_status: "ok",
    change_pln_day: siteChange == null ? null : Number(siteChange.toFixed(2))
  };
}

function listOfferCurrencies(offers) {
  return [...new Set(
    offers
      .filter(Boolean)
      .map((offer) => String(offer.currency || "").trim().toUpperCase())
      .filter(Boolean)
  )];
}

function priceTop1Target(competitor, minimumImport, calibration, options) {
  const rate = toDailyRate(competitor);
  if (rate == null) return null;
  const target = roundRate(rate - options.undercutBufferPlnDay, options);
  return roundRate(siteToImportRate(target, calibration), options) >= minimumImport ? target : null;
}

function buildRecommendationForLocation({ rootPayload, scenario, location, options, locationZones, zoneKinds, top1SignalIndex, markupEvidence, prepared }) {
  const priorityRule = (options.priorityTop1Rules || []).find((rule) =>
    (rule.locations.includes("*") || rule.locations.includes(location))
    && scenario.start_date >= rule.startDate && scenario.start_date <= rule.endDate
    && rule.durationBands.some(([low, high]) => scenario.rental_days >= low && scenario.rental_days <= high)
  );
  const locationData = priorityRule
    ? scenario.offer_views_by_location?.[location]?.[priorityRule.transmission]
    : options.bestAvailableRank
      ? scenario.offer_views_by_location?.[location]?.automatic || getScenarioLocationData(scenario, location)
      : getScenarioLocationData(scenario, location);
  const topOffers = Array.isArray(locationData?.top_3) ? locationData.top_3.filter(Boolean) : [];
  const mmOffer = locationData?.mm_cars_rental || topOffers.find((offer) => isMmCarsProvider(offer?.provider_name)) || null;
  const top1 = topOffers[0] || null;
  const top2 = topOffers[1] || null;
  const top3 = topOffers[2] || null;
  const mmRankIndex = topOffers.findIndex((offer) => isMmCarsProvider(offer?.provider_name));
  const mmRank = mmRankIndex >= 0 ? mmRankIndex + 1 : mmOffer ? "outside_top3" : null;
  const mmRate = toDailyRate(mmOffer);
  const top1Rate = toDailyRate(top1);
  const top2Rate = toDailyRate(top2);
  const top3Rate = toDailyRate(top3);
  const top1Signal = top1SignalIndex?.get(buildObservationKey(scenario, location)) || null;
  const sourceValidation = scenario?.source_validation_by_location?.[location] || { status: "api_unverified", reasons: [] };
  const zones = locationZones?.[location] || [location];
  let locationTypeMinimum = 0;
  for (let zi = 0; zi < zones.length; zi++) {
    const v = resolveLocationTypeFloorPlnDay(zoneKinds?.[zones[zi]], scenario.rental_days, options, scenario.group);
    if (v > locationTypeMinimum) locationTypeMinimum = v;
  }
  const compiledScoped = prepared?.compiledScoped || null;
  const zoneFloorsByZone = prepared?.zoneFloorsByZone || null;
  const rawPickup = scenario.pickup_date || scenario.start_date;
  // Floors use the pickup's local calendar day, not its UTC date.
  const pickup = typeof rawPickup === "string" && /^\d{4}-\d{2}-\d{2}T/.test(rawPickup)
    && Number.isFinite(Date.parse(rawPickup)) ? rawPickup.slice(0, 10) : rawPickup;
  const periods = options.excelPolicy?.protected_rate_periods;
  const groups = options.bestAvailableRank && !scenario.group ? options.excelPolicy?.apply_groups || [] : [scenario.group];
  let protectedDate = false;
  if (compiledScoped && zones.length && groups.length) {
    if (!realDate(pickup)) throw new Error('mandatoryScopedFloorsPlnDay requires a valid pickup date.');
    if (periods) {
      for (let pi = 0; pi < periods.length; pi++) {
        if (periods[pi].start_date <= pickup && pickup <= periods[pi].end_date) {
          protectedDate = true;
          break;
        }
      }
    }
  }
  const rentalDaysNum = Number(scenario.rental_days);
  const intDaysInRange = Number.isInteger(rentalDaysNum) && rentalDaysNum >= 1 && rentalDaysNum <= 35;
  let mandatoryMinimum = locationTypeMinimum;
  for (let zi = 0; zi < zones.length; zi++) {
    const zone = zones[zi];
    let scoped = 0;
    if (compiledScoped) {
      for (let gi = 0; gi < groups.length; gi++) {
        const v = resolveCompiledScopedFloorPlnDay(compiledScoped, zone, scenario.rental_days, groups[gi], pickup, protectedDate);
        if (v > scoped) scoped = v;
      }
    } else if (options.mandatoryScopedFloorsPlnDay?.length) {
      for (let gi = 0; gi < groups.length; gi++) {
        const v = resolveMandatoryScopedFloorPlnDay(zone, scenario.rental_days, options, groups[gi], pickup, periods);
        if (v > scoped) scoped = v;
      }
    }
    // Keep the legacy recommendation path unchanged outside the new matrix scope.
    const groupFloor = scoped > 0
      ? (compiledScoped
        ? resolveCompiledGroupFloorPlnDay(scenario.group, scenario.rental_days, options, pickup, protectedDate)
        : resolveMandatoryGroupFloorPlnDay(scenario.group, scenario.rental_days, options, pickup, periods))
      : 0;
    const zoneTable = zoneFloorsByZone?.get(zone);
    const zoneFloor = zoneTable && intDaysInRange
      ? zoneTable[rentalDaysNum]
      : resolveMandatoryZoneFloorPlnDay(zone, scenario.rental_days, options);
    if (zoneFloor > mandatoryMinimum) mandatoryMinimum = zoneFloor;
    if (scoped > mandatoryMinimum) mandatoryMinimum = scoped;
    if (groupFloor > mandatoryMinimum) mandatoryMinimum = groupFloor;
  }

  const base = {
    ...(mandatoryMinimum > 0 ? { mandatory_minimum_rate_pln_day: mandatoryMinimum } : {}),
    ...(markupEvidence ? { markup_evidence: markupEvidence } : {}),
    ...(priorityRule ? { priority_rule_id: priorityRule.id, transmission: priorityRule.transmission } : {}),
    scenario_id: scenario.scenario_id || null,
    location,
    start_date: scenario.start_date || null,
    pickup_date: scenario.pickup_date || null,
    dropoff_date: scenario.dropoff_date || null,
    rental_days: Number(scenario.rental_days) || null,
    currency: mmOffer?.currency || top1?.currency || "PLN",
    mm_rank: mmRank,
    mm_provider: formatProviderName(mmOffer),
    mm_rate_pln_day: mmRate == null ? null : Number(mmRate.toFixed(2)),
    top1_provider: formatProviderName(top1),
    top1_rate_pln_day: top1Rate == null ? null : Number(top1Rate.toFixed(2)),
    top2_provider: formatProviderName(top2),
    top2_rate_pln_day: top2Rate == null ? null : Number(top2Rate.toFixed(2)),
    top3_provider: formatProviderName(top3),
    top3_rate_pln_day: top3Rate == null ? null : Number(top3Rate.toFixed(2)),
    top1_high_rate: Boolean(top1Signal?.is_high_rate),
    source_validation_status: sourceValidation.status || "api_unverified",
    source_validation_reasons: Array.isArray(sourceValidation.reasons) ? sourceValidation.reasons : [],
    source_generated_at: scenario.source_generated_at_by_location?.[location]
      || scenario.generated_at
      || rootPayload.generated_at
      || null,
    source_run_id: scenario.source_run_id_by_location?.[location]
      || scenario.source_run_id
      || rootPayload.run_id
      || null
  };
  const preparedCalibration = prepared?.calibration || null;
  if (markupEvidence) {
    base.markup_evidence = { ...markupEvidence,
      historical_multiplier: resolveBrokerMarkupCalibration({location, rental_days:base.rental_days}, preparedCalibration || options.brokerMarkupCalibration).multiplier };
  }

  const maxRecommendationRentalDays = Number(options.maxRecommendationRentalDays);
  if (
    Number.isFinite(maxRecommendationRentalDays)
    && maxRecommendationRentalDays > 0
    && Number(base.rental_days) > maxRecommendationRentalDays
  ) {
    return buildNoopRecommendation(
      base,
      `Duration od ${maxRecommendationRentalDays + 1} dni nie podlega rekomendacjom ani zmianom stawek.`,
      options,
      mmRate,
      "duration_excluded",
      preparedCalibration
    );
  }

  if (!top1 || top1Rate == null) {
    return buildNoopRecommendation(base, "Brak dostepnej oferty top1.", options, null, "missing_top1", preparedCalibration);
  }

  const currencies = listOfferCurrencies([...topOffers, mmOffer]);
  if (currencies.length !== 1 || currencies[0] !== "PLN") {
    return buildNoopRecommendation(
      base,
      `Rekomendacja zablokowana: oczekiwano jednej waluty PLN, otrzymano ${currencies.join(", ") || "brak waluty"}.`,
      options,
      null,
      "invalid_currency",
      preparedCalibration
    );
  }

  if (hasMarkupConflict(base.markup_evidence)) {
    return buildNoopRecommendation(base,
      'Cena MM na stronie nie potwierdza zgodnosci klasy/taryfy z baza. Narzut wymaga wyjasnienia; zachowaj stawke bazowa.',
      options, null, 'markup_needs_review', preparedCalibration);
  }

  if (options.recommendedFallbackToMinimum) {
    const policy = options.excelPolicy;
    const date = String(scenario.start_date || scenario.pickup_date || '').slice(0, 10);
    if (!policy || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return buildNoopRecommendation(base, 'Brak konfiguracji ochrony cen.', options, null, 'missing_policy', preparedCalibration);
    }
    if (policy.protected_rate_periods?.some(period => period.start_date <= date && date <= period.end_date)) {
      return buildNoopRecommendation(base, 'Chroniony termin: zachowaj stawke bazowa.', options, null, 'protected_date', preparedCalibration);
    }
    if (scenario.group && (!policy.apply_groups?.includes(scenario.group) || policy.excluded_groups?.includes(scenario.group))) {
      return buildNoopRecommendation(base, 'Klasa nie jest dopuszczona do zmian rynkowych.', options, null, 'class_excluded', preparedCalibration);
    }
  }

  if (options.bestAvailableRank && (!mmOffer || mmRate == null)) {
    return buildNoopRecommendation(base, "Nie znaleziono MM Cars Rental dla tego scenariusza/lokalizacji.", options, null, "missing_mm", preparedCalibration);
  }

  if (priorityRule || options.bestAvailableRank) {
    const calibration = resolveBrokerMarkupCalibration(base, preparedCalibration || options.brokerMarkupCalibration);
    const reserve = priorityRule ? priorityRule.premiumReservePlnDay || 0
      : (prepared ? prepared.maxPremiumReserve : Math.max(0, ...Object.values(options.excelPolicy?.group_price_parity?.premium_adjustments_pln_day || {})));
    const minimumImport = Math.max(locationTypeMinimum || priorityRule?.minimumRatePlnDay || 0, mandatoryMinimum) + reserve;
    const competitors = topOffers.filter((offer) => !isMmCarsProvider(offer.provider_name));
    if (options.recommendedFallbackToMinimum) {
      const competitor = competitors[0];
      const rate = toDailyRate(competitor);
      if (!competitor || rate == null) {
        return buildNoopRecommendation(base, 'Brak benchmarku konkurencji.', options, null, 'missing_top1_benchmark', preparedCalibration);
      }
      const siteTarget = priceTop1Target(competitor, minimumImport, calibration, options);
      if (siteTarget != null) {
        return buildActiveRecommendation({ base, options, preparedCalibration,
          action: siteTarget > mmRate ? 'increase' : 'decrease',
          recommendationType: mmRank === 1 ? 'force_top1_maintain' : 'force_top1_undercut',
          targetRank: 1, reason: 'Top1 cenowo w automatach przy obowiazujacym minimum.', benchmarkOffer: competitor, siteTarget });
      }
      if (!isRecommendedDateInScope(scenario.start_date || scenario.pickup_date, options)) {
        return buildNoopRecommendation(base,
          'Top1 cenowo niemozliwe. Poza pierwszymi 20 dniami zakresu nie sprawdzamy Najpopularniejsze; zachowaj baze.',
          options, null, 'popularity_outside_window', preparedCalibration);
      }
      if (mandatoryMinimum <= 0) {
        return buildNoopRecommendation(base, 'Brak zatwierdzonego minimum.', options, null, 'missing_minimum', preparedCalibration);
      }
      const recommended = scenario.recommended_ranking_by_location?.[location];
      if (recommended) {
        const observed = Date.parse(recommended.observed_at);
        const first = recommended.top_offer;
        if (recommended.status !== 'confirmed' || recommended.sort !== 'Recommended'
          || recommended.transmission !== 'automatic' || !Number.isFinite(observed)
          || observed > Date.now() || Date.now() - observed > 12 * 60 * 60 * 1000
          || typeof first?.provider_name !== 'string' || !first.provider_name.trim()
          || first.currency !== 'PLN' || first.transmission !== 'automatic'
          || !Number.isFinite(first.total_price) || first.total_price <= 0) {
          return buildNoopRecommendation(base, 'Nie potwierdzono widoku Najpopularniejsze; zachowaj baze.', options, null, 'popularity_unavailable', preparedCalibration);
        }
        // Any MM point leading the list keeps the baseline: the customer books MM either way, and going to the minimum would only undercut our own point.
        if (isMmCarsProvider(first.provider_name)) {
          return { ...buildNoopRecommendation(base, 'MM jest Top1 w Najpopularniejsze; zachowaj stawke bazowa.', options, null, 'popular_top1_preserved', preparedCalibration),
            recommended_ranking: recommended };
        }
      }
      const result = buildActiveRecommendation({ base, options, preparedCalibration,
        action: importToSiteRate(minimumImport, calibration) > mmRate ? 'increase' : 'decrease',
        recommendationType: 'minimum_fallback', targetRank: null,
        reason: 'Top1 cenowo niemozliwe i MM nie jest pierwsze w Najpopularniejsze: ustaw obowiazujace minimum, bez gwarancji rankingu.',
        benchmarkOffer: competitor, siteTarget: importToSiteRate(minimumImport, calibration) });
      return { ...result, recommended_ranking: recommended || null,
        requires_popularity_verification: !recommended,
        data_quality_status: recommended ? 'ok' : 'popularity_pending',
        ...(!recommended ? { reason: 'Oczekiwanie na sprawdzenie Najpopularniejsze; minimum nie jest jeszcze dopuszczone do Excela.' } : {}) };
    }
    for (const [index, competitor] of competitors.entries()) {
      const rate = toDailyRate(competitor);
      if (rate == null) continue;
      const siteTarget = roundRate(rate - options.undercutBufferPlnDay, options);
      if (roundRate(siteToImportRate(siteTarget, calibration), options) < minimumImport) continue;
      const targetRank = index + 1;
      return buildActiveRecommendation({base, options, preparedCalibration,
        action: mmRate != null && siteTarget > mmRate ? "increase" : "decrease",
        recommendationType: targetRank === 1 ? (mmRank === 1 ? "force_top1_maintain" : "force_top1_undercut") : "priority_top3",
        targetRank,
        reason: `Najwyzsza osiagalna pozycja przy floor: top${targetRank}; cel 1 PLN ponizej konkurenta, bez limitu obnizki 10 PLN.`,
        benchmarkOffer: competitor, siteTarget});
    }
    return buildNoopRecommendation(base, "Brak potwierdzonego celu w top3 przy wymaganym floor i narzucie brokera; zachowaj stawke bazowa.", options, null, "floor_blocks_top3", preparedCalibration);
  }

  if (options.forceTop1) {
    const benchmarkOffer = mmRank === 1 ? top2 : top1;
    const benchmarkRate = toDailyRate(benchmarkOffer);
    if (!benchmarkOffer || benchmarkRate == null) {
      return buildNoopRecommendation(
        base,
        mmRank === 1
          ? "MM Cars Rental jest top1, ale oferta top2 nie jest dostepna."
          : "Brak dostepnego benchmarku pozwalajacego wyliczyc cel top1.",
        options,
        mmRate,
        "missing_top1_benchmark",
        preparedCalibration
      );
    }

    const target = roundRate(benchmarkRate - options.undercutBufferPlnDay, options);
    const change = mmRate == null ? null : target - mmRate;
    if (!priorityRule && change != null && Math.abs(change) < options.minChangePlnDay) {
      return buildNoopRecommendation(base, "MM Cars Rental jest juz w wymaganym przedziale top1.", options, target, "ok", preparedCalibration);
    }

    const alreadyTop1 = mmRank === 1;
    return buildActiveRecommendation({
      base,
      options,
      preparedCalibration,
      action: change != null && change > 0 ? "increase" : "decrease",
      recommendationType: alreadyTop1 ? "force_top1_maintain" : "force_top1_undercut",
      targetRank: 1,
      reason: alreadyTop1
        ? `MM Cars Rental pozostaje top1 przy cenie ${options.undercutBufferPlnDay} PLN ponizej top2.`
        : mmRate == null
          ? `MM Cars Rental nie jest widoczne; cena zostaje ustawiona ${options.undercutBufferPlnDay} PLN ponizej aktualnego top1.`
          : `Cena zostaje ustawiona ${options.undercutBufferPlnDay} PLN ponizej aktualnego top1, aby MM Cars Rental zostalo top1.`,
      benchmarkOffer,
      siteTarget: target
    });
  }

  if (!mmOffer || mmRate == null) {
    return buildNoopRecommendation(base, "Nie znaleziono MM Cars Rental dla tego scenariusza/lokalizacji.", options, null, "missing_mm", preparedCalibration);
  }

  if (mmRank === 1) {
    if (!top2 || top2Rate == null) {
      return buildNoopRecommendation(base, "MM Cars Rental jest top1, ale oferta top2 nie jest dostepna.", options, mmRate, "missing_top2", preparedCalibration);
    }

    const gap = top2Rate - mmRate;
    if (gap < options.top1GapThresholdPlnDay) {
      return buildNoopRecommendation(
        base,
        `MM Cars Rental jest top1, ale roznica do top2 jest mniejsza niz ${options.top1GapThresholdPlnDay} PLN/dzien.`,
        options,
        top2Rate - options.top1RaiseBufferPlnDay,
        "ok",
        preparedCalibration
      );
    }

    const target = roundRate(top2Rate - options.top1RaiseBufferPlnDay, options);
    const change = target - mmRate;
    if (change < options.minChangePlnDay) {
      return buildNoopRecommendation(base, "Wyliczona podwyzka jest ponizej minimalnego progu zmiany.", options, target, "ok", preparedCalibration);
    }

    return buildActiveRecommendation({
      base,
      options,
      preparedCalibration,
      action: "increase",
      recommendationType: "top1_gap",
      targetRank: 1,
      reason: `MM Cars Rental jest top1, a top2 jest drozszy o co najmniej ${options.top1GapThresholdPlnDay} PLN/dzien; cel to 1 PLN ponizej top2.`,
      benchmarkOffer: top2,
      siteTarget: target
    });
  }

  if (mmRank === 2) {
    const top1Target = roundRate(top1Rate - options.undercutBufferPlnDay, options);
    const top1Change = top1Target - mmRate;
    if (
      top1Change < 0 &&
      Math.abs(top1Change) < options.top1UndercutThresholdPlnDay &&
      Math.abs(top1Change) >= options.minChangePlnDay
    ) {
      return buildActiveRecommendation({
        base,
        options,
        preparedCalibration,
        action: "decrease",
        recommendationType: "top1_undercut",
        targetRank: 1,
        reason: `MM Cars Rental jest top2 i brakuje mniej niz ${options.top1UndercutThresholdPlnDay} PLN/dzien, zeby zostac top1; cel to ${options.undercutBufferPlnDay} PLN ponizej top1.`,
        benchmarkOffer: top1,
        siteTarget: top1Target
      });
    }

    return buildNoopRecommendation(
      base,
      `MM Cars Rental jest top2, ale przebicie top1 wymaga obnizki co najmniej ${options.top1UndercutThresholdPlnDay} PLN/dzien.`,
      options,
      mmRate,
      "ok",
      preparedCalibration
    );
  }

  const smallDecreaseCompetitor =
    mmRank === "outside_top3"
      ? top3
      : typeof mmRank === "number" && mmRank > 2 && mmRank <= 3
        ? topOffers[mmRank - 2]
        : null;
  const smallDecreaseTargetRank =
    mmRank === "outside_top3"
      ? 3
      : typeof mmRank === "number" && mmRank > 2 && mmRank <= 3
        ? mmRank - 1
        : null;
  const smallDecreaseCompetitorRate = toDailyRate(smallDecreaseCompetitor);
  if (smallDecreaseCompetitor && smallDecreaseCompetitorRate != null && smallDecreaseTargetRank != null) {
    const smallDecreaseTarget = roundRate(smallDecreaseCompetitorRate - options.undercutBufferPlnDay, options);
    const smallDecreaseChange = smallDecreaseTarget - mmRate;
    if (
      smallDecreaseChange < 0 &&
      Math.abs(smallDecreaseChange) < options.top3SmallDecreaseThresholdPlnDay &&
      Math.abs(smallDecreaseChange) >= options.minChangePlnDay
    ) {
      return buildActiveRecommendation({
        base,
        options,
        preparedCalibration,
        action: "decrease",
        recommendationType: "top3_small_decrease",
        targetRank: smallDecreaseTargetRank,
        reason: `Male obnizenie ponizej ${options.top3SmallDecreaseThresholdPlnDay} PLN/dzien pozwala przeskoczyc rywala z top${smallDecreaseTargetRank}; cel to 1 PLN ponizej tej oferty.`,
        benchmarkOffer: smallDecreaseCompetitor,
        siteTarget: smallDecreaseTarget
      });
    }
  }

  return buildNoopRecommendation(
    base,
    "MM Cars Rental nie spelnia warunkow aktywnej rekomendacji cenowej dla tego scenariusza.",
    options,
    mmRate,
    "ok",
    preparedCalibration
  );
}

const PREPARED_PRICING_CONTEXT = Symbol("preparedPricingContext");

function serializeOptions(rawOptions) {
  try {
    const serialized = JSON.stringify(rawOptions ?? null);
    return serialized === undefined ? null : serialized;
  } catch {
    return null;
  }
}

function preparePricingContext(rawOptions = {}) {
  const options = { ...DEFAULT_OPTIONS, ...(rawOptions || {}) };
  const apiOnlyConstraintRentalDays = new Set(validateApiOnlyConstraintRentalDays(options.apiOnlyConstraintRentalDays));
  if (options.bestAvailableRank && !options.excelPolicy) {
    options.excelPolicy = JSON.parse(fs.readFileSync(path.resolve(options.excelPolicyFile || path.join(__dirname, '..', 'excel-rate-update.config.example.json')), 'utf8'));
  }
  validateMandatoryZoneFloorsPlnDay(options.mandatoryZoneFloorsPlnDay);
  validateLocationTypeFloorsPlnDay(options.locationTypeFloorsPlnDay);
  validateMandatoryGroupFloorsPlnDay(options.mandatoryGroupFloorsPlnDay);
  validateMandatoryScopedFloorsPlnDay(options.mandatoryScopedFloorsPlnDay);
  const needsRegistry = Object.keys(options.mandatoryZoneFloorsPlnDay || {}).length || options.locationTypeFloorsPlnDay
    || options.mandatoryScopedFloorsPlnDay?.length;
  const registry = needsRegistry ? options.locationRegistry || loadLocationRegistry() : null;
  if (options.mandatoryScopedFloorsPlnDay?.length) options.excelPolicy = prepareMandatoryScopedFloors(options, registry);
  if (options.locationTypeFloorsPlnDay && registry.locations.some((entry) => !["city", "airport"].includes(entry.kind))) {
    throw new Error("Location registry kind must be city or airport for locationTypeFloorsPlnDay.");
  }
  const locationZones = registry ? buildLocationZones(registry) : null;
  const zoneKinds = registry ? Object.fromEntries(registry.locations.flatMap((entry) =>
    entry.zones.map((zone) => [zone, entry.kind])
  )) : null;
  const compiledScoped = compileMandatoryScopedFloors(options);
  const zoneFloorsByZone = compileMandatoryZoneFloors(options);
  const calibration = prepareBrokerMarkupCalibration(options.brokerMarkupCalibration);
  const maxPremiumReserve = Math.max(0, ...Object.values(options.excelPolicy?.group_price_parity?.premium_adjustments_pln_day || {}));
  return {
    [PREPARED_PRICING_CONTEXT]: true,
    sourceOptions: rawOptions,
    sourceOptionsJson: serializeOptions(rawOptions),
    options,
    apiOnlyConstraintRentalDays,
    locationZones,
    zoneKinds,
    compiledScoped,
    zoneFloorsByZone,
    calibration,
    maxPremiumReserve
  };
}

function buildPricingRecommendations(payload, rawOptions = {}, preparedContext = null) {
  const scenarios = normalizeScenarios(payload);
  let prepared = null;
  if (preparedContext?.[PREPARED_PRICING_CONTEXT] === true
    && preparedContext.sourceOptions === rawOptions
    && preparedContext.sourceOptionsJson !== null) {
    const currentJson = serializeOptions(rawOptions);
    if (currentJson !== null && currentJson === preparedContext.sourceOptionsJson) {
      prepared = preparedContext;
    }
  }
  if (!prepared) {
    prepared = preparePricingContext(rawOptions);
  }
  let options = prepared.options;
  if (options.recommendedFallbackToMinimum && options.recommendedWindowStartDate === undefined) {
    // Persist the full run's anchor so isolated shards and DOM repricing cannot move the window.
    const dates = [...(Array.isArray(payload?.start_dates) ? payload.start_dates : []),
      ...scenarios.map(item => item.start_date || item.pickup_date)]
      .filter(value => pickupDay(value) !== null).map(value => String(value).slice(0, 10)).sort();
    options = { ...options, recommendedWindowStartDate: dates[0] || null };
  }
  const { apiOnlyConstraintRentalDays, locationZones, zoneKinds } = prepared;
  const evidence = options.brokerMarkupCalibration?.manualOnly === true
    ? new Map() : buildCurrentMarkupEvidence(payload, options.currentBaseline, options.calibrationNow);
  const top1SignalIndex = buildTop1RateSignalIndex(payload, options);
  const recommendations = [];
  const decisions = [];
  const skipped = [];

  for (const scenario of scenarios) {
    for (const location of listScenarioLocations(payload, scenario)) {
      let recommendation = buildRecommendationForLocation({
        rootPayload: payload,
        scenario,
        location,
        options,
        locationZones,
        zoneKinds,
        top1SignalIndex,
        markupEvidence: evidence.get(markupKey(location, scenario.start_date, scenario.rental_days)),
        prepared
      });
      if (options.recommendedFallbackToMinimum === true
        && apiOnlyConstraintRentalDays.has(recommendation.rental_days)
        && ["increase", "decrease"].includes(recommendation.action)) {
        const sourceValidationStatus = scenario?.source_validation_by_location?.[location]?.status;
        const policyItem = {
          ...recommendation,
          source_validation_status: typeof sourceValidationStatus === "string" ? sourceValidationStatus : null,
          ...(scenario.group === undefined ? {} : { group: scenario.group })
        };
        recommendation = applyApiOnlyConstraintPolicy(policyItem, options);
      }
      decisions.push(recommendation);

      if (recommendation.action === "hold") {
        skipped.push(recommendation);
        continue;
      }

      recommendations.push(recommendation);
    }
  }

  return {
    generated_at: new Date().toISOString(),
    source_generated_at: payload?.generated_at || null,
    options: Object.fromEntries(Object.entries(options).filter(([key]) => !['currentBaseline', 'calibrationNow'].includes(key))),
    recommendation_count: recommendations.filter((item) => item.action !== "hold").length,
    skipped_count: skipped.length,
    decisions,
    recommendations
  };
}

function parseArgs(argv) {
  const args = {
    inputPath: null,
    outputPath: null,
    configPath: null,
    calibrationPath: null,
  };

  for (const arg of argv) {
    if (arg.startsWith("--config=")) {
      args.configPath = arg.slice("--config=".length);
      continue;
    }
    if (arg.startsWith("--calibration=")) {
      args.calibrationPath = arg.slice("--calibration=".length);
      continue;
    }
    if (arg.startsWith("--baseline-index=")) {
      args.baselineIndexPath = arg.slice("--baseline-index=".length);
      continue;
    }
    if (!args.inputPath) {
      args.inputPath = arg;
      continue;
    }
    if (!args.outputPath) {
      args.outputPath = arg;
    }
  }

  return args;
}

function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8"));
}

function runCli(argv) {
  const args = parseArgs(argv);
  if (!args.inputPath || !args.outputPath) {
    process.stderr.write(
      "Usage: node src/pricingRecommendations.js output/results-latest.json output/pricing-recommendations.json [--config=pricing-rules.json] [--calibration=broker-markup-calibration.json]\n"
    );
    process.exitCode = 1;
    return;
  }

  const payload = loadJson(args.inputPath);
  const config = args.configPath ? loadJson(args.configPath) : {};
  const configPricing = config.pricing || config;
  const learnedCalibration = configPricing.brokerMarkupCalibration?.manualOnly === true
    ? loadJson(path.join(__dirname, '..', 'input', 'broker-markup-frozen.json'))
    : args.calibrationPath && fs.existsSync(path.resolve(args.calibrationPath))
    ? loadJson(args.calibrationPath)
    : {};
  if (configPricing.brokerMarkupCalibration?.manualOnly === true && learnedCalibration.brokerMarkupCalibration?.manualOnly !== true) {
    throw new Error('Frozen broker markup calibration must set manualOnly=true.');
  }
  const output = buildPricingRecommendations(payload, {
    ...configPricing,
    currentBaseline: args.baselineIndexPath ? loadJson(args.baselineIndexPath) : undefined,
    brokerMarkupCalibration: mergeBrokerMarkupCalibration(configPricing.brokerMarkupCalibration, learnedCalibration),
  });
  const outputPath = path.resolve(args.outputPath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  process.stdout.write(`Pricing recommendations saved to ${outputPath}\n`);
}

if (require.main === module) {
  runCli(process.argv.slice(2));
}

module.exports = {
  DEFAULT_OPTIONS,
  applyApiOnlyConstraintPolicy,
  buildPricingRecommendations,
  hasApiOnlyConstraintRepairMarker,
  isCanonicalApiOnlyConstraintRepairPending,
  isMmCarsProvider,
  isRecommendedDateInScope,
  preparePricingContext,
  priceTop1Target,
};
