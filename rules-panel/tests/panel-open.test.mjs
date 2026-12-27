// GOOD TEST: caught mistakes in our code during local work (12.2026).
// Opening the panel against a fake GitHub: what may be reused, what must be read again and what may never be retried.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { generateKeyPair, exportPKCS8 } from 'jose';
import { readSnapshot } from '../server/snapshot.mjs';
import { createModel, updateRule } from '../src/policy.mjs';

registerHooks({ resolve: (specifier, context, next) => specifier === 'cloudflare:workers'
  ? { url: 'data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}', shortCircuit: true }
  : next(specifier, context) });
const { RulesWorkspace } = await import('../worker/workspace.mjs');
const { GitHubRepository } = await import('../worker/github.mjs');

const { documents } = await readSnapshot();
const key = await exportPKCS8((await generateKeyPair('RS256', { extractable: true })).privateKey);
const actor = 'director@example.test';
const [A, B] = ['a'.repeat(40), 'b'.repeat(40)];
const ENV = { ACCESS_EMAILS: actor, GITHUB_APP_ID: '1', GITHUB_INSTALLATION_ID: '2', GITHUB_APP_PRIVATE_KEY: key,
  PANEL_PREVIEW_KEY: 'configured', SCRAPER_SCHEDULE_ENABLED: 'true' };
const RECEIPT = 'rules-panel-publication.json';
const turn = () => new Promise(resolve => setImmediate(resolve));

function storage() {
  const values = new Map(); let queue = Promise.resolve();
  const db = { get: async name => structuredClone(values.get(name)), delete: async name => values.delete(name),
    put: async (name, value) => { for (const [k, v] of Object.entries(typeof name === 'object' ? name : { [name]: value })) values.set(k, structuredClone(v)); },
    list: async ({ prefix, limit }) => new Map([...values].filter(([k]) => k.startsWith(prefix)).sort().slice(0, limit)) };
  return { ...db, values, transaction: task => { const result = queue.then(() => task(db)); queue = result.catch(() => {}); return result; } };
}

