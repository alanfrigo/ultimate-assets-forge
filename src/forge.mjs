import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renderVisual, visualSchemas } from './visual.mjs';
import { renderSpatial, spatialSchemas } from './spatial.mjs';
import { renderAudio, audioSchemas } from './audio.mjs';
import { generateRecipe } from './agents.mjs';
import { runComfy } from './comfy.mjs';
import { deliveryCategory, nativeComfySupported, verifyNativeDelivery } from './delivery.mjs';

const formats = Object.freeze({ ...visualSchemas, ...spatialSchemas, ...audioSchemas });
const providers = new Set(['recipe', 'claude', 'codex', 'comfy']);
const assetName = /^[a-z0-9][a-z0-9._-]{0,150}\.[a-z0-9]+$/i;
const jobId = /^\d{13}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const kinds = Object.keys(formats);
const exampleFiles = ['visual', 'spatial', 'audio'];

export const mime = Object.freeze({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  wav: 'audio/wav', flac: 'audio/flac', mp3: 'audio/mpeg', opus: 'audio/ogg', ogg: 'audio/ogg',
  glb: 'model/gltf-binary', json: 'application/json',
});

export async function loadExamples() {
  const files = await Promise.all(exampleFiles.map(name => readFile(new URL(`../examples/${name}.json`, import.meta.url), 'utf8')));
  return Object.assign({}, ...files.map(text => JSON.parse(text)));
}

export function schemaFor(kind) {
  if (!Object.hasOwn(formats, kind)) throw new Error(`Categoria inválida. Use: ${kinds.join(', ')}.`);
  return formats[kind];
}

export function agentCatalog(kind, examples) {
  if (kind !== undefined) {
    schemaFor(kind);
    return { ...deliveryCategory(kind), example: examples[kind] };
  }
  return { schemaVersion: 1, providers: [...providers], categories: kinds.map(deliveryCategory), review: {
    selection: 'Compare candidatos contra o brief no tamanho de jogo. Preserve o melhor anterior se uma revisão empatar, regredir ou não passar tecnicamente.',
    approval: 'O quality.json mede o master nativo, não aprova arte, licença ou importação na engine.',
    stages3d: 'Aprove uma imagem pelo SHA-256 antes de reconstruir e pintar. A fase completa registra a pintura, não aprovação de produção.',
  } };
}

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function artDirection(value) {
  if (value === undefined) return undefined;
  if (!object(value) || Object.keys(value).some(key => key !== 'excerpt' && key !== 'source')) {
    throw new Error('Art bible: informe um objeto com excerpt e, opcionalmente, source.');
  }
  const { excerpt, source } = value;
  if (typeof excerpt !== 'string' || !excerpt.trim() || excerpt.length > 4000) {
    throw new Error('Art bible: excerpt deve conter texto e ter no máximo 4000 caracteres.');
  }
  if (source !== undefined && (typeof source !== 'string' || !source.trim() || source.length > 200)) {
    throw new Error('Art bible: source deve ser um rótulo de até 200 caracteres.');
  }
  return { excerpt: excerpt.trim(), ...(source !== undefined && { source: source.trim() }) };
}

export function parseRequest(input) {
  if (!object(input) || !object(input.brief)) throw new Error('Informe um objeto brief.');
  const { name, kind, style = '', prompt = '', seed = 0 } = input.brief;
  const { provider = 'recipe', recipe, plan, model, delivery } = input;
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error('Nome: use 1–64 caracteres, com letras minúsculas ASCII, números e hífen.');
  if (typeof kind !== 'string') throw new Error('Informe a categoria.');
  schemaFor(kind);
  if (typeof style !== 'string' || style.length > 120) throw new Error('Estilo: máximo de 120 caracteres.');
  if (typeof prompt !== 'string' || prompt.length > 6000) throw new Error('Prompt: máximo de 6000 caracteres.');
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Seed: informe um inteiro entre 0 e 4294967295.');
  if (!providers.has(provider)) throw new Error('Provedor: use recipe, claude, codex ou comfy.');
  if (provider === 'recipe' && !object(recipe)) throw new Error('Informe uma receita JSON.');
  if (provider === 'comfy' && !object(plan)) throw new Error('Informe um plano ComfyUI exportado para a API.');
  if ((provider === 'claude' || provider === 'codex') && !prompt.trim()) throw new Error('Escreva um prompt para o agente.');
  if (model !== undefined && ((provider !== 'claude' && provider !== 'codex') || typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,119}$/.test(model))) throw new Error('Modelo inválido ou incompatível com o provedor.');
  const artBible = artDirection(input.brief.artBible);
  if (delivery !== undefined && delivery !== 'native') throw new Error('Entrega: use native ou omita o campo.');
  if (provider === 'comfy') {
    if (delivery === 'native' && !nativeComfySupported(kind)) {
      throw new Error('Entrega nativa 2D requer uma receita com os metadados do Forge; use ComfyUI como referência visual.');
    }
    if (artBible && !(Array.isArray(plan.stages) && plan.stages.some(stage =>
      Array.isArray(stage?.bindings) && stage.bindings.some(binding => binding?.from === 'prompt')))) {
      throw new Error('Art bible no ComfyUI requer um binding from: prompt para influenciar o grafo.');
    }
  }
  return { brief: { name, kind, style, prompt, seed, ...(artBible && { artBible }) },
    provider, recipe, plan, model, ...(delivery && { delivery }) };
}

function json(value) { return Buffer.from(`${JSON.stringify(value, null, 2)}\n`); }
function directory(root, id) {
  if (!jobId.test(id)) throw new Error('ID de job inválido.');
  return join(root, id);
}

