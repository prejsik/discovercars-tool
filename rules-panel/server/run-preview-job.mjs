import { readFile, writeFile, appendFile, mkdtemp, mkdir, rm, open, chmod } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { decryptEnvelope, encryptEnvelope } from "./preview-crypto.mjs";
import { readSnapshot } from "./snapshot.mjs";
import { validateModel } from "../src/policy.mjs";
import { runImpactPreview, hashJson, publicErrorMessage } from "./impact-preview.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const exec = promisify(execFile);
const PAGE = "https://prejsik.github.io/discovercars-tool/latest-full/";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fail = (code, message) => { throw Object.assign(new Error(publicErrorMessage(code)), { code }); };
const check = (condition, code, message) => { if (!condition) fail(code, message); };

export async function validateEncryptedRequest(encoded, { secret, previewId, githubSha, snapshot, now = new Date() }) {
  let request;
  try { request = await decryptEnvelope(encoded, secret, 45000); }
  catch { fail("invalid_envelope", "Preview request authentication failed."); }
  return validateRequest(request, { previewId, githubSha, snapshot, now });
}

function validateRequest(request, { previewId, githubSha, snapshot, now }) {
  check(request?.schemaVersion === 1 && UUID.test(request.previewId) && UUID.test(request.draftRevision)
    && /^[a-f0-9]{40}$/.test(request.sourceRevision), "invalid_request", "Invalid immutable preview identity.");
  check(request.previewId === previewId, "identity_mismatch", "Dispatch and encrypted preview identities differ.");
  check(request.sourceRevision === githubSha && request.sourceRevision === snapshot.source.revision
    && request.sourceHash === snapshot.source.policyHash, "source_changed", "Main or source documents changed after the draft was saved.");
  check(request.baselineSha256 === snapshot.baseline.sha256, "baseline_mismatch", "The pinned baseline changed.");
  check(request.modelHash === hashJson(request.model), "model_hash_mismatch", "The saved model hash does not match.");
  const age = now.getTime() - Date.parse(request.requestedAt);
  check(Number.isFinite(age) && age >= 0 && age <= 60 * 60 * 1000, "request_expired", "Preview request is expired or future-dated.");
  check(validateModel(request.model, snapshot.documents).errors.length === 0, "invalid_model", "Model contains invalid or noneditable settings.");
  return request;
}

export async function writeEncryptedResult(result, { secret, directory }) {
  const encrypted = await encryptEnvelope(result, secret);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "preview.enc"), encrypted, { mode: 0o600, flag: "wx" });
}

async function download(name, runId, fetcher = fetch, destination = null, base = PAGE) {
  const url = new URL(name, base);
  url.searchParams.set("preview", runId);
  const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(30000), cache: "no-store" });
  const maximum = destination ? 256 * 1024 * 1024 : 64 * 1024 * 1024;
  check(response.ok && Number(response.headers.get("content-length") ?? 0) <= maximum,
    "evidence_unavailable", `Published ${name} is unavailable or exceeds its input safety bound.`);
  let size = 0;
  const chunks = [];
  const file = destination ? await open(destination, "wx", 0o600) : null;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      check(size <= maximum, "evidence_unavailable", `Published ${name} exceeds its input safety bound.`);
      if (file) await file.writeFile(chunk);
      else chunks.push(chunk);
    }
  } finally { await file?.close(); }
  if (file) return size;
  return Buffer.concat(chunks);
}

