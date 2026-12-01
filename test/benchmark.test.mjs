import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../tools/benchmark-forge.mjs', import.meta.url));
const cli = (...args) => execute(process.execPath, [script, ...args], { timeout: 10_000 });
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'forge-benchmark-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function glbJson(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  return JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)));
}

function waveData(bytes) {
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(at + 4);
    if (bytes.toString('ascii', at, at + 4) === 'data') return bytes.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size & 1);
  }
  assert.fail('WAV sem PCM');
}

test('review pack carries playable media without source metadata and separates unknown costs from zero', async t => {
  const root = await workspace(t);
  const output = join(root, 'run');
  await cli('run', '--output', output, '--repeat', '2', '--task', 'sprite', '--task', 'sfx', '--task', 'mesh', '--task', 'animation2d', '--task', 'tiles');
  const run = await readJson(join(output, 'run.json'));
  const review = join(output, 'review');
  const entries = await readJson(join(review, 'ratings.json'));
  assert.ok(entries.every(item => item.accepted === null && item.reviewSeconds === null));
  assert.deepEqual((await readdir(review)).sort(), ['index.html', 'ratings.json', ...entries.map(item => item.id)].sort());
  const { cases: initial } = await readJson(join(output, 'summary.json'));
  assert.equal(initial.find(item => item.id === 'recipe:sprite').acceptanceRate, null);
  const attempts = id => run.attempts.filter(attempt => attempt.caseId === `recipe:${id}`);
  const [sprite, secondSprite] = attempts('sprite');
  assert.equal(secondSprite.seed, sprite.seed + 1);
  assert.equal(sprite.recipeSha256, hash(await readFile(join(output, 'jobs', sprite.jobId, 'recipe.json'))));
  const spriteMetrics = sprite.artifacts.find(item => item.name === 'sprite.png').metrics;
  assert.equal(spriteMetrics.width, 64);
  assert.equal(spriteMetrics.transparentFraction + spriteMetrics.visibleFraction, 1);
  assert.ok(spriteMetrics.visibleBounds.x >= 2 && spriteMetrics.visibleBounds.y >= 2);

  const [mesh] = attempts('mesh');
  const sourceGlb = glbJson(await readFile(join(output, 'jobs', mesh.jobId, 'asset.glb')));
  const blindGlb = glbJson(await readFile(join(review, mesh.review.id, 'asset-1.glb')));
  assert.ok(sourceGlb.asset.generator && sourceGlb.asset.extras);
  assert.equal(blindGlb.asset.generator, undefined);
  assert.equal(blindGlb.asset.extras, undefined);
  assert.ok(blindGlb.nodes.every(item => !Object.hasOwn(item, 'name') && !Object.hasOwn(item, 'extras')));
  assert.deepEqual(blindGlb.meshes.map(item => item.primitives), sourceGlb.meshes.map(item => item.primitives));
  assert.equal(mesh.artifacts.find(item => item.name === 'asset.glb').metrics.triangles, 240);

  const [sfx] = attempts('sfx');
  const sourceWave = await readFile(join(output, 'jobs', sfx.jobId, 'audio.wav'));
  const blindWave = await readFile(join(review, sfx.review.id, 'asset-1.wav'));
  assert.deepEqual(waveData(blindWave), waveData(sourceWave));
  assert.ok(blindWave.length < sourceWave.length);
  const audio = sfx.artifacts.find(item => item.name === 'audio.wav').metrics;
  assert.equal(audio.durationSeconds, 0.62);
  assert.equal(audio.cues, 5);
  assert.ok(audio.peak > audio.rms && audio.rms > 0);

  const [animation] = attempts('animation2d');
  const atlas = animation.artifacts.find(item => item.name === 'atlas.json').metrics;
  assert.equal(atlas.frames, 8);
  assert.equal(atlas.events, 2);
  const [tiles] = attempts('tiles');
  const map = await readJson(join(review, tiles.review.id, 'map.json'));
  await readFile(join(review, tiles.review.id, map.tilesets[0].image));
  assert.deepEqual(map.layers.map(layer => layer.name), ['Layer 1', 'Layer 2']);

  const ratings = join(root, 'ratings.json');
  const costs = join(root, 'costs.json');
  const ratingsFor = (attempt, accepted, reviewSeconds) => ({ id: attempt.review.id, accepted, reviewSeconds });
  const accepted = ratingsFor(sprite, true, 6);
  const rejected = ratingsFor(secondSprite, false, 10);
  const measured = (amount, currency) => ({ amount, currency, source: 'test observation' });
  await writeFile(ratings, JSON.stringify([accepted]));
  await writeFile(costs, JSON.stringify({ [sprite.id]: measured(2, 'USD'), [secondSprite.id]: measured(3, 'USD') }));
  await cli('summarize', '--run', output, '--ratings', ratings, '--costs', costs);
  const spriteSummary = async () => (await readJson(join(output, 'summary.json'))).cases.find(item => item.id === sprite.caseId);
  const partial = await spriteSummary();
  assert.equal(partial.acceptanceRate, null);
  assert.equal(partial.generationCostPerAccepted, null);
  await writeFile(ratings, JSON.stringify([accepted, rejected]));
  await cli('summarize', '--run', output, '--ratings', ratings, '--costs', costs);
  const complete = await spriteSummary();
  assert.equal(complete.acceptanceRate, 0.5);
  assert.equal(complete.totalReviewSeconds, 16);
  assert.deepEqual(complete.generationCostPerAccepted, { amount: 5, currency: 'USD' });
  assert.equal((await readJson(join(output, 'summary.json'))).cases.find(item => item.id === 'recipe:sfx').totalGenerationCost, null);
  await writeFile(costs, JSON.stringify({ [sprite.id]: measured(2, 'USD'), [secondSprite.id]: measured(3, 'EUR') }));
  await cli('summarize', '--run', output, '--ratings', ratings, '--costs', costs);
  assert.equal((await spriteSummary()).generationCostPerAccepted, null);
  await writeFile(ratings, JSON.stringify([accepted, { ...rejected, id: accepted.id }]));
  await assert.rejects(cli('summarize', '--run', output, '--ratings', ratings), /desconhecido\/repetido/);
});

test('an invalid Comfy plan remains a measured fault, not a rated candidate or implicit baseline', async t => {
  const root = await workspace(t);
  const output = join(root, 'run');
  const plan = join(root, 'invalid-plan.json');
  await writeFile(plan, '{"stages":[]}');
  await assert.rejects(cli('run', '--output', output, '--task', 'mesh', '--provider', 'comfy', '--comfy-url', 'http://127.0.0.1:1', '--comfy-plan', `mesh=${plan}`),
    error => error.code === 1);
  const run = await readJson(join(output, 'run.json'));
  const [attempt] = run.attempts;
  assert.equal(attempt.status, 'failed');
  assert.equal(attempt.review, null);
  assert.equal(attempt.cost, null);
  assert.equal(attempt.faults[0].stage, 'generation');
  assert.match(attempt.faults[0].message, /ao menos uma etapa/);
  assert.equal(run.cases[0].input.sha256, hash(await readFile(plan)));
  assert.equal(attempt.planSha256, hash(await readFile(join(output, 'jobs', attempt.jobId, 'comfy.plan.json'))));
  assert.deepEqual(await readJson(join(output, 'review', 'ratings.json')), []);
  const [summary] = (await readJson(join(output, 'summary.json'))).cases;
  assert.equal(summary.acceptanceRate, 0);
  assert.equal(summary.generationCostPerAccepted, null);
});
