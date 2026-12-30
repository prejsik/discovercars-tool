import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { strToU8 } from 'fflate';
import {
  DURATION_BANDS,
  createModel,
  validateModel,
  previewPolicy,
  createPolicyPreviewer,
  knownGroups,
  knownZones,
} from '../src/policy.mjs';
import { durationWarnings, compareDurationWarnings } from '../src/duration-warnings.mjs';
import { signedPrice, weekdayDate, isWeekend, monthLabel } from '../src/visual-format.mjs';
import { locationLabel, countLabel } from '../src/operations.mjs';
import {
  money,
  validDate,
  MARKET_MAP_WINDOW_THRESHOLD,
  computeColumnWindow,
} from '../src/market-model.mjs';
import { locationCoverage, locationCoverageMap } from '../src/baseline-presentation.mjs';
import { workbookRows, readMarketRows } from '../src/price-evidence.mjs';
import { RATE_COLUMNS, rateRows } from '../src/price-loader.mjs';

const ROOT = new URL('../..', import.meta.url);
const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, ROOT), 'utf8'));
const loadRealModel = () => createModel({
  pricing: readJson('./pricing-rules.config.example.json'),
  excel: readJson('./excel-rate-update.config.example.json'),
  locations: readJson('./locations.config.json'),
});

test('createPolicyPreviewer matches previewPolicy bit-for-bit across zones, groups, dates, durations, baselines, and invalid inputs', () => {
  const model = loadRealModel();
  const preview = createPolicyPreviewer(model);
  const zones = [...knownZones(model).slice(0, 12), 'SZLO', 'KRLO', 'WR1', 'UNKNOWN_ZONE'];
  const groups = [...knownGroups(model), 'FVMD', 'UNKNOWN_GROUP'];
  const dates = [
    '2026-12-27', '2026-12-31', '2027-01-01', '2027-02-15',
    '2027-05-01', '2027-07-15', '2027-08-15', '2028-02-29',
    '2027-02-29', '', null,
  ];
  const durations = [0, 1, 2, 3, 5, 7, 8, 14, 20, 21, 35, 36, 3.5];
  const baselines = [null, 0, 50, 500, -1, Number.NaN];

  for (const zone of zones.slice(0, 8)) {
    for (const group of groups.slice(0, 6)) {
      for (const pickupDate of dates) {
        for (const duration of [1, 3, 7, 14, 25]) {
          assert.deepStrictEqual(
            preview({ zone, group, pickupDate, duration }),
            previewPolicy(model, { zone, group, pickupDate, duration }),
            `mismatch for ${zone}/${group}/${pickupDate}/${duration}`,
          );
        }
      }
    }
  }
  for (const duration of durations) {
    for (const baselineRate of baselines) {
      assert.deepStrictEqual(
        preview({ zone: 'KRLO', group: 'CDMV', pickupDate: '2027-01-15', duration, baselineRate }),
        previewPolicy(model, { zone: 'KRLO', group: 'CDMV', pickupDate: '2027-01-15', duration, baselineRate }),
      );
    }
  }
  // Omitted pair (FVMD/SZLO) and protected/unknown combos
  for (const q of [
    { zone: 'SZLO', group: 'FVMD', pickupDate: '2027-01-15', duration: 3 },
    { zone: 'SZLO', group: 'CDMV', pickupDate: '2027-01-15', duration: 3, baselineRate: 90 },
    { zone: 'UNKNOWN_ZONE', group: 'CDMV', pickupDate: '2027-01-15', duration: 3 },
    { zone: 'KRLO', group: 'UNKNOWN_GROUP', pickupDate: '2027-01-15', duration: 3 },
  ]) {
    assert.deepStrictEqual(preview(q), previewPolicy(model, q));
  }
});

