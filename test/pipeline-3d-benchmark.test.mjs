import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { benchmarkFile } from '../src/benchmark-catalog.mjs';
import { pipelineBenchmarkCatalog } from '../src/pipeline-3d-benchmark.mjs';
import { loadExamples } from '../src/forge.mjs';
import { renderSpatial } from '../src/spatial.mjs';

const cli = fileURLToPath(new URL('../tools/benchmark-3d-pipelines.mjs', import.meta.url));

test('comparativo separa ausente, medido e laudo invalidado por mudança de rota', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-pipelines-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const locate = path => benchmarkFile(root, path);
  const catalog = () => pipelineBenchmarkCatalog(locate);
  const overview = data => data.sections[0].reports.find(x => x.id === 'pipeline-results-overview').tables[0].rows;
  assert.equal(overview(await catalog())[0][2], 'Sem laudo publicado');
  const lane = join(root, 'benchmark', 'pipelines-3d', 'comfy');
  await mkdir(join(lane, 'prop'), { recursive: true });
  const recipe = (await loadExamples()).mesh;
  const model = renderSpatial('mesh', recipe, 42).find(x => x.name === 'asset.glb');
  await writeFile(join(lane, 'prop', 'asset.glb'), model.bytes);
  await writeFile(join(lane, 'prop', 'raw.glb'), model.bytes);
  await writeFile(join(lane, 'prop', 'authored.blend'), 'private asset source');
  const manifest = { schemaVersion: 1, lane: 'comfy', method: 'execução de teste', cases: [{ id: 'prop', status: 'completed', wallSeconds: 20,
    stages: [{ name: 'GLB', status: 'completed' }], artifacts: [{ label: 'GLB carimbado', kind: 'model', file: 'prop/asset.glb' },
      { label: 'Antes da pintura', kind: 'model', file: 'prop/raw.glb' },
      { label: 'Privado', kind: 'model', file: 'prop/authored.blend' }, { label: 'Externo', kind: 'model', file: 'prop/../asset.glb' }] }] };
  const entry = join(lane, 'results.json');
  await writeFile(entry, JSON.stringify(manifest));
  await promisify(execFile)(process.execPath, [cli, '--root', root], { windowsHide: true });
  const diagnostic = JSON.parse(await readFile(join(lane, '..', 'model-diagnostics.json'), 'utf8'));
  assert.ok(diagnostic.models[0].summary.triangles > 0);
  assert.equal(diagnostic.models[0].summary.textures, 0);
  const publicData = await catalog();
  const prop = publicData.comparisons[0];
  assert.equal(prop.id, 'prop');
  assert.deepEqual(prop.variants.map(v => v.lane), ['comfy', 'article', 'codex', 'skills']);
  assert.equal(prop.variants[0].model.label, 'GLB carimbado');
  assert.equal(prop.variants[0].triangles, diagnostic.models[0].summary.triangles);
  assert.equal(prop.variants[1].model, undefined);
  const reconstruction = publicData.comparisons.find(x => x.id === 'modelos');
  assert.equal(reconstruction.variants[0].model.label, 'Antes da pintura');
  assert.equal(reconstruction.variants[0].triangles, diagnostic.models.find(x => x.role === 'reconstruction').summary.triangles);
  assert.equal(reconstruction.variants[1].status, 'Sem laudo publicado');
  assert.deepEqual(overview(publicData)[2].slice(2, 6), ['Concluído', 20, diagnostic.models[0].summary.triangles, 0]);
  assert.deepEqual(publicData.sections[1].reports[0].models.map(x => x.label), ['GLB carimbado', 'Antes da pintura']);
  assert.equal(await locate('benchmark/pipelines-3d/comfy/prop/authored.blend'), null);
  const articleHome = join(lane, '..', 'article');
  await mkdir(articleHome);
  await writeFile(join(articleHome, 'results.json'), JSON.stringify({
    schemaVersion: 1, lane: 'article', cases: [{ id: 'caixote', status: 'completed', wallSeconds: 41, artifacts: [] }],
  }));
  const withArticle = await catalog();
  assert.deepEqual(overview(withArticle).at(-1).slice(0, 4), ['Caixote industrial do artigo', 'Claude Code + BlenderMCP', 'Concluído', 41]);
  assert.equal(withArticle.sections.at(-1).id, 'pipeline-article');
  const pipelineRoot = join(lane, '..');
  const png = 'captures/prop-three-quarter.png';
  await mkdir(join(pipelineRoot, 'captures'));
  await writeFile(join(pipelineRoot, png), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64'));
  const viewReport = join(pipelineRoot, 'engine-report.json');
  const runtime = { assets: [{ name: 'prop', sha256: diagnostic.models[0].sha256,
    captures: { views: [{ angle: 'three-quarter', path: png }] } }] };
  await writeFile(viewReport, JSON.stringify(runtime));
  assert.equal((await catalog()).comparisons[0].variants[0].imageKind, 'render');
  await writeFile(viewReport, JSON.stringify({ assets: [{ ...runtime.assets[0], sha256: '0'.repeat(64) }] }));
  assert.equal((await catalog()).comparisons[0].variants[0].image, undefined);
  assert.equal(await locate('benchmark/pipelines-3d/article/personagem/asset.glb'), null);
  await writeFile(entry, JSON.stringify({ ...manifest, method: 'nova revisão da rota' }));
  assert.equal(overview(await catalog())[2][4], undefined);
});
