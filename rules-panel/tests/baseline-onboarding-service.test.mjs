import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { zipSync, strToU8 } from 'fflate';
import { SaxesParser } from 'saxes';
import { processBaseline, inspectOnce } from '../server/baseline-onboarding-service.mjs';
import { inspectBaseline } from '../server/baseline.mjs';

function workbook(zones, title = 'Rental rates for packages: INCLUSIVE FP') {
  const headers = ['Group','Description','Rate code','Zone','Booking start date','Booking end date','Pickup start date','Pickup end date',...Array(6).fill('Per day')];
  const row = (number, values) => `<row r="${number}">${values.map((value,i) => `<c r="${String.fromCharCode(65+i)}${number}" t="inlineStr"><is><t>${value}</t></is></c>`).join('')}</row>`;
  return zipSync(Object.fromEntries(Object.entries({
    '[Content_Types].xml':'<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    'xl/workbook.xml':'<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/></Relationships>',
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${row(1,[title])}${row(2,['Min days','','','','Date format:','','','',1,2,3,5,8,21])}${row(3,['Max days','','','','dd-MM-yy','','','',1,2,4,7,20,35])}${row(4,headers)}${zones.map((entry,i)=>row(i+5,[...(Array.isArray(entry)?[entry[0],'','',entry[1]]:['CDMV','','',entry]),'01-01-26','31-12-27','31-10-26','31-12-27',500,500,500,500,500,500])).join('')}</sheetData></worksheet>`,
  }).map(([name, value]) => [name, strToU8(value)])));
}

async function setup() {
  const documents = { pricing: { pricing: {} }, excel: { apply_groups: ['CDMV'], excluded_groups: [], omitted_group_zones: {} },
    locations: { schema_version: 1, profiles: { daily: ['warsaw'] }, locations: [
      { id: 'warsaw', scraper_label: 'Warsaw Chopin Airport (WAW)', city: 'Warsaw', kind: 'airport', zones: ['WALO'], discovercars: { place_id: 100 } },
    ] } };
  const previousBytes = workbook(['WALO']);
  const previous = await inspectBaseline(previousBytes, documents);
  const snapshot = { source: { revision: 'a'.repeat(40) }, baseline: { sha256: previous.sha256, filename: 'old.xlsx' }, documents };
  const frozen = JSON.parse(await readFile(new URL('../../input/broker-markup-frozen.json', import.meta.url), 'utf8'));
  const writes = [];
  const cache = new Map();
  const input = { filename: 'new.xlsx', content: Buffer.from(workbook(['WALO','RZLO'])).toString('base64'), importConfirmed: true };
  const repository = { snapshot: async () => snapshot, baselineBytes: async () => previousBytes,
    frozenMarkup: async () => frozen, publishBaseline: async value => { writes.push(value); return { revision: 'b'.repeat(40) }; } };
  const storage = { get: async key => cache.get(key), put: async (key,value) => cache.set(key,value) };
  const search = async () => [{ placeId: 6144, label: 'Rzeszow Airport (RZE)', city: 'Rzeszow', kind: 'airport' }];
  const additions = [{ zone: 'RZLO', placeId: 6144, query: 'Rzeszow', markupSourceZone: 'WALO', daily: true }];
  return { repository, storage, input, search, additions, writes, snapshot, frozen };
}

test('incomplete onboarding only discovers new zones and keeps the active baseline untouched', async () => {
  const ctx = await setup();
  const original = JSON.stringify(ctx.snapshot);
  const result = await processBaseline({ ...ctx, actor: 'director@example.com' });
  assert.deepEqual(result.onboarding.unknownZones, ['RZLO']);
  assert.equal(result.onboarding.ready, false);
  assert.equal(ctx.writes.length, 0);
  assert.equal(JSON.stringify(ctx.snapshot), original);
  await assert.rejects(processBaseline({ ...ctx, publish: true, actor: 'director@example.com' }), error => error.status === 422);
  assert.equal(ctx.writes.length, 0);
});

test('verified complete configuration and original Excel are handed to one atomic publication', async () => {
  const ctx = await setup();
  const original = JSON.stringify([ctx.snapshot, ctx.frozen]);
  const input = { ...ctx.input, locationAdditions: ctx.additions };
  const check = await processBaseline({ ...ctx, input, actor: 'director@example.com' });
  assert.equal(check.onboarding.ready, true);
  assert.equal(ctx.writes.length, 0);
  await processBaseline({ ...ctx, actor: 'director@example.com', publish: true, input: { ...input,
    sourceRevision: check.sourceRevision, previousSha256: check.previousSha256,
    checkedSha256: check.summary.sha256, checkedOnboardingHash: check.onboardingHash } });
  assert.equal(ctx.writes.length, 1);
  assert.equal(ctx.writes[0].input.content, input.content);
  assert.equal(ctx.writes[0].onboarding.documents.locations.locations.length, 2);
  assert.equal(JSON.stringify([ctx.snapshot, ctx.frozen]), original);
});

test('changed configuration, stale main and failed verification cannot publish partial state', async () => {
  const ctx = await setup();
  const input = { ...ctx.input, locationAdditions: ctx.additions };
  const check = await processBaseline({ ...ctx, input, actor: 'director@example.com' });
  const approved = { ...input, sourceRevision: check.sourceRevision, previousSha256: check.previousSha256,
    checkedSha256: check.summary.sha256, checkedOnboardingHash: check.onboardingHash };
  for (const changed of [ { ...approved, sourceRevision: 'c'.repeat(40) },
    { ...approved, locationAdditions: [{ ...ctx.additions[0], daily: false }] },
    { ...approved, checkedSha256: 'd'.repeat(64) } ]) {
    await assert.rejects(processBaseline({ ...ctx, input: changed, publish: true, actor: 'director@example.com' }), error => error.status === 409);
  }
  await assert.rejects(processBaseline({ ...ctx, input: approved, publish: true, actor: 'director@example.com',
    search: async () => { throw new Error('Lookup down'); } }));
  assert.equal(ctx.writes.length, 0);
});

test('malformed, partial and mismatched location assignments never reach publication', async () => {
  const ctx = await setup();
  for (const additions of [[null], [{}], [{ ...ctx.additions[0], placeId: 42 }],
    [{ ...ctx.additions[0], markupSourceZone: 'MISSING' }], [{ ...ctx.additions[0], zone: 'WALO' }]]) {
    await assert.rejects(processBaseline({ ...ctx, input: { ...ctx.input, locationAdditions: additions }, actor: 'director@example.com' }),
      error => error.status === 422);
  }
  assert.equal(ctx.writes.length, 0);
});

test('main conflict keeps the previous configuration and does not cache an unpublished baseline', async () => {
  const ctx = await setup();
  const input = { ...ctx.input, locationAdditions: ctx.additions };
  const check = await processBaseline({ ...ctx, input });
  const original = JSON.stringify(ctx.snapshot);
  ctx.repository.publishBaseline = async () => { const error = new Error('Conflict'); error.status = 409; throw error; };
  await assert.rejects(processBaseline({ ...ctx, publish: true, input: { ...input,
    sourceRevision: check.sourceRevision, previousSha256: check.previousSha256,
    checkedSha256: check.summary.sha256, checkedOnboardingHash: check.onboardingHash } }), error => error.status === 409);
  assert.equal(JSON.stringify(ctx.snapshot), original);
  assert.equal(await ctx.storage.get(`baseline-coverage:${check.summary.sha256}`), undefined);
});

test('provider identity changes invalidate the verified configuration before publication', async () => {
  const ctx = await setup();
  const input = { ...ctx.input, locationAdditions: ctx.additions };
  const check = await processBaseline({ ...ctx, input });
  const approved = { ...input, sourceRevision: check.sourceRevision, previousSha256: check.previousSha256,
    checkedSha256: check.summary.sha256, checkedOnboardingHash: check.onboardingHash };
  for (const patch of [{ label: 'Different Airport' }, { city: 'Different City' }, { kind: 'city' }]) {
    const search = async () => [{ ...((await ctx.search())[0]), ...patch }];
    await assert.rejects(processBaseline({ ...ctx, input: approved, publish: true, search }), error => error.status === 409);
  }
  assert.equal(ctx.writes.length, 0);
});

test('a manually checked non-daily point works when the registry has no daily profile', async () => {
  const ctx = await setup();
  delete ctx.snapshot.documents.locations.profiles;
  const result = await processBaseline({ ...ctx, input: { ...ctx.input,
    locationAdditions: [{ ...ctx.additions[0], daily: false }] } });
  assert.equal(result.onboarding.ready, true);
  assert.equal(result.onboarding.addedLocations[0].daily, false);
  assert.equal(ctx.writes.length, 0);
});

test('removing a class from a location requires confirming exactly the removed pairs', async () => {
  const ctx = await setup();
  ctx.snapshot.documents.excel.apply_groups = ['CDMV', 'FVMD'];
  ctx.snapshot.documents.locations.locations.push({ id: 'krakow', scraper_label: 'Krakow Airport (KRK)', city: 'Krakow', kind: 'airport', zones: ['KRLO'], discovercars: { place_id: 200 } });
  const previousBytes = workbook([['CDMV', 'WALO'], ['CDMV', 'KRLO'], ['FVMD', 'WALO'], ['FVMD', 'KRLO']]);
  const previous = await inspectBaseline(previousBytes, ctx.snapshot.documents);
  ctx.snapshot.baseline.sha256 = previous.sha256;
  ctx.repository.baselineBytes = async () => previousBytes;
  const input = { ...ctx.input, content: Buffer.from(workbook([['CDMV', 'WALO'], ['CDMV', 'KRLO'], ['FVMD', 'WALO']])).toString('base64') };
  const check = await processBaseline({ ...ctx, input, actor: 'director@example.com' });
  assert.deepEqual(check.removedPairs, ['FVMD/KRLO']);
  const approved = { ...input, sourceRevision: check.sourceRevision, previousSha256: check.previousSha256, checkedSha256: check.summary.sha256 };
  for (const acceptedRemovedPairs of [undefined, [], ['FVMD/WALO'], ['FVMD/KRLO', 'CDMV/KRLO'], 'FVMD/KRLO']) {
    await assert.rejects(processBaseline({ ...ctx, input: { ...approved, acceptedRemovedPairs }, publish: true, actor: 'director@example.com' }),
      error => error.status === 422 && /FVMD\/KRLO/.test(error.message));
  }
  assert.equal(ctx.writes.length, 0);
  await processBaseline({ ...ctx, input: { ...approved, acceptedRemovedPairs: ['FVMD/KRLO'] }, publish: true, actor: 'director@example.com' });
  assert.equal(ctx.writes.length, 1);
  assert.deepEqual(ctx.writes[0].removedPairs, ['FVMD/KRLO']);
  const audit = await ctx.storage.get(`baseline-audit:${'b'.repeat(40)}`);
  assert.deepEqual(audit.removedPairs, ['FVMD/KRLO']);
});

test('unchanged coverage reports no removed pairs and publishes without confirmation', async () => {
  const ctx = await setup();
  const input = { ...ctx.input, content: Buffer.from(workbook(['WALO', 'WALO'])).toString('base64') };
  const check = await processBaseline({ ...ctx, input });
  assert.deepEqual(check.removedPairs, []);
  await processBaseline({ ...ctx, publish: true, input: { ...input, sourceRevision: check.sourceRevision,
    previousSha256: check.previousSha256, checkedSha256: check.summary.sha256 } });
  assert.deepEqual(ctx.writes[0].removedPairs, []);
});

// GOOD TEST: guards the 2.12.2026 incident, a price list of another rate package used as the base.
test('a workbook of another rate package (POA) cannot be checked or published as the FP baseline', async () => {
  const ctx = await setup();
  const input = { ...ctx.input, content: Buffer.from(workbook(['WALO'], 'Rental rates for packages: INCLUSIVE POA')).toString('base64') };
  for (const publish of [false, true]) {
    await assert.rejects(processBaseline({ ...ctx, input, publish, actor: 'director@example.com' }),
      error => error.status === 422 && /INCLUSIVE FP/.test(error.message));
  }
  assert.equal(ctx.writes.length, 0);
});

// Counts complete parses, so a test can tell a remembered result from a new inspection.
function countInspections(t) {
  const { close } = SaxesParser.prototype; let parsed = 0;
  t.mock.method(SaxesParser.prototype, 'close', function () { parsed++; return close.call(this); });
  return async work => { const before = parsed; const result = await work().catch(error => error); return { result, inspected: parsed > before }; };
}
const upload = (ctx, zones, title) => ({ ...ctx.input, content: Buffer.from(workbook(zones, title)).toString('base64') });
const approve = (input, check) => ({ ...input, sourceRevision: check.sourceRevision, previousSha256: check.previousSha256, checkedSha256: check.summary.sha256 });

test('publication reuses the accepted check; a changed file, a changed rule and a refused file are inspected again', async t => {
  const ctx = await setup(); const count = countInspections(t);
  const run = (input, publish = false) => count(() => processBaseline({ ...ctx, input, publish, actor: 'director@example.com' }));
  const input = upload(ctx, ['WALO', 'WALO', 'WALO']);
  const { result: check, inspected } = await run(input);
  assert.equal(inspected, true);

  // Another file sent with the approval of the checked one.
  const other = await run(approve(upload(ctx, ['WALO', 'WALO', 'WALO', 'WALO']), check), true);
  assert.equal(other.inspected, true);
  assert.equal(other.result.status, 409);

  // A rule changed after the check. The refusal is not remembered, so the second attempt is inspected as well.
  ctx.snapshot.documents.excel.omitted_group_zones = { WALO: ['CDMV'] };
  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = await run(approve(input, check), true);
    assert.equal(refused.inspected, true);
    assert.equal(refused.result.status, 422);
    assert.match(refused.result.message, /Klasa CDMV jest wykluczona z lokalizacji WALO/);
  }
  ctx.snapshot.documents.excel.omitted_group_zones = {};
  assert.equal(ctx.writes.length, 0);

  // The caller owns the result it received; the remembered one stays as it was.
  const approved = approve(input, check);
  check.summary.pairs.push('HACK/WALO'); check.summary.sha256 = 'f'.repeat(64);
  const published = await run(approved, true);
  assert.equal(published.inspected, false);
  assert.equal(ctx.writes.length, 1);
  assert.deepEqual(ctx.writes[0].summary, await inspectBaseline(Buffer.from(input.content, 'base64'), ctx.snapshot.documents));

  // A remembered file still meets the conflict and confirmation checks.
  assert.equal((await run({ ...approved, importConfirmed: undefined }, true)).result.status, 422);
  assert.equal((await run({ ...approved, checkedSha256: 'd'.repeat(64) }, true)).result.status, 409);
  ctx.snapshot.source.revision = 'c'.repeat(40);
  const stale = await run(approved, true);
  assert.deepEqual([stale.inspected, stale.result.status], [false, 409]);
  assert.equal(ctx.writes.length, 1);
});

test('the same file checked with other options is inspected again', async t => {
  const { snapshot: { documents } } = await setup(); const count = countInspections(t);
  const bytes = workbook(['WALO', 'WALO', 'WALO', 'WALO', 'WALO']);
  const options = { allowUnknownZones: true, requiredPackage: 'INCLUSIVE FP' };
  assert.equal((await count(() => inspectOnce(bytes, documents, options))).inspected, true);
  assert.equal((await count(() => inspectOnce(bytes, documents, { ...options }))).inspected, false);
  const plain = await count(() => inspectOnce(bytes, documents));
  assert.equal(plain.inspected, true);
  assert.equal(Object.hasOwn(plain.result, 'unknownZones'), false);
  const wrong = await count(() => inspectOnce(bytes, documents, { ...options, requiredPackage: 'INCLUSIVE POA' }));
  assert.equal(wrong.inspected, true);
  assert.match(wrong.result.message, /To nie jest cennik pakietu INCLUSIVE POA/);
});

test('a restarted panel publishes the checked file after a full inspection', async t => {
  const ctx = await setup(); const count = countInspections(t);
  const input = upload(ctx, ['WALO', 'WALO']);
  const check = await processBaseline({ ...ctx, input });
  const restarted = await import('../server/baseline-onboarding-service.mjs?restarted');
  const published = await count(() => restarted.processBaseline({ ...ctx, input: approve(input, check), publish: true }));
  assert.equal(published.inspected, true);
  assert.equal(published.result.revision, 'b'.repeat(40));
  assert.deepEqual(ctx.writes[0].summary, check.summary);
});

test('two people checking and publishing different files at once get their own results', async t => {
  const ctx = await setup(); const count = countInspections(t);
  const rows = [11, 12];
  const files = rows.map(count => upload(ctx, Array(count).fill('WALO')));
  const checks = await Promise.all(files.map(input => processBaseline({ ...ctx, input })));
  assert.deepEqual(checks.map(check => check.summary.rowCount), rows);
  // Each approval belongs to its own file only.
  const crossed = await Promise.all(files.map((input, index) => processBaseline({ ...ctx, input: approve(input, checks[1 - index]), publish: true }).catch(error => error.status)));
  assert.deepEqual(crossed, [409, 409]);
  assert.equal(ctx.writes.length, 0);
  const published = await count(() => Promise.all(files.map((input, index) => processBaseline({ ...ctx, input: approve(input, checks[index]), publish: true }))));
  assert.equal(published.inspected, false);
  assert.deepEqual(ctx.writes.map(write => [write.input.content, write.summary.rowCount]).sort((a, b) => a[1] - b[1]), files.map((input, index) => [input.content, rows[index]]));
});

test('only the last four accepted results are remembered', async t => {
  const { snapshot: { documents } } = await setup(); const count = countInspections(t);
  const files = [6, 7, 8, 9, 10].map(rows => workbook(Array(rows).fill('WALO')));
  for (const bytes of files) await inspectOnce(bytes, documents);
  assert.equal((await count(() => inspectOnce(files[4], documents))).inspected, false);
  assert.equal((await count(() => inspectOnce(files[1], documents))).inspected, false);
  assert.equal((await count(() => inspectOnce(files[0], documents))).inspected, true);
});

test('an unusually large result is returned but not remembered', async t => {
  const { snapshot: { documents } } = await setup(); const count = countInspections(t);
  const bytes = workbook(['WALO', ...Array.from({ length: 5000 }, (_, index) => `NEW${100000 + index}`)]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const { result, inspected } = await count(() => inspectOnce(bytes, documents, { allowUnknownZones: true }));
    assert.equal(inspected, true);
    assert.equal(result.unknownZones.length, 5000);
  }
});
