import { readFile } from 'node:fs/promises';
import plan from '../examples/blender-mcp-pairs.json' with { type: 'json' };

const home = 'benchmark/pipelines-3d/mcp-pairs';
const extendedHome = `${home}/extended`;
const extendedCase = 'lanterna-realista';
const providers = { claude: 'Claude Code', codex: 'Codex' };
const repeats = [1, 2];
const files = new Set(['asset.glb', 'review.png', 'witness.json', 'run.json']);
const statuses = { pass: 'Aprovado', fail: 'Reprovado', unmeasured: 'Não medido' };
const execStates = { completed: 'GLB entregue', failed: 'Execução falhou', blocked: 'Bloqueado', pending: 'Sem execução publicada' };
const label = (value, fallback = '') => typeof value === 'string' ? value.trim().slice(0, 700) || fallback : fallback;
const number = (value, places = 2) => Number.isFinite(value) && value >= 0 ? Number(value.toFixed(places)) : null;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const link = (path, title) => ({ label: title, url: `/benchmarks/files/${path}` });
const table = (columns, rows, caption) => ({ columns, rows, caption });
const evidenceName = name => plan.cases.some(c => c.id === name);
const idOf = (id, provider, repeat) => `${id}/${provider}/r${repeat}`;

export function blenderPairEvidencePath(parts) {
  const [bench, group, area, item, runner, repeat, file] = parts;
  if (bench !== 'benchmark' || group !== 'pipelines-3d' || area !== 'mcp-pairs') return false;
  if (item === 'extended') {
    const [, , , , brief, provider, slot, filename] = parts;
    return parts.length === 5 ? brief === 'review-summary.json' :
      parts.length === 8 && brief === extendedCase && Object.hasOwn(providers, provider) && slot === 'r1' && files.has(filename);
  }
  return parts.length === 4 ? item === 'review-summary.json' : parts.length === 7 &&
    evidenceName(item) && Object.hasOwn(providers, runner) && (repeat === 'r1' || repeat === 'r2') && files.has(file);
}

async function json(locate, path) {
  const file = await locate(path);
  if (!file || file.bytes > 2 * 1024 * 1024) return null;
  try { return JSON.parse(await readFile(file.path, 'utf8')); }
  catch (error) { if (error instanceof SyntaxError || error.code === 'ENOENT') return null; throw error; }
}

async function slot(locate, item, provider, repeat, isExtended = false) {
  const key = idOf(item.id, provider, repeat);
  const root = `${isExtended ? extendedHome : home}/${key}`;
  const [result, measured] = await Promise.all([json(locate, `${root}/run.json`), json(locate, `${root}/witness.json`)]);
  const run = result?.schemaVersion === 1 && result.provider === provider && result.repeat === repeat && result.caseId === item.id &&
    ['completed', 'failed', 'blocked'].includes(result.status) ? result : null;
  const witness = run?.status === 'completed' && digest(run.assetSha256) && measured?.schemaVersion === 1 &&
    measured.sha256 === run.assetSha256 && Object.hasOwn(statuses, measured.status) ? measured : null;
  const status = witness ? statuses[witness.status] : execStates[run?.status ?? 'pending'];
  const [glb, png] = run?.status === 'completed' ? await Promise.all([
    locate(`${root}/asset.glb`), witness ? locate(`${root}/review.png`) : null,
  ]) : [];
  return { key, root, caseId: item.id, style: item.style, provider, repeat, run, witness, status,
    model: glb?.bytes ? link(`${root}/asset.glb`, 'GLB exportado') : null,
    image: png?.bytes ? link(`${root}/review.png`, 'Frente em ¾, frente e traseira') : null,
    reportId: `mcp-${isExtended ? 'extended-' : ''}${item.id}-${provider}-r${repeat}`, isExtended };
}

function scores(raw, byKey) {
  const output = new Map();
  if (raw?.schemaVersion !== 1 || !Array.isArray(raw.reviewers)) return output;
  const reviewers = new Set();
  for (const review of raw.reviewers) {
    const reviewer = label(review?.label);
    if (!reviewer || reviewers.has(reviewer) || !Array.isArray(review.rows)) continue;
    reviewers.add(reviewer);
    const seen = new Set();
    for (const row of review.rows) {
      if (!row || !Array.isArray(row.scores) || row.scores.length !== 4 || !row.scores.every(n => Number.isInteger(n) && n >= 0 && n <= 2)) continue;
      const key = idOf(row.caseId, row.provider, row.repeat);
      const sample = byKey.get(key);
      if (seen.has(key) || !sample?.image || row.sha256 !== sample.witness?.sha256) continue;
      seen.add(key);
      if (!output.has(key)) output.set(key, []);
      output.get(key).push({ reviewer, scores: row.scores, notes: label(row.notes) });
    }
  }
  return output;
}