function setup(t, { guards = 4 } = {}) {
  const github = { head: A, accepted: new Set(), issued: 0, life: 3600e3, calls: [], done: [], faults: [], hold: null, waiting: 0, peak: 0,
    files: { 'pricing-rules.config.example.json': documents.pricing, 'excel-rate-update.config.example.json': documents.excel, 'locations.config.json': documents.locations,
      'input/baseline-manifest.json': { source_filename: 'base.xlsx', approved_at: '2026-12-01', workbook_sha256: 'c'.repeat(64) },
      [RECEIPT]: { draftRevision: 'draft', approvalId: 'approval', approvedAt: '2026-12-01', policyHash: 'x' } },
    commits: [{ sha: 'd'.repeat(40) }],
    manifest: { run_id: '500', generated_at: '2026-12-25T08:00:00Z', source_started_at: '2026-12-25T05:00:00Z', git_sha: A, status: 'success',
      baseline: { workbook_sha256: 'c'.repeat(64) }, excel_change_statistics: { increase_count: 1, decrease_count: 2 } } };
  // Newest first: short guard runs, then the scrape of three hours, then older runs.
  const run = (id, seconds) => ({ id, status: 'completed', conclusion: 'success', run_started_at: '2026-12-25T05:00:00Z', created_at: '2026-12-25T05:00:00Z',
    updated_at: new Date(Date.parse('2026-12-25T05:00:00Z') + seconds * 1000).toISOString() });
  github.runs = [...Array.from({ length: guards }, (_, index) => run(600 - index, 20)), run(500, 10800), run(499, 20), run(498, 20), run(497, 10800)];
  const file = value => ({ type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(value)).toString('base64') });
  const answer = (url, method, body) => {
    if (url.hostname === 'prejsik.github.io') return github.manifest;
    const path = url.pathname.replace('/repos/prejsik/discovercars-tool', '');
    if (path.startsWith('/contents/')) return file({ ...github.files[path.slice(10)], ...(url.searchParams.get('ref') === B ? { marker: B } : {}) });
    if (path === '/git/ref/heads/main') return { object: { sha: github.head } };
    if (path === '/commits') return github.commits;
    if (path.endsWith('/discovercars-daily.yml/runs')) return { workflow_runs: github.runs };
    if (path.endsWith('/jobs')) return { jobs: [{ name: 'Freeze scope and collection plan', conclusion: /\/(500|497)\//.test(path) ? 'success' : 'skipped' }] };
    if (method === 'GET' && path.startsWith('/git/commits/')) return { tree: { sha: 'tree' } };
    if (path === '/git/trees') return { sha: 'new-tree' };
    if (path === '/git/commits') return { sha: B };
    if (path === '/git/refs/heads/main') { if (github.moved) return Response.json({}, { status: 422 }); github.head = body.sha; return {}; }
    if (path.endsWith('/dispatches')) return new Response(null, { status: 204 });
    throw new Error(`Unexpected call ${method} ${url}`);
  };
  t.mock.method(globalThis, 'fetch', async (input, { method = 'GET', headers = {}, body } = {}) => {
    const url = new URL(input), call = `${method} ${url.hostname}${url.pathname}${url.search}`;
    github.calls.push(call);
    github.peak = Math.max(github.peak, ++github.waiting);
    await turn(); await github.hold?.(call);
    github.waiting--;
    const fault = github.faults.find(item => item.times > 0 && call.includes(item.match));
    if (fault) {
      fault.times--;
      if (fault.status) return new Response(fault.status === 204 ? null : '{}', { status: fault.status });
      return new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('{"half":')); }, pull(stream) { stream.error(new TypeError('Network connection lost.')); } }));
    }
    if (url.pathname.endsWith('/access_tokens')) {
      const token = `token-${++github.issued}`; if (!github.rejectAll) github.accepted.add(token);
      return Response.json({ token, ...(github.life === null ? {} : { expires_at: new Date(Date.now() + github.life).toISOString() }) });
    }
    if (url.hostname === 'api.github.com' && !github.accepted.has(headers.Authorization?.slice(7))) return new Response('{"message":"Bad credentials"}', { status: 401 });
    github.done.push(call);
    const value = answer(url, method, body && JSON.parse(body));
    return value instanceof Response ? value : Response.json(value);
  });
  const db = storage(), panel = new RulesWorkspace({ storage: db }, ENV);
  return { github, db, panel, count: match => github.calls.filter(call => call.includes(match)).length,
    open: async () => { github.calls.length = 0; github.done.length = 0; return panel.handle('workspace', {}, actor); },
    // The published results are kept in storage for 60 s; forget them to force a full read.
    forget: () => db.values.delete('operational-status') };
}
const stable = result => JSON.parse(JSON.stringify(result, (name, value) => ['loadedAt', 'checkedAt'].includes(name) ? undefined : value));
const draftInput = (body, amount) => ({ model: updateRule(createModel(body.snapshot.documents), 'location:city', { amount }), reason: 'Test change', expectedRevision: null,
  sourceRevision: body.snapshot.source.revision, sourceHash: body.snapshot.source.policyHash });

test('a token is reused between operations and renewed ten minutes before it expires', async t => {
  const { github, open, forget, count } = setup(t);
  const first = await open(); assert.equal(first.status, 200); assert.equal(count('access_tokens'), 1);
  forget(); assert.deepEqual(stable(await open()), stable(first)); assert.equal(count('access_tokens'), 0);
  for (const life of [9 * 60000, null]) { // almost expired, or without a stated end: valid only for the operation that asked for it
    const next = setup(t); next.github.life = life;
    for (let i = 0; i < 2; i++) { next.forget(); assert.equal((await next.open()).status, 200); assert.equal(next.count('access_tokens'), 1); }
  }
  assert.equal(github.issued, 1);
});

