import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { test } from 'node:test';
import { createJob, listJobs } from '../src/forge.mjs';
import {
  createStagedItem, listStagedItems, readStagedAsset, readStagedCandidate, readStagedItem,
  reviewStagedCandidate, runStagedStage,
} from '../src/staged3d.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../tools/staged-3d.mjs', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function pngChunk(type, payload) {
  const chunk = Buffer.alloc(12 + payload.length);
  chunk.writeUInt32BE(payload.length);
  chunk.write(type, 4);
  payload.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const value of chunk.subarray(4, -4)) {
    crc ^= value;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}

function png(seed) {
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(Buffer.from([0, seed & 255, 64, 128, 255]))), pngChunk('IEND', Buffer.alloc(0))]);
}

function glb(marker) {
  const text = JSON.stringify({ asset: { version: '2.0', extras: { marker } }, scene: 0,
    scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteLength: 36, target: 34962 }], buffers: [{ byteLength: 36 }] });
  const jsonSize = Math.ceil(Buffer.byteLength(text) / 4) * 4;
  const result = Buffer.alloc(28 + jsonSize + 36);
  result.write('glTF');
  result.writeUInt32LE(2, 4);
  result.writeUInt32LE(result.length, 8);
  result.writeUInt32LE(jsonSize, 12);
  result.write('JSON', 16);
  result.fill(32, 20, 20 + jsonSize);
  result.write(text, 20);
  result.writeUInt32LE(36, 20 + jsonSize);
  result.write('BIN\0', 24 + jsonSize);
  result.writeFloatLE(1, 28 + jsonSize + 12);
  result.writeFloatLE(1, 28 + jsonSize + 28);
  return result;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'forge-staged-'));
  const calls = [];
  const uploads = new Map();
  const history = new Map();
  const files = new Map();
  let nextDownload;
  const server = createServer((req, res) => {
    async function handle() {
      const url = new URL(req.url, 'http://localhost');
      const json = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
      const body = async () => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        return Buffer.concat(chunks);
      };
      if (req.method === 'POST' && url.pathname === '/upload/image') {
        const boundary = Buffer.from(`\r\n--${req.headers['content-type'].split('boundary=')[1]}`);
        const bytes = await body();
        const headEnd = bytes.indexOf('\r\n\r\n');
        const name = /filename="([^"]+)"/.exec(bytes.toString('ascii', 0, headEnd))[1];
        const end = bytes.indexOf(boundary, headEnd);
        const subfolder = /name="subfolder"\r\n\r\n([^\r]+)/.exec(bytes.toString('ascii', end))?.[1] ?? '';
        uploads.set(subfolder ? `${subfolder}/${name}` : name, bytes.subarray(headEnd + 4, end));
        return json({ name, subfolder, type: 'input' });
      }
      if (req.method === 'POST' && url.pathname === '/prompt') {
        const { prompt_id, prompt } = JSON.parse(await body());
        const classes = Object.values(prompt).map(node => node.class_type);
        const stage = classes.includes('KSampler') ? 'reference' : classes.includes('Hunyuan3DPaintROCm') ? 'paint' : 'mesh';
        const seed = prompt[stage === 'reference' ? '6' : '5']?.inputs.seed;
        const reference = prompt['1']?.inputs.image ? uploads.get(prompt['1'].inputs.image) : undefined;
        const geometry = prompt['10']?.inputs.model_file ? uploads.get(prompt['10'].inputs.model_file) : undefined;
        calls.push({ stage, seed, prompt, promptId: prompt_id, reference, geometry });
        const filename = `${prompt_id}.${stage === 'reference' ? 'png' : 'glb'}`;
        files.set(filename, { stage, seed, bytes: stage === 'reference' ? png(seed) : glb(`${stage}-${calls.length}`) });
        const node = stage === 'mesh' ? '6' : stage === 'paint' ? '9' : '8';
        const key = stage === 'reference' ? 'images' : '3d';
        history.set(prompt_id, { status: { completed: true, status_str: 'success' },
          outputs: { [node]: { [key]: [{ filename, subfolder: '', type: 'output' }] } } });
        return json({ prompt_id, node_errors: {} });
      }
      if (url.pathname.startsWith('/history/')) {
        const id = url.pathname.slice('/history/'.length);
        return json(history.has(id) ? { [id]: history.get(id) } : {});
      }
      if (url.pathname === '/queue') return json({ queue_pending: [], queue_running: [] });
      if (url.pathname === '/view') {
        const file = files.get(url.searchParams.get('filename'));
        if (!file) { res.writeHead(404).end(); return; }
        if (nextDownload?.matches(file)) {
          const effect = nextDownload.effect;
          nextDownload = undefined;
          return effect(res);
        }
        return res.end(file.bytes);
      }
      res.writeHead(404).end();
    }
    handle().catch(error => res.writeHead(500).end(error.message));
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const options = { endpoint, timeoutMs: 2500 };
  return { root, options, calls,
    runCli: (...args) => exec(process.execPath, [cli, ...args, '--output', root, '--comfy-url', endpoint, '--timeout', '2500']),
    failOnce(matches) { nextDownload = { matches, effect: res => res.writeHead(503).end() }; },
    holdOnce(matches) {
      const entered = Promise.withResolvers();
      nextDownload = { matches, effect: () => entered.resolve() };
      return entered.promise;
    },
  };
}

