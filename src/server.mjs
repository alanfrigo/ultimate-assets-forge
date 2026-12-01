import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { resolve } from 'node:path';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { agentCatalog, createJob, failJob, listJobs, loadExamples, mime, parseRequest, pathForArtifact, performJob, readJob, schemaFor } from './forge.mjs';
import { createStagedItem, listStagedItems, readStagedItem, runStagedStage, reviewStagedCandidate, readStagedCandidate, readStagedAsset } from './staged3d.mjs';
import { benchmarkCatalog, benchmarkFile } from './benchmark-catalog.mjs';
import { pipelineBenchmarkCatalog } from './pipeline-3d-benchmark.mjs';
import { blenderPairCatalog } from './blender-pair-benchmark.mjs';
import { realismBenchmarkCatalog } from './blender-realism-benchmark.mjs';
import { promptWorkflowCatalog } from './prompt-workflow-benchmark.mjs';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']],
  ['/review.js', ['review.js', 'text/javascript']],
  ['/staged-3d.js', ['staged-3d.js', 'text/javascript']],
  ['/prompt-enhancement.mjs', ['../src/prompt-enhancement.mjs', 'text/javascript']],
  ['/benchmarks', ['benchmarks.html', 'text/html']], ['/benchmarks.js', ['benchmarks.js', 'text/javascript']],
  ['/benchmarks.css', ['benchmarks.css', 'text/css']],
]);
const comparisonPages = new Set(['/benchmarks/pipelines-3d', '/benchmarks/blender-mcp', '/benchmarks/realismo-3d', '/benchmarks/prompt-workflow']);
const modelViewer = new URL('../node_modules/@google/model-viewer/dist/model-viewer.min.js', import.meta.url);
const jsonType = 'application/json; charset=utf-8';
const bodyLimit = 2 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function send(res, status, data, type = jsonType) {
  res.writeHead(status, { 'Content-Type': type });
  res.end(type === jsonType ? JSON.stringify(data) : data);
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') throw new HttpError(415, 'Envie application/json.');
  if (Number(req.headers['content-length']) > bodyLimit) throw new HttpError(413, 'O pedido excede 2 MiB.');
  let length = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > bodyLimit) { req.resume(); throw new HttpError(413, 'O pedido excede 2 MiB.'); }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks, length).toString('utf8')); }
  catch (error) { throw new HttpError(400, error.message); }
}

function requireOrigin(req, host) {
  if (req.headers.origin && req.headers.origin !== `http://${host}`) throw new HttpError(403, 'Origem não autorizada.');
}

const stagedBase = '/api/staged-3d';
const stagedRoute = /^\/api\/staged-3d\/([a-z0-9][a-z0-9_-]{0,63})(?:\/(reference|mesh|paint|review|candidates\/[a-f0-9]{64}|assets\/(?:mesh|paint)))?$/;
const stagedCodes = new Map([['BAD_REQUEST', 400], ['NOT_FOUND', 404], ['CONFLICT', 409], ['INTEGRITY', 409]]);

function galleryItem(job) {
  return !job.artifacts ? job : { ...job, artifacts: job.artifacts.map(item => ({ ...item, url: `/api/jobs/${job.id}/files/${encodeURIComponent(item.name)}` })) };
}

function sendArtifact(req, res, path, item) {
  const size = item.bytes;
  const ext = item.name.slice(item.name.lastIndexOf('.') + 1).toLowerCase();
  const headers = { 'Content-Type': mime[ext], 'Accept-Ranges': 'bytes', 'Content-Length': size };
  if (ext === 'glb' || ext === 'json') headers['Content-Disposition'] = `attachment; filename="${item.name}"`;
  let status = 200;
  let start = 0, end = size - 1;
  if (req.headers.range !== undefined) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (match) {
      start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      if (match[1] && match[2]) end = Math.min(end, Number(match[2]));
    }
    if (!match || (!match[1] && !match[2]) || start > end || !Number.isSafeInteger(start)) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    headers['Content-Length'] = end - start + 1;
  }
  const stream = createReadStream(path, { start, end });
  stream.once('open', () => { res.writeHead(status, headers); stream.pipe(res); });
  stream.once('error', () => { if (res.headersSent) res.destroy(); else send(res, 404, { error: 'Arquivo indisponível.' }); });
  res.once('close', () => stream.destroy());
}