test('a revoked token is replaced once for all parallel reads and the user sees no error', async t => {
  const { github, open, forget, count } = setup(t);
  const first = await open(); github.accepted.clear(); forget();
  assert.deepEqual(stable(await open()), stable(first));
  assert.equal(count('access_tokens'), 1);
  for (const call of new Set(github.calls)) assert.ok(github.calls.filter(item => item === call).length <= 2, call);
});

test('a revoked token during publication executes every write exactly once', async t => {
  const { github, panel, open } = setup(t);
  await open(); github.accepted.clear(); github.done.length = 0;
  const repository = new GitHubRepository(ENV, { session: panel.session });
  await repository.publish({ draft: { revision: 'draft', sourceRevision: A, model: documents }, approvedAt: '2026-12-25', approvalId: 'x' });
  for (const write of ['POST api.github.com/repos/prejsik/discovercars-tool/git/trees', 'POST api.github.com/repos/prejsik/discovercars-tool/git/commits', 'PATCH api.github.com/repos/prejsik/discovercars-tool/git/refs/heads/main'])
    assert.equal(github.done.filter(call => call === write).length, 1, write);
  // The rejection may also come in the middle, at the write itself.
  github.head = A; github.done.length = 0;
  const second = new GitHubRepository(ENV, { session: panel.session }); github.faults.push({ match: 'PATCH', status: 401, times: 1 });
  await second.publish({ draft: { revision: 'draft', sourceRevision: A, model: documents }, approvedAt: '2026-12-25', approvalId: 'x' });
  assert.equal(github.done.filter(call => call.startsWith('PATCH')).length, 1);
});

test('GitHub rejecting every token ends with an error after one renewal, without a loop, and later recovers', async t => {
  const { github, panel, open, count } = setup(t);
  const first = await open(); github.accepted.clear(); github.rejectAll = true;
  const failed = await open();
  assert.equal(failed.status, 502); assert.match(failed.body.error, /HTTP 401/);
  assert.equal(count('access_tokens'), 1); assert.equal(count('/git/ref/heads/main'), 2);
  assert.equal(panel.session.token, null, 'A rejected token is never offered to the next operation');
  github.rejectAll = false; assert.deepEqual(stable(await open()), stable(first));
});

test('main moving between two requests is visible at once, with its own documents and history', async t => {
  const { github, open, count } = setup(t);
  assert.equal((await open()).body.snapshot.source.revision, A);
  github.head = B; github.commits = [{ sha: 'e'.repeat(40) }];
  const { body } = await open();
  assert.equal(body.snapshot.source.revision, B); assert.equal(body.snapshot.documents.pricing.marker, B);
  assert.equal(body.publication.revision, 'e'.repeat(40)); assert.equal(body.publication.currentRevision, B);
  assert.equal(count('/git/ref/heads/main'), 1);
});

test('a write based on the previous commit is refused although that commit is still in memory', async t => {
  const { github, panel, open } = setup(t);
  const { body } = await open(); github.head = B; github.done.length = 0;
  assert.equal((await panel.handle('draft', draftInput(body, 65), actor)).status, 409);
  assert.ok(github.done.every(call => call.startsWith('GET')));
  // main moves after the check: GitHub itself refuses the fast-forward and the panel reports the conflict.
  github.moved = true;
  await assert.rejects(new GitHubRepository(ENV, { session: panel.session }).publish({ draft: { revision: 'draft', sourceRevision: B, model: documents }, approvedAt: '2026-12-25', approvalId: 'x' }), error => error.status === 409);
});

