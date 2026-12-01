import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { selectCheckpoint } from '../src/checkpoint-selection.mjs';
import { promoteCheckpoint } from '../tools/promote-checkpoint.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const review = (reviewer, score) => ({ reviewer, scores: [score, score, score, score] });
const reviewers = (score, ...names) => (names.length ? names : ['a', 'b']).map(name => review(name, score));
const candidate = (id, previous = null, reviews = reviewers(1), sha256 = sha(id)) => ({
  id, sha256, parentSha256: previous?.sha256 ?? null, reviews,
  variants: [{ name: 'original', sha256, status: 'pass' }],
});
const selected = (row, variant = row.variants[0]) => ({ id: row.id, variant: variant.name, sha256: variant.sha256 });

async function workspace(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'forge-checkpoint-test-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function json(path, value) { await writeFile(path, JSON.stringify(value)); }
async function readJson(path) { return JSON.parse(await readFile(path, 'utf8')); }

const evidence = (row, path = row.id) => Object.assign(row.variants[0], { asset: `${path}.glb`, witness: `${path}.json` });
const witness = (sha256, godot = { instantiated: true }) => ({ schemaVersion: 1, sha256, status: 'pass', godot });

// A small GLB container whose content can differ independently of its manifest and witness.
function glb(name) {
  const jsonChunk = JSON.stringify({ asset: { version: '2.0', generator: name } });
  const padded = jsonChunk.padEnd(Math.ceil(jsonChunk.length / 4) * 4);
  const bytes = Buffer.alloc(20 + padded.length);
  bytes.write('glTF');
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(padded.length, 12);
  bytes.write('JSON', 16);
  bytes.write(padded, 20);
  return bytes;
}

test('no checkpoint is eligible without both independent valid reviews and technical approval', () => {
  const unrated = candidate('no-ratings', null, [review('same', 1), review(' same ', 2), review('wrong', 3),
    review('wrong-type', '2'), { reviewer: 'sparse', scores: Array(4) }]);
  const unapproved = candidate('no-technical', unrated);
  unapproved.variants[0].status = true;
  const result = selectCheckpoint([unrated, unapproved]);
  assert.equal(result.status, 'no-eligible');
  assert.equal(result.selected, null);
  assert.deepEqual(result.decisions.map(row => [row.reason, row.reviewerCount]), [
    ['insufficient-reviews', 1], ['no-technical-pass', 2],
  ]);
  const approved = candidate('approved', unapproved);
  assert.deepEqual(selectCheckpoint([unrated, unapproved, approved]).selected, selected(approved));
});

test('later checkpoints need a positive median of paired common-reviewer deltas against the selected checkpoint', () => {
  const draft = candidate('draft', null, [review('a', 0), review('b', 2), review('draft-only', 0)]);
  const tie = candidate('tie', draft, [review('a', 2), review('b', 0), review('tie-only', 2)]);
  const missing = candidate('missing', tie, [review('a', 2), review('other', 2), review('third', 2)]);
  const regression = candidate('regression', missing, [review('a', 1), review('b', 0), review('regression-only', 2)]);
  const improved = candidate('improved', regression, [review('a', 2), review('b', 1)]);
  const result = selectCheckpoint([draft, tie, missing, regression, improved]);
  assert.deepEqual(result.selected, selected(improved));
  assert.deepEqual(result.decisions.slice(1).map(row => [row.comparedTo, row.reason, row.commonReviewerCount, row.medianDelta]), [
    ['draft', 'tie', 2, 0], ['draft', 'insufficient-common-reviews', 1, null],
    ['draft', 'regressed', 2, -2], ['draft', 'improved', 2, 2],
  ]);
});

test('the accepted original survives rejected or competing corrections; the first passing correction can rescue a rejected original', () => {
  const draft = candidate('draft');
  const original = draft.variants[0];
  const failed = { name: 'correction-1', status: 'fail', sha256: sha('correction-1') };
  const passed = { name: 'correction-2', status: 'pass', sha256: sha('correction-2') };
  const another = { name: 'correction-3', status: 'pass', sha256: sha('correction-3') };
  draft.variants = [failed, original];
  assert.deepEqual(selectCheckpoint([draft]).selected, selected(draft, original));
  draft.variants = [failed, passed, another, original];
  assert.deepEqual(selectCheckpoint([draft]).selected, selected(draft, original));
  original.sha256 = sha('stale-original');
  assert.deepEqual(selectCheckpoint([draft]).selected, selected(draft, passed));
});

test('broken lineage stops selection and candidate lineage uses the original rather than the corrected SHA', () => {
  const draft = candidate('draft');
  draft.variants[0].status = 'fail';
  const corrected = { name: 'corrected', status: 'pass', sha256: sha('corrected') };
  draft.variants.push(corrected);
  const valid = candidate('linked', draft);
  const broken = candidate('wrong-parent', { sha256: corrected.sha256 }, reviewers(2));
  const orphan = candidate('orphan', broken, reviewers(2));
  const result = selectCheckpoint([draft, valid, broken, orphan]);
  assert.deepEqual(result.selected, selected(draft, corrected));
  assert.deepEqual(result.decisions.map(row => row.reason), ['first-eligible', 'tie', 'broken-lineage', 'after-broken-lineage']);
});

test('publisher rejects absent, stale and contradictory evidence and emits a JSON-only decision', async t => {
  const root = await workspace(t), manifest = join(root, 'manifest.json'), output = join(root, 'selection');
  const absent = candidate('absent'), staleWitness = candidate('stale-witness', absent);
  const wrongGodotType = candidate('wrong-godot-type', staleWitness), godotFailure = candidate('godot-failure', wrongGodotType);
  const failedCheck = candidate('failed-check', godotFailure), staleAsset = candidate('stale-asset', failedCheck);
  for (const row of [absent, staleWitness, wrongGodotType, godotFailure, failedCheck, staleAsset]) evidence(row);
  await json(join(root, 'stale-witness.json'), witness(sha('different')));
  await json(join(root, 'wrong-godot-type.json'), witness(wrongGodotType.sha256, { instantiated: 'true' }));
  await json(join(root, 'godot-failure.json'), witness(godotFailure.sha256, { instantiated: true, status: 'fail' }));
  await json(join(root, 'failed-check.json'), { ...witness(failedCheck.sha256), checks: [{ status: 'fail' }] });
  await json(join(root, 'stale-asset.json'), witness(staleAsset.sha256));
  await writeFile(join(root, 'stale-asset.glb'), glb('other'));
  await json(manifest, { schemaVersion: 1, candidates: [absent, staleWitness, wrongGodotType, godotFailure, failedCheck, staleAsset] });
  const result = await promoteCheckpoint(manifest, output);
  assert.equal(result.status, 'no-eligible');
  assert.equal(result.selected, null);
  assert.deepEqual(result.decisions.map(row => row.evidence[0].reason), [
    'witness-unavailable', 'witness-hash-mismatch', 'godot-not-approved', 'godot-not-approved', 'invalid-witness', 'asset-hash-mismatch',
  ]);
  assert.deepEqual(await readdir(output), ['selection.json']);
  assert.deepEqual(await readJson(join(output, 'selection.json')), result);
});

test('CLI publishes the verified selected bytes and never overwrites an existing destination', async t => {
  const root = await workspace(t), manifest = join(root, 'manifest.json'), output = join(root, 'selection');
  const model = glb('draft'), draft = candidate('draft', null, reviewers(1), sha(model));
  const later = candidate('later', draft, reviewers(2), sha(glb('expected')));
  for (const row of [draft, later]) {
    const files = evidence(row);
    await writeFile(join(root, files.asset), model); // The visually better stage has stale bytes.
    await json(join(root, files.witness), witness(files.sha256));
  }
  await json(manifest, { schemaVersion: 1, candidates: [draft, later] });
  const run = promisify(execFile), cli = fileURLToPath(new URL('../tools/promote-checkpoint.mjs', import.meta.url));
  const { stdout } = await run(process.execPath, [cli, '--help']);
  assert.match(stdout, /--manifest FILE --output NEW_DIR/);
  await run(process.execPath, [cli, '--manifest', manifest, '--output', output]);
  const report = await readJson(join(output, 'selection.json'));
  assert.deepEqual(report.selected, selected(draft));
  assert.deepEqual(await readFile(join(output, 'best.glb')), model);
  await assert.rejects(promoteCheckpoint(manifest, output), /already exists/);
  const empty = join(root, 'empty');
  await mkdir(empty);
  await assert.rejects(promoteCheckpoint(manifest, empty), /already exists/);
  assert.deepEqual(await readFile(join(output, 'best.glb')), model);
});

test('relative traversal and symlinked directories cannot supply assets or receive publication', async t => {
  const root = await workspace(t), work = join(root, 'work'), outside = join(root, 'outside');
  await mkdir(work);
  await mkdir(outside);
  const manifest = join(work, 'manifest.json'), output = join(work, 'selection');
  const model = glb('outside');
  const traversal = candidate('traversal', null, reviewers(1), sha(model));
  const alias = candidate('alias', traversal, reviewers(1), sha(model));
  evidence(traversal, '../outside/model').witness = 'valid.json';
  evidence(alias, 'alias/model').witness = 'valid.json';
  await writeFile(join(outside, 'model.glb'), model);
  await json(join(work, 'valid.json'), witness(sha(model)));
  await json(manifest, { schemaVersion: 1, candidates: [traversal, alias] });
  await symlink(outside, join(work, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const report = await promoteCheckpoint(manifest, output);
  assert.equal(report.selected, null);
  assert.deepEqual(report.decisions.map(row => row.evidence[0].reason), ['asset-unavailable', 'asset-unavailable']);
  await assert.rejects(promoteCheckpoint(manifest, join(work, 'alias', 'selection')), /without symlinks/);
  assert.deepEqual(await readdir(outside), ['model.glb']);
});
