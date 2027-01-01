const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const YAML = require('yaml');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);
const { publicationDecision } = require('../src/publicationPolicy');
const { buildTelegramSummary } = require('../src/telegramSummary');

const candidate = { status: 'success', source_started_at: '2026-10-01T07:00:00Z', generated_at: '2026-10-01T12:00:00Z' };
assert.equal(publicationDecision(candidate, null).promote, true);
assert.equal(publicationDecision(candidate, { source_started_at: '2026-10-01T08:00:00Z' }).promote, false);
assert.equal(publicationDecision(candidate, { source_started_at: '2026-10-01T06:00:00Z', generated_at: '2026-10-01T13:00:00Z' }).promote, true);
assert.equal(publicationDecision(candidate, { generated_at: '2026-10-01T08:00:00Z' }).promote, false);
assert.equal(publicationDecision(candidate, candidate).promote, true);
assert.throws(() => publicationDecision({}, null), /timestamp/);
assert.throws(() => publicationDecision(candidate, {}), /timestamp/);

const root = path.join(__dirname, '..');
const workflow = fs.readFileSync(path.join(root, '.github/workflows/discovercars-daily.yml'), 'utf8').replaceAll('\r\n', '\n');
const ci = fs.readFileSync(path.join(root, '.github/workflows/discovercars-ci.yml'), 'utf8');
const job = (name) => workflow.split(`\n  ${name}:\n`)[1]?.split(/\n  [a-z][a-z_-]*:\n/)[0] || '';
const pipeline = YAML.parse(workflow);
assert.deepEqual(Object.keys(pipeline.jobs), ['gate', 'prepare', 'collect', 'scrape', 'verify', 'assemble', 'publish']);
assert.equal(pipeline.env.SCHEDULE_ROLLING_DAYS, '45');
assert.equal(pipeline.jobs.prepare.needs, 'gate');
assert.equal(pipeline.jobs.collect.needs, 'prepare');
assert.equal(pipeline.jobs.collect.strategy['max-parallel'], 4);
assert.match(pipeline.jobs.prepare.steps.find(step => step.id === 'collection-plan').run, /--shard-count=4 /);
assert.equal(pipeline.jobs.collect.strategy['fail-fast'], false);
assert.deepEqual(pipeline.jobs.scrape.needs, ['gate', 'prepare', 'collect']);
assert.match(pipeline.jobs.scrape.if, /always\(\)/);
assert.doesNotMatch(pipeline.jobs.scrape.if, /needs.prepare.result == 'success'/);
assert.equal(pipeline.jobs.collect.steps.find(step => step.name === 'Run scraper')['continue-on-error'], true);
assert.equal(pipeline.jobs.collect.steps.find(step => step.name === 'Upload collection checkpoint').if, 'always()');
assert.match(pipeline.jobs.collect.steps.find(step => step.name === 'Preserve collection failure for job retry').if, /steps.collection.outcome == 'failure'/);
assert.equal(pipeline.jobs.prepare.steps.find(step => step.name === 'Restore immutable collection plan for retry').if, 'github.run_attempt > 1');
assert.match(pipeline.jobs.prepare.steps.find(step => step.name === 'Freeze requested scrape scope').run, /-f output\/collection-plan.json && -f output\/scrape-scope.json/);
assert.equal(pipeline.jobs.scrape.steps.find(step => step.name === 'Download collection plan')['continue-on-error'], true);
assert.doesNotMatch(pipeline.jobs.scrape.steps.find(step => step.name === 'Upload scraper checkpoint').with.path, /^output\s*$|raw-shards/);
assert.match(pipeline.jobs.scrape.steps.find(step => step.name === 'Upload scraper checkpoint').with.path, /output\/previous-full-final-pricing-recommendations.json/);
assert.equal(pipeline.jobs.verify.strategy['max-parallel'], 6);
assert.deepEqual(pipeline.jobs.assemble.needs, ['scrape', 'verify']);
assert.deepEqual(pipeline.jobs.publish.needs, ['scrape', 'assemble']);
assert.equal(pipeline.jobs.publish.concurrency.group, 'discovercars-pages-site');
const publishSteps = pipeline.jobs.publish.steps;
const telegramStep = publishSteps.find(step => step.name === 'Notify Telegram');
assert.equal((telegramStep.run.match(/\/sendMessage"/g) ?? []).length, 1);
const firstPublication = publishSteps.find(step => step.id === 'pages-first');
const retryPublication = publishSteps.find(step => step.id === 'pages-retry');
assert.ok(firstPublication && retryPublication, 'the publish job must have a bounded automatic retry');
assert.equal(firstPublication['continue-on-error'], true);
assert.equal(retryPublication.uses, firstPublication.uses);
assert.notEqual(firstPublication.with.attempt, retryPublication.with.attempt);
assert.match(retryPublication.if, /steps\.pages-first\.outcome == 'failure'/);
assert.ok(publishSteps.indexOf(retryPublication) < publishSteps.findIndex(step => step.name === 'Notify Telegram'));
const publicationSource = fs.readFileSync(path.join(root, firstPublication.uses, 'action.yml'), 'utf8');
const publicationAction = YAML.parse(publicationSource);
assert.equal(publicationAction.runs.using, 'composite');
for (const name of fs.readdirSync(path.join(root, '.github/workflows')).filter(name => /\.ya?ml$/.test(name))) {
  const definition = YAML.parse(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8'));
  if (!/^(discovercars-|rules-panel-preview\.)/.test(name)) continue;
  for (const [jobName, jobDefinition] of Object.entries(definition.jobs)) {
    if (!jobDefinition.steps?.some(step => /\bplaywright\s+install\b/.test(step.run || ''))) continue;
    assert.equal(jobDefinition['runs-on'], 'ubuntu-24.04',
      `${name}/${jobName} must pin a runner OS supported by the locked Playwright version`);
  }
}
const bash = process.platform === 'win32'
  ? [process.env.GIT_BASH_PATH, path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', 'Git/bin/bash.exe')]
    .find(value => value && fs.existsSync(value))
  : 'bash';
assert(bash, 'Git Bash is required to check workflow shell scripts');
for (const [name, definition] of [...Object.entries(pipeline.jobs), ['publication action', publicationAction.runs]]) {
  const needs = [definition.needs || []].flat();
  const ids = definition.steps.map(step => step.id).filter(Boolean);
  const inspected = name === 'publication action'
    ? JSON.stringify({ runs: definition, outputs: publicationAction.outputs })
    : JSON.stringify(definition);
  for (const expression of inspected.match(/\$\{\{.*?\}\}/g) || []) {
    for (const match of expression.matchAll(/needs\.([\w-]+)\./g)) {
      assert(needs.includes(match[1]), `${name} references undeclared dependency ${match[1]}`);
    }
    for (const match of expression.matchAll(/steps\.([\w-]+)\./g)) {
      assert(ids.includes(match[1]), `${name} references unknown step ${match[1]}`);
    }
  }
  for (const step of definition.steps.filter(step => step.run)) {
    const script = step.run.replace(/\$\{\{[\s\S]*?\}\}/g, 'test-value');
    const result = spawnSync(bash, ['-n'], { input: script, encoding: 'utf8' });
    assert.equal(result.status, 0, `${name}/${step.name}: ${result.stderr}`);
  }
}
assert.doesNotMatch(workflow.split('\njobs:')[0], /\n  push:/);
assert.doesNotMatch(workflow.split('\njobs:')[0], /\nconcurrency:/);
assert.match(ci, /\n  push:/);
assert.match(ci, /npm run test:all/);
assert.doesNotMatch(ci, /TELEGRAM|deploy-pages|pages: write/);
assert.match(job('gate'), /group: discovercars-schedule-claim/);
assert.match(job('prepare'), /node src\/scrapeScope\.js/);
assert.match(job('prepare'), /src\/scrapeShards.js plan/);
assert.match(job('collect'), /src\/scrapeShards.js run/);
assert.match(job('collect'), /--restore-dir=/);
assert.doesNotMatch(job('collect'), /--reset-state/);
assert.match(job('scrape'), /src\/scrapeShards.js merge/);
assert.match(job('scrape'), /--scope=output\/scrape-scope.json/);
assert.match(job('scrape'), /--workload=output\/recommendation-workload.json/);
assert.match(job('verify'), /fail-fast: false/);
assert.match(job('verify'), /fromJSON\(needs.scrape.outputs.shard_matrix/);
assert.match(job('verify'), /--checkpoint=/);
assert.doesNotMatch(job('verify'), /deploy-pages/);
assert.match(job('assemble'), /recommendationDomShards.js merge/);
assert.match(job('assemble'), /--scope=output\/scrape-scope.json/);
assert.doesNotMatch(job('assemble'), /concurrency:|deploy-pages/);
assert.doesNotMatch(job('publish') + publicationSource, /verifyActiveRecommendationsDom.js|tools\/update_excel_rates.py|src\/scrapeShards.js/);
assert.doesNotMatch(job('assemble') + job('publish'), /quality\.outputs\.status \|\| needs\.scrape\.outputs\.scrape_quality_status/);
assert.match(publicationSource, /--validate-only=pages/);

function workflowValue(value, context) {
  const evaluate = expression => Function('github', 'steps', 'needs', 'inputs', 'success', 'always', 'failure', 'cancelled', `return (${expression.replace(/steps\.([\w-]+)/g, 'steps["$1"]')});`)(
    context.github, context.steps, context.needs, context.inputs, () => !context.failed, () => true, () => Boolean(context.failed), () => false
  );
  if (typeof value !== 'string') return value;
  const expression = value.match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/);
  if (expression) return evaluate(expression[1]);
  return value.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_, inner) => String(evaluate(inner)));
}

function stepRuns(step, context) {
  const condition = step.if || 'true';
  const hasStatusCheck = /\b(?:always|success|failure|cancelled)\s*\(/.test(condition);
  return (hasStatusCheck || !context.failed) && workflowValue(`\${{ ${condition} }}`, context);
}

function simulatePublication({
  runAttempt = '1',
  artifacts = [],
  failures = {},
  deployDurationSeconds = {},
  leakedPageUrlOnFailure = false,
  pagesEnabled = true,
  bundleReady = true
} = {}) {
  const context = {
    github: { run_id: '456', run_attempt: runAttempt },
    steps: { bundle: { outcome: bundleReady ? 'success' : 'failure' } },
    needs: { scrape: { outputs: { should_run: 'true', pages_enabled: String(pagesEnabled),
      scrape_quality_status: 'success', schedule_key: 'night-2026-10-01' } },
      assemble: { outputs: { quality_status: 'success', excel_artifact_url: 'https://example.test/excel' } } },
    failed: false
  };
  const snapshots = new Map(artifacts.map(name => [name, name]));
  const attempts = [];
  const uploads = [];
  const deployed = [];
  const deployAttempts = [];
  const retrySleeps = [];
  const messages = [];
  const responses = (attempt) => ({
    run_report_url: `https://example.test/public/report?${attempt}`,
    excel_url: `https://example.test/public/import?${attempt}`
  });
  const manifest = { run_id: '456', excel_files: { 'rates-import-ready.xlsx': 'a'.repeat(64) } };
  let recorded = false;
  let publishedPageUrl = '';
  const actionPageUrls = {};
  for (const step of publishSteps) {
    if (step === firstPublication || step === retryPublication) {
      let outcome = 'skipped';
      const attempt = step.with.attempt;
      const attemptFailures = new Set([failures[attempt] || []].flat());
      const local = { ...context, inputs: { attempt }, steps: {}, failed: false };
      if (stepRuns(step, context)) {
        attempts.push(attempt);
        for (const inner of publicationAction.runs.steps) {
          let result = 'skipped';
          const stepOutputs = {};
          if (stepRuns(inner, local)) {
            result = inner.id && attemptFailures.has(inner.id) ? 'failure' : 'success';
            if (inner.id === 'pages-upload') {
              const name = workflowValue(inner.with.name, local);
              if (snapshots.has(name)) result = 'failure';
              if (result === 'success') {
                snapshots.set(name, name);
                uploads.push(name);
              }
            } else if (inner.id === 'pages-deploy-timer') {
              stepOutputs.started_at = '1000';
            } else if (inner.uses?.startsWith('actions/deploy-pages')) {
              const name = workflowValue(inner.with.artifact_name, local);
              assert.ok(snapshots.has(name), 'cannot deploy an artifact not uploaded by this snapshot');
              deployAttempts.push({ attempt, id: inner.id, name, result });
              if (result === 'success') {
                deployed.push(name);
                stepOutputs.page_url = `https://example.test/site/?${attempt}&step=${inner.id}`;
              } else if (leakedPageUrlOnFailure && inner.id === 'pages-deployment') {
                stepOutputs.page_url = `https://example.test/stale/?${attempt}`;
              }
            } else if (inner.id === 'pages-deploy-retry-gate') {
              const elapsed = deployDurationSeconds[attempt] ?? 5;
              if (elapsed >= 0 && elapsed < 90) {
                retrySleeps.push({ attempt, seconds: 15 });
                stepOutputs.should_retry = 'true';
              } else {
                stepOutputs.should_retry = 'false';
              }
            } else if (inner.run?.trim() === 'exit 1') {
              result = 'failure';
            }
            if (result === 'failure' && inner['continue-on-error'] !== true) local.failed = true;
          }
          if (inner.id) local.steps[inner.id] = { outcome: result, outputs: stepOutputs };
        }
        outcome = local.failed ? 'failure' : 'success';
      }
      // The preparation can emit URLs even if deploy later fails.
      const pageUrlOutput = local.steps['pages-site']?.outcome === 'success'
        ? workflowValue(publicationAction.outputs.page_url.value, local) || ''
        : '';
      actionPageUrls[step.id] = pageUrlOutput;
      context.steps[step.id] = {
        outcome,
        outputs: local.steps['pages-site']?.outcome === 'success'
          ? { ...responses(attempt), page_url: pageUrlOutput }
          : {}
      };
      if (outcome === 'failure' && step['continue-on-error'] !== true) context.failed = true;
    }
    if (step.name === 'Notify Telegram' && stepRuns(step, context)) {
      const env = { GITHUB_RUN_ID: '456', QUALITY_STATUS: 'success', ARTIFACT_URL: 'https://example.test/results', EXCEL_ARTIFACT_URL: 'https://example.test/excel' };
      for (const key of ['PAGES_PUBLICATION_FAILED', 'PAGE_URL', 'PAGES_EXCEL_URL']) {
        env[key] = String(workflowValue(step.env[key], context));
      }
      messages.push(buildTelegramSummary({ env, manifest, reportAvailable: true, excelAvailable: true }));
    }
    if (step.name === 'Record published scheduled report') recorded = stepRuns(step, context);
  }
  publishedPageUrl = String(workflowValue(pipeline.jobs.publish.environment.url, context) || '');
  assert.equal(messages.length, 1, 'send one notification after the publication attempts');
  return {
    artifacts: [...snapshots.keys()],
    attempts,
    uploads,
    deployed,
    deployAttempts,
    retrySleeps,
    actionPageUrls,
    pageUrl: publishedPageUrl,
    failed: context.failed,
    message: messages[0],
    recorded
  };
}

const first = simulatePublication();
assert.deepEqual(first.attempts, ['1']);
assert.deepEqual(first.uploads, ['github-pages-456-1-1']);
assert.deepEqual(first.deployed, ['github-pages-456-1-1']);
assert.equal(first.pageUrl, 'https://example.test/site/?1&step=pages-deployment');
assert.equal(first.recorded, true);
assert.match(first.message, /^DiscoverCars\n/);

// (a) Early failure (<90s) in attempt 1: fast deploy-only retry without restaging/re-upload, page_url from retry.
{
  const fastRecovered = simulatePublication({
    failures: { '1': 'pages-deployment' },
    deployDurationSeconds: { '1': 5 },
    leakedPageUrlOnFailure: true
  });
  assert.deepEqual(fastRecovered.attempts, ['1']);
  assert.deepEqual(fastRecovered.uploads, ['github-pages-456-1-1']);
  assert.deepEqual(fastRecovered.deployed, ['github-pages-456-1-1']);
  assert.deepEqual(fastRecovered.retrySleeps, [{ attempt: '1', seconds: 15 }]);
  assert.deepEqual(fastRecovered.deployAttempts.map(entry => [entry.attempt, entry.id, entry.name, entry.result]), [
    ['1', 'pages-deployment', 'github-pages-456-1-1', 'failure'],
    ['1', 'pages-deployment-retry', 'github-pages-456-1-1', 'success']
  ]);
  assert.equal(fastRecovered.actionPageUrls['pages-first'], 'https://example.test/site/?1&step=pages-deployment-retry');
  assert.equal(fastRecovered.pageUrl, 'https://example.test/site/?1&step=pages-deployment-retry');
  assert.equal(fastRecovered.failed, false);
  assert.equal(fastRecovered.recorded, true);
  assert.match(fastRecovered.message, /^DiscoverCars\n/);
  assert.match(fastRecovered.message, /^Import \(XLSX, najnowszy opublikowany plik\): https:\/\/example\.test\/public\/import\?1$/m);
  console.log('PASS early deploy failure in attempt 1 recovers via deploy-only retry without restaging');
}

// (b) Long failure (>=90s) in attempt 1: fast retry skipped, failure propagated to outer attempt 2; max 2 deploys on double failure.
{
  const recoveredOuter = simulatePublication({
    failures: { '1': 'pages-deployment' },
    deployDurationSeconds: { '1': 120 },
    leakedPageUrlOnFailure: true
  });
  assert.deepEqual(recoveredOuter.attempts, ['1', '2']);
  assert.deepEqual(recoveredOuter.retrySleeps, []);
  assert.deepEqual(recoveredOuter.deployAttempts.map(entry => [entry.attempt, entry.id, entry.result]), [
    ['1', 'pages-deployment', 'failure'],
    ['2', 'pages-deployment', 'success']
  ]);
  assert.equal(recoveredOuter.actionPageUrls['pages-first'], '', 'failed pages-deployment must not leak page_url');
  assert.equal(recoveredOuter.pageUrl, 'https://example.test/site/?2&step=pages-deployment');
  assert.equal(recoveredOuter.failed, false);
  assert.equal(recoveredOuter.recorded, true);

  const doubleLongFailure = simulatePublication({
    failures: { '1': 'pages-deployment', '2': 'pages-deployment' },
    deployDurationSeconds: { '1': 600, '2': 600 },
    leakedPageUrlOnFailure: true
  });
  assert.deepEqual(doubleLongFailure.attempts, ['1', '2']);
  assert.deepEqual(doubleLongFailure.retrySleeps, []);
  assert.equal(doubleLongFailure.deployAttempts.length, 2, 'double long outage must run at most 2 deploys, never 4');
  assert.deepEqual(doubleLongFailure.deployed, []);
  assert.equal(doubleLongFailure.actionPageUrls['pages-first'], '');
  assert.equal(doubleLongFailure.actionPageUrls['pages-retry'], '');
  assert.equal(doubleLongFailure.pageUrl, '');
  assert.equal(doubleLongFailure.failed, true);
  assert.equal(doubleLongFailure.recorded, false);
  assert.match(doubleLongFailure.message, /^DiscoverCars \| Import gotowy, panel jeszcze nieodświeżony\n/);
  console.log('PASS long deploy failure (>=90s) skips immediate retry, propagates failure, and caps deploys at 2');
}

// (c) Attempt 2 never runs inner deploy-only retry; failure propagates cleanly and total deploys stay <= 3.
{
  const exhaustedWithEarlyFirst = simulatePublication({
    failures: { '1': ['pages-deployment', 'pages-deployment-retry'], '2': 'pages-deployment' },
    deployDurationSeconds: { '1': 3, '2': 3 },
    leakedPageUrlOnFailure: true
  });
  assert.deepEqual(exhaustedWithEarlyFirst.attempts, ['1', '2']);
  assert.deepEqual(exhaustedWithEarlyFirst.retrySleeps, [{ attempt: '1', seconds: 15 }]);
  assert.deepEqual(exhaustedWithEarlyFirst.deployAttempts.map(entry => [entry.attempt, entry.id, entry.result]), [
    ['1', 'pages-deployment', 'failure'],
    ['1', 'pages-deployment-retry', 'failure'],
    ['2', 'pages-deployment', 'failure']
  ]);
  assert.equal(exhaustedWithEarlyFirst.deployAttempts.length, 3, 'attempt 2 must never run an inner retry (max 3 deploys total)');
  assert.equal(exhaustedWithEarlyFirst.actionPageUrls['pages-first'], '');
  assert.equal(exhaustedWithEarlyFirst.actionPageUrls['pages-retry'], '');
  assert.equal(exhaustedWithEarlyFirst.pageUrl, '');
  assert.equal(exhaustedWithEarlyFirst.failed, true);
  assert.equal(exhaustedWithEarlyFirst.recorded, false);
  assert.match(exhaustedWithEarlyFirst.message, /^DiscoverCars \| Import gotowy, panel jeszcze nieodświeżony\n/);
  console.log('PASS attempt 2 skips inner deploy retry, propagates failure, and caps total deploys at 3');
}

// (d) Execute real bash timer and retry-gate scripts from action.yml across boundary durations.
{
  const timerStep = publicationAction.runs.steps.find(step => step.id === 'pages-deploy-timer');
  const gateStep = publicationAction.runs.steps.find(step => step.id === 'pages-deploy-retry-gate');
  assert.ok(timerStep && gateStep, 'deploy timer and retry-gate steps must exist');
  const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discovercars-deploy-gate-'));
  try {
    const timerOut = path.join(gateDir, 'timer-out');
    const timerRun = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
      input: timerStep.run,
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, GITHUB_OUTPUT: timerOut.replaceAll('\\', '/') }
    });
    assert.equal(timerRun.status, 0, timerRun.stderr);
    const startedAt = Number(fs.readFileSync(timerOut, 'utf8').trim().replace(/^started_at=/, ''));
    assert.ok(Number.isInteger(startedAt) && startedAt > 1700000000);

    for (const [label, offset, expectedRetry, expectedSleep] of [
      ['0s elapsed', 0, 'true', '15'],
      ['5s elapsed', 5, 'true', '15'],
      ['89s elapsed', 89, 'true', '15'],
      ['90s boundary', 90, 'false', ''],
      ['600s timeout', 600, 'false', ''],
      ['clock skew (-10s)', -10, 'false', ''],
      ['missing timer', null, 'false', '']
    ]) {
      const gateOut = path.join(gateDir, `gate-${label.replace(/\W+/g, '-')}`);
      const sleepLog = path.join(gateDir, `sleep-${label.replace(/\W+/g, '-')}`);
      const fakeEnvScript = `date() { echo 2000; }\nsleep() { printf '%s' "$1" > "${sleepLog.replaceAll('\\', '/')}"; }\n`;
      const res = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
        input: fakeEnvScript + gateStep.run,
        encoding: 'utf8',
        timeout: 15000,
        env: {
          ...process.env,
          GITHUB_OUTPUT: gateOut.replaceAll('\\', '/'),
          DEPLOY_STARTED_AT: offset === null ? '' : String(2000 - offset)
        }
      });
      assert.equal(res.status, 0, `${label}: ${res.stderr}`);
      const out = fs.readFileSync(gateOut, 'utf8').trim();
      assert.equal(out, `should_retry=${expectedRetry}`, label);
      const slept = fs.existsSync(sleepLog) ? fs.readFileSync(sleepLog, 'utf8') : '';
      assert.equal(slept, expectedSleep, `${label} sleep duration`);
    }
    console.log('PASS real pages-deploy-retry-gate bash script enforces <90s retry window and 15s sleep');
  } finally {
    fs.rmSync(gateDir, { recursive: true, force: true });
  }
}

