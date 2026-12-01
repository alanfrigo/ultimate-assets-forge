import { readFile } from 'node:fs/promises';
import briefs from '../examples/blender-mcp-pairs.json' with { type: 'json' };
import plan from '../examples/blender-mcp-realism.json' with { type: 'json' };
import { selectCheckpoint } from './checkpoint-selection.mjs';

const home = 'benchmark/pipelines-3d/mcp-realism';
const cases = plan.caseIds.map(id => briefs.cases.find(item => item.id === id));
const providers = { claude: 'Claude Code', codex: 'Codex' };
const artifacts = new Set(['asset.glb', 'run.json', 'witness.json', 'review.png', 'pivot.glb', 'pivot.report.json', 'pivot-witness.json', 'pivot-error.json']);
const executions = { completed: 'GLB exportado', interim: 'Checkpoint salvo antes do limite', failed: 'Execução falhou', blocked: 'Bloqueado', pending: 'Sem execução publicada' };
const grades = { pass: 'Aprovado', fail: 'Reprovado', unmeasured: 'Não medido' };
const text = x => typeof x === 'string' ? x.trim().slice(0, 700) : '';
const number = (x, p = 2) => Number.isFinite(x) ? Number(x.toFixed(p)) : null;
const sha = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const link = (p, label) => ({ url: `/benchmarks/files/${p}`, label });
const point = x => Array.isArray(x) && x.length === 3 && x.every(Number.isFinite);
const table = (columns, rows, caption) => ({ columns, rows, caption });
const keyOf = (item, provider, repeat, phase) => `${item}/${provider}/r${repeat}/${phase}`;

export function realismEvidencePath(parts) {
  const [bench, group, area, item, provider, repeat, phase, filename] = parts;
  if (bench !== 'benchmark' || group !== 'pipelines-3d' || area !== 'mcp-realism') return false;
  return parts.length === 4 ? item === 'review-summary.json' : parts.length === 8 && plan.caseIds.includes(item) &&
    plan.providers.includes(provider) && plan.repeats.some(n => repeat === `r${n}`) &&
    (phase === 'selection' ? filename === 'best.glb' || filename === 'selection.json' : plan.phases.some(p => p.id === phase) && artifacts.has(filename));
}

async function json(locate, path) {
  const file = await locate(path);
  if (!file || file.bytes > 2 * 1024 * 1024) return null;
  try { return JSON.parse(await readFile(file.path, 'utf8')); }
  catch (e) { if (e instanceof SyntaxError || e.code === 'ENOENT') return null; throw e; }
}

function tiedWitness(data, digest) {
  return data?.schemaVersion === 1 && sha(digest) && data.sha256 === digest && Object.hasOwn(grades, data.status) ? data : null;
}

async function sample(locate, item, provider, repeat, phase) {
  const key = keyOf(item.id, provider, repeat, phase.id), path = `${home}/${key}`;
  const [record, native, pivotMeta, pivotNative, pivotError] = await Promise.all(['run.json', 'witness.json', 'pivot.report.json', 'pivot-witness.json', 'pivot-error.json'].map(file => json(locate, `${path}/${file}`)));
  const run = record?.schemaVersion === 1 && record.caseId === item.id && record.provider === provider &&
    record.repeat === repeat && record.phase === phase.id && Object.hasOwn(executions, record.status) ? record : null;
  const produced = (run?.status === 'completed' || run?.status === 'interim') && sha(run.assetSha256);
  const witness = produced ? tiedWitness(native, run.assetSha256) : null;
  const pivot = witness && pivotMeta?.sourceSha256 === run.assetSha256 && sha(pivotMeta.outputSha256) &&
    point(pivotMeta.bottomCenterBefore) && point(pivotMeta.bottomCenterAfter) &&
    (pivotMeta.status === 'corrected' || (pivotMeta.status === 'unchanged' && pivotMeta.outputSha256 === run.assetSha256)) ? pivotMeta : null;
  const repaired = pivot?.status === 'corrected' ? tiedWitness(pivotNative, pivot.outputSha256) : null;
  const [asset, image, corrected] = await Promise.all([
    produced && locate(`${path}/asset.glb`), witness && locate(`${path}/review.png`), repaired && locate(`${path}/pivot.glb`),
  ]);
  return { key, path, item, provider, repeat, phase, run, witness, pivot, repaired: corrected ? repaired : null,
    model: asset?.bytes ? link(`${path}/asset.glb`, 'Original') : null,
    image: image?.bytes ? link(`${path}/review.png`, 'Vistas padronizadas do GLB original') : null,
    alternateModel: corrected?.bytes ? link(`${path}/pivot.glb`, repaired.status === 'pass' ? 'Pivô corrigido' : `Pivô corrigido · ${grades[repaired.status]}`) : null,
    pivotError: pivotError?.sha256 === run?.assetSha256 && pivotError?.schemaVersion === 1 ? text(pivotError.error) : '',
    reportId: `mcp-realismo-${item.id}-${provider}-r${repeat}-${phase.id}` };
}

