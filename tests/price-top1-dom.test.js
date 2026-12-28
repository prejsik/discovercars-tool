const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");
const { chromium } = require("playwright");
const { createSiteFileMemory, DiscoverCarsScraper } = require("../src/discovercars/scraper");
const { verifyActiveRecommendations } = require("../src/verifyActiveRecommendationsDom");

const location = "Gdansk Airport (GDN)";

function offerCard({ provider, price, index, id = index, currency = "PLN", transmission = "Automatic transmission", station = null }) {
  return `<div class="SearchList-Card" data-search-list-card-index="${index}" data-offer-id="${id}">
    <div class="SearchCar">
      <h3 class="CarTitle-Name">Compact car</h3>
      <div class="SupplierInfo"><img alt="${provider}"></div>
      ${station ? `<div class="SearchCar-BenefitLabelRow"><div class="SearchCar-BenefitLabel">Meet &amp; Greet \u2014 ${station}</div></div>
      <div class="SearchCar-BenefitLabelRow"><div class="SearchCar-BenefitLabel">Unlimited mileage</div></div>` : ""}
      <p>Total for 1 day ${currency} ${price}</p>
      <p>${transmission}</p>
    </div>
  </div>`;
}

function resultsPage({
  cards = [
    offerCard({ provider: "Budget", price: "70.00", index: 0 }),
    offerCard({ provider: "MM Cars Rental", price: "125.00", index: 1 })
  ],
  count = 4,
  automaticChecked = true,
  automaticHidden = false,
  selectedSort = "Price",
  sortHidden = false,
  activePage = null,
  pending = false
} = {}) {
  return `<!doctype html><html><body>
    <label><input type="checkbox" aria-label="Automatic" ${automaticChecked ? "checked" : ""} ${automaticHidden ? 'style="display:none"' : ""}></label>
    <select aria-label="Sort by" ${sortHidden ? 'style="display:none"' : ""}>
      <option value="Recommended" ${selectedSort === "Recommended" ? "selected" : ""}>Recommended</option>
      <option value="Price" ${selectedSort === "Price" ? "selected" : ""}>Price</option>
      <option value="SupplierRating">SupplierRating</option>
    </select>
    <div class="SearchSorting-ShownCars">${count} offers</div>
    <div class="SearchList">${cards.join("")}${pending ? '<div class="SearchList-Loader">Loading</div>' : ""}</div>
    ${activePage == null ? "" : `<div class="Pagination">
      <button class="Pagination-Button" ${activePage === 1 ? 'aria-current="page"' : ""}>1</button>
      <button class="Pagination-Button" ${activePage === 2 ? 'aria-current="page"' : ""}>2</button>
      <button class="Pagination-NavigationButton_next">Next</button>
    </div>`}
  </body></html>`;
}

function paginatedResultsPage({ pageOneCards, pageTwoCards, refreshDelayMs = 700, refreshCards = true }) {
  return `<!doctype html><html><body>
    <label><input type="checkbox" aria-label="Automatic" checked></label>
    <select aria-label="Sort by">
      <option value="Recommended">Recommended</option>
      <option value="Price" selected>Price</option>
      <option value="SupplierRating">SupplierRating</option>
    </select>
    <div class="SearchSorting-ShownCars">6 offers</div>
    <div class="SearchList" id="results">${pageOneCards.join("")}</div>
    <div class="Pagination">
      <button class="Pagination-Button" id="page-one" aria-current="page">1</button>
      <button class="Pagination-Button" id="page-two">2</button>
      <button class="Pagination-NavigationButton_next" id="next-page">Next</button>
    </div>
    <script>
      document.querySelector("#next-page").addEventListener("click", () => {
        document.querySelector("#page-one").removeAttribute("aria-current");
        document.querySelector("#page-two").setAttribute("aria-current", "page");
        document.querySelector("#next-page").disabled = true;
        if (${refreshCards}) {
          document.querySelector("#results").setAttribute("aria-busy", "true");
          setTimeout(() => {
            document.querySelector("#results").innerHTML = ${JSON.stringify(pageTwoCards.join(""))};
            document.querySelector("#results").removeAttribute("aria-busy");
          }, ${refreshDelayMs});
        }
      });
    </script>
  </body></html>`;
}

function scraperConfig(browser, changes = {}) {
  return {
    baseUrl: "https://www.discovercars.com",
    artifactsDir: os.tmpdir(),
    browserProvider: { getBrowser: async () => browser },
    currency: "PLN",
    headless: true,
    locations: [location],
    locationConcurrency: 1,
    maxProvidersPerLocation: 3,
    pickupDate: "2026-11-10",
    dropoffDate: "2026-11-11",
    speedMode: "fast",
    transmissionFilter: "automatic",
    domReadMaxPasses: 2,
    domReadTimeoutMs: 5000,
    ...changes
  };
}

