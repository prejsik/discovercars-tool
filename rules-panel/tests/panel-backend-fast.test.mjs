import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { strToU8, zipSync } from 'fflate';
import { decodeBase64 } from '../server/base64.mjs';
import { decodeBaseline, validateBaselineBytes, MAX_BASELINE_BYTES, inspectBaseline } from '../server/baseline.mjs';
import { processBaseline } from '../server/baseline-onboarding-service.mjs';
import { encryptEnvelope, decryptEnvelope } from '../server/preview-crypto.mjs';
import { loadPriceContext, loadPriceSource, workbookInput, ZONE_RATES_FILE } from '../server/reports.mjs';
import { PrivateWorkspaceStore } from '../server/private-store.mjs';
import { protectedReportHtml } from '../server/report-viewer.mjs';
import { GitHubRepository } from '../worker/github.mjs';

registerHooks({
  resolve: (specifier, context, next) => specifier === 'cloudflare:workers'
    ? { url: 'data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}', shortCircuit: true }
    : next(specifier, context),
});
const { RulesWorkspace } = await import('../worker/workspace.mjs');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function refProtectedReportHtml(bytes) {
  const html = new TextDecoder().decode(bytes)
    .replace('history.replaceState(null, "", location.pathname + (query ? "?" + query : "") + location.hash);', 'location.hash = query;')
    .replace('const params = new URLSearchParams(location.search);', 'const params = new URLSearchParams(location.hash.slice(1) || location.search);');
  return new TextEncoder().encode(html);
}

