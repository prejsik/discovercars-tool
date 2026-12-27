import { strFromU8, unzipSync } from 'fflate';
import { readLimited } from './http.mjs';
import { PanelError } from './workspace-service.mjs';
import { describeIncident } from './incident.mjs';

const PAGE = 'https://prejsik.github.io/discovercars-tool';
const RUN = 'https://github.com/prejsik/discovercars-tool/actions/runs/';
const FILES = { import: 'rates-import-ready.xlsx', recommendations: 'rates-updated.xlsx' };
export const ZONE_RATES_FILE = 'panel-zone-rates.zip';
export const ZONE_RATES_VERSION = 1;
const sha = value => /^[a-f0-9]{64}$/.test(value ?? '');
const sha256Hex = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const signature = value => JSON.stringify([value.run_id, value.generated_at, value.git_sha, value.excel_files, value.report_html_sha256, value.excel_summary_sha256, value.baseline?.workbook_sha256]);

async function published(name, fetcher, maximum = 4 * 1024 * 1024, timeout = 20000) {
  // Workers supports manual/follow only; reject redirects via the status check below.
  const response = await fetcher(`${PAGE}/${name}`, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(timeout), redirect: 'manual' });
  if (!response.ok) throw new PanelError(502, `Nie mozna odczytac opublikowanego pliku (HTTP ${response.status}).`);
  return readLimited(response, maximum);
}
async function manifest(folder, fetcher) {
  const value = JSON.parse(new TextDecoder().decode(await published(`${folder}/run-manifest.json`, fetcher)));
  if (!Number.isFinite(Date.parse(value.generated_at)) || !Number.isFinite(Date.parse(value.source_started_at)) || !/^\d+$/.test(String(value.run_id)) || !/^[a-f0-9]{40}$/.test(value.git_sha ?? '')) throw new PanelError(502, 'Nieprawidlowy manifest raportu.');
  return value;
}
export function workbookLink(kind, record) {
  const digest = record?.files?.[FILES[kind]];
  if (!Object.hasOwn(FILES, kind) || !sha(digest)) return null;
  return `/api/report/file?kind=${kind}&runId=${record.runId}&sha256=${digest}`;
}
export function normalize(value) {
  const quality = value.quality ?? {};
  const expected = count(quality.expected_location_check_count); const missing = count(quality.missing_top3_count);
  return { generatedAt: value.generated_at, sourceStartedAt: value.source_started_at, revision: value.git_sha, runId: String(value.run_id),
    startDates: Array.isArray(value.start_dates) ? value.start_dates.filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)).slice(0, 366) : [],
    durations: Array.isArray(value.durations) ? value.durations.filter(days => Number.isInteger(days) && days > 0 && days <= 35) : [],
    quality: value.status, baselineSha256: value.baseline?.workbook_sha256, files: value.excel_files ?? null, reportSha256: value.report_html_sha256 ?? null,
    coverage: expected !== null && missing !== null && missing <= expected ? { found: expected - missing, expected } : null,
    alerts: (Array.isArray(quality.blocking_alerts) ? quality.blocking_alerts : []).filter(text => typeof text === 'string').slice(0, 3).map(text => text.slice(0, 500)),
    incident: describeIncident(value),
    runUrl: `${RUN}${value.run_id}` };
}

