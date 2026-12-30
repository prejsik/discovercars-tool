const fs = require("fs");
const path = require("path");
const { loadPricingRules } = require("./pricingRules");
const { buildCompletionMessages } = require("./workflowQualityAlerts");
const { escapeHtml, polishPlural, tableHeader, buildScenarioBody } = require("./reportView");

const MM_CLOSE_PRICE_PER_DAY_THRESHOLD_PLN = 10;
const PRICING_RULES = loadPricingRules();
const MM_TOP1_GAP_PRICE_PER_DAY_THRESHOLD_PLN = PRICING_RULES.top1GapThresholdPlnDay;
const MM_TOP1_GAP_20_PRICE_PER_DAY_THRESHOLD_PLN = 20;
const MM_TOP1_GAP_30_PRICE_PER_DAY_THRESHOLD_PLN = 30;
const TOP1_HIGH_RATE_THRESHOLD_PLN = PRICING_RULES.top1HighRateThresholdPlnDay;
const TOP1_HIGH_TITLE = `Top1 powyżej ${TOP1_HIGH_RATE_THRESHOLD_PLN} PLN/dzień.`;
const REPORT_TIME_ZONE = "Europe/Warsaw";
const INITIAL_SCENARIO_LIMIT = 20;
const COMPACT_LAYOUT_MAX_WIDTH = 1220;
const DAILY_RATE_FORMATTER = new Intl.NumberFormat("pl-PL", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});
const DAILY_RATE_CACHE = new Map();
const MM_PROVIDER_CACHE = new Map();
const DATE_TIME_FORMATTERS = new Map();
const DATE_TIME_CACHE = new Map();
const REPORT_VIEW_SOURCE = fs.readFileSync(path.join(__dirname, "reportView.js"), "utf8").trim();
const LOGO_DATA_URI = `data:image/svg+xml;base64,${fs.readFileSync(path.join(__dirname, "assets", "mm-cars-rental.svg")).toString("base64")}`;

function isMmCarsProvider(value) {
  if (!value) return false;
  const key = String(value);
  let cached = MM_PROVIDER_CACHE.get(key);
  if (cached === undefined) {
    cached = key.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").includes("mm cars rental");
    if (MM_PROVIDER_CACHE.size < 4096) MM_PROVIDER_CACHE.set(key, cached);
  }
  return cached;
}

function formatProviderName(offer) {
  if (!offer || typeof offer !== "object") {
    return "Brak oferty";
  }

  const providerName = String(offer.provider_name || "").trim() || "Brak oferty";
  const rating = Number(offer.provider_rating);
  if (!Number.isFinite(rating) || rating <= 0) {
    return providerName;
  }

  const ratingLabel = rating.toFixed(1).replace(/\.0$/, "");
  return `${providerName} (${ratingLabel})`;
}

function formatDailyRate(rate) {
  // Fast exact path for positive rates < 10000 (pl-PL has no thousands separator below 10000)
  // that are safely away from the half-cent rounding boundary.
  if (rate > 0 && rate < 9999.995) {
    const scaled = rate * 100;
    const diff = scaled - Math.floor(scaled);
    if (diff < 0.4999999 || diff > 0.5000001) {
      const rounded = Math.round(scaled);
      const whole = Math.floor(rounded / 100);
      const frac = rounded % 100;
      return whole + (frac < 10 ? ",0" : ",") + frac;
    }
  }
  if (rate > 0) {
    let cached = DAILY_RATE_CACHE.get(rate);
    if (cached === undefined) {
      cached = DAILY_RATE_FORMATTER.format(rate);
      if (DAILY_RATE_CACHE.size < 4096) DAILY_RATE_CACHE.set(rate, cached);
    }
    return cached;
  }
  return DAILY_RATE_FORMATTER.format(rate);
}

function resolveOfferTotal(offer) {
  if (!offer || typeof offer !== "object") return NaN;
  const numeric = Number(offer.total_price);
  return Number.isFinite(numeric) ? numeric : NaN;
}

function resolveOfferDays(offer, fallbackDays) {
  const days = Number(offer?.rental_days ?? fallbackDays);
  return Number.isFinite(days) && days > 0 ? days : 1;
}

function formatOfferPrice(offer, fallbackDays) {
  const total = resolveOfferTotal(offer);
  if (!Number.isFinite(total)) {
    return "Brak oferty";
  }

  const dailyRate = formatDailyRate(total / resolveOfferDays(offer, fallbackDays));
  const currency = String(offer.currency || "").trim();
  return `${dailyRate} ${currency}/d`.trim();
}

function formatDaysLabel(value) {
  const days = Number(value);
  if (!Number.isFinite(days)) {
    return "brak danych";
  }
  return `${days} ${polishPlural(days, "dzień", "dni", "dni")}`;
}

function formatDateTime(value, timeZone = REPORT_TIME_ZONE) {
  if (!value) return "Brak daty";
  const text = String(value);
  const cacheKey = timeZone === REPORT_TIME_ZONE ? text : `${timeZone}\0${text}`;
  const cached = DATE_TIME_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  let formatted;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    formatted = `${text.slice(8, 10)}.${text.slice(5, 7)}.${text.slice(0, 4)}`;
  } else {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      formatted = text;
    } else {
      let formatter = DATE_TIME_FORMATTERS.get(timeZone);
      if (!formatter) {
        formatter = new Intl.DateTimeFormat("pl-PL", {
          timeZone,
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23"
        });
        DATE_TIME_FORMATTERS.set(timeZone, formatter);
      }
      formatted = formatter.format(date).replace(",", "");
    }
  }
  if (DATE_TIME_CACHE.size < 4096) DATE_TIME_CACHE.set(cacheKey, formatted);
  return formatted;
}

function isPlnCurrency(offer) {
  return String(offer?.currency || "").trim().toUpperCase() === "PLN";
}

function getComparisonDays(mmOffer, otherOffer, fallbackDays) {
  const dMm = Number(mmOffer?.rental_days ?? fallbackDays);
  if (Number.isFinite(dMm) && dMm > 0) return dMm;
  const dOther = Number(otherOffer?.rental_days ?? fallbackDays);
  if (Number.isFinite(dOther) && dOther > 0) return dOther;
  return 1;
}

function computeMmState(mmOffer, compactTop, fallbackDays) {
  if (!mmOffer || typeof mmOffer !== "object") {
    return "missing";
  }
  const mmTotal = resolveOfferTotal(mmOffer);
  if (!Number.isFinite(mmTotal) || !isPlnCurrency(mmOffer)) {
    return "normal";
  }

  const first = compactTop[0] || null;
  const second = compactTop[1] || null;
  if (first && isMmCarsProvider(first.provider_name) && second && !isMmCarsProvider(second.provider_name)) {
    const secondTotal = resolveOfferTotal(second);
    if (Number.isFinite(secondTotal) && isPlnCurrency(second) && secondTotal > mmTotal) {
      const gapPerDay = (secondTotal - mmTotal) / getComparisonDays(mmOffer, second, fallbackDays);
      if (gapPerDay >= MM_TOP1_GAP_PRICE_PER_DAY_THRESHOLD_PLN) {
        if (gapPerDay >= MM_TOP1_GAP_30_PRICE_PER_DAY_THRESHOLD_PLN) return "top1-gap-30";
        if (gapPerDay >= MM_TOP1_GAP_20_PRICE_PER_DAY_THRESHOLD_PLN) return "top1-gap-20";
        return "top1-gap";
      }
    }
  }

  let mmRankIndex = -1;
  for (let i = 0; i < compactTop.length; i += 1) {
    if (isMmCarsProvider(compactTop[i].provider_name)) {
      mmRankIndex = i;
      break;
    }
  }
  const limit = mmRankIndex >= 0 ? mmRankIndex : compactTop.length;
  for (let i = 0; i < limit; i += 1) {
    const higher = compactTop[i];
    if (isMmCarsProvider(higher.provider_name)) continue;
    const higherTotal = resolveOfferTotal(higher);
    if (!Number.isFinite(higherTotal) || !isPlnCurrency(higher)) continue;
    const priceDifference = mmTotal - higherTotal;
    if (priceDifference <= 0) continue;
    if (priceDifference / getComparisonDays(mmOffer, higher, fallbackDays) <= MM_CLOSE_PRICE_PER_DAY_THRESHOLD_PLN) {
      return "close";
    }
  }

  return "normal";
}

function mmClassForState(mmState) {
  if (mmState === "missing") return "muted";
  return mmState === "normal" ? "mm" : `mm mm-${mmState}`;
}

function scenarioTitle(scenarioPayload, startDate, rentalDays) {
  const pickup = scenarioPayload?.pickup_date || startDate || scenarioPayload?.scenario_id || "";
  const dropoff = scenarioPayload?.dropoff_date || "";
  const period = dropoff
    ? `${formatDateTime(pickup)} → ${formatDateTime(dropoff)}`
    : formatDateTime(pickup);
  return `${period} · ${formatDaysLabel(rentalDays)}`;
}

