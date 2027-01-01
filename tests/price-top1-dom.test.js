const assert = require("node:assert/strict");
const os = require("node:os");
const test = require("node:test");
const { chromium } = require("playwright");
const { DiscoverCarsScraper } = require("../src/discovercars/scraper");
const { withVirtualTime } = require("./virtual-time");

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
    domReadTimeoutMs: 30000, // virtual; large, because one slow browser call still spends it in real time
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
  browser = withVirtualTime(await chromium.launch({ headless: true }));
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
  // GOOD TEST: caught our own offer dropped when another MM point had the same car and price (22.12.2026).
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
    const scraper = new DiscoverCarsScraper(scraperConfig(browser, { domOnly: true, locations: [location], domReadMaxPasses: 6 }));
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
  }), { domReadMaxPasses: 12 });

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
  }), { domReadMaxPasses: 4 });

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
  }), { domReadMaxPasses: 4 });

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
  }), { requireCompleteDomListing: true, domReadMaxPasses: 12 });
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
