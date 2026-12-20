const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const { buildHtmlReport } = require("../src/reportHtml");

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

async function run() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discovercars-report-ui-"));
  const reportPath = path.join(tempDir, "report.html");
  const html = buildHtmlReport(buildFixture());
  assert.match(html, /<main id="report-results"><\/main>/);
  assert.match(html, /<script type="application\/json" id="report-data">/);
  assert.doesNotMatch(html, /technical-source|source_url/);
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
    await page.goto(pathToFileURL(reportPath).href);

    assert.equal(await page.locator(".scenario:visible").count(), 20);
    assert.equal(await page.locator("#report-results table").count(), 1);
    assert.equal(await page.locator("td.gap").first().textContent(), "+20,00");
    await page.locator("#load-more").click();
    assert.equal(await page.locator(".scenario:visible").count(), 30);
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
    assert.equal(await page.locator(".scenario:visible").count(), 20);
    assert.equal(new URL(page.url()).search, "");

    await page.fill("#filter-date-from", "2026-08-22");
    await page.fill("#filter-date-to", "2026-08-20");
    assert.equal(await page.locator("#date-error").isVisible(), true);
    assert.match(await page.locator("#date-error").innerText(), /wcześniejsza/);
    assert.equal(await page.locator("#filter-date-to").getAttribute("aria-invalid"), "true");
    await page.locator("#empty-reset").click();
    assert.equal(await page.locator("#date-error").isVisible(), false);
    assert.equal(await page.locator(".scenario:visible").count(), 20);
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
    assert.equal(await page.locator(".scenario:visible").count(), 20);
    assert.equal(await page.locator("#report-filters").getAttribute("hidden"), "");
    assert.equal(await page.locator("tbody tr[data-location]").first().evaluate((row) => getComputedStyle(row).display), "grid");
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator("#report-filters").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelectorAll(".scenario:not([hidden])").length === 20);
    assert.equal(await page.locator(".scenario:visible").count(), 20);
    assert.equal(await page.locator("#report-filters").isVisible(), true);
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);

    const copyBounds = await page.locator("#copy-view").boundingBox();
    await page.locator("#copy-view").click();
    assert.match(await page.locator("#view-feedback").innerText(), /lokalny plik/);
    assert.equal((await page.locator("#copy-view").boundingBox()).width, copyBounds.width);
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