test('createPolicyPreviewer matches previewPolicy on invalid model and handles >4096 unique dates safely', () => {
  const broken = loadRealModel();
  broken.excel.apply_groups = ['NO_SUCH_GROUP'];
  const previewBroken = createPolicyPreviewer(broken);
  const query = { zone: 'KRLO', group: 'CDMV', pickupDate: '2027-01-15', duration: 3 };
  assert.deepStrictEqual(previewBroken(query), previewPolicy(broken, query));
  assert.ok(previewBroken(query).reasons.some((r) => r.includes('nieprawidłowa')));

  // Exercise bounded validDates cache beyond 4096 entries
  const model = loadRealModel();
  const preview = createPolicyPreviewer(model);
  const start = Date.UTC(2020, 0, 1, 12);
  for (let i = 0; i < 4200; i++) {
    const d = new Date(start + i * 86400000).toISOString().slice(0, 10);
    const r = preview({ zone: 'KRLO', group: 'CDMV', pickupDate: d, duration: 3 });
    assert.equal(r.omitted, false);
  }
  assert.deepStrictEqual(
    preview({ zone: 'KRLO', group: 'CDMV', pickupDate: '2027-02-29', duration: 3 }),
    previewPolicy(model, { zone: 'KRLO', group: 'CDMV', pickupDate: '2027-02-29', duration: 3 }),
  );
});

test('validateModel(model, model) skips lockedParts clone cleanly while still rejecting lockedParts mutations', () => {
  const original = loadRealModel();
  const cloned = structuredClone(original);
  assert.deepStrictEqual(validateModel(original), validateModel(original, cloned));
  assert.deepStrictEqual(validateModel(original, original), validateModel(original, cloned));

  const mutatedLocations = structuredClone(original);
  mutatedLocations.locations.locations[0].kind = mutatedLocations.locations.locations[0].kind === 'airport' ? 'city' : 'airport';
  const errLoc = validateModel(mutatedLocations, original).errors;
  assert.ok(errLoc.some((e) => e.path === 'model' && e.message.includes('Niedozwolona zmiana')));

  const mutatedParity = structuredClone(original);
  mutatedParity.excel.group_price_parity.enabled = !mutatedParity.excel.group_price_parity.enabled;
  const errParity = validateModel(mutatedParity, original).errors;
  assert.ok(errParity.some((e) => e.path === 'model' && e.message.includes('Niedozwolona zmiana')));
});

test('durationWarnings matches reference previewPolicy evaluation on real and modified models', () => {
  const m1 = loadRealModel();
  const m2 = loadRealModel();
  // Create an inverted floor band (8-20 higher than 5-7) for a scoped rule
  m2.pricing.pricing.mandatoryScopedFloorsPlnDay = [
    ...(m2.pricing.pricing.mandatoryScopedFloorsPlnDay ?? []),
    {
      groups: ['CDMV'],
      zones: ['KRLO'],
      startDate: '2027-01-01',
      endDate: '2027-12-31',
      minDays: 8,
      maxDays: 20,
      minimumRatePlnDay: 999,
      overrideProtected: true,
    },
  ];

  const w1 = durationWarnings(m1, '2026-12-27');
  const w2 = durationWarnings(m2, '2026-12-27');
  const diff = compareDurationWarnings(w2, w1);
  assert.ok(diff.added.some((item) => item.message.includes('KRLO') && item.message.includes('999 PLN')));

  // Verify every reported warning actually satisfies b.floor > a.floor under uncompiled previewPolicy
  for (const [model, warnings] of [[m1, w1], [m2, w2]]) {
    for (const w of warnings) {
      const parsed = JSON.parse(w.key);
      const [, , zones, groups, bandIndex, before, after] = parsed;
      const sampleZone = zones[0];
      const sampleGroup = groups[0];
      const sampleDate = w.dates[0];
      const a = previewPolicy(model, { zone: sampleZone, group: sampleGroup, pickupDate: sampleDate, duration: DURATION_BANDS[bandIndex - 1][0] });
      const b = previewPolicy(model, { zone: sampleZone, group: sampleGroup, pickupDate: sampleDate, duration: DURATION_BANDS[bandIndex][0] });
      assert.equal(a.floor, before);
      assert.equal(b.floor, after);
      assert.ok(b.floor > a.floor);
    }
  }
});

