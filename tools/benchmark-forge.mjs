import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { createJob, performJob } from '../src/forge.mjs';

const usage = `Benchmark do Ultimate Assets Forge

  node tools/benchmark-forge.mjs run --output PASTA_NOVA [--repeat N]
       [--task CATEGORIA] [--provider recipe|claude|codex|comfy]
       [--claude-model ID] [--codex-model ID] [--comfy-url URL]
       [--comfy-plan TAREFA=PLANO.json] [--timeout MS] [--licenses LICENCAS.json]
  node tools/benchmark-forge.mjs summarize --run PASTA [--ratings NOTAS.json]
       [--costs CUSTOS.json]

Sem --provider roda só as receitas locais (12 categorias por padrão).
Com outro provedor, as tarefas padrão são sprite, sfx e mesh.
--task, --provider, --comfy-plan e --ratings podem ser repetidos. Os CLIs exigem um
modelo explícito e podem consumir cota. Comfy tem planos locais para sprite e mesh;
as outras categorias requerem um plano próprio.

Compartilhe somente review/. Edite uma cópia de review/ratings.json e passe-a a
summarize. run.json, jobs/ e summary.json revelam os provedores.
--licenses: objeto por ID de caso (ex.: recipe:sprite), com listas de
  {"component":"...","license":"...","source":"..."} declarados pelo operador.
--costs: objeto por ID de tentativa do run.json, com
  {"amount":N,"currency":"USD","source":"..."} medidos pelo operador.
`;
const fixtures = new URL('../examples/', import.meta.url);
const versions = promisify(execFile);
const providers = ['recipe', 'claude', 'codex', 'comfy'];
const extensions = {
  sprite: 'png', animation2d: 'png', vfx2d: 'png', hud: 'png', tiles: 'png', scene2d: 'png',
  sfx: 'wav', music: 'wav',
  mesh: 'glb', animation3d: 'glb', vfx3d: 'glb', scene3d: 'glb',
};
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,119}$/;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const label = value => typeof value === 'string' && value.trim().length > 0;
const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const ext = name => name.split('.').at(-1).toLowerCase();
const safeString = value => typeof value === 'string' && value.length <= 200 ? value : null;
const message = error => String(error?.message ?? error).slice(0, 1500);

async function saveJson(path, value) {
  const temporary = `${path}.next`;
  await writeFile(temporary, json(value));
  await rename(temporary, path);
}

function positiveInt(value, option, fallback, max) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new Error(`--${option}: informe um inteiro de 1 a ${max}.`);
  }
  return n;
}

function select(values, available, option) {
  if (values.some(value => !available.includes(value))) throw new Error(`--${option}: use ${available.join(', ')}.`);
  if (new Set(values).size !== values.length) throw new Error(`--${option}: não repita o mesmo valor.`);
  return values;
}

function loopback(value) {
  const host = /^https?:\/\/(\[[\da-f:]+\]|[\d.]+)(?::\d+)?\/?$/i.exec(value)?.[1];
  let url;
  if (host) {
    try { url = new URL(value); } catch { /* Syntactically plausible host/port but invalid URL. */ }
  }
  if (!url || !(url.hostname === '[::1]' || (isIP(host) === 4 && host.startsWith('127.')))) {
    throw new Error('--comfy-url: informe uma origem HTTP(S) de loopback, sem caminho nem credenciais.');
  }
  return url.origin;
}

async function cliVersion(provider) {
  try {
    const executable = process.platform === 'win32' ? `${provider}.exe` : provider;
    const { stdout } = await versions(executable, ['--version'], { timeout: 5000, maxBuffer: 4096, windowsHide: true });
    return safeString(stdout.trim()) || null;
  } catch { return null; }
}

async function bundledCodexModel(requested) {
  try {
    const executable = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const { stdout } = await versions(executable, ['debug', 'models', '--bundled'], {
      timeout: 6000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    });
    const catalog = JSON.parse(stdout);
    const model = (catalog.models ?? catalog).find(item => item.slug === requested);
    return model ? { id: model.slug, source: 'codex debug models --bundled' } : null;
  } catch { return null; }
}

