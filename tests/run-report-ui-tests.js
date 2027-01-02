const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const { buildHtmlReport, buildReportData } = require("../src/reportHtml");

function addDays(isoDate, days) {
  const date = new Date(`${isoDate}T09:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

function buildFixture() {
  const locations = ["Warsaw Chopin Airport (WAW)", "Warsaw Train Station"];
  const durations = [2, 5, 7];
  const scenarios = Array.from({ length: 30 }, (_, index) => {
    const start = new Date(Date.UTC(2026, 7, 16 + Math.floor(index / durations.length)));
    const startDate = start.toISOString().slice(0, 10);
    const rentalDays = durations[index % durations.length];
    const byLocation = Object.fromEntries(locations.map((location, locationIndex) => {
      const top1 = { provider_name: "Competitor", total_price: (90 + locationIndex) * rentalDays, currency: "PLN", rental_days: rentalDays, source_url: "https://example.test/technical-source" };
      const mm = { provider_name: "MM Cars Rental", total_price: (100 + locationIndex) * rentalDays, currency: "PLN", rental_days: rentalDays, source_url: "https://example.test/technical-source" };
      return [location, { top_3: [top1, mm], mm_cars_rental: mm }];
    }));
    const offerViews = Object.fromEntries(Object.entries(byLocation).map(([location, legacy]) => [location, {
      automatic: { ...legacy, mm_provider_rank: 2, cheaper_offer_count: 1 },
      all: {
        top_3: [
          { provider_name: "Manual Competitor", total_price: 80 * rentalDays, currency: "PLN", rental_days: rentalDays },
          ...legacy.top_3
        ],
        mm_cars_rental: legacy.mm_cars_rental,
        mm_provider_rank: 3,
        cheaper_offer_count: 2
      }
    }]));
    return {
      start_date: startDate,
      pickup_date: `${startDate}T09:00:00.000Z`,
      dropoff_date: addDays(startDate, rentalDays),
      rental_days: rentalDays,
      top_3_plus_mm_by_location: byLocation,
      offer_views_by_location: offerViews
    };
  });

  return {
    generated_at: "2026-08-08T06:00:00.000Z",
    time_zone: "Europe/Warsaw",
    locations,
    scenarios
  };
}

const DATA_TAG = '<script type="application/json" id="report-data">';
const resultsHtml = (page) => page.locator("#report-results").evaluate((element) => element.innerHTML);
const resultsVisible = (page) => page.locator("#report-results").evaluate((element) => getComputedStyle(element).visibility === "visible");

const LOADING = /raport się wczytuje/;
const statusText = (page) => page.locator("#results-status").innerText();
const pageText = (page) => page.locator("body").evaluate((body) => {
  const copy = body.cloneNode(true);
  copy.querySelectorAll("script").forEach((script) => script.remove());
  return copy.innerHTML;
});

// Sends the page with only the first scenarios of the embedded data and holds the rest until finish() or drop().
async function openHalfLoaded(browser, html, query = "", { arrived = 7, ...options } = {}) {
  const bytes = Buffer.from(html);
  let half = bytes.indexOf(DATA_TAG);
  for (let index = 0; index <= arrived; index += 1) half = bytes.indexOf('{"date":"', half + 1);
  half += 200;
  let response;
  const server = http.createServer((request, reply) => {
    response = reply;
    reply.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": bytes.length });
    reply.write(bytes.subarray(0, half));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, ...options });
  page.errors = [];
  page.on("pageerror", (error) => page.errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/report.html${query}`, { waitUntil: "commit" });
  await page.waitForFunction(() => document.getElementById("report-data"));
  const settled = () => page.waitForFunction(() => document.readyState !== "loading");
  return {
    page,
    send: (length) => { response.write(bytes.subarray(half, half + length)); half += length; },
    finish: async () => { response.end(bytes.subarray(half)); await settled(); },
    drop: () => new Promise((resolve) => { page.once("requestfailed", resolve); response.socket.destroy(); }),
    close: async () => { await page.close(); server.closeAllConnections(); server.close(); }
  };
}

