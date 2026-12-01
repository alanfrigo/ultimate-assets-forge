import { once } from 'node:events';
import { stdin, stdout } from 'node:process';

const protocolVersions = ['2025-11-25', '2025-06-18'];
const ordinaryMs = 5_000;
const stageMs = 25 * 60_000;
const requestBytes = 2 * 1024 * 1024;
const frameBytes = requestBytes + 64 * 1024;
const responseBytes = 8 * 1024 * 1024;
const concurrentCalls = 8;
const decoder = new TextDecoder('utf-8', { fatal: true });
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const requestId = value => typeof value === 'string' || Number.isSafeInteger(value);

const object = { type: 'object' };
const text = (maxLength, description) => ({ type: 'string', maxLength, description });
const requiredText = (maxLength, description) => ({ ...text(maxLength, description), minLength: 1, pattern: '\\S' });
const shape = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const kind = { type: 'string', pattern: '^[a-z][a-z0-9]{0,63}(?![\\s\\S])', description: 'Exact category key from forge_catalog.' };
const jobName = { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}(?![\\s\\S])' };
const stageId = { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}(?![\\s\\S])' };
const jobId = { type: 'string', pattern: '^[0-9]{13}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\\s\\S])' };
const digest = { type: 'string', pattern: '^[0-9a-f]{64}(?![\\s\\S])' };
const seed = { type: 'integer', minimum: 0, maximum: 0xffffffff };
const choice = (...values) => ({ type: 'string', enum: values });
const stages = ['reference', 'mesh', 'paint'];
const base3d = '/api/staged-3d';
const catalogPath = '/api/agent/catalog';
const queryKind = (path, kind) => `${path}?${new URLSearchParams({ kind })}`;