async function comfyInfo(endpoint) {
  try {
    const response = await fetch(`${endpoint}/system_stats`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (!response.ok) return null;
    const { system, devices } = await response.json();
    return {
      version: safeString(system?.comfyui_version), pytorch: safeString(system?.pytorch_version),
      devices: Array.isArray(devices) ? devices.map(device => ({ name: safeString(device?.name),
        vramBytes: Number.isSafeInteger(device?.vram_total) && device.vram_total > 0 ? device.vram_total : null })) : null,
    };
  } catch { return null; }
}

async function sourceHashes() {
  const paths = ['tools/benchmark-forge.mjs', 'src/agents.mjs', 'src/audio.mjs', 'src/comfy.mjs',
    'src/forge.mjs', 'src/spatial.mjs', 'src/visual.mjs'];
  return Object.fromEntries(await Promise.all(paths.map(async path => [path,
    sha256(await readFile(new URL(`../${path}`, import.meta.url)))])));
}

function comfyModels(plan) {
  return Array.isArray(plan?.stages) ? plan.stages.flatMap(stage => Object.entries(stage?.workflow ?? {}).flatMap(([node, spec]) =>
    Object.entries(spec?.inputs ?? {}).flatMap(([input, value]) =>
      typeof value === 'string' && /\.(safetensors|ckpt|gguf|pth|pt|bin)$/i.test(value)
        ? [{ stage: stage.id, node, input, value }] : []))) : [];
}

async function makeCases(values, fixture, selected, tasks) {
  const plans = new Map();
  for (const spec of values['comfy-plan'] ?? []) {
    const match = /^([^=]+)=(.+)$/.exec(spec);
    if (!match || !selected.includes('comfy') || !tasks.includes(match[1]) || plans.has(match[1])) {
      throw new Error(`--comfy-plan: use TAREFA=PLANO.json para uma tarefa Comfy selecionada, sem duplicatas (${spec}).`);
    }
    plans.set(match[1], { source: resolve(match[2]), bytes: await readFile(match[2]) });
  }
  const models = Object.fromEntries(['claude', 'codex'].map(provider => {
    const model = values[`${provider}-model`];
    if (selected.includes(provider) ? !modelId.test(model ?? '') : model !== undefined) {
      throw new Error(`--${provider}-model: informe um ID explícito somente com --provider ${provider}.`);
    }
    return [provider, model ?? null];
  }));
  const licenses = values.licenses ? await readJson(values.licenses) : {};
  if (!object(licenses)) throw new Error('--licenses: informe um objeto por ID de caso.');
  const cases = [], skipped = [];
  const recipeFiles = new Map();
  for (const task of tasks) for (const provider of selected) {
    const id = `${provider}:${task}`;
    const taskSpec = fixture.tasks[task];
    const { comfy, recipeFile } = taskSpec;
    let recipe;
    let plan = null;
    let input = null;
    if (provider === 'recipe') {
      let source = `examples/benchmark.json#tasks/${task}/recipe`;
      recipe = taskSpec.recipe;
      if (recipeFile) {
        if (!recipeFiles.has(recipeFile)) recipeFiles.set(recipeFile, await readJson(new URL(recipeFile, fixtures)));
        recipe = recipeFiles.get(recipeFile)[task];
        source = `examples/${recipeFile}#${task}`;
      }
      input = { source, sha256: sha256(json(recipe)) };
    }
    if (provider === 'comfy') {
      let declared = plans.get(task);
      if (!declared && comfy) declared = { source: `examples/${comfy}`, bytes: await readFile(new URL(comfy, fixtures)) };
      if (!declared) { skipped.push({ id, task, provider, reason: 'Sem plano Comfy para a tarefa; use --comfy-plan.' }); continue; }
      plan = JSON.parse(declared.bytes.toString('utf8'));
      input = { source: declared.source, sha256: sha256(declared.bytes), modelFilesDeclared: comfyModels(plan) };
    }
    const declaredLicenses = Object.hasOwn(licenses, id) ? licenses[id] : null;
    if (Object.hasOwn(licenses, id) && (!Array.isArray(declaredLicenses) || !declaredLicenses.length
        || !declaredLicenses.every(item => object(item) && ['component', 'license', 'source'].every(key => label(item[key]))))) {
      throw new Error(`--licenses: ${id} precisa de component, license e source em cada declaração.`);
    }
    cases.push({ info: { id, provider, task, requestedModel: models[provider] ?? null, input, licenses: declaredLicenses }, recipe, plan });
  }
  for (const id of Object.keys(licenses)) if (!cases.some(item => item.info.id === id)) throw new Error(`--licenses: caso não executado: ${id}.`);
  if (!cases.length) throw new Error('Nenhuma combinação selecionada é executável. Informe um --comfy-plan para a tarefa.');
  return { cases, skipped };
}

const pngSignature = 0x89504e470d0a1a0an;
const pngRenderChunks = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'sRGB', 'iCCP', 'cHRM', 'sBIT', 'cICP', 'mDCV', 'cLLI', 'pHYs', 'acTL', 'fcTL', 'fdAT']);