function median(values, precision = 2) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const half = Math.floor(values.length / 2);
  return number(values.length % 2 ? values[half] : (values[half - 1] + values[half]) / 2, precision);
}

function runReport(item, sample, review) {
  const { run, witness, root, model, image } = sample;
  const tables = [];
  if (Array.isArray(witness?.checks)) tables.push(table(['Verificação', 'Estado', 'Observação'], witness.checks.map(c =>
    [label(c?.name), statuses[c?.status] ?? label(c?.status), label(c?.detail)])));
  if (Array.isArray(run?.stages) && run.stages.length) tables.push(table(['Etapa', 'Estado', 'Tempo (s)'], run.stages.map(s =>
    [label(s?.name, label(s?.stage)), label(s?.status), number(s?.seconds)])));
  if (review?.length) tables.push(table(['Avaliador', ...item.visual, 'Total / 8', 'Observação'], review.map(r =>
    [r.reviewer, ...r.scores, r.scores.reduce((a, b) => a + b, 0), r.notes])));
  const engine = witness?.godot;
  const usage = run?.usage;
  return {
    id: sample.reportId, title: `${providers[sample.provider]} · ${sample.isExtended ? 'exploratório 600 s' : `repetição ${sample.repeat}`}`,
    status: witness?.status === 'pass' ? 'pass' : ['Reprovado', 'Execução falhou', 'Bloqueado'].includes(sample.status) ? 'warn' : undefined,
    description: sample.status,
    meta: [label(run?.model), label(run?.version), Number.isFinite(run?.wallSeconds) && `${number(run.wallSeconds)} s de execução`,
      Number.isFinite(run?.costUsd) && `US$ ${number(run.costUsd, 6)} informados pelo CLI`,
      Number.isFinite(usage?.inputTokens) && `${usage.inputTokens} tokens de entrada`,
      Number.isFinite(usage?.cacheReadInputTokens) && `${usage.cacheReadInputTokens} tokens lidos de cache`,
      Number.isFinite(usage?.cacheCreationInputTokens) && `${usage.cacheCreationInputTokens} tokens gravados em cache`,
      Number.isFinite(usage?.outputTokens) && `${usage.outputTokens} tokens de saída`, label(engine?.version)].filter(Boolean),
    tables,
    notes: [run?.status !== 'completed' && label(run?.error), model && !witness && 'GLB exportado, mas não há testemunho vinculado ao mesmo hash.',
      engine?.instantiated === true && 'Godot instanciou a cena importada; isso não comprova rig, iluminação final ou desempenho.'].filter(Boolean),
    images: image ? [image] : [], models: model ? [model] : [],
    links: [...(run ? [link(`${root}/run.json`, 'Execução e proveniência')] : []), ...(witness ? [link(`${root}/witness.json`, 'Auditoria de GLB e Godot')] : [])],
  };
}

function pairedReview(samples, reviews) {
  const pair = samples.map(s => reviews.get(s.key) ?? []);
  const common = new Set(pair[0].filter(a => pair[1].some(b => a.reviewer === b.reviewer)).map(r => r.reviewer));
  return { count: common.size, grades: pair.map(rows => median(rows.filter(r => common.has(r.reviewer)).map(
    r => r.scores.reduce((a, b) => a + b, 0)), 1)) };
}

function variants(samples, reviews) {
  const { grades } = pairedReview(samples, reviews);
  return samples.map((s, i) => ({ lane: s.provider, label: providers[s.provider], status: s.status,
    model: s.model, image: s.image, imageKind: 'render', triangles: s.witness?.triangles,
    textures: s.witness?.textures, visualScore: grades[i], reportId: s.reportId }));
}

