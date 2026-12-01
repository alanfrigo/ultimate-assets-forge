import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { benchmarkFile } from '../src/benchmark-catalog.mjs';
import { comfyLoopBenchmark } from '../src/comfy-loop-benchmark.mjs';

const base = 'benchmark/pipelines-3d/comfy-loop/lanterna-realista';

test('retains the auditable draft when a higher-scoring revision fails Godot or breaks lineage', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-comfy-loop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (name, value) => {
    const file = join(root, base, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  const locate = relative => benchmarkFile(root, relative);
  const load = () => comfyLoopBenchmark(locate);
  const sha = c => c.repeat(64);
  assert.equal(await load(), null);
  const specs = [['draft', 'a', 'd', 'pass', null, 1], ['review-1', 'b', 'e', 'fail', sha('a'), 2], ['review-2', 'c', 'f', 'pass', sha('9'), 2]];
  const rows = [];
  for (const [phase, raw, asset, status, basedOnSourceSha256, score] of specs) {
    await Promise.all(['source.glb', 'asset.glb', 'review.png'].map(file => put(`${phase}/${file}`, Buffer.from(file))));
    await put(`${phase}/run.json`, { schemaVersion: 1, phase, caseId: 'lanterna-realista', provider: 'comfy', repeat: 1,
      sourceSha256: sha(raw), assetSha256: sha(asset), basedOnSourceSha256 });
    await put(`${phase}/witness.json`, { schemaVersion: 1, sha256: sha(asset), status, triangles: 14000 });
    rows.push({ phase, caseId: 'lanterna-realista', provider: 'comfy', repeat: 1, sha256: sha(asset), scores: new Array(4).fill(score) });
  }
  await put('review-summary.json', { schemaVersion: 1, reviewers: [{ label: 'A', rows }, { label: 'B', rows }] });
  await put('selection/best.glb', Buffer.from('glTF'));
  const { comparison, section } = await load();
  assert.deepEqual(comparison.variants.map(x => x.status), ['Aprovado · escolhido', 'Reprovado', 'Aprovado']);
  assert.deepEqual(section.reports[0].tables[0].rows.map(row => row[5]),
    ['Primeiro elegível', 'Sem aprovação técnica', 'Linhagem interrompida']);
  assert.deepEqual(comparison.variants.map(x => x.visualScore), [4, 8, 8]);
  assert.equal(comparison.variants[0].delivery, null);
  await put('selection/selection.json', { status: 'selected', selected: { id: 'draft', variant: 'delivery', sha256: sha('d') } });
  const cards = (await load()).comparison.variants;
  assert.equal(cards[0].delivery.url, `/benchmarks/files/${base}/selection/best.glb`);
  assert.equal(await locate(`${base}/selection-input.json`), null);
});
