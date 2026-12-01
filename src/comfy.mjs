import { randomUUID } from 'node:crypto';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const formats = new Map([
  ['png', 'image'], ['jpg', 'image'], ['jpeg', 'image'], ['webp', 'image'], ['gif', 'image'],
  ['wav', 'audio'], ['flac', 'audio'], ['mp3', 'audio'], ['opus', 'audio'], ['ogg', 'audio'],
  ['glb', 'mesh'],
]);
const kinds = new Set(formats.values());
const safeId = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const promptIdPattern = /^[a-z0-9_-]{1,128}$/i;
const filePartPattern = /[\x00-\x1f\x7f<>:"/\\|?*]/;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (value, key) => isRecord(value) && Object.hasOwn(value, key);
const isText = value => typeof value === 'string' && value.trim().length > 0;
const isId = value => typeof value === 'string' && safeId.test(value);
const isNonemptyList = value => Array.isArray(value) && value.length > 0;
class PromptFailure extends Error {}

function endpointUrl(address) {
  const host = typeof address === 'string' && /^https?:\/\/(\[[\da-f:]+\]|[\d.]+)(?::\d+)?\/?$/i.exec(address)?.[1];
  let url;
  if (host) {
    try {
      url = new URL(address);
    } catch {
      // A syntactically plausible address can still have an invalid host or port.
    }
  }
  if (!url || !(url.hostname === '[::1]' || (isIP(host) === 4 && host.startsWith('127.')))) {
    throw new Error('O endereço ComfyUI deve ser uma origem HTTP(S) de loopback literal (127.x.x.x ou [::1]), sem credenciais, caminho ou parâmetros.');
  }
  return url;
}

function validatePlan(plan, brief, artifacts) {
  if (!isNonemptyList(plan?.stages)) throw new Error('O plano ComfyUI precisa de ao menos uma etapa em stages.');
  const stageIds = new Set();
  const previous = new Map();
  return plan.stages.map((stage, index) => {
    const { id, workflow, outputs, bindings = [] } = stage ?? {};
    if (!isId(id) || stageIds.has(id.toLowerCase())) {
      throw new Error(`Etapa ComfyUI ${index + 1}: id ASCII inválido ou repetido.`);
    }
    stageIds.add(id.toLowerCase());
    const fail = message => { throw new Error(`Etapa ComfyUI ${id}: ${message}`); };
    if (!isRecord(workflow) || Object.keys(workflow).length === 0) fail('workflow deve ser um grafo não vazio no formato da API de prompt.');
    for (const node in workflow) {
      const entry = workflow[node];
      if (!isRecord(entry) || !isText(entry.class_type) || !isRecord(entry.inputs)) {
        fail(`nó ${JSON.stringify(node)} deve declarar class_type e inputs.`);
      }
    }
    if (!isNonemptyList(outputs)) fail('outputs deve declarar ao menos uma saída.');
    const labels = new Set();
    const selectors = outputs.map(output => {
      const { node, key, kind, extension, label } = output ?? {};
      if (!isText(node) || !has(workflow, node) || !isText(key)) fail('cada saída precisa de node existente e key do histórico.');
      if (!isId(label) || labels.has(label.toLowerCase())) fail('cada saída precisa de um label ASCII válido e único na etapa.');
      labels.add(label.toLowerCase());
      if (kind !== undefined && !kinds.has(kind)) fail(`kind inválido na saída ${label}; use image, audio ou mesh.`);
      if (extension !== undefined && (!formats.has(extension) || (kind !== undefined && formats.get(extension) !== kind))) {
        fail(`extension inválida ou incompatível com kind na saída ${label}.`);
      }
      return { node, key, kind, extension, label, upload: false };
    });
    if (!Array.isArray(bindings)) fail('bindings deve ser uma lista.');
    const boundInputs = new Map();
    const inputs = bindings.map(binding => {
      const { node, input, from, stage: sourceStage, label } = binding ?? {};
      if (!isText(node) || !has(workflow, node) || !isText(input) || !has(workflow[node].inputs, input)) {
        fail('cada binding precisa apontar para node e input existentes no workflow.');
      }
      if (boundInputs.get(node)?.has(input)) fail(`binding repetido para ${node}.${input}.`);
      if (!boundInputs.has(node)) boundInputs.set(node, new Set());
      boundInputs.get(node).add(input);
      if (from === 'image') {
        const source = previous.get(sourceStage)?.get(label);
        if (!source) fail(`binding ${node}.${input} precisa indicar a etapa anterior e o label exato da imagem.`);
        const kind = source.kind ?? formats.get(source.extension);
        if (kind !== undefined && kind !== 'image') fail(`a saída ${sourceStage}.${label} não é uma imagem.`);
        source.upload = true;
        return { node, input, source: `${sourceStage}.${label}` };
      }
      if (from === 'prompt' && typeof brief?.prompt === 'string') return { node, input, value: brief.prompt.trim() ? brief.prompt : workflow[node].inputs[input] };
      if (from === 'artifact') {
        const file = has(artifacts, label) && artifacts[label];
        if (!file || !filePart(file.name) || !Buffer.isBuffer(file.bytes) || !file.bytes.length
          || !['image', 'mesh'].includes(file.kind) || formats.get(/\.([a-z0-9]+)$/i.exec(file.name)?.[1].toLowerCase()) !== file.kind) {
          fail(`binding ${node}.${input}: artefato de entrada inválido ou indisponível (${label}).`);
        }
        return { node, input, source: label, artifact: file };
      }
      if (from === 'seed' && Number.isSafeInteger(brief?.seed) && brief.seed >= 0) return { node, input, value: brief.seed };
      fail(`binding ${node}.${input} precisa de from prompt, seed, image ou artifact e de um valor correspondente válido.`);
    });
    previous.set(id, new Map(selectors.map(output => [output.label, output])));
    return { id, workflow, inputs, selectors };
  });
}

function resolveWorkflow(stage, uploads) {
  if (stage.inputs.length === 0) return stage.workflow;
  const workflow = { ...stage.workflow };
  for (const { node, input, source, value } of stage.inputs) {
    const original = stage.workflow[node];
    if (workflow[node] === original) workflow[node] = { ...original, inputs: { ...original.inputs } };
    workflow[node].inputs[input] = source === undefined ? value : uploads.get(source);
  }
  return workflow;
}

function connect(origin, signal) {
  // A private direct agent avoids proxies and keeps HTTPS verification enabled.
  const secure = origin.protocol === 'https:';
  const send = secure ? httpsRequest : httpRequest;
  const agent = secure ? new HttpsAgent({ keepAlive: true, rejectUnauthorized: true }) : new HttpAgent({ keepAlive: true });
  async function request(path, parts, contentType) {
    signal.throwIfAborted();
    const headers = parts && {
      'Content-Type': contentType,
      'Content-Length': parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0),
    };
    try {
      const response = await new Promise((resolve, reject) => {
        const req = send(new URL(path, origin), { agent, signal, headers, method: parts ? 'POST' : 'GET' }, resolve);
        req.once('error', reject);
        if (parts) for (const part of parts) req.write(part);
        req.end();
      });
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.destroy();
        return { status: response.statusCode, redirected: true };
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        chunks.push(chunk);
        size += chunk.length;
      }
      return { status: response.statusCode, bytes: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size) };
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Falha de comunicação com ComfyUI em ${path.split('?')[0]}: ${error.message}`, { cause: error });
    }
  }
  return { request, close: () => agent.destroy() };
}

function checkRedirect(response, route) {
  if (response.redirected) throw new Error(`Redirecionamento HTTP ${response.status} não permitido em ${route}.`);
}

async function requestJson(request, path, { parts, type = 'application/json', queue = false } = {}) {
  const response = await request(path, parts, type);
  checkRedirect(response, path);
  const ok = response.status >= 200 && response.status < 300;
  if (!ok && !queue) throw new Error(`ComfyUI respondeu HTTP ${response.status} em ${path}.`);
  let value;
  try {
    value = JSON.parse(response.bytes.toString('utf8'));
  } catch (error) {
    if (ok) throw new Error(`Resposta JSON inválida do ComfyUI em ${path}.`, { cause: error });
  }
  if (ok && !isRecord(value)) throw new Error(`Resposta JSON inesperada do ComfyUI em ${path}.`);
  return { value, status: response.status, ok };
}

function concise(value) {
  return typeof value === 'string' ? value.slice(0, 400).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim() : '';
}

function validationIssue(error) {
  return [concise(typeof error === 'string' ? error : error?.message), concise(error?.details)].filter(Boolean).join(': ');
}

function validationKind(error) {
  const type = error?.type;
  const message = validationIssue(error);
  if (type === 'missing_node_type' || type === 'node_not_found'
    || /(?:node .*(?:not found|does not exist|not be installed)|unknown node type)/i.test(message)) return 'nó ausente';
  if (type === 'missing_model' || type === 'model_not_found') return 'modelo ausente';
  if (type === 'value_not_in_list') {
    const { input_name: name, received_value: value } = error.extra_info ?? {};
    const modelInput = /(?:^|[\s:_])(?:ckpt|checkpoint|model|unet|vae|lora|control_?net|clip(?:_vision)?|text_encoder|vision_encoder)(?:_name)?(?:_?\d+)?(?=[:\s]|$)/i;
    if (modelInput.test(name ?? error.details ?? '') || /\.(?:safetensors|ckpt|pth?|gguf|onnx|sft)$/i.test(value ?? '')) return 'modelo ausente';
  }
  return '';
}

async function queuePrompt(request, promptJson, selectors, proposedId) {
  const suffix = proposedId ? `,"prompt_id":"${proposedId}"}` : '}';
  const { value, status, ok } = await requestJson(request, '/prompt', { queue: true, parts: ['{"prompt":', promptJson, suffix] });
  const selected = new Set(selectors.map(({ node }) => node));
  const rejected = !ok || Boolean(value?.error);
  const issues = [];
  for (const [node, entry] of Object.entries(value?.node_errors ?? {})) {
    if (!rejected && !selected.has(node) && !(Array.isArray(entry?.dependent_outputs) && entry.dependent_outputs.some(id => selected.has(String(id))))) continue;
    for (const error of Array.isArray(entry?.errors) ? entry.errors : []) {
      issues.push({ error, context: `nó ${concise(node)}${entry.class_type ? ` (${concise(entry.class_type)})` : ''}` });
    }
  }
  if (rejected || issues.length > 0) {
    if (issues.length === 0) issues.push({ error: value?.error });
    const descriptions = issues.map(({ error, context }) => [validationKind(error), context, validationIssue(error) || (ok ? 'validação falhou' : `HTTP ${status}`)].filter(Boolean).join(' — '));
    const Failure = status < 500 ? PromptFailure : Error;
    throw new Failure(`ComfyUI rejeitou a saída em /prompt: ${descriptions.join('; ')}.`);
  }
  const promptId = value.prompt_id;
  if (typeof promptId !== 'string' || !promptIdPattern.test(promptId)) throw new Error('ComfyUI não retornou um prompt_id válido em /prompt.');
  return promptId;
}

async function hasPrompt(request, id) {
  const history = async () => has((await requestJson(request, `/history/${id}`)).value, id);
  if (await history()) return true;
  const { value } = await requestJson(request, '/queue');
  if (!Array.isArray(value.queue_running) || !Array.isArray(value.queue_pending)) throw new Error('Fila ComfyUI inválida em /queue.');
  if ([value.queue_running, value.queue_pending].some(entries => entries.some(entry => entry?.[1] === id))) return true;
  // The prompt may have finished between the first history read and the queue read.
  return history();
}

async function waitForOutputs(request, promptId, signal) {
  const path = `/history/${promptId}`;
  while (true) {
    const { value } = await requestJson(request, path);
    if (has(value, promptId)) {
      const job = value[promptId];
      const status = job?.status;
      const event = Array.isArray(status?.messages)
        && status.messages.find(item => Array.isArray(item) && (item[0] === 'execution_error' || item[0] === 'execution_interrupted'));
      if (event?.[0] === 'execution_interrupted') throw new PromptFailure(`ComfyUI interrompeu o prompt ${promptId}.`);
      if (status?.status_str === 'error' || event || job?.error) {
        const detail = event?.[1];
        const node = detail?.node_id === undefined ? '' : ` no nó ${concise(String(detail.node_id))}`;
        const message = concise(detail?.exception_message) || validationIssue(job?.error);
        const missing = /(?:FileNotFoundError|not found|no such file|missing)/i.test(`${detail?.exception_type ?? ''} ${message}`)
          && /(?:model|checkpoint|safetensors|\.(?:ckpt|gguf|pth?)\b)/i.test(message);
        throw new PromptFailure(`Falha ao executar o prompt ${promptId}${node}${missing ? ' (modelo ausente)' : ''}${message ? `: ${message}` : '.'}`);
      }
      if (status?.completed !== false || status?.status_str === 'success') {
        if (!isRecord(job?.outputs)) throw new Error(`Prompt ${promptId} terminou sem um mapa de saídas no histórico.`);
        return job.outputs;
      }
    }
    try {
      await delay(350, undefined, { signal });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  }
}

function filePart(value) {
  return isText(value) && value !== '.' && value !== '..' && !filePartPattern.test(value) && !/[. ]$/.test(value);
}

function fileLocation(filename, subfolder, type, context) {
  const folder = typeof subfolder === 'string' && subfolder.replaceAll('\\', '/');
  if (!filePart(filename) || folder === false || (folder !== '' && !folder.split('/').every(filePart))
    || (type !== 'output' && type !== 'temp' && type !== 'input')) {
    throw new Error(`${context}: o ComfyUI retornou uma referência de arquivo inválida.`);
  }
  return { filename, subfolder: folder, type };
}

function selectFiles(outputs, selector) {
  const { node, key, label, kind, extension, upload } = selector;
  const context = `Saída ${label} (${node}/${key})`;
  const output = has(outputs, node) && has(outputs[node], key) ? outputs[node][key] : undefined;
  const entries = has(output, label) && !has(output, 'filename') ? output[label] : output;
  const files = [];
  for (const item of Array.isArray(entries) ? entries : [entries]) {
    if (!has(item, 'filename')) throw new Error(`${context}: nenhum descritor de arquivo válido no histórico.`);
    const file = fileLocation(item.filename, item.subfolder ?? '', item.type ?? 'output', context);
    const ext = /\.([a-z0-9]+)$/i.exec(file.filename)?.[1].toLowerCase();
    const fileKind = formats.get(ext);
    if ((extension && ext !== extension) || (kind && fileKind !== kind)) continue;
    if (!fileKind) throw new Error(`${context}: formato não suportado em ${JSON.stringify(file.filename)}.`);
    files.push({ file, extension: ext, kind: fileKind });
  }
  if (files.length === 0) throw new Error(`${context}: nenhum arquivo ${extension ?? kind ?? 'selecionado'} no histórico.`);
  if (upload && (files.length !== 1 || files[0].kind !== 'image')) {
    throw new Error(`${context}: o binding de imagem exige que esse label selecione exatamente uma imagem.`);
  }
  return files;
}

async function downloadFile(request, file, name) {
  const response = await request(`/view?${new URLSearchParams(file)}`);
  checkRedirect(response, '/view');
  if (response.status !== 200) throw new Error(`Não foi possível baixar ${name}: ComfyUI respondeu HTTP ${response.status} em /view.`);
  if (response.bytes.length === 0) throw new Error(`ComfyUI devolveu o arquivo ${name} vazio.`);
  return response.bytes;
}

async function uploadFile(request, bytes, name, subfolder) {
  const boundary = `forge-${randomUUID()}`;
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const fields = subfolder ? `\r\n--${boundary}\r\nContent-Disposition: form-data; name="subfolder"\r\n\r\n${subfolder}` : '';
  // ComfyUI defaults to type=input and does not overwrite when that field is omitted.
  const { value } = await requestJson(request, '/upload/image', {
    parts: [head, bytes, fields, `\r\n--${boundary}--\r\n`],
    type: `multipart/form-data; boundary=${boundary}`,
  });
  const file = fileLocation(value.name, value.subfolder ?? '', value.type ?? 'input', 'Upload ComfyUI');
  if (file.type !== 'input' || (subfolder && file.subfolder !== subfolder)) {
    throw new Error('ComfyUI não colocou o arquivo enviado na pasta de entrada esperada.');
  }
  return file.subfolder ? `${file.subfolder}/${file.filename}` : file.filename;
}

export async function runComfy(plan, brief, { endpoint = 'http://127.0.0.1:8188', timeoutMs = 360000, onArtifact, artifacts, checkpoint } = {}) {
  const origin = endpointUrl(endpoint);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error('timeoutMs do ComfyUI deve ser um inteiro positivo de até 2147483647 ms.');
  if (typeof onArtifact !== 'function') throw new Error('O provedor ComfyUI requer a função onArtifact para receber os arquivos.');
  const stages = validatePlan(plan, brief, artifacts);
  if (checkpoint && stages.length !== 1) throw new Error('Um checkpoint ComfyUI deve acompanhar uma única etapa.');
  const uploads = new Map();
  const metadata = { endpoint: origin.origin, stages: [] };
  const controller = new AbortController();
  const { signal } = controller;
  const { request, close } = connect(origin, signal);
  const timer = setTimeout(() => controller.abort(new Error(`Tempo limite de ${timeoutMs} ms excedido no ComfyUI.`)), timeoutMs);
  const emit = async (name, bytes) => {
    signal.throwIfAborted();
    await onArtifact({ name, bytes });
    signal.throwIfAborted();
  };
  try {
    for (const stage of stages) {
      const { id, selectors } = stage;
      try {
        const workflow = `comfy.${id}.workflow.json`;
        const previous = checkpoint?.previous;
        let promptId;
        if (previous?.endpoint === origin.origin && typeof previous.promptId === 'string'
          && promptIdPattern.test(previous.promptId) && await hasPrompt(request, previous.promptId)) {
          promptId = previous.promptId;
        } else {
          for (const { source, artifact } of stage.inputs) {
            if (artifact && !uploads.has(source)) {
              uploads.set(source, await uploadFile(request, artifact.bytes, artifact.name, artifact.kind === 'mesh' ? '3d/forge' : undefined));
            }
          }
          const promptJson = Buffer.from(JSON.stringify(resolveWorkflow(stage, uploads)));
          await emit(workflow, promptJson);
          const proposedId = checkpoint && randomUUID();
          if (proposedId) await checkpoint.save({ endpoint: origin.origin, promptId: proposedId });
          promptId = await queuePrompt(request, promptJson, selectors, proposedId);
          if (proposedId && promptId !== proposedId) await checkpoint.save({ endpoint: origin.origin, promptId });
        }
        const outputs = await waitForOutputs(request, promptId, signal);
        const resolved = selectors.map(selector => ({ selector, files: selectFiles(outputs, selector) }));
        const files = [];
        for (const { selector, files: matches } of resolved) {
          const { label, node, key, upload } = selector;
          for (const [index, { file, kind, extension }] of matches.entries()) {
            const suffix = matches.length === 1 ? '' : `.${index + 1}`;
            const name = `comfy.${id}.${label}${suffix}.${extension}`;
            const bytes = await downloadFile(request, file, name);
            if (upload) uploads.set(`${id}.${label}`, await uploadFile(request, bytes, name));
            await emit(name, bytes);
            files.push({ label, node, key, name, kind, extension, providerFile: file });
          }
        }
        metadata.stages.push({ id, promptId, workflow, outputs: files });
      } catch (error) {
        if (checkpoint && error instanceof PromptFailure) await checkpoint.save(null);
        throw new Error(`Etapa ComfyUI ${id}: ${error.message}`, { cause: error });
      }
    }
    return { metadata };
  } finally {
    clearTimeout(timer);
    close();
  }
}