test('no failed, half-read or missing answer survives to the next request', async t => {
  t.mock.method(console, 'error', () => {});
  const clean = stable(await setup(t).open());
  for (const match of ['access_tokens', '/git/ref/heads/main', 'contents/pricing-rules', 'contents/excel-rate', 'contents/locations', 'contents/input/baseline-manifest', `contents/${RECEIPT}`, '/commits?']) {
    for (const status of [undefined, 404, 500]) { // undefined: the connection drops in the middle of the body
      const { github, open } = setup(t); github.faults.push({ match, status, times: 1 });
      const hurt = await open();
      if (match.includes(RECEIPT) && status === 404) assert.equal(hurt.body.publication, null); else assert.ok(hurt.status >= 500, `${match} ${status}`);
      assert.deepEqual(stable(await open()), clean, `recovery after ${match} ${status ?? 'drop'}`);
    }
  }
  const { github, open } = setup(t); const { commits } = github; github.commits = [];
  assert.equal((await open()).status, 502); github.commits = commits; assert.deepEqual(stable(await open()), clean);
});

test('an empty answer in place of a document is not kept for the next request', async t => {
  t.mock.method(console, 'error', () => {});
  const clean = stable(await setup(t).open());
  for (const match of ['contents/pricing-rules', 'contents/input/baseline-manifest']) {
    const { github, open } = setup(t); github.faults.push({ match, status: 204, times: 1 });
    assert.notDeepEqual(stable(await open()), clean, match);
    assert.deepEqual(stable(await open()), clean, `recovery after an empty ${match}`);
  }
});

test('results that pass 60 seconds while the configuration is being read are read again', async t => {
  const { github, db, open, count } = setup(t); await open();
  const kept = db.values.get('operational-status'); kept.checkedAt = new Date(Date.now() - 59800).toISOString();
  github.hold = call => call.includes('/git/ref/heads/main') ? new Promise(resolve => setTimeout(resolve, 400)) : null;
  const { status } = (await open()).body;
  assert.ok(Date.now() - Date.parse(status.checkedAt) < 30000); assert.equal(count('/discovercars-daily.yml/runs'), 1);
});

test('an unreadable run list is a warning as before; a problem with a run behind the real scrape is not', async t => {
  const one = setup(t); one.github.faults.push({ match: '/runs/599/jobs', status: 500, times: 1 });
  assert.deepEqual((await one.open()).body.status.warnings, ['Nie mozna odczytac stanu uruchomien.']);
  one.forget(); assert.deepEqual((await one.open()).body.status.warnings, []);
  const two = setup(t, { guards: 2 }); two.github.runs[0].updated_at = two.github.runs[2].updated_at; // looks long, still a guard run
  two.github.runs[1].id = 497; two.github.faults.push({ match: '/runs/500/jobs', status: 500, times: 1 }); // short, but a real scrape
  const { status } = (await two.open()).body;
  assert.equal(status.executions.latestScrape.runId, '497'); assert.deepEqual(status.warnings, []);
});

test('callers cannot change what later operations read', async t => {
  const { panel, open } = setup(t); const first = await open(), expected = stable(first);
  const spoil = value => { value.snapshot.documents.pricing = 'changed'; value.snapshot.documents.locations.locations.length = 0; value.publication.draftRevision = 'changed'; };
  spoil(first.body); const second = await open(); assert.deepEqual(stable(second), expected);
  spoil(second.body); assert.deepEqual(stable(await open()), expected);
  const [one, two] = [1, 2].map(() => new GitHubRepository(ENV, { session: panel.session }));
  (await one.snapshot()).documents.locations.locations.length = 0;
  assert.deepEqual((await two.snapshot()).documents, documents);
});

