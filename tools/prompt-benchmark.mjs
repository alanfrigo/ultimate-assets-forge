import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createJob, loadExamples, parseRequest, performJob } from '../src/forge.mjs';
import { enhanceAssetPrompt } from '../src/prompt-enhancement.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const outputRoot = join(root, 'out', 'benchmark', 'prompt-workflow');
const privateRoot = join(root, 'out', 'prepared', 'prompt-benchmark');
const models = { claude: 'claude-sonnet-5-5', codex: 'gpt-6.2-sol' };
const timeoutMs = 240_000;
const parallelism = { claude: 2, codex: 1 };
const principal = {
  sprite: 'sprite.png', animation2d: 'atlas.png', vfx2d: 'atlas.png', hud: 'hud.png',
  tiles: 'tileset.png', scene2d: 'scene2d.png', mesh: 'asset.glb', animation3d: 'asset.glb',
  vfx3d: 'asset.glb', scene3d: 'asset.glb', sfx: 'audio.wav', music: 'audio.wav',
};
const sidecars = new Set(['atlas.json', 'map.json', 'hud.json', 'scene2d.json', 'cues.json', 'asset.json', 'recipe.json']);
const encode = value => `${JSON.stringify(value, null, 2)}\n`;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const message = error => String(error?.message ?? error).slice(0, 1500);
const elapsed = start => Math.round(performance.now() - start);
const runCommand = promisify(execFile);

async function version(provider) {
  const executable = process.platform === 'win32' ? `${provider}.exe` : provider;
  try {
    const { stdout } = await runCommand(executable, ['--version'], { timeout: 8000, windowsHide: true, maxBuffer: 4096 });
    const version = stdout.trim();
    if (version.length && version.length <= 100 && /^[\w.() +\-]+$/.test(version)) return { executable, version };
  } catch {
    // Keep the receipt free of raw CLI diagnostics; the real job records launch failures.
  }
  return { executable, version: null };
}

function destination({ provider, brief: { kind } }, arm) {
  return join(outputRoot, provider, kind, arm);
}

