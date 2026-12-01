import { readFile } from 'node:fs/promises';
import fixture from '../examples/prompt-benchmark.json' with { type: 'json' };
import { enhanceAssetPrompt } from './prompt-enhancement.mjs';
import { primaryPromptMedia, promptMediaFiles } from './prompt-benchmark-media.mjs';

const folder = 'benchmark/prompt-workflow';
const cases = new Map(fixture.cases.map(item => [item.kind, item]));
const providers = { claude: 'Claude Code', codex: 'Codex', comfy: 'ComfyUI' };
const workflowKinds = new Set(['sprite', 'sfx']);
const states = { ready: 'Gerado', failed: 'Falhou', unsupported: 'Sem rota local', 'reference-only': 'Somente referência' };
const statesAudit = { pass: 'Aprovado tecnicamente', fail: 'Reprovado tecnicamente', unmeasured: 'Auditoria inconclusiva', 'reference-only': 'Somente referência' };
const labels = { simple: 'Prompt simples', enhanced: 'Prompt aprimorado', solo: 'Generalista', crew: 'Especialistas' };
const evidence = new Set([...promptMediaFiles, 'run.json', 'audit.json', 'review.png', 'sprite.json', 'atlas.json', 'map.json', 'hud.json', 'scene2d.json', 'cues.json', 'audio.json', 'asset.json', 'recipe.json']);
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const link = (path, label) => ({ label, url: `/benchmarks/files/${path}` });
const safe = (text, max = 6000) => typeof text === 'string' ? text.trim().slice(0, max) : '';
const seconds = ms => Number.isFinite(ms) && ms >= 0 ? Number((ms / 1000).toFixed(2)) : null;
const science = { single: 'Um item e uma geração por braço. A seed controla o grafo ou compilador, mas não torna as chamadas aos CLIs determinísticas.',
  controls: 'Dentro de cada par, brief, estilo, seed, modelo e rota permanecem fixos; apenas as orientações de prompt mudam. Compare primeiro dentro do mesmo fornecedor.',
  scope: 'Referências visuais, auditorias inconclusivas e rotas indisponíveis não contam como asset aprovado. Ausência de nota não significa zero.',
  crew: 'A ablação usa três chamadas por braço, o mesmo CLI/modelo, as mesmas entradas e o mesmo gate. Generalista recebe todo o histórico; especialistas recebem handoffs por função. Não replica a sessão Fast retomada da referência, nem separa papel e contexto.' };

export function promptWorkflowEvidencePath(parts) {
  const [group, study, provider, kind, arm, file] = parts;
  if (group !== 'benchmark' || study !== 'prompt-workflow') return false;
  if (parts.length === 3) return provider === 'review-summary.json';
  if (parts.length !== 6 || !cases.has(kind) || !evidence.has(file)) return false;
  if (Object.hasOwn(providers, provider)) return arm === 'simple' || arm === 'enhanced';
  return (provider === 'solo' || provider === 'crew') && workflowKinds.has(kind) && arm === 'workflow';
}

async function readJson(locate, path) {
  const file = await locate(path);
  if (!file || file.bytes > 2 * 1024 * 1024) return null;
  try { return JSON.parse(await readFile(file.path, 'utf8')); }
  catch (error) { if (error instanceof SyntaxError || error.code === 'ENOENT') return null; throw error; }
}

const rowKey = (provider, kind, arm) => `${provider}/${kind}/${arm}`;

function reviewsFrom(summary) {
  const output = new Map();
  const labels = new Set();
  if (summary?.schemaVersion !== 1 || !Array.isArray(summary.reviewers)) return output;
  for (const submission of summary.reviewers) {
    const label = safe(submission?.label, 100);
    if (!label || labels.has(label) || !Array.isArray(submission.rows)) continue;
    labels.add(label);
    const seen = new Set();
    for (const row of submission.rows) {
      if (!row || !promptWorkflowEvidencePath(['benchmark', 'prompt-workflow', row.provider, row.kind, row.arm, 'run.json']) || !sha(row.sha256) ||
          !Array.isArray(row.scores) || row.scores.length !== 4 || !row.scores.every(n => n === null || (Number.isInteger(n) && n >= 0 && n <= 2))) continue;
      const key = rowKey(row.provider, row.kind, row.arm);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!output.has(key)) output.set(key, []);
      const score = row.scores.includes(null) ? null : row.scores.reduce((a, b) => a + b, 0);
      output.get(key).push({ label, sha256: row.sha256, score, scores: row.scores, notes: safe(row.notes, 700) });
    }
  }
  return output;
}

function median(values) {
  if (values.length < 2) return null;
  values.sort((a, b) => a - b);
  const i = Math.floor(values.length / 2);
  return values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2;
}

function delta(before, after) {
  if (!before?.asset || !after?.asset || before.run.status !== after.run.status || before.run.requestedModel !== after.run.requestedModel ||
      (before.run.actualModel && after.run.actualModel && before.run.actualModel !== after.run.actualModel)) return null;
  const initial = new Map(before.reviews.filter(row => row.score !== null).map(row => [row.label, row.score]));
  return median(after.reviews.filter(row => row.score !== null && initial.has(row.label)).map(row => row.score - initial.get(row.label)));
}

