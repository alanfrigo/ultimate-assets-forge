import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { benchmarkFile } from '../src/benchmark-catalog.mjs';
import { blenderPairCatalog } from '../src/blender-pair-benchmark.mjs';

const base = 'benchmark/pipelines-3d/mcp-pairs';
const brief = 'lanterna-realista';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');

test('benchmark pareado não conta lacunas, notas avulsas, laudos obsoletos ou scripts privados', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-pair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (relative, data) => {
    const path = join(root, base, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Buffer.isBuffer(data) ? data : JSON.stringify(data));
  };
  const locate = relative => benchmarkFile(root, relative);
  const read = () => blenderPairCatalog(locate);
  const cannedRun = (provider, assetSha256, costUsd) => ({ schemaVersion: 1, caseId: brief, provider, repeat: 1,
    model: provider, status: 'completed', assetSha256, costUsd, wallSeconds: 10 });
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  for (const [provider, hash, status] of [['claude', a, 'pass'], ['codex', b, 'fail']]) {
    const cell = `${brief}/${provider}/r1`;
    await put(`${cell}/run.json`, cannedRun(provider, hash, provider === 'claude' ? 0.2 : null));
    await put(`${cell}/asset.glb`, Buffer.from('glTF'));
    await put(`${cell}/review.png`, png);
    await put(`${cell}/witness.json`, { schemaVersion: 1, status, sha256: hash, triangles: 144, textures: 2, checks: [] });
    await put(`${cell}/author.py`, Buffer.from('private code'));
  }
  const row = (provider, sha256, scores) => ({ caseId: brief, provider, repeat: 1, sha256, scores });
  await put('review-summary.json', { schemaVersion: 1, reviewers: [
    { label: '1', rows: [row('claude', a, [2, 2, 2, 1]), row('codex', b, [2, 1, 1, 1])] },
    { label: '2', rows: [row('claude', a, [0, 0, 0, 0]), row('codex', a, [0, 0, 0, 0])] },
  ] });
  let page = await read();
  const first = page.comparisons[0];
  assert.deepEqual(first.repetitions[0].variants.map(x => [x.lane, x.status, x.triangles]), [['claude', 'Aprovado', 144], ['codex', 'Reprovado', 144]]);
  assert.deepEqual(first.repetitions[1].variants.map(x => x.model), [null, null]);
  assert.equal(await locate(`${base}/${brief}/claude/r1/author.py`), null);
  assert.equal(await locate(`${base}/${brief}/claude/r3/witness.json`), null);
  assert.deepEqual(page.sections[0].reports[0].tables[0].rows[0], ['Realista', 'Claude Code', 4, 1, 1, 0, 0, 0, 100, 10, 0.2]);
  assert.deepEqual(page.sections[0].reports[0].tables[1].rows[0].slice(1), [1, 1, 7, 5]);
  assert.deepEqual(first.repetitions[0].variants.map(v => v.visualScore), [7, 5]);
  await put(`${brief}/claude/r1/run.json`, cannedRun('claude', 'c'.repeat(64), 0.2));
  page = await read();
  assert.equal(page.comparisons[0].repetitions[0].variants[0].image, null);
  assert.deepEqual(page.sections[0].reports[0].tables[1].rows[0].slice(1), [1, 0, null, null]);
  await put(`extended/${brief}/codex/r1/run.json`, { ...cannedRun('codex', null, null), status: 'failed', wallSeconds: 600 });
  page = await read();
  assert.deepEqual(page.comparisons[0].repetitions.map(r => r.id), ['r1', 'r2', 'extended']);
  assert.deepEqual(page.comparisons[0].repetitions[2].variants.map(r => r.status), ['Sem execução publicada', 'Execução falhou']);
  assert.deepEqual(page.sections[0].reports[0].tables[0].rows[1].slice(2, 6), [4, 1, 0, 1]);
  assert.equal(await locate(`${base}/extended/${brief}/codex/r2/run.json`), null);
});