async function extractFixture(browser, markup, changes = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1200 } });
  try {
    const page = await context.newPage();
    await page.setContent(markup);
    const scraper = new DiscoverCarsScraper(scraperConfig(browser, {
      domOnly: true,
      domRankingGoal: "price_top1",
      ...changes
    }));
    const domEvidence = {
      automatic_filter_confirmed: false,
      price_sort_confirmed: false,
      ranking_complete: false,
      listing_complete: false,
      expected_offer_count: null,
      observed_offer_count: 0,
      read_pass_count: 0
    };
    const offers = await scraper.extractOffersFromDomWithScroll(page, location, {
      domOnly: true,
      domEvidence,
      domReadBudget: {}
    });
    return { offers, domEvidence };
  } finally {
    await context.close();
  }
}

let browser;
test.before(async () => {
  browser = await chromium.launch({ headless: true });
});
test.after(async () => {
  await browser?.close();
});

test("price_top1 uses a stable independent DOM prefix with only competitor and MM", async () => {
  const scraper = new DiscoverCarsScraper(scraperConfig(browser, { domRankingGoal: "price_top1" }));
  let apiCalls = 0;
  scraper.shouldValidateApiOutcome = () => false;
  scraper.runSingleLocationViaApi = async () => {
    apiCalls += 1;
    throw new Error("price_top1 must not use API evidence");
  };
  scraper.tryDirectSearchFlow = async (page, requestedLocation, _collector, options) => {
    await page.setContent(resultsPage());
    return await scraper.extractOffersFromDomWithScroll(page, requestedLocation, options);
  };

  const outcome = await scraper.runSingleLocation(location, async () => browser);

  assert.equal(apiCalls, 0);
  assert.equal(outcome.ok, true, outcome.error?.message);
  assert.equal(outcome.domEvidence.ranking_complete, true);
  assert.equal(outcome.domEvidence.ranking_goal, "price_top1");
  assert.equal(outcome.domEvidence.listing_complete, false);
  assert.equal(outcome.domEvidence.expected_offer_count, 4);
  assert.equal(outcome.domEvidence.observed_offer_count, 2);
  assert.equal(outcome.domEvidence.read_pass_count, 2);
  assert.equal(outcome.sourceValidation.status, "dom_only");
  assert.deepEqual(outcome.results.map(({ provider, totalPrice, currency }) => [provider, totalPrice, currency]), [
    ["Budget", 70, "PLN"],
    ["MM Cars Rental", 125, "PLN"]
  ]);
});

test("price_top1 for Galeria keeps reading past another MM point and prices only Krakow Centrum", async () => {
  const galeria = "Galeria Krakowska Shopping Mall";
  const scraper = new DiscoverCarsScraper(scraperConfig(browser, { domRankingGoal: "price_top1", locations: [galeria] }));
  scraper.shouldValidateApiOutcome = () => false;
  scraper.runSingleLocationViaApi = async () => { throw new Error("price_top1 must not use API evidence"); };
  scraper.tryDirectSearchFlow = async (page, requestedLocation, _collector, options) => {
    await page.setContent(resultsPage({ count: 3, cards: [
      offerCard({ provider: "Budget", price: "70.00", index: 0, station: "Downtown" }),
      offerCard({ provider: "MM Cars Rental", price: "100.00", index: 1, station: "Krak\u00f3w Train Station" }),
      offerCard({ provider: "MM Cars Rental", price: "125.00", index: 2, station: "Krakow Centrum" })
    ] }));
    return await scraper.extractOffersFromDomWithScroll(page, requestedLocation, options);
  };

  const outcome = await scraper.runSingleLocation(galeria, async () => browser);

  assert.equal(outcome.ok, true, outcome.error?.message);
  assert.equal(outcome.domEvidence.ranking_complete, true);
  assert.deepEqual(outcome.results.map(({ provider, totalPrice, pickupStation }) => [provider, totalPrice, pickupStation]), [
    ["Budget", 70, "Downtown"],
    ["MM Cars Rental", 125, "Krakow Centrum"]
  ]);
  assert.deepEqual(outcome.offerViews.all.filter(({ provider }) => provider === "MM Cars Rental").map(({ totalPrice }) => totalPrice), [125]);
});