function blindScores(value, byKey) {
  const all = new Map(), authors = new Set();
  if (value?.schemaVersion !== 1 || !Array.isArray(value.reviewers)) return all;
  for (const review of value.reviewers) {
    const author = text(review?.label), seen = new Set();
    if (!author || authors.has(author) || !Array.isArray(review.rows)) continue;
    authors.add(author);
    for (const row of review.rows) {
      if (!row || !Array.isArray(row.scores) || row.scores.length !== 4 || !row.scores.every(n => Number.isInteger(n) && n >= 0 && n <= 2)) continue;
      const key = keyOf(row.caseId, row.provider, row.repeat, row.phase), candidate = byKey.get(key);
      if (!candidate?.image || row.sha256 !== candidate.witness?.sha256 || seen.has(key)) continue;
      seen.add(key);
      if (!all.has(key)) all.set(key, []);
      all.get(key).push({ author, scores: row.scores, total: row.scores.reduce((a, b) => a + b, 0), notes: text(row.notes) });
    }
  }
  return all;
}

function median(numbers) {
  if (!numbers.length) return null;
  numbers.sort((a, b) => a - b);
  const i = Math.floor(numbers.length / 2);
  return number(numbers.length % 2 ? numbers[i] : (numbers[i - 1] + numbers[i]) / 2);
}

function pairedDelta(before, current) {
  if (!before?.length || !current?.length) return null;
  const rows = current.flatMap(r => {
    const earlier = before.find(a => a.author === r.author);
    return earlier ? [r.total - earlier.total] : [];
  });
  return rows.length >= 2 ? median(rows) : null;
}

const continues = (earlier, later) => sha(earlier?.run?.checkpointSha256) &&
  later?.run?.input?.phase === earlier.phase.id &&
  later.run.input.checkpointSha256 === earlier.run.checkpointSha256 && sha(later.run.input.reviewSha256);

function finalTechnical(s) {
  return s.repaired?.status === 'pass' ? 'pass' : s.witness?.status ?? s.repaired?.status;
}
function state(s) {
  if (s.blockedBy) return `Não executada · sem checkpoint de ${s.blockedBy.toLowerCase()}`;
  const raw = s.witness?.status, final = finalTechnical(s);
  if (raw === 'fail' && final === 'pass') return 'Aprovado após corrigir pivô';
  return grades[final] ?? executions[s.run?.status ?? 'pending'];
}

function runReport(s, notes) {
  const { run, witness, pivot, repaired, path } = s;
  const tables = [];
  if (Array.isArray(witness?.checks)) tables.push(table(['Verificação do original', 'Resultado', 'Detalhe'], witness.checks.map(c => [text(c?.name), grades[c?.status], text(c?.detail)])));
  if (pivot) tables.push(table(['Pivô geométrico', 'X (m)', 'Y (m)', 'Z (m)'], [
    ['Antes', ...pivot.bottomCenterBefore.map(x => number(x, 6))], ['Depois', ...pivot.bottomCenterAfter.map(x => number(x, 6))],
  ], repaired ? `Godot após correção: ${grades[repaired.status]}` : 'O original foi preservado.'));
  if (notes?.length) tables.push(table(['Parecer', ...s.item.visual, 'Nota / 8', 'Observação'], notes.map(r => [r.author, ...r.scores, r.total, r.notes])));
  const links = [];
  if (run) links.push(link(`${path}/run.json`, 'Execução e proveniência'));
  if (witness) links.push(link(`${path}/witness.json`, 'Auditoria original'));
  if (pivot) links.push(link(`${path}/pivot.report.json`, 'Transformação de pivô'));
  if (repaired) links.push(link(`${path}/pivot-witness.json`, 'Auditoria do pivô no Godot'));
  if (s.pivotError) links.push(link(`${path}/pivot-error.json`, 'Motivo da correção não aplicada'));
  return { id: s.reportId, title: `${providers[s.provider]} · repetição ${s.repeat} · ${s.phase.title}`,
    description: state(s), status: finalTechnical(s) === 'pass' ? 'pass' : finalTechnical(s) === 'fail' || run?.status === 'failed' ? 'warn' : undefined,
    meta: [text(run?.model), Number.isFinite(run?.wallSeconds) && `${number(run.wallSeconds)} s`,
      Number.isFinite(run?.costUsd) && `US$ ${number(run.costUsd, 5)} informados pelo CLI`, run?.status === 'interim' && executions.interim].filter(Boolean),
    notes: [text(run?.error), s.pivotError, repaired && 'A prévia em imagem usa o mesmo GLB original: o pivô reposiciona a malha, não muda o acabamento.'].filter(Boolean),
    images: s.image ? [s.image] : [], models: [s.model, s.alternateModel].filter(Boolean), tables, links };
}