function alphaMetrics(rows, width, height, channels, type, transparency) {
  const stride = width * channels + 1;
  let visible = 0, opaque = 0, left = width, right = -1, top = height, bottom = -1;
  for (let y = 0, start = 0; y < height; y++, start += stride) {
    const filter = rows[start];
    if (filter > 4) throw new Error('Filtro PNG inválido.');
    if (filter) for (let i = 1; i < stride; i++) {
      const at = start + i;
      const a = i > channels ? rows[at - channels] : 0;
      const b = y ? rows[at - stride] : 0;
      const c = y && i > channels ? rows[at - stride - channels] : 0;
      let prediction;
      if (filter === 1) prediction = a;
      else if (filter === 2) prediction = b;
      else if (filter === 3) prediction = (a + b) >> 1;
      else {
        const p = a + b - c, da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c);
        prediction = da <= db && da <= dc ? a : db <= dc ? b : c;
      }
      rows[at] += prediction;
    }
    for (let x = 0, i = start + 1; x < width; x++, i += channels) {
      const alpha = type === 4 || type === 6 ? rows[i + channels - 1]
        : type === 3 ? transparency?.[rows[i]] ?? 255
        : transparency?.every((sample, j) => sample === rows[i + j]) ? 0 : 255;
      if (alpha === 255) opaque++;
      if (!alpha) continue;
      visible++;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
    }
  }
  return { visibleFraction: visible / (width * height), opaqueFraction: opaque / (width * height),
    transparentFraction: (width * height - visible) / (width * height),
    visibleBounds: visible ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } : null };
}

function png(bytes, blind) {
  if (bytes.length < 33 || bytes.readBigUInt64BE(0) !== pngSignature || bytes.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('Cabeçalho PNG inválido.');
  }
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const depth = bytes[24], type = bytes[25];
  if (!width || !height) throw new Error('Dimensões PNG inválidas.');
  const kept = blind ? [bytes.subarray(0, 8)] : null;
  const data = [];
  let hasEnd = false, transparency, hasMetadata = false;
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at), name = bytes.toString('ascii', at + 4, at + 8), next = at + length + 12;
    if (next > bytes.length) throw new Error('Chunk PNG truncado.');
    const payload = bytes.subarray(at + 8, next - 4);
    if (name === 'IDAT') data.push(payload);
    if (name === 'tRNS') transparency = payload;
    if (pngRenderChunks.has(name)) kept?.push(bytes.subarray(at, next));
    else hasMetadata = true;
    at = next;
    if (name === 'IEND') { hasEnd = at === bytes.length; break; }
  }
  if (!hasEnd || !data.length) throw new Error('PNG incompleto.');
  const channels = [1, 0, 3, 1, 2, 0, 4][type];
  let alpha = null;
  if (!transparency && (type === 0 || type === 2 || type === 3)) {
    alpha = { visibleFraction: 1, opaqueFraction: 1, transparentFraction: 0, visibleBounds: { x: 0, y: 0, width, height } };
  } else if (channels && depth === 8 && bytes[28] === 0 && (width * channels + 1) * height <= 32 * 1024 * 1024) {
    if (transparency && (type === 0 || type === 2)) {
      if (transparency.length !== channels * 2) throw new Error('Transparência PNG inválida.');
      transparency = Array.from({ length: channels }, (_, i) => transparency.readUInt16BE(2 * i));
    }
    const expected = (width * channels + 1) * height;
    const rows = inflateSync(data.length === 1 ? data[0] : Buffer.concat(data), { maxOutputLength: expected });
    if (rows.length !== expected) throw new Error('Comprimento das linhas PNG inválido.');
    alpha = alphaMetrics(rows, width, height, channels, type, transparency);
  }
  return { metrics: { width, height, bitDepth: depth, visibleFraction: null, opaqueFraction: null,
    transparentFraction: null, visibleBounds: null, ...alpha }, media: kept && hasMetadata ? Buffer.concat(kept) : bytes };
}