test('visual-format, operations, and market-model cached formatters match uncached reference', () => {
  const refSignedPrice = (value, digits = 2) => {
    if (!Number.isFinite(value)) return '?';
    const magnitude = Number(Math.abs(value).toLocaleString('en-US', { useGrouping: false, minimumFractionDigits: digits, maximumFractionDigits: digits }));
    return (magnitude === 0 ? '' : value > 0 ? '+' : '−') + magnitude.toLocaleString('pl-PL', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  };
  for (const v of [NaN, Infinity, -Infinity, 0, -0, 0.001, -0.001, 5, -5, 12.345, -1234.5, 10000.99]) {
    for (const d of [0, 1, 2]) {
      assert.equal(signedPrice(v, d), refSignedPrice(v, d), `signedPrice(${v}, ${d})`);
    }
  }

  const refWeekdayDate = (value, short = false) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return 'Brak daty';
    const d = new Date(value + 'T12:00:00Z');
    return ['nd', 'pn', 'wt', 'śr', 'cz', 'pt', 'sb'][d.getUTCDay()] + ' ' + value.slice(8) + '.' + value.slice(5, 7) + (short ? '' : '.' + value.slice(0, 4));
  };
  for (const d of ['2026-12-27', '2026-12-28', '2027-01-01', '2027-01-02', '2028-02-29', '', null, 'bad']) {
    assert.equal(weekdayDate(d, false), refWeekdayDate(d, false));
    assert.equal(weekdayDate(d, true), refWeekdayDate(d, true));
    if (/^\d{4}-\d{2}-\d{2}$/.test(d ?? '')) {
      assert.equal(isWeekend(d), [0, 6].includes(new Date(d + 'T12:00:00Z').getUTCDay()));
    }
  }
  assert.equal(
    monthLabel('2027-01'),
    new Intl.DateTimeFormat('pl-PL', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date('2027-01-01T12:00:00Z')),
  );
  assert.equal(money(1234.5), (1234.5).toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  assert.equal(money(null), 'Brak danych');
  assert.equal(validDate('2028-02-29'), true);
  assert.equal(validDate('2027-02-29'), false);
  assert.equal(validDate(null), false);

  for (const loc of [
    'Galeria Krakowska Shopping Mall',
    'Szczecin Goleniow Airport (SZZ)',
    'Warsaw Chopin Airport (WAW)',
    'Lodz Lublinek Airport (LCJ)',
    'Krakow Downtown',
    'Poznan West Train Station',
    'Wroclaw Train Station',
    'Gdansk Airport',
    '',
    null,
  ]) {
    const refLoc = String(loc ?? '')
      .replace('Galeria Krakowska Shopping Mall', 'Kraków · Galeria Krakowska')
      .replace('Szczecin Goleniow Airport (SZZ)', 'Szczecin · Lotnisko (SZZ)')
      .replace('Warsaw Chopin Airport (WAW)', 'Warszawa · Lotnisko Chopina (WAW)')
      .replace('Lodz Lublinek Airport (LCJ)', 'Łódź · Lotnisko (LCJ)')
      .replace(/\b(Gdansk|Krakow|Lodz|Poznan|Torun|Warsaw|Wroclaw)\b/g, (x) => ({ Gdansk: 'Gdańsk', Krakow: 'Kraków', Lodz: 'Łódź', Poznan: 'Poznań', Torun: 'Toruń', Warsaw: 'Warszawa', Wroclaw: 'Wrocław' }[x]))
      .replace('West Train Station', '· Dworzec Zachodni')
      .replace('Train Station', '· Dworzec kolejowy')
      .replace('Downtown', '· Miasto')
      .replace('Airport', '· Lotnisko');
    assert.equal(locationLabel(loc), refLoc);
  }
  assert.equal(countLabel(1, 'dzień', 'dni', 'dni'), '1 dzień');
  assert.equal(countLabel(1234, 'dzień', 'dni', 'dni'), `${(1234).toLocaleString('pl-PL')} dni`);

  // Verify single-digit hour formatting matches Date.prototype.toLocaleString('pl-PL', { timeZone, timeZoneName })
  const snapshotFmt = new Intl.DateTimeFormat('pl-PL', {
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit',
    timeZone: 'Europe/Warsaw', timeZoneName: 'short',
  });
  for (const iso of ['2026-01-15T08:05:09Z', '2026-10-15T09:30:05Z', '2026-12-27T00:01:02Z']) {
    const d = new Date(iso);
    assert.equal(snapshotFmt.format(d), d.toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw', timeZoneName: 'short' }));
  }
});

test('locationCoverageMap matches locationCoverage across all coverage edge cases including duplicate rows and null data', () => {
  const locations = [
    { id: 'loc-complete', scraper_label: 'Krakow Airport' },
    { id: 'loc-partial', scraper_label: 'Warsaw Downtown' },
    { id: 'loc-norows', scraper_label: 'Gdansk Airport' },
    { id: 'loc-outside', scraper_label: 'Poznan Downtown' },
    { id: 'loc-dup', scraper_label: 'Wroclaw Airport' },
  ];

  // 1. Null data
  const nullMap = locationCoverageMap(locations, null);
  for (const l of locations) {
    assert.deepStrictEqual(nullMap.get(l.id), locationCoverage(l, null));
  }

  // 2. Empty dates/durations
  const emptyMeta = { locations: locations.slice(0, 3), report: { startDates: [], durations: [] }, rows: [] };
  const emptyMap = locationCoverageMap(locations, emptyMeta);
  for (const l of locations) {
    assert.deepStrictEqual(emptyMap.get(l.id), locationCoverage(l, emptyMeta));
  }

  // 3. Full scenario with complete, partial, no rows, outside report, automatic-only, and duplicate rows (last wins)
  const data = {
    locations: [
      { scraper_label: 'Krakow Airport' },
      { scraper_label: 'Warsaw Downtown' },
      { scraper_label: 'Gdansk Airport' },
      { scraper_label: 'Wroclaw Airport' },
    ],
    report: { startDates: ['2027-01-01', '2027-01-02'], durations: [2, 3] },
    rows: [
      // Complete
      { location: 'Krakow Airport', transmission: 'all', date: '2027-01-01', duration: 2, marketConfirmed: true },
      { location: 'Krakow Airport', transmission: 'all', date: '2027-01-01', duration: 3, marketConfirmed: true },
      { location: 'Krakow Airport', transmission: 'all', date: '2027-01-02', duration: 2, marketConfirmed: true },
      { location: 'Krakow Airport', transmission: 'all', date: '2027-01-02', duration: 3, marketConfirmed: true },
      // Partial (missing 2027-01-02 duration 3; automatic row must be ignored)
      { location: 'Warsaw Downtown', transmission: 'all', date: '2027-01-01', duration: 2, marketConfirmed: true },
      { location: 'Warsaw Downtown', transmission: 'all', date: '2027-01-01', duration: 3, marketConfirmed: true },
      { location: 'Warsaw Downtown', transmission: 'all', date: '2027-01-02', duration: 2, marketConfirmed: true },
      { location: 'Warsaw Downtown', transmission: 'automatic', date: '2027-01-02', duration: 3, marketConfirmed: true },
      // Duplicate row where first is true and last is false -> last must win just like new Map(selected.map(...))
      { location: 'Wroclaw Airport', transmission: 'all', date: '2027-01-01', duration: 2, marketConfirmed: true },
      { location: 'Wroclaw Airport', transmission: 'all', date: '2027-01-01', duration: 2, marketConfirmed: false },
      { location: 'Wroclaw Airport', transmission: 'all', date: '2027-01-01', duration: 3, marketConfirmed: true },
      { location: 'Wroclaw Airport', transmission: 'all', date: '2027-01-02', duration: 2, marketConfirmed: true },
      { location: 'Wroclaw Airport', transmission: 'all', date: '2027-01-02', duration: 3, marketConfirmed: true },
    ],
  };

  const map = locationCoverageMap(locations, data);
  for (const l of locations) {
    assert.deepStrictEqual(map.get(l.id), locationCoverage(l, data), `coverage mismatch for ${l.id}`);
  }
  assert.equal(map.get('loc-dup').missing, 1);
});

test('readMarketRows preserves exact parity for valid, tricky decimal/whitespace, tie-break, error, and malformed inputs', () => {
  const wrapHtml = (payload) => strToU8(`<!doctype html><html><body><script type="application/json" id="report-data">${JSON.stringify(payload)}</script></body></html>`);

  const payload = {
    scenarios: [
      {
        date: '2027-01-10',
        duration: '3',
        rows: [
          [
            'Krakow Airport',
            'airport',
            // automatic: tie between Flex (19,99) and Kaizen (19,99), MM at 14,07 -> Flex must win tie
            ['MM Cars Rental', '', '14,07 PLN/d', '', '', 'Flex To Go', '', '19,99 PLN/d', 'Kaizen', '', '19,99 PLN/d', '14,07 PLN/d', '', 'Top 1', '0'],
            // all: thousands NBSP & narrow NBSP, Poza Top3
            ['Avis', '', '1\u00a0234,56 PLN/d', '', '', 'Hertz', '', '1\u202f109,90 PLN/d', 'Budget', '', 'bad', '1 200,00 PLN/d', '', 'Poza Top3', '4'],
          ],
          [
            'Warsaw Downtown',
            'branch',
            // automatic error "No automatic offers available" -> error on automatic, allowed on all
            ['Flex', '', '99,00 PLN/d', '', '', '', '', '', '', '', '', '105,00 PLN/d', '', 'Top 2', '1'],
            ['Flex', '', '88,50 PLN/d', '', '', '', '', '', '', '', '', '0,00 PLN/d', '', 'Top 1', '0'],
          ],
        ],
        errors: [
          { location: 'Warsaw Downtown', error: 'No automatic offers available for location "Warsaw Downtown".' },
        ],
      },
    ],
  };

  const rows = readMarketRows(wrapHtml(payload));
  assert.equal(rows.length, 4);

  const [krkAuto, krkAll, wawAuto, wawAll] = rows;
  assert.equal(krkAuto.mm, 14.07);
  assert.equal(krkAuto.competitor, 19.99);
  assert.equal(krkAuto.provider, 'Flex To Go');
  assert.equal(krkAuto.rank, 1);
  assert.equal(krkAuto.rankLabel, 'Top 1');
  assert.equal(krkAuto.cheaperOffers, 0);
  assert.equal(krkAuto.gap, 5.92);
  assert.equal(krkAuto.totalGap, 17.76);
  assert.equal(krkAuto.marketConfirmed, true);

  assert.equal(krkAll.mm, 1200);
  assert.equal(krkAll.competitor, 1109.9);
  assert.equal(krkAll.provider, 'Hertz');
  assert.equal(krkAll.rank, null);
  assert.equal(krkAll.rankLabel, 'Poza Top3');
  assert.equal(krkAll.cheaperOffers, 4);

  assert.equal(wawAuto.error, true);
  assert.equal(wawAuto.mm, null);
  assert.equal(wawAuto.competitor, null);
  assert.equal(wawAuto.marketConfirmed, false);

  assert.equal(wawAll.error, false);
  assert.equal(wawAll.mm, null); // 0,00 PLN/d is not > 0
  assert.equal(wawAll.competitor, 88.5);
  assert.equal(wawAll.marketConfirmed, true);

  // Malformed HTML / schema checks must still fail closed with status 502
  assert.throws(() => readMarketRows(strToU8('<html>no data</html>')), (e) => e.status === 502);
  assert.throws(() => readMarketRows(strToU8('<script type="application/json" id="report-data">{"scenarios":[]}')), (e) => e.status === 502);
  assert.throws(() => readMarketRows(wrapHtml({ scenarios: [{ date: '2027-02-29', duration: 3, rows: [] }] })), (e) => e.status === 502);
  assert.throws(() => readMarketRows(wrapHtml({ scenarios: [{ date: '2027-01-10', duration: 36, rows: [] }] })), (e) => e.status === 502);
  assert.throws(() => readMarketRows(wrapHtml({ scenarios: [{ date: '2027-01-10', duration: 3, rows: [['X', 'invalid', [], []]] }] })), (e) => e.status === 502);
  assert.throws(() => readMarketRows(wrapHtml({
    scenarios: [{ date: '2027-01-10', duration: 3, rows: [['X', 'airport', [], []], ['X', 'airport', [], []]] }],
  })), (e) => e.status === 502);
});

test('rateRows with column filtering matches unfiltered workbookRows projected to RATE_COLUMNS', () => {
  const bytes = new Uint8Array(readFileSync(new URL('./input/mm-cars-rental-rates-inclusive-fp.xlsx', ROOT)));
  const full = workbookRows(bytes, 'Sheet1');
  const expected = full.map((row) => Object.fromEntries(RATE_COLUMNS.filter((c) => c in row).map((c) => [c, row[c]])));
  expected.date1904 = full.date1904;
  const filtered = rateRows(bytes);
  assert.equal(filtered.date1904, full.date1904);
  assert.equal(filtered.length, expected.length);
  assert.deepStrictEqual(filtered, expected);
});

test('computeColumnWindow keeps <=21 days unwindowed and windows >21 days across left/mid/right scroll and resize', () => {
  assert.equal(MARKET_MAP_WINDOW_THRESHOLD, 21);

  for (const total of [0, 1, 14, 21]) {
    assert.deepStrictEqual(
      computeColumnWindow({ total, scrollLeft: 500, viewportWidth: 390, colWidth: 62, stickyWidth: 150 }),
      { windowed: false, start: 0, end: total, leftPad: 0, rightPad: 0 },
    );
  }

  // 22 days triggers windowing
  const w22 = computeColumnWindow({ total: 22, scrollLeft: 0, viewportWidth: 390, colWidth: 62, stickyWidth: 150 });
  assert.equal(w22.windowed, true);
  assert.equal(w22.start, 0);
  assert.equal(w22.leftPad, 0);
  assert.ok(w22.end < 22 && w22.rightPad > 0);

  // 90 days desktop: left, middle, right scroll
  const left = computeColumnWindow({ total: 90, scrollLeft: 0, viewportWidth: 1400, colWidth: 62, stickyWidth: 268 });
  assert.equal(left.start, 0);
  assert.equal(left.leftPad, 0);
  assert.ok(left.end > 18 && left.end < 30);
  assert.equal(left.rightPad, (90 - left.end) * 62);

  const mid = computeColumnWindow({ total: 90, scrollLeft: 2400, viewportWidth: 1400, colWidth: 62, stickyWidth: 268 });
  assert.ok(mid.start > 30 && mid.end < 70);
  assert.equal(mid.leftPad, mid.start * 62);
  assert.equal(mid.rightPad, (90 - mid.end) * 62);

  const right = computeColumnWindow({ total: 90, scrollLeft: 5000, viewportWidth: 1400, colWidth: 62, stickyWidth: 268 });
  assert.equal(right.end, 90);
  assert.equal(right.rightPad, 0);
  assert.ok(right.start > 60 && right.start < 90);

  // Extreme overscroll still clamps safely to at least 1 rendered column
  const overscrolled = computeColumnWindow({ total: 45, scrollLeft: 99999, viewportWidth: 390, colWidth: 62, stickyWidth: 150 });
  assert.equal(overscrolled.start, 44);
  assert.equal(overscrolled.end, 45);
  assert.equal(overscrolled.rightPad, 0);
});