async function realismStudy(locate) {
  const slots = await Promise.all(cases.flatMap(item => plan.repeats.flatMap(repeat => plan.phases.flatMap(phase =>
    plan.providers.map(provider => sample(locate, item, provider, repeat, phase))))));
  const byKey = new Map(slots.map(s => [s.key, s]));
  for (const s of slots) {
    const i = plan.phases.indexOf(s.phase);
    if (!i || s.run) continue;
    const previous = byKey.get(keyOf(s.item.id, s.provider, s.repeat, plan.phases[i - 1].id));
    if (previous.blockedBy || ['failed', 'blocked'].includes(previous.run?.status)) {
      s.blockedBy = previous.phase.title;
    }
  }
  const scores = blindScores(await json(locate, `${home}/review-summary.json`), byKey);
  const chains = [];
  for (const item of cases) for (const repeat of plan.repeats) for (const provider of plan.providers) {
    const candidates = [];
    let previous;
    for (const phase of plan.phases) {
      const current = byKey.get(keyOf(item.id, provider, repeat, phase.id));
      if (!current.model || (previous && !continues(previous, current))) break;
      const variants = [];
      const add = (name, witness, asset, audit) => {
        if (witness) variants.push({ name, sha256: witness.sha256, status: witness.status,
          asset: `${phase.id}/${asset}`, witness: `${phase.id}/${audit}` });
      };
      add('original', current.witness, 'asset.glb', 'witness.json');
      add('pivot', current.repaired, 'pivot.glb', 'pivot-witness.json');
      candidates.push({ id: phase.id, sha256: current.run.assetSha256, parentSha256: previous?.run.assetSha256 ?? null, variants,
        reviews: (scores.get(current.key) ?? []).map(r => ({ reviewer: r.author, scores: r.scores })) });
      previous = current;
    }
    const directory = `${home}/${item.id}/${provider}/r${repeat}`;
    chains.push({ item, repeat, provider, directory, manifest: { schemaVersion: 1, candidates } });
  }
  return { slots, byKey, scores, chains };
}

export async function realismCheckpointManifests(locate) {
  const { chains } = await realismStudy(locate);
  return chains.map(({ directory, manifest }) => ({ directory, manifest }));
}