const event = title => ({ title, notes: '', kind: 'event', start: '2026-12-28', end: '2026-12-29', zones: ['*'] });
test('the calendar does not wait for GitHub, and shows a save as a whole: before or after', async t => {
  const { github, panel, open } = setup(t); let release; const gate = new Promise(resolve => { release = resolve; });
  github.hold = () => gate; const opening = panel.handle('workspace', {}, actor);
  assert.deepEqual((await panel.handle('events', {}, actor)).body.items, []); // GitHub has not answered anything yet
  assert.equal((await panel.handle('events', {}, 'outsider@example.test')).status, 403);
  github.hold = null; release(); assert.equal((await opening).status, 200);
  let revision = null;
  for (let round = 1; round <= 5; round++) {
    let saved = false; const seen = [];
    const save = panel.handle('eventSave', { expectedRevision: revision, event: event(`Event ${round}`) }, actor).then(result => { saved = true; return result; });
    while (!saved) { seen.push((await panel.handle('events', {}, actor)).body); await turn(); }
    const { body } = await save;
    for (const state of seen) {
      assert.ok([revision, body.revision].includes(state.revision)); assert.equal(state.items.length, state.revision === revision ? round - 1 : round); assert.equal(state.audit.length, state.items.length);
    }
    assert.deepEqual((await panel.handle('events', {}, actor)).body, body, 'A read after a finished save sees the save');
    revision = body.revision;
  }
  assert.equal((await open()).status, 200);
});

test('two directors saving at once stay serialized: one save, one conflict', async t => {
  const { db, panel, open } = setup(t); const { body } = await open(); const order = [];
  const track = (name, task) => task.then(result => { order.push(name); return result; });
  const [one, two, read] = await Promise.all([track('one', panel.handle('eventSave', { expectedRevision: null, event: event('One') }, actor)),
    track('two', panel.handle('eventSave', { expectedRevision: null, event: event('Two') }, actor)), panel.handle('events', {}, actor)]);
  assert.deepEqual([one.status, two.status, read.status], [200, 409, 200]); assert.deepEqual(order, ['one', 'two']);
  assert.deepEqual((await panel.handle('events', {}, actor)).body.items.map(item => item.title), ['One']);
  const drafts = await Promise.all([65, 66].map(amount => panel.handle('draft', draftInput(body, amount), actor)));
  assert.deepEqual(drafts.map(result => result.status), [200, 409]);
  assert.equal(db.values.get('draft').revision, drafts[0].body.draft.revision);
});

test('never more than six calls wait at once, and the 20 s limit of a call starts when it is sent', async t => {
  let latest; t.mock.method(AbortSignal, 'timeout', limit => { assert.equal(limit, 20000); return latest = new AbortController().signal; });
  const { github, open } = setup(t), answer = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, init) => { assert.equal(init.signal, latest, 'A limit created earlier would also count the time spent in the queue'); return answer(url, init); });
  github.hold = async () => { for (let i = 0; i < 20; i++) await turn(); };
  assert.equal((await open()).status, 200); assert.equal(github.peak, 6); assert.equal(github.calls.length, 16);
});

test('with short guard runs before the last real scrape, opening the panel makes no more GitHub calls than reading one by one', async t => {
  for (const guards of [0, 1, 4]) {
    const { open, forget, github, count } = setup(t, { guards });
    await open(); // token, commit, 4 documents, receipt, history, 2 manifests, run list, then one job list per run up to the real scrape
    assert.equal(github.calls.length, 11 + guards + 1); assert.equal(new Set(github.calls).size, github.calls.length);
    await open(); assert.deepEqual(github.calls, ['GET api.github.com/repos/prejsik/discovercars-tool/git/ref/heads/main']);
    forget(); await open(); assert.equal(github.calls.length, 4 + guards + 1); assert.equal(count('/contents/'), 0);
  }
});

test('the scheduler keeps its own token and never repeats a rejected dispatch', async t => {
  const { github, db, panel, open } = setup(t); await open(); const now = '2026-10-21T07:37:00Z';
  github.runs = []; github.calls.length = 0; github.faults.push({ match: '/dispatches', status: 401, times: 1 });
  assert.equal((await panel.scheduleTick(now)).action, 'unconfirmed');
  assert.deepEqual(github.calls.map(call => call.split(' ')[0]), ['POST', 'GET', 'POST'], 'own token, run list, one dispatch');
  assert.equal(db.values.get('scraper-schedule:day').attempts, 1);
  assert.equal((await panel.scheduleTick('2026-10-21T07:38:00Z')).action, 'unconfirmed');
  assert.equal(github.calls.filter(call => call.includes('/dispatches')).length, 1);
});
