const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTelegramSummary } = require('../src/telegramSummary');

const panel = 'https://discovercars-rules-panel.bartek-prejs.workers.dev';
const artifact = 'https://github.com/prejsik/discovercars-tool/actions/runs/12345/artifacts/123';
const options = {
  env: {
    QUALITY_STATUS: 'degraded',
    GITHUB_RUN_ID: '12345',
    PAGE_URL: 'https://example.test/report.html',
    PAGES_EXCEL_URL: 'https://example.test/latest-excel/rates-import-ready.xlsx',
    EXCEL_ARTIFACT_URL: artifact
  },
  excelAvailable: true
};

const links = message => message.match(/https:\/\/\S+/g);

test('published message links to the public XLSX on Pages, which needs no login', () => {
  const message = buildTelegramSummary(options);
  assert.deepEqual(links(message), [
    options.env.PAGES_EXCEL_URL,
    `${panel}/?view=prices`
  ]);
  assert.match(message, /^Import \(XLSX, najnowszy opublikowany plik\): /m);
  assert.doesNotMatch(message, /wymaga logowania/);
  assert.match(message, /Stawki w Excelu.*Dlaczego\?/);
});

test('the public XLSX is used even when the artifact upload is missing', () => {
  const message = buildTelegramSummary({ ...options, env: { ...options.env, EXCEL_ARTIFACT_URL: '', ARTIFACT_URL: '' } });
  assert.deepEqual(links(message), [options.env.PAGES_EXCEL_URL, `${panel}/?view=prices`]);
});

test('unpublished runs link the artifact and this run’s panel diagnostics in the same message', () => {
  for (const failed of ['true', 'false']) {
    const message = buildTelegramSummary({
      ...options,
      env: { ...options.env, PAGE_URL: '', PAGES_EXCEL_URL: '', ARTIFACT_URL: 'https://example.test/report.zip',
        PAGES_PUBLICATION_FAILED: failed },
      publicationDecision: { excel: { reason: 'newer_source_already_published' } }
    });
    assert.deepEqual(links(message), [artifact, `${panel}/?view=results&runId=12345`]);
    assert.match(message, /^Import \(ZIP z GitHuba, wymaga logowania\): /m);
    assert.match(message, /Panel nie pokazuje uzasadnień z tego przebiegu/);
  }
});

test('missing or blocked import is never advertised as downloadable', () => {
  const blocked = buildTelegramSummary({ ...options, qualityAlerts: { status: 'failure' } });
  assert.deepEqual(links(blocked), [`${panel}/?view=results&runId=12345`]);
  const unavailable = buildTelegramSummary({
    ...options, env: { ...options.env, PAGES_EXCEL_URL: '', EXCEL_ARTIFACT_URL: '', PAGES_PUBLICATION_FAILED: 'true' }
  });
  assert.match(unavailable, /^DiscoverCars \| BŁĄD PUBLIKACJI/);
  assert.match(unavailable, /brak linku do pliku importowego/);
  assert.deepEqual(links(unavailable), [`${panel}/?view=results&runId=12345`]);
});
