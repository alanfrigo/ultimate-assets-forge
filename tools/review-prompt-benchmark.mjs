import { createHash, randomBytes, randomInt } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import fixture from '../examples/prompt-benchmark.json' with { type: 'json' };
import { benchmarkFile } from '../src/benchmark-catalog.mjs';
import { enhanceAssetPrompt } from '../src/prompt-enhancement.mjs';
import { primaryPromptMedia } from '../src/prompt-benchmark-media.mjs';

const folder = 'benchmark/prompt-workflow';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const save = (path, data, options) => writeFile(path, `${JSON.stringify(data, null, 2)}\n`, options);
const providers = ['claude', 'codex', 'comfy', 'workflow'];
const usage = `Uso: node tools/review-prompt-benchmark.mjs prepare --packet DIR [--root OUT] [--provider ${providers.join('|')}] [--native-only]
     node tools/review-prompt-benchmark.mjs merge --packet DIR [--packet DIR ...] [--root OUT] --review ARQUIVO.json [...]`;

async function load(root, path) {
  const found = await benchmarkFile(root, path);
  if (!found || found.bytes > 2 * 1024 * 1024) return null;
  return json(found.path);
}

async function verify(root, path, claim) {
  const found = await benchmarkFile(root, path);
  if (!found || found.bytes !== claim.bytes || sha(await readFile(found.path)) !== claim.sha256) throw new Error(`Evidência ausente ou alterada: ${path}`);
  return found.path;
}

async function sample(root, item, provider, arm) {
  const base = `${folder}/${provider}/${item.kind}/${arm}`;
  const run = await load(root, `${base}/run.json`);
  if (run?.schemaVersion !== 1 || !['ready', 'reference-only'].includes(run.status) || run.kind !== item.kind || run.provider !== provider || run.arm !== arm ||
      run.seed !== item.seed || run.prompt !== (arm === 'simple' ? item.prompt : enhanceAssetPrompt(item.kind, item.prompt))) return null;
  const claims = new Map((run.artifacts ?? []).map(a => [a.name, a]));
  const asset = primaryPromptMedia(run, claims);
  if (!asset) return null;
  const audit = await load(root, `${base}/audit.json`);
  const preview = !asset.name.endsWith('.wav') && audit?.schemaVersion === 1 && audit.sha256 === asset.sha256 && audit.preview?.name === 'review.png' ? audit.preview : asset;
  if (!['.png', '.webp', '.mp4', '.wav'].includes(extname(preview.name))) return null;
  const assetPath = `${base}/${asset.name}`, previewPath = `${base}/${preview.name}`;
  const verified = await verify(root, assetPath, asset);
  const source = asset === preview ? verified : await verify(root, previewPath, preview);
  return { provider, kind: item.kind, arm, status: run.status, asset, assetPath, preview, previewPath, source };
}

function shuffle(samples) {
  for (let i = samples.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [samples[i], samples[j]] = [samples[j], samples[i]];
  }
  return samples;
}

async function prepare(root, packet, selectedProviders, nativeOnly) {
  await mkdir(packet);
  await mkdir(join(packet, '.private'));
  const key = [], groups = [];
  const token = randomBytes(5).toString('hex');
  const add = async (item, context, selected) => {
    if (selected.length < 2) return;
    const samples = [];
    for (const { source, ...entry } of shuffle(selected)) {
      const id = `amostra-${token}-${String(key.length + 1).padStart(3, '0')}`;
      const file = `${id}${extname(entry.preview.name)}`;
      const media = file.endsWith('.wav') ? 'audio' : file.endsWith('.mp4') ? 'video' : 'image';
      await copyFile(source, join(packet, file));
      samples.push({ id, file, media });
      key.push({ ...entry, id, file });
    }
    groups.push({ kind: item.kind, title: item.title, prompt: item.prompt, style: item.style, context, criteria: item.criteria, samples });
  };
  for (const item of fixture.cases) {
    const pairs = await Promise.all(selectedProviders.filter(provider => provider !== 'workflow').map(provider =>
      Promise.all(['simple', 'enhanced'].map(arm => sample(root, item, provider, arm)))));
    const valid = pairs.filter(pair => pair[0] && pair[1] && pair[0].status === pair[1].status).flat();
    await add(item, 'asset de entrega', valid.filter(s => s.status === 'ready'));
    if (!nativeOnly) await add(item, 'referência não jogável; critérios dependentes de interação não devem receber nota', valid.filter(s => s.status === 'reference-only'));
    if (selectedProviders.includes('workflow') && (item.kind === 'sprite' || item.kind === 'sfx')) {
      const slots = await Promise.all(['solo', 'crew'].map(provider => sample(root, item, provider, 'workflow')));
      await add(item, 'ablação de workflow, asset de entrega', slots.filter(Boolean));
    }
  }
  if (!key.length) throw new Error('Nenhum par verificável com mídia de revisão.');
  await save(join(packet, 'briefs.json'), { schemaVersion: 1, scale: '0 = ausente/incorreto; 1 = parcial; 2 = claro; null = não observável nesta mídia. Avalie cada amostra individualmente e não adivinhe a rota.', groups });
  await save(join(packet, '.private', 'key.json'), { schemaVersion: 1, samples: key });
  console.log(`${key.length} amostras verificadas em ${groups.length} grupos.`);
}

