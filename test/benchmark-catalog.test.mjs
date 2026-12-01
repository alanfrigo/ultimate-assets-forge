import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { benchmarkCatalog, benchmarkFile } from '../src/benchmark-catalog.mjs';

test('catálogo reúne medições e preserva distinção entre não avaliado e zero aprovações', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await benchmarkCatalog(root), { sections: [] });
  const run = join(root, 'benchmark', 'compare');
  await mkdir(run, { recursive: true });
  await writeFile(join(run, 'summary.json'), JSON.stringify({ cases: [
    { provider: 'claude', task: 'sfx', generated: 1, attempts: 1, accepted: 0, reviewed: 0, medianWallMs: 7500 },
    { provider: 'comfy', task: 'mesh', generated: 1, attempts: 1, accepted: 0, reviewed: 1, medianWallMs: 1500 },
  ] }));
  const { sections } = await benchmarkCatalog(root);
  assert.equal(sections.length, 1);
  const report = sections[0].reports[0];
  assert.equal(report.tables[0].rows[0][4], null);
  assert.equal(report.tables[0].rows[1][4], '0/1');
  assert.equal(report.tables[0].rows[0][5], 7.5);
  assert.equal(report.links[0].url, '/benchmarks/files/benchmark/compare/summary.json');
});

test('evidência publica apenas nomes reconhecidos; não segue aliases para dados privados', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'benchmark', 'compare');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'private.json'), '{}');
  await writeFile(join(directory, 'summary.json'), '{}');
  assert.equal((await benchmarkFile(root, 'benchmark/compare/summary.json')).contentType, 'application/json');
  assert.equal(await benchmarkFile(root, 'benchmark/compare/private.json'), null);
  assert.equal(await benchmarkFile(root, 'benchmark/../compare/summary.json'), null);
  try { await symlink(join(directory, 'private.json'), join(directory, 'engine-report.json'), 'file'); }
  catch (error) { if (process.platform === 'win32' && error.code === 'EPERM') return; throw error; }
  assert.equal(await benchmarkFile(root, 'benchmark/compare/engine-report.json'), null);
});

test('publica FPS observado, distingue regressão e abre só o GLB arquivado', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-crowd-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = join(root, 'benchmark', 'crowd');
  const models = join(run, 'models');
  await mkdir(models, { recursive: true });
  await writeFile(join(models, 'bipede.glb'), 'fixture');
  await writeFile(join(run, 'unpublished.glb'), 'private');
  await writeFile(join(run, 'crowd-lod-report.json'), JSON.stringify({
    status: 'verified',
    scenarios: [{ count: 48, modes: [
      { id: 'off', fps: 100, fpsGainPercent: 0, drawCalls: 288 },
      { id: '1px', thresholdPixels: 1, fps: 108.24, fpsGainPercent: 8.24, drawCalls: 288,
        pairedFpsGainPercent: { min: -1, max: 20, fasterRounds: 1, percentByRound: [20, -1] } },
      { id: '4px', thresholdPixels: 4, fps: 97.2, fpsGainPercent: -2.8, drawCalls: 288 },
    ] }],
  }));
  const { sections: [{ reports: [report] }] } = await benchmarkCatalog(root);
  assert.deepEqual(report.tables[0].rows.map(row => row.slice(0, 4)), [
    [48, 'Desligado', 100, 0], [48, '1 px', 108.2, 8.2], [48, '4 px', 97.2, -2.8],
  ]);
  assert.deepEqual(report.tables[1].rows, [[48, '1 px', -1, 20, 1, 2]]);
  assert.deepEqual(report.models, [{ label: 'Bípede animado', url: '/benchmarks/files/benchmark/crowd/models/bipede.glb' }]);
  assert.equal((await benchmarkFile(root, 'benchmark/crowd/models/bipede.glb')).contentType, 'model/gltf-binary');
  assert.equal(await benchmarkFile(root, 'benchmark/crowd/unpublished.glb'), null);
  await rm(join(models, 'bipede.glb'));
  assert.deepEqual((await benchmarkCatalog(root)).sections[0].reports[0].models, []);
});