function wav(bytes, blind) {
  if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE'
      || bytes.readUInt32LE(4) !== bytes.length - 8) throw new Error('Cabeçalho WAV inválido.');
  const kept = blind ? [] : null;
  let format, samples, samplerLoops = null, cues = null, keptLength = 12;
  for (let at = 12; at < bytes.length;) {
    if (at + 8 > bytes.length) throw new Error('Chunk WAV truncado.');
    const name = bytes.toString('ascii', at, at + 4), length = bytes.readUInt32LE(at + 4), next = at + 8 + length + (length & 1);
    if (next > bytes.length) throw new Error('Chunk WAV truncado.');
    const chunk = bytes.subarray(at + 8, at + 8 + length);
    if (name === 'fmt ') format = chunk;
    else if (name === 'data') samples = chunk;
    else if (name === 'smpl' && length >= 36) samplerLoops = chunk.readUInt32LE(28);
    else if (name === 'cue ' && length >= 4) cues = chunk.readUInt32LE(0);
    if (kept && ['fmt ', 'data', 'fact'].includes(name)) { kept.push(bytes.subarray(at, next)); keptLength += next - at; }
    at = next;
  }
  if (!format || format.length < 16 || !samples) throw new Error('WAV não contém formato e amostras.');
  const encoding = format.readUInt16LE(0), channels = format.readUInt16LE(2), sampleRate = format.readUInt32LE(4);
  const blockAlign = format.readUInt16LE(12), bitsPerSample = format.readUInt16LE(14);
  if (!channels || !sampleRate || !blockAlign) throw new Error('Formato WAV inválido.');
  const uncompressed = encoding === 1 || encoding === 3;
  const frames = uncompressed ? samples.length / blockAlign : null;
  if (uncompressed && !Number.isInteger(frames)) throw new Error('WAV contém amostra parcial.');
  let peak = null, rms = null, fullScaleSamples = null;
  if (encoding === 1 && bitsPerSample === 16 && blockAlign === channels * 2 && samples.length) {
    let max = 0, squares = 0, clips = 0;
    for (let i = 0; i < samples.length; i += 2) {
      const sample = samples.readInt16LE(i);
      max = Math.max(max, Math.abs(sample));
      squares += sample * sample;
      if (sample === -32768 || sample === 32767) clips++;
    }
    peak = max / 32768;
    rms = Math.sqrt(squares / (samples.length / 2)) / 32768;
    fullScaleSamples = clips;
  }
  let media = bytes;
  if (kept && keptLength !== bytes.length) {
    const head = Buffer.from(bytes.subarray(0, 12));
    head.writeUInt32LE(keptLength - 8, 4);
    media = Buffer.concat([head, ...kept], keptLength);
  }
  return { metrics: { encoding, channels, sampleRate, bitsPerSample, frames,
    durationSeconds: frames === null ? null : frames / sampleRate, peak, rms, fullScaleSamples, cues, samplerLoops }, media };
}

function glb(bytes, blind) {
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'glTF' || bytes.readUInt32LE(4) !== 2
      || bytes.readUInt32LE(8) !== bytes.length || bytes.toString('ascii', 16, 20) !== 'JSON') throw new Error('Cabeçalho GLB inválido.');
  const jsonEnd = 20 + bytes.readUInt32LE(12);
  if (jsonEnd > bytes.length || jsonEnd % 4) throw new Error('Chunk JSON de GLB inválido.');
  const doc = JSON.parse(bytes.toString('utf8', 20, jsonEnd));
  const { asset, scenes = [], nodes = [], meshes = [], accessors = [], materials = [], textures = [], skins = [], animations = [] } = doc;
  if (asset?.version !== '2.0') throw new Error('Versão glTF inválida.');
  const triangleCounts = meshes.map(mesh => mesh.primitives.reduce((sum, primitive) => {
    const mode = primitive.mode ?? 4;
    if (![4, 5, 6].includes(mode)) return sum;
    const count = accessors[primitive.indices ?? primitive.attributes?.POSITION]?.count;
    if (!Number.isSafeInteger(count) || count < 0 || (mode === 4 && count % 3)) throw new Error('Contagem de triângulos GLB inválida.');
    return sum + (mode === 4 ? count / 3 : Math.max(0, count - 2));
  }, 0));
  let triangles = null;
  const roots = scenes[doc.scene ?? 0]?.nodes;
  if (Array.isArray(roots)) {
    const visited = new Set(), pending = [...roots];
    triangles = 0;
    while (pending.length) {
      const index = pending.pop();
      const node = nodes[index];
      if (!node || visited.has(index)) throw new Error('Hierarquia GLB inválida.');
      visited.add(index);
      if (node.children) for (const child of node.children) pending.push(child);
      if (node.mesh === undefined) continue;
      const count = triangleCounts[node.mesh];
      if (count === undefined) throw new Error('Nó GLB referencia malha ausente.');
      const instancing = node.extensions?.EXT_mesh_gpu_instancing;
      const copies = instancing ? accessors[Object.values(instancing.attributes ?? {})[0]]?.count : 1;
      if (!Number.isSafeInteger(copies) || copies < 1) throw new Error('Contagem de instâncias GLB inválida.');
      triangles += count * copies;
    }
  }
  let media = bytes;
  if (blind) {
    for (const item of [...(doc.buffers ?? []), ...(doc.images ?? [])]) {
      if (item.uri !== undefined && !(typeof item.uri === 'string' && item.uri.startsWith('data:'))) {
        throw new Error('A revisão exige GLB autocontido, sem URI externa.');
      }
    }
    delete asset.generator;
    delete asset.copyright;
    delete asset.extras;
    delete doc.extras;
    for (const collection of Object.values(doc)) if (Array.isArray(collection)) for (const item of collection) {
      if (!object(item)) continue;
      delete item.name;
      delete item.extras;
      if (Array.isArray(item.primitives)) for (const primitive of item.primitives) delete primitive.extras;
    }
    const text = JSON.stringify(doc);
    const jsonBytes = Buffer.byteLength(text);
    const padding = (4 - jsonBytes % 4) % 4;
    const head = Buffer.alloc(20 + jsonBytes + padding, 32);
    bytes.copy(head, 0, 0, 20);
    head.writeUInt32LE(head.length + bytes.length - jsonEnd, 8);
    head.writeUInt32LE(jsonBytes + padding, 12);
    head.write(text, 20, jsonBytes);
    media = Buffer.concat([head, bytes.subarray(jsonEnd)]);
  }
  return { metrics: { triangles, nodes: nodes.length, meshes: meshes.length, materials: materials.length,
    textures: textures.length, skins: skins.length, animations: animations.length }, media };
}