async function merge(root, packets, files) {
  const byId = new Map();
  for (const packet of packets) {
    const key = await json(join(packet, '.private', 'key.json'));
    if (key.schemaVersion !== 1 || !Array.isArray(key.samples)) throw new Error('Chave privada inválida.');
    for (const entry of key.samples) {
      if (byId.has(entry.id)) throw new Error(`Amostra duplicada nos pacotes: ${entry.id}.`);
      byId.set(entry.id, { ...entry, packet });
    }
  }
  const verified = new Set(), labels = new Set(), reviewers = [];
  for (const path of files) {
    const submission = await json(path);
    const label = typeof submission.label === 'string' ? submission.label.trim() : '';
    if (!label || labels.has(label) || !Array.isArray(submission.rows)) throw new Error(`${path}: avaliador ou linhas inválidos.`);
    labels.add(label);
    const seen = new Set(), rows = [];
    for (const row of submission.rows) {
      const item = byId.get(row?.id);
      if (!item || !/^amostra-[0-9a-f]{10}-\d+\.(png|webp|mp4|wav)$/.test(item.file) || seen.has(item.id) || !Array.isArray(row.scores) || row.scores.length !== 4 ||
          !row.scores.every(value => value === null || (Number.isInteger(value) && value >= 0 && value <= 2))) throw new Error(`${path}: amostra ou notas inválidas (${row?.id}).`);
      seen.add(item.id);
      if (!verified.has(item.id)) {
        await verify(root, item.assetPath, item.asset);
        if (item.previewPath !== item.assetPath) await verify(root, item.previewPath, item.preview);
        if (sha(await readFile(join(item.packet, item.file))) !== item.preview.sha256) throw new Error(`A amostra ${item.id} foi alterada.`);
        verified.add(item.id);
      }
      const { provider, kind, arm } = item;
      rows.push({ provider, kind, arm, sha256: item.asset.sha256, scores: row.scores, notes: typeof row.notes === 'string' ? row.notes.slice(0, 700) : '' });
    }
    reviewers.push({ label, rows });
  }
  const final = join(root, folder, 'review-summary.json');
  const pending = `${final}.${process.pid}.tmp`;
  await save(pending, { schemaVersion: 1, reviewers }, { flag: 'wx' });
  await rename(pending, final);
  console.log(`${reviewers.length} pareceres reconciliados; ${verified.size} amostras com notas.`);
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  packet: { type: 'string', multiple: true }, root: { type: 'string' }, review: { type: 'string', multiple: true },
  provider: { type: 'string', multiple: true }, 'native-only': { type: 'boolean' },
} });
try {
  const [command] = positionals;
  const selected = [...new Set(values.provider ?? providers)];
  if (positionals.length !== 1 || !values.packet?.length || !selected.every(provider => providers.includes(provider)) ||
      (command === 'prepare' ? values.review || values.packet.length !== 1 : command !== 'merge' || !values.review?.length || values.provider || values['native-only'])) {
    throw new Error(usage);
  }
  const root = resolve(values.root ?? process.env.FORGE_OUTPUT ?? 'out'), packets = values.packet.map(path => resolve(path));
  if (command === 'prepare') await prepare(root, packets[0], selected, values['native-only']);
  else await merge(root, packets, values.review);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