async function testFirstTables(browser) {
  const html = buildHtmlReport(buildFixture());
  const transmission = "#filter-transmission";

  // The rows written by Node are exactly what the browser renders, whatever its language and time zone.
  for (const options of [{ locale: "pl-PL", timezoneId: "Europe/Warsaw" }, { locale: "en-US", timezoneId: "America/Los_Angeles" }]) {
    const wide = buildFixture();
    wide.scenarios.forEach((scenario, index) => {
      // Differences from -20 000 to +20 000 PLN: thousands separators, signs and zero.
      const offers = scenario.offer_views_by_location[wide.locations[0]].all.top_3;
      offers[0].total_price = (20000 + [0, 1, 999.99, 1000, 9999.99, 10000, 20000][index % 7] * (index % 2 ? 1 : -1)) * scenario.rental_days || 1;
      scenario.offer_views_by_location[wide.locations[0]].all.mm_cars_rental = { ...offers[2], total_price: 20000 * scenario.rental_days };
      offers.length = 1;
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, ...options });
    await page.setContent(buildHtmlReport(wide));
    const written = await resultsHtml(page);
    assert.ok(new Set(await page.locator("td.gap").allTextContents()).size > 5);
    await page.selectOption(transmission, "automatic");
    await page.selectOption(transmission, "all");
    assert.equal(await resultsHtml(page), written, `Different first tables in ${options.locale}`);
    await page.close();
  }

  // Default view: readable before the data arrives, and the page script leaves it alone.
  let half = await openHalfLoaded(browser, html);
  assert.equal(await half.page.locator(".scenario").count(), 20);
  assert.equal(await resultsVisible(half.page), true);
  const before = await half.page.locator("body").evaluate((body) => {
    window.firstScenario = document.querySelector(".scenario");
    scrollTo(0, 300);
    document.querySelector("#filter-duration > summary").focus();
    return [document.querySelector(".summary").innerText, document.getElementById("results-status").innerText, scrollY];
  });
  await half.finish();
  assert.equal(await half.page.locator("#load-more").isVisible(), true);
  assert.deepEqual(await half.page.evaluate(() => [document.querySelector(".summary").innerText, document.getElementById("results-status").innerText, scrollY]), before);
  assert.equal(await half.page.evaluate(() => window.firstScenario === document.querySelector(".scenario")), true, "First tables were rendered again");
  assert.equal(await half.page.evaluate(() => document.activeElement === document.querySelector("#filter-duration > summary")), true);
  assert.deepEqual(half.page.errors, []);
  await half.close();

  // A filter used too early answers from the scenarios that have arrived, without any counts, and grows to the full view.
  half = await openHalfLoaded(browser, html);
  const summary = half.page.locator(".summary");
  const defaultSummary = await summary.innerText();
  await half.page.locator("#filter-duration > summary").click();
  await half.page.locator("#filter-duration input[value='5']").check();
  await half.page.waitForFunction(() => document.querySelectorAll(".scenario").length === 2);
  assert.equal(await resultsVisible(half.page), true);
  assert.match(await statusText(half.page), LOADING);
  assert.doesNotMatch(await statusText(half.page), /\d/);
  assert.equal(await summary.isVisible(), false);
  await half.page.locator("#filter-duration input[value='5']").uncheck();
  assert.equal(await half.page.locator(".scenario").count(), 20, "Clearing the filter brings the first tables back");
  assert.match(await statusText(half.page), /Scenariusze: 20\/30/);
  assert.equal(await summary.innerText(), defaultSummary);
  // Nothing matches yet: that is not "no results".
  await half.page.locator("#filter-date-from").fill("2026-08-25");
  assert.equal(await half.page.locator(".scenario").count(), 0);
  assert.match(await statusText(half.page), LOADING);
  assert.equal(await half.page.locator("#empty-state").isVisible(), false);
  await half.page.locator("#filter-date-from").fill("");
  await half.page.locator("#filter-duration input[value='5']").check();
  await half.finish();
  assert.match(await statusText(half.page), /Scenariusze: 10\/10/);
  assert.equal(await summary.isVisible(), true);
  assert.deepEqual(await half.page.locator(".scenario").evaluateAll((items) => [...new Set(items.map((item) => item.dataset.duration))]), ["5"]);
  assert.equal(await half.page.evaluate(() => document.activeElement.value), "5");
  assert.deepEqual(half.page.errors, []);
  await half.close();

  // More than one page of matches: the button works before the end and names no number.
  half = await openHalfLoaded(browser, html, "?branches=all", { arrived: 25 });
  await half.page.waitForFunction(() => !document.getElementById("load-more").hidden);
  assert.equal(await half.page.locator("#load-more").innerText(), "Pokaż kolejne");
  assert.equal(await half.page.locator(".scenario").count(), 20);
  await half.page.locator("#load-more").click();
  assert.equal(await half.page.locator(".scenario").count(), 25);
  await half.finish();
  assert.match(await statusText(half.page), /Scenariusze: 30\/30/);
  await half.close();

  // A link with filters never shows the default view; a link without report filters does.
  half = await openHalfLoaded(browser, html, "?view=automatic&days=5");
  assert.equal(await half.page.locator(transmission).inputValue(), "automatic");
  await half.page.waitForFunction(() => document.querySelectorAll(".scenario").length === 2);
  assert.equal(await half.page.locator(".offer-view-all").count(), 0);
  await half.finish();
  assert.equal(await resultsVisible(half.page), true);
  assert.match(await statusText(half.page), /Scenariusze: 10\/10/);
  assert.equal(await half.page.locator(".offer-view-all").count(), 0);
  await half.close();
  half = await openHalfLoaded(browser, html, "?runId=1");
  assert.equal(await resultsVisible(half.page), true);
  assert.equal(await half.page.locator(".scenario").count(), 20);
  await half.close();

  // Connection lost: the first tables stay, and a filtered view never claims to be complete.
  half = await openHalfLoaded(browser, html);
  await half.drop();
  assert.equal(await resultsVisible(half.page), true);
  assert.equal(await half.page.locator(".scenario").count(), 20);
  await half.page.selectOption(transmission, "automatic");
  assert.equal(await half.page.locator(".scenario").count(), 7);
  assert.match(await statusText(half.page), LOADING);
  assert.equal(await half.page.locator(".summary").isVisible(), false);
  await half.page.locator("#reset-filters").click();
  assert.equal(await half.page.locator(".scenario").count(), 20);
  assert.deepEqual(half.page.errors, []);
  await half.close();

  // Without JavaScript the first tables are readable too.
  const plain = await browser.newPage({ javaScriptEnabled: false });
  await plain.goto(`data:text/html;base64,${Buffer.from(html).toString("base64")}`);
  assert.match(await plain.locator("#report-results").innerText(), /Manual Competitor/);
  await plain.close();

  // Names come from a third party: they are text in the first tables, as in tables rendered later.
  const hostileName = `</script><img src=x onerror="window.hacked=1"> 'A' & "B" <!--`;
  const hostile = buildFixture();
  const hostileLocation = `${hostileName} Airport (WAW)`;
  hostile.locations[0] = hostileLocation;
  for (const scenario of hostile.scenarios) {
    for (const key of ["offer_views_by_location", "top_3_plus_mm_by_location"]) {
      scenario[key] = Object.fromEntries(Object.entries(scenario[key]).map(([name, value], index) => [index ? name : hostileLocation, value]));
    }
    scenario.offer_views_by_location[hostileLocation].all.top_3[0].provider_name = hostileName;
    scenario.errors = [{ location: hostileLocation, error: hostileName }];
  }
  const hostileHtml = buildHtmlReport(hostile);
  assert.deepEqual(JSON.parse(hostileHtml.split(DATA_TAG)[1].split("</script>")[0]), buildReportData(hostile));
  const page = await browser.newPage();
  await page.setContent(hostileHtml);
  const written = await resultsHtml(page);
  assert.match(written, /&lt;\/script&gt;&lt;img/);
  assert.equal(await page.locator("img:not(h1 img)").count(), 0);
  assert.ok((await page.locator("tr[data-location]").first().textContent()).includes(hostileName));
  assert.equal(await page.locator("tr[data-location]").first().getAttribute("data-location"), hostileLocation);
  await page.selectOption(transmission, "automatic");
  await page.selectOption(transmission, "all");
  assert.equal(await resultsHtml(page), written);
  assert.equal(await page.evaluate(() => window.hacked), undefined);
  await page.close();

  // Text that looks like the end of a scenario, in data arriving in small pieces: same page as when opened whole.
  const lookalike = '"},{"date":"2026-08-16","scenarios":[]}';
  const nested = [{ date: "2026-08-16" }, { date: "2026-08-17" }];
  for (const scenario of hostile.scenarios) {
    scenario.offer_views_by_location[hostileLocation].all.top_3[0].provider_name = lookalike;
    scenario.errors = [{ location: nested, error: lookalike }];
  }
  const lookalikeHtml = buildHtmlReport(hostile);
  for (const [query, arrived] of [["?branches=all", 0], ["?from=2026-08-24", 1]]) {
    half = await openHalfLoaded(browser, lookalikeHtml, query, { arrived });
    for (let index = 0; index < 8; index += 1) {
      const received = await half.page.evaluate(() => document.documentElement.textContent.length);
      half.send(3001);
      await half.page.waitForFunction((length) => document.documentElement.textContent.length > length, received);
    }
    await half.finish();
    const whole = await openHalfLoaded(browser, lookalikeHtml, query, { arrived: 0 });
    await whole.finish();
    assert.equal(await pageText(half.page), await pageText(whole.page), `Different page after loading in pieces: ${query}`);
    assert.doesNotMatch(await statusText(half.page), LOADING);
    assert.deepEqual([...half.page.errors, ...whole.page.errors], []);
    await half.close();
    await whole.close();
  }

  // The rules panel rewrites these exact lines so that filters live in its own address.
  const { protectedReportHtml } = await import("../rules-panel/server/report-viewer.mjs");
  const panel = await openHalfLoaded(browser, Buffer.from(protectedReportHtml(Buffer.from(html))).toString(), "?runId=1#view=automatic");
  await panel.page.waitForFunction(() => document.querySelectorAll(".scenario").length === 7);
  assert.equal(await panel.page.locator(".offer-view-all").count(), 0);
  await panel.finish();
  assert.match(panel.page.url(), /\?runId=1#view=automatic$/);
  assert.equal(await panel.page.locator(".offer-view-all").count(), 0);
  await panel.page.selectOption("#filter-location-type", "all");
  assert.match(panel.page.url(), /\?runId=1#view=automatic&branches=all$/);
  await panel.close();

  // Exact Polish daily-rate rounding (half-cent boundaries and >= 10 000 PLN/d NBSP grouping)
  // and desktop content-visibility block layout with sticky scenario headers.
  const roundingFixture = buildFixture();
  roundingFixture.scenarios = [roundingFixture.scenarios[0]];
  const loc0 = roundingFixture.locations[0];
  roundingFixture.scenarios[0].offer_views_by_location[loc0].all = {
    top_3: [
      { provider_name: "HalfCentA", total_price: 686.31, currency: "PLN", rental_days: 2 },
      { provider_name: "HalfCentB", total_price: 8645.13, currency: "PLN", rental_days: 2 },
      { provider_name: "HugeRate", total_price: 24691.34, currency: "PLN", rental_days: 2 }
    ],
    mm_cars_rental: { provider_name: "MM Cars Rental", total_price: 20000, currency: "PLN", rental_days: 2 },
    mm_provider_rank: 3,
    cheaper_offer_count: 2
  };
  const roundingData = buildReportData(roundingFixture);
  const roundingView = roundingData.scenarios[0].rows[0][3];
  assert.equal(roundingView[2], "343,16 PLN/d");
  assert.equal(roundingView[7], "4322,57 PLN/d");
  assert.equal(roundingView[10], "12\u00a0345,67 PLN/d");
  assert.equal(roundingView[11], "10\u00a0000,00 PLN/d");

  const desktopPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const desktopPageErrors = [];
  desktopPage.on("pageerror", (error) => desktopPageErrors.push(error.message));
  await desktopPage.route("http://report.test/report.html*", (route) => route.fulfill({
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: html
  }));
  await desktopPage.goto("http://report.test/report.html");
  const desktopChecks = await desktopPage.evaluate(() => {
    const tbody = document.querySelector("#report-results tbody.scenario");
    const heading = tbody.querySelector("tr.scenario-heading");
    const tbodyStyle = getComputedStyle(tbody);
    const headingStyle = getComputedStyle(heading);
    return {
      tbodyDisplay: tbodyStyle.display,
      contentVisibility: tbodyStyle.contentVisibility,
      headingPosition: headingStyle.position,
      overflow: document.body.scrollWidth > window.innerWidth
    };
  });
  assert.equal(desktopChecks.tbodyDisplay, "block");
  assert.equal(desktopChecks.contentVisibility, "auto");
  assert.equal(desktopChecks.headingPosition, "sticky");
  assert.equal(desktopChecks.overflow, false);
  await desktopPage.selectOption("#filter-location-type", "all");
  await desktopPage.selectOption(transmission, "automatic");
  await desktopPage.evaluate(() => window.scrollTo(0, 320));
  assert.equal(await desktopPage.evaluate(() => document.body.scrollWidth > window.innerWidth), false);
  assert.deepEqual(desktopPageErrors, []);
  await desktopPage.close();
}

// Chromium may keep a table far below the screen at zero height until it is scrolled to (content-visibility).
// ":visible" skips such a table, so count every table the report itself shows.
const shownScenarios = (page) => page.locator(".scenario").evaluateAll((items) =>
  items.filter((item) => item.checkVisibility({ visibilityProperty: true })).length);

async function run() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discovercars-report-ui-"));
  const reportPath = path.join(tempDir, "report.html");
  const html = buildHtmlReport(buildFixture());
  assert.match(html, /<script type="application\/json" id="report-data">/);
  assert.doesNotMatch(html, /source_url/);
  const withoutMm = buildFixture();
  for (const views of Object.values(withoutMm.scenarios[0].offer_views_by_location)) {
    Object.assign(views.automatic, { mm_cars_rental: null, mm_provider_rank: null, cheaper_offer_count: null });
  }
  assert.match(buildHtmlReport(withoutMm), /"Brak danych","missing"/);
  fs.writeFileSync(reportPath, html, "utf8");

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const browserErrors = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(message.text());
  });

  try {
    const firstTables = testFirstTables(browser); // own pages, so it runs next to the checks below
    firstTables.catch(() => {}); // reported by the await at the end
    await page.goto(pathToFileURL(reportPath).href);

    assert.equal(await shownScenarios(page), 20);
    assert.equal(await page.locator("#report-results table").count(), 1);
    assert.equal(await page.locator("td.gap").first().textContent(), "+20,00");
    await page.locator("#load-more").click();
    assert.equal(await shownScenarios(page), 30);
    assert.equal(await page.locator(".scenario").nth(20).locator("h2").evaluate((element) => element === document.activeElement), true);
    assert.match(await page.locator("#results-status").innerText(), /Scenariusze: 30\/30/);
    assert.equal(await page.locator("#report-filters").getAttribute("hidden"), "");
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
    await page.locator(".scenario").first().scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector("tbody tr[data-location]")?.innerText.includes("Manual Competitor"));
    assert.match(await page.locator("tbody tr[data-location]").first().innerText(), /Manual Competitor/);

    await page.locator("#toggle-filters").click();
    for (const id of ["filter-location", "filter-duration", "filter-state", "filter-top1"]) {
      await page.locator(`#${id} > summary`).click();
      const bounds = await page.locator(`#${id} .multi-options`).boundingBox();
      assert.ok(bounds.x >= 0, `${id} opens left of the viewport`);
      assert.ok(bounds.x + bounds.width <= 390, `${id} opens right of the viewport`);
    }
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);

    await page.selectOption("#filter-transmission", "automatic");
    assert.doesNotMatch(await page.locator("tbody tr[data-location]").first().innerText(), /Manual Competitor/);
    // textContent: a scenario scrolled off-screen is skipped by content-visibility and its innerText is empty.
    assert.equal(await page.locator("td.gap").first().textContent(), "+10,00");
    await page.fill("#filter-date-from", "2026-08-20");
    await page.locator("#filter-duration > summary").click();
    await page.locator("#filter-duration input[value='5']").check();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#filter-duration > summary").evaluate((element) => element === document.activeElement), true);
    assert.match(page.url(), /view=automatic/);
    assert.match(page.url(), /from=2026-08-20/);
    assert.match(page.url(), /days=5/);

    await page.reload();
    assert.equal(await page.locator("#filter-transmission").inputValue(), "automatic");
    assert.equal(await page.locator("#filter-date-from").inputValue(), "2026-08-20");
    assert.equal(await page.locator("#filter-duration input[value='5']").isChecked(), true);
    assert.equal(await page.locator("#toggle-filters").innerText(), "Pokaż filtry: lotniska · 3 filtry");

    await page.locator("#toggle-filters").click();
    await page.locator("#reset-filters").click();
    assert.equal(await shownScenarios(page), 20);
    assert.equal(new URL(page.url()).search, "");

    await page.fill("#filter-date-from", "2026-08-22");
    await page.fill("#filter-date-to", "2026-08-20");
    assert.equal(await page.locator("#date-error").isVisible(), true);
    assert.match(await page.locator("#date-error").innerText(), /wcześniejsza/);
    assert.equal(await page.locator("#filter-date-to").getAttribute("aria-invalid"), "true");
    await page.locator("#empty-reset").click();
    assert.equal(await page.locator("#date-error").isVisible(), false);
    assert.equal(await shownScenarios(page), 20);
    assert.equal(await page.locator(".offer-view-automatic").count(), 0, "Do not render the inactive transmission view");
    assert.equal(await page.locator(".scenario").first().evaluate((element) => getComputedStyle(element).contentVisibility), "auto");
    assert.equal(await page.locator("#summary-checks").innerText(), "30");
    await page.selectOption("#filter-location-type", "all");
    assert.equal(await page.locator("#summary-checks").innerText(), "60");
    await page.locator("#reset-filters").click();

    await page.locator("#filter-date-from").evaluate((input) => {
      input.value = "2030-01-01";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(await page.locator("#empty-state").isVisible(), true);
    assert.equal(await page.locator("#load-more").isVisible(), false);

    await page.locator("#reset-filters").click();
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.reload();
    assert.equal(await shownScenarios(page), 20);
    assert.equal(await page.locator("#report-filters").getAttribute("hidden"), "");
    assert.equal(await page.locator("tbody tr[data-location]").first().evaluate((row) => getComputedStyle(row).display), "grid");
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator("#report-filters").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelectorAll(".scenario:not([hidden])").length === 20);
    assert.equal(await shownScenarios(page), 20);
    assert.equal(await page.locator("#report-filters").isVisible(), true);
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);

    const copyBounds = await page.locator("#copy-view").boundingBox();
    await page.clock.install();
    await page.locator("#copy-view").click();
    assert.match(await page.locator("#view-feedback").innerText(), /lokalny plik/);
    assert.equal((await page.locator("#copy-view").boundingBox()).width, copyBounds.width);
    await page.clock.fastForward(5000);
    await page.waitForFunction(() => !document.querySelector("#view-feedback").classList.contains("is-open"), null, { timeout: 7000 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.locator("#filter-duration > summary").click();
    assert.equal(await page.locator("#filter-duration .t-dropdown").evaluate((element) => getComputedStyle(element).transitionDuration), "0s");
    await page.keyboard.press("Escape");

    await page.locator("#load-more").click();
    assert.equal(await page.locator(".scenario").count(), 30);
    await page.emulateMedia({ media: "print" });
    await page.setViewportSize({ width: 800, height: 900 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const printedSections = await page.locator(".scenario").evaluateAll(elements => elements.map(element => ({
      visibility: getComputedStyle(element).contentVisibility,
      text: element.querySelector("tr[data-location]").innerText
    })));
    assert.equal(printedSections.length, 30, "Print layout must preserve every loaded scenario");
    assert.ok(printedSections.every(section => section.visibility === "visible" && section.text.includes("Manual Competitor")));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ media: "screen" });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator(".scenario").count(), 30, "Returning from print must preserve pagination");

    const signalFixture = buildFixture();
    signalFixture.scenarios = [signalFixture.scenarios[0]];
    const automatic = signalFixture.scenarios[0].offer_views_by_location[signalFixture.locations[0]].automatic;
    automatic.mm_cars_rental = null;
    automatic.top_3 = [{ provider_name: "Competitor", total_price: 400, currency: "PLN", rental_days: 2 }];
    const second = signalFixture.scenarios[0].offer_views_by_location[signalFixture.locations[1]].automatic;
    second.top_3 = [
      { ...second.mm_cars_rental, provider_name: "MM-Cars Rental" },
      { provider_name: "Competitor", total_price: 222.5, currency: "PLN", rental_days: 2 },
      { provider_name: "Other", total_price: 50, currency: "EUR", rental_days: 2 }
    ];
    const signalPath = path.join(tempDir, "signals.html");
    fs.writeFileSync(signalPath, buildHtmlReport(signalFixture), "utf8");
    await page.goto(pathToFileURL(signalPath).href);
    assert.equal(await page.locator("#summary-missing").innerText(), "0");
    assert.equal(await page.locator("#summary-high").innerText(), "0");
    await page.selectOption("#filter-transmission", "automatic");
    assert.equal(await page.locator(".offer-view-all").count(), 0, "Remove the previous view when switching transmission");
    assert.equal(await page.locator("#summary-missing").innerText(), "1");
    assert.equal(await page.locator("#summary-high").innerText(), "1");
    await page.selectOption("#filter-location-type", "all");
    assert.equal(await page.locator("#summary-checks-label").innerText(), "sprawdzenia lokalizacji");
    assert.deepEqual(await page.locator("td.gap").allTextContents(), ["—", "-10,25"]);
    for (const width of [375, 768, 1024, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.reload();
      assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true, `Overflow at ${width}px`);
    }
    await page.emulateMedia({ media: "print" });
    await page.reload();
    assert.equal(await page.locator(".scenario").count(), 1, "Opening directly in print media must render results");
    assert.deepEqual(browserErrors, []);
    await firstTables;
  } finally {
    await browser.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log("All DiscoverCars report UI tests passed.");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