export async function realismBenchmarkCatalog(locate) {
  const { slots, byKey, scores, chains } = await realismStudy(locate);
  const movement = [], results = [];
  for (const [i, phase] of plan.phases.entries()) {
    for (const provider of plan.providers) {
      const scoped = slots.filter(s => s.phase.id === phase.id && s.provider === provider);
      const ran = scoped.filter(s => s.run && s.run.status !== 'blocked');
      results.push([phase.title, providers[provider], phase.authorSeconds, scoped.length, ran.length, scoped.filter(s => s.model).length,
        scoped.filter(s => s.witness?.status === 'pass').length, scoped.filter(s => finalTechnical(s) === 'pass').length,
        median(ran.map(s => s.run.wallSeconds).filter(Number.isFinite)),
        ran.length && ran.every(s => Number.isFinite(s.run.costUsd)) ? number(ran.reduce((a, s) => a + s.run.costUsd, 0), 5) : null]);
      if (!i) continue;
      const deltas = scoped.flatMap(s => {
        const prev = byKey.get(keyOf(s.item.id, provider, s.repeat, plan.phases[i - 1].id));
        const delta = continues(prev, s) ? pairedDelta(scores.get(prev.key), scores.get(s.key)) : null;
        return Number.isFinite(delta) ? [delta] : [];
      });
      movement.push([phase.title, providers[provider], deltas.length, deltas.filter(x => x > 0).length,
        deltas.filter(x => x === 0).length, deltas.filter(x => x < 0).length, median(deltas)]);
    }
  }
  const recommended = new Set(), deliveries = new Map();
  const keep = await Promise.all(chains.map(async ({ item, repeat, provider, directory, manifest }) => {
    const { selected } = selectCheckpoint(manifest.candidates);
    const key = selected && keyOf(item.id, provider, repeat, selected.id);
    if (key) {
      recommended.add(key);
      const record = await json(locate, `${directory}/selection/selection.json`);
      if (record?.schemaVersion === 1 && record.status === 'selected' && record.selected?.id === selected.id &&
          record.selected?.variant === selected.variant && record.selected?.sha256 === selected.sha256 &&
          await locate(`${directory}/selection/best.glb`)) {
        deliveries.set(key, link(`${directory}/selection/best.glb`, 'Baixar GLB escolhido'));
      }
    }
    const notes = scores.get(key);
    return [item.title, repeat, providers[provider], byKey.get(key)?.phase.title,
      notes ? median(notes.map(r => r.total)) : null, deliveries.has(key) ? 'Publicado' : null];
  }));
  const summary = { id: 'mcp-realismo-resumo', title: 'A revisão melhorou o asset?', tables: [
    table(['Etapa', 'CLI', 'Teto (s)', 'Planejadas', 'Executadas', 'GLBs', 'Aprovados brutos', 'Aprovados para entrega', 'Mediana (s)', 'US$ informados'], results),
    table(['Etapa', 'CLI', 'Pares com duas avaliações', 'Melhorou', 'Empatou', 'Piorou', 'Δ visual mediano / 8'], movement),
    table(['Brief', 'Repetição', 'CLI', 'Checkpoint recomendado', 'Nota / 8', 'GLB escolhido'], keep,
      'Exige aprovação técnica e duas avaliações. Empate mantém a versão mais cedo.'),
  ], notes: ['Cada delta compara o mesmo brief, CLI e repetição, com SHA do checkpoint anterior confirmado. Usa apenas avaliadores em comum que viram as duas capturas sem rótulos.',
    '0 = ausente/incorreto; 1 = parcial; 2 = claro e consistente, em cada um dos quatro critérios. Sem comparação quando alguma fase não entregou evidência.',
    'Mais tempo ou mais revisões não garantem ganho. Preserve o melhor checkpoint que passou no Godot; não substitua por uma revisão com regressão.'],
  links: scores.size ? [link(`${home}/review-summary.json`, 'Notas reconciliadas pelos hashes')] : [] };
  const methods = { id: 'mcp-realismo-metodo', title: 'Condições fixas', notes: [
    'Mesmo BlenderMCP, duas ferramentas, Blender 5.3, Godot 4.7, dois briefs estáticos e duas repetições independentes por CLI.',
    'Rascunho com 780 s, duas revisões de até 420 s cada. Revisões recebem a cena anterior e observações do render/auditoria. A comparação não isola o efeito de feedback do custo adicional de autoria.',
    'O pivô é uma transformação determinística e separada dos passes de autoria. A aprovação é técnica; não mede animação, fotorealismo nem FPS.'], };
  const sections = [{ id: 'realismo-metodo', title: 'Resultados e método', reports: [summary, methods] }];
  const comparisons = cases.map(item => {
    const scoped = slots.filter(s => s.item === item);
    sections.push({ id: `realismo-${item.id}`, title: item.title, summary: item.brief, reports: scoped.map(s => runReport(s, scores.get(s.key))) });
    return { id: item.id, title: item.title, style: item.style, description: `${item.brief} Altura ${item.height} m; até ${item.triangles} triângulos.`,
      repetitions: plan.repeats.flatMap(repeat => plan.phases.map(phase => ({ id: `r${repeat}-${phase.id}`, title: `${repeat}ª repetição · ${phase.title}`,
        variants: plan.providers.map(provider => {
          const s = byKey.get(keyOf(item.id, provider, repeat, phase.id)), review = scores.get(s.key);
          return { lane: provider, label: providers[provider], status: recommended.has(s.key) ? `${state(s)} · recomendado` : state(s),
            model: s.model, image: s.image, imageKind: 'render',
            alternateModel: s.alternateModel, triangles: s.witness?.triangles, textures: s.witness?.textures,
            visualScore: review?.length >= 2 ? median(review.map(r => r.total)) : null, reportId: s.reportId, delivery: deliveries.get(s.key) };
        }) }))),
    };
  });
  return { sections, comparisons };
}
