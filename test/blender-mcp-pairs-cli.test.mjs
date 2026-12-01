import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const runner = fileURLToPath(new URL('../tools/blender-mcp-pairs.mjs', import.meta.url));
const exec = promisify(execFile);
const caseId = 'lanterna-realista';
const provider = 'claude';
const args = ['--case', caseId, '--provider', provider, '--repeat', '1', '--port', '43951'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function output(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'forge-pairs-args-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const launch = (directory, ...options) => exec(process.execPath, [runner, ...args, '--output', directory, ...options], { windowsHide: true });
const rejected = (command, message) => assert.rejects(command, error => error.code === 1 && message.test(error.stderr));

async function put(filename, body) {
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body);
}

test('legacy and phased invocations keep independently claimed slots untouched', async t => {
  const directory = await output(t);
  const slot = join(directory, caseId, provider, 'r1');
  const legacy = join(slot, 'run.json');
  const draft = join(slot, 'draft', 'run.json');
  await put(legacy, 'legacy');
  await put(draft, 'draft');
  await Promise.all([
    rejected(launch(directory), /EEXIST/),
    rejected(launch(directory, '--phase', 'draft', '--author-seconds', '780'), /EEXIST.*draft/),
    rejected(launch(directory, '--phase', 'review-1', '--checkpoint', 'arbitrary.blend'), /--checkpoint FILE and --review FILE together/),
    rejected(launch(directory, '--phase', 'draft', '--checkpoint', 'arbitrary.blend', '--review', 'feedback.txt'), /--checkpoint FILE and --review FILE together/),
  ]);
  assert.deepEqual(await Promise.all([readFile(legacy, 'utf8'), readFile(draft, 'utf8')]), ['legacy', 'draft']);
});

test('revision accepts the witnessed immediate parent, not a copy or a modified checkpoint', async t => {
  const directory = await output(t);
  const slot = join(directory, caseId, provider, 'r1');
  const parent = join(slot, 'draft');
  const checkpoint = join(directory, '.private', caseId, provider, 'r1', 'draft', 'attempt-1', 'checkpoint.blend');
  const review = join(directory, 'feedback.txt');
  const copy = join(directory, 'arbitrary.blend');
  const data = Buffer.from('synthetic CLI checkpoint fixture');
  const glb = Buffer.from('676c54460200000018000000040000004a534f4e7b7d2020', 'hex');
  await Promise.all([
    put(checkpoint, data), put(copy, data), put(review, 'Preservar a silhueta; ajustar o pivô medido.'),
    put(join(parent, 'asset.glb'), glb), put(join(parent, 'review.png'), Buffer.from('89504e470d0a1a0a', 'hex')),
    put(join(parent, 'run.json'), { schemaVersion: 1, caseId, provider, repeat: 1, phase: 'draft', status: 'interim',
      checkpointSha256: sha(data), assetSha256: sha(glb), bridge: {
        addonSha256: '77113ddd0bc67be75e61f2b723c5d4e2fda58e01ea207f65b03441f9d995371c',
        wheelSha256: '7dc6dd3b730e8dee0e0b56103df65c81fab859d4d55b59d0e6534594e814e348',
        attempts: [{ attempt: 1, status: 'interim' }],
      } }),
    put(join(parent, 'witness.json'), { schemaVersion: 1, sha256: sha(glb), checks: [{ name: 'Review contact sheet', status: 'pass' }] }),
    mkdir(join(slot, 'review-1'), { recursive: true }),
  ]);
  const revise = filename => launch(directory, '--phase', 'review-1', '--author-seconds', '420', '--checkpoint', filename, '--review', review);
  await Promise.all([
    rejected(revise(checkpoint), /EEXIST.*review-1/),
    rejected(revise(copy), /preceding phase’s accepted checkpoint/),
  ]);
  await put(checkpoint, 'updated after the witness');
  await rejected(revise(checkpoint), /must match their published digests/);
});