function isAirportLocation(location) {
  return /airport|lotnisko/i.test(String(location || ""));
}

function buildReportView(view, fallbackDays) {
  const rawTop3 = Array.isArray(view?.top_3)
    ? view.top_3
    : Array.isArray(view?.top_3_offers)
      ? view.top_3_offers
      : null;
  const o0 = rawTop3?.[0] && typeof rawTop3[0] === "object" ? rawTop3[0] : null;
  const o1 = rawTop3?.[1] && typeof rawTop3[1] === "object" ? rawTop3[1] : null;
  const o2 = rawTop3?.[2] && typeof rawTop3[2] === "object" ? rawTop3[2] : null;
  const rawMm = view?.mm_cars_rental || view?.mm_cars_rental_offer || null;
  const mmOffer = rawMm && typeof rawMm === "object" ? rawMm : null;

  const compactTop = [];
  if (o0) compactTop.push(o0);
  if (o1) compactTop.push(o1);
  if (o2) compactTop.push(o2);

  const isMm0 = o0 ? isMmCarsProvider(o0.provider_name) : false;
  const isMm1 = o1 ? isMmCarsProvider(o1.provider_name) : false;
  const isMm2 = o2 ? isMmCarsProvider(o2.provider_name) : false;

  const mmState = computeMmState(mmOffer, compactTop, fallbackDays);
  const mmClass = mmClassForState(mmState);

  const top0Total = resolveOfferTotal(o0);
  const top1High = Number.isFinite(top0Total)
    && top0Total / resolveOfferDays(o0, fallbackDays) > TOP1_HIGH_RATE_THRESHOLD_PLN;

  // For top3 cells that are MM Cars Rental, match getMmClassName(top3[i], top3) even if mmOffer differs or is absent.
  const topClass = (offer, isMm) => {
    if (!isMm) return "";
    if (
      mmOffer
      && (
        offer === mmOffer
        || (
          offer.total_price === mmOffer.total_price
          && offer.currency === mmOffer.currency
          && offer.rental_days === mmOffer.rental_days
        )
      )
    ) {
      return mmClass;
    }
    const state = computeMmState(offer, compactTop, fallbackDays);
    return state === "normal" ? "mm" : `mm mm-${state}`;
  };

  const rawRank = Number(view?.mm_provider_rank);
  const rankLabel = Number.isFinite(rawRank) && rawRank > 0
    ? `Top ${rawRank}`
    : isMm0 ? "Top 1"
      : isMm1 ? "Top 2"
        : isMm2 ? "Top 3"
          : mmOffer ? "Poza Top3" : "Brak MM";

  const rawCheaper = Number(view?.cheaper_offer_count ?? NaN);
  const cheaperLabel = Number.isFinite(rawCheaper) && rawCheaper >= 0 ? String(rawCheaper) : "Brak danych";

  return [
    formatProviderName(o0),
    topClass(o0, isMm0),
    formatOfferPrice(o0, fallbackDays),
    top1High ? "top1-high" : "",
    top1High ? TOP1_HIGH_TITLE : "",
    formatProviderName(o1),
    topClass(o1, isMm1),
    formatOfferPrice(o1, fallbackDays),
    formatProviderName(o2),
    topClass(o2, isMm2),
    formatOfferPrice(o2, fallbackDays),
    formatOfferPrice(mmOffer, fallbackDays),
    mmClass,
    rankLabel,
    cheaperLabel,
    mmState,
    top1High
  ];
}

function resolveLocations(payload, scenarios) {
  if (Array.isArray(payload?.locations) && payload.locations.length) {
    return [...payload.locations];
  }
  const set = new Set();
  for (let i = 0; i < scenarios.length; i += 1) {
    const scenario = scenarios[i];
    if (scenario?.offer_views_by_location) {
      for (const key of Object.keys(scenario.offer_views_by_location)) set.add(key);
    }
    if (scenario?.top_3_plus_mm_by_location) {
      for (const key of Object.keys(scenario.top_3_plus_mm_by_location)) set.add(key);
    }
  }
  return [...set].sort((left, right) => left.localeCompare(right));
}

function buildReportData(payload) {
  const inputScenarios = Array.isArray(payload?.scenarios) ? payload.scenarios : [payload || {}];
  const locations = resolveLocations(payload, inputScenarios);
  const locationTypes = locations.map((location) => (isAirportLocation(location) ? "airport" : "branch"));
  const scenarios = new Array(inputScenarios.length);

  for (let si = 0; si < inputScenarios.length; si += 1) {
    const scenario = inputScenarios[si];
    const parsedDays = Number(scenario?.rental_days);
    const rentalDays = Number.isFinite(parsedDays) ? parsedDays : null;
    const startDate = scenario?.start_date || String(scenario?.pickup_date || "").slice(0, 10);
    const offerViews = scenario?.offer_views_by_location;
    const legacyViews = scenario?.top_3_plus_mm_by_location;
    const rows = new Array(locations.length);

    for (let li = 0; li < locations.length; li += 1) {
      const location = locations[li];
      const byMode = offerViews?.[location];
      const automaticSource = byMode?.automatic || legacyViews?.[location] || null;
      const allSource = byMode?.all || null;
      const automaticView = buildReportView(automaticSource, rentalDays);
      const allView = allSource ? buildReportView(allSource, rentalDays) : [...automaticView];
      rows[li] = [location, locationTypes[li], automaticView, allView];
    }

    const rawErrors = scenario?.errors;
    const errors = Array.isArray(rawErrors) && rawErrors.length
      ? rawErrors.map((error) => ({
        location: error?.location || null,
        error: error?.error || error?.message || String(error || "")
      }))
      : [];

    scenarios[si] = {
      date: startDate || "",
      duration: String(rentalDays ?? ""),
      title: scenarioTitle(scenario, startDate, rentalDays),
      rows,
      errors
    };
  }

  return { locations, scenarios };
}

function serializeInlineJson(value) {
  const json = JSON.stringify(value);
  return json.includes("<") ? json.replace(/</g, "\\u003c") : json;
}

function buildQualityBanner(quality) {
  if (!quality) {
    return "";
  }
  const blocked = quality.status === "failure" || quality.publication_status === "blocked";
  const partial = quality.publication_status === "partial";
  const completionMessages = buildCompletionMessages(quality);
  if (quality.status === "success" && !partial && !blocked && !completionMessages.length) return "";
  const alertSource = blocked
    ? quality.blocking_alerts
    : quality.alerts;
  const alerts = Array.isArray(alertSource)
    ? alertSource
      .filter((item) => !/API-DOM|kontrola DOM|Brak MM Cars Rental dla/i.test(String(item)))
      .filter((item) => !completionMessages.includes(String(item)))
      .map((item) => String(item).replace(/^Validation WARNING:\s*/i, "")
        .replace("Pominiete rekomendacje", "Pominięte rekomendacje")
        .replace("Cele rankingowe nieosiagalne po finalnej stawce", "Nieosiągalne cele rankingowe po zastosowaniu końcowej stawki")
        .replace("Sprzeczne rekomendacje w przedziale duration", "Sprzeczne rekomendacje w przedziale długości najmu")
        .replace("Sanity check MM:", "Kontrola stawek MM:")
        .replace("probek przekracza prog", "próbek przekracza próg")
        .replaceAll("PLN/dzien", "PLN/dzień")
        .replace("roznica", "różnica")
        .replace("powod", "powód")
        .replace("live_rate_changed_since_full_scrape", "cena zmieniła się od pełnego pomiaru")
        .replace("baseline_markup_outside_allowed_range", "narzut poza dopuszczalnym zakresem"))
    : [];
  const message = blocked
    ? "Raport danych został opublikowany, ale nowy Excel zablokowała kontrola jakości."
    : partial
      ? "Częściowo gotowe."
      : quality.status === "success" ? "Gotowe." : "Raport zawiera ostrzeżenia kontroli jakości.";
  const bannerStatus = blocked ? "failure" : partial ? "degraded" : quality.status;
  return `<div class="quality-banner quality-${escapeHtml(bannerStatus)}" role="status"><strong>${escapeHtml(message)}</strong>${completionMessages.map((text) => `<p>${escapeHtml(text)}</p>`).join("")}${alerts.length ? `<details${blocked ? " open" : ""}><summary>Szczegóły (${alerts.length})</summary><ul>${alerts.map((alert) => `<li>${escapeHtml(alert)}</li>`).join("")}</ul></details>` : ""}</div>`;
}