for (const ownFirst of [true, false]) {
  test(`price_top1 keeps own MM offer when another MM point has the same car and price (own ${ownFirst ? "first" : "second"})`, async () => {
    const location = "Szczecin Train Station";
    const scraper = new DiscoverCarsScraper(scraperConfig(browser, { domRankingGoal: "price_top1", locations: [location] }));
    scraper.shouldValidateApiOutcome = () => false;
    scraper.runSingleLocationViaApi = async () => { throw new Error("price_top1 must not use API evidence"); };
    // Rendered cards carry no offer ID, as on the live results page.
    const own = offerCard({ provider: "MM Cars Rental", price: "231.42", index: ownFirst ? 0 : 1, id: "", station: "Szczecin Train Station" });
    const other = offerCard({ provider: "MM Cars Rental", price: "231.42", index: ownFirst ? 1 : 0, id: "", station: "Szczecin Gumience" });
    scraper.tryDirectSearchFlow = async (page, requestedLocation, _collector, options) => {
      await page.setContent(resultsPage({ count: 3, cards: [...(ownFirst ? [own, other] : [other, own]),
        offerCard({ provider: "Car Net", price: "451.05", index: 2, id: "", station: "Downtown" })] }));
      return await scraper.extractOffersFromDomWithScroll(page, requestedLocation, options);
    };

    const outcome = await scraper.runSingleLocation(location, async () => browser);

    assert.equal(outcome.ok, true, outcome.error?.message);
    assert.deepEqual(outcome.results.map(({ provider, totalPrice, pickupStation }) => [provider, totalPrice, pickupStation]), [
      ["MM Cars Rental", 231.42, "Szczecin Train Station"],
      ["Car Net", 451.05, "Downtown"]
    ]);
  });
}

test("required-provider read does not stop at another MM point before this zone's own offer", async () => {
  const location = "Szczecin Train Station";
  const context = await browser.newContext({ viewport: { width: 1440, height: 1200 } });
  try {
    const page = await context.newPage();
    await page.setContent(paginatedResultsPage({
      pageOneCards: [
        offerCard({ provider: "MM Cars Rental", price: "60.00", index: 0, id: "page1-mm-other", station: "Szczecin Gumience" }),
        offerCard({ provider: "Budget", price: "70.00", index: 1, id: "page1-budget", station: "Downtown" }),
        offerCard({ provider: "Avis", price: "90.00", index: 2, id: "page1-avis", station: "Downtown" })
      ],
      pageTwoCards: [
        offerCard({ provider: "MM Cars Rental", price: "125.00", index: 0, id: "page2-mm-own", station: "Szczecin Train Station" }),
        offerCard({ provider: "Hertz", price: "150.00", index: 1, id: "page2-hertz", station: "Downtown" })
      ]
    }));
    const scraper = new DiscoverCarsScraper(scraperConfig(browser, { domOnly: true, locations: [location], domReadMaxPasses: 6, domReadTimeoutMs: 8000 }));
    const domEvidence = { ranking_complete: false, listing_complete: false, observed_offer_count: 0, read_pass_count: 0 };
    const offers = await scraper.extractOffersFromDomWithScroll(page, location, {
      domOnly: true, domEvidence, domReadBudget: {}, requiredProviders: ["MM Cars Rental", "Budget"]
    });
    const own = scraper.dropForeignMmOffers(offers, location).filter(({ provider }) => provider === "MM Cars Rental");
    assert.deepEqual(own.map(({ totalPrice, pickupStation }) => [totalPrice, pickupStation]), [[125, "Szczecin Train Station"]]);
  } finally {
    await context.close();
  }
});

test("price_top1 accepts MM from page two after a fresh quote-identified transition", async () => {
  const result = await extractFixture(browser, paginatedResultsPage({
    pageOneCards: [
      offerCard({ provider: "Budget", price: "70.00", index: 0, id: "page1-budget" }),
      offerCard({ provider: "Avis", price: "90.00", index: 1, id: "page1-avis" })
    ],
    pageTwoCards: [
      offerCard({ provider: "MM Cars Rental", price: "125.00", index: 0, id: "page2-mm" }),
      offerCard({ provider: "Hertz", price: "150.00", index: 1, id: "page2-hertz" })
    ]
  }), { domReadMaxPasses: 12, domReadTimeoutMs: 10_000 });

  assert.equal(result.domEvidence.ranking_complete, true);
  assert.equal(result.domEvidence.ranking_goal, "price_top1");
  assert.equal(result.domEvidence.listing_complete, false);
  assert.deepEqual(result.offers.map(({ provider, totalPrice }) => [provider, totalPrice]), [
    ["Budget", 70],
    ["Avis", 90],
    ["MM Cars Rental", 125],
    ["Hertz", 150]
  ]);
});