function toolsFor(origin, allowCustomComfy) {
  const byName = new Map();
  const url = path => new URL(path, origin).href;
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const additive = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const add = (name, annotations, description, inputSchema, request, project) => {
    byName.set(name, { definition: { name, description, inputSchema, annotations }, request, project });
  };
  const jobLinks = job => {
    const path = `/api/jobs/${job.id}`;
    job.url = url(path);
    for (const artifact of job.artifacts ?? []) {
      artifact.url = url(`${path}/files/${encodeURIComponent(artifact.name)}`);
      if (artifact.name === job.quality?.report) job.quality.url = artifact.url;
    }
    return job;
  };
  const stagedLinks = item => {
    const path = `${base3d}/${item.id}`;
    const candidateUrl = hash => url(`${path}/candidates/${hash}`);
    item.url = url(path);
    for (const candidate of item.candidates ?? []) candidate.url = candidateUrl(candidate.sha256);
    for (const run of item.references ?? []) {
      for (const output of run.outputs) output.url = candidateUrl(output.sha256);
    }
    if (item.approval) item.approval.url = candidateUrl(item.approval.sha256);
    for (const stage of ['mesh', 'paint']) {
      if (item[stage]?.artifact) item[stage].artifact.url = url(`${path}/assets/${stage}`);
    }
    return item;
  };

  add('forge_catalog', readOnly, 'Discover Forge categories, native deliverables and review guidance. Supply kind to retrieve a single category.',
    shape({ kind }), ({ kind }) => ({ path: kind === undefined ? catalogPath : queryKind(catalogPath, kind) }));
  add('forge_schema', readOnly, 'Get the exact JSON Schema for a category’s procedural recipe.',
    shape({ kind }, ['kind']), ({ kind }) => ({ path: queryKind('/api/agent/schema', kind) }));
  add('forge_submit', { ...additive, openWorldHint: true }, `Submit an asynchronous Forge job. Poll forge_job using its id. Set delivery to native to require verified native outputs. Claude or Codex may send the brief to their providers. ComfyUI custom graphs ${allowCustomComfy ? 'are enabled by the Forge owner' : 'require the owner to set FORGE_MCP_ALLOW_CUSTOM_COMFY=1; use the fixed staged 3D tools instead'}.`,
    shape({
      brief: shape({ name: jobName, kind, style: text(120, 'Style label.'), prompt: text(6000, 'Asset direction.'), seed,
        maxTriangles: { type: 'integer', minimum: 1, maximum: 1_000_000, description: 'Optional hard triangle ceiling for 3D recipes; Forge repairs once, then fails above it.' },
        artBible: shape({ excerpt: requiredText(4000, 'Relevant art-bible text, not a file path.'),
          source: requiredText(200, 'Source label for attribution, not a file path.') }, ['excerpt']) }, ['name', 'kind']),
      provider: choice('recipe', 'claude', 'codex', 'comfy'), recipe: object, plan: object,
      model: text(120, 'Optional provider model for Claude or Codex.'), delivery: choice('native'),
    }, ['brief']), args => ({ path: '/api/jobs', body: args }), jobLinks);
  add('forge_job', readOnly, 'Read a job status and artifact metadata, including local download URLs and SHA-256 digests when available.',
    shape({ id: jobId }, ['id']), ({ id }) => ({ path: `/api/jobs/${id}` }), jobLinks);
  add('forge_jobs', readOnly, 'List recent jobs from the same history used by the Forge browser.',
    shape(), () => ({ path: '/api/jobs' }), jobs => ({ jobs: jobs.map(jobLinks) }));
  add('forge_3d_create', additive, 'Create a fixed-workflow 3D checkpoint without starting GPU work.',
    shape({ id: stageId, name: requiredText(120, 'Display name.'), prompt: requiredText(8000, 'Reference-image direction.'), seed }, ['prompt']),
    args => ({ path: base3d, body: args }), stagedLinks);
  add('forge_3d_get', readOnly, 'Read the 3D checkpoint, review candidate URLs and digests, and available mesh and paint download URLs.',
    shape({ id: stageId }, ['id']), ({ id }) => ({ path: `${base3d}/${id}` }), stagedLinks);
  add('forge_3d_generate', additive, 'Run one fixed GPU stage. Review a reference before mesh; finish mesh before paint. Reference accepts up to four seeds. This call waits up to 25 minutes. A timeout or cancellation only stops waiting: inspect forge_3d_get before explicitly resuming; the bridge never replays a call.',
    shape({ id: stageId, stage: choice(...stages), seeds: { type: 'array', minItems: 1, maxItems: 4, items: seed } }, ['id', 'stage']),
    ({ id, stage, seeds }) => ({ path: `${base3d}/${id}/${stage}`, body: { seeds }, timeoutMs: stageMs }), stagedLinks);
  add('forge_3d_review', { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, 'Record an explicit review decision for the exact reference candidate SHA-256. Only approve after visual review; this never starts GPU work.',
    shape({ id: stageId, sha256: digest, decision: choice('approve', 'reject') }, ['id', 'sha256', 'decision']),
    ({ id, sha256, decision }) => ({ path: `${base3d}/${id}/review`, body: { sha256, decision } }), stagedLinks);
  return byName;
}

// Validate the small MCP envelope schemas; recipe/plan and provider-specific rules belong to Forge HTTP.
function validate(value, schema, at) {
  const { type, properties, required, minLength, maxLength, pattern, minimum, maximum, minItems, maxItems, items } = schema;
  if (type === 'object') {
    if (!record(value)) return `${at} must be an object.`;
    if (properties) {
      for (const key of required) if (!Object.hasOwn(value, key)) return `${at}.${key} is required.`;
      for (const [key, child] of Object.entries(value)) {
        if (!Object.hasOwn(properties, key)) return `${at} contains an unknown property.`;
        const invalid = validate(child, properties[key], `${at}.${key}`);
        if (invalid) return invalid;
      }
    }
  } else if (type === 'string') {
    if (typeof value !== 'string' || value.length < minLength || value.length > maxLength
      || (pattern && !new RegExp(pattern).test(value)) || (schema.enum && !schema.enum.includes(value))) return `${at} is not a valid string for this tool.`;
  } else if (type === 'integer') {
    if (!Number.isInteger(value) || value < minimum || value > maximum) return `${at} must be an integer between ${minimum} and ${maximum}.`;
  } else if (type === 'array') {
    if (!Array.isArray(value) || value.length < minItems || value.length > maxItems) return `${at} must contain ${minItems}–${maxItems} items.`;
    for (const [index, entry] of value.entries()) {
      const invalid = validate(entry, items, `${at}[${index}]`);
      if (invalid) return invalid;
    }
  }
}

function originForPort(raw = '4317') {
  const port = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || port < 1 || port > 65_535) throw new Error('FORGE_PORT must be a decimal TCP port from 1 to 65535.');
  return `http://127.0.0.1:${port}`;
}