for (const [label, stageFailure] of [
  ['pages-site', 'pages-site'],
  ['pages-validation', 'pages-validation'],
  ['pages-configure', 'pages-configure'],
  ['pages-upload', 'pages-upload'],
  ['pages-deployment + pages-deployment-retry', ['pages-deployment', 'pages-deployment-retry']]
]) {
  const recovered = simulatePublication({ failures: { '1': stageFailure } });
  assert.deepEqual(recovered.attempts, ['1', '2']);
  assert.deepEqual(recovered.deployed, ['github-pages-456-1-2']);
  assert.equal(recovered.failed, false);
  assert.equal(recovered.recorded, true);
  assert.match(recovered.message, /^DiscoverCars\n/);
  assert.match(recovered.message, /^Import \(XLSX, najnowszy opublikowany plik\): https:\/\/example\.test\/public\/import\?2$/m);

  const exhausted = simulatePublication({ failures: { '1': stageFailure, '2': stageFailure }, runAttempt: '2', artifacts: first.artifacts });
  assert.deepEqual(exhausted.attempts, ['1', '2']);
  assert.deepEqual(exhausted.deployed, []);
  assert.equal(exhausted.pageUrl, '');
  assert.equal(exhausted.failed, true);
  assert.equal(exhausted.recorded, false);
  assert.match(exhausted.message, /^DiscoverCars \| Import gotowy, panel jeszcze nieodświeżony\n/);
  assert.match(exhausted.message, /Import \(ZIP z GitHuba, wymaga logowania\): https:\/\/example\.test\/excel/);
  assert.doesNotMatch(exhausted.message, /example\.test\/public/);
  console.log(`PASS publication retry accepts recovery or warns once after repeated ${label} failure`);
}
const resumed = simulatePublication({ runAttempt: '2', artifacts: first.artifacts });
assert.deepEqual(resumed.deployed, ['github-pages-456-2-1']);
assert.deepEqual(resumed.artifacts, ['github-pages-456-1-1', 'github-pages-456-2-1']);
for (const prerequisites of [{ pagesEnabled: false }, { bundleReady: false }]) {
  const skipped = simulatePublication(prerequisites);
  assert.deepEqual(skipped.attempts, []);
  assert.deepEqual(skipped.deployed, []);
  assert.equal(skipped.recorded, false);
}
assert.match(buildTelegramSummary({ env: { QUALITY_STATUS: 'failure', PAGES_PUBLICATION_FAILED: 'true' } }), /^DiscoverCars \| BŁĄD\n/);
const preflightFailureMessage = buildTelegramSummary({
  env: { QUALITY_STATUS: 'success', PREPARATION_FAILURE_STAGE: 'excel_preflight' },
  qualityAlerts: { status: 'failure', blocking_alerts: ['Brak pliku results-latest.json.'] }
});
assert.match(preflightFailureMessage, /Powód: Testy Excela/);
assert.doesNotMatch(preflightFailureMessage, /Brak pliku results-latest/);
assert.match(buildTelegramSummary({
  env: { QUALITY_STATUS: 'success', PREPARATION_FAILURE_STAGE: 'preparation' },
  qualityAlerts: { status: 'success' }, excelAvailable: true, reportAvailable: true
}), /^DiscoverCars \| BŁĄD\n/);

const optionsDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'discovercars-options-'));
try {
  for (const [override, expectedDays] of [['45', '45'], ['20', '20'], ['', '2']]) {
    const output = path.join(optionsDirectory, `options-${expectedDays}`);
    const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
      cwd: root, input: pipeline.jobs.prepare.steps.find(step => step.id === 'options').run,
      encoding: 'utf8', timeout: 30000,
      env: { ...process.env, GITHUB_OUTPUT: output.replaceAll('\\', '/'), SCHEDULE_ROLLING_DAYS: pipeline.env.SCHEDULE_ROLLING_DAYS,
        SCHEDULE_DURATIONS: pipeline.env.SCHEDULE_DURATIONS, SCHEDULE_SPEED_MODE: pipeline.env.SCHEDULE_SPEED_MODE,
        INPUT_LOCATIONS: 'Warsaw Train Station', INPUT_ROLLING_DAYS: '2', INPUT_START_DATES: '', INPUT_DURATIONS: '1',
        INPUT_SPEED_MODE: 'safe', RUN_TYPE: override ? 'full' : 'manual', SCHEDULE_ROLLING_OVERRIDE: override }
    });
    assert.equal(result.status, 0, result.stderr);
    const values = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split(/\r?\n/).map(line => line.split('=')));
    assert.equal(values.rolling_days, expectedDays);
    assert.equal(values.durations, override ? pipeline.env.SCHEDULE_DURATIONS : '1');
    assert.equal(values.speed_mode, override ? 'fast' : 'safe');
    assert.equal(values.locations, override ? require('../src/locationRegistry').getDailyLocations().join(',') : 'Warsaw Train Station');
  }
  const failureStep = pipeline.jobs.prepare.steps.find(step => step.id === 'preparation-failure');
  assert(failureStep, 'preparation failures must reach the Telegram notification');
  for (const [label, failed, excelOutcome, regressionOutcome, expectedReason] of [
    ['scheduled preflight', true, 'failure', 'skipped', /Testy Excela/],
    ['manual regression', true, 'skipped', 'failure', /Testy regresji/],
    ['setup failure', true, 'skipped', 'skipped', /przygotowanie/],
    ['successful preparation', false, 'success', 'skipped', null]
  ]) {
    const context = { failed, steps: { 'excel-preflight': { outcome: excelOutcome }, regression: { outcome: regressionOutcome } } };
    const output = path.join(optionsDirectory, `failure-${excelOutcome}-${regressionOutcome}`);
    let stage = '';
    if (workflowValue(`\${{ ${failureStep.if} }}`, context)) {
      const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
        cwd: root, input: failureStep.run, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, GITHUB_OUTPUT: output.replaceAll('\\', '/'),
          ...Object.fromEntries(Object.entries(failureStep.env).map(([key, value]) => [key, workflowValue(value, context)])) }
      });
      assert.equal(result.status, 0, result.stderr);
      stage = fs.readFileSync(output, 'utf8').trim().slice('stage='.length);
    }
    context.steps['preparation-failure'] = { outputs: { stage } };
    const prepareStage = workflowValue(pipeline.jobs.prepare.outputs.preparation_failure_stage, context);
    context.needs = { prepare: { outputs: { preparation_failure_stage: prepareStage } } };
    const scrapeStage = workflowValue(pipeline.jobs.scrape.outputs.preparation_failure_stage, context);
    context.needs.scrape = { outputs: { preparation_failure_stage: scrapeStage } };
    const notification = pipeline.jobs.publish.steps.find(step => step.name === 'Notify Telegram');
    const telegramStage = workflowValue(notification.env.PREPARATION_FAILURE_STAGE, context);
    const message = buildTelegramSummary({
      env: { QUALITY_STATUS: failed ? 'failure' : 'success', PREPARATION_FAILURE_STAGE: telegramStage,
        ARTIFACT_URL: 'https://example.test/results', EXCEL_ARTIFACT_URL: 'https://example.test/excel' },
      qualityAlerts: failed ? { status: 'failure', blocking_alerts: ['Brak pliku results-latest.json.'] } : { status: 'success' },
      excelAvailable: !failed, reportAvailable: !failed
    });
    if (failed) {
      assert.match(message, /^DiscoverCars \| BŁĄD\n/, label);
      assert.match(message, expectedReason, label);
      assert.match(message, /Scraper nie został uruchomiony/, label);
      assert.doesNotMatch(message, /Brak pliku results-latest/, label);
    } else {
      assert.equal(telegramStage, '', label);
      assert.match(message, /^DiscoverCars\n/, label);
    }
    console.log(`PASS preparation failure notification: ${label}`);
  }
  const retainedDirectory = path.join(optionsDirectory, 'retained-attempt');
  fs.mkdirSync(path.join(retainedDirectory, 'output'), { recursive: true });
  const retainedFiles = {
    'scrape-scope.json': require('../src/scrapeScope').buildScrapeScope({ locations: 'Warsaw', startDates: '2026-10-02', durations: '2' }),
    'results-latest.json': { scenarios: [{ start_date: '2026-10-02', rental_days: 2, errors: [],
      top_3_plus_mm_by_location: { Warsaw: { top_3: [{ provider_name: 'Other', currency: 'PLN', total_price: 200 }],
        mm_cars_rental: { provider_name: 'MM Cars Rental', currency: 'PLN', total_price: 220 } } } }] },
    'final-pricing-recommendations.json': { recommendations: [{ action: 'increase' }] },
    'excel-rate-update-summary.json': { change_count: 1, validation: [{ status: 'OK' }] }
  };
  for (const [name, data] of Object.entries(retainedFiles)) fs.writeFileSync(path.join(retainedDirectory, 'output', name), JSON.stringify(data));
  for (const name of ['rates-import-ready.xlsx', 'rates-updated.xlsx']) fs.writeFileSync(path.join(retainedDirectory, 'output', name), 'retained-workbook');
  const qualityStep = pipeline.jobs.assemble.steps.find(step => step.id === 'quality');
  const context = { failed: false, needs: { scrape: { outputs: {
    should_run: 'true', locations: 'Warsaw', preparation_failure_stage: 'excel_preflight'
  } } } };
  const qualityRun = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
    cwd: retainedDirectory,
    input: workflowValue(qualityStep.run, context).replace('node src/workflowQualityAlerts.js', `node "${path.join(root, 'src/workflowQualityAlerts.js').replaceAll('\\', '/')}"`),
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, GITHUB_OUTPUT: path.join(retainedDirectory, 'actions-output').replaceAll('\\', '/'),
      ...Object.fromEntries(Object.entries(qualityStep.env).map(([key, value]) => [key, workflowValue(value, context)])) }
  });
  assert.equal(qualityRun.status, 0, qualityRun.stderr);
  const retainedQuality = JSON.parse(fs.readFileSync(path.join(retainedDirectory, 'output', 'quality-alerts.json'), 'utf8'));
  assert.equal(retainedQuality.top3_coverage_percent, 100);
  assert.equal(retainedQuality.status, 'failure');
  assert.match(retainedQuality.blocking_alerts[0], /Testy Excela/);
  context.steps = { quality: { outputs: { status: retainedQuality.status } } };
  const withholdStep = pipeline.jobs.assemble.steps.find(step => step.name === 'Withhold unvalidated workbooks');
  assert.equal(workflowValue(`\${{ ${withholdStep.if} }}`, context), true);
  const withholdRun = spawnSync(bash, ['-e', '-c', withholdStep.run], { cwd: retainedDirectory, encoding: 'utf8' });
  assert.equal(withholdRun.status, 0, withholdRun.stderr);
  for (const name of ['rates-import-ready.xlsx', 'rates-updated.xlsx']) assert.equal(fs.existsSync(path.join(retainedDirectory, 'output', name)), false);
  const excelUpload = pipeline.jobs.assemble.steps.find(step => step.id === 'upload-excel');
  assert.equal(workflowValue(`\${{ ${excelUpload.if} }}`, context), false);
  const finalGate = pipeline.jobs.publish.steps.find(step => step.name === 'Enforce final quality gate');
  const finalRun = spawnSync(bash, ['-e', '-c', finalGate.run], { encoding: 'utf8', env: { ...process.env, QUALITY_STATUS: retainedQuality.status } });
  assert.notEqual(finalRun.status, 0);
  console.log('PASS preparation failure blocks retained workbooks, Excel upload and the final publication gate');
} finally { fs.rmSync(optionsDirectory, { recursive: true, force: true }); }