const inspection = { png, wav, glb };

function sidecar(name, bytes) {
  const doc = JSON.parse(bytes.toString('utf8'));
  if (name === 'atlas.json') {
    return { width: doc.frameWidth, height: doc.frameHeight, frames: doc.frames.length, events: doc.events.length,
      durationMs: doc.totalDurationMs, playback: { width: doc.frameWidth, height: doc.frameHeight,
        durationMs: doc.totalDurationMs, frames: doc.frames } };
  }
  if (name === 'map.json') {
    return { mapWidth: doc.width, mapHeight: doc.height, layers: doc.layers.length,
      tileWidth: doc.tilewidth, tileHeight: doc.tileheight, map: doc };
  }
  return { regions: doc.regions?.length ?? null };
}

const sidecarNames = new Set(['atlas.json', 'map.json', 'hud.json', 'scene2d.json']);

async function generate(run, item, round, jobRoot, endpoint, timeoutMs) {
  const { info, recipe, plan } = item;
  const initial = run.tasks[info.task].brief;
  const brief = { ...initial, seed: initial.seed + round - 1 };
  const attempt = { id: `${info.id}:${round}`, caseId: info.id, round, seed: brief.seed,
    status: 'failed', review: null, jobId: null, elapsedMs: null, wallMs: null, metadata: null,
    cost: null, recipeSha256: null, planSha256: null, artifacts: [], faults: [] };
  const start = performance.now();
  try {
    const input = { brief, provider: info.provider, model: info.requestedModel ?? undefined,
      recipe: info.provider === 'recipe' ? recipe : undefined, plan: plan ?? undefined };
    const { job, request } = await createJob(input, jobRoot);
    attempt.jobId = job.id;
    const result = await performJob(job, request, { root: jobRoot, endpoint, timeoutMs });
    attempt.status = result.status;
    attempt.elapsedMs = result.elapsedMs ?? null;
    attempt.metadata = result.metadata ?? null;
    attempt.cost = result.metadata?.cost ?? null;
    attempt.artifacts = (result.artifacts ?? []).map(item => ({ ...item, metrics: null }));
    attempt.recipeSha256 = attempt.artifacts.find(artifact => artifact.name === 'recipe.json')?.sha256 ?? null;
    attempt.planSha256 = attempt.artifacts.find(artifact => artifact.name === 'comfy.plan.json')?.sha256 ?? null;
    if (result.status !== 'ready') attempt.faults.push({ stage: 'generation', message: result.error });
  } catch (error) {
    attempt.faults.push({ stage: 'generation', message: message(error) });
  }
  attempt.wallMs = Math.round(performance.now() - start);
  return attempt;
}

const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

function animationPreview(id, file, { width, height, durationMs, frames }) {
  const position = ({ x, y }) => `background-position:${-x}px ${-y}px`;
  const keyframes = frames.map(frame => `${100 * frame.startMs / durationMs}%{${position(frame)}}`);
  const key = `atlas-${id}`;
  return `<details><summary>Reproduzir atlas (${durationMs} ms)</summary><style>@keyframes ${key}{${keyframes.join('')}100%{${position(frames.at(-1))}}}</style><div role="img" aria-label="Prévia do atlas" style="width:${width}px;height:${height}px;background-image:url('${file}');image-rendering:pixelated;animation:${key} ${durationMs}ms steps(1,end) infinite"></div></details>`;
}

async function publishMap(folder, map, image) {
  for (const layer of map.layers) layer.name = `Layer ${layer.id}`;
  map.tilesets[0].image = image;
  await writeFile(join(folder, 'map.json'), json(map), { flag: 'wx' });
}