export async function blenderPairCatalog(locate) {
  const slots = await Promise.all(plan.cases.flatMap(item => repeats.flatMap(repeat => Object.keys(providers).map(provider => slot(locate, item, provider, repeat)))));
  const byKey = new Map(slots.map(s => [s.key, s]));
  const review = scores(await json(locate, `${home}/review-summary.json`), byKey);
  const extendedItem = plan.cases.find(item => item.id === extendedCase);
  const extended = await Promise.all(Object.keys(providers).map(provider => slot(locate, extendedItem, provider, 1, true)));
  const hasExtended = extended.some(s => s.run);
  const extReview = hasExtended ? scores(await json(locate, `${extendedHome}/review-summary.json`), new Map(extended.map(s => [s.key, s]))) : new Map();
  const totals = (range, provider) => {
    const cells = range.filter(s => s.provider === provider);
    const attempts = cells.filter(s => s.run && s.run.status !== 'blocked');
    const passes = cells.filter(s => s.witness?.status === 'pass').length;
    const fails = cells.filter(s => s.witness?.status === 'fail' || s.run?.status === 'failed').length;
    const conclusive = passes + fails;
    const cost = attempts.length && attempts.every(s => number(s.run.costUsd, 6) != null) ? attempts.reduce((sum, s) => sum + s.run.costUsd, 0) : null;
    return [cells.length, attempts.length, passes, fails,
      cells.filter(s => s.run?.status === 'blocked').length,
      attempts.length - conclusive, conclusive ? number(100 * passes / conclusive, 1) : null,
      median(attempts.map(s => number(s.run.wallSeconds)).filter(v => v != null)), cost != null && passes ? number(cost / passes, 6) : null];
  };
  const styleRows = [...new Set(plan.cases.map(item => item.style))].flatMap(style => Object.entries(providers).map(([id, provider]) =>
    [style, provider, ...totals(slots.filter(s => s.style === style), id)]));
  styleRows.push(...Object.entries(providers).map(([id, provider]) => ['Total', provider, ...totals(slots, id)]));
  const visualRows = plan.cases.flatMap(item => repeats.map(repeat => {
    const samples = Object.keys(providers).map(provider => byKey.get(idOf(item.id, provider, repeat)));
    const { count, grades } = pairedReview(samples, review);
    return [item.title, repeat, count, ...grades];
  }));
  const summary = { id: 'mcp-resumo', title: 'Resultados das repetições', tables: [
    table(['Estilo', 'CLI', 'Planejadas', 'Executadas', 'Aprovadas', 'Reprovadas', 'Bloqueadas', 'Inconclusivas', '% das conclusivas', 'Mediana (s)', 'US$ informados / aprovado'], styleRows),
    table(['Brief', 'Repetição', 'Avaliadores pareados', 'Claude / 8', 'Codex / 8'], visualRows),
  ], notes: ['Uma nota por característica: 0 ausente/incorreta; 1 parcial ou estilização fora do alvo; 2 clara e consistente nas vistas. Medianas só usam avaliadores que viram os dois lados da repetição sem rótulos de provedor.',
    'A taxa usa somente tentativas conclusivas. A mediana de tempo inclui falhas. O custo só aparece quando informado em todas as tentativas executadas da célula; não comprova o valor cobrado.'],
    links: review.size ? [link(`${home}/review-summary.json`, 'Pontuações reconciliadas aos hashes')] : [] };
  const methodology = { id: 'mcp-protocolo', title: 'Protocolo do ensaio', notes: [
    'Mesma ponte mcp-for-blender 2.4.0, addon fixado, Blender 5.3, duas ferramentas e mesmo brief. Cada repetição começa em cena isolada. Limite comum: 14 chamadas e 300 s de autoria.',
    'Exportação estática em metros, eixo Y para cima e frente +Z em GLB, pivô no centro da base. A importação nativa do Godot verifica a cena, não a adequação de um rig.',
    'As execuções podem se sobrepor. Tempo de parede não é latência isolada do modelo ou FPS. A amostra não estima uma taxa de aprovação geral.',
  ] };
  const sections = [{ id: 'mcp-metodo', title: 'Resumo e protocolo', reports: [summary, methodology] }];
  if (hasExtended) sections.push({ id: 'mcp-extended', title: 'Controle exploratório · 600 s',
    summary: 'Somente a lanterna. Mesmo brief, ferramentas e modelo; teto maior para os dois CLIs. Não entra no resumo das duas repetições.',
    reports: extended.map(s => runReport(extendedItem, s, extReview.get(s.key))) });
  const comparisons = plan.cases.map(item => {
    const rows = slots.filter(s => s.caseId === item.id);
    sections.push({ id: `mcp-${item.id}`, title: `${item.title} · ${item.style}`, summary: item.brief,
      reports: rows.map(s => runReport(item, s, review.get(s.key))) });
    return { id: item.id, title: item.title, style: item.style,
      description: `${item.brief} Limite: ${item.triangles.toLocaleString('pt-BR')} triângulos; altura ${item.height.toLocaleString('pt-BR')} m ± ${item.heightTolerance.toLocaleString('pt-BR')} m.`,
      repetitions: [
        ...repeats.map(repeat => ({ id: `r${repeat}`, title: `Repetição ${repeat}`, variants: variants(rows.filter(s => s.repeat === repeat), review) })),
        ...(item.id === extendedCase && hasExtended ? [{ id: 'extended', title: 'Exploratório · 600 s', variants: variants(extended, extReview) }] : []),
      ],
    };
  });
  return { sections, comparisons };
}