const review = (root, id, candidate, decision) => reviewStagedCandidate(root, id, { sha256: candidate.sha256, decision });

function corrupt(bytes) {
  const copy = Buffer.from(bytes);
  copy[copy.length - 1] ^= 1;
  return copy;
}

function recordedFile(root, id, artifact) {
  return join(root, 'staged-3d', id, artifact.file);
}

test('falha parcial preserva referências; revisão e geometria exigem os bytes exatos', { timeout: 10000 }, async t => {
  const { root, options, calls, failOnce, runCli } = await fixture(t);
  const id = 'bau';
  await createStagedItem(root, { id, name: 'Baú', prompt: 'Wood chest', seed: 8 });
  await assert.rejects(runStagedStage(root, id, 'mesh', options), { code: 'CONFLICT' });
  failOnce(file => file.stage === 'reference' && file.seed === 9);
  await assert.rejects(runStagedStage(root, id, 'reference', { ...options, seeds: [8, 9] }), /HTTP 503/);
  const interrupted = await readStagedItem(root, id);
  assert.deepEqual(interrupted.candidates.map(candidate => candidate.sha256), [hash(png(8))]);
  assert.equal(interrupted.attempts['reference-9'].promptId, calls[1].promptId);

  for (const [seed, artifact] of [[8, interrupted.references[0].outputs[0]], [9, interrupted.attempts['reference-9'].workflow]]) {
    const path = recordedFile(root, id, artifact);
    const bytes = await readFile(path);
    await writeFile(path, corrupt(bytes));
    await assert.rejects(runStagedStage(root, id, 'reference', { ...options, seeds: [10, seed] }), { code: 'INTEGRITY' });
    assert.equal(calls.length, 2, 'a seed nova não deve entrar na fila antes da verificação de todo o lote');
    await writeFile(path, bytes);
  }

  const { stdout } = await runCli('reference', id, '--seed', '8', '--seed', '9');
  const item = JSON.parse(stdout);
  assert.deepEqual(calls.map(({ stage, seed }) => [stage, seed]), [['reference', 8], ['reference', 9]]);
  assert.deepEqual(item.candidates.map(candidate => candidate.sha256), [hash(png(8)), hash(png(9))]);
  await assert.rejects(review(root, id, { sha256: '0'.repeat(64) }, 'approve'), { code: 'NOT_FOUND' });
  const [discarded, chosen] = item.candidates;
  await review(root, id, discarded, 'reject');
  await assert.rejects(review(root, id, discarded, 'approve'), { code: 'CONFLICT' });

  const image = await readStagedCandidate(root, id, chosen.sha256);
  assert.equal(image.contentType, 'image/png');
  await writeFile(image.path, corrupt(image.bytes));
  await assert.rejects(readStagedCandidate(root, id, chosen.sha256), { code: 'INTEGRITY' });
  await assert.rejects(review(root, id, chosen, 'approve'), { code: 'INTEGRITY' });
  await writeFile(image.path, image.bytes);
  assert.equal((await review(root, id, chosen, 'approve')).approval.sha256, chosen.sha256);
  await assert.rejects(runStagedStage(root, id, 'paint', options), { code: 'CONFLICT' });
  await writeFile(image.path, corrupt(image.bytes));
  await assert.rejects(runStagedStage(root, id, 'mesh', options), { code: 'INTEGRITY' });
  assert.equal(calls.length, 2);
  await writeFile(image.path, image.bytes);

  const withMesh = await runStagedStage(root, id, 'mesh', options);
  const [meshCall] = calls.slice(2);
  assert.deepEqual(meshCall.reference, image.bytes);
  assert.deepEqual(withMesh.mesh.inputs, { reference: chosen.sha256 });
  const graph = await readFile(recordedFile(root, id, withMesh.mesh.workflow));
  assert.equal(hash(graph), withMesh.mesh.workflow.sha256);
  assert.deepEqual(JSON.parse(graph), meshCall.prompt);
  const mesh = await readStagedAsset(root, id, 'mesh');
  await writeFile(mesh.path, corrupt(mesh.bytes));
  await assert.rejects(runStagedStage(root, id, 'paint', options), { code: 'INTEGRITY' });
  assert.equal(calls.length, 3);
});