function buildMultiFilter(id, label, options, allLabel = "Wszystkie") {
  const optionHtml = options.map((option) => `<label class="multi-option"><input type="checkbox" value="${escapeHtml(option.value)}"><span>${escapeHtml(option.label)}</span></label>`).join("");
  return `<div class="filter-field"><span class="filter-label" id="${escapeHtml(id)}-label">${escapeHtml(label)}</span><details class="multi-filter" id="${escapeHtml(id)}" data-all-label="${escapeHtml(allLabel)}" aria-labelledby="${escapeHtml(id)}-label"><summary>${escapeHtml(allLabel)}</summary><div class="multi-options t-dropdown">${optionHtml}</div></details></div>`;
}

function buildHtmlReport(payload, options = {}) {
  const reportData = buildReportData(payload);
  const scenarios = reportData.scenarios;
  const generatedAt = payload.generated_at || new Date().toISOString();
  const timeZone = payload.time_zone || REPORT_TIME_ZONE;
  const scenarioDates = scenarios
    .map((scenario) => scenario.date)
    .filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")))
    .sort();
  const minStartDate = scenarioDates[0] || "";
  const maxStartDate = scenarioDates[scenarioDates.length - 1] || "";
  const locations = [...reportData.locations].sort();
  const durations = [...new Set(scenarios.map((scenario) => Number(scenario.duration)).filter(Number.isFinite))].sort((a, b) => a - b);
  // The view the page opens with: all cars, airports only. It is written into the file, so it is
  // readable before the full data arrives, and the page script keeps it instead of rendering it again.
  const defaultView = [];
  let locationChecks = 0;
  let missingMm = 0;
  let errorCount = 0;
  let highTop1Count = 0;
  for (let i = 0; i < scenarios.length; i += 1) {
    const scenario = scenarios[i];
    if (scenario.errors.length) errorCount += scenario.errors.length;
    const rows = [];
    for (let j = 0; j < scenario.rows.length; j += 1) {
      const row = scenario.rows[j];
      if (row[1] === "airport") {
        rows.push(row);
        if (row[3][15] === "missing") missingMm += 1;
        if (row[3][16]) highTop1Count += 1;
      }
    }
    if (rows.length) {
      defaultView.push({ scenario, rows });
      locationChecks += rows.length;
    }
  }
  const firstTables = defaultView.slice(0, INITIAL_SCENARIO_LIMIT);
  const defaultStatus = defaultView.length
    ? `Scenariusze: ${firstTables.length}/${defaultView.length} · pasujące wiersze: ${locationChecks}`
    : "";
  const locationOptions = locations.map((location) => ({ value: location, label: location }));
  const durationOptions = durations.map((duration) => ({ value: String(duration), label: formatDaysLabel(duration) }));
  const mmStateOptions = [
    { value: "missing", label: "Brak MM" },
    { value: "top1-gap", label: "Top1: różnica 10–19,99 PLN/d" },
    { value: "top1-gap-20", label: "Top1: różnica 20–29,99 PLN/d" },
    { value: "top1-gap-30", label: "Top1: różnica min. 30 PLN/d" },
    { value: "close", label: "Do 10 PLN/d od wyższej pozycji" },
    { value: "normal", label: "Pozostałe" }
  ];
  const top1Options = [
    { value: "high", label: "Powyżej 150 PLN/d" },
    { value: "normal", label: "Do 150 PLN/d" }
  ];
  return `<!doctype html>
<html lang="pl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Kontrola cen DiscoverCars</title>
  <link rel="icon" href="data:,">
  <style>
    :root {
      --bg: #f6f6f4;
      --panel: #fff;
      --panel-raised: #f1f2f2;
      --line: #d9dada;
      --line-soft: #e1e2e3;
      --control-line: #858789;
      --radius: 6px;
      --text: #202124;
      --muted: #56595e;
      --focus: #1459b0;
      --yellow-bg: #ffefcb;
      --yellow-text: #513300;
      --blue-bg: #1e5bd7;
      --blue-text: #ffffff;
      --orange-bg: #a44800;
      --orange-text: #ffffff;
      --magenta-bg: #a61e74;
      --magenta-text: #ffffff;
      --red-bg: #c62828;
      --red-text: #ffffff;
      color-scheme: light;
      --dropdown-open-dur: 200ms;
      --dropdown-pre-scale: 0.97;
      --dropdown-ease: cubic-bezier(0.22, 1, 0.36, 1);
      --toast-open: 200ms;
      --toast-close: 150ms;
      --toast-distance: 4px;
      --toast-blur: 0px;
      --toast-scale: 1;
      --toast-ease: cubic-bezier(0.22, 1, 0.36, 1);
    }

    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: "Segoe UI", Arial, sans-serif;
      font-size: 14px;
      line-height: 1.45;
      padding: 12px 20px;
      font-variant-numeric: tabular-nums;
      -webkit-font-smoothing: antialiased;
    }

    ::selection { background: #2f5fb8; color: #ffffff; }

    h1 {
      margin: 0 0 6px;
      font-size: 22px;
      font-weight: 650;
      line-height: 1.25;
      letter-spacing: -0.01em;
    }

    .meta {
      flex-basis: 100%;
      color: var(--muted);
      margin-bottom: 6px;
      font-size: 13px;
    }

    .results-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 4px 24px;
      margin: 0 0 8px;
      color: var(--muted);
      font-size: 12px;
    }
    .legend { display: flex; flex-wrap: wrap; gap: 4px 16px; margin: 0; padding: 0; list-style: none; }
    .legend li { display: flex; align-items: center; gap: 6px; }
    .legend i { width: 12px; height: 12px; border-radius: 3px; box-shadow: inset 0 0 0 1px #00000014; }
    .legend b { font-size: 12px; }

    .toolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: end;
      margin: 0 0 8px;
      padding: 8px;
      border: 1px solid var(--line);
      border-radius: 4px;
      background: var(--panel);
      position: sticky;
      top: 0;
      z-index: 15;
    }

    .toolbar > label, .filter-label { color: var(--muted); font-size: 12px; }
    .toolbar select, .toolbar input[type="date"], .multi-filter > summary {
      display: block;
      margin-top: 4px;
      min-height: 36px;
      border: 1px solid var(--control-line);
      border-radius: var(--radius);
      background-color: var(--panel);
      color: var(--text);
      padding: 6px 10px;
      font: inherit;
      font-size: 13px;
      transition: border-color 120ms;
    }
    .toolbar select:hover, .toolbar input[type="date"]:hover, .multi-filter > summary:hover { border-color: #56595e; }
    .toolbar select, .multi-filter > summary {
      appearance: none;
      padding-right: 30px;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%2356595e' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
      background-repeat: no-repeat;
      background-position: right 8px center;
      background-size: 16px;
    }

    button {
      min-height: 36px;
      border: 1px solid var(--control-line);
      border-radius: var(--radius);
      background: var(--panel);
      color: var(--text);
      padding: 7px 12px;
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background 120ms, border-color 120ms;
    }

    button:hover { background: var(--panel-raised); border-color: #56595e; }
    button:disabled { cursor: default; opacity: 0.55; }

    :focus-visible {
      outline: 3px solid var(--focus);
      outline-offset: 2px;
    }

    .filter-field { min-width: 130px; }
    .filter-label { display: block; }
    .multi-filter { position: relative; margin-top: 4px; }
    .multi-filter > summary {
      min-width: 130px;
      overflow: hidden;
      cursor: pointer;
      list-style: none;
      text-overflow: ellipsis;
      white-space: nowrap;
      line-height: 22px;
    }
    .multi-filter > summary::-webkit-details-marker { display: none; }
    .multi-filter[open] > summary { border-color: var(--focus); }
    .multi-options {
      position: absolute;
      z-index: 20;
      top: calc(100% + 4px);
      left: 0;
      width: max-content;
      min-width: 220px;
      max-width: 340px;
      max-height: 280px;
      overflow-y: auto;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel);
      box-shadow: 0 12px 32px #20212429, 0 2px 6px #20212414;
      padding: 6px;
    }
    .multi-option {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 7px 8px;
      border-radius: 4px;
      color: var(--text);
      font-size: 13px;
      cursor: pointer;
    }
    .multi-option:hover { background: var(--panel-raised); }
    .multi-option input { flex: 0 0 auto; margin: 3px 0 0; accent-color: #202124; }

    .summary {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 18px;
      color: var(--muted);
      margin-bottom: 7px;
      font-size: 13px;
    }

    .summary strong { color: var(--text); }
    .summary-label { flex-basis: 100%; color: var(--text); font-weight: 600; }
    .report-range { display: block; margin-top: 5px; }
    .date-error { margin: 0 0 8px; padding: 8px 14px; border: 1px solid #e2a39c; border-radius: var(--radius); background: #fdeeec; color: #8a1f17; font-size: 13px; }
    input[aria-invalid="true"] { border-color: #a62320 !important; }
    .empty-state p { margin: 0 0 16px; }
    .view-feedback { position: fixed; bottom: 20px; right: 20px; z-index: 30; max-width: min(420px, calc(100vw - 40px)); padding: 12px 16px; background: #202124; border-radius: 8px; box-shadow: 0 12px 32px #20212433; font-size: 13px; color: #fff; pointer-events: none; }
    .copy-fallback { margin-bottom: 7px; }
    .copy-fallback input { width: 100%; padding: 10px; color: var(--text); background: var(--panel); border: 1px solid var(--line); }
    #copy-view { min-width: 112px; }
    .report-heading {
      display:flex; flex-wrap:wrap; align-items:center; gap:4px 24px;
      margin:-12px -20px 12px; padding:8px 20px; min-height:48px; background:#202124; color:white;
    }
    .report-heading h1 { display:flex; align-items:center; gap:12px; margin:0; font-size:17px; }
    .report-heading img { width:28px; height:28px; border-radius:6px; }
    .report-heading a { color:white; }
    .report-heading .meta { flex:1 1 auto; margin:0; color:#d5d6d8; }
    .report-heading .report-range { display:inline-block; margin:0 0 0 20px; }
    .positive-gap { background:#ffe9e5; color:#872519; }
    .positive-gap.gap-2 { background:#ffd2ca; color:#762015; }
    .positive-gap.gap-3 { background:#ffb5a8; color:#5f120d; }
    .negative-gap { background:#e0f3e9; color:#145539; }
    .negative-gap.gap-2 { background:#c3e8d5; }
    .negative-gap.gap-3 { background:#9bdabb; color:#0e3b20; }
    .gap { text-align:right; font-weight:600; }
    @media screen and (min-width:1221px) {
      .unit, .legend-panel > summary { display:none; }
      .gap > span { background:none; }
      .scenario td:is(:nth-child(6),:nth-child(8),:nth-child(10)) .offer-view.mm { width:fit-content; margin-left:6px; padding:3px 6px; border-radius:4px; }
      #report-results tr:not(.scenario-heading,.scenario-errors) > :is(:nth-child(6),:nth-child(8),:nth-child(10)) { border-left:1px solid var(--line); }
      #report-results thead th:is(:nth-child(6),:nth-child(8),:nth-child(10)) { padding-left:12px; }
      .scenario td:is(:nth-child(6),:nth-child(8),:nth-child(10)) .offer-view { padding-left:12px; }
      .scenario td:is(:nth-child(6),:nth-child(8),:nth-child(10)) .offer-view.mm { padding-left:6px; }
      #report-results thead th:nth-child(11), .scenario td:nth-child(11) .offer-view { padding-right:10px; }
      #report-results tr > :nth-child(1):not([colspan]) { padding-left:10px; }
      #report-results .scenario-heading th, #report-results .scenario-errors td { padding-left:10px; }
      .scenario td.view-cell { padding:0; }
      .summary-label { flex-basis:auto; }
      .toolbar { gap:6px; }
      #report-results table { display:block; border-collapse:separate; border-radius:0; overflow:visible; }
      #report-results colgroup { display:none; }
      #report-results thead { display:block; position:sticky; top:var(--filters-height,0); z-index:2; }
      #report-results thead tr { display:grid; grid-template-columns:16% 8% 7% 7% 8% 12% 6% 12% 6% 12% 6%; align-items:stretch; }
      #report-results thead th { position:static; display:flex; align-items:center; min-width:0; }
      #report-results thead th:is(:nth-child(2),:nth-child(3),:nth-child(4),:nth-child(5),:nth-child(7),:nth-child(9),:nth-child(11)) { justify-content:flex-end; }
      #report-results tbody.scenario { display:block; contain-intrinsic-block-size:auto calc(33px + var(--scenario-row-count) * 28px); }
      #report-results tbody.scenario tr:not(.scenario-heading,.scenario-errors) { display:grid; grid-template-columns:16% 8% 7% 7% 8% 12% 6% 12% 6% 12% 6%; align-items:stretch; }
      #report-results tbody.scenario tr:not(.scenario-heading,.scenario-errors) > td { display:flex; align-items:center; min-width:0; }
      #report-results tbody.scenario tr:not(.scenario-heading,.scenario-errors) > td:is(:nth-child(2),:nth-child(3),:nth-child(4),:nth-child(5),:nth-child(7),:nth-child(9),:nth-child(11)) { justify-content:flex-end; }
      #report-results tbody.scenario tr:not(.scenario-heading,.scenario-errors) > td.view-cell > .offer-view { width:100%; min-width:0; display:flex; align-items:center; }
      #report-results tbody.scenario tr:not(.scenario-heading,.scenario-errors) > td.view-cell:is(:nth-child(2),:nth-child(3),:nth-child(4),:nth-child(7),:nth-child(9),:nth-child(11)) > .offer-view { justify-content:flex-end; }
      #report-results tbody.scenario tr:not(.scenario-heading,.scenario-errors) > td:is(:nth-child(6),:nth-child(8),:nth-child(10)) > .offer-view.mm { width:fit-content; min-height:0; }
      #report-results tbody.scenario tr.scenario-heading { display:block; position:sticky; top:calc(var(--filters-height,0px) + var(--columns-height,0px)); z-index:1; }
      #report-results tbody.scenario tr.scenario-heading th { display:block; position:static; }
      #report-results tbody.scenario tr.scenario-errors, #report-results tbody.scenario tr.scenario-errors td { display:block; }
      .toolbar .filter-field, .toolbar .multi-filter > summary { min-width:118px; }
      .scenario td, .scenario th { font-size:12px; }
    }
    .report-nav { margin: 0; }
    a { color: #154f99; text-underline-offset: 3px; }
    .report-nav a { display: inline-flex; min-height: 36px; align-items: center; font-size: 13px; }
    .quality-banner summary { cursor: pointer; padding: 2px 0; }
    .quality-banner ul { margin: 4px 0; padding-left: 20px; line-height: 1.5; overflow-wrap: anywhere; }
    .t-dropdown {
      transform-origin: top left;
    }
    .multi-filter[open] .t-dropdown { animation: dropdown-open var(--dropdown-open-dur) var(--dropdown-ease); }
    @keyframes dropdown-open {
      from { transform: scale(var(--dropdown-pre-scale)); opacity: 0; }
      to { transform: scale(1); opacity: 1; }
    }
    .t-toast {
      opacity: 0;
      transform: translateY(var(--toast-distance)) scale(var(--toast-scale));
      filter: blur(var(--toast-blur));
      transition: opacity var(--toast-close) var(--toast-ease), transform var(--toast-close) var(--toast-ease), filter var(--toast-close) var(--toast-ease);
    }
    .t-toast.is-open {
      opacity: 1;
      transform: translateY(0) scale(1);
      filter: blur(0);
      transition: opacity var(--toast-open) var(--toast-ease), transform var(--toast-open) var(--toast-ease), filter var(--toast-open) var(--toast-ease);
    }
    @media (prefers-reduced-motion: reduce) {
      .t-dropdown, .t-toast { transition: none !important; animation: none !important; }
    }

    .compact-filter-toggle { display: none; }
    .toolbar-actions { display: flex; gap: 4px; margin-left: auto; }
    #reset-filters { border-color: transparent; color: #154f99; }
    #reset-filters:hover { background: var(--panel-raised); }

    .quality-banner {
      display: flex;
      flex-wrap: wrap;
      gap: 2px 16px;
      margin: 0 0 12px;
      padding: 8px 14px;
      border: 1px solid #e8c873;
      border-radius: var(--radius);
      background: #fff4d6;
      color: #5d4100;
      font-size: 13px;
    }

    .quality-banner p { margin: 0; }
    .quality-banner details { flex-basis: 100%; }
    .quality-success { border-color: #a9d3bb; background: #e8f5ee; color: #17633c; }
    .quality-failure { border-color: #e2a39c; background: #fdeeec; color: #8a1f17; }

    body[data-pending-view] .summary, body[data-pending-view="all"] #report-results { visibility:hidden; }
    .scenario-heading th { text-align:left; background:#f1f2f2; padding:6px; border-top:1px solid var(--line); }
    .scenario:first-of-type .scenario-heading th { border-top:0; }
    .scenario-heading h2 { display:flex; align-items:baseline; gap:10px; margin:0; font-size:13px; font-weight:400; color:var(--muted); }
    .scenario-heading strong { min-width:52px; color:var(--text); font-size:14px; font-weight:700; }
    .scenario-errors td { text-align:left; padding-block:4px; }
    .scenario {
      content-visibility: auto;
      contain-intrinsic-block-size: auto calc(60px + var(--scenario-row-count) * 28px);
    }

    @media print {
      .scenario { content-visibility: visible; contain-intrinsic-block-size: none; }
    }

    h2 {
      margin: 0 0 8px;
      font-size: 15px;
      font-weight: 650;
    }

    table {
      width: 100%;
      border-collapse: separate;
      border-spacing: 0;
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 4px;
      overflow: hidden;
      table-layout: fixed;
    }

    col.col-location { width:16%; }
    col.col-company { width:12%; }
    col.col-rate { width:6%; }
    col.col-mm-rate, col.col-gap { width:8%; }
    col.col-rank, col.col-count { width:7%; }

    th, td {
      border: 0;
      border-bottom: 1px solid var(--line-soft);
      padding: 5px 6px;
      text-align: left;
      white-space: normal;
      vertical-align: middle;
      overflow-wrap: anywhere;
      line-height: 1.25;
    }

    th {
      color: var(--muted);
      font-weight: 600;
      background: #e8e9e9;
      border-bottom-color: var(--line);
      font-size: 11px;
    }

    td {
      color: var(--text);
      font-weight: 400;
      font-size: 12px;
    }

    tbody tr:last-child td { border-bottom: 0; }

    tbody tr:hover td.location { background-color: #f1f2f2; }

    tr > :is(:nth-child(2),:nth-child(3),:nth-child(4),:nth-child(5),:nth-child(7),:nth-child(9),:nth-child(11)) {
      text-align:right;
    }
    .scenario td { font-variant-numeric:tabular-nums; }
    .scenario tr:hover td { box-shadow:inset 0 0 0 70px #20345f09; }

    .view-cell { padding: 0; }
    .offer-view { display: block; padding: 5px 6px; min-height: 100%; }
    .rank-cell, .count-cell { color: var(--text); }

    td.location {
      color: var(--text);
      font-weight: 600;
    }

    .mm {
      background: var(--yellow-bg);
      color: var(--yellow-text);
    }

    .mm-close {
      background: var(--red-bg);
      color: var(--red-text);
    }

    .mm-top1-gap {
      background: var(--blue-bg);
      color: var(--blue-text);
    }

    .mm-top1-gap-20 {
      background: var(--orange-bg);
      color: var(--orange-text);
    }

    .mm-top1-gap-30 {
      background: var(--magenta-bg);
      color: var(--magenta-text);
    }

    .top1-high {
      color: #8f1d1d;
      font-weight: 700;
    }

    .muted {
      color: var(--muted);
    }

    .errors { color: #a62320; }
    .errors summary { cursor: pointer; }
    .errors ul { margin: 4px 0; padding-left: 20px; }

    .empty-state {
      margin: 0 0 40px;
      padding: 56px 20px;
      border: 1px solid var(--line);
      border-radius: var(--radius);
      background: var(--panel);
      color: var(--text);
      font-size: 15px;
      text-align: center;
    }

    .report-actions {
      display: flex;
      justify-content: center;
      margin: 16px 0 40px;
    }

    @media (max-width: 1100px) {
      body { padding: 14px; }
      th, td { padding: 5px; }
      td { font-size: 11px; }
    }

    @media (max-width: ${COMPACT_LAYOUT_MAX_WIDTH}px) {
      body { padding: 10px; }
      .report-heading { margin:-10px -10px 10px; padding:10px; }
      .report-heading { gap:2px 16px; }
      .report-heading .meta { display:flex; flex-wrap:wrap; flex-basis:100%; gap:0 12px; font-size:12px; }
      .report-heading .report-range { margin:0; }
      .report-nav a { min-height:44px; margin-block:-8px; }
      .summary { gap: 2px 14px; }
      .compact-filter-toggle {
        display: block;
        width: 100%;
        margin-bottom: 8px;
        padding-right: 36px;
        background: var(--panel) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%2356595e' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6h16M7 12h10M10 18h4'/%3E%3C/svg%3E") no-repeat right 12px center / 18px;
        text-align: left;
      }
      .toolbar { position: static; padding: 10px; }
      .toolbar > label, .filter-field { flex: 1 1 145px; min-width: 0; }
      .toolbar select, .toolbar input[type="date"], .multi-filter > summary { width: 100%; }
      .multi-options { max-width: calc(100vw - 20px); }
      .filter-field:nth-of-type(even) .multi-options { left: auto; right: 0; }
      .legend-panel[open] { flex-basis: 100%; }
      .legend-panel > summary { padding: 6px 0; cursor: pointer; }
      .legend { flex-direction: column; padding: 4px 0 8px; font-size: 13px; }
      .scenario { margin-bottom: 24px; contain-intrinsic-block-size: auto calc(38px + var(--scenario-row-count) * 182px); }
      table, tbody, tr, td { display: block; width: 100%; }
      table { border: 0; border-radius: 0; background: transparent; overflow: visible; }
      colgroup, thead { display: none; }
      tbody { display: grid; gap: 10px; }
      tr { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; background: var(--panel); }
      .scenario tr > td { min-width:0; padding:5px 10px; font-size:13px; }
      .scenario tr > td.location { grid-column:1/-1; border-bottom:0; padding:8px 10px 4px; font-size:14px; }
      .scenario tr > td:nth-child(n+2):nth-child(-n+5) { grid-column:span 3; padding:0 4px 8px 10px; text-align:left; }
      .scenario tr > td:nth-child(n+2):nth-child(-n+5)::before { display:block; margin-bottom:2px; font-size:12px; white-space:nowrap; }
      .scenario tr > td:nth-child(n+2):nth-child(-n+5) .offer-view { min-height:0; padding:2px 0; }
      .scenario tr > td:nth-child(2) .offer-view.mm { width:fit-content; margin-left:-6px; padding:2px 6px; border-radius:4px; }
      .scenario tr > td:nth-child(2) .unit { display:none; }
      .scenario tr > td.gap, .scenario tr > td.mm { background:none; }
      .gap > span { display:inline-block; margin-left:-6px; padding:2px 6px; border-radius:4px; }
      .scenario tr > td:is(:nth-child(6),:nth-child(8),:nth-child(10)) { grid-column:span 8; display:grid; grid-template-columns:46px minmax(0,1fr); align-items:center; }
      .scenario tr > td:is(:nth-child(7),:nth-child(9),:nth-child(11)) { grid-column:span 4; }
      .scenario tr > td:is(:nth-child(6),:nth-child(8),:nth-child(10)) .offer-view { width:fit-content; margin-left:-6px; padding:2px 6px; border-radius:4px; }
      .scenario tr > td:is(:nth-child(7),:nth-child(9),:nth-child(11)) .offer-view { padding:2px 0; }
      .scenario tr > td:nth-child(n+10) { border-bottom:0; }
      .scenario tr.scenario-heading { display:block; border:0; border-radius:0; background:none; }
      .scenario-heading th { display:block; border:0; padding:0; background:none; }
      .scenario-heading h2 { font-size:14px; }
      .scenario-heading strong { min-width:0; font-size:18px; }
      .scenario tr.scenario-errors { display:block; border:0; background:none; }
      .scenario tr:hover td { box-shadow:none; }
      .toolbar select, .toolbar input[type="date"], .multi-filter > summary, button, .multi-option { min-height: 44px; }
      .multi-filter > summary { line-height: 30px; }
      .multi-option { align-items: center; font-size: 14px; }
      .multi-option input { width: 18px; height: 18px; }
      .multi-options { max-height: min(280px, 45vh); }
      td::before { color: var(--muted); font-weight: 400; }
      @media (min-width: 700px) {
        .scenario { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; contain-intrinsic-block-size: auto calc(38px + var(--scenario-row-count) * 91px); }
        .scenario-heading, .scenario-errors { grid-column: 1 / -1; }
      }
      @media (min-width: 1040px) {
        .scenario { grid-template-columns: repeat(3, minmax(0, 1fr)); contain-intrinsic-block-size: auto calc(38px + var(--scenario-row-count) * 61px); }
      }
      td:nth-child(2)::before { content:"MM PLN/d"; }
      td:nth-child(3)::before { content:"Pozycja"; }
      td:nth-child(4)::before { content:"Tańsze oferty"; }
      td:nth-child(5)::before { content:"MM − konk."; }
      td:nth-child(6)::before { content:"Top 1"; }
      td:nth-child(8)::before { content:"Top 2"; }
      td:nth-child(10)::before { content:"Top 3"; }
    }
  </style>
</head>
<body data-offer-view="all">
  <header class="report-heading"><h1><img src="${LOGO_DATA_URI}" alt="" width="28" height="28">Kontrola cen DiscoverCars</h1>
  <div class="meta">Wygenerowano: ${escapeHtml(formatDateTime(generatedAt, timeZone))} · strefa ${escapeHtml(timeZone)}${minStartDate ? `<span class="report-range">Start najmu: ${escapeHtml(minStartDate.split("-").reverse().join("."))} – ${escapeHtml(maxStartDate.split("-").reverse().join("."))}</span>` : ""}</div>
  <nav class="report-nav" aria-label="Raporty"><a href="https://prejsik.github.io/discovercars-tool/manual-reports/index.html">Raporty ręczne i pliki Excel</a></nav>
  </header>
  ${buildQualityBanner(options.quality)}
  <div class="summary" role="region" aria-label="Podsumowanie bieżącego widoku">
    <span class="summary-label" id="summary-view">Wszystkie auta · Lotniska</span>
    <span><strong id="summary-scenarios">${defaultView.length}</strong> <span id="summary-scenarios-label">${polishPlural(defaultView.length, "scenariusz", "scenariusze", "scenariuszy")}</span></span>
    <span><strong id="summary-checks">${locationChecks}</strong> <span id="summary-checks-label">${polishPlural(locationChecks, "sprawdzenie", "sprawdzenia", "sprawdzeń")} lokalizacji</span></span>
    <span><strong id="summary-missing">${missingMm}</strong> bez MM Cars Rental</span>
    <span><strong>${errorCount}</strong> ${polishPlural(errorCount, "błąd", "błędy", "błędów")} w całym raporcie</span>
    <span><strong id="summary-high">${highTop1Count}</strong> ze stawką Top1 &gt; ${PRICING_RULES.top1HighRateThresholdPlnDay} PLN/d</span>
  </div>
  <button class="compact-filter-toggle" id="toggle-filters" type="button" aria-expanded="false" aria-controls="report-filters">Pokaż filtry: lotniska</button>
  <div class="toolbar" id="report-filters" role="region" aria-label="Filtry raportu">
    <label>Skrzynia<select id="filter-transmission"><option value="all">Wszystkie auta</option><option value="automatic">Tylko automaty</option></select></label>
    <label>Oddziały<select id="filter-location-type"><option value="airport">Lotniska</option><option value="all">Wszystkie oddziały</option></select></label>
    <label>Start od<input id="filter-date-from" type="date"${minStartDate ? ` min="${escapeHtml(minStartDate)}"` : ""}${maxStartDate ? ` max="${escapeHtml(maxStartDate)}"` : ""}></label>
    <label>Start do<input id="filter-date-to" type="date"${minStartDate ? ` min="${escapeHtml(minStartDate)}"` : ""}${maxStartDate ? ` max="${escapeHtml(maxStartDate)}"` : ""}></label>
    ${buildMultiFilter("filter-location", "Lokalizacja", locationOptions)}
    ${buildMultiFilter("filter-duration", "Długość najmu", durationOptions)}
    ${buildMultiFilter("filter-state", "Stan MM", mmStateOptions)}
    ${buildMultiFilter("filter-top1", "Kontrola Top1", top1Options)}
    <div class="toolbar-actions">
      <button id="copy-view" type="button">Kopiuj widok</button>
      <button id="reset-filters" type="button">Wyczyść filtry</button>
    </div>
  </div>
  <div class="date-error" id="date-error" role="alert" hidden></div>
  <div class="view-feedback t-toast" id="view-feedback" role="status" aria-live="polite"></div>
  <div class="copy-fallback" id="copy-fallback" hidden><label>Link do widoku<input id="view-link" type="url" readonly></label></div>
  <div class="results-bar">
  <div class="results-status" id="results-status" role="status" aria-live="polite">${defaultStatus}</div>
  <details class="legend-panel" id="legend">
    <summary>Legenda oznaczeń</summary>
    <ul class="legend" aria-label="Znaczenie oznaczeń">
      <li title="Oferta MM Cars Rental"><i class="mm"></i>MM Cars Rental</li>
      <li title="Oferta MM jest do 10 PLN/d droższa od wyżej sklasyfikowanej firmy"><i class="mm-close"></i>do 10 PLN/d od wyższej pozycji</li>
      <li title="MM jest Top1, druga firma jest droższa o 10–19,99 PLN/d"><i class="mm-top1-gap"></i>Top1 z zapasem 10–19,99</li>
      <li title="MM jest Top1, druga firma jest droższa o 20–29,99 PLN/d"><i class="mm-top1-gap-20"></i>Top1 z zapasem 20–29,99</li>
      <li title="MM jest Top1, druga firma jest droższa o co najmniej 30 PLN/d"><i class="mm-top1-gap-30"></i>Top1 z zapasem ≥ 30</li>
      <li title="Stawka Top1 przekracza ${PRICING_RULES.top1HighRateThresholdPlnDay} PLN/d"><b class="top1-high">Top1 &gt; ${PRICING_RULES.top1HighRateThresholdPlnDay} PLN/d</b></li>
    </ul>
  </details>
  <script>
    // Settle the layout before the first tables are painted. A link with filters waits for its own view.
    document.getElementById("legend").open = !matchMedia("(max-width: ${COMPACT_LAYOUT_MAX_WIDTH}px)").matches;
    document.getElementById("report-filters").hidden = !document.getElementById("legend").open;
    if (location.search) {
      document.body.dataset.pendingView = "all";
      document.getElementById("results-status").textContent = "";
    }
  </script>
  </div>
  <div class="empty-state" id="empty-state" hidden role="region" aria-label="Wyniki filtrowania"><p id="empty-message">Brak wyników dla wybranych filtrów.</p><button type="button" id="empty-reset">Wyczyść filtry</button></div>
  <main id="report-results">${firstTables.length ? `${tableHeader}${firstTables.map((item) => buildScenarioBody(item, "all")).join("")}</table>` : ""}</main>
  <div class="report-actions"><button id="load-more" type="button" hidden>Pokaż kolejne</button></div>
  <script>
    ${REPORT_VIEW_SOURCE}

    // This script stands before the data. While the data still loads, filters answer from the
    // scenarios that have already arrived; counts wait for the whole report.
    const scenarios = [];
    let reportComplete = false;
    let started = false;
    let unreadText = "";
    let readNode = null;
    let readLength = 0;

    // The data is {"locations":[...],"scenarios":[{"date":"...",...},{"date":"...",...}]}, in the order of the tables.
    // Reads the scenarios that arrived since the last call; "last" reads the rest and fails when the file was cut.
    function readArrivedScenarios(last = false) {
      if (last && !scenarios.length) {
        started = true;
        unreadText = "";
        readNode = null;
        for (const scenario of JSON.parse(document.getElementById("report-data").textContent).scenarios) {
          scenarios.push(scenario);
        }
        return true;
      }
      let added = false;
      let node = readNode || document.getElementById("report-data")?.firstChild;
      for (; node; node = node.nextSibling) {
        if (node !== readNode) readLength = 0;
        if (node.length > readLength) {
          unreadText += node.substringData(readLength, node.length - readLength);
          added = true;
        }
        readNode = node;
        readLength = node.length;
      }
      if (!added && !last) return false;
      if (!started) {
        const start = unreadText.indexOf('"scenarios":[');
        if (start < 0) return false;
        unreadText = unreadText.slice(start + 13);
        started = true;
      }
      const end = last ? unreadText.length : unreadText.lastIndexOf('},{"date":"') + 1;
      if (!end) return false;
      let arrived;
      try {
        arrived = JSON.parse('{"scenarios":[' + unreadText.slice(0, end) + (last ? "" : "]}")).scenarios;
      } catch (error) {
        if (last) throw error;
        // These characters stood inside a scenario. A later cut, or the end of the file, includes it whole.
        return false;
      }
      unreadText = last ? "" : unreadText.slice(end + 1);
      if (last) readNode = null;
      for (const scenario of arrived) scenarios.push(scenario);
      return true;
    }

    const transmissionControl = document.getElementById("filter-transmission");
    const locationTypeControl = document.getElementById("filter-location-type");
    const dateFromControl = document.getElementById("filter-date-from");
    const dateToControl = document.getElementById("filter-date-to");
    const resetControl = document.getElementById("reset-filters");
    const copyViewControl = document.getElementById("copy-view");
    const toolbar = document.getElementById("report-filters");
    const filterToggle = document.getElementById("toggle-filters");
    const resultsStatus = document.getElementById("results-status");
    const emptyState = document.getElementById("empty-state");
    const dateError = document.getElementById("date-error");
    const viewFeedback = document.getElementById("view-feedback");
    const copyFallback = document.getElementById("copy-fallback");
    const loadMoreControl = document.getElementById("load-more");
    const reportResults = document.getElementById("report-results");
    // Both rows can wrap as the viewport changes. Keep the date and duration
    // just below the column labels while comparing many branches.
    const headerObserver = typeof ResizeObserver === "function" ? new ResizeObserver(entries => {
      for (const {target} of entries) {
        const key = target === toolbar ? "--filters-height" : "--columns-height";
        reportResults.style.setProperty(key, target.offsetHeight + "px");
      }
    }) : null;
    headerObserver?.observe(toolbar);
    const multiControls = ["filter-location", "filter-duration", "filter-state", "filter-top1"].map((id) => document.getElementById(id));
    const compactViewport = window.matchMedia("(max-width: ${COMPACT_LAYOUT_MAX_WIDTH}px)");
    const reportMinDate = ${JSON.stringify(minStartDate)};
    const reportMaxDate = ${JSON.stringify(maxStartDate)};
    const scenarioPageSize = ${INITIAL_SCENARIO_LIMIT};
    let visibleScenarioLimit = scenarioPageSize;
    let matchingScenariosCache = [];
    let matchingRowsCache = 0;
    let renderedScenarioCount = 0;
    let rowsOfScenario = null;
    let filteredScenarioCount = 0;
    let missingCount = 0;
    let highCount = 0;
    let firstTables = reportResults.firstElementChild;
    let firstTablesUntouched = Boolean(firstTables);
    if (firstTablesUntouched) headerObserver?.observe(firstTables.tHead);
    let feedbackTimer;

    function activeFilterSuffix() {
      const count = Number(transmissionControl.value !== "all")
        + Number(Boolean(dateFromControl.value || dateToControl.value))
        + multiControls.filter((control) => selectedValues(control).size > 0).length;
      if (!count) return "";
      const noun = count === 1 ? "filtr" : count < 5 ? "filtry" : "filtrów";
      return " · " + count + " " + noun;
    }

    function isDefaultView() {
      return locationTypeControl.value === "airport" && !activeFilterSuffix();
    }

    function updateCompactFilterToggle(collapsed = toolbar.hidden) {
      const locationLabel = locationTypeControl.value === "airport" ? "lotniska" : "wszystkie oddziały";
      filterToggle.textContent = (collapsed ? "Pokaż filtry: " : "Ukryj filtry: ") + locationLabel + activeFilterSuffix();
      filterToggle.setAttribute("aria-expanded", String(!collapsed));
    }

    let appliedCompactLayout = null;
    function syncCompactLayout() {
      const compact = compactViewport.matches;
      // Print media can cross the breakpoint without changing the on-screen view.
      if (appliedCompactLayout !== null && (window.matchMedia("print").matches || compact === appliedCompactLayout)) return;
      appliedCompactLayout = compact;
      visibleScenarioLimit = scenarioPageSize;
      toolbar.hidden = compact;
      document.getElementById("legend").open = !compact;
      updateCompactFilterToggle(toolbar.hidden);
      applyFilters(false);
    }

    function selectedValues(control) {
      return new Set(Array.from(control.querySelectorAll("input:checked")).map((input) => input.value));
    }

    function updateMultiSummary(control) {
      const checked = Array.from(control.querySelectorAll("input:checked"));
      const summary = control.querySelector("summary");
      let text;
      if (!checked.length) {
        text = control.dataset.allLabel;
      } else if (checked.length === 1) {
        text = checked[0].closest("label").querySelector("span").textContent;
      } else {
        text = checked.length + " wybrane";
      }
      summary.textContent = text;
      summary.setAttribute("aria-label", control.previousElementSibling.textContent + ": " + text);
    }

    function updateShareableUrl() {
      const params = new URLSearchParams();
      if (transmissionControl.value !== "all") params.set("view", transmissionControl.value);
      if (locationTypeControl.value !== "airport") params.set("branches", locationTypeControl.value);
      if (dateFromControl.value) params.set("from", dateFromControl.value);
      if (dateToControl.value) params.set("to", dateToControl.value);
      const parameterNames = ["location", "days", "mm", "top1"];
      multiControls.forEach((control, index) => {
        selectedValues(control).forEach((value) => params.append(parameterNames[index], value));
      });
      const query = params.toString();
      history.replaceState(null, "", location.pathname + (query ? "?" + query : "") + location.hash);
    }

    function restoreFiltersFromUrl() {
      const params = new URLSearchParams(location.search);
      if (["all", "automatic"].includes(params.get("view"))) transmissionControl.value = params.get("view");
      if (["airport", "all"].includes(params.get("branches"))) locationTypeControl.value = params.get("branches");
      if (/^\\d{4}-\\d{2}-\\d{2}$/.test(params.get("from") || "")) dateFromControl.value = params.get("from");
      if (/^\\d{4}-\\d{2}-\\d{2}$/.test(params.get("to") || "")) dateToControl.value = params.get("to");
      const parameterNames = ["location", "days", "mm", "top1"];
      multiControls.forEach((control, index) => {
        const selected = new Set(params.getAll(parameterNames[index]));
        control.querySelectorAll("input").forEach((input) => { input.checked = selected.has(input.value); });
      });
      dateToControl.min = dateFromControl.value || reportMinDate;
      dateFromControl.max = dateToControl.value || reportMaxDate;
    }

    function clearTables() {
      const head = reportResults.querySelector("thead");
      if (head) headerObserver?.unobserve(head);
      reportResults.replaceChildren();
    }

    function renderScenarioPage(append = false) {
      const shownSections = Math.min(visibleScenarioLimit, matchingScenariosCache.length);
      const startIndex = append ? renderedScenarioCount : 0;
      const html = matchingScenariosCache
        .slice(startIndex, shownSections)
        .map((item) => buildScenarioBody(item, transmissionControl.value))
        .join("");
      if (append && startIndex) {
        reportResults.querySelector("table").insertAdjacentHTML("beforeend", html);
      } else if (!firstTablesUntouched || !isDefaultView()) {
        clearTables();
        reportResults.innerHTML = html ? tableHeader + html + "</table>" : "";
        if (html) headerObserver?.observe(reportResults.querySelector("thead"));
      }
      firstTablesUntouched = false;
      renderedScenarioCount = shownSections;
      const loading = !reportComplete && dateError.hidden;
      emptyState.hidden = loading || matchingScenariosCache.length > 0;
      document.getElementById("empty-message").textContent = dateError.hidden
        ? "Brak wyników dla wybranych filtrów."
        : "Nie można wyświetlić wyników dla nieprawidłowego zakresu dat.";
      loadMoreControl.hidden = shownSections >= matchingScenariosCache.length;
      loadMoreControl.textContent = loading ? "Pokaż kolejne" : "Pokaż kolejne " + Math.min(
        scenarioPageSize,
        matchingScenariosCache.length - shownSections
      );
      const status = loading
        ? (shownSections ? "Pierwsze wyniki" : "Szukam wyników") + " · raport się wczytuje"
        : matchingScenariosCache.length
        ? "Scenariusze: " + shownSections + "/" + matchingScenariosCache.length + " · pasujące wiersze: " + matchingRowsCache
        : dateError.hidden ? "Brak pasujących scenariuszy" : "Nieprawidłowy zakres dat";
      // Screen readers announce every write to this line.
      if (resultsStatus.textContent !== status) resultsStatus.textContent = status;
    }

    function validateDates() {
      const reversed = dateFromControl.value && dateToControl.value && dateFromControl.value > dateToControl.value;
      const outOfRange = [dateFromControl, dateToControl].filter((input) => input.value
        && ((reportMinDate && input.value < reportMinDate) || (reportMaxDate && input.value > reportMaxDate)));
      const message = reversed ? "Data końcowa nie może być wcześniejsza niż data początkowa."
        : outOfRange.length ? "Daty poza zakresem raportu: " + reportMinDate + " – " + reportMaxDate + "." : "";
      dateError.hidden = !message;
      dateError.textContent = message;
      [dateFromControl, dateToControl].forEach((input) => {
        input.setAttribute("aria-describedby", "date-error");
        input.setAttribute("aria-invalid", String(Boolean(reversed || outOfRange.includes(input))));
      });
      return !message;
    }

    function applyFilters(resetLimit = true, keepFeedback = false) {
      if (resetLimit) {
        visibleScenarioLimit = scenarioPageSize;
      }
      if (!keepFeedback) {
        copyFallback.hidden = true;
        viewFeedback.textContent = "";
        clearTimeout(feedbackTimer);
        viewFeedback.classList.remove("is-open");
      }
      const offerView = transmissionControl.value;
      const locationType = locationTypeControl.value;
      document.body.dataset.offerView = offerView;
      const dateFrom = dateFromControl.value;
      const dateTo = dateToControl.value;
      const datesValid = validateDates();
      const selectedLocations = selectedValues(multiControls[0]);
      const selectedDurations = selectedValues(multiControls[1]);
      const selectedStates = selectedValues(multiControls[2]);
      const selectedTop1States = selectedValues(multiControls[3]);
      multiControls.forEach(updateMultiSummary);
      updateCompactFilterToggle(toolbar.hidden);
      updateShareableUrl();
      if (!reportComplete && isDefaultView()) {
        showFirstTables();
        return;
      }

      rowsOfScenario = (scenario) => {
        const scenarioMatch = datesValid && (!dateFrom || scenario.date >= dateFrom)
          && (!dateTo || scenario.date <= dateTo)
          && (!selectedDurations.size || selectedDurations.has(scenario.duration));
        if (!scenarioMatch) return [];

        return scenario.rows.filter((row) => {
          const view = offerView === "all" ? row[3] : row[2];
          const mmState = view[15];
          const top1State = view[16] ? "high" : "normal";
          const top1Match = !selectedTop1States.size || selectedTop1States.has(top1State);
          const locationTypeMatch = locationType === "all" || row[1] === locationType;
          const locationMatch = !selectedLocations.size || selectedLocations.has(row[0]);
          const stateMatch = !selectedStates.size || selectedStates.has(mmState);
          return locationTypeMatch && locationMatch && stateMatch && top1Match;
        });
      };
      matchingScenariosCache = [];
      matchingRowsCache = 0;
      filteredScenarioCount = 0;
      missingCount = 0;
      highCount = 0;
      if (!reportComplete) readArrivedScenarios();
      showMatches(false);
    }

    // The view the file opens with, with its counts: shown again when filters are cleared before the data arrives.
    function showFirstTables() {
      rowsOfScenario = null;
      if (!firstTablesUntouched) {
        clearTables();
        if (firstTables) {
          reportResults.append(firstTables);
          headerObserver?.observe(firstTables.tHead);
          firstTablesUntouched = true;
        }
      }
      delete document.body.dataset.pendingView;
      emptyState.hidden = true;
      loadMoreControl.hidden = true;
      resultsStatus.textContent = ${JSON.stringify(defaultStatus)};
    }

    // Filters the scenarios not filtered yet. Later ones only add tables at the end.
    function showMatches(append) {
      const offerView = transmissionControl.value;
      for (; filteredScenarioCount < scenarios.length; filteredScenarioCount += 1) {
        const scenario = scenarios[filteredScenarioCount];
        const rows = rowsOfScenario(scenario);
        if (rows.length > 0) {
          matchingScenariosCache.push({ scenario, rows });
          matchingRowsCache += rows.length;
          rows.forEach((row) => {
            const view = offerView === "all" ? row[3] : row[2];
            missingCount += Number(view[15] === "missing");
            highCount += Number(Boolean(view[16]));
          });
        }
      }
      renderScenarioPage(append);
      if (!reportComplete) {
        document.body.dataset.pendingView = "counts";
        return;
      }

      delete document.body.dataset.pendingView;
      const matchingScenarios = matchingScenariosCache.length;
      document.getElementById("summary-view").textContent = transmissionControl.selectedOptions[0].textContent
        + " · " + locationTypeControl.selectedOptions[0].textContent + activeFilterSuffix();
      document.getElementById("summary-scenarios").textContent = matchingScenarios;
      document.getElementById("summary-scenarios-label").textContent = polishPlural(matchingScenarios, "scenariusz", "scenariusze", "scenariuszy");
      document.getElementById("summary-checks").textContent = matchingRowsCache;
      document.getElementById("summary-checks-label").textContent = polishPlural(matchingRowsCache, "sprawdzenie", "sprawdzenia", "sprawdzeń") + " lokalizacji";
      document.getElementById("summary-missing").textContent = missingCount;
      document.getElementById("summary-high").textContent = highCount;
    }

    function readWhileLoading() {
      if (reportComplete) return;
      // Without a filter the first tables are enough, and the data is read once, at the end.
      if (rowsOfScenario && readArrivedScenarios()) showMatches(true);
      setTimeout(readWhileLoading, 300);
    }

    function resetDateBounds() {
      if (reportMaxDate) {
        dateFromControl.max = reportMaxDate;
      } else {
        dateFromControl.removeAttribute("max");
      }
      if (reportMinDate) {
        dateToControl.min = reportMinDate;
      } else {
        dateToControl.removeAttribute("min");
      }
    }

    function resetFilters() {
      transmissionControl.value = "all";
      locationTypeControl.value = "airport";
      dateFromControl.value = "";
      dateToControl.value = "";
      resetDateBounds();
      multiControls.forEach((control) => {
        control.open = false;
        control.querySelectorAll("input:checked").forEach((input) => { input.checked = false; });
      });
      applyFilters(true);
    }

    transmissionControl.addEventListener("input", () => applyFilters(true));
    locationTypeControl.addEventListener("input", () => applyFilters(true));
    dateFromControl.addEventListener("input", () => {
      dateToControl.min = dateFromControl.value || reportMinDate;
      applyFilters(true);
    });
    dateToControl.addEventListener("input", () => {
      dateFromControl.max = dateToControl.value || reportMaxDate;
      applyFilters(true);
    });
    multiControls.forEach((control) => {
      control.addEventListener("change", () => applyFilters(true));
      control.addEventListener("toggle", () => {
        if (control.open) {
          multiControls.filter((other) => other !== control).forEach((other) => { other.open = false; });
        }
      });
    });
    resetControl.addEventListener("click", resetFilters);
    document.getElementById("empty-reset").addEventListener("click", () => {
      resetFilters();
      (toolbar.hidden ? filterToggle : transmissionControl).focus();
    });
    copyViewControl.addEventListener("click", async () => {
      clearTimeout(feedbackTimer);
      copyViewControl.disabled = true;
      try {
        if (location.protocol === "file:") throw new Error("local-file");
        await navigator.clipboard.writeText(window.location.href);
        viewFeedback.textContent = "Link do wybranego widoku skopiowany.";
      } catch {
        if (location.protocol === "file:") {
          viewFeedback.textContent = "To lokalny plik. Do udostępnienia potrzebna jest opublikowana wersja raportu.";
        } else {
          viewFeedback.textContent = "Schowek jest niedostępny. Link do widoku:";
          copyFallback.hidden = false;
          const input = document.getElementById("view-link");
          input.value = window.location.href;
          input.focus();
          input.select();
        }
      } finally {
        viewFeedback.classList.add("is-open");
        feedbackTimer = window.setTimeout(() => viewFeedback.classList.remove("is-open"), 5000);
        copyViewControl.disabled = false;
      }
    });
    filterToggle.addEventListener("click", () => {
      toolbar.hidden = !toolbar.hidden;
      updateCompactFilterToggle(toolbar.hidden);
    });
    loadMoreControl.addEventListener("click", () => {
      const previousCount = renderedScenarioCount;
      visibleScenarioLimit += scenarioPageSize;
      renderScenarioPage(true);
      const nextHeading = reportResults.querySelector("table")?.tBodies[previousCount]?.querySelector("h2");
      if (nextHeading) {
        nextHeading.tabIndex = -1;
        nextHeading.focus();
      }
    });
    document.addEventListener("click", (event) => {
      if (!event.target.closest(".multi-filter")) {
        multiControls.forEach((control) => { control.open = false; });
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        const active = document.activeElement.closest(".multi-filter[open]");
        multiControls.forEach((control) => { control.open = false; });
        if (active) active.querySelector("summary").focus();
      }
    });
    compactViewport.addEventListener("change", syncCompactLayout);
    restoreFiltersFromUrl();
    syncCompactLayout();
    readWhileLoading();
    document.addEventListener("DOMContentLoaded", () => {
      readArrivedScenarios(true);
      reportComplete = true;
      firstTables = null;
      if (rowsOfScenario) showMatches(true);
      else applyFilters(false, true);
    });
  </script>
  <script type="application/json" id="report-data">${serializeInlineJson(reportData)}</script>
</body>
</html>`;
}