export async function readOperationalStatus(baseline, fetcher = (...args) => fetch(...args), runsReader, statisticsReader) {
  const warnings = [];
  const read = async folder => {
    try { return await manifest(folder, fetcher); }
    catch (error) { warnings.push(`${folder === 'latest-full' ? 'Raport' : 'Excel'}: ${error instanceof PanelError ? error.message : 'Nie mozna potwierdzic danych.'}`); return null; }
  };
  const manifests = [read('latest-full'), read('latest-excel')];
  // The run list needs the published run only as a fallback, so it does not wait for the manifest.
  let runsFailed = false;
  const runs = runsReader?.({reportRunId:manifests[0].then(value => value?.run_id)}).catch(() => { runsFailed = true; return null; }) ?? null;
  const [reportManifest, excelManifest] = await Promise.all(manifests);
  const executions = await runs;
  if (runsFailed) warnings.push('Nie mozna odczytac stanu uruchomien.');
  const report = reportManifest && normalize(reportManifest); const excel = excelManifest && normalize(excelManifest);
  if (excelManifest && excelManifest.status !== 'failure') {
    try {
      let stats = excelManifest.excel_change_statistics;
      if (!stats) {
        if (!statisticsReader) throw new Error('No run-bound statistics');
        const proof = await statisticsReader(excel);
        if (proof.runId !== excel.runId || proof.importSha256 !== excel.files?.[FILES.import] || proof.baselineSha256 !== excel.baselineSha256) throw new Error('Summary source changed');
        stats = proof.statistics;
      }
      excel.statistics = { increases: count(stats.increase_count), decreases: count(stats.decrease_count),
        averageIncrease: typeof stats.average_increase_pln_day === 'number' && Number.isFinite(stats.average_increase_pln_day) ? Math.abs(stats.average_increase_pln_day) : null,
        averageDecrease: typeof stats.average_decrease_pln_day === 'number' && Number.isFinite(stats.average_decrease_pln_day) ? Math.abs(stats.average_decrease_pln_day) : null };
    } catch { warnings.push('Nie potwierdzono podsumowania zmian dla tego Excela.'); }
  }
  const usableExcel = excel && excel.quality !== 'failure' && sha(excel.files?.[FILES.import]) && sha(excel.files?.[FILES.recommendations]);
  return { available: Boolean(report || excel), checkedAt: new Date().toISOString(), report, excel, executions, warnings,
    baseline: { ...baseline, importConfirmed: baseline.importConfirmed === true },
    links: { report: report ? `/api/report/open?runId=${report.runId}` : null,
      import: usableExcel ? workbookLink('import', excel) : null, recommendations: usableExcel ? workbookLink('recommendations', excel) : null,
      run: report?.runUrl ?? null },
    ...(!report && !excel ? { error: 'Nie mozna potwierdzic stanu opublikowanych raportow. Nie wyswietlamy starych danych jako aktualnych.' } : {}) };
}

async function readPublishedReport(current, repository, fetcher) {
  if (sha(current.report_html_sha256)) {
    const bytes = await published('latest-full/report.html', fetcher, 8 * 1024 * 1024);
    const [digest, latest] = await Promise.all([sha256Hex(bytes), manifest('latest-full', fetcher)]);
    if (digest !== current.report_html_sha256 || signature(current) !== signature(latest)) throw new PanelError(409, 'Raport zmienil sie podczas pobierania. Odswiez wyniki.');
    return bytes;
  }
  return repository.reportHtml(normalize(current));
}

export async function loadPublishedReport(runId, repository, fetcher = (...args) => fetch(...args)) {
  if (!/^\d+$/.test(String(runId))) throw new PanelError(422, 'Nieprawidlowy identyfikator raportu.');
  const current = await manifest('latest-full', fetcher);
  if (String(current.run_id) !== String(runId)) throw new PanelError(409, 'Opublikowano nowszy raport. Odswiez wyniki.');
  return readPublishedReport(current, repository, fetcher);
}

async function readPublishedWorkbook(kind, current, expectedSha, fetcher) {
  const bytes = await published(`latest-excel/${FILES[kind]}`, fetcher, 8 * 1024 * 1024);
  const [digest, latest] = await Promise.all([sha256Hex(bytes), manifest('latest-excel', fetcher)]);
  if (digest !== expectedSha || signature(current) !== signature(latest)) throw new PanelError(409, 'Plik zmienil sie w czasie pobierania. Odswiez wyniki i wybierz plik ponownie.');
  const dates = normalize(current).startDates.sort();
  const scope = dates.length ? `${dates[0]}--${dates.at(-1)}` : current.generated_at.slice(0, 10);
  return { bytes, filename: `${FILES[kind].replace('.xlsx', '')}-${scope}-run-${current.run_id}.xlsx`, runId: String(current.run_id), sha256: digest };
}