test("price_top1 rejects a page-two label change without fresh quote identities", async () => {
  const result = await extractFixture(browser, paginatedResultsPage({
    pageOneCards: [
      offerCard({ provider: "Budget", price: "70.00", index: 0, id: "page1-budget" }),
      offerCard({ provider: "Avis", price: "90.00", index: 1, id: "page1-avis" })
    ],
    pageTwoCards: [
      offerCard({ provider: "MM Cars Rental", price: "125.00", index: 0, id: "page2-mm" }),
      offerCard({ provider: "Hertz", price: "150.00", index: 1, id: "page2-hertz" })
    ],
    refreshCards: false
  }), { domReadMaxPasses: 4, domReadTimeoutMs: 5000 });

  assert.equal(result.domEvidence.ranking_complete, false);
  assert.equal(Object.hasOwn(result.domEvidence, "ranking_goal"), false);
});

test("price_top1 will not paginate from an unknown first-page quote", async () => {
  const result = await extractFixture(browser, paginatedResultsPage({
    pageOneCards: [
      offerCard({ provider: "Budget", price: "70.00", index: 0, id: "" }),
      offerCard({ provider: "Avis", price: "90.00", index: 1, id: "page1-avis" })
    ],
    pageTwoCards: [
      offerCard({ provider: "MM Cars Rental", price: "125.00", index: 0, id: "page2-mm" }),
      offerCard({ provider: "Hertz", price: "150.00", index: 1, id: "page2-hertz" })
    ]
  }), { domReadMaxPasses: 4, domReadTimeoutMs: 5000 });

  assert.equal(result.domEvidence.ranking_complete, false);
  assert.equal(Object.hasOwn(result.domEvidence, "ranking_goal"), false);
});

test("default mode still requires the existing top-three or complete-listing proof", async () => {
  const result = await extractFixture(browser, resultsPage(), { domRankingGoal: undefined });

  assert.equal(result.domEvidence.automatic_filter_confirmed, true);
  assert.equal(result.domEvidence.price_sort_confirmed, true);
  assert.equal(result.domEvidence.ranking_complete, false);
  assert.equal(result.domEvidence.listing_complete, false);
  assert.equal(Object.hasOwn(result.domEvidence, "ranking_goal"), false);
});

test("price_top1 never marks incomplete coverage, bad controls, pending cards, or stale pagination", async (t) => {
  const gap = await extractFixture(browser, resultsPage({ cards: [
    offerCard({ provider: "Budget", price: "70.00", index: 0 }),
    offerCard({ provider: "MM Cars Rental", price: "125.00", index: 2 })
  ] }));
  const wrongCurrency = await extractFixture(browser, resultsPage({ cards: [
    offerCard({ provider: "Budget", price: "70.00", index: 0, currency: "USD" }),
    offerCard({ provider: "MM Cars Rental", price: "125.00", index: 1, currency: "USD" })
  ] }));
  const failedControls = await extractFixture(browser, resultsPage({
    automaticChecked: false,
    automaticHidden: true,
    selectedSort: "Recommended",
    sortHidden: true
  }));
  const pending = await extractFixture(browser, resultsPage({ pending: true }));
  const stalePagination = await extractFixture(browser, resultsPage({ activePage: 2 }));
  const missingMm = await extractFixture(browser, resultsPage({ cards: [
    offerCard({ provider: "Budget", price: "70.00", index: 0 }),
    offerCard({ provider: "Avis", price: "80.00", index: 1 })
  ] }));
  const missingCompetitor = await extractFixture(browser, resultsPage({ cards: [
    offerCard({ provider: "MM Cars Rental", price: "70.00", index: 0 }),
    offerCard({ provider: "MM Cars Rental Plus", price: "80.00", index: 1 })
  ] }));
  const oneRead = await extractFixture(browser, resultsPage(), { domReadMaxPasses: 1 });

  for (const [name, result] of [
    ["index gap", gap],
    ["wrong currency", wrongCurrency],
    ["failed controls", failedControls],
    ["pending cards", pending],
    ["page two", stalePagination],
    ["missing MM", missingMm],
    ["missing competitor", missingCompetitor],
    ["only one stable read", oneRead]
  ]) {
    await t.test(name, () => {
      assert.equal(result.domEvidence.ranking_complete, false);
      assert.equal(Object.hasOwn(result.domEvidence, "ranking_goal"), false);
    });
  }

  assert.equal(failedControls.domEvidence.automatic_filter_confirmed, false);
  assert.equal(failedControls.domEvidence.price_sort_confirmed, false);
});