async function readJson(response) {
  if (!response.body) throw new Error('Forge returned an empty response.');
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body.cancel();
    throw new Error('Forge did not return JSON.');
  }
  if (Number(response.headers.get('content-length')) > responseBytes) {
    await response.body.cancel();
    throw new Error('Forge response exceeds 8 MiB.');
  }
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > responseBytes) throw new Error('Forge response exceeds 8 MiB.');
    parts.push(chunk);
  }
  return JSON.parse(decoder.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, size)));
}

function toolResult(body, isError, version) {
  const result = { content: [{ type: 'text', text: JSON.stringify(body) }] };
  if (isError) result.isError = true;
  if (version) result.structuredContent = body;
  return result;
}

function toolError(message, version, status) {
  return toolResult({ message, ...(status !== undefined && { status }) }, true, version);
}

async function execute(origin, tool, args, signal, version) {
  const { path, body, timeoutMs = ordinaryMs } = tool.request(args);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined && Buffer.byteLength(payload) > requestBytes) return toolError('Forge request exceeds 2 MiB.', version);
  const timeout = AbortSignal.timeout(timeoutMs);
  let response, data;
  try {
    response = await fetch(`${origin}${path}`, {
      method: body === undefined ? 'GET' : 'POST', body: payload, redirect: 'error', signal: AbortSignal.any([signal, timeout]),
      headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json', Origin: origin },
    });
    data = await readJson(response);
  } catch (error) {
    const message = timeout.aborted ? `Forge did not respond within ${timeoutMs / 1000} seconds.`
      : response ? `Could not read the Forge response: ${error.message}` : `Could not reach the Forge HTTP app at ${origin}.`;
    return toolError(body === undefined ? message : `${message} Submission state may be unknown; inspect Forge before retrying.`, version, response?.status);
  }
  if (!response.ok) return toolError(typeof data?.error === 'string' ? data.error : `Forge returned HTTP ${response.status}.`, version, response.status);
  const result = tool.project ? tool.project(data) : data;
  if (!record(result)) return toolError('Forge returned an unexpected JSON result.', version, response.status);
  return toolResult(result, false, version);
}

