import { SignJWT, importPKCS8 } from 'jose';
import { unzipSync, strFromU8 } from 'fflate';
import { hashJson, PanelError } from '../server/workspace-service.mjs';
import { encryptEnvelope, decryptEnvelope } from '../server/preview-crypto.mjs';
import { readLimited } from '../server/http.mjs';
import { normalize } from '../server/reports.mjs';
export { readLimited } from '../server/http.mjs';
export { readOperationalStatus } from '../server/reports.mjs';

export const REPOSITORY = 'prejsik/discovercars-tool';
const API = `https://api.github.com/repos/${REPOSITORY}`;
const WORKFLOW = 'rules-panel-preview.yml';
const PATHS = { pricing: 'pricing-rules.config.example.json', excel: 'excel-rate-update.config.example.json', locations: 'locations.config.json' };

export const githubConfigured = env => Boolean(env.GITHUB_APP_ID && env.GITHUB_INSTALLATION_ID && env.GITHUB_APP_PRIVATE_KEY && env.PANEL_PREVIEW_KEY);

// One repository object serves one operation. `session` may outlive it: it holds the installation token and
// the documents of one commit, in memory only. Without a shared session nothing is carried between operations.
export class GitHubRepository {
  constructor(env, { api, fetcher = fetch, session = {} } = {}) {
    this.env = env; this.session = session;
    this.waiting = 0; this.queue = [];
    this.fetcher = (url, init) => this.send(fetcher, url, init);
    this.api = api ?? this.request.bind(this);
  }

  // Workers lets one request have six calls waiting for headers. Further calls queue here instead of inside fetch,
  // so the 20 s limit of each call starts when it is really sent.
  async send(fetcher, url, init) {
    while (this.waiting >= 6) await new Promise(resolve => this.queue.push(resolve));
    this.waiting++;
    // Workers fetch must not receive the repository object as its receiver.
    try { return await fetcher(url, { ...init, signal: AbortSignal.timeout(20000) }); }
    finally { this.waiting--; this.queue.shift()?.(); }
  }

  async token() {
    if (!githubConfigured(this.env)) throw new PanelError(503, 'Integracja GitHub nie jest skonfigurowana.');
    const shared = this.session.token;
    return shared?.until > Date.now() ? shared.value : this.ownToken();
  }

  // At most one successful token request per operation; parallel calls share it.
  ownToken() {
    if (!this.issued) {
      const pending = this.issued = this.issueToken();
      pending.catch(() => { if (this.issued === pending) this.issued = null; });
    }
    return this.issued;
  }

