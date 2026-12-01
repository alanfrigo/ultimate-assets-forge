import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { benchmarkFile } from '../src/benchmark-catalog.mjs';
import { realismBenchmarkCatalog } from '../src/blender-realism-benchmark.mjs';

const base = 'benchmark/pipelines-3d/mcp-realism';
const caseId = 'lanterna-realista';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');

test('publica alternativa só com auditoria do pivô e mede ganho só entre duas notas comuns', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-realism-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, base), sha = x => x.repeat(64);
  const put = (name, val) => writeFile(join(root, name), Buffer.isBuffer(val) ? val : JSON.stringify(val));
  for (const phase of ['draft', 'review-1']) {
    const cell = `${caseId}/claude/r1/${phase}`, hash = phase === 'draft' ? sha('a') : sha('b');
    await mkdir(join(root, cell), { recursive: true });
    await Promise.all([
      put(`${cell}/run.json`, { schemaVersion: 1, phase, caseId, provider: 'claude', repeat: 1,
        status: phase === 'draft' ? 'interim' : 'completed', assetSha256: hash, checkpointSha256: hash, wallSeconds: 40,
        ...(phase === 'draft' ? {} : { input: { phase: 'draft', checkpointSha256: sha('a'), reviewSha256: sha('e') } }) }),
      put(`${cell}/witness.json`, { schemaVersion: 1, sha256: hash, status: 'fail', triangles: 500, checks: [] }),
      put(`${cell}/asset.glb`, Buffer.from('glTF')), put(`${cell}/review.png`, png),
    ]);
  }
  const draft = `${caseId}/claude/r1/draft`;
  await Promise.all([
    put(`${draft}/pivot.glb`, Buffer.from('glTF')),
    put(`${draft}/pivot.report.json`, { status: 'corrected', sourceSha256: sha('a'), outputSha256: sha('c'),
      bottomCenterBefore: [0, 0, 0.1], bottomCenterAfter: [0, 0, 0] }),
    put(`${draft}/pivot-witness.json`, { schemaVersion: 1, sha256: sha('d'), status: 'pass', checks: [] }),
    put(`${draft}/checkpoint.blend`, Buffer.from('private source')),
  ]);
  const locate = relative => benchmarkFile(dir, relative);
  const load = () => realismBenchmarkCatalog(locate);
  const card = page => page.comparisons[0].repetitions[0].variants[0];
  const raw = await load();
  assert.equal(card(raw).status, 'Reprovado');
  assert.equal(card(raw).alternateModel, null);
  assert.equal(await locate(`${base}/${draft}/checkpoint.blend`), null);
  const entry = (phase, ch, n) => ({ caseId, provider: 'claude', repeat: 1, phase, sha256: sha(ch), scores: [n, 1, 1, 1] });
  await put('review-summary.json', { schemaVersion: 1, reviewers: [
    { label: 'A', rows: [entry('draft', 'a', 1), entry('review-1', 'b', 2)] },
    { label: 'B', rows: [entry('draft', 'a', 0), entry('review-1', 'b', 2)] },
    { label: 'C', rows: [entry('draft', 'a', 2), entry('review-1', 'e', 0)] },
  ] });
  await put(`${draft}/pivot-witness.json`, { schemaVersion: 1, sha256: sha('c'), status: 'pass', checks: [] });
  const released = await load();
  assert.equal(card(released).status, 'Aprovado após corrigir pivô · recomendado');
  assert.match(card(released).alternateModel.url, /\/pivot\.glb$/);
  assert.deepEqual(released.sections[0].reports[0].tables[1].rows[0], ['1ª revisão', 'Claude Code', 1, 1, 0, 0, 1.5]);
  assert.equal(released.comparisons[0].repetitions[4].variants[0].visualScore, null);
  await put(`${caseId}/claude/r1/review-1/run.json`, { schemaVersion: 1, phase: 'review-1', caseId, provider: 'claude',
    repeat: 1, status: 'completed', assetSha256: sha('b'), checkpointSha256: sha('b'),
    input: { phase: 'draft', checkpointSha256: sha('f'), reviewSha256: sha('e') } });
  assert.deepEqual((await load()).sections[0].reports[0].tables[1].rows[0], ['1ª revisão', 'Claude Code', 0, 0, 0, 0, null]);
  await put(`${caseId}/claude/r1/review-1/run.json`, { schemaVersion: 1, phase: 'review-1', caseId, provider: 'claude',
    repeat: 1, status: 'failed' });
  assert.equal((await load()).comparisons[0].repetitions[2].variants[0].status, 'Não executada · sem checkpoint de 1ª revisão');
});