function makeMinimalWorkbook(zones = ['WALO']) {
  const headers = ['Group', 'Description', 'Rate code', 'Zone', 'Booking start date', 'Booking end date', 'Pickup start date', 'Pickup end date', ...Array(6).fill('Per day')];
  const row = (n, values) => `<row r="${n}">${values.map((v, i) => `<c r="${String.fromCharCode(65 + i)}${n}" t="inlineStr"><is><t>${v}</t></is></c>`).join('')}</row>`;
  return zipSync(Object.fromEntries(Object.entries({
    '[Content_Types].xml': '<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    'xl/workbook.xml': '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/></Relationships>',
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${row(1, ['Rental rates for packages: INCLUSIVE FP'])}${row(2, ['Min days', '', '', '', 'Date format:', '', '', '', 1, 2, 3, 5, 8, 21])}${row(3, ['Max days', '', '', '', 'dd-MM-yy', '', '', '', 1, 2, 4, 7, 20, 35])}${row(4, headers)}${zones.map((z, i) => row(i + 5, ['CDMV', '', '', z, '01-01-26', '31-12-27', '31-10-26', '31-12-27', 500, 500, 500, 500, 500, 500])).join('')}</sheetData></worksheet>`,
  }).map(([name, value]) => [name, strToU8(value)])));
}

test('fast base64 decode is byte-identical across edge sizes, all byte values, GitHub newlines and real baseline', async () => {
  for (const size of [0, 1, 2, 3, 4, 255, 256, 4097]) {
    const data = Uint8Array.from({ length: size }, (_, i) => i % 256);
    const b64 = Buffer.from(data).toString('base64');
    assert.deepEqual(decodeBase64(b64), data, `size=${size}`);
    if (size > 0) assert.deepEqual(decodeBaseline({ filename: 'rates.xlsx', content: b64 }), data);
  }
  const realBytes = new Uint8Array(await readFile(new URL('../../input/mm-cars-rental-rates-inclusive-fp.xlsx', import.meta.url)));
  const realB64 = Buffer.from(realBytes).toString('base64');
  assert.equal(Buffer.compare(decodeBaseline({ filename: 'mm-cars-rental-rates-inclusive-fp.xlsx', content: realB64 }), realBytes), 0);

  const chunked = realB64.replace(/.{1,60}/g, '$&\n');
  const repo = new GitHubRepository({}, {
    api: async path => path.startsWith('/contents/')
      ? { sha: 'blob1', content: '' }
      : { encoding: 'base64', content: chunked },
  });
  assert.equal(Buffer.compare(await repo.baselineBytes('a'.repeat(40)), realBytes), 0);

  const jsonObj = { polish: 'Zażółć gęślą jaźń', nested: [1, 2, 3] };
  const jsonB64 = Buffer.from(JSON.stringify(jsonObj), 'utf8').toString('base64').replace(/.{1,20}/g, '$&\n');
  const jsonRepo = new GitHubRepository({}, { api: async () => ({ type: 'file', encoding: 'base64', content: jsonB64 }) });
  assert.deepEqual(await jsonRepo.json('test.json', 'a'.repeat(40)), jsonObj);

  const key = Buffer.from(new Uint8Array(32).fill(9)).toString('base64');
  const payload = { id: 'p1', text: 'Łódź / Kraków', values: Array.from({ length: 500 }, (_, i) => i) };
  assert.deepEqual(await decryptEnvelope(await encryptEnvelope(payload, key), key), payload);
});

test('decodeBaseline and validateBaselineBytes reject invalid base64, bad filenames and oversized payloads with 422', () => {
  for (const [input, pattern] of [
    [null, /Wybierz plik Excel/],
    [{ filename: 'rates.csv', content: 'YQ==' }, /Wybierz plik Excel/],
    [{ filename: '../rates.xlsx', content: 'YQ==' }, /Wybierz plik Excel/],
    [{ filename: 'rates.xlsx', content: '' }, /Plik jest pusty/],
    [{ filename: 'rates.xlsx', content: 'not!valid!base64' }, /Nieprawidlowy plik/],
    [{ filename: 'rates.xlsx', content: 'YWJj\nZA==' }, /Nieprawidlowy plik/],
    [{ filename: 'rates.xlsx', content: 'YWJj ZA==' }, /Nieprawidlowy plik/],
    [{ filename: 'rates.xlsx', content: 'YWJj\u00a0ZA==' }, /Nieprawidlowy plik/],
    [{ filename: 'rates.xlsx', content: 'YWJj\u000bZA==' }, /Nieprawidlowy plik/],
    [{ filename: 'rates.xlsx', content: 'A===' }, /Nieprawidlowy plik/],
    [{ filename: 'rates.xlsx', content: 'AA=A' }, /Nieprawidlowy plik/],
    [{ filename: 'rates.xlsx', content: 'AB=' }, /Nieprawidlowe kodowanie/],
    [{ filename: 'rates.xlsx', content: 'A' }, /Nieprawidlowe kodowanie/],
    [{ filename: 'rates.xlsx', content: 'A'.repeat(Math.ceil(MAX_BASELINE_BYTES / 3) * 4 + 4) }, /Nieprawidlowy plik/],
  ]) {
    assert.throws(() => decodeBaseline(input), error => error.status === 422 && pattern.test(error.message), JSON.stringify(input));
  }
  assert.throws(() => validateBaselineBytes('bad.csv', new Uint8Array([1])), error => error.status === 422);
  assert.throws(() => validateBaselineBytes('ok.xlsx', new Uint8Array(0)), error => error.status === 422);
  assert.throws(() => validateBaselineBytes('ok.xlsx', 'not-bytes'), error => error.status === 422);
  assert.throws(() => validateBaselineBytes('ok.xlsx', new Uint8Array(MAX_BASELINE_BYTES + 1)), error => error.status === 422);
});

test('reportBaselineCheck skips base64 encode/decode round-trip and matches baselineCheck output; reportBaselinePublish encodes only when publishing', async t => {
  const documents = {
    pricing: { pricing: {} },
    excel: { apply_groups: ['CDMV'], excluded_groups: [], omitted_group_zones: {} },
    locations: { schema_version: 1, profiles: { daily: ['warsaw'] }, locations: [{ id: 'warsaw', scraper_label: 'Warsaw', city: 'Warsaw', kind: 'airport', zones: ['WALO'], discovercars: { place_id: 100 } }] },
  };
  const prevBytes = makeMinimalWorkbook(['WALO']);
  const nextBytes = makeMinimalWorkbook(['WALO', 'WALO']);
  const prevSummary = await inspectBaseline(prevBytes, documents);
  const nextSha = sha256(nextBytes);
  const rev = 'a'.repeat(40);
  const manifest = {
    run_id: '777', git_sha: rev, generated_at: '2026-12-20T08:00:00Z', source_started_at: '2026-12-20T05:00:00Z',
    status: 'success', start_dates: ['2026-12-21', '2026-12-22'], durations: [2],
    baseline: { workbook_sha256: prevSummary.sha256 },
    excel_files: { 'rates-import-ready.xlsx': nextSha, 'rates-updated.xlsx': nextSha },
  };
  const dbMap = new Map([[`baseline-coverage:${prevSummary.sha256}`, prevSummary]]);
  const storage = { get: async k => dbMap.get(k), put: async (k, v) => dbMap.set(k, v) };
  const actor = 'director@example.test';
  const panel = new RulesWorkspace({ storage }, {
    ACCESS_EMAILS: actor, GITHUB_APP_ID: '1', GITHUB_INSTALLATION_ID: '2', GITHUB_APP_PRIVATE_KEY: 'key', PANEL_PREVIEW_KEY: 'key',
  });
  panel.session = {
    token: { value: 'tok', until: Date.now() + 3600_000 },
    configuration: {
      revision: rev,
      value: {
        documents,
        manifest: { source_filename: 'old.xlsx', approved_at: '2026-12-01', workbook_sha256: prevSummary.sha256, confirmed: true, coverage: prevSummary },
      },
    },
  };
  const blobs = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: rev } });
    if (u.endsWith('/latest-excel/run-manifest.json')) return Response.json(manifest);
    if (u.endsWith('/latest-excel/rates-import-ready.xlsx')) return new Response(nextBytes);
    if (u.endsWith('/git/blobs') && init.method === 'POST') { blobs.push(JSON.parse(init.body)); return Response.json({ sha: 'blob-sha' }); }
    if (u.endsWith(`/git/commits/${rev}`)) return Response.json({ tree: { sha: 'tree-before' } });
    if (u.endsWith('/git/trees')) return Response.json({ sha: 'tree-after' });
    if (u.endsWith('/git/commits')) return Response.json({ sha: 'b'.repeat(40) });
    if (u.endsWith('/git/refs/heads/main')) return Response.json({});
    throw new Error('Unexpected fetch ' + u);
  });

  // Ensure neither btoa nor atob is called during reportBaselineCheck
  let codecCalls = 0;
  const origBtoa = globalThis.btoa;
  const origAtob = globalThis.atob;
  t.mock.method(globalThis, 'btoa', (...args) => { codecCalls++; return origBtoa(...args); });
  t.mock.method(globalThis, 'atob', (...args) => { codecCalls++; return origAtob(...args); });

  const fastCheck = await panel.handle('reportBaselineCheck', { runId: '777', fileSha256: nextSha }, actor);
  assert.equal(fastCheck.status, 200);
  assert.equal(codecCalls, 0, 'reportBaselineCheck must not base64-encode or base64-decode workbook bytes');

  const expectedInput = workbookInput({ filename: 'rates-import-ready-2026-12-21--2026-12-22-run-777.xlsx', bytes: nextBytes });
  const base64Check = await processBaseline({
    repository: { snapshot: async () => ({ source: { revision: rev }, baseline: { sha256: prevSummary.sha256, filename: 'old.xlsx', importConfirmed: true }, documents }) },
    storage, input: expectedInput, actor, publish: false,
  });
  assert.deepEqual(fastCheck.body, base64Check);

  // Publishing from report encodes once right before GitHub upload and never calls atob
  let atobCalls = 0;
  t.mock.method(globalThis, 'atob', (...args) => { atobCalls++; return origAtob(...args); });
  const pub = await panel.handle('reportBaselinePublish', {
    runId: '777', fileSha256: nextSha, importConfirmed: true,
    sourceRevision: fastCheck.body.sourceRevision, previousSha256: fastCheck.body.previousSha256, checkedSha256: fastCheck.body.summary.sha256,
  }, actor);
  assert.equal(pub.status, 200);
  assert.equal(atobCalls, 0, 'reportBaselinePublish must not base64-decode raw bytes');
  assert.equal(blobs.length, 1);
  assert.equal(blobs[0].content, expectedInput.content);
});

test('/api/report/prices and /api/report/price-source parallelize waves, avoid duplicate manifest reads and keep publication race protection', async () => {
  const reportBytes = strToU8('<html>report</html>');
  const workbookBytes = strToU8('xlsx-bytes');
  const baselineBytes = strToU8('base-bytes');
  const summaryBytes = strToU8('{"changes":[]}');
  const zoneZip = zipSync({ 'WA1.json': strToU8(JSON.stringify({ zone: 'WA1', base: { date1904: false, rows: [] }, final: { date1904: false, rows: [] }, reviews: [] })) });
  const rev = 'a'.repeat(40);
  const baseManifest = {
    run_id: '123', git_sha: rev, generated_at: '2026-12-20T08:00:00Z', source_started_at: '2026-12-20T05:00:00Z',
    status: 'success', start_dates: ['2026-12-21'], durations: [2],
    baseline: { workbook_sha256: sha256(baselineBytes) },
    report_html_sha256: sha256(reportBytes),
    excel_summary_sha256: sha256(summaryBytes),
    excel_files: { 'rates-updated.xlsx': sha256(workbookBytes), 'rates-import-ready.xlsx': sha256(workbookBytes) },
    panel_zone_rates: { version: 1, sha256: sha256(zoneZip), workbook_sha256: sha256(workbookBytes), baseline_sha256: sha256(baselineBytes) },
  };
  const query = { zone: 'WA1', group: 'CDMV', duration: 2, transmission: 'automatic', reportRunId: '123', excelRunId: '123', rates: 'zone' };

  function makeEnv({ raceFull = false, raceExcel = false, failLocation = false } = {}) {
    const calls = [];
    let fullReads = 0, excelReads = 0, inFlight = 0, peak = 0;
    const tick = () => new Promise(resolve => setTimeout(resolve, 15));
    const track = async (label, fn) => {
      calls.push(label);
      peak = Math.max(peak, ++inFlight);
      try { await tick(); return await fn(); } finally { inFlight--; }
    };
    const fetcher = url => {
      const path = new URL(url).pathname.replace(/^\/discovercars-tool\//, '');
      return track(`pages:${path}`, () => {
        if (path === 'latest-full/run-manifest.json') {
          fullReads++;
          return Response.json(raceFull && fullReads > 1 ? { ...baseManifest, run_id: '124' } : baseManifest);
        }
        if (path === 'latest-excel/run-manifest.json') {
          excelReads++;
          return Response.json(raceExcel && excelReads > 1 ? { ...baseManifest, run_id: '124' } : baseManifest);
        }
        if (path === `latest-excel/${ZONE_RATES_FILE}`) return new Response(zoneZip);
        if (path === 'latest-excel/rates-updated.xlsx') return new Response(workbookBytes);
        if (path === 'latest-full/report.html') return new Response(reportBytes);
        if (path === 'latest-excel/excel-rate-update-summary.json') return new Response(summaryBytes);
        throw new Error('Unexpected URL ' + path);
      });
    };
    const repository = {
      zoneArchives: new Map(),
      json: (path) => track(`gh:${path}`, () => {
        if (failLocation) throw Object.assign(new Error('GH down'), { status: 502 });
        return { locations: [{ zones: ['WA1'], scraper_label: 'Warsaw' }] };
      }),
      baselineBytes: () => track('gh:baselineBytes', () => baselineBytes),
    };
    return { calls, fetcher, repository, peak: () => peak };
  }

  // 1. /api/report/prices: 2 parallel waves, peak concurrency 2
  {
    const env = makeEnv();
    const ctx = await loadPriceContext(query, env.repository, env.fetcher);
    assert.equal(ctx.location, 'Warsaw');
    assert.equal(ctx.zoneRates.zone, 'WA1');
    assert.equal(env.peak(), 2, 'manifest wave and location+zoneRates wave run in parallel');
    assert.equal(env.calls.length, 4);
  }

  // 2a. /api/report/price-source?mode=market&kind=market: NO latest-excel, NO locations, NO zone zip, only 2 latest-full manifest reads (initial + post-download race check)
  {
    const env = makeEnv();
    const out = await loadPriceSource({ mode: 'market', reportRunId: '123', kind: 'market' }, env.repository, env.fetcher);
    assert.deepEqual(out, reportBytes);
    assert.equal(env.calls.filter(c => c === 'pages:latest-full/run-manifest.json').length, 2);
    assert.equal(env.calls.some(c => c.includes('latest-excel')), false);
    assert.equal(env.calls.some(c => c.includes('locations.config.json')), false);
    assert.equal(env.calls.length, 3);
  }

  // 2b. /api/report/price-source?kind=market (non-market mode): 2 parallel waves, preserves excelRunId/location validation (409/422), no 3rd manifest read or zone zip
  {
    const env = makeEnv();
    const out = await loadPriceSource({ ...query, kind: 'market' }, env.repository, env.fetcher);
    assert.deepEqual(out, reportBytes);
    assert.equal(env.calls.filter(c => c === 'pages:latest-full/run-manifest.json').length, 2);
    assert.equal(env.calls.filter(c => c === 'pages:latest-excel/run-manifest.json').length, 1);
    assert.equal(env.calls.some(c => c.includes(ZONE_RATES_FILE)), false);
    assert.equal(env.calls.length, 5);
    assert.equal(env.peak(), 2);

    const staleExcel = makeEnv();
    await assert.rejects(loadPriceSource({ ...query, excelRunId: '999', kind: 'market' }, staleExcel.repository, staleExcel.fetcher), error => error.status === 409);

    const badZone = makeEnv();
    await assert.rejects(loadPriceSource({ ...query, zone: 'NOPE', kind: 'market' }, badZone.repository, badZone.fetcher), error => error.status === 422);
  }

  // 3. /api/report/price-source?kind=market still rejects publication race (409) in both modes
  {
    const envM = makeEnv({ raceFull: true });
    await assert.rejects(loadPriceSource({ mode: 'market', reportRunId: '123', kind: 'market' }, envM.repository, envM.fetcher), error => error.status === 409);
    const envE = makeEnv({ raceFull: true });
    await assert.rejects(loadPriceSource({ ...query, kind: 'market' }, envE.repository, envE.fetcher), error => error.status === 409);
  }

  // 4. /api/report/price-source?kind=workbook: no 3rd manifest read, no zone zip, runs locations + workbook in parallel
  {
    const env = makeEnv();
    const out = await loadPriceSource({ ...query, kind: 'workbook' }, env.repository, env.fetcher);
    assert.deepEqual(out, workbookBytes);
    assert.equal(env.calls.filter(c => c === 'pages:latest-excel/run-manifest.json').length, 2);
    assert.equal(env.calls.some(c => c.includes(ZONE_RATES_FILE)), false);
    assert.equal(env.peak(), 2);
  }

  // 5. /api/report/price-source?kind=workbook still rejects publication race (409)
  {
    const env = makeEnv({ raceExcel: true });
    await assert.rejects(loadPriceSource({ ...query, kind: 'workbook' }, env.repository, env.fetcher), error => error.status === 409);
  }

  // 6. /api/report/price-source?kind=baseline & kind=summary parallelize wave 2 and reject failed network cleanly
  {
    const envB = makeEnv();
    assert.deepEqual(await loadPriceSource({ ...query, kind: 'baseline' }, envB.repository, envB.fetcher), baselineBytes);
    assert.equal(envB.peak(), 2);
    assert.equal(envB.calls.some(c => c.includes(ZONE_RATES_FILE)), false);

    const envS = makeEnv();
    assert.deepEqual(await loadPriceSource({ ...query, kind: 'summary' }, envS.repository, envS.fetcher), summaryBytes);
    assert.equal(envS.peak(), 2);

    const envFail = makeEnv({ failLocation: true });
    await assert.rejects(loadPriceSource({ ...query, kind: 'workbook' }, envFail.repository, envFail.fetcher), error => error.status === 502);
  }
});

test('PrivateWorkspaceStore.status deduplicates baseline-manifest.json when report and excel share revision', async () => {
  const revA = 'a'.repeat(40), revB = 'b'.repeat(40);
  const makeManifest = (rev, runId) => ({
    run_id: runId, git_sha: rev, generated_at: '2026-12-20T08:00:00Z', source_started_at: '2026-12-20T05:00:00Z',
    status: 'success', start_dates: ['2026-12-21'], durations: [2],
    baseline: { workbook_sha256: '1'.repeat(64) },
    excel_files: { 'rates-import-ready.xlsx': '2'.repeat(64), 'rates-updated.xlsx': '3'.repeat(64) },
    excel_change_statistics: { increase_count: 1, decrease_count: 0 },
  });
  const runCase = async (reportRev, excelRev, failRev = null) => {
    const jsonCalls = [];
    let active = 0, peak = 0;
    const repo = {
      fetcher: async url => Response.json(String(url).includes('latest-full') ? makeManifest(reportRev, '10') : makeManifest(excelRev, '11')),
      snapshot: async () => ({ baseline: { sha256: '9'.repeat(64), filename: 'current.xlsx', importConfirmed: true } }),
      json: async (path, rev) => {
        jsonCalls.push([path, rev]);
        peak = Math.max(peak, ++active);
        await new Promise(r => setTimeout(r, 15));
        active--;
        if (rev === failRev) throw new Error('Network fail');
        return { source_filename: `base-${rev[0]}.xlsx` };
      },
    };
    const store = new PrivateWorkspaceStore({ get: async () => null, put: async () => {} }, repo);
    const status = await store.status();
    return { status, jsonCalls, peak };
  };

  const same = await runCase(revA, revA);
  assert.equal(same.jsonCalls.length, 1, 'same revision fetches baseline-manifest.json only once');
  assert.equal(same.status.report.baselineFilename, 'base-a.xlsx');
  assert.equal(same.status.excel.baselineFilename, 'base-a.xlsx');

  const diff = await runCase(revA, revB, revB);
  assert.equal(diff.jsonCalls.length, 2);
  assert.equal(diff.peak, 2, 'distinct revisions fetch in parallel');
  assert.equal(diff.status.report.baselineFilename, 'base-a.xlsx');
  assert.equal(diff.status.excel.baselineFilename, null);
});

test('protectedReportHtml is byte-identical to TextDecoder/TextEncoder across Polish UTF-8, edge layouts and 5 MB+ HTML', () => {
  const n1 = 'history.replaceState(null, "", location.pathname + (query ? "?" + query : "") + location.hash);';
  const n2 = 'const params = new URLSearchParams(location.search);';
  const samples = [
    `<!doctype html><title>Zażółć gęślą jaźń — Łódź</title><script>${n1}\n// Kraków Wrocław Gdańsk\n${n2}</script><p>🚀 ąćęłńóśźż</p>`,
    `<!doctype html><script>${n2}\n${n1}</script><p>Odwrócona kolejność: żółć</p>`,
    `<!doctype html><script>${n1}\n${n1}\n${n2}\n${n2}</script>`, // duplicates: only first occurrence replaced
    `<!doctype html><script>${n1}</script><p>Tylko pierwszy</p>`,
    `<!doctype html><script>${n2}</script><p>Tylko drugi</p>`,
    `<!doctype html><p>Brak obu wzorców: ĄĆĘŁŃÓŚŹŻ ąćęłńóśźż</p>`,
  ];
  for (const html of samples) {
    const u8 = new TextEncoder().encode(html);
    const before = u8.slice();
    const actual = protectedReportHtml(u8);
    assert.equal(actual instanceof Uint8Array, true);
    assert.equal(Buffer.compare(actual, refProtectedReportHtml(u8)), 0);
    assert.equal(Buffer.compare(u8, before), 0, 'must not mutate input bytes');
    // Also works with Node Buffer and ArrayBuffer
    assert.equal(Buffer.compare(protectedReportHtml(Buffer.from(u8)), refProtectedReportHtml(u8)), 0);
    assert.equal(Buffer.compare(protectedReportHtml(u8.buffer.slice(0)), refProtectedReportHtml(u8)), 0);
  }

  // Large 5.5 MB+ HTML with multibyte Polish UTF-8 JSON tail
  const chunk = '{"miasto":"Łódź / Kraków / Wrocław / Gdańsk","uwaga":"Zażółć gęślą jaźń — 100,00 PLN/d"},';
  const bigHtml = `<!doctype html><html><body><h1>Raport cen — MM Cars Rental</h1><script>${n1}\n${n2}</script><script id="report-data" type="application/json">[${chunk.repeat(60000)}{}]</script></body></html>`;
  const bigBytes = new TextEncoder().encode(bigHtml);
  assert.ok(bigBytes.length > 5 * 1024 * 1024, `expected >5 MB, got ${bigBytes.length}`);
  assert.equal(Buffer.compare(protectedReportHtml(bigBytes), refProtectedReportHtml(bigBytes)), 0);
});
