import { createHash, randomInt } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import plan from '../examples/blender-mcp-pairs.json' with { type: 'json' };
import realism from '../examples/blender-mcp-realism.json' with { type: 'json' };

const home = 'out/benchmark/pipelines-3d/mcp-pairs';
const comfyCase = 'lanterna-realista';
const comfyHome = `out/benchmark/pipelines-3d/comfy-loop/${comfyCase}`;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const maybe = async path => { try { return await readFile(path); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; } };
const save = (path, data) => writeFile(path, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function shuffle(items) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

async function eligible(root, caseId, provider, repeat, phase) {
  const comfy = provider === 'comfy' && caseId === comfyCase && repeat === 1 && !!phase;
  if (!plan.cases.some(x => x.id === caseId) || (!comfy && !realism.providers.includes(provider)) || !realism.repeats.includes(repeat) ||
      (phase !== undefined && !realism.phases.some(p => p.id === phase))) return null;
  const base = comfy ? root : join(root, caseId, provider, `r${repeat}`);
  const slot = phase ? join(base, phase) : base;
  const stored = await maybe(join(slot, 'run.json'));
  const observed = await maybe(join(slot, 'witness.json'));
  if (!stored || !observed) return null;
  const run = JSON.parse(stored), witness = JSON.parse(observed);
  const validRun = comfy ? ['pass', 'fail', 'unmeasured'].includes(run.status) : run.status === 'completed' || (phase && run.status === 'interim');
  if (run.schemaVersion !== 1 || !validRun || run.caseId !== caseId ||
      run.provider !== provider || run.repeat !== repeat || (phase && run.phase !== phase) ||
      witness.schemaVersion !== 1 || !digest(run.assetSha256) || witness.sha256 !== run.assetSha256) return null;
  const path = join(slot, 'review.png');
  const image = await maybe(path);
  if (!image) return null;
  const screenshotSha256 = sha(image);
  if (phase && witness.reviewSha256 !== screenshotSha256) return null;
  return { caseId, provider, repeat, ...(phase ? { phase } : {}), sha256: witness.sha256, screenshotSha256, path, witness };
}

async function prepare(root, packet, options) {
  const privateDir = join(packet, '.private');
  await mkdir(packet);
  await mkdir(privateDir);
  const groups = [], key = [];
  const staged = options.realism || options['comfy-loop'];
  const phases = staged ? (options.phase ? [options.phase] : realism.phases.map(p => p.id)) : [undefined];
  const providers = options['comfy-loop'] ? ['comfy'] : realism.providers;
  const repetitions = options['comfy-loop'] ? [1] : realism.repeats;
  for (const item of plan.cases) {
    if ((options.case && item.id !== options.case) || (options.realism && !realism.caseIds.includes(item.id)) ||
        (options['comfy-loop'] && item.id !== comfyCase)) continue;
    const candidates = (await Promise.all(providers.filter(p => !options.provider || p === options.provider).flatMap(provider =>
      repetitions.filter(n => !options.repeat || n === Number(options.repeat)).flatMap(repeat =>
        phases.map(phase => eligible(root, item.id, provider, repeat, phase)))))).filter(Boolean);
    const selected = staged ? candidates : candidates.filter(sample => candidates.some(other => other.repeat === sample.repeat && other.provider !== sample.provider));
    if (!selected.length) continue;
    const samples = [];
    for (const { path, witness, ...sample } of shuffle(selected)) {
      const id = `amostra-${String(key.length + 1).padStart(2, '0')}`;
      await copyFile(path, join(packet, `${id}.png`));
      samples.push({ id, image: `${id}.png` });
      key.push({ ...sample, id });
    }
    groups.push({ title: item.title, style: item.style, brief: item.brief, criteria: item.visual, samples });
  }
  await save(join(privateDir, 'key.json'), { schemaVersion: 1, key });
  await save(join(packet, 'briefs.json'), { schemaVersion: 1, scale: '0 = ausente ou incorreto; 1 = parcial ou fora do estilo; 2 = claro e consistente. Não tente adivinhar o provedor. Avalie cada amostra separadamente.', groups });
  console.log(`${key.length} amostras · ${groups.length} briefs · ${packet}`);
}

async function validSample(root, packet, item) {
  if (!/^amostra-\d+$/.test(item.id)) throw new Error('Identificador de amostra inválido.');
  const now = await eligible(root, item.caseId, item.provider, item.repeat, item.phase);
  if (now?.sha256 !== item.sha256 || now?.screenshotSha256 !== item.screenshotSha256 ||
      sha(await readFile(join(packet, `${item.id}.png`))) !== item.screenshotSha256) throw new Error(`Captura mudou desde a revisão: ${item.id}.`);
  return now;
}

async function merge(root, packet, reviews) {
  const manifest = await json(join(packet, '.private', 'key.json'));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.key)) throw new Error('Chave de revisão inválida.');
  const byId = new Map(manifest.key.map(sample => [sample.id, sample]));
  const sealed = [];
  const labels = new Set();
  for (const file of reviews) {
    const reader = await json(file);
    const label = typeof reader.label === 'string' ? reader.label.trim() : '';
    if (!label || labels.has(label) || !Array.isArray(reader.rows)) throw new Error(`${basename(file)}: avaliador/linhas inválidos.`);
    labels.add(label);
    const seen = new Set();
    const rows = [];
    for (const row of reader.rows) {
      const item = byId.get(row?.id);
      if (!item || seen.has(row.id) || !Array.isArray(row.scores) || row.scores.length !== 4 || !row.scores.every(n => Number.isInteger(n) && n >= 0 && n <= 2)) {
        throw new Error(`${basename(file)}: nota ou amostra inválida (${row?.id}).`);
      }
      seen.add(row.id);
      await validSample(root, packet, item);
      const { caseId, provider, repeat, phase, sha256 } = item;
      rows.push({ caseId, provider, repeat, ...(phase ? { phase } : {}), sha256, scores: row.scores, notes: typeof row.notes === 'string' ? row.notes.slice(0, 700) : '' });
    }
    sealed.push({ label, rows });
  }
  await save(join(root, 'review-summary.json'), { schemaVersion: 1, reviewers: sealed });
  console.log(`${sealed.length} revisões conciliadas pelos hashes.`);
}