async function save(job, root) {
  const folder = directory(root, job.id);
  const temporary = join(folder, '.job.next');
  await writeFile(temporary, json(job));
  await rename(temporary, join(folder, 'job.json'));
}

export async function createJob(input, root) {
  const request = parseRequest(input);
  const id = `${Date.now()}-${randomUUID()}`;
  await mkdir(root, { recursive: true });
  await mkdir(directory(root, id));
  const job = { id, status: 'running', brief: request.brief, provider: request.provider, startedAt: new Date().toISOString() };
  if (request.delivery) job.delivery = request.delivery;
  await save(job, root);
  return { job, request };
}

export async function failJob(job, root, error) {
  const failed = { ...job, status: 'failed', finishedAt: new Date().toISOString(), error: String(error?.message ?? error).slice(0, 1500) };
  await save(failed, root);
  return failed;
}

function artifactInfo(bytes, ext, name) {
  const invalid = () => { throw new Error(`Arquivo ${name} não é um ${ext.toUpperCase()} válido para entrega.`); };
  if (ext === 'png') {
    if (bytes.length < 33 || bytes.readBigUInt64BE(0) !== 0x89504e470d0a1a0an || bytes.toString('ascii', 12, 16) !== 'IHDR') invalid();
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height) invalid();
    return { width, height };
  }
  if (ext === 'glb' && (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'glTF' || bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length)) invalid();
  if (ext === 'wav' && (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE' || bytes.readUInt32LE(4) + 8 !== bytes.length)) invalid();
  if (ext === 'json') JSON.parse(bytes.toString('utf8'));
  return {};
}

export async function performJob(job, request, { root, endpoint, timeoutMs } = {}) {
  const start = performance.now();
  const artifacts = [];
  const used = new Set(['job.json']);
  const folder = directory(root, job.id);
  async function collect({ name, bytes }) {
    const key = name.toLowerCase();
    const ext = key.slice(key.lastIndexOf('.') + 1);
    if (!assetName.test(name) || !Object.hasOwn(mime, ext) || used.has(key) || !Buffer.isBuffer(bytes) || !bytes.length) throw new Error('Artefato sem nome, formato ou conteúdo válido.');
    const info = artifactInfo(bytes, ext, name);
    await writeFile(join(folder, name), bytes, { flag: 'wx' });
    used.add(key);
    artifacts.push({ name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), ...info });
  }
  const { brief, provider, plan, model, delivery } = request;
  let metadata, quality;
  try {
    if (provider === 'comfy') {
      await collect({ name: 'comfy.plan.json', bytes: json(plan) });
      const comfyBrief = brief.artBible ? {
        ...brief, prompt: `${brief.prompt}\n\nArt direction constraints:\n${brief.artBible.excerpt}`.trim(),
      } : brief;
      ({ metadata } = await runComfy(plan, comfyBrief, { endpoint, timeoutMs, onArtifact: collect }));
      if (!delivery) {
        const expected = Object.hasOwn(spatialSchemas, brief.kind) ? 'model/' : Object.hasOwn(audioSchemas, brief.kind) ? 'audio/' : 'image/';
        if (!artifacts.some(({ name }) => mime[name.split('.').at(-1).toLowerCase()].startsWith(expected))) {
          throw new Error(`O plano ComfyUI não entregou mídia do tipo ${expected.slice(0, -1)} para ${brief.kind}.`);
        }
      }
    } else {
      let recipe = request.recipe;
      if (provider === 'recipe') metadata = { provider, transport: 'local' };
      else ({ recipe, metadata } = await generateRecipe(provider, brief, schemaFor(brief.kind), { model, timeoutMs }));
      await collect({ name: 'recipe.json', bytes: json(recipe) });
      const render = Object.hasOwn(visualSchemas, brief.kind) ? renderVisual : Object.hasOwn(spatialSchemas, brief.kind) ? renderSpatial : renderAudio;
      for (const output of render(brief.kind, recipe, brief.seed)) await collect(output);
      if (!artifacts.some(({ name }) => !name.endsWith('.json'))) throw new Error('A receita não entregou mídia.');
    }
    if (delivery === 'native') {
      const report = await verifyNativeDelivery({ kind: brief.kind, provider, artifacts, metadata, folder });
      await collect({ name: 'quality.json', bytes: json(report) });
      quality = { status: report.status, report: 'quality.json' };
      if (report.status === 'fail') throw new Error('Entrega nativa reprovada: veja as verificações em quality.json.');
    }
    const ready = { ...job, status: 'ready', finishedAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - start),
      metadata, artifacts, ...(quality && { quality }) };
    await save(ready, root);
    return ready;
  } catch (error) {
    return failJob({ ...job, elapsedMs: Math.round(performance.now() - start), metadata, artifacts, ...(quality && { quality }) }, root, error);
  }
}

export async function readJob(root, id) {
  if (!jobId.test(id)) return null;
  try { return JSON.parse(await readFile(join(directory(root, id), 'job.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function listJobs(root) {
  const entries = await readdir(root, { withFileTypes: true });
  const ids = entries.filter(entry => entry.isDirectory() && jobId.test(entry.name)).map(entry => entry.name).sort().reverse().slice(0, 64);
  return (await Promise.all(ids.map(id => readJob(root, id)))).filter(Boolean);
}

export function pathForArtifact(root, job, name) {
  if (job?.status === 'running' || !assetName.test(name) || !job?.artifacts?.some(item => item.name === name)) return null;
  return join(directory(root, job.id), name);
}