let publicationCases = 0;
function checkPublication({ reportTime, excelTime, failedPath, failedStatus = '500', candidateMissing, invalidDigest,
  qualityStatus = 'success', candidateStatus = qualityStatus, previousStaging = false, runType = 'full', remoteFiles = {}, outputFiles = {}, verify }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'discovercars-publish-'));
  const write = (file, value) => {
    const target = path.join(directory, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  try {
    if (previousStaging) write('pages/latest-smoke/leftover.json', 'from an incomplete first attempt');
    write('output/run-manifest.json', { ...candidate, status: candidateStatus,
      ...(invalidDigest ? { excel_files: { 'rates-import-ready.xlsx': 'incorrect' } } : {}) });
    for (const file of ['report.html', 'run-log.txt', 'rates-updated.xlsx', 'rates-import-ready.xlsx']) {
      if (file !== candidateMissing) write(`output/${file}`, 'new');
    }
    for (const file of ['results-latest.json', 'quality-alerts.json', 'final-pricing-recommendations.json']) write(`output/${file}`, {});
    for (const [file, value] of Object.entries(outputFiles)) write(`output/${file}`, value);
    if (reportTime) {
      write('remote/latest-full/run-manifest.json', { source_started_at: reportTime });
      write('remote/latest-full/report.html', 'existing-report');
      for (const file of ['results-latest.json', 'quality-alerts.json']) write(`remote/latest-full/${file}`, {});
      for (const file of ['rates-import-ready.xlsx', 'rates-updated.xlsx']) write(`remote/latest-full/${file}`, 'old');
      write('remote/index.html', 'existing-report');
      write('remote/report.html', 'existing-report');
    }
    if (excelTime) {
      write('remote/latest-excel/run-manifest.json', { source_started_at: excelTime });
      write('remote/latest-excel/rates-import-ready.xlsx', 'existing-import');
      write('remote/latest-excel/rates-updated.xlsx', 'existing-review');
    }
    const fakeCurl = `curl() {
      local destination url rel fail=0
      while (( $# )); do
        case "$1" in
          --output) destination="$2"; shift 2 ;;
          --write-out|--header|--retry|--retry-delay|--retry-max-time|--max-time) shift 2 ;;
          https:*) url="$1"; shift ;;
          --fail) fail=1; shift ;;
          *) shift ;;
        esac
      done
      rel="\${url#https://example.test/}"
      rel="\${rel%%\\?*}"
      if (( fail )) && [[ "$rel" == "$FAILED_PATH" || ! -f "remote/$rel" ]]; then printf 'part' > "$destination"; return 22; fi
      if [[ "$rel" == "$FAILED_PATH" ]]; then printf 'error' > "$destination"; printf '%s' "$FAILED_STATUS"; return 0; fi
      if [[ -f "remote/$rel" ]]; then cp "remote/$rel" "$destination"; printf '200';
      else printf '' > "$destination"; printf '404'; fi
    }\n`;
    let script = publicationAction.runs.steps.find(step => step.id === 'pages-site').run;
    script = script.replace('node src/publicResults.js output/results-latest.json output/results-public.json', 'cp output/results-latest.json output/results-public.json')
      .replaceAll('node src/publicationPolicy.js', `node "${path.join(root, 'src/publicationPolicy.js').replaceAll('\\', '/')}"`);
    for (const [file, value] of Object.entries(remoteFiles)) write(`remote/${file}`, value);
    if (qualityStatus === 'failure') script = pipeline.jobs.assemble.steps.find(step => step.name === 'Withhold unvalidated workbooks').run + '\n' + script;
    script += `\nnode "${path.join(root, 'src/publicationPolicy.js').replaceAll('\\', '/')}" --validate-only=pages\n`;
    const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
      cwd: directory, input: fakeCurl + script, encoding: 'utf8', timeout: process.platform === 'win32' ? 120000 : 30000,
      env: { ...process.env, RUN_TYPE: runType, PAGE_URL: 'https://example.test/', QUALITY_STATUS: qualityStatus,
        GITHUB_OUTPUT: path.join(directory, 'actions-output').replaceAll('\\', '/'), GITHUB_RUN_ID: '100', GITHUB_RUN_ATTEMPT: '1',
        PAGES_PUBLICATION_TRY: previousStaging ? '2' : '1', FAILED_PATH: failedPath || '-', FAILED_STATUS: failedStatus }
    });
    const read = file => fs.readFileSync(path.join(directory, file), 'utf8');
    assert(!result.error, result.error?.message);
    verify({ result, read, exists: file => fs.existsSync(path.join(directory, file)) });
    console.log(`PASS publication bundle case ${++publicationCases}`);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}