async function feedback(root, packet, review) {
  const manifest = await json(join(packet, '.private', 'key.json'));
  const byId = new Map(manifest.key.map(sample => [sample.id, sample]));
  const received = await json(review);
  if (manifest.schemaVersion !== 1 || !Array.isArray(received.rows) || received.rows.length !== byId.size) throw new Error('Feedback incompleto ou inválido.');
  const records = [];
  for (const row of received.rows) {
    const item = byId.get(row?.id);
    if (!item || !['draft', 'review-1'].includes(item.phase) || !Array.isArray(row.actions) || row.actions.length < 1 || row.actions.length > 2 ||
        !row.actions.every(action => typeof action === 'string' && action.trim() && action.length <= 500)) throw new Error(`Feedback inválido: ${row?.id}.`);
    byId.delete(row.id);
    const now = await validSample(root, packet, item);
    const technical = now.witness.checks.filter(row => row.status === 'fail' && row.name !== 'Bottom-center pivot').slice(0, 4)
      .map(row => `- ${row.name}: ${String(row.detail).slice(0, 180)}`);
    const target = join(root, '.private', 'feedback', item.caseId, item.provider, `r${item.repeat}`);
    records.push({ target, name: `${item.phase}.txt`, message: [
      'Observações de três vistas padronizadas do GLB anterior:', ...row.actions.map(action => `- ${action.trim()}`),
      ...(technical.length ? ['Falhas da auditoria técnica a evitar:', ...technical] : []),
      'O pivô é verificado separadamente e corrigido pelo Forge; não trate a translação como ganho visual.',
    ].join('\n') + '\n' });
  }
  for (const entry of records) {
    await mkdir(entry.target, { recursive: true });
    await writeFile(join(entry.target, entry.name), entry.message, { flag: 'wx' });
  }
  console.log(`${records.length} feedbacks conciliados e arquivados.`);
}

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    root: { type: 'string' }, packet: { type: 'string' }, review: { type: 'string', multiple: true },
    realism: { type: 'boolean' }, 'comfy-loop': { type: 'boolean' }, phase: { type: 'string' },
    case: { type: 'string' }, provider: { type: 'string' }, repeat: { type: 'string' },
  } });
  const root = resolve(values.root ?? (values['comfy-loop'] ? comfyHome : values.realism ? 'out/benchmark/pipelines-3d/mcp-realism' : home));
  const command = positionals.length === 1 ? positionals[0] : '';
  if (!values.packet || !['prepare', 'merge', 'feedback'].includes(command) || (values.realism && values['comfy-loop']) ||
      (command === 'merge' && !values.review?.length) || (command === 'prepare' && values.review?.length) ||
      (command === 'feedback' && (!values.realism || values.review?.length !== 1)) ||
      (values.phase && (!(values.realism || values['comfy-loop']) || !realism.phases.some(p => p.id === values.phase))) ||
      (values.case && !plan.cases.some(x => x.id === values.case)) ||
      (values.repeat && (values['comfy-loop'] ? values.repeat !== '1' : !values.realism || !/^[12]$/.test(values.repeat))) ||
      (values.provider && (values['comfy-loop'] ? values.provider !== 'comfy' : !realism.providers.includes(values.provider)))) {
    throw new Error('Uso: node tools/blender-mcp-blind.mjs prepare|merge|feedback --packet DIR [--root DIR] [--realism|--comfy-loop] [--phase FASE --case CASO --provider CLI --repeat 1|2] [--review ARQUIVO.json ...]');
  }
  const packet = resolve(values.packet);
  if (command === 'prepare') await prepare(root, packet, values);
  else if (command === 'feedback') await feedback(root, packet, values.review[0]);
  else await merge(root, packet, values.review);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