async function reviewPack(output, run, jobRoot) {
  const root = join(output, 'review');
  await mkdir(root);
  const items = [];
  const tasks = new Map(run.cases.map(item => [item.id, item.task]));
  const shuffle = run.attempts.map(attempt => ({ attempt, id: randomUUID() })).sort((a, b) => a.id.localeCompare(b.id));
  for (const { attempt, id } of shuffle) {
    const task = tasks.get(attempt.caseId);
    const extension = extensions[task];
    const media = [];
    const ready = attempt.status === 'ready';
    const folder = join(root, id);
    let packFailed = false;
    let playback, map;
    for (const artifact of attempt.artifacts) {
      const type = ext(artifact.name);
      const inspect = inspection[type];
      const isSidecar = sidecarNames.has(artifact.name);
      if (!inspect && !isSidecar) continue;
      const primary = ready && type === extension;
      try {
        const original = await readFile(join(jobRoot, attempt.jobId, artifact.name));
        if (sha256(original) !== artifact.sha256) throw new Error('Conteúdo não corresponde ao manifesto do job.');
        if (isSidecar) {
          const { playback: frames, map: tiled, ...metrics } = sidecar(artifact.name, original);
          artifact.metrics = metrics;
          playback ??= frames;
          map ??= tiled;
          continue;
        }
        const result = inspect(original, primary);
        artifact.metrics = result.metrics;
        if (!primary) continue;
        if (!media.length) await mkdir(folder);
        const file = `asset-${media.length + 1}.${extension}`;
        await writeFile(join(folder, file), result.media, { flag: 'wx' });
        media.push({ file: `${id}/${file}`, type: extension });
      } catch (error) {
        attempt.faults.push({ stage: 'inspection', artifact: artifact.name, message: message(error) });
        if (primary) packFailed = true;
      }
    }
    if (ready && (!media.length || packFailed)) {
      if (!packFailed) attempt.faults.push({ stage: 'review-pack', message: `O job não entregou ${extension.toUpperCase()} para esta tarefa.` });
      await rm(folder, { recursive: true, force: true });
    } else if (ready) {
      attempt.review = { id };
      if (map && media.length === 1) await publishMap(folder, map, 'asset-1.png');
      items.push({ id, task, media, playback, hasMap: Boolean(map && media.length === 1) });
    }
  }
  const mediaHtml = ({ id, task, media, playback, hasMap }) => media.map(({ file, type }, index) => {
    if (type === 'png') return `<a href="${file}"><img src="${file}" alt="Asset 2D"></a>`
      + (index === 0 && playback ? animationPreview(id, file, playback) : '')
      + (index === 0 && hasMap ? `<br><a href="${id}/map.json" download>Baixar mapa Tiled</a> junto com a PNG no mesmo diretório.` : '');
    if (type === 'wav') return `<audio controls preload="none"${task === 'music' ? ' loop' : ''} src="${file}"></audio>`;
    return `<a href="${file}" download>Baixar GLB</a> para abrir no seu visualizador 3D.`;
  }).join('<br>');
  const sections = Object.entries(run.tasks).map(([task, { brief, review }]) => `<section><h2>${escape(task)}</h2>
<p>${escape(brief.prompt)}</p><ul>${review.map(line => `<li>${escape(line)}</li>`).join('')}</ul>
${items.filter(item => item.task === task).map(item => `<article><h3>${item.id}</h3>${mediaHtml(item)}</article>`).join('\n') || '<p>Nenhuma amostra disponível.</p>'}</section>`);
  await writeFile(join(root, 'index.html'), `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Revisão cega de assets</title><style>body{font:1rem system-ui;max-width:52rem;margin:2rem auto;padding:0 1rem}article{border-block-start:1px solid #888;padding:.25rem 0 1rem}img{max-width:100%;height:auto;image-rendering:pixelated;background:repeating-conic-gradient(#bbb 0% 25%,#eee 0% 50%) 0/8px 8px}h3{font:1rem monospace;overflow-wrap:anywhere}</style>
<h1>Revisão cega de assets</h1><p>Compare cada amostra com o brief da própria tarefa. Aceite só se puder usar o asset sem ajustes. Meça o tempo ativo de cada revisão e copie os vereditos para <a href="ratings.json">ratings.json</a>: <code>accepted</code> (true/false), <code>reviewSeconds</code> (segundos ou null) e <code>notes</code> (opcional). Deixe <code>accepted: null</code> se ainda não avaliou. Não tente identificar a origem pelos arquivos.</p>
${sections.join('\n')}<p>Se uma tentativa tiver mais de um arquivo, avalie a entrega como um conjunto.</p></html>\n`);
  await saveJson(join(root, 'ratings.json'), items.map(({ id }) => ({ id, accepted: null, reviewSeconds: null, notes: '' })));
}