async function evidence(directory, request, snapshot, runId, fetcher = fetch) {
  const artifacts = {};
  const pin = async (name, bytes) => {
    const path = join(directory, `${name}.${name === "baselineWorkbook" ? "xlsx" : "json"}`);
    await writeFile(path, bytes, { mode: 0o600 });
    artifacts[name] = { path, sha256: sha(bytes) };
  };
  const firstManifest = await download("run-manifest.json", runId, fetcher);
  const manifest = JSON.parse(firstManifest.toString("utf8"));
  check(manifest.baseline?.workbook_sha256 === request.baselineSha256, "baseline_mismatch", "Published evidence belongs to another baseline.");
  check(/^[a-f0-9]{40}$/.test(manifest.git_sha), "invalid_provenance", "Published evidence is missing an immutable source commit.");
  const pricingChanged = !isDeepStrictEqual(snapshot.documents.pricing, request.model.pricing);
  const sourceBase = `https://raw.githubusercontent.com/prejsik/discovercars-tool/${manifest.git_sha}/`;
  const policyProof = { revision: manifest.git_sha, hashes: {} };
  const sourceFiles = [["pricing-rules.config.example.json", snapshot.documents.pricing],
    ["locations.config.json", snapshot.documents.locations],
    ["input/broker-markup-frozen.json", JSON.parse(await readFile(join(root, "input/broker-markup-frozen.json"), "utf8"))]];
  const downloadedSources = await Promise.all(sourceFiles.map(async ([name, current]) =>
    [name, current, await download(name, runId, fetcher, null, sourceBase)]));
  for (const [name, current, bytes] of downloadedSources) {
    check(isDeepStrictEqual(JSON.parse(bytes.toString("utf8")), current),
      "source_changed", "Published pricing, locations or frozen calibration differ from the current pinned documents.");
    policyProof.hashes[name] = sha(bytes);
  }
  await pin("runManifest", firstManifest);
  await pin("baselineWorkbook", await readFile(join(root, "input/mm-cars-rental-rates-inclusive-fp.xlsx")));
  await pin("baselineManifest", await readFile(join(root, "input/baseline-manifest.json")));
  await pin("calibration", await readFile(join(root, "input/broker-markup-frozen.json")));
  const original = join(directory, "published-final.json");
  const resultsDownload = pricingChanged
    ? download("results-latest.json", runId, fetcher).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }))
    : null;
  try {
    await download("final-pricing-recommendations.json", runId, fetcher, original);
  } catch (error) {
    if (resultsDownload) await resultsDownload;
    throw error;
  }
  const normalized = join(directory, "finalRecommendations.json");
  let normalizedInfo;
  try {
    const { stdout } = await exec(process.env.PYTHON ?? "python", [join(root, "rules-panel/server/impact_normalize.py"), original, normalized],
      { windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024, env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" } });
    normalizedInfo = JSON.parse(stdout);
  } catch {
    if (resultsDownload) await resultsDownload;
    fail("inconsistent_recommendations", "Published final recommendations failed streaming evidence validation.");
  }
  await rm(original, { force: true });
  await chmod(normalized, 0o600).catch(() => {});
  const normalizedSha = typeof normalizedInfo?.outputSha256 === "string" && /^[a-f0-9]{64}$/.test(normalizedInfo.outputSha256)
    ? normalizedInfo.outputSha256
    : sha(await readFile(normalized));
  artifacts.finalRecommendations = { path: normalized, sha256: normalizedSha };
  if (resultsDownload) {
    const resultsOutcome = await resultsDownload;
    if (!resultsOutcome.ok) throw resultsOutcome.error;
    await pin("results", resultsOutcome.value);
  }
  check(sha(firstManifest) === sha(await download("run-manifest.json", runId, fetcher)),
    "publication_race", "Published evidence changed during download.");
  return { artifacts, policyProof };
}

export function runTestCommand(command, args, { cwd, env, timeout, signal, killGraceMs = 300, hardExitMs = 4000 }) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: "ignore",
      detached: process.platform !== "win32",
    });
    let settled = false;
    let childClosed = false;
    let terminatingError = null;
    let killTimer = null;
    let hardTimer = null;
    let pollTimer = null;
    const isGroupAlive = () => {
      if (process.platform === "win32" || !child.pid) return !childClosed;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (error) {
        return error?.code !== "ESRCH";
      }
    };
    const sendSignal = (sig) => {
      if (!child.pid) return;
      try {
        if (process.platform !== "win32") process.kill(-child.pid, sig);
        else if (!childClosed && child.exitCode === null && child.signalCode === null) child.kill(sig);
      } catch {}
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (pollTimer) clearInterval(pollTimer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolvePromise();
    };
    const maybeFinishTermination = () => {
      if (terminatingError && childClosed && !isGroupAlive()) finish(terminatingError);
    };
    const terminateAndWait = (error) => {
      if (terminatingError || settled) return;
      terminatingError = error;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (childClosed && !isGroupAlive()) {
        finish(error);
        return;
      }
      sendSignal("SIGTERM");
      pollTimer = setInterval(maybeFinishTermination, 25);
      pollTimer.unref?.();
      killTimer = setTimeout(() => {
        sendSignal("SIGKILL");
        maybeFinishTermination();
      }, killGraceMs);
      killTimer.unref?.();
      hardTimer = setTimeout(() => {
        sendSignal("SIGKILL");
        child.unref?.();
        finish(error);
      }, hardExitMs);
      hardTimer.unref?.();
    };
    const timer = setTimeout(() => terminateAndWait(new Error("timeout")), timeout);
    const onAbort = () => terminateAndWait(new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      childClosed = true;
      finish(terminatingError ?? error);
    });
    child.on("close", (code) => {
      childClosed = true;
      if (terminatingError) {
        maybeFinishTermination();
        return;
      }
      finish(code === 0 ? null : new Error(`exit ${code}`));
    });
  });
}

async function runTests({ signal, parallelJobs } = {}) {
  // Test output may contain financial fixtures on failure. Never relay it to public Actions logs.
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };
  delete env.PANEL_PREVIEW_KEY;
  delete env.PANEL_PREVIEW_REQUEST;
  const rootEnv = parallelJobs ? { ...env, JOBS: String(parallelJobs) } : env;
  const commands = [
    ["npm", ["run", "test:all"], root, rootEnv],
    ["npm", ["test"], join(root, "rules-panel"), env],
    ["npm", ["run", "test:engine"], join(root, "rules-panel"), env],
  ];
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });
  try {
    const results = await Promise.allSettled(commands.map(([command, args, cwd, cmdEnv]) =>
      runTestCommand(command, args, { cwd, env: cmdEnv, timeout: 600000, signal: controller.signal })
        .catch((error) => { controller.abort(); throw error; })));
    if (results.some((entry) => entry.status === "rejected")) {
      fail("tests_failed", "The required regression test suite failed. Publication is blocked.");
    }
  } finally {
    signal?.removeEventListener("abort", onParentAbort);
  }
}