checkPublication({
  reportTime: '2026-10-01T08:00:00Z', excelTime: '2026-10-01T08:00:00Z',
  verify({ result, read }) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read('pages/latest-full/report.html'), 'existing-report');
    assert.equal(read('pages/latest-excel/rates-import-ready.xlsx'), 'existing-import');
    assert.equal(read('pages/index.html'), 'existing-report');
    assert.doesNotMatch(read('actions-output'), /run_report_url=|excel_url=/);
  }
});
checkPublication({
  reportTime: '2026-10-01T06:00:00Z', excelTime: '2026-10-01T08:00:00Z',
  verify({ result, read }) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read('pages/latest-full/report.html'), 'new');
    assert.equal(read('pages/latest-excel/rates-import-ready.xlsx'), 'existing-import');
    assert.match(read('actions-output'), /run_report_url=/);
    assert.doesNotMatch(read('actions-output'), /excel_url=/);
  }
});
checkPublication({
  reportTime: '2026-10-01T06:00:00Z', excelTime: '2026-10-01T06:00:00Z', previousStaging: true,
  remoteFiles: { 'latest-excel/final-pricing-recommendations.json': 'copy left by an older publication' },
  verify({ result, read, exists }) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(exists('pages/latest-smoke/leftover.json'), false);
    // The panel reads the 100 MB file from latest-full only; a second copy doubled the published site.
    assert.equal(exists('pages/latest-full/final-pricing-recommendations.json'), true);
    assert.equal(exists('pages/latest-excel/final-pricing-recommendations.json'), false);
    assert.equal(read('pages/latest-full/report.html'), 'new');
    assert.equal(read('pages/latest-excel/rates-import-ready.xlsx'), 'new');
    assert.match(read('actions-output'), /excel_url=/);
  }
});
// 18.11 and 24.11: a 503 on the unused smoke report must not block a full run's import publication.
checkPublication({
  reportTime: '2026-10-01T06:00:00Z', excelTime: '2026-10-01T06:00:00Z',
  failedPath: 'latest-smoke/run-manifest.json', failedStatus: '503',
  verify({ result, read, exists }) {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Could not preserve latest-smoke\/run-manifest\.json \(HTTP 503\)/);
    assert.match(result.stdout, /::warning::.*without latest-smoke/);
    assert.equal(exists('pages/latest-smoke'), false);
    assert.equal(read('pages/latest-excel/rates-import-ready.xlsx'), 'new');
    assert.match(read('actions-output'), /excel_url=/);
  }
});
// An old smoke report whose manifest answers 404 is incomplete; a full run drops it instead of failing validation.
checkPublication({
  reportTime: '2026-10-01T06:00:00Z', excelTime: '2026-10-01T06:00:00Z',
  remoteFiles: { 'latest-smoke/report.html': 'old-smoke', 'latest-smoke/results-latest.json': '{}' },
  verify({ result, read, exists }) {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /::warning::.*without latest-smoke/);
    assert.equal(exists('pages/latest-smoke'), false);
    assert.equal(read('pages/latest-excel/rates-import-ready.xlsx'), 'new');
  }
});
checkPublication({
  failedPath: 'latest-smoke/run-manifest.json', failedStatus: '503', runType: 'smoke',
  verify({ result }) { assert.notEqual(result.status, 0); assert.match(result.stdout, /::error::Could not preserve latest-smoke/); }
});
checkPublication({
  excelTime: '2026-10-01T06:00:00Z', failedPath: 'latest-excel/run-manifest.json', failedStatus: '503',
  verify({ result, exists }) {
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /::error::Could not preserve latest-excel\/run-manifest\.json; keeping the existing site/);
    assert.equal(exists('pages/latest-excel/rates-import-ready.xlsx'), true, 'nothing was overwritten');
  }
});
checkPublication({
  excelTime: '2026-10-01T06:00:00Z', failedPath: 'latest-excel/rates-import-ready.xlsx', failedStatus: '404',
  verify({ result }) { assert.notEqual(result.status, 0); assert.match(result.stderr, /Missing publication file/); }
});
checkPublication({
  excelTime: '2026-10-01T06:00:00Z', candidateMissing: 'rates-import-ready.xlsx',
  verify({ result, read }) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Missing publication file/);
    assert.equal(read('pages/latest-excel/rates-import-ready.xlsx'), 'existing-import');
    assert.equal(JSON.parse(read('pages/latest-excel/run-manifest.json')).source_started_at, '2026-10-01T06:00:00Z');
  }
});
checkPublication({
  invalidDigest: true,
  verify({ result }) { assert.notEqual(result.status, 0); assert.match(result.stderr, /Workbook checksum mismatch/); }
});
checkPublication({
  qualityStatus: 'failure', candidateStatus: 'success',
  verify({ result }) { assert.notEqual(result.status, 0); }
});
checkPublication({
  qualityStatus: 'failure', reportTime: '2026-10-01T06:00:00Z', excelTime: '2026-10-01T06:00:00Z',
  verify({ result, read, exists }) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(read('pages/latest-full/run-manifest.json')).status, 'failure');
    assert.equal(exists('pages/latest-full/rates-import-ready.xlsx'), false);
    assert.equal(exists('output/rates-updated.xlsx'), false);
    assert.equal(read('pages/latest-excel/rates-import-ready.xlsx'), 'existing-import');
    assert.doesNotMatch(read('actions-output'), /excel_url=/);
  }
});
// A manual report publication replaces the whole site, so it must carry over every published file or stop.
{
  const manualWorkflow = YAML.parse(fs.readFileSync(path.join(root, '.github/workflows/publish-manual-reports.yml'), 'utf8'));
  const prepare = manualWorkflow.jobs.publish.steps.find(step => step.id === 'pages-site').run
    .replaceAll('node src/publicationPolicy.js', `node "${path.join(root, 'src/publicationPolicy.js').replaceAll('\\', '/')}"`);
  const siteFiles = text => [...text.matchAll(/^\s*((?:latest-(?:full|excel|smoke)\/)?[\w.-]+\.(?:html|json|xlsx|txt)) ?(?:\\|; do)$/gm)].map(match => match[1]);
  const dailyFiles = siteFiles(publicationSource).concat('latest-smoke/report.html', 'latest-smoke/run-manifest.json');
  assert.ok(dailyFiles.includes('latest-full/recommendation-workload.json') && dailyFiles.includes('latest-excel/run-manifest.json'));
  assert.deepEqual(dailyFiles.filter(file => !siteFiles(prepare).includes(file)), [], 'every file kept by the daily publication is kept here');
  const manifest = JSON.stringify({ status: 'success', source_started_at: '2026-10-01T08:00:00Z' });
  const site = { 'index.html': 'home', 'latest-excel/run-manifest.json': manifest, 'latest-excel/rates-import-ready.xlsx': 'import',
    'latest-excel/rates-updated.xlsx': 'review' };
  for (const [label, failed, status, expected] of [
    ['whole site is carried over', '-', '200', 0],
    ['temporary server error stops the publication', 'latest-excel/rates-import-ready.xlsx', '503', 1],
    ['connection error stops the publication', 'latest-excel/run-manifest.json', 'broken', 1],
    ['incomplete workbook bundle stops the publication', 'latest-excel/run-manifest.json', '404', 1]
  ]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'discovercars-manual-'));
    try {
      for (const [file, value] of Object.entries({ ...Object.fromEntries(Object.entries(site).map(([name, text]) => [`remote/${name}`, text])),
        'manual-reports/index.html': 'manual' })) {
        fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        fs.writeFileSync(path.join(directory, file), value);
      }
      const fakeCurl = `curl() {
        local destination url rel
        while (( $# )); do
          case "$1" in
            --output) destination="$2"; shift 2 ;;
            --write-out|--header|--retry|--retry-delay|--retry-max-time|--max-time) shift 2 ;;
            https:*) url="$1"; shift ;;
            *) shift ;;
          esac
        done
        rel="\${url#https://example.test/}"
        rel="\${rel%%\\?*}"
        if [[ "$rel" == "$FAILED_PATH" ]]; then
          printf 'error' > "$destination"
          if [[ "$FAILED_STATUS" == broken ]]; then printf '000'; return 56; fi
          printf '%s' "$FAILED_STATUS"; return 0
        fi
        if [[ -f "remote/$rel" ]]; then cp "remote/$rel" "$destination"; printf '200';
        else printf '' > "$destination"; printf '404'; fi
      }\n`;
      const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'], {
        cwd: directory, input: fakeCurl + prepare, encoding: 'utf8', timeout: process.platform === 'win32' ? 120000 : 30000,
        env: { ...process.env, PAGE_URL: 'https://example.test/', GITHUB_RUN_ID: '100', GITHUB_RUN_ATTEMPT: '1',
          GITHUB_OUTPUT: path.join(directory, 'actions-output').replaceAll('\\', '/'), FAILED_PATH: failed, FAILED_STATUS: status }
      });
      assert.equal(result.status, expected, `${label}: ${result.stdout}${result.stderr}`);
      if (expected === 0) {
        for (const [file, value] of Object.entries(site)) assert.equal(fs.readFileSync(path.join(directory, 'pages', file), 'utf8'), value, file);
        assert.equal(fs.readFileSync(path.join(directory, 'pages/manual-reports/index.html'), 'utf8'), 'manual');
        assert.equal(fs.existsSync(path.join(directory, 'pages/latest-full/report.html')), false, 'a missing file is not invented');
      }
      console.log(`PASS manual report publication: ${label}`);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
}
// The panel's branch rates are optional: they follow their workbooks and can never stop the publication.
const zoneRates = 'panel-zone-rates.zip';
const publishedZoneRates = `pages/latest-excel/${zoneRates}`;
for (const [label, options, expected] of [
  ['new run with the file', { excelTime: '2026-10-01T06:00:00Z', outputFiles: { [zoneRates]: 'new-zones' } }, 'new-zones'],
  ['new run without the file never keeps the old one', { excelTime: '2026-10-01T06:00:00Z' }, null],
  ['kept workbooks keep their file', { excelTime: '2026-10-01T08:00:00Z', outputFiles: { [zoneRates]: 'new-zones' } }, 'old-zones'],
  ['kept workbooks, file cannot be read', { excelTime: '2026-10-01T08:00:00Z', failedPath: `latest-excel/${zoneRates}`, failedStatus: '503' }, null]
]) checkPublication({ ...options, remoteFiles: { [`latest-excel/${zoneRates}`]: 'old-zones' }, verify({ result, read, exists }) {
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(exists(publishedZoneRates) ? read(publishedZoneRates) : null, expected, label);
  assert.equal(read('pages/latest-excel/rates-import-ready.xlsx'), options.excelTime.includes('T06') ? 'new' : 'existing-import', label);
} });
checkPublication({ outputFiles: { [zoneRates]: 'new-zones' }, runType: 'smoke', verify({ result, exists }) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(exists(publishedZoneRates), false, 'no file without its manifest');
} });
{
  const steps = pipeline.jobs.assemble.steps;
  const index = steps.findIndex(step => step.run?.includes('rules-panel/server/zone-rates.mjs'));
  assert.equal(steps[index]['continue-on-error'], true, 'branch rates must never fail the run');
  assert.ok(steps[index]['timeout-minutes'] <= 1);
  assert.ok(index > steps.findIndex(step => step.run === 'node src/reportEvidenceManifest.js output'));
  assert.ok(index < steps.findIndex(step => step.id === 'upload'));
  assert.ok(steps.find(step => step.id === 'upload').with.path.includes(`output/${zoneRates}`));
}