async function runBenchmark(values) {
  if (!values.output) throw new Error('run exige --output PASTA_NOVA.');
  const bytes = await readFile(new URL('benchmark.json', fixtures));
  const fixture = JSON.parse(bytes.toString('utf8'));
  const selected = select(values.provider ?? ['recipe'], providers, 'provider');
  const defaults = selected.every(provider => provider === 'recipe') ? Object.keys(fixture.tasks) : fixture.comparisonTasks;
  const tasks = select(values.task ?? defaults, Object.keys(fixture.tasks), 'task');
  const repeat = positiveInt(values.repeat, 'repeat', 1, 100);
  const timeoutMs = positiveInt(values.timeout, 'timeout', undefined, 3_600_000);
  if (values['comfy-url'] && !selected.includes('comfy')) throw new Error('--comfy-url requer --provider comfy.');
  const { cases, skipped } = await makeCases(values, fixture, selected, tasks);
  const endpoint = cases.some(item => item.info.provider === 'comfy')
    ? loopback(values['comfy-url'] ?? process.env.FORGE_COMFY_URL ?? 'http://127.0.0.1:8188') : undefined;
  const output = resolve(values.output);
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output);
  const startedAt = new Date().toISOString();
  const [sources, claude, codex, codexBundledModel, comfy] = await Promise.all([
    sourceHashes(), selected.includes('claude') ? cliVersion('claude') : null, selected.includes('codex') ? cliVersion('codex') : null,
    selected.includes('codex') ? bundledCodexModel(values['codex-model']) : null, endpoint ? comfyInfo(endpoint) : null,
  ]);
  const cpu = cpus();
  const run = { version: 1, fixtureVersion: fixture.version, fixtureSha256: sha256(bytes), startedAt, finishedAt: null,
    repeat, seedSchedule: 'brief.seed + round - 1 (1-based)',
    timeoutMs: { claude: timeoutMs ?? 180_000, codex: timeoutMs ?? 180_000, comfy: timeoutMs ?? 360_000 },
    host: { platform: process.platform, arch: process.arch, node: process.version, cpu: cpu[0]?.model ?? null, threads: cpu.length },
    sources, providerProvenance: { claude, codex, codexBundledModel, comfy: endpoint ? { endpoint, system: comfy } : null },
    tasks: Object.fromEntries(tasks.map(task => [task, { brief: fixture.tasks[task].brief, review: fixture.tasks[task].review }])),
    cases: cases.map(item => item.info), skipped, attempts: [] };
  const jobRoot = join(output, 'jobs');
  const manifest = join(output, 'run.json');
  await saveJson(manifest, run);
  for (let round = 1; round <= repeat; round++) for (const item of cases) {
    const attempt = await generate(run, item, round, jobRoot, endpoint, timeoutMs);
    run.attempts.push(attempt);
    await saveJson(manifest, run);
    console.log(`${attempt.id}: ${attempt.status} (${attempt.wallMs} ms)`);
  }
  await reviewPack(output, run, jobRoot);
  run.finishedAt = new Date().toISOString();
  await saveJson(manifest, run);
  await saveJson(join(output, 'summary.json'), makeSummary(run, new Map(), {}));
  console.log(`Relatório: ${manifest}\nRevisão: ${join(output, 'review', 'index.html')}`);
  if (run.attempts.some(attempt => !attempt.review || attempt.faults.length)) process.exitCode = 1;
}

async function readRatings(paths, run) {
  const known = new Set(run.attempts.flatMap(attempt => attempt.review ? [attempt.review.id] : []));
  const ratings = new Map();
  for (const path of paths) {
    const entries = await readJson(path);
    if (!Array.isArray(entries)) throw new Error(`${path}: esperado um array de avaliações.`);
    const seen = new Set();
    for (const item of entries) {
      if (!object(item) || !known.has(item.id) || seen.has(item.id) || ![true, false, null].includes(item.accepted)
          || (item.reviewSeconds != null && (!nonnegative(item.reviewSeconds) || item.accepted === null))
          || (item.notes != null && typeof item.notes !== 'string')) throw new Error(`${path}: avaliação inválida ou ID desconhecido/repetido: ${item?.id ?? '?'}.`);
      seen.add(item.id);
      if (item.accepted === null) continue;
      if (ratings.has(item.id)) throw new Error(`Avaliação final repetida: ${item.id}.`);
      ratings.set(item.id, { accepted: item.accepted, reviewSeconds: item.reviewSeconds ?? null, notes: item.notes ?? null });
    }
  }
  return ratings;
}