async function readSlot(locate, item, provider, arm, ratings) {
  const id = rowKey(provider, item.kind, arm);
  const base = `${folder}/${id}`;
  const document = await readJson(locate, `${base}/run.json`);
  const expectedPrompt = arm === 'simple' ? item.prompt : enhanceAssetPrompt(item.kind, item.prompt);
  const run = document?.schemaVersion === 1 && document.provider === provider && document.kind === item.kind && document.arm === arm && Object.hasOwn(states, document.status)
    && document.seed === item.seed && document.prompt === expectedPrompt ? document : null;
  const mismatched = document !== null && !run;
  const assets = new Map();
  if (Array.isArray(run?.artifacts)) await Promise.all(run.artifacts.map(async claim => {
    if (!evidence.has(claim?.name) || claim.name === 'run.json' || claim.name === 'audit.json' || !sha(claim.sha256) || !Number.isSafeInteger(claim.bytes) || claim.bytes < 1) return;
    const file = await locate(`${base}/${claim.name}`);
    if (file?.bytes === claim.bytes) assets.set(claim.name, { ...link(`${base}/${claim.name}`, claim.name), name: claim.name, sha256: claim.sha256 });
  }));
  const asset = primaryPromptMedia(run, assets);
  const audited = asset && await readJson(locate, `${base}/audit.json`);
  const audit = audited?.schemaVersion === 1 && audited.sha256 === asset.sha256 && Object.hasOwn(statesAudit, audited.status) ? audited : null;
  const previewFile = audit?.preview?.name === 'review.png' && sha(audit.preview.sha256) && await locate(`${base}/review.png`);
  const preview = previewFile?.bytes === audit?.preview?.bytes && previewFile?.bytes ? link(`${base}/review.png`, 'Amostra de revisão') : null;
  const reviews = asset ? (ratings.get(id) ?? []).filter(row => row.sha256 === asset.sha256) : [];
  const status = mismatched ? 'Execução não corresponde ao protocolo' : !run ? 'Ainda não medido' :
    run.status === 'ready' ? !asset ? 'Entrega ausente ou inválida' : statesAudit[audit?.status] ?? 'Gerado · aguardando auditoria' : states[run.status];
  return { id, base, run, audit, asset, assets, preview, reviews, status, expectedPrompt };
}

function card(slot, lane) {
  const image = slot.preview ?? (slot.asset && /\.(png|webp)$/.test(slot.asset.name) ? slot.asset : slot.assets.get('reference.png'));
  const audio = slot.assets.get('asset.wav') ?? slot.assets.get('audio.wav');
  const sheet = slot.assets.get('atlas.png'), metadata = slot.assets.get('atlas.json');
  return { lane, label: labels[lane], status: slot.status, model: slot.assets.get('asset.glb'), image,
    imageKind: slot.run?.status === 'reference-only' ? 'reference' : 'render',
    audio: audio && { ...audio, loop: slot.run.kind === 'music' }, atlas: sheet && metadata && { image: sheet, metadata },
    video: slot.assets.get('reference.mp4'), seconds: slot.run?.status === 'unsupported' ? null : seconds(slot.run?.wallMs ?? slot.run?.elapsedMs),
    visualScore: median(slot.reviews.map(row => row.score).filter(score => score !== null)),
    reportId: `prompt-workflow-${slot.id.replaceAll('/', '-')}` };
}

function report(item, slot, card) {
  const { run, audit } = slot;
  const metrics = Array.isArray(audit?.metrics) ? audit.metrics.filter(m => typeof m?.label === 'string' && ['string', 'number', 'boolean'].includes(typeof m.value)) : [];
  return { id: card.reportId, title: `${providers[run?.provider] ?? (slot.id.startsWith('crew/') ? labels.crew : slot.id.startsWith('solo/') ? labels.solo : slot.id.split('/')[0])} · ${item.title} · ${card.label}`, description: slot.status,
    notes: [run && safe(run.detail, 1000), `${card.label}: ${slot.expectedPrompt}`, `Rubrica: ${item.criteria.join(' ')}`].filter(Boolean),
    tables: [{ columns: ['Modelo solicitado', 'Modelo reportado', 'Seed', 'Tempo ponta a ponta (s)', 'US$ informados pela CLI'],
      rows: [[safe(run?.requestedModel, 120) || null, safe(run?.actualModel, 120) || null, item.seed, card.seconds,
        run?.cost?.currency === 'USD' && Number.isFinite(run.cost.amount) && run.cost.amount >= 0 ? run.cost.amount : null]] },
      ...(metrics.length ? [{ columns: ['Métrica', 'Valor'], rows: metrics.map(m => [m.label, m.value]) }] : []),
      ...(Array.isArray(audit?.checks) && audit.checks.length ? [{ columns: ['Verificação', 'Estado', 'Detalhe'], rows: audit.checks.map(c => [safe(c?.name, 100), safe(c?.status, 40), safe(c?.detail, 400)]) }] : []),
      ...(slot.reviews.length ? [{ columns: ['Parecer', 'Nota / 8', 'Critérios (0–2)', 'Observação'],
        rows: slot.reviews.map(r => [r.label, r.score, r.scores.map(score => score ?? '—').join(' / '), r.notes]) }] : [])],
    models: card.model ? [card.model] : [], images: card.image ? [card.image] : [], audio: card.audio ? [card.audio] : [],
    links: [run && link(`${slot.base}/run.json`, 'Execução e prompt efetivo'), audit && link(`${slot.base}/audit.json`, 'Auditoria técnica'),
      ...[...slot.assets].filter(([name]) => !promptMediaFiles.has(name)).sort(([a], [b]) => a.localeCompare(b)).map(([, asset]) => asset)].filter(Boolean) };
}