export async function loadPublishedWorkbook(input, fetcher = (...args) => fetch(...args)) {
  if (!Object.hasOwn(FILES, input.kind) || !/^\d+$/.test(String(input.runId)) || !sha(input.sha256)) throw new PanelError(422, 'Nieprawidlowy identyfikator pliku.');
  const current = await manifest('latest-excel', fetcher);
  if (current.status === 'failure' || String(current.run_id) !== String(input.runId) || current.excel_files?.[FILES[input.kind]] !== input.sha256) throw new PanelError(409, 'Opublikowano inny zestaw plikow. Odswiez wyniki. Starszy pobrany Excel mozesz wybrac w zakladce Plik bazowy.');
  return readPublishedWorkbook(input.kind, current, input.sha256, fetcher);
}

export function workbookInput(file) {
  let content = '';
  for (let offset = 0; offset < file.bytes.length; offset += 24576) content += btoa(String.fromCharCode(...file.bytes.subarray(offset, offset + 24576)));
  return { filename: file.filename, content };
}

// Rows of one zone from the optional archive of this run. Every doubt gives null, and
// then the browser reads both workbooks, as for a run without the archive.
async function loadZoneRates(manifest, zone, fetcher, archives) {
  const entry = manifest.panel_zone_rates;
  if (entry?.version !== ZONE_RATES_VERSION || !sha(entry.sha256) || !sha(entry.workbook_sha256) || !sha(entry.baseline_sha256)
    || entry.workbook_sha256 !== manifest.excel_files?.[FILES.recommendations] || entry.baseline_sha256 !== manifest.baseline?.workbook_sha256) return null;
  try {
    let archive = archives?.get(entry.sha256);
    if (!archive) {
      archive = await published(`latest-excel/${ZONE_RATES_FILE}`, fetcher, 4 * 1024 * 1024, 5000);
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', archive))].map(value => value.toString(16).padStart(2, '0')).join('');
      if (digest !== entry.sha256) throw new Error('checksum mismatch');
      archives?.clear(); archives?.set(entry.sha256, archive); // only the current run
    }
    const name = `${zone}.json`;
    return JSON.parse(strFromU8(unzipSync(archive, { filter: file => file.name === name })[name]));
  } catch (error) {
    console.warn(JSON.stringify({ event: 'zone_rates_unavailable', zone, reason: error.message }));
    return null;
  }
}

function validatePriceFilters(input) {
  if (!/^[A-Z0-9]{2,8}$/.test(input.zone ?? '') || !/^[A-Z0-9]{4}$/.test(input.group ?? '') ||
    !Number.isInteger(input.duration) || input.duration < 1 || input.duration > 35 || !['all', 'automatic'].includes(input.transmission) ||
    !/^\d{1,20}$/.test(input.reportRunId ?? '') || !/^\d{1,20}$/.test(input.excelRunId ?? '')) throw new PanelError(422, 'Nieprawidłowe filtry cen.');
}

export async function loadPriceContext(input, repository, fetcher = (...args) => fetch(...args)) {
  if (input.mode === 'market') {
    if (!/^\d{1,20}$/.test(input.reportRunId ?? '')) throw new PanelError(422, 'Nieprawidłowy raport cen.');
    const current = await manifest('latest-full', fetcher);
    if (String(current.run_id) !== input.reportRunId) throw new PanelError(409, 'Opublikowano nowszy raport. Odśwież panel.');
    const locations = await repository.json('locations.config.json', current.git_sha);
    return { report: normalize(current), locations: locations.locations ?? [], signature: signature(current) };
  }
  validatePriceFilters(input);
  const [reportManifest, excelManifest] = await Promise.all([manifest('latest-full', fetcher), manifest('latest-excel', fetcher)]);
  if (String(reportManifest.run_id) !== input.reportRunId || String(excelManifest.run_id) !== input.excelRunId) throw new PanelError(409, 'Opublikowano nowszy wynik. Odśwież panel.');
  if (excelManifest.status === 'failure') throw new PanelError(409, 'Ten przebieg nie opublikował poprawnego Excela.');
  const report = normalize(reportManifest); const excel = normalize(excelManifest);
  const [locations, zoneRates] = await Promise.all([
    repository.json('locations.config.json', excel.revision),
    input.rates === 'zone' ? loadZoneRates(excelManifest, input.zone, fetcher, repository.zoneArchives) : null,
  ]);
  const location = locations?.locations?.find(row => row.zones?.includes(input.zone));
  if (!location) throw new PanelError(422, 'Nie ma tej lokalizacji w konfiguracji użytej przez Excel.');
  return { query: input, report, excel, location: location.scraper_label, summarySha256: excelManifest.excel_summary_sha256,
    signature: signature(reportManifest) + signature(excelManifest), ...(zoneRates ? { zoneRates } : {}) };
}