// CI / Publish transport and dependency contracts.
{
  // 1. Unused previous-full-pricing-recommendations.json download is removed.
  assert.doesNotMatch(workflow, /previous-full-pricing-recommendations\.json/);
  const brokerStep = pipeline.jobs.scrape.steps.find(step => step.id === 'broker-calibration');
  const pagesStatusStep = pipeline.jobs.scrape.steps.find(step => step.id === 'pages-status');
  const pagesSiteStep = publicationAction.runs.steps.find(step => step.id === 'pages-site');
  for (const [label, script] of [
    ['scrape/broker-calibration', brokerStep.run],
    ['scrape/pages-status', pagesStatusStep.run],
    ['publish-discovercars-pages/pages-site', pagesSiteStep.run]
  ]) {
    const uncommented = script.replace(/^\s*#.*$/gm, '');
    const curls = [...uncommented.matchAll(/\bcurl\s[^\n]*(?:\\\n[^\n]*)*/g)].map(m => m[0]);
    assert.ok(curls.length > 0, `${label} should invoke curl`);
    for (const invocation of curls) {
      assert.match(invocation, /--compressed\b/, `${label} curl download must pass --compressed: ${invocation}`);
    }
  }

  // 2. publish job skips npm ci / npm cache and all its Node scripts run cleanly without node_modules.
  assert.equal(publishSteps.some(step => /\bnpm\s+ci\b/.test(step.run || '')), false, 'publish job must not run npm ci');
  const publishNodeSetup = publishSteps.find(step => step.uses?.startsWith('actions/setup-node'));
  assert.ok(publishNodeSetup, 'publish job must configure Node.js');
  assert.equal(publishNodeSetup.with?.cache, undefined, 'publish job must not cache npm when npm ci is unused');

  const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discovercars-publish-no-deps-'));
  try {
    fs.cpSync(path.join(root, 'src'), path.join(isolatedDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(isolatedDir, 'output'), { recursive: true });
    fs.writeFileSync(path.join(isolatedDir, 'output/results-latest.json'), JSON.stringify({
      generated_at: '2026-10-01T12:00:00Z',
      scenarios: [{
        start_date: '2026-10-02', rental_days: 2, errors: [],
        top_3_plus_mm_by_location: {
          Warsaw: {
            top_3: [{ provider_name: 'Other', currency: 'PLN', total_price: 200 }],
            mm_cars_rental: { provider_name: 'MM Cars Rental', currency: 'PLN', total_price: 220 }
          }
        }
      }]
    }));
    fs.writeFileSync(path.join(isolatedDir, 'output/run-manifest.json'), JSON.stringify({
      status: 'success',
      source_started_at: '2026-10-01T07:00:00Z',
      generated_at: '2026-10-01T12:00:00Z',
      run_id: '999',
      excel_files: {}
    }));
    fs.writeFileSync(path.join(isolatedDir, 'output/quality-alerts.json'), JSON.stringify({ status: 'success', alerts: [] }));
    fs.writeFileSync(path.join(isolatedDir, 'output/report.html'), '<html>ok</html>');
    fs.writeFileSync(path.join(isolatedDir, 'output/rates-import-ready.xlsx'), 'xlsx-bytes');
    fs.writeFileSync(path.join(isolatedDir, 'output/rates-updated.xlsx'), 'xlsx-bytes');

    const runNode = (args, extraEnv = {}) => spawnSync(process.execPath, args, {
      cwd: isolatedDir,
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, NODE_PATH: '', ...extraEnv }
    });
    assert.equal(fs.existsSync(path.join(isolatedDir, 'node_modules')), false);
    const pubResults = runNode(['src/publicResults.js', 'output/results-latest.json', 'output/results-public.json']);
    assert.equal(pubResults.status, 0, pubResults.stderr);
    const pubPolicy = runNode(['src/publicationPolicy.js', '--candidate=output/run-manifest.json', '--expected-status=success']);
    assert.equal(pubPolicy.status, 0, pubPolicy.stderr);
    assert.equal(JSON.parse(pubPolicy.stdout).promote_report, true);
    const telegram = runNode(['src/telegramSummary.js'], {
      GITHUB_RUN_ID: '999',
      QUALITY_STATUS: 'success',
      ARTIFACT_URL: 'https://example.test/results',
      EXCEL_ARTIFACT_URL: 'https://example.test/excel',
      PAGE_URL: 'https://example.test/public/report',
      PAGES_EXCEL_URL: 'https://example.test/public/import'
    });
    assert.equal(telegram.status, 0, telegram.stderr);
    assert.match(telegram.stdout, /^DiscoverCars\n/);
    console.log('PASS publish scripts execute cleanly with zero node_modules');
  } finally {
    fs.rmSync(isolatedDir, { recursive: true, force: true });
  }
}

// Real curl --compressed verification against gzipped JSON, uncompressed JSON, binary XLSX, and HTTP 503.
(async () => {
  const jsonBody = Buffer.from(JSON.stringify({ ok: true, items: Array.from({ length: 200 }, (_, i) => ({ i, price: 100 + i })) }));
  const gzippedJson = zlib.gzipSync(jsonBody);
  const binaryXlsx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x08, 0xff, 0x00, 0xfe, 0x7f]);
  const seenAcceptEncoding = new Map();

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    seenAcceptEncoding.set(pathname, req.headers['accept-encoding'] || '');
    if (pathname === '/gzip.json') {
      const wantsGzip = /\bgzip\b/i.test(req.headers['accept-encoding'] || '');
      const payload = wantsGzip ? gzippedJson : jsonBody;
      const headers = { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) };
      if (wantsGzip) headers['Content-Encoding'] = 'gzip';
      res.writeHead(200, headers);
      res.end(payload);
      return;
    }
    if (pathname === '/plain.json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(jsonBody.length) });
      res.end(jsonBody);
      return;
    }
    if (pathname === '/rates.xlsx') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Length': String(binaryXlsx.length)
      });
      res.end(binaryXlsx);
      return;
    }
    if (pathname === '/error-503') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Service Unavailable');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const curlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discovercars-curl-compressed-'));
  try {
    const fetchWithCurl = async (route, outName) => {
      const dest = path.join(curlDir, outName);
      const { stdout } = await execFileAsync('curl', [
        '--silent', '--show-error', '--location', '--compressed', '--max-time', '15',
        '--write-out', '%{http_code} %{size_download}',
        `http://127.0.0.1:${port}${route}`, '--output', dest
      ], { encoding: 'utf8', timeout: 20000 });
      const [status, wireBytes] = stdout.trim().split(' ');
      return { status, wireBytes: Number(wireBytes), bytes: fs.readFileSync(dest) };
    };

    const gz = await fetchWithCurl('/gzip.json', 'gzip.json');
    assert.equal(gz.status, '200');
    assert.match(seenAcceptEncoding.get('/gzip.json'), /\bgzip\b/i);
    assert.equal(gz.wireBytes, gzippedJson.length, 'gzipped JSON must transfer compressed bytes on the wire');
    assert.ok(gz.wireBytes < jsonBody.length / 3);
    assert.deepEqual(gz.bytes, jsonBody, 'curl --compressed must transparently decompress gzipped JSON');

    const plain = await fetchWithCurl('/plain.json', 'plain.json');
    assert.equal(plain.status, '200');
    assert.equal(plain.wireBytes, jsonBody.length);
    assert.deepEqual(plain.bytes, jsonBody, 'curl --compressed must handle uncompressed JSON responses');

    const xlsx = await fetchWithCurl('/rates.xlsx', 'rates.xlsx');
    assert.equal(xlsx.status, '200');
    assert.equal(xlsx.wireBytes, binaryXlsx.length);
    assert.deepEqual(xlsx.bytes, binaryXlsx, 'curl --compressed must preserve uncompressed binary XLSX files byte-for-byte');

    const err503 = await fetchWithCurl('/error-503', 'error-503.txt');
    assert.equal(err503.status, '503', 'curl --compressed must preserve HTTP status reporting on 503');
    console.log('PASS curl --compressed handles gzipped JSON, plain JSON, binary XLSX, and 503 status');
    console.log('PASS: publication freshness and isolated production pipeline contracts.');
  } finally {
    fs.rmSync(curlDir, { recursive: true, force: true });
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