function providerResults(items, rows) {
  return Object.entries(providers).map(([provider, title]) => {
    const arms = items.map(({ groups }) => groups.find(group => group.provider === provider).slots);
    const approved = arm => arms.filter(pair => pair[arm].run?.status === 'ready' && pair[arm].audit?.status === 'pass').length;
    const deltas = rows.filter(row => row[1] === title && Number.isFinite(row.at(-1))).map(row => row.at(-1));
    return [title, approved(0), approved(1), deltas.length, deltas.filter(d => d > 0).length, deltas.filter(d => d === 0).length, deltas.filter(d => d < 0).length];
  });
}

export async function promptWorkflowCatalog(locate) {
  const reviewDoc = await readJson(locate, `${folder}/review-summary.json`);
  const ratings = reviewsFrom(reviewDoc);
  const items = await Promise.all(fixture.cases.map(async item => {
    const groups = await Promise.all(Object.entries(providers).map(async ([provider, title]) => {
      const arms = ['simple', 'enhanced'];
      return { provider, title, arms, slots: await Promise.all(arms.map(arm => readSlot(locate, item, provider, arm, ratings))) };
    }));
    return { item, groups };
  }));
  const comparisons = [], details = [], rows = [];
  for (const { item, groups } of items) {
    comparisons.push({ id: item.kind, title: item.title, style: item.style, description: `Pedido: ${item.prompt}`,
      repetitions: groups.map(({ provider, title, arms, slots }) => {
        const variants = slots.map((slot, i) => card(slot, arms[i]));
        slots.forEach((slot, i) => details.push(report(item, slot, variants[i])));
        rows.push([item.title, title, variants[0].status, variants[1].status, variants[0].visualScore, variants[1].visualScore, delta(...slots)]);
        return { id: provider, title, variants };
      }) });
  }
  const protocol = { id: 'prompt-benchmark-protocol', title: 'Prompt simples × aprimorado',
    notes: [science.controls, science.single, science.scope, 'Δ é a mediana das diferenças de nota nos mesmos pareceres; exige dois avaliadores e o mesmo tipo de saída nos dois braços.'],
    tables: [
      { columns: ['Fornecedor', 'Simples: aprovados', 'Aprimorado: aprovados', 'Pares com nota', 'Melhorou', 'Empatou', 'Piorou'],
        rows: providerResults(items, rows), caption: 'Aprovação técnica e resultado visual são medidas distintas.' },
      { columns: ['Item', 'Fornecedor', 'Simples', 'Aprimorado', 'Nota simples / 8', 'Nota aprimorada / 8', 'Δ pareado'], rows },
    ],
    links: reviewDoc?.schemaVersion === 1 ? [link(`${folder}/review-summary.json`, 'Pareceres cegos vinculados ao SHA-256')] : [] };
  const crewRows = [], crewDetails = [];
  const repetitions = await Promise.all([...workflowKinds].map(async kind => {
    const item = cases.get(kind), lanes = ['solo', 'crew'];
    const slots = await Promise.all(lanes.map(provider => readSlot(locate, item, provider, 'workflow', ratings)));
    return { item, lanes, slots };
  }));
  comparisons.push({ id: 'workflow', title: 'Generalista × especialistas', description: 'Ablação separada: mesmo prompt aprimorado e orçamento de três chamadas.',
    repetitions: repetitions.map(({ item, lanes, slots }) => {
      const variants = slots.map((slot, i) => card(slot, lanes[i]));
      slots.forEach((slot, i) => crewDetails.push(report(item, slot, variants[i])));
      crewRows.push([item.title, variants[0].status, variants[1].status, variants[0].seconds, variants[1].seconds, variants[0].visualScore, variants[1].visualScore, delta(...slots)]);
      return { id: item.kind, title: item.title, variants };
    }) });
  return { comparisons, sections: [
    { id: 'prompt-enhancement-results', title: 'Pré-aprimoramento de prompt', reports: [protocol, ...details] },
    { id: 'prompt-crew-results', title: 'Ablação multiagente', reports: [{ id: 'prompt-crew-protocol', title: 'Mesmo orçamento, handoffs diferentes',
      notes: [science.crew, science.single], tables: [{ columns: ['Item', 'Generalista', 'Especialistas', 'Generalista (s)', 'Especialistas (s)', 'Nota generalista / 8', 'Nota especialistas / 8', 'Δ pareado'], rows: crewRows }] }, ...crewDetails] },
  ] };
}