async function startServer() {
  const root = resolve(process.env.FORGE_OUTPUT || 'out');
  const port = Number(process.env.FORGE_PORT || 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('FORGE_PORT inválida.');
  const options = { root, endpoint: process.env.FORGE_COMFY_URL };
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  await mkdir(root, { recursive: true });
  const examples = await loadExamples();
  const assets = new Map(await Promise.all([...staticFiles].map(async ([route, [file, type]]) => [route, [await readFile(new URL(`../public/${file}`, import.meta.url)), `${type}; charset=utf-8`]])));
  const active = new Map();
  let reserving = 0, reservingComfy = 0, stagedGpu = false, stopping = false;

  const gpuBusy = () => stagedGpu || reservingComfy || [...active.values()].some(entry => entry.job.provider === 'comfy');

  async function handleStaged(req, res, path, host) {
    let generating = false;
    try {
      const [, id, action] = stagedRoute.exec(path) ?? [];
      if (req.method === 'GET') {
        if (path === stagedBase) { send(res, 200, await listStagedItems(root)); return; }
        if (id && !action) {
          const item = await readStagedItem(root, id);
          if (item) { send(res, 200, item); return; }
        } else if (action?.startsWith('candidates/')) {
          const file = await readStagedCandidate(root, id, action.slice(11));
          if (file) { send(res, 200, file.bytes, file.contentType); return; }
        } else if (action?.startsWith('assets/')) {
          const stage = action.slice(7);
          const file = await readStagedAsset(root, id, stage);
          if (file) {
            res.setHeader('Content-Disposition', `attachment; filename="${id}-${stage}.glb"`);
            send(res, 200, file.bytes, file.contentType);
            return;
          }
        }
      } else if (req.method === 'POST') {
        requireOrigin(req, host);
        const body = await readJson(req);
        if (!body || Array.isArray(body) || typeof body !== 'object') throw new HttpError(400, 'Envie um objeto JSON.');
        if (path === stagedBase) {
          const { id: itemId, name, prompt, seed } = body;
          send(res, 201, await createStagedItem(root, { id: itemId, name, prompt, seed }));
          return;
        }
        if (action === 'review') {
          const { sha256, decision } = body;
          send(res, 200, await reviewStagedCandidate(root, id, { sha256, decision }));
          return;
        }
        if (action === 'reference' || action === 'mesh' || action === 'paint') {
          if (stopping || gpuBusy() || active.size + reserving >= 2) throw new HttpError(429, 'GPU ocupada. Tente quando o job atual concluir.');
          stagedGpu = generating = true;
          send(res, 200, await runStagedStage(root, id, action, { seeds: body.seeds, endpoint: options.endpoint }));
          return;
        }
      }
      throw new HttpError(404, 'Item ou arquivo 3D não encontrado.');
    } catch (error) {
      const status = stagedCodes.get(error.code) ?? (generating && !error.status ? 502 : null);
      if (status) throw new HttpError(status, error.message);
      throw error;
    } finally {
      if (generating) stagedGpu = false;
    }
  }

  async function route(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    const host = req.headers.host;
    if (!hosts.has(host)) throw new HttpError(403, 'Use o endereço local do Forge.');
    const path = req.url.split('?', 1)[0];
    if (path === stagedBase || stagedRoute.test(path)) return handleStaged(req, res, path, host);
    if (req.method === 'GET') {
      const file = assets.get(comparisonPages.has(path) ? '/benchmarks' : path);
      if (file) { send(res, 200, ...file); return; }
      if (path === '/vendor/model-viewer.min.js') {
        const info = await stat(modelViewer, { throwIfNoEntry: false });
        if (!info?.isFile()) throw new HttpError(503, 'Visualizador 3D indisponível. Execute npm ci.');
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': info.size });
        await pipeline(createReadStream(modelViewer), res);
        return;
      }
      if (path === '/api/examples') { send(res, 200, examples); return; }
      if (path === '/api/agent/catalog' || path === '/api/agent/schema') {
        const selected = new URLSearchParams(req.url.slice(path.length + 1)).getAll('kind');
        if (selected.length > 1) throw new HttpError(400, 'Informe uma única categoria.');
        try {
          const data = path === '/api/agent/catalog' ? agentCatalog(selected[0], examples) : schemaFor(selected[0]);
          send(res, 200, data);
        } catch (error) { throw new HttpError(400, error.message); }
        return;
      }
      if (path === '/api/jobs') { send(res, 200, (await listJobs(root)).map(galleryItem)); return; }
      if (path === '/api/benchmarks') { send(res, 200, await benchmarkCatalog(root)); return; }
      if (path === '/api/benchmarks/pipelines-3d') { send(res, 200, await pipelineBenchmarkCatalog(relative => benchmarkFile(root, relative))); return; }
      if (path === '/api/benchmarks/blender-mcp') { send(res, 200, await blenderPairCatalog(relative => benchmarkFile(root, relative))); return; }
      if (path === '/api/benchmarks/realismo-3d') { send(res, 200, await realismBenchmarkCatalog(relative => benchmarkFile(root, relative))); return; }
      if (path === '/api/benchmarks/prompt-workflow') { send(res, 200, await promptWorkflowCatalog(relative => benchmarkFile(root, relative))); return; }
      if (path.startsWith('/benchmarks/files/')) {
        const evidence = await benchmarkFile(root, path.slice('/benchmarks/files/'.length));
        if (!evidence) throw new HttpError(404, 'Laudo ou captura não encontrado.');
        if ((evidence.contentType === 'audio/wav' || evidence.contentType === 'video/mp4') && evidence.bytes) return sendArtifact(req, res, evidence.path, evidence);
        res.writeHead(200, { 'Content-Type': evidence.contentType, 'Content-Length': evidence.bytes });
        await pipeline(createReadStream(evidence.path), res);
        return;
      }
      const match = /^\/api\/jobs\/([^/]+)(?:\/files\/([^/]+))?$/.exec(path);
      if (match) {
        const job = await readJob(root, match[1]);
        if (job && !match[2]) { send(res, 200, galleryItem(job)); return; }
        if (!match[2]) throw new HttpError(404, 'Job não encontrado.');
        let name;
        try { name = decodeURIComponent(match[2]); } catch { throw new HttpError(400, 'Nome de arquivo inválido.'); }
        const artifactPath = pathForArtifact(root, job, name);
        if (artifactPath) { sendArtifact(req, res, artifactPath, job.artifacts.find(item => item.name === name)); return; }
      }
    } else if (req.method === 'POST' && path === '/api/jobs') {
      requireOrigin(req, host);
      const body = await readJson(req);
      let input;
      try { input = parseRequest(body); } catch (error) { throw new HttpError(400, error.message); }
      const comfy = input.provider === 'comfy';
      if (stopping || active.size + reserving + Number(stagedGpu) >= 2 || (comfy && gpuBusy())) throw new HttpError(429, 'Forge ocupado. Tente quando o job atual concluir.');
      reserving++;
      if (comfy) reservingComfy++;
      try {
        const { job, request } = await createJob(input, root);
        let worker;
        try { worker = new Worker(new URL(import.meta.url), { workerData: { job, request, options } }); }
        catch (error) { await failJob(job, root, error); throw error; }
        active.set(job.id, { worker, job });
        let workerError;
        worker.on('error', error => { workerError = error; });
        worker.once('exit', async code => {
          try {
            if (!code) return;
            const stored = await readJob(root, job.id);
            if (stored?.status === 'running') await failJob(job, root, workerError ?? new Error(stopping ? 'Forge encerrado durante o job.' : `Worker saiu com código ${code}.`));
          } catch (error) { console.error(error.message); }
          finally { active.delete(job.id); }
        });
        send(res, 202, { id: job.id, status: job.status });
        return;
      } finally {
        reserving--;
        if (comfy) reservingComfy--;
      }
    }
    throw new HttpError(404, 'Recurso não encontrado.');
  }

  const server = createServer({ requestTimeout: 15_000 }, (req, res) => {
    route(req, res).catch(error => {
      if (!error.status) console.error(error);
      if (res.headersSent) { res.destroy(); return; }
      send(res, error.status || 500, { error: error.status ? error.message : 'Erro ao acessar o job.' });
    });
  });
  server.listen(port, '127.0.0.1', () => console.log(`Forge: http://127.0.0.1:${port} — ${root}`));
  function stop() {
    stopping = true;
    server.close();
    if (active.size) console.log('Encerrando após finalizar os jobs ativos.');
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (isMainThread) await startServer();
else await performJob(workerData.job, workerData.request, workerData.options);