test("Top1 reread reaches the next page before it can confirm the full listing", async () => {
  const result = await extractFixture(browser, paginatedResultsPage({
    pageOneCards: [
      offerCard({ provider: "MM Cars Rental", price: "50.72", index: 0, id: "full-page1-mm" }),
      offerCard({ provider: "Budget", price: "225.89", index: 1, id: "full-page1-budget" }),
      offerCard({ provider: "Budget", price: "235.89", index: 2, id: "full-page1-budget2" })
    ],
    pageTwoCards: [
      offerCard({ provider: "Budget", price: "245.89", index: 0, id: "full-page2-budget" }),
      offerCard({ provider: "Hertz", price: "275.00", index: 1, id: "full-page2-hertz" }),
      offerCard({ provider: "Hertz", price: "285.00", index: 2, id: "full-page2-hertz2" })
    ]
  }), { requireCompleteDomListing: true, domReadMaxPasses: 12, domReadTimeoutMs: 10_000 });
  assert.equal(result.domEvidence.listing_complete, true);
  assert.equal(result.domEvidence.observed_offer_count, 6);
  assert.ok(result.offers.some(offer => offer.provider === "Hertz"));
});

test("price_top1 reads an anonymous DiscoverCars choice card as a competitor", async () => {
  const choiceCard = `<div class="SearchList-Card" data-search-list-card-index="0" data-offer-id="choice-0">
    <article class="SearchCar">
      <h3 class="CarTitle-Name">Opel Corsa</h3>
      <img alt="Opel Corsa or similar" class="SearchCar-CarImage">
      <div class="SupplierInfo-Wrapper"><div class="SupplierInfo-RatingScore">8.3</div>
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="-273 381 64 32" width="64" height="32"><path d="M0 0"></path></svg></div>
      <p>Total for 1 day PLN 60.00</p>
      <p>Automatic transmission</p>
    </article>
  </div>`;
  const { offers, domEvidence } = await extractFixture(browser, resultsPage({
    cards: [choiceCard, offerCard({ provider: "MM Cars Rental", price: "125.00", index: 1 })],
    count: 2
  }));

  assert.deepEqual(offers.map((offer) => [offer.provider, offer.totalPrice]), [
    ["DiscoverCars choice", 60],
    ["MM Cars Rental", 125]
  ]);
  assert.equal(domEvidence.ranking_goal, "price_top1");
});

// GOOD TEST: caught a mistake in reading supplier cards during local work (12.2026).
test("a supplier card without a logo or the choice mark stays unread", async () => {
  const unknownCard = `<div class="SearchList-Card" data-search-list-card-index="0" data-offer-id="unknown-0">
    <article class="SearchCar">
      <h3 class="CarTitle-Name">Opel Corsa</h3>
      <img alt="Opel Corsa or similar" class="SearchCar-CarImage">
      <div class="SupplierInfo-Wrapper"><svg viewBox="0 0 10 10"></svg></div>
      <p>Total for 1 day PLN 60.00</p>
      <p>Automatic transmission</p>
    </article>
  </div>`;
  const { offers, domEvidence } = await extractFixture(browser, resultsPage({
    cards: [unknownCard, offerCard({ provider: "MM Cars Rental", price: "125.00", index: 1 })],
    count: 2
  }));

  assert.deepEqual(offers, []);
  assert.equal(domEvidence.ranking_complete, false);
});

test("grouped A/B cards with a from price stop the read instead of entering the ranking", async () => {
  const groupedCard = `<div class="SearchList-Card" data-search-list-card-index="0">
    <div class="OfferGroupCardAb791"><article class="SearchCar">
      <h3 class="CarTitle-Name">Mid-size</h3>
      <div class="SupplierInfo-Wrapper"><svg viewBox="-273 381 64 32" width="64" height="32"></svg></div>
      <p>Total for 1 day from PLN 60.00</p>
      <p>Automatic transmission</p>
      <button>View 5 offers</button>
    </article></div>
  </div>`;
  await assert.rejects(extractFixture(browser, resultsPage({
    cards: [groupedCard, offerCard({ provider: "MM Cars Rental", price: "125.00", index: 1 })],
    count: 2
  })), /Grouped offer layout/);
});

test("a total for another rental length is never read as a price for the requested dates", async () => {
  const otherLength = offerCard({ provider: "Budget", price: "60.00", index: 0 }).replace("Total for 1 day", "Total for 2 days");
  const { offers, domEvidence } = await extractFixture(browser, resultsPage({
    cards: [otherLength, offerCard({ provider: "MM Cars Rental", price: "125.00", index: 1 })],
    count: 2
  }));

  assert.deepEqual(offers, []);
  assert.equal(domEvidence.ranking_complete, false);
});

const LONG_LIVED = { "cache-control": "max-age=315360000" };
const JS = { ...LONG_LIVED, "content-type": "application/javascript; charset=UTF-8" };
const HTML = { "content-type": "text/html" };
const SITE_FILE = "/_next/static/chunks/0a1b2c3d4e5f6.js";

