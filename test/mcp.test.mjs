import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const mcp = fileURLToPath(new URL('../src/mcp.mjs', import.meta.url));
const app = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const init = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'forge-test', version: '1' } };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const refPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr1sAAAAASUVORK5CYII=', 'base64');

async function listen(server) {
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  return server.address().port;
}

function child(t, file, cwd, env) {
  const processHandle = spawn(process.execPath, [file], { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: processHandle.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let stderr = '';
  processHandle.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const done = once(processHandle, 'close');
  t.after(async () => {
    processHandle.stdin.end();
    if (processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill();
    await done;
  });
  return { write: data => processHandle.stdin.write(data), async line() {
    const { value, done } = await lines.next();
    assert.equal(done, false, stderr || `No output from ${file}`);
    return value;
  } };
}

function client(processHandle) {
  let id = 0;
  function send(method, params, requestId = ++id) {
    processHandle.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
    return requestId;
  }
  async function receive(requestId) {
    const response = JSON.parse(await processHandle.line());
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.id, requestId);
    return response;
  }
  const request = (method, params) => receive(send(method, params));
  return { send, receive, request, raw: processHandle.write,
    notify: (method, params) => processHandle.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\r\n`),
    tool: async (name, args) => toolResult(await request('tools/call', { name, arguments: args })),
  };
}

function toolResult(response) {
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  const { content, structuredContent, isError } = response.result;
  assert.deepEqual(content, [{ type: 'text', text: JSON.stringify(structuredContent) }]);
  return { data: structuredContent, isError };
}

function value({ data, isError }) {
  assert.notEqual(isError, true, JSON.stringify(data));
  return data;
}

// Hold a reference submission at the provider boundary; the Forge HTTP and stdio processes are real.
async function referenceProvider(t) {
  const queued = Promise.withResolvers();
  const release = Promise.withResolvers();
  const provider = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/prompt') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { prompt_id } = JSON.parse(body);
      queued.resolve(prompt_id);
      await release.promise;
      res.end(JSON.stringify({ prompt_id }));
    } else if (req.url.startsWith('/history/')) {
      const id = req.url.slice('/history/'.length);
      res.end(JSON.stringify({ [id]: { outputs: { 8: { images: [{ filename: 'ref.png', subfolder: '', type: 'output' }] } } } }));
    } else if (req.url.startsWith('/view?')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(refPng);
    } else {
      res.writeHead(404).end();
    }
  });
  const port = await listen(provider);
  t.after(async () => {
    release.resolve();
    await new Promise(resolve => { provider.close(resolve); provider.closeAllConnections(); });
  });
  return { url: `http://127.0.0.1:${port}`, queued: queued.promise, release: release.resolve };
}

function httpPost(origin, path, body) {
  return fetch(`${origin}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { Origin: origin, 'Content-Type': 'application/json' } });
}

test('Forge MCP uses real stdio and the existing HTTP app', { timeout: 12_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-mcp-'));
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const provider = await referenceProvider(t);
  const server = child(t, app, root, { FORGE_PORT: String(port), FORGE_OUTPUT: join(root, 'outputs'), FORGE_COMFY_URL: provider.url });
  const rpc = client(child(t, mcp, root, { FORGE_PORT: String(port), FORGE_MCP_ALLOW_CUSTOM_COMFY: '0' }));
  t.after(() => rm(root, { force: true, recursive: true }));
  assert.ok((await server.line()).includes(origin));

  await t.test('negotiates MCP and recovers after invalid frames, requests and notifications', async () => {
    assert.equal((await rpc.request('tools/list')).error.code, -32002);
    assert.equal((await rpc.request('initialize', {})).error.code, -32602);
    const { result } = await rpc.request('initialize', init);
    assert.equal(result.protocolVersion, init.protocolVersion);
    assert.equal(result.serverInfo.name, 'ultimate-assets-forge');
    assert.deepEqual(result.capabilities.tools, {});
    rpc.notify('notifications/initialized');
    rpc.notify('unknown/notification');
    rpc.notify('tools/call', { name: 'forge_3d_create', arguments: { id: 'notification_item', prompt: 'Must be ignored' } });
    assert.deepEqual((await rpc.request('ping')).result, {});
    assert.equal((await rpc.request('does-not-exist')).error.code, -32601);
    assert.equal((await rpc.request('tools/call', { name: 'does-not-exist' })).error.code, -32602);
    rpc.raw(Buffer.from([0xff, 0x0a]));
    assert.equal((await rpc.receive(null)).error.code, -32700);
    rpc.raw('{bad json}\n');
    assert.equal((await rpc.receive(null)).error.code, -32700);
    rpc.raw(Buffer.alloc(2 * 1024 * 1024 + 65_537, 0x20));
    rpc.raw('\n');
    assert.match((await rpc.receive(null)).error.message, /input limit/);
    assert.deepEqual((await rpc.receive(rpc.send('ping', undefined, 'recovered'))).result, {});
    assert.equal((await rpc.tool('forge_3d_get', { id: 'notification_item' })).data.status, 404);
    const { result: { tools } } = await rpc.request('tools/list');
    assert.deepEqual(tools.map(({ name }) => name), ['forge_catalog', 'forge_schema', 'forge_submit', 'forge_job', 'forge_jobs',
      'forge_3d_create', 'forge_3d_get', 'forge_3d_generate', 'forge_3d_review']);
    assert.deepEqual(tools.filter(({ annotations }) => annotations.readOnlyHint).map(({ name }) => name),
      ['forge_catalog', 'forge_schema', 'forge_job', 'forge_jobs', 'forge_3d_get']);
    const submit = tools.find(({ name }) => name === 'forge_submit').inputSchema;
    assert.equal(submit.properties.brief.properties.artBible.properties.excerpt.type, 'string');
    assert.deepEqual(submit.properties.delivery.enum, ['native']);
  });

  await t.test('supports MCP 2025-06-18 and lets only an owner-enabled client forward custom Comfy requests', async t => {
    const optedIn = client(child(t, mcp, root, { FORGE_PORT: String(port), FORGE_MCP_ALLOW_CUSTOM_COMFY: '1' }));
    const protocolVersion = '2025-06-18';
    assert.equal((await optedIn.request('initialize', { ...init, protocolVersion })).result.protocolVersion, protocolVersion);
    optedIn.notify('notifications/initialized');
    const forwarded = await optedIn.tool('forge_submit', { brief: { name: 'missing-plan', kind: 'mesh' }, provider: 'comfy' });
    assert.equal(forwarded.isError, true);
    assert.equal(forwarded.data.status, 400);
    assert.doesNotMatch(forwarded.data.message, /FORGE_MCP_ALLOW_CUSTOM_COMFY/);
  });

  await t.test('discovers the HTTP contract and reports real HTTP failures without submitting blocked requests', async () => {
    const catalog = value(await rpc.tool('forge_catalog'));
    assert.equal(catalog.categories.length, 12);
    const kind = { kind: 'sprite' };
    const categoryResponse = await fetch(`${origin}/api/agent/catalog?kind=sprite`);
    assert.equal(categoryResponse.status, 200);
    assert.deepEqual(value(await rpc.tool('forge_catalog', kind)), await categoryResponse.json());
    const schema = value(await rpc.tool('forge_schema', kind));
    assert.ok(schema.required.includes('layers'));
    const missing = await rpc.tool('forge_schema', { kind: 'missing' });
    assert.equal(missing.isError, true);
    assert.equal(missing.data.status, 400);
    const brief = { name: 'bad-request', kind: 'sprite' };
    const invalid = await rpc.tool('forge_submit', { brief, provider: 'claude' });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.data.status, 400);
    const blocked = await rpc.tool('forge_submit', { brief, provider: 'comfy', plan: {} });
    assert.equal(blocked.isError, true);
    assert.match(blocked.data.message, /FORGE_MCP_ALLOW_CUSTOM_COMFY/);
    assert.deepEqual(value(await rpc.tool('forge_jobs')), { jobs: [] });
  });

  await t.test('submits a native recipe asynchronously and verifies browser-visible artifact links', async () => {
    const artBible = { excerpt: 'Flat warm gold, no external texture.', source: 'Inventory palette' };
    const recipe = { width: 4, height: 4, layers: [{ id: 'body', shapes: [{ type: 'rect', x: 1, y: 1, width: 2, height: 2, fill: '#EAB54E' }] }] };
    const accepted = value(await rpc.tool('forge_submit', { brief: { name: 'mcp-coin', kind: 'sprite', artBible }, recipe, delivery: 'native' }));
    assert.equal(accepted.status, 'running');
    assert.equal(accepted.url, `${origin}/api/jobs/${accepted.id}`);
    let job;
    for (let attempt = 0; attempt < 80; attempt++) {
      job = value(await rpc.tool('forge_job', { id: accepted.id }));
      if (job.status !== 'running') break;
      await delay(25);
    }
    assert.equal(job.status, 'ready', job.error);
    assert.equal(job.delivery, 'native');
    assert.deepEqual(job.brief.artBible, artBible);
    const image = job.artifacts.find(artifact => artifact.name === 'sprite.png');
    assert.equal(image.url, `${accepted.url}/files/sprite.png`);
    const response = await fetch(image.url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(hash(Buffer.from(await response.arrayBuffer())), image.sha256);
    assert.equal(job.quality.url, `${accepted.url}/files/quality.json`);
    const evidence = await fetch(job.quality.url);
    assert.equal(evidence.status, 200);
    const report = await evidence.json();
    assert.equal(report.status, job.quality.status);
    assert.equal(report.candidates.find(({ name }) => name === image.name).sha256, image.sha256);
    assert.deepEqual(value(await rpc.tool('forge_jobs')).jobs.map(({ id }) => id), [accepted.id]);
    assert.equal((await rpc.tool('forge_job', { id: '1111111111111-00000000-0000-0000-0000-000000000000' })).data.status, 404);
  });

  await t.test('shares GPU admission and exposes exact 3D review URLs without a GPU', async () => {
    const id = 'review_item';
    const created = value(await rpc.tool('forge_3d_create', { id, name: 'Review', prompt: 'A painted wooden chest' }));
    assert.equal(created.url, `${origin}/api/staged-3d/${id}`);
    assert.deepEqual(created.candidates, []);
    const malformed = await rpc.tool('forge_3d_get', { id: `${id}\n` });
    assert.equal(malformed.isError, true);
    assert.equal(malformed.data.status, undefined);
    assert.equal((await rpc.tool('forge_3d_generate', { id, stage: 'mesh' })).data.status, 409);
    assert.equal((await rpc.tool('forge_3d_review', { id, sha256: '0'.repeat(64), decision: 'approve' })).data.status, 404);
    const generating = rpc.send('tools/call', { name: 'forge_3d_generate', arguments: { id, stage: 'reference', seeds: [11] } });
    assert.match(await provider.queued, /^[0-9a-f-]{36}$/);
    assert.deepEqual((await rpc.request('ping')).result, {});
    assert.equal((await rpc.tool('forge_3d_generate', { id, stage: 'reference' })).data.status, 429);
    const competingJob = await httpPost(origin, '/api/jobs', { brief: { name: 'competing-job', kind: 'mesh' }, provider: 'comfy', plan: {} });
    assert.equal(competingJob.status, 429);
    await competingJob.arrayBuffer();
    provider.release();
    const generated = value(toolResult(await rpc.receive(generating)));
    const [candidate] = generated.candidates;
    const sha256 = hash(refPng);
    assert.equal(candidate.sha256, sha256);
    assert.equal(candidate.status, 'pending');
    assert.equal(candidate.url, `${created.url}/candidates/${sha256}`);
    assert.equal(generated.references[0].outputs[0].url, candidate.url);
    const picture = await fetch(candidate.url);
    assert.equal(picture.status, 200);
    assert.equal(hash(Buffer.from(await picture.arrayBuffer())), sha256);
    const approved = value(await rpc.tool('forge_3d_review', { id, sha256, decision: 'approve' }));
    assert.deepEqual(approved.approval, { candidateId: sha256, sha256, url: candidate.url });
    assert.deepEqual(value(await rpc.tool('forge_3d_get', { id })).approval, approved.approval);
    assert.equal((await rpc.tool('forge_3d_review', { id, sha256, decision: 'reject' })).data.status, 409);
  });
});

test('Forge MCP rejects a non-port origin and keeps stdout protocol-only', async () => {
  await assert.rejects(promisify(execFile)(process.execPath, [mcp], { env: { ...process.env, FORGE_PORT: 'https://example.invalid:4317' } }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /FORGE_PORT/);
    return true;
  });
});