// Binary sources only: parsing large XLSX files belongs in the browser worker,
// not in the Cloudflare Free request CPU budget.
export async function loadPriceSource(input, repository, fetcher = (...args) => fetch(...args)) {
  if (!['baseline', 'summary', 'market', 'workbook'].includes(input.kind)) throw new PanelError(422, 'Nieprawidłowe źródło cen.');
  if (input.mode === 'market' && input.kind !== 'market') throw new PanelError(422, 'Widok rynku nie odczytuje Excela.');
  if (input.mode === 'market') {
    if (!/^\d{1,20}$/.test(input.reportRunId ?? '')) throw new PanelError(422, 'Nieprawidłowy raport cen.');
    const reportManifest = await manifest('latest-full', fetcher);
    if (String(reportManifest.run_id) !== input.reportRunId) throw new PanelError(409, 'Opublikowano nowszy raport. Odśwież panel.');
    return readPublishedReport(reportManifest, repository, fetcher);
  }
  validatePriceFilters(input);
  const [reportManifest, excelManifest] = await Promise.all([manifest('latest-full', fetcher), manifest('latest-excel', fetcher)]);
  if (String(reportManifest.run_id) !== input.reportRunId || String(excelManifest.run_id) !== input.excelRunId) throw new PanelError(409, 'Opublikowano nowszy wynik. Odśwież panel.');
  if (excelManifest.status === 'failure') throw new PanelError(409, 'Ten przebieg nie opublikował poprawnego Excela.');
  const excel = normalize(excelManifest);
  const assertLocation = locations => {
    if (!locations?.locations?.find(row => row.zones?.includes(input.zone))) throw new PanelError(422, 'Nie ma tej lokalizacji w konfiguracji użytej przez Excel.');
  };
  if (input.kind === 'market') {
    const [locations, bytes] = await Promise.all([
      repository.json('locations.config.json', excel.revision),
      readPublishedReport(reportManifest, repository, fetcher),
    ]);
    assertLocation(locations);
    return bytes;
  }
  if (input.kind === 'workbook') {
    const expectedSha = excel.files?.['rates-updated.xlsx'];
    if (!sha(expectedSha)) {
      assertLocation(await repository.json('locations.config.json', excel.revision));
      throw new PanelError(422, 'Nieprawidlowy identyfikator pliku.');
    }
    const [locations, workbook] = await Promise.all([
      repository.json('locations.config.json', excel.revision),
      readPublishedWorkbook('recommendations', excelManifest, expectedSha, fetcher),
    ]);
    assertLocation(locations);
    return workbook.bytes;
  }
  if (input.kind === 'baseline') {
    const [locations, bytes] = await Promise.all([
      repository.json('locations.config.json', excel.revision),
      repository.baselineBytes(excel.revision),
    ]);
    assertLocation(locations);
    if (await sha256Hex(bytes) !== excel.baselineSha256) throw new PanelError(502, 'Nie potwierdzono zgodności źródła z manifestem Excela.');
    return bytes;
  }
  const summarySha = excelManifest.excel_summary_sha256;
  const [locations, bytes] = await Promise.all([
    repository.json('locations.config.json', excel.revision),
    sha(summarySha) ? published('latest-excel/excel-rate-update-summary.json', fetcher, 8 * 1024 * 1024) : null,
  ]);
  assertLocation(locations);
  if (!bytes) throw new PanelError(404, 'Brak zapisanych szczegółów liczbowych.');
  if (await sha256Hex(bytes) !== summarySha) throw new PanelError(502, 'Nie potwierdzono zgodności źródła z manifestem Excela.');
  return bytes;
}