// A local site: `answer(path, response, socket, visitOfThisPath)` replies, `visit()` opens it in a fresh context like one price read.
async function withSite(answer, run) {
  const downloads = {};
  const server = http.createServer((request, response) => {
    const path = `${request.method === "GET" ? "" : `${request.method} `}${request.url}`;
    downloads[path] = (downloads[path] || 0) + 1;
    answer(path, response, request.socket, downloads[path]);
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const scraper = new DiscoverCarsScraper(scraperConfig(browser, { baseUrl, domOnly: true, siteFileMemory: createSiteFileMemory() }));
  const visit = async (read, { confirmed = true, prepare = async () => {}, meanwhile = async () => {} } = {}) => {
    const context = await browser.newContext();
    try {
      const siteFiles = await scraper.configureContext(context);
      await prepare(context);
      const page = await context.newPage();
      await page.goto(baseUrl, { waitUntil: "load" });
      const result = await settled(page, read);
      await meanwhile();
      siteFiles?.finish(confirmed);
      return result;
    } finally {
      await context.close();
    }
  };
  try {
    await run({ baseUrl, downloads, scraper, visit });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

// Extra round trips to the browser let the bodies of finished downloads arrive, as they do long before a real read ends.
async function settled(page, read) {
  for (let index = 0; index < 10; index += 1) await page.evaluate(() => 0);
  return await page.evaluate(read);
}

test("only versioned JS and CSS files of the site are reused between fresh contexts", async () => {
  let version = "0a1b2c3d4e5f6";
  const app = () => `window.app = "zażółć ${version}";`;
  const chunk = (name) => `/_next/static/chunks/${name}`;
  const script = "window.ran = (window.ran || 0) + 1;";
  const neverReused = {
    [chunk("cookie-0a1b2c.js")]: [{ ...JS, "set-cookie": "seen=1; Path=/" }],
    [chunk("varies-0a1b2c.js")]: [{ ...JS, vary: "Accept-Encoding, Cookie" }],
    [chunk("private-0a1b2.js")]: [{ ...JS, "cache-control": "private, max-age=315360000" }],
    [chunk("short-0a1b2c3.js")]: [{ ...JS, "cache-control": "max-age=60" }],
    [chunk("nolife-0a1b2c.js")]: [{ "content-type": JS["content-type"] }],
    [chunk("status-0a1b2c.js")]: [JS, 203],
    [chunk("query-0a1b2c3.js?currency=PLN")]: [JS],
    [chunk("main.js")]: [JS],
    "/_next/static/0a1b2c3d4e5f6.js": [JS],
    "/plain.js": [JS],
    [chunk("moved-0a1b2c3.js")]: [{ ...JS, location: chunk("after-0a1b2c3.js") }, 302],
    [chunk("after-0a1b2c3.js")]: [JS]
  };
  const posted = chunk("posted-0a1b2c.js");
  const broken = { [chunk("empty-0a1b2c3.js")]: [JS], [chunk("gone-0a1b2c3d.js")]: [JS, 404], [chunk("page-0a1b2c3d.js")]: [{ ...LONG_LIVED, "content-type": "text/html" }] };
  await withSite((path, response) => {
    const reply = (headers, body, status = 200) => { response.writeHead(status, headers); response.end(body); };
    const packed = zlib.gzipSync(app());
    if (path === chunk(`${version}.js`)) return reply({ ...JS, vary: "Accept-Encoding", "content-encoding": "gzip", "content-length": packed.length }, packed);
    if (path === chunk(`turbopack-${version}.css`)) return reply({ ...LONG_LIVED, "content-type": "text/css" }, "body { color: rgb(1, 2, 3); }");
    const [headers, status] = neverReused[path] || broken[path] || [];
    if (headers) return reply(headers, path.includes("empty-") ? "" : broken[path] ? "<p>error page</p>" : script, status);
    if (path === `POST ${posted}`) return reply(JS, "an answer to other data");
    if (path === posted) return reply(JS, script);
    if (path === chunk("other-0a1b2c3.js")) return reply(JS, script);
    if (path === "/api/v2/search") return reply({ ...LONG_LIVED, "content-type": "application/json" }, "{}");
    const integrity = `sha256-${crypto.createHash("sha256").update(app()).digest("base64")}`;
    const pageScripts = [...Object.keys(neverReused).filter((name) => !name.includes("after-")), ...Object.keys(broken),
      `http://localhost:${response.socket.localPort}${chunk("other-0a1b2c3.js")}`];
    return reply({ ...LONG_LIVED, "content-type": "text/html" }, `<link rel="stylesheet" href="${chunk(`turbopack-${version}.css`)}">
      <script crossorigin integrity="${integrity}" src="${chunk(`${version}.js`)}"></script>
      ${pageScripts.map((src) => `<script src="${src}"></script>`).join("")}<script src="${posted}"></script><script>fetch("${posted}", { method: "POST" }); fetch("/api/v2/search")</script>`);
  }, async ({ downloads, visit }) => {
    const read = () => [window.app, getComputedStyle(document.body).color, document.cookie.includes("seen=1"), window.ran];
    const expected = () => [`zażółć ${version}`, "rgb(1, 2, 3)", true, 13];
    for (let index = 0; index < 3; index += 1) assert.deepEqual(await visit(read), expected());
    const { [chunk(`${version}.js`)]: js, [chunk(`turbopack-${version}.css`)]: css, "/favicon.ico": _icon, ...others } = downloads;
    assert.deepEqual([js, css, downloads[posted]], [1, 1, 1]);
    delete others[posted];
    assert.deepEqual(others, Object.fromEntries([...Object.keys(neverReused), ...Object.keys(broken), chunk("other-0a1b2c3.js"), `POST ${posted}`, "/api/v2/search", "/"]
      .map((name) => [name, 3])), "everything else is downloaded for every page");

    // The site publishes a new version in the middle of the run.
    version = "9z8y7x6w5v4u3";
    assert.deepEqual(await visit(read), expected());
    assert.deepEqual(await visit(read), expected());
    assert.equal(downloads[chunk(`${version}.js`)], 1);
  });
});

test("a site file cut off while downloading is never reused, even after a confirmed read", async () => {
  const body = `/*${"x".repeat(60_000)}*/window.ran = true;`;
  const cuts = {
    "with a declared length": (response, socket) => {
      response.writeHead(200, { ...JS, "content-length": body.length });
      response.write(body.slice(0, 30_000), () => setTimeout(() => socket.destroy(), 20));
    },
    "sent in chunks": (response, socket) => {
      response.writeHead(200, JS);
      response.write(body.slice(0, 30_000), () => setTimeout(() => socket.destroy(), 20));
    },
    "without a declared end": (_response, socket) => {
      const head = Object.entries({ ...JS, connection: "close" }).map(([name, value]) => `${name}: ${value}`).join("\r\n");
      socket.end(`HTTP/1.1 200 OK\r\n${head}\r\n\r\n${body.slice(0, 30_000)}`);
    }
  };
  for (const [kind, cut] of Object.entries(cuts)) {
    await withSite((path, response, socket, attempt) => {
      if (path === SITE_FILE && attempt === 1) return cut(response, socket);
      response.writeHead(200, path === SITE_FILE ? JS : HTML);
      return response.end(path === SITE_FILE ? body : `<script src="${SITE_FILE}"></script>`);
    }, async ({ downloads, visit }) => {
      const ran = [];
      for (let index = 0; index < 3; index += 1) ran.push(await visit(() => window.ran === true));
      assert.deepEqual(ran, [false, true, true], kind);
      assert.equal(downloads[SITE_FILE], 2, kind);
    });
  }
});

test("a page asks the network when there is no memory, it is full, reuse is refused or the previous page closed mid-download", async () => {
  await withSite((path, response, _socket, attempt) => {
    response.writeHead(200, path === SITE_FILE ? JS : HTML);
    setTimeout(() => response.end(path === SITE_FILE ? "window.ran = true;" : `<script src="${SITE_FILE}"></script>`),
      path === SITE_FILE && attempt === 1 ? 300 : 0);
  }, async ({ baseUrl, downloads, scraper, visit }) => {
    const ran = () => window.ran === true;
    const memory = scraper.config.siteFileMemory;
    const closing = await browser.newContext();
    const siteFiles = await scraper.configureContext(closing);
    const page = await closing.newPage();
    const started = page.waitForResponse((response) => response.url().endsWith(SITE_FILE));
    await page.goto(baseUrl, { waitUntil: "commit" });
    await started;
    siteFiles.finish(true);
    await closing.close();

    scraper.config.siteFileMemory = undefined;
    assert.deepEqual([await visit(ran), await visit(ran)], [true, true]);
    assert.equal(downloads[SITE_FILE], 3, "price collection has no memory and works as before");
    scraper.config.siteFileMemory = createSiteFileMemory({ maxBytes: 5 });
    assert.deepEqual([await visit(ran), await visit(ran)], [true, true]);
    assert.equal(downloads[SITE_FILE], 5, "nothing above the memory limit is kept");

    scraper.config.siteFileMemory = memory;
    assert.equal(await visit(ran), true);
    assert.equal(downloads[SITE_FILE], 6, "the interrupted download was not kept");
    const refuse = (context) => context.route("**/*.js", (route) => {
      route.fulfill = async () => { throw new Error("refused"); };
      return route.fallback();
    });
    assert.equal(await visit(ran, { prepare: refuse }), true);
    assert.equal(downloads[SITE_FILE], 7, "a refused reuse falls back to a normal download");
    assert.equal(await visit(ran), true);
    assert.equal(downloads[SITE_FILE], 7);
  });
});

test("a site file is reused only after a confirmed read of the page that downloaded it", async () => {
  await withSite((path, response) => {
    response.writeHead(200, path === SITE_FILE ? JS : HTML);
    response.end(path === SITE_FILE ? "window.ran = true;" : `<script src="${SITE_FILE}"></script>`);
  }, async ({ downloads, scraper, visit }) => {
    const ran = () => window.ran === true;
    const sentFor = async (confirmed) => {
      const before = downloads[SITE_FILE] || 0;
      assert.equal(await visit(ran, { confirmed }), true);
      return downloads[SITE_FILE] - before;
    };
    await visit(ran, { meanwhile: async () => assert.equal(await sentFor(false), 1, "a page still being read shares nothing") });
    assert.deepEqual([await sentFor(true), await sentFor(false)], [0, 0]);
    assert.equal(await sentFor(false), 1, "an unconfirmed read empties the memory");
    assert.equal(await sentFor(true), 1, "an unconfirmed page leaves nothing behind");
    assert.equal(await sentFor(true), 0);

    scraper.config.siteFileMemory = createSiteFileMemory();
    const sent = [];
    for (const confirmed of [true, false, true, false, true, true, false, true, false, true, false, true, true, true]) sent.push(await sentFor(confirmed));
    // Two failures, a success that starts the count again, then three failures in a row: off for good.
    assert.deepEqual(sent, [1, 0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 1, 1]);

    scraper.config.siteFileMemory = createSiteFileMemory();
    for (let index = 0; index < 4; index += 1) assert.equal(await sentFor(false), 1);
    assert.deepEqual([await sentFor(true), await sentFor(true)], [1, 0], "pages that failed without the memory do not switch it off");
  });
});

test("a damaged site file cannot spoil the next price reads and only price verification reuses files", async () => {
  await withSite((path, response, _socket, attempt) => {
    response.writeHead(200, path === SITE_FILE ? JS : HTML);
    // The first copy is damaged although the server reports it as complete.
    response.end(path === SITE_FILE ? (attempt === 1 ? "window.ran = tr" : "window.ran = true;") : `<script src="${SITE_FILE}"></script>`);
  }, async ({ baseUrl, downloads, scraper }) => {
    scraper.captureFailureArtifacts = async () => {};
    scraper.fillSearchForm = async () => { throw new Error("no search form"); };
    scraper.tryDirectSearchFlow = async (page, requestedLocation, _collector, { domEvidence }) => {
      await page.goto(baseUrl, { waitUntil: "load" });
      if (!await settled(page, () => window.ran === true)) return [];
      Object.assign(domEvidence, { automatic_filter_confirmed: true, price_sort_confirmed: true, ranking_complete: true, listing_complete: true });
      return [{ provider: "Budget", location: requestedLocation, totalPrice: 90, currency: "PLN", transmission: "automatic", source: "dom" }];
    };
    const read = async () => (await scraper.runSingleLocation(location, async () => browser)).ok;
    assert.deepEqual([await read(), await read(), await read()], [false, true, true]);
    assert.equal(downloads[SITE_FILE], 3, "the damaged copy, the form fallback of the same page and one good copy");

    scraper.config.recommendedRankingLocations = [location];
    scraper.captureRecommendedRankingFromDom = async () => ({ status: "failed", reason: "test" });
    assert.equal(await read(), true);
    assert.equal(downloads[SITE_FILE], 3);
    assert.equal(await read(), true);
    assert.equal(downloads[SITE_FILE], 4, "a failed Recommended view is an unconfirmed read");
  });

  const originalRun = DiscoverCarsScraper.prototype.run;
  const memories = [];
  DiscoverCarsScraper.prototype.run = async function run() {
    memories.push(this.config.siteFileMemory);
    return { results: [], failures: [] };
  };
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "site-files-"));
  try {
    const row = (start_date) => ({ action: "decrease", location, start_date, rental_days: 3, currency: "PLN" });
    await verifyActiveRecommendations({ source_generated_at: new Date().toISOString(), decisions: [row("2027-03-01"), row("2027-03-05")] }, { workDir, concurrency: 1 });
  } finally {
    DiscoverCarsScraper.prototype.run = originalRun;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  assert.equal(memories.length, 2);
  assert.equal(typeof memories[0].openPage, "function");
  assert.equal(memories[0], memories[1], "one memory serves the whole run");
});
