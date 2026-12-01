import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { benchmarkFile } from '../src/benchmark-catalog.mjs';
import { pipelineFolder, pipelineLanes } from '../src/pipeline-3d-benchmark.mjs';
import { inspectSpatial } from '../src/quality/spatial.mjs';
import { inspectTexture } from '../src/quality/texture.mjs';

const modelLimit = 128 * 1024 * 1024;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const metric = (data, label) => data.metrics.find(m => m.label === label)?.value ?? null;

function selected(item, lane) {
  const models = (item.artifacts ?? []).filter(x => x?.kind === 'model' && x.file?.startsWith(`${item.id}/`));
  const witness = models.find(x => x.file === `${item.id}/rig-proof.glb`);
  const main = models.find(x => x.file.endsWith('/asset.glb')) ?? models.find(x => x !== witness && x.primary === true) ?? models.find(x => x !== witness);
  const raw = (lane === 'comfy' || lane === 'comfy-alt') && item.id === 'prop' && models.find(x => x !== main && x.file === 'prop/raw.glb');
  return [[main, 'main'], [witness, 'rig-witness'], [raw, 'reconstruction']].filter(([model]) => model);
}

async function inspect(root, lane, id, asset, role) {
  const result = { lane, id, role, file: asset.file, label: asset.label, metrics: [], checks: [], notes: [] };
  const target = await benchmarkFile(root, `${pipelineFolder}/${lane}/${result.file}`);
  if (!target || target.contentType !== 'model/gltf-binary' || target.bytes > modelLimit) {
    return { ...result, error: 'GLB ausente, não publicado ou maior que 128 MiB; não medido.' };
  }
  try {
    const buffer = await readFile(target.path);
    result.bytes = buffer.length;
    result.sha256 = sha(buffer);
    const mesh = inspectSpatial(buffer);
    result.summary = { triangles: metric(mesh, 'Active scene triangles (ordinary nodes)'),
      heightMeters: metric(mesh, 'Active scene base-mesh span Y'),
      degenerate: metric(mesh, 'Geometrically degenerate faces'),
      nonManifold: metric(mesh, 'Exact-position edges with >2 incident faces'),
      skins: metric(mesh, 'Skins'), clips: metric(mesh, 'Animation clips'), textures: null };
    result.metrics.push({ label: 'Tamanho GLB', value: result.bytes, unit: 'B' }, ...mesh.metrics);
    result.checks.push(...mesh.checks);
    result.notes.push(...mesh.notes);
    try {
      const data = await inspectTexture(buffer);
      result.summary.textures = metric(data, 'Decoded texture images');
      result.summary.textureMaxEdge = metric(data, 'Largest decoded edge');
      result.metrics.push(...data.metrics);
      result.checks.push(...data.checks);
      result.notes.push(...data.notes);
    } catch (error) {
      result.checks.push({ label: 'Texturas', status: 'fail', detail: error.message });
    }
  } catch (error) { result.error = `Inspeção do GLB: ${error.message}`; }
  return result;
}

try {
  const { values } = parseArgs({ options: { root: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) console.log('npm run bench:3d-pipelines -- [--root FORGE_OUTPUT]\nLê os laudos de rota e gera os diagnósticos dos GLBs selecionados na pasta benchmark/pipelines-3d.');
  else {
    const root = resolve(values.root ?? process.env.FORGE_OUTPUT ?? 'out');
    const models = [], manifests = {};
    for (const lane of Object.keys(pipelineLanes)) {
      const entry = await benchmarkFile(root, `${pipelineFolder}/${lane}/results.json`);
      if (!entry) continue;
      if (entry.bytes > 2 * 1024 * 1024) throw new Error(`${lane}: laudo da rota excede 2 MiB.`);
      const raw = await readFile(entry.path);
      const data = JSON.parse(raw);
      if (data.schemaVersion !== 1 || data.lane !== lane || !Array.isArray(data.cases)) throw new Error(`${lane}: laudo da rota inválido.`);
      manifests[lane] = sha(raw);
      for (const item of data.cases) {
        for (const [asset, role] of selected(item, lane)) models.push(await inspect(root, lane, item.id, asset, role));
      }
    }
    if (!Object.keys(manifests).length) throw new Error('Nenhum laudo de rota publicado em benchmark/pipelines-3d.');
    const output = resolve(root, pipelineFolder, 'model-diagnostics.json');
    const temp = `${output}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify({ schemaVersion: 1, inspectedAt: new Date().toISOString(), manifests, models }, null, 2)}\n`, { flag: 'wx' });
    await rename(temp, output);
    for (const row of models) console.log(`${row.lane}/${row.id}: ${row.error ?? JSON.stringify(row.summary)}`);
    console.log(`Diagnóstico: ${output}`);
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