test('três itens independentes retomam pintura após interrupção sem recalcular a malha', { timeout: 10000 }, async t => {
  const { root, options, calls, holdOnce, runCli } = await fixture(t);
  const { job: classic } = await createJob({ brief: { name: 'normal', kind: 'mesh' }, provider: 'recipe', recipe: {} }, root);
  const items = [['bau', 'Baú'], ['farol', 'Farol'], ['ponte', 'Ponte']];
  await Promise.all(items.map(([id, name], i) => createStagedItem(root, { id, name, prompt: name, seed: i + 5 })));
  assert.deepEqual((await listStagedItems(root)).map(({ id, name }) => [id, name]), items);
  assert.deepEqual((await listJobs(root)).map(job => job.id), [classic.id]);

  for (const [index, [id]] of items.entries()) {
    const candidate = (await runStagedStage(root, id, 'reference', options)).candidates[0];
    assert.equal(candidate.sha256, hash(png(index + 5)));
    await review(root, id, candidate, 'approve');
    const meshState = await runStagedStage(root, id, 'mesh', options);
    const glbAsset = await readStagedAsset(root, id, 'mesh');
    let painted;
    if (index === 0) {
      const entered = holdOnce(file => file.stage === 'paint');
      const childRun = runCli('paint', id);
      await Promise.race([entered, childRun.then(() => assert.fail('A pintura terminou antes da interrupção.'))]);
      const locked = runStagedStage(root, id, 'paint', options);
      await assert.rejects(locked, { code: 'CONFLICT' });
      const rejected = assert.rejects(childRun, error => error.killed);
      assert.equal(childRun.child.kill('SIGKILL'), true);
      await rejected;
      const checkpoint = await readStagedItem(root, id);
      assert.equal(checkpoint.phase, 'paint');
      assert.equal(checkpoint.paint, null);
      assert.equal(checkpoint.attempts.paint.promptId, calls.at(-1).promptId);
      painted = JSON.parse((await runCli('paint', id)).stdout);
    } else painted = await runStagedStage(root, id, 'paint', options);
    const last = calls.at(-1);
    assert.equal(last.stage, 'paint');
    assert.deepEqual(last.reference, png(index + 5));
    assert.deepEqual(last.geometry, glbAsset.bytes);
    assert.equal(last.prompt['10'].inputs.model_file, `3d/forge/${meshState.mesh.artifact.sha256}.glb`);
    assert.deepEqual(last.prompt['11'].inputs.model_3d, ['10', 0]);
    assert.deepEqual(last.prompt['8'].inputs.mesh, ['11', 0]);
    assert.ok(!Object.values(last.prompt).some(node => node.class_type === 'TripoSGImageToMeshROCm'));
    assert.equal(painted.phase, 'complete');
    assert.equal(painted.paint.inputs.mesh, meshState.mesh.artifact.sha256);
    assert.equal(hash((await readStagedAsset(root, id, 'paint')).bytes), painted.paint.artifact.sha256);
    for (const stage of ['reference', 'mesh', 'paint']) {
      const reused = await runStagedStage(root, id, stage, { endpoint: 'http://example.com' });
      assert.equal(reused.phase, 'complete');
    }
  }
  assert.deepEqual(calls.map(call => call.stage), ['reference', 'mesh', 'paint', 'reference', 'mesh', 'paint', 'reference', 'mesh', 'paint']);
});