async function requireAbsent(path) {
  try { await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error(`O resultado já existe: ${path}. Uma execução não substitui nem repete tentativas.`);
}

async function checkedArtifact(jobRoot, result, entry) {
  const { name, bytes: expectedBytes, sha256: expectedHash } = entry;
  const bytes = await readFile(join(jobRoot, result.id, name));
  const hash = sha256(bytes);
  if (bytes.length !== expectedBytes || hash !== expectedHash) throw new Error(`O artefato ${name} diverge do manifesto do job.`);
  return { bytes, artifact: { name, bytes: bytes.length, sha256: hash } };
}

async function publish(stage, jobRoot, result, run) {
  const main = principal[run.kind];
  const declared = result.artifacts.find(({ name }) => name === main);
  if (!declared) throw new Error(`O job não entregou ${main}.`);
  const metrics = {};
  for (const entry of result.artifacts) {
    const { name } = entry;
    if (name !== main && !sidecars.has(name) && !(main === 'audio.wav' && name === 'audio.json')) continue;
    const { bytes, artifact } = await checkedArtifact(jobRoot, result, entry);
    if (name === 'audio.json') {
      const { sampleRate, channels, frames, duration, peak, rms, loop, cues } = JSON.parse(bytes);
      metrics[main] = { sampleRate, channels, frames, duration, peak, rms, loop: Boolean(loop), cues: cues.length };
    } else {
      if (Number.isInteger(entry.width) && Number.isInteger(entry.height)) metrics[name] = { width: entry.width, height: entry.height };
      await writeFile(join(stage, name), bytes, { flag: 'wx' });
      run.artifacts.push(artifact);
    }
  }
  if (Object.keys(metrics).length) run.metrics = metrics;
}

async function attempt({ arm, input }, session, cli) {
  const { provider, model: requestedModel, brief: { kind, prompt, seed } } = input;
  const run = { schemaVersion: 1, provider, kind, arm, status: 'failed', prompt, requestedModel, seed, elapsedMs: 0, artifacts: [] };
  const receipt = join(session, 'receipts', provider, kind, arm);
  const jobRoot = join(session, 'jobs');
  const stage = join(receipt, 'publish');
  const final = destination(input, arm);
  await mkdir(receipt, { recursive: true });
  await writeFile(join(receipt, 'request.json'), encode({ input, timeoutMs, cli }), { flag: 'wx' });
  await mkdir(stage);
  const start = performance.now();
  let jobId;
  try {
    const { job, request } = await createJob(input, jobRoot);
    jobId = job.id;
    const result = await performJob(job, request, { root: jobRoot, timeoutMs });
    run.elapsedMs = result.elapsedMs ?? elapsed(start);
    const { reportedModel, reportedModels, modelEvidence, usage, cost } = result.metadata ?? {};
    if (reportedModel) run.actualModel = reportedModel;
    if (reportedModels?.length) run.reportedModels = reportedModels;
    if (modelEvidence) run.modelEvidence = modelEvidence;
    if (usage) run.usage = usage;
    if (cost) run.cost = cost;
    if (result.status === 'ready') {
      await publish(stage, jobRoot, result, run);
      run.status = 'ready';
    } else run.detail = result.error ?? `Status inesperado: ${result.status}`;
  } catch (error) {
    run.elapsedMs ||= elapsed(start);
    run.detail = message(error);
    run.artifacts = [];
    await rm(stage, { recursive: true });
    await mkdir(stage);
  }
  run.wallMs = elapsed(start);
  await writeFile(join(receipt, 'result.json'), encode({ jobId, run }), { flag: 'wx' });
  await writeFile(join(stage, 'run.json'), encode(run), { flag: 'wx' });
  await mkdir(dirname(final), { recursive: true });
  await rename(stage, final);
  console.log(`${provider} ${kind} ${arm}: ${run.status} (${run.elapsedMs} ms)${run.detail ? ` — ${run.detail}` : ''}`);
  return run;
}

async function providerRuns(provider, pairs, session, cli) {
  let next = 0;
  let throttled = false;
  const counts = { ready: 0, failed: 0, unsupported: 0 };
  await Promise.all(Array.from({ length: parallelism[provider] }, async (_, lane) => {
    while (next < pairs.length && (!lane || !throttled)) {
      for (const arm of pairs[next++]) {
        const run = await attempt(arm, session, cli);
        counts[run.status]++;
        if (/limite de uso ou cota/i.test(run.detail ?? '')) throttled = true;
      }
    }
  }));
  console.log(`${provider} completo: ${counts.ready} ready, ${counts.failed} failed, ${counts.unsupported} unsupported`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => !Object.hasOwn(models, arg)) || new Set(args).size !== args.length) {
    throw new Error(`Uso: node ${basename(process.argv[1])} [claude] [codex]`);
  }
  const providers = args.length ? args : Object.keys(models);
  const specFile = join(root, 'examples', 'prompt-benchmark.json');
  const [specText, examples] = await Promise.all([readFile(specFile, 'utf8'), loadExamples()]);
  // The benchmark can itself be launched by Claude Code; these markers block a fresh session.
  delete process.env.CLAUDECODE;
  delete process.env.CLAUDE_CODE_ENTRYPOINT;
  const spec = JSON.parse(specText);
  const official = Object.keys(examples);
  if (spec.schemaVersion !== 1 || !Array.isArray(spec.cases) || spec.cases.length !== official.length ||
    new Set(spec.cases.map(({ kind }) => kind)).size !== official.length) throw new Error('Informe uma especificação v1 com um caso por categoria.');
  const cases = spec.cases.map(({ kind, title, prompt, style, seed, criteria }) => {
    if (!Object.hasOwn(principal, kind) || !Object.hasOwn(examples, kind) || !title?.trim() || !prompt?.trim() ||
      typeof style !== 'string' || !Number.isInteger(seed) || !Array.isArray(criteria) || criteria.length !== 4 ||
      criteria.some(criterion => typeof criterion !== 'string' || !criterion.trim())) throw new Error(`Caso inválido: ${kind}`);
    const enhanced = enhanceAssetPrompt(kind, prompt);
    if (enhanced === prompt) throw new Error(`A expansão não alterou o prompt: ${kind}`);
    return { brief: { name: `benchmark-${kind}`, kind, style, seed }, prompts: { simple: prompt, enhanced } };
  });
  const plans = providers.map(provider => ({ provider, pairs: cases.map(({ brief, prompts }, index) => {
    const arms = (index + Number(provider === 'codex')) % 2 ? ['enhanced', 'simple'] : ['simple', 'enhanced'];
    return arms.map(arm => ({ arm, input: parseRequest({ provider, model: models[provider], brief: { ...brief, prompt: prompts[arm] } }) }));
  }) }));
  for (const { pairs } of plans) for (const pair of pairs) for (const { input, arm } of pair) await requireAbsent(destination(input, arm));
  const session = join(privateRoot, 'cli', `${Date.now()}-${randomUUID()}`);
  await mkdir(session, { recursive: true });
  await writeFile(join(session, 'specification.json'), specText, { flag: 'wx' });
  const versions = await Promise.all(providers.map(version));
  const settled = await Promise.allSettled(plans.map(({ provider, pairs }, index) => providerRuns(provider, pairs, session, versions[index])));
  const failures = settled.filter(result => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Falha ao registrar ou publicar o benchmark.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