  async issueToken() {
    if (!/^\d+$/.test(String(this.env.GITHUB_APP_ID)) || !/^\d+$/.test(String(this.env.GITHUB_INSTALLATION_ID))) throw new PanelError(503, 'Nieprawidlowa konfiguracja GitHub App.');
    const key = await importPKCS8(this.env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, '\n'), 'RS256');
    const now = Math.floor(Date.now() / 1000);
    const jwt = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setIssuer(String(this.env.GITHUB_APP_ID))
      .setIssuedAt(now - 30).setExpirationTime(now + 540).sign(key);
    const response = await this.fetcher(`https://api.github.com/app/installations/${this.env.GITHUB_INSTALLATION_ID}/access_tokens`, {
      method: 'POST', headers: this.headers(jwt),
      body: JSON.stringify({ repositories: ['discovercars-tool'], permissions: { contents: 'write', actions: 'write' } }),
    });
    if (!response.ok) throw new PanelError(503, 'Nie mozna uzyskac dostepu do wskazanego repozytorium GitHub.');
    const result = JSON.parse(new TextDecoder().decode(await readLimited(response, 65536)));
    if (!result.token) throw new PanelError(503, 'Brak tokena instalacji GitHub.');
    // GitHub issues it for one hour. Later operations may use it until ten minutes before the end.
    this.session.token = { value: result.token, until: Date.parse(result.expires_at) - 10 * 60000 };
    return result.token;
  }

  headers(token) { return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'discovercars-rules-panel', 'X-GitHub-Api-Version': '2022-11-28' }; }

  async request(path, { method = 'GET', body, optional = false, binary = false, maximum = 2 * 1024 * 1024 } = {}) {
    if (!path.startsWith('/') || path.includes('..')) throw new PanelError(500, 'Niedozwolona sciezka GitHub.');
    const send = async token => {
      const response = await this.fetcher(`${API}${path}`, { method, headers: this.headers(token),
        body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
      if (response.status === 401 && this.session.token?.value === token) this.session.token = null;
      return response;
    };
    const token = await this.token();
    let response = await send(token);
    // A token kept from an earlier operation may have been revoked. 401 means nothing was executed, so the call,
    // also a write, is repeated once with a token issued for this operation. A rejected own token is an error.
    if (response.status === 401 && token !== await this.issued) {
      await response.body?.cancel();
      response = await send(await this.ownToken());
    }
    if (optional && response.status === 404) return null;
    if (binary && response.status === 302) {
      const url = new URL(response.headers.get('location'));
      if (url.protocol !== 'https:' || !/(?:\.blob\.core\.windows\.net|\.actions\.githubusercontent\.com|^objects\.githubusercontent\.com)$/.test(url.hostname)) throw new PanelError(502, 'Nieprawidlowy adres artefaktu.');
      const artifact = await this.fetcher(url, { redirect: 'manual' });
      if (!artifact.ok) throw new PanelError(502, 'Nie mozna odczytac wyniku testu.');
      return readLimited(artifact, maximum);
    }
    if ([409, 422].includes(response.status)) throw new PanelError(409, 'GitHub odrzucil zapis lub wystapil konflikt. Odswiez dane.');
    if (!response.ok) throw new PanelError(502, `GitHub nie odpowiedzial poprawnie (HTTP ${response.status}).`);
    if (response.status === 204) return null;
    if (binary) return readLimited(response, maximum);
    return JSON.parse(new TextDecoder().decode(await readLimited(response, path.startsWith('/git/blobs/') || path.startsWith('/contents/input/') ? 16 * 1024 * 1024 : 2 * 1024 * 1024)));
  }

  async json(path, revision, optional = false) {
    const result = await this.api(`/contents/${path}?ref=${revision}`, { optional });
    if (!result) return null;
    if (result.encoding !== 'base64' || result.type !== 'file') throw new PanelError(502, 'Nieprawidlowy dokument GitHub.');
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(result.content.replace(/\s/g, '')), c => c.charCodeAt(0))));
  }

  async baselineBytes(revision) {
    const file = await this.api(`/contents/input/mm-cars-rental-rates-inclusive-fp.xlsx?ref=${revision}`);
    const blob = file.content ? file : await this.api(`/git/blobs/${file.sha}`);
    if (blob.encoding !== 'base64' || !blob.content) throw new PanelError(502, 'Nie mozna odczytac obecnej bazy.');
    return Uint8Array.from(atob(blob.content.replace(/\s/g, '')), character => character.charCodeAt(0));
  }

  frozenMarkup(revision) { return this.json('input/broker-markup-frozen.json', revision); }

  // `reportRunId` may be a promise: it is needed only when none of the recent runs is a real scrape.
  async latestRuns({ reportRunId } = {}) {
    const { workflow_runs = [] } = await this.api('/actions/workflows/discovercars-daily.yml/runs?per_page=30');
    const runs = workflow_runs.filter(run => /^\d+$/.test(String(run.id))).map(run => ({
      runId: String(run.id), status: run.status, conclusion: run.conclusion, title: run.display_title,
      startedAt: run.run_started_at ?? run.created_at, createdAt: run.created_at,
      url: `https://github.com/${REPOSITORY}/actions/runs/${run.id}`,
    }));
    // Guard runs take seconds, a real scrape takes hours. This only picks the job lists worth reading together.
    const brief = new Set(workflow_runs.filter(run => run.conclusion === 'success'
      && Date.parse(run.updated_at) - Date.parse(run.run_started_at) < 5 * 60000).map(run => String(run.id)));
    const inspected = new Set();
    const inspect = async run => {
      inspected.add(run.runId);
      const { jobs = [] } = await this.api(`/actions/runs/${run.runId}/jobs?per_page=100`);
      run.skipped = run.conclusion === 'success' && jobs.some(job => job.name === 'Freeze scope and collection plan' && job.conclusion === 'skipped');
      const failed = jobs.find(job => job.conclusion === 'failure');
      run.failureStage = failed?.steps?.find(step => step.conclusion === 'failure')?.name ?? failed?.name ?? null;
      return !run.skipped;
    };
    let latestScrape = null;
    const candidates = runs.filter(item => item.status === 'completed').slice(0,6);
    const inspections = [];
    for (const [index, run] of candidates.entries()) {
      // Read the guard runs together with the scrape they hide; the answer is still taken in order, run by run.
      while (inspections.length <= index || (inspections.length < candidates.length && brief.has(candidates[inspections.length - 1].runId))) {
        const pending = inspect(candidates[inspections.length]);
        pending.catch(() => {});
        inspections.push(pending);
      }
      if (await inspections[index]) { latestScrape = run; break; }
    }
    if (!latestScrape) {
      reportRunId = await reportRunId;
      const anchorIndex = runs.findIndex(item => item.runId === String(reportRunId));
      const failure = runs.find((item,index) => item.conclusion === 'failure' && !inspected.has(item.runId) && (anchorIndex < 0 || index < anchorIndex));
      if (failure && await inspect(failure)) latestScrape = failure;
    }
    // The published manifest anchors the real scraper even after many cron guard attempts.
    if (!latestScrape && /^\d+$/.test(String(reportRunId))) {
      let run = runs.find(item => item.runId === String(reportRunId));
      if (!run) {
        const value = await this.api(`/actions/runs/${reportRunId}`);
        if (value.path !== '.github/workflows/discovercars-daily.yml' || String(value.id) !== String(reportRunId)) throw new PanelError(502,'Nieprawidlowy przebieg scrapera.');
        run = {runId:String(value.id),status:value.status,conclusion:value.conclusion,createdAt:value.created_at,startedAt:value.run_started_at,url:`https://github.com/${REPOSITORY}/actions/runs/${value.id}`};
      }
      if (!inspected.has(run.runId) && await inspect(run)) latestScrape = run;
    }
    return { latest: runs[0] ?? null, latestScrape, active: runs.filter(run => !['completed'].includes(run.status)) };
  }

  async reportEvidence(record, kind) {
    const prefix = kind === 'excel' ? 'discovercars-excel-import-' : 'discovercars-results-';
    const { artifacts = [] } = await this.api(`/actions/runs/${record.runId}/artifacts?per_page=100`);
    const matches = artifacts.filter(item => new RegExp(`^${prefix}\\d+$`).test(item.name) && !item.expired);
    const maximum = (kind === 'excel' ? 16 : 32) * 1024 * 1024;
    if (matches.length !== 1 || matches[0].size_in_bytes > maximum) throw new PanelError(502, 'Brak dostepnego artefaktu dla tego uruchomienia.');
    const archive = await this.api(`/actions/artifacts/${matches[0].id}/zip`, { binary: true, maximum });
    const wanted = kind === 'excel' ? ['run-manifest.json', 'excel-rate-update-summary.json'] : ['run-manifest.json', 'report.html'];
    const files = unzipSync(archive, { filter: file => wanted.includes(file.name) && file.originalSize <= 12 * 1024 * 1024 });
    if (wanted.some(name => !files[name])) throw new PanelError(502, 'Niekompletny artefakt uruchomienia.');
    const manifest = JSON.parse(strFromU8(files['run-manifest.json']));
    if (String(manifest.run_id) !== record.runId || manifest.git_sha !== record.revision || manifest.baseline?.workbook_sha256 !== record.baselineSha256 ||
      manifest.excel_files?.['rates-import-ready.xlsx'] !== record.files?.['rates-import-ready.xlsx'] || manifest.excel_files?.['rates-updated.xlsx'] !== record.files?.['rates-updated.xlsx']) throw new PanelError(409, 'Artefakt nie odpowiada wybranemu raportowi.');
    return files;
  }

  async runIncident(runId) {
    if (!/^\d{1,20}$/.test(String(runId))) throw new PanelError(422,'Nieprawidlowy identyfikator uruchomienia.');
    const run = await this.api(`/actions/runs/${runId}`);
    if (String(run.id) !== String(runId) || run.path !== '.github/workflows/discovercars-daily.yml' || !/^[a-f0-9]{40}$/.test(run.head_sha ?? '')) throw new PanelError(409,'To nie jest przebieg scrapera DiscoverCars.');
    const record = {runId:String(run.id),status:run.status,conclusion:run.conclusion,createdAt:run.created_at,startedAt:run.run_started_at,revision:run.head_sha,url:`https://github.com/${REPOSITORY}/actions/runs/${run.id}`};
    const { artifacts = [] } = await this.api(`/actions/runs/${runId}/artifacts?per_page=100`);
    const matches = artifacts.filter(item => /^discovercars-results-\d+$/.test(item.name) && !item.expired);
    if (matches.length !== 1) {
      const {jobs = []} = await this.api(`/actions/runs/${runId}/jobs?per_page=100`);
      const job = jobs.find(item => item.conclusion === 'failure');
      record.failureStage = job?.steps?.find(step => step.conclusion === 'failure')?.name ?? job?.name ?? null;
      return {run:record,report:null,unavailable:'Brak dostępnego raportu diagnostycznego dla tego uruchomienia. Mógł jeszcze nie powstać lub wygasł. Sprawdź etap i logi w GitHub Actions.'};
    }
    if (matches[0].size_in_bytes > 32 * 1024 * 1024) throw new PanelError(502,'Raport diagnostyczny przekracza dopuszczalny rozmiar. Szczegóły pozostają w GitHub Actions.');
    const archive = await this.api(`/actions/artifacts/${matches[0].id}/zip`,{binary:true,maximum:32*1024*1024});
    const files = unzipSync(archive,{filter:file => file.name === 'run-manifest.json' && file.originalSize <= 8*1024*1024});
    if (!files['run-manifest.json']) throw new PanelError(502,'Artefakt nie zawiera manifestu diagnostycznego.');
    const manifest = JSON.parse(strFromU8(files['run-manifest.json']));
    if (String(manifest.run_id) !== String(runId) || manifest.git_sha !== run.head_sha) throw new PanelError(409,'Diagnostyka dotyczy innego przebiegu lub wersji kodu.');
    return {run:record,report:normalize(manifest)};
  }

  async publishedStatistics(record) {
    const files = await this.reportEvidence(record, 'excel');
    const summary = JSON.parse(strFromU8(files['excel-rate-update-summary.json']));
    if (summary.input_workbook_sha256 !== record.baselineSha256) throw new PanelError(409, 'Podsumowanie dotyczy innej bazy.');
    return { runId: record.runId, importSha256: record.files['rates-import-ready.xlsx'], baselineSha256: record.baselineSha256, statistics: summary.change_statistics };
  }

  async reportHtml(record) {
    return (await this.reportEvidence(record, 'report'))['report.html'];
  }

  async publishBaseline({ input, summary, snapshot, approvedAt, onboarding, removedPairs = [] }) {
    // The upload does not need the parent commit, so both run together. An uploaded file is not visible anywhere
    // until the commit below; when both calls fail, the error of the parent commit is reported.
    const upload = this.api('/git/blobs', { method: 'POST', body: { content: input.content, encoding: 'base64' } });
    upload.catch(() => {});
    const parent = await this.api(`/git/commits/${snapshot.source.revision}`);
    const blob = await upload;
    const manifest = { schema_version: 1, status: 'user_approved_baseline', approved_by: 'user', approved_at: approvedAt,
      workbook_sha256: summary.sha256, source_filename: input.filename, confirmed: input.importConfirmed === true,
      previous_baseline_sha256: snapshot.baseline.sha256,
      source_baseline: { status: 'user_supplied', workbook_sha256: summary.sha256, source_filename: input.filename },
      coverage: summary,
      ...(removedPairs.length ? { removed_pairs: removedPairs } : {}),
      ...(onboarding ? { location_onboarding: onboarding.additions.map(item => Object.fromEntries(
        ['zone', 'existingLocationId', 'placeId', 'markupSourceZone', 'daily'].filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]))), onboarding_hash: onboarding.hash,
        onboarding_request_hash: onboarding.requestHash } : {}),
      note: 'Baseline selected and approved in the authenticated director panel. Original workbook bytes preserved. Shared by both scheduled runs. Broker markup is not recalibrated.' };
    const tree = await this.api('/git/trees', { method: 'POST', body: { base_tree: parent.tree.sha, tree: [
      { path: 'input/mm-cars-rental-rates-inclusive-fp.xlsx', mode: '100644', type: 'blob', sha: blob.sha },
      { path: 'input/baseline-manifest.json', mode: '100644', type: 'blob', content: `${JSON.stringify(manifest, null, 2)}\n` },
      ...(onboarding ? [
        { path: 'locations.config.json', mode: '100644', type: 'blob', content: `${JSON.stringify(onboarding.documents.locations, null, 2)}\n` },
        { path: 'input/broker-markup-frozen.json', mode: '100644', type: 'blob', content: `${JSON.stringify(onboarding.frozen, null, 2)}\n` },
      ] : []),
    ] } });
    const commit = await this.api('/git/commits', { method: 'POST', body: { message: 'Update director-approved pricing baseline', tree: tree.sha, parents: [snapshot.source.revision] } });
    await this.api('/git/refs/heads/main', { method: 'PATCH', body: { sha: commit.sha, force: false } });
    return { revision: commit.sha, sha256: summary.sha256, url: `https://github.com/${REPOSITORY}/commit/${commit.sha}` };
  }

  // The current commit of main: read from GitHub once in every operation, never kept for the next one.
  head() { return this.headPromise ??= this.api('/git/ref/heads/main').then(ref => ref.object.sha); }

  // Files at a commit never change, so complete, checked reads for the current commit are kept until main moves.
  // Failed or missing reads are not kept. Every caller gets its own copy.
  async pinned(name, revision, load, complete = Boolean) {
    const known = this.session[name];
    if (known?.revision === revision) return structuredClone(known.value);
    const value = await load();
    if (complete(value)) this.session[name] = { revision, value: structuredClone(value) };
    return value;
  }

  async snapshot() {
    if (!this.snapshotPromise) this.snapshotPromise = (async () => {
      const revision = await this.head();
      const { documents, manifest } = await this.pinned('configuration', revision, async () => {
        const [manifest, ...values] = await Promise.all(['input/baseline-manifest.json', ...Object.values(PATHS)].map(path => this.json(path, revision)));
        // The key order of PATHS is part of policyHash.
        return { manifest, documents: Object.fromEntries(Object.keys(PATHS).map((name, index) => [name, values[index]])) };
      }, ({ manifest, documents }) => [manifest, ...Object.values(documents)].every(Boolean));
      return { schemaVersion: 1, source: { revision, policyHash: await hashJson(documents), loadedAt: new Date().toISOString() },
        baseline: { filename: manifest.source_filename, approvedAt: manifest.approved_at, sha256: manifest.workbook_sha256,
          importConfirmed: manifest.confirmed === true || manifest.status === 'confirmed_imported',
          coverage: manifest.coverage ? {rowCount:manifest.coverage.rowCount,firstDate:manifest.coverage.firstDate,lastDate:manifest.coverage.lastDate,groups:manifest.coverage.groups,zones:manifest.coverage.zones} : null,
          ...(manifest.onboarding_hash ? { onboardingHash: manifest.onboarding_hash } : {}),
          ...(manifest.onboarding_request_hash ? { onboardingRequestHash: manifest.onboarding_request_hash } : {}) },
        capabilities: { mode: 'github', authentication: 'cloudflare-access', publish: true }, documents };
    })();
    return this.snapshotPromise;
  }

  async publication() {
    const head = await this.head();
    const [snapshot, published] = await Promise.all([this.snapshot(), this.pinned('publication', head, async () => {
      const history = this.api(`/commits?path=rules-panel-publication.json&sha=${head}&per_page=1`);
      history.catch(() => {});
      const receipt = await this.json('rules-panel-publication.json', head, true);
      if (!receipt) return null;
      const revision = (await history)[0]?.sha;
      if (!/^[a-f0-9]{40}$/.test(revision ?? '')) throw new PanelError(502, 'Nie mozna potwierdzic historii publikacji.');
      return { receipt, revision };
    })]);
    if (!published) return null;
    const { receipt, revision } = published;
    return { ...receipt, revision, currentRevision: snapshot.source.revision,
      policyMatchesCurrent: receipt.policyHash === snapshot.source.policyHash,
      url: `https://github.com/${REPOSITORY}/commit/${revision}` };
  }

  async publish({ draft, preview, approvedAt, approvalId }) {
    const parent = await this.api(`/git/commits/${draft.sourceRevision}`);
    const receipt = { schemaVersion: 1, approvalId, draftRevision: draft.revision, approvedAt, sourceRevision: draft.sourceRevision,
      policyHash: await hashJson(draft.model), validation: 'policy-and-source' };
    const tree = [{ path: PATHS.pricing, value: draft.model.pricing }, { path: PATHS.excel, value: draft.model.excel },
      { path: 'rules-panel-publication.json', value: receipt }].map(({ path, value }) => ({ path, mode: '100644', type: 'blob', content: `${JSON.stringify(value, null, 2)}\n` }));
    const newTree = await this.api('/git/trees', { method: 'POST', body: { base_tree: parent.tree.sha, tree } });
    const commit = await this.api('/git/commits', { method: 'POST', body: { message: 'Apply director-approved pricing rules', tree: newTree.sha, parents: [draft.sourceRevision] } });
    await this.api('/git/refs/heads/main', { method: 'PATCH', body: { sha: commit.sha, force: false } });
    return { ...receipt, revision: commit.sha, url: `https://github.com/${REPOSITORY}/commit/${commit.sha}` };
  }

  async requestPreview(draft, previewId) {
    const request = await encryptEnvelope({ schemaVersion: 1, previewId, draftRevision: draft.revision,
      sourceRevision: draft.sourceRevision, sourceHash: draft.sourceHash, modelHash: draft.modelHash,
      baselineSha256: draft.baselineSha256, model: draft.model, requestedAt: new Date().toISOString() }, this.env.PANEL_PREVIEW_KEY, 45000);
    await this.api(`/actions/workflows/${WORKFLOW}/dispatches`, { method: 'POST', body: { ref: 'main', inputs: { preview_id: previewId, request } } });
    return { queued: true, previewId, draftRevision: draft.revision, sourceRevision: draft.sourceRevision, requestedAt: new Date().toISOString(), status: 'queued' };
  }

  async verifyPreview(preview) {
    if (!/^\d+$/.test(String(preview.runId))) return false;
    const run = await this.api(`/actions/runs/${preview.runId}`);
    return run.status === 'completed' && run.conclusion === 'success' && run.event === 'workflow_dispatch'
      && run.head_sha === preview.sourceRevision && run.path === `.github/workflows/${WORKFLOW}`
      && run.display_title === `Rules preview ${preview.previewId}`;
  }

  async pollPreview(pending) {
    const { workflow_runs: runs = [] } = await this.api(`/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=30`);
    const run = runs.find(item => item.display_title === `Rules preview ${pending.previewId}` && item.head_sha === pending.sourceRevision);
    if (!run) return pending;
    const state = { ...pending, runId: String(run.id), runUrl: `https://github.com/${REPOSITORY}/actions/runs/${run.id}` };
    if (run.status !== 'completed') return { ...state, status: 'running' };
    if (run.conclusion !== 'success') return { ...state, status: 'failure', error: 'Test GitHub Actions nie zakonczyl sie poprawnie. Publikacja zablokowana.' };
    const { artifacts = [] } = await this.api(`/actions/runs/${run.id}/artifacts`);
    const artifact = artifacts.find(item => item.name === `rules-panel-preview-${pending.previewId}` && !item.expired);
    if (!artifact || artifact.size_in_bytes > 2 * 1024 * 1024) throw new PanelError(502, 'Brak bezpiecznego artefaktu podgladu.');
    const zip = await this.api(`/actions/artifacts/${artifact.id}/zip`, { binary: true });
    const files = unzipSync(zip, { filter: file => file.name === 'preview.enc' && file.originalSize <= 1500000 });
    if (!files['preview.enc']) throw new PanelError(502, 'Nieprawidlowy artefakt podgladu.');
    const result = await decryptEnvelope(strFromU8(files['preview.enc']).trim(), this.env.PANEL_PREVIEW_KEY);
    if (result.previewId !== pending.previewId || result.draftRevision !== pending.draftRevision || result.sourceRevision !== pending.sourceRevision
      || String(result.runId) !== String(run.id)) throw new PanelError(502, 'Wynik podgladu dotyczy innej wersji.');
    return { ...result, revision: pending.previewId, runUrl: state.runUrl };
  }
}