function writeHtmlReport(payload, outputPath, options = {}) {
  const targetPath = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, buildHtmlReport(payload, options), "utf8");
  return targetPath;
}

function readJsonFile(filePath, label) {
  const resolvedPath = path.resolve(filePath);
  let contents;
  try {
    contents = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`Nie znaleziono pliku ${label} "${resolvedPath}".`);
    }
    throw new Error(`Nie można odczytać ${label} "${resolvedPath}". ${error.message}`);
  }

  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error(`Nie można odczytać ${label} "${resolvedPath}": plik JSON jest uszkodzony lub niepełny. ${error.message}`);
  }
}

function generateReportFromFile(inputPath, outputPath, options = {}) {
  const payload = readJsonFile(inputPath, "danych raportu");
  return writeHtmlReport(payload, outputPath, options);
}

if (require.main === module) {
  try {
    const inputPath = process.argv[2] || "output/results-latest.json";
    const outputPath = process.argv[3] || "output/report.html";
    const qualityArg = process.argv.find((arg) => arg.startsWith("--quality="));
    const qualityPath = qualityArg ? qualityArg.slice("--quality=".length) : null;
    let quality = null;
    if (qualityPath && fs.existsSync(qualityPath)) {
      try {
        quality = readJsonFile(qualityPath, "kontroli jakości");
      } catch (error) {
        console.warn(`${error.message} Raport zostanie utworzony bez statusu kontroli jakości.`);
      }
    }

    let writtenPath;
    try {
      writtenPath = generateReportFromFile(inputPath, outputPath, { quality });
    } catch (error) {
      if (!quality) {
        throw error;
      }
      console.warn(`${error.message} Ponawiam tworzenie raportu bez statusu kontroli jakości.`);
      writtenPath = generateReportFromFile(inputPath, outputPath);
    }
    console.log(`HTML report saved to ${writtenPath}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  buildHtmlReport,
  buildReportData,
  generateReportFromFile,
  writeHtmlReport
};