test('tentativa interrompida retoma na origem registrada sem reenviar o prompt', { timeout: 10000 }, async t => {
  const first = await fixture(t);
  const second = await fixture(t);
  const { root, options, calls, failOnce } = first;
  await createStagedItem(root, { id: 'bau', prompt: 'Wood chest' });
  failOnce(file => file.stage === 'reference');
  await assert.rejects(runStagedStage(root, 'bau', 'reference', options), /HTTP 503/);
  const [{ promptId }] = calls;

  await assert.rejects(runStagedStage(root, 'bau', 'reference', second.options), { code: 'CONFLICT' });
  assert.equal(second.calls.length, 0);
  const resumed = await runStagedStage(root, 'bau', 'reference', { timeoutMs: options.timeoutMs });
  assert.equal(resumed.references[0].promptId, promptId);
  assert.equal(resumed.references[0].endpoint, options.endpoint);
  assert.equal(calls.length, 1);
});

test('linhagem corrompida bloqueia nova aprovação, geometria e download', { timeout: 10000 }, async t => {
  const { root, options, calls } = await fixture(t);
  const id = 'bau';
  await createStagedItem(root, { id, prompt: 'Wood chest' });
  const { candidates: [chosen, alternate] } = await runStagedStage(root, id, 'reference', { ...options, seeds: [8, 9] });
  const approved = await review(root, id, chosen, 'approve');
  const path = join(root, 'staged-3d', id, 'checkpoint.json');
  const write = item => writeFile(path, JSON.stringify(item));

  await write({ ...approved, references: [approved.references[1]] });
  await assert.rejects(readStagedCandidate(root, id, chosen.sha256), { code: 'INTEGRITY' });
  await assert.rejects(runStagedStage(root, id, 'mesh', options), { code: 'INTEGRITY' });

  await write({ ...approved, approval: { ...approved.approval, candidateId: alternate.id } });
  await assert.rejects(runStagedStage(root, id, 'mesh', options), { code: 'INTEGRITY' });
  assert.deepEqual(calls.map(call => call.stage), ['reference', 'reference']);

  await write(approved);
  const withMesh = await runStagedStage(root, id, 'mesh', options);
  const wrongInputs = { ...withMesh.mesh, inputs: { reference: alternate.sha256 } };
  await write({ ...withMesh, mesh: wrongInputs });
  await assert.rejects(readStagedAsset(root, id, 'mesh'), { code: 'INTEGRITY' });
  await assert.rejects(runStagedStage(root, id, 'paint', options), { code: 'INTEGRITY' });

  await write({ ...withMesh, approval: null });
  await assert.rejects(review(root, id, alternate, 'approve'), { code: 'INTEGRITY' });
  assert.deepEqual(calls.map(call => call.stage), ['reference', 'reference', 'mesh']);
});

test('plano rejeita ligação à malha aprovada removida por um binding', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-staged-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { plan } = await createStagedItem(root, { id: 'original', prompt: 'Wood chest' });
  const [, , paint] = plan.stages;
  paint.workflow['12'] = { ...paint.workflow['10'], inputs: { ...paint.workflow['10'].inputs, model_file: 'other.glb' } };
  paint.workflow['13'] = { class_type: 'Get3DComponents', inputs: { model_3d: ['12', 0] } };
  paint.workflow['8'].inputs.mesh = ['13', 0];
  paint.workflow['1'].inputs.image = ['11', 0]; // Replaced by the reference upload before submission.

  await assert.rejects(createStagedItem(root, { id: 'stale-paint', prompt: 'Wood chest', plan }), { code: 'BAD_REQUEST' });
  assert.equal(await readStagedItem(root, 'stale-paint'), null);
});
