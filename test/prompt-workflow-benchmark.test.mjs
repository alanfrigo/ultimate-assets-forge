import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import fixture from '../examples/prompt-benchmark.json' with { type: 'json' };
import { enhanceAssetPrompt } from '../src/prompt-enhancement.mjs';
import { promptWorkflowCatalog } from '../src/prompt-workflow-benchmark.mjs';
import { benchmarkFile } from '../src/benchmark-catalog.mjs';

const dir = 'benchmark/prompt-workflow';
const digest = text => createHash('sha256').update(text).digest('hex');

test('enhancement preserves intent verbatim, is category-specific and idempotent', () => {
  const input = 'Faça um farol âmbar, sem lente piscante.';
  const raster = enhanceAssetPrompt('sprite', input);
  assert.equal(raster.split('\n\n')[0], input);
  assert.equal(enhanceAssetPrompt('sprite', raster), raster);
  assert.notEqual(enhanceAssetPrompt('mesh', input), raster);
  assert.throws(() => enhanceAssetPrompt('sprite', ' \n'), TypeError);
  assert.throws(() => enhanceAssetPrompt('prototype', input), TypeError);
});

test('compares only same-model pairs with two common blind reviewers and verifies native card paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-prompt-bench-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const locate = path => benchmarkFile(root, path);
  const save = async (relative, value) => {
    const file = join(root, dir, relative);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const item = fixture.cases.find(x => x.kind === 'sprite');
  const rows = [];
  for (const arm of ['simple', 'enhanced']) {
    const path = `claude/sprite/${arm}`;
    const sha256 = digest(arm);
    const run = { schemaVersion: 1, provider: 'claude', kind: 'sprite', arm, status: 'ready',
      seed: item.seed, prompt: arm === 'simple' ? item.prompt : enhanceAssetPrompt(item.kind, item.prompt), requestedModel: 'same', actualModel: 'same',
      artifacts: [{ name: 'sprite.png', bytes: arm.length, sha256 }] };
    await save(`${path}/run.json`, run);
    await save(`${path}/sprite.png`, arm);
    await save(`${path}/audit.json`, { schemaVersion: 1, status: 'pass', sha256: arm === 'enhanced' ? sha256 : digest('stale') });
    rows.push({ provider: 'claude', kind: 'sprite', arm, sha256, scores: arm === 'simple' ? [1, 1, 1, 1] : [2, 2, 1, 1] });
  }
  await save('review-summary.json', { schemaVersion: 1, reviewers: [{ label: 'A', rows }, { label: 'B', rows: [rows[0], { ...rows[1], sha256: digest('old') }] }] });
  const comparison = value => value.sections[0].reports[0].tables[1].rows[0];
  let catalog = await promptWorkflowCatalog(locate);
  let first = catalog.comparisons.find(x => x.id === 'sprite').repetitions[0];
  assert.equal(first.variants[0].status, 'Gerado · aguardando auditoria');
  assert.equal(first.variants[1].status, 'Aprovado tecnicamente');
  assert.ok(first.variants[0].image.url.endsWith('/sprite.png'));
  assert.deepEqual(comparison(catalog).slice(-3), [4, null, null]);
  const partial = { ...rows[1], scores: [2, null, 1, 1], notes: 'Segundo critério não visível.' };
  await save('review-summary.json', { schemaVersion: 1, reviewers: [{ label: 'A', rows }, { label: 'B', rows: [rows[0], partial] }] });
  catalog = await promptWorkflowCatalog(locate);
  assert.deepEqual(comparison(catalog).slice(-3), [4, null, null]);
  const partialTable = catalog.sections[0].reports.find(r => r.id === 'prompt-workflow-claude-sprite-enhanced').tables.at(-1);
  assert.deepEqual(partialTable.rows[1], ['B', null, '2 / — / 1 / 1', partial.notes]);
  await save('review-summary.json', { schemaVersion: 1, reviewers: [{ label: 'A', rows }, { label: 'B', rows }] });
  catalog = await promptWorkflowCatalog(locate);
  assert.deepEqual(comparison(catalog).slice(-3), [4, 6, 2]);
  assert.deepEqual(catalog.sections[0].reports[0].tables[0].rows[0], ['Claude Code', 0, 1, 1, 1, 0, 0]);
  const enhanced = JSON.parse(await readFile(join(root, dir, 'claude/sprite/enhanced/run.json'), 'utf8'));
  await save('claude/sprite/enhanced/run.json', { ...enhanced, actualModel: 'different' });
  assert.equal(comparison(await promptWorkflowCatalog(locate)).at(-1), null);
  await save('claude/sprite/simple/private.json', 'secret');
  assert.equal(await locate(`${dir}/claude/sprite/simple/private.json`), null);
});