export async function runLocalPreview(draft, { previewId, requestedAt = new Date().toISOString(), fetcher = fetch }) {
  const snapshot = await readSnapshot();
  const request = validateRequest({ schemaVersion: 1, ...draft, previewId,
    draftRevision: draft.revision ?? draft.draftRevision, requestedAt },
  { previewId, githubSha: snapshot.source.revision, snapshot, now: new Date() });
  const directory = await mkdtemp(join(tmpdir(), "rules-panel-local-preview-"));
  const identity = { schemaVersion: 1, previewId, revision: previewId, draftRevision: request.draftRevision,
    sourceRevision: request.sourceRevision, sourceHash: request.sourceHash, modelHash: request.modelHash,
    baselineSha256: request.baselineSha256, runId: `local-${previewId}`, testsSucceeded: false };
  try {
    const { artifacts, policyProof } = await evidence(directory, request, snapshot, identity.runId, fetcher);
    const preview = await runImpactPreview({ schemaVersion: 1, draftRevision: request.draftRevision,
      sourceRevision: request.sourceRevision, runId: identity.runId,
      current: snapshot.documents, proposed: request.model, artifacts });
    return { ...preview, ...identity, provenance: { ...preview.provenance, policyProof }, completedAt: new Date().toISOString(),
      limitations: [...preview.limitations, "Podglad lokalny nie potwierdza testow GitHub Actions i nie uprawnia do publikacji."] };
  } catch (error) {
    return { ...identity, status: "blocked", dataCollectedAt: null, completedAt: new Date().toISOString(),
      error: { code: error.code ?? "evidence_unavailable", message: publicErrorMessage(error.code) } };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function main() {
  const secret = process.env.PANEL_PREVIEW_KEY;
  const snapshot = await readSnapshot();
  const request = await validateEncryptedRequest(process.env.PANEL_PREVIEW_REQUEST,
    { secret, previewId: process.env.PANEL_PREVIEW_ID, githubSha: process.env.GITHUB_SHA, snapshot });
  if (process.argv[2] === "validate") {
    check(Boolean(process.env.GITHUB_OUTPUT), "invalid_environment", "A workflow output file is required.");
    await appendFile(process.env.GITHUB_OUTPUT, `source_revision=${request.sourceRevision}\n`);
    process.stdout.write("Authenticated preview request validated.\n");
    return;
  }
  check(process.argv[2] === "run" && /^\d+$/.test(process.env.GITHUB_RUN_ID ?? "")
    && Boolean(process.env.RUNNER_TEMP), "invalid_environment", "A trusted preview job environment is required.");
  const directory = await mkdtemp(join(tmpdir(), "rules-panel-job-"));
  let result;
  const identity = { schemaVersion: 1, previewId: request.previewId, revision: request.previewId,
    draftRevision: request.draftRevision, sourceRevision: request.sourceRevision, sourceHash: request.sourceHash,
    modelHash: request.modelHash, baselineSha256: request.baselineSha256, runId: process.env.GITHUB_RUN_ID };
  const testsAbort = new AbortController();
  const parallelJobs = process.env.JOBS ?? Math.max(2, Math.floor(availableParallelism() / 2));
  const testsPromise = runTests({ signal: testsAbort.signal, parallelJobs })
    .then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  try {
    const { artifacts, policyProof } = await evidence(directory, request, snapshot, process.env.GITHUB_RUN_ID);
    const preview = await runImpactPreview({ schemaVersion: 1, draftRevision: request.draftRevision,
      sourceRevision: request.sourceRevision, runId: process.env.GITHUB_RUN_ID,
      current: snapshot.documents, proposed: request.model, artifacts });
    check(preview.modelHash === request.modelHash && preview.sourceHash === request.sourceHash,
      "source_changed", "Preview hashes changed during export.");
    const testsOutcome = await testsPromise;
    if (!testsOutcome.ok) throw testsOutcome.error;
    result = { ...preview, ...identity, provenance: { ...preview.provenance, policyProof }, testsSucceeded: true, completedAt: new Date().toISOString() };
  } catch (error) {
    testsAbort.abort();
    await testsPromise;
    result = { ...identity, status: "blocked", testsSucceeded: false, dataCollectedAt: null,
      completedAt: new Date().toISOString(), error: { code: error.code ?? "preview_failed",
        message: publicErrorMessage(error.code) } };
  } finally { await rm(directory, { recursive: true, force: true }); }
  await writeEncryptedResult(result, { secret, directory: join(process.env.RUNNER_TEMP, "rules-panel-preview") });
  process.stdout.write(result.status === "success" ? "Encrypted preview completed.\n" : "Encrypted preview is blocked.\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { process.stderr.write("Preview job rejected. No plaintext details were logged.\n"); process.exitCode = 1; });
}
