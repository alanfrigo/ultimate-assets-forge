import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { runComfy } from './comfy.mjs';

const stageInputs = new Map([['reference', []], ['mesh', ['reference']], ['paint', ['reference', 'mesh']]]);
const hashPattern = /^[0-9a-f]{64}$/;
const idPattern = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9_-]{0,63}$/;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const validId = id => typeof id === 'string' && idPattern.test(id);
const validHash = hash => typeof hash === 'string' && hashPattern.test(hash);
const validSeed = seed => Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const storage = root => join(root, 'staged-3d');
const itemDir = (root, id) => join(storage(root), id);
const outputExtension = stage => stage === 'reference' ? 'png' : 'glb';
const outputKind = stage => stage === 'reference' ? 'image' : 'mesh';

function problem(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

async function writeAtomic(path, data) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { flag: 'wx', flush: true });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

async function withItemLock(dir, operation) {
  const locks = join(dir, 'locks');
  try { await mkdir(locks); }
  catch (error) {
    if (error.code === 'ENOENT') throw problem('NOT_FOUND', 'Item 3D não encontrado.');
    if (error.code !== 'EEXIST') throw error;
  }
  // Announce before listing so concurrent writers cannot both enter. Dead owners
  // have individually named markers, so cleanup cannot remove a new owner's lock.
  const name = `${process.pid}-${randomUUID()}`;
  const lock = join(locks, name);
  await mkdir(lock);
  try {
    for (const other of await readdir(locks)) {
      if (other === name) continue;
      const pid = /^(\d+)-[0-9a-f-]{36}$/.exec(other)?.[1];
      if (!pid) continue;
      if (processAlive(Number(pid))) throw problem('CONFLICT', 'Outra operação já está escrevendo neste item 3D.');
      try { await rmdir(join(locks, other)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return await operation();
  } finally {
    await rmdir(lock);
  }
}

async function readItem(dir) {
  let text;
  try { text = await readFile(join(dir, 'checkpoint.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let item;
  try { item = JSON.parse(text); }
  catch (error) { throw problem('INTEGRITY', 'O checkpoint 3D não contém JSON válido.', error); }
  if (item?.version !== 1 || item.id !== basename(dir) || !Array.isArray(item.candidates)
    || !Array.isArray(item.references) || !item.attempts || typeof item.attempts !== 'object' || Array.isArray(item.attempts)) {
    throw problem('INTEGRITY', 'Estrutura inválida no checkpoint 3D.');
  }
  return item;
}

async function saveItem(dir, item) {
  item.phase = item.paint ? 'complete' : item.mesh ? 'paint' : item.approval ? 'mesh'
    : item.candidates.some(candidate => candidate.status === 'pending') ? 'approval' : 'reference';
  await writeAtomic(join(dir, 'checkpoint.json'), `${JSON.stringify(item, null, 2)}\n`);
  return item;
}

async function mutateItem(root, id, operation) {
  if (!validId(id)) throw problem('BAD_REQUEST', 'ID 3D inválido: use até 64 letras ASCII minúsculas, dígitos, hífens ou sublinhados.');
  const dir = itemDir(root, id);
  return withItemLock(dir, async () => {
    const item = await readItem(dir);
    if (!item) throw problem('NOT_FOUND', `Item 3D não encontrado: ${id}.`);
    return operation(dir, item);
  });
}

async function builtInPlan() {
  const { stages: [ref, combined] } = JSON.parse(await readFile(new URL('../examples/comfy-triposg-paint.json', import.meta.url), 'utf8'));
  const reference = { ...ref, id: 'reference' };
  const { '7': paintLoader, '8': painter, '9': savePaint, ...meshWorkflow } = combined.workflow;
  const image = { node: '1', input: 'image', from: 'artifact', label: 'reference' };
  const mesh = { ...combined, workflow: meshWorkflow, bindings: [image, combined.bindings[1]], outputs: [combined.outputs[0]] };
  // Comfy's headless loader returns FILE_3D; Get3DComponents converts it to the
  // same MESH type consumed by Hunyuan3DPaintROCm without a TripoSG dependency.
  const paint = { id: 'paint', workflow: {
    '1': meshWorkflow['1'], '2': meshWorkflow['2'], '3': meshWorkflow['3'], '7': paintLoader,
    '8': { ...painter, inputs: { ...painter.inputs, mesh: ['11', 0] } }, '9': savePaint,
    '10': { class_type: 'Load3DAdvanced', inputs: { model_file: 'none', viewport_state: {}, width: 1024, height: 1024 } },
    '11': { class_type: 'Get3DComponents', inputs: { model_3d: ['10', 0] } },
  }, bindings: [image, { node: '10', input: 'model_file', from: 'artifact', label: 'mesh' }], outputs: [combined.outputs[1]] };
  return { stages: [reference, mesh, paint] };
}

function checkPlan(plan) {
  const ids = [...stageInputs.keys()];
  if (!Array.isArray(plan?.stages) || plan.stages.length !== ids.length || !ids.every((id, index) => plan.stages[index]?.id === id)) {
    throw problem('BAD_REQUEST', 'O plano 3D precisa declarar as etapas reference, mesh e paint, nessa ordem.');
  }
  for (const stage of plan.stages) {
    const { id, workflow, bindings = [], outputs } = stage;
    const required = stageInputs.get(id);
    if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow) || !Object.keys(workflow).length
      || !Array.isArray(bindings) || bindings.some(binding => !['prompt', 'seed', 'artifact'].includes(binding?.from))
      || !Array.isArray(outputs) || outputs.length !== 1 || outputs[0]?.extension !== outputExtension(id)
      || outputs[0]?.kind !== outputKind(id)) {
      throw problem('BAD_REQUEST', `Etapa ${id}: declare um workflow, bindings explícitos e um seletor ${outputExtension(id)}.`);
    }
    const labels = new Set(bindings.filter(binding => binding.from === 'artifact').map(binding => binding.label));
    if (labels.size !== required.length || required.some(label => !labels.has(label))) {
      throw problem('BAD_REQUEST', `Etapa ${id}: entradas de artefato esperadas: ${required.join(', ') || 'nenhuma'}.`);
    }
    const bound = new Map();
    for (const { node, input } of bindings) {
      if (!Object.hasOwn(workflow, node) || !Object.hasOwn(workflow[node]?.inputs ?? {}, input)) {
        throw problem('BAD_REQUEST', `Etapa ${id}: cada binding deve apontar para um input existente.`);
      }
      if (!bound.has(node)) bound.set(node, new Set());
      if (bound.get(node).has(input)) throw problem('BAD_REQUEST', `Etapa ${id}: binding repetido para ${node}.${input}.`);
      bound.get(node).add(input);
    }
    const upstream = new Set();
    const pending = [outputs[0].node];
    while (pending.length) {
      const node = pending.pop();
      if (upstream.has(node) || !Object.hasOwn(workflow, node)) continue;
      upstream.add(node);
      for (const [input, value] of Object.entries(workflow[node]?.inputs ?? {})) {
        // The effective graph replaces bound inputs with literals, never links.
        if (!bound.get(node)?.has(input) && Array.isArray(value) && value.length === 2
          && typeof value[0] === 'string' && Number.isInteger(value[1])) {
          pending.push(value[0]);
        }
      }
    }
    if (upstream.size === 0 || bindings.some(({ node }) => !upstream.has(node))) {
      throw problem('BAD_REQUEST', `Etapa ${id}: cada binding deve alimentar a saída selecionada.`);
    }
  }
}

export async function createStagedItem(root, { id = randomUUID(), name = id, prompt, seed = 42, plan } = {}) {
  if (!validId(id)) throw problem('BAD_REQUEST', 'ID 3D inválido: use até 64 letras ASCII minúsculas, dígitos, hífens ou sublinhados.');
  if (typeof name !== 'string' || !name.trim() || name.length > 120 || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000 || !validSeed(seed)) {
    throw problem('BAD_REQUEST', 'Informe nome (até 120 caracteres), prompt (até 8000) e seed de 0 a 4294967295.');
  }
  plan ??= await builtInPlan();
  checkPlan(plan);
  const dir = itemDir(root, id);
  await mkdir(join(dir, 'artifacts'), { recursive: true });
  return withItemLock(dir, async () => {
    if (await readItem(dir)) throw problem('CONFLICT', `Já existe um item 3D com ID ${id}.`);
    return saveItem(dir, { version: 1, id, name: name.trim(), prompt: prompt.trim(), seed, plan, candidates: [],
      references: [], attempts: {}, approval: null, mesh: null, paint: null });
  });
}

export async function readStagedItem(root, id) {
  return validId(id) ? readItem(itemDir(root, id)) : null;
}

export async function listStagedItems(root) {
  let entries;
  try { entries = await readdir(storage(root), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const ids = entries.filter(entry => entry.isDirectory() && validId(entry.name)).map(entry => entry.name).sort();
  return (await Promise.all(ids.map(id => readStagedItem(root, id)))).filter(Boolean);
}

function artifactPath(dir, hash, extension) {
  return join(dir, 'artifacts', `${hash}.${extension}`);
}

async function storeArtifact(dir, name, bytes, extension) {
  const valid = Buffer.isBuffer(bytes) && (extension === 'png'
    ? bytes.length >= 33 && bytes.subarray(0, 8).equals(pngSignature) && bytes.toString('ascii', 12, 16) === 'IHDR'
    : extension === 'glb'
      ? bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'glTF' && bytes.readUInt32LE(4) === 2 && bytes.readUInt32LE(8) === bytes.length
      : bytes.length > 0);
  if (!valid) throw problem('INTEGRITY', `Artefato ${name} não contém ${extension.toUpperCase()} válido.`);
  const hash = sha256(bytes);
  const path = artifactPath(dir, hash, extension);
  // Replace atomically, including if a prior copy with the same hash was damaged.
  await writeAtomic(path, bytes);
  return { name, bytes: bytes.length, sha256: hash, file: `artifacts/${hash}.${extension}` };
}

async function verifiedArtifact(dir, artifact, extension) {
  if (!validHash(artifact?.sha256)) throw problem('INTEGRITY', 'Checkpoint sem SHA-256 válido para o artefato.');
  const { name, sha256: expected } = artifact;
  const path = artifactPath(dir, expected, extension);
  let bytes;
  try { bytes = await readFile(path); }
  catch (error) {
    if (error.code === 'ENOENT') throw problem('INTEGRITY', `Artefato ausente no checkpoint: ${name} (${expected}).`, error);
    throw error;
  }
  if (bytes.length !== artifact.bytes || sha256(bytes) !== expected) {
    throw problem('INTEGRITY', `SHA-256 incorreto para o artefato ${name} (esperado ${expected}).`);
  }
  return { bytes, name, path };
}

export async function readStagedCandidate(root, id, hash) {
  if (!validHash(hash)) return null;
  const item = await readStagedItem(root, id);
  const candidate = item?.candidates.find(entry => entry?.sha256 === hash);
  if (!candidate) return null;
  checkCandidate(item, candidate);
  return { ...await verifiedArtifact(itemDir(root, id), candidate, 'png'), contentType: 'image/png' };
}

export async function readStagedAsset(root, id, stage) {
  if (stage !== 'mesh' && stage !== 'paint') return null;
  const item = await readStagedItem(root, id);
  if (!item?.[stage]) return null;
  checkLineage(item);
  return { ...await verifiedArtifact(itemDir(root, id), item[stage].artifact, 'glb'), contentType: 'model/gltf-binary' };
}

export async function reviewStagedCandidate(root, id, { sha256: hash, decision } = {}) {
  if (!validHash(hash) || !['approve', 'reject'].includes(decision)) {
    throw problem('BAD_REQUEST', 'Informe sha256 hexadecimal exato (64 caracteres minúsculos) e decision approve ou reject.');
  }
  return mutateItem(root, id, async (dir, item) => {
    const candidate = item.candidates.find(entry => entry?.sha256 === hash);
    checkLineage(item);
    if (!candidate) throw problem('NOT_FOUND', `Candidato não encontrado pelo SHA-256 ${hash}.`);
    checkCandidate(item, candidate);
    const status = decision === 'approve' ? 'approved' : 'rejected';
    if (candidate.status !== 'pending' && candidate.status !== status) throw problem('CONFLICT', `Candidato já está ${candidate.status}.`);
    if (decision === 'approve' && item.approval && item.approval.sha256 !== hash) {
      throw problem('CONFLICT', 'Este item já tem uma referência aprovada. Crie outro item para usar uma referência diferente.');
    }
    await verifiedArtifact(dir, candidate, 'png');
    if (candidate.status === status) return item;
    candidate.status = status;
    if (status === 'approved') item.approval = { candidateId: candidate.id, sha256: hash };
    return saveItem(dir, item);
  });
}

function checkInputs(record, inputs) {
  if (!record.inputs || typeof record.inputs !== 'object' || Array.isArray(record.inputs)
    || Object.keys(record.inputs).length !== Object.keys(inputs).length
    || Object.entries(inputs).some(([label, hash]) => record.inputs[label] !== hash)) {
    throw problem('INTEGRITY', 'As entradas do checkpoint não correspondem aos artefatos aprovados.');
  }
}

function checkCandidate(item, candidate) {
  if (!validHash(candidate.sha256) || candidate.id !== candidate.sha256 || !validSeed(candidate.seed)
    || !['pending', 'approved', 'rejected'].includes(candidate.status)
    || !item.references.some(run => run?.seed === candidate.seed && Array.isArray(run.outputs)
      && run.outputs.some(output => output?.sha256 === candidate.sha256 && output.bytes === candidate.bytes))) {
    throw problem('INTEGRITY', 'O candidato não corresponde à referência arquivada no checkpoint.');
  }
}

function checkLineage(item) {
  let reference = null;
  for (const candidate of item.candidates) {
    if (candidate?.status !== 'approved') continue;
    if (reference || !item.approval || candidate.id !== item.approval.candidateId || candidate.sha256 !== item.approval.sha256) {
      throw problem('INTEGRITY', 'O candidato aprovado não corresponde à seleção única do checkpoint.');
    }
    reference = candidate;
  }
  if (!reference) {
    if (item.approval || item.mesh || item.paint || item.attempts.mesh || item.attempts.paint) {
      throw problem('INTEGRITY', 'O checkpoint contém aprovação ou etapas 3D sem candidato aprovado.');
    }
    return null;
  }
  checkCandidate(item, reference);
  const inputs = { reference: reference.sha256 };
  const meshHash = item.mesh?.artifact?.sha256;
  if (item.mesh) {
    if (!validHash(meshHash)) throw problem('INTEGRITY', 'O checkpoint não identifica a malha por SHA-256.');
    checkInputs(item.mesh, inputs);
  }
  if ((item.paint || item.attempts.paint) && !meshHash) throw problem('INTEGRITY', 'O checkpoint contém pintura sem malha.');
  if (item.paint) {
    checkInputs(item.paint, { ...inputs, mesh: meshHash });
  }
  return reference;
}

async function preflightAttempt(dir, attempt, inputs, endpoint) {
  if (!attempt) return endpoint;
  checkInputs(attempt, inputs);
  await verifiedArtifact(dir, attempt.workflow, 'json');
  if (!attempt.endpoint) return endpoint;
  if (endpoint === undefined) return attempt.endpoint;
  if (typeof endpoint !== 'string' || !URL.canParse(endpoint)) {
    throw problem('BAD_REQUEST', 'Informe uma origem ComfyUI válida.');
  }
  if (new URL(endpoint).origin !== attempt.endpoint) {
    throw problem('CONFLICT', `Retome esta tentativa na origem ComfyUI registrada: ${attempt.endpoint}.`);
  }
  return endpoint;
}

async function executeStage(dir, item, id, key, seed, inputs, artifacts, { endpoint, timeoutMs }) {
  const stage = item.plan.stages.find(entry => entry.id === id);
  const ext = outputExtension(id);
  let attempt = item.attempts[key];
  const outputs = new Map();
  const workflowName = `comfy.${id}.workflow.json`;
  const { metadata } = await runComfy({ stages: [stage] }, { prompt: item.prompt, seed }, { endpoint, timeoutMs, artifacts,
    checkpoint: {
      previous: attempt,
      save: async remote => {
        Object.assign(attempt, remote ?? { endpoint: null, promptId: null });
        await saveItem(dir, item);
      },
    },
    onArtifact: async ({ name, bytes }) => {
      if (name === workflowName) {
        attempt = item.attempts[key] = { inputs, workflow: await storeArtifact(dir, name, bytes, 'json') };
        await saveItem(dir, item);
      } else {
        outputs.set(name, await storeArtifact(dir, name, bytes, ext));
      }
    },
  });
  const effective = metadata.stages[0];
  if (id !== 'reference' && effective.outputs.length !== 1) {
    throw problem('INTEGRITY', `Etapa ${id} deve produzir exatamente um GLB.`);
  }
  delete item.attempts[key];
  return { stage: id, seed, inputs, endpoint: metadata.endpoint, promptId: effective.promptId, workflow: attempt.workflow,
    outputs: effective.outputs.map(({ name, providerFile }) => ({ ...outputs.get(name), providerFile })) };
}

export async function runStagedStage(root, id, stage, { seeds, endpoint, timeoutMs } = {}) {
  if (!stageInputs.has(stage) || (seeds !== undefined && (stage !== 'reference' || !Array.isArray(seeds) || !seeds.length || !seeds.every(validSeed)))) {
    throw problem('BAD_REQUEST', 'Informe etapa reference, mesh ou paint. Seeds (somente reference) devem estar entre 0 e 4294967295.');
  }
  const timeout = timeoutMs ?? (stage === 'paint' ? 1_200_000 : undefined);
  return mutateItem(root, id, async (dir, item) => {
    const reference = checkLineage(item);
    if (stage === 'reference') {
      const requested = [...new Set(seeds ?? [item.seed])];
      if (reference && requested.some(seed => !item.references.some(run => run?.seed === seed))) {
        throw problem('CONFLICT', 'A referência deste item já foi aprovada.');
      }
      const pending = [];
      for (const seed of requested) {
        const prior = item.references.find(run => run?.seed === seed);
        if (prior) {
          checkInputs(prior, {});
          if (!Array.isArray(prior.outputs) || !prior.outputs.length) {
            throw problem('INTEGRITY', `A referência com seed ${seed} não contém imagens arquivadas.`);
          }
          await verifiedArtifact(dir, prior.workflow, 'json');
          for (const image of prior.outputs) await verifiedArtifact(dir, image, 'png');
        } else {
          const key = `reference-${seed}`;
          const origin = await preflightAttempt(dir, item.attempts[key], {}, endpoint);
          pending.push({ seed, key, origin });
        }
      }
      for (const { seed, key, origin } of pending) {
        const run = await executeStage(dir, item, stage, key, seed, {}, {}, { endpoint: origin, timeoutMs: timeout });
        item.references.push(run);
        for (const image of run.outputs) if (!item.candidates.some(candidate => candidate.sha256 === image.sha256)) {
          item.candidates.push({ ...image, id: image.sha256, seed, status: 'pending' });
        }
        await saveItem(dir, item);
      }
      return item;
    }
    if (!reference) throw problem('CONFLICT', 'Aprove o SHA-256 de uma referência antes de gerar a malha.');
    if (stage === 'paint' && !item.mesh) throw problem('CONFLICT', 'Conclua a etapa mesh antes de iniciar paint.');
    const inputs = { reference: reference.sha256 };
    if (stage === 'paint') inputs.mesh = item.mesh.artifact.sha256;
    const origin = item[stage] ? undefined : await preflightAttempt(dir, item.attempts[stage], inputs, endpoint);
    const artifacts = { reference: { ...await verifiedArtifact(dir, reference, 'png'), kind: 'image', name: `${reference.sha256}.png` } };
    if (item.mesh) {
      await verifiedArtifact(dir, item.mesh.workflow, 'json');
      const glb = await verifiedArtifact(dir, item.mesh.artifact, 'glb');
      if (stage === 'mesh') return item;
      artifacts.mesh = { ...glb, kind: 'mesh', name: `${inputs.mesh}.glb` };
    }
    if (item.paint) {
      await verifiedArtifact(dir, item.paint.workflow, 'json');
      await verifiedArtifact(dir, item.paint.artifact, 'glb');
      return item;
    }
    const { outputs: [artifact], ...run } = await executeStage(dir, item, stage, stage, item.seed, inputs, artifacts,
      { endpoint: origin, timeoutMs: timeout });
    item[stage] = { ...run, artifact };
    return saveItem(dir, item);
  });
}