function median(values) {
  values = values.filter(value => value !== null).sort((a, b) => a - b);
  if (!values.length) return null;
  const middle = values.length >> 1;
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function makeSummary(run, ratings, costs) {
  const outcomes = run.attempts.map(attempt => ({ id: attempt.id, caseId: attempt.caseId, reviewId: attempt.review?.id ?? null,
    verdict: attempt.review ? ratings.get(attempt.review.id) ?? null : null,
    generationCost: Object.hasOwn(costs, attempt.id) ? costs[attempt.id] : attempt.cost }));
  return { version: 1, runStartedAt: run.startedAt, skipped: run.skipped, cases: run.cases.map(item => {
    const attempts = run.attempts.filter(attempt => attempt.caseId === item.id);
    const data = outcomes.filter(attempt => attempt.caseId === item.id);
    const reviewable = data.filter(attempt => attempt.reviewId !== null).length;
    const verdicts = data.flatMap(attempt => attempt.verdict ? [attempt.verdict] : []);
    const accepted = verdicts.filter(verdict => verdict.accepted).length;
    const timed = verdicts.flatMap(verdict => verdict.reviewSeconds === null ? [] : [verdict.reviewSeconds]);
    const knownCosts = data.flatMap(attempt => attempt.generationCost ? [attempt.generationCost] : []);
    const currencies = new Set(knownCosts.map(cost => cost.currency));
    const sum = knownCosts.reduce((total, cost) => total + cost.amount, 0);
    const totalCost = attempts.length && knownCosts.length === attempts.length && currencies.size === 1 && Number.isFinite(sum)
      ? { amount: sum, currency: [...currencies][0] } : null;
    const complete = verdicts.length === reviewable;
    return { id: item.id, task: item.task, provider: item.provider, requestedModel: item.requestedModel,
      reportedModels: [...new Set(attempts.flatMap(attempt => attempt.metadata?.reportedModels ?? []))],
      attempts: attempts.length, generated: attempts.filter(attempt => attempt.status === 'ready').length,
      faulted: attempts.filter(attempt => attempt.faults.length).length,
      reviewable, reviewed: verdicts.length, unrated: reviewable - verdicts.length, accepted, rejected: verdicts.length - accepted,
      acceptanceRate: complete && attempts.length ? accepted / attempts.length : null,
      acceptanceRateAmongReviewed: verdicts.length ? accepted / verdicts.length : null,
      medianWallMs: median(attempts.map(attempt => attempt.wallMs)), medianForgeMs: median(attempts.map(attempt => attempt.elapsedMs)),
      timedReviews: timed.length, medianReviewSeconds: median(timed),
      totalReviewSeconds: complete && timed.length && timed.length === verdicts.length ? timed.reduce((a, b) => a + b, 0) : null,
      costsKnown: knownCosts.length, totalGenerationCost: totalCost,
      generationCostPerAccepted: complete && totalCost && accepted ? { ...totalCost, amount: totalCost.amount / accepted } : null };
  }), outcomes };
}

async function summarize(values) {
  if (!values.run) throw new Error('summarize exige --run PASTA.');
  const output = resolve(values.run);
  const run = await readJson(join(output, 'run.json'));
  if (run.version !== 1 || !run.finishedAt) throw new Error('O manifesto não é de uma execução de benchmark finalizada.');
  const ratings = await readRatings(values.ratings ?? [], run);
  const costs = values.costs ? await readJson(values.costs) : {};
  if (!object(costs)) throw new Error('--costs: informe um objeto por ID de tentativa.');
  const known = new Set(run.attempts.map(attempt => attempt.id));
  for (const [id, item] of Object.entries(costs)) {
    if (!known.has(id) || !object(item) || !nonnegative(item.amount) || typeof item.currency !== 'string'
        || !/^[A-Z]{3}$/.test(item.currency) || !label(item.source)) throw new Error(`--costs: custo inválido ou ID de tentativa desconhecido: ${id}.`);
  }
  const path = join(output, 'summary.json');
  await saveJson(path, makeSummary(run, ratings, costs));
  console.log(`Resumo: ${path}`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['--help', '-h', 'help'].includes(command)) { process.stdout.write(usage); return; }
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) { process.stdout.write(usage); return; }
  if (command === 'run') {
    const { values } = parseArgs({ args, options: {
      output: { type: 'string' }, repeat: { type: 'string' }, task: { type: 'string', multiple: true },
      provider: { type: 'string', multiple: true }, 'claude-model': { type: 'string' }, 'codex-model': { type: 'string' },
      'comfy-url': { type: 'string' }, 'comfy-plan': { type: 'string', multiple: true },
      timeout: { type: 'string' }, licenses: { type: 'string' },
    } });
    return runBenchmark(values);
  }
  if (command === 'summarize') {
    const { values } = parseArgs({ args, options: {
      run: { type: 'string' }, ratings: { type: 'string', multiple: true }, costs: { type: 'string' },
    } });
    return summarize(values);
  }
  throw new Error(`Comando inválido.\n\n${usage}`);
}

await main().catch(error => { console.error(message(error)); process.exitCode = 1; });
