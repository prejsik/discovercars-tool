// GOOD TEST: caught mistakes in the Telegram summary during local work (12.2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildTelegramSummary, buildTelegramSummaryFromFiles } = require('../src/telegramSummary');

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

test('an import computed on an older baseline is withheld instead of linked', () => {
  const run = 'a'.repeat(64);
  const current = { ...options, runBaselineSha256: run, env: { ...options.env, CURRENT_BASELINE_SHA256: run } };
  assert.deepEqual(links(buildTelegramSummary(current)), [options.env.PAGES_EXCEL_URL, `${panel}/?view=prices`]);
  for (const [sha, runSha, reason] of [['b'.repeat(64), run, /baza cennika zmieniła się w trakcie przebiegu/],
    ['unknown', run, /nie udało się potwierdzić/], ['b'.repeat(64), '', /nie udało się potwierdzić/]]) {
    for (const failed of ['false', 'true']) {
      const message = buildTelegramSummary({ ...options, runBaselineSha256: runSha,
        env: { ...options.env, CURRENT_BASELINE_SHA256: sha, PAGES_PUBLICATION_FAILED: failed } });
      assert.match(message, /^Import wstrzymany: /m);
      assert.match(message, reason);
      assert.ok(!message.includes('rates-import-ready.xlsx') && !message.includes(artifact), message);
      assert.doesNotMatch(message, /Import gotowy/);
    }
  }
});

test('the CLI reads the run baseline from run-manifest.json in OUTPUT_DIR', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-baseline-'));
  try {
    const run = 'c'.repeat(64);
    fs.writeFileSync(path.join(directory, 'run-manifest.json'), JSON.stringify({ baseline: { workbook_sha256: run } }));
    for (const file of ['report.html', 'rates-import-ready.xlsx', 'rates-updated.xlsx']) fs.writeFileSync(path.join(directory, file), 'x');
    const env = { ...options.env, OUTPUT_DIR: directory };
    assert.match(buildTelegramSummaryFromFiles({ ...env, CURRENT_BASELINE_SHA256: run }), /^Import \(XLSX/m);
    assert.match(buildTelegramSummaryFromFiles({ ...env, CURRENT_BASELINE_SHA256: 'd'.repeat(64) }), /^Import wstrzymany: baza cennika/m);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