async function run(origin, allowCustomComfy) {
  const tools = toolsFor(origin, allowCustomComfy);
  const definitions = [...tools.values()].map(({ definition }) => definition);
  const active = new Map();
  let version;
  const send = reply => {
    if (!stdout.destroyed) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...reply })}\n`);
  };
  const reply = (id, result) => send({ id, result });
  const rpcError = (id, code, message) => send({ id, error: { code, message } });

  stdout.on('error', error => {
    for (const controller of active.values()) controller.abort();
    stdin.destroy();
    if (error.code !== 'EPIPE') {
      console.error(error.message);
      process.exitCode = 1;
    }
  });

  function dispatch(message) {
    if (!record(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return rpcError(null, -32600, 'Invalid Request');
    const { id, method, params } = message;
    if (!Object.hasOwn(message, 'id')) {
      if (method === 'notifications/cancelled' && requestId(params?.requestId)) active.get(params.requestId)?.abort();
      return; // Notifications never produce a response or implicitly submit jobs.
    }
    if (!requestId(id)) return rpcError(null, -32600, 'Invalid request id');
    if (params !== undefined && !record(params)) return rpcError(id, -32602, 'Invalid params');
    if (active.has(id)) return rpcError(id, -32600, 'Request id is already active');
    if (method === 'ping') return reply(id, {});
    if (method === 'initialize') {
      if (version) return rpcError(id, -32600, 'MCP is already initialized');
      if (typeof params?.protocolVersion !== 'string' || !params.protocolVersion || !record(params.capabilities)
        || !record(params.clientInfo) || typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') {
        return rpcError(id, -32602, 'Initialize requires protocolVersion, capabilities, and clientInfo');
      }
      version = protocolVersions.includes(params.protocolVersion) ? params.protocolVersion : protocolVersions[0];
      return reply(id, {
        protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'ultimate-assets-forge', version: '1.0.0' },
        instructions: 'Tools use the existing local Forge HTTP app and share its job history. Ordinary HTTP calls time out after five seconds. Review artifacts via their local URLs; tools return metadata, not file bodies.',
      });
    }
    if (method !== 'tools/list' && method !== 'tools/call') return rpcError(id, -32601, 'Method not found');
    if (!version) return rpcError(id, -32002, 'MCP is not initialized');
    if (method === 'tools/list') return reply(id, { tools: definitions });
    const tool = tools.get(params?.name);
    if (!tool) return rpcError(id, -32602, 'Unknown Forge tool');
    const args = params.arguments === undefined ? {} : params.arguments;
    const invalid = validate(args, tool.definition.inputSchema, 'arguments');
    if (invalid) return reply(id, toolError(invalid, version));
    if (params.name === 'forge_submit' && args.provider === 'comfy' && !allowCustomComfy) {
      return reply(id, toolError('Custom ComfyUI plans are disabled for MCP unless the Forge owner sets FORGE_MCP_ALLOW_CUSTOM_COMFY=1.', version));
    }
    if (params.name === 'forge_3d_generate' && args.stage !== 'reference' && args.seeds !== undefined) {
      return reply(id, toolError('Seeds can only be supplied for the reference stage.', version));
    }
    if (active.size >= concurrentCalls) return reply(id, toolError('The MCP bridge has eight requests in flight. Read Forge state before retrying a mutation.', version));
    const controller = new AbortController();
    active.set(id, controller);
    void execute(origin, tool, args, controller.signal, version).then(result => {
      if (!controller.signal.aborted) reply(id, result);
    }).catch(() => {
      if (!controller.signal.aborted) rpcError(id, -32603, 'Internal error processing the Forge response');
    }).finally(() => active.delete(id));
  }

  let parts = [], length = 0, oversize = false;
  function line() {
    if (!oversize) {
      let message, valid = false;
      try {
        const frame = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
        message = JSON.parse(decoder.decode(frame));
        valid = true;
      } catch {
        rpcError(null, -32700, 'Parse error');
      }
      if (valid) dispatch(message);
    }
    parts = [];
    length = 0;
    oversize = false;
  }
  for await (const chunk of stdin) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (!oversize) {
        length += end - start;
        if (length > frameBytes) {
          oversize = true;
          parts = [];
          rpcError(null, -32700, 'JSON-RPC frame exceeds the input limit');
        } else if (end > start) parts.push(chunk.subarray(start, end));
      }
      if (newline !== -1) line();
      if (stdout.writableNeedDrain && !stdout.destroyed) await once(stdout, 'drain');
      start = end + 1;
    }
  }
  if (length && !oversize) line();
}

try {
  await run(originForPort(process.env.FORGE_PORT), process.env.FORGE_MCP_ALLOW_CUSTOM_COMFY === '1');
} catch (error) {
  if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
    console.error(error.message);
    process.exitCode = 1;
  }
}
