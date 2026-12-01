import { readFile } from 'node:fs/promises';
import { selectCheckpoint } from './checkpoint-selection.mjs';

const caseId = 'lanterna-realista';
const directory = `benchmark/pipelines-3d/comfy-loop/${caseId}`;
const phases = [['draft', 'Rascunho arquivado'], ['review-1', '1ª revisão'], ['review-2', '2ª revisão']];
const files = new Set(['source.glb', 'asset.glb', 'run.json', 'witness.json', 'review.png', 'receipt.json', 'reference.png', 'delivery-report.json']);
const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const finite = x => Number.isFinite(x) ? Number(x.toFixed(3)) : null;
const sentence = x => typeof x === 'string' ? x.trim().slice(0, 700) : '';
const link = (path, label) => ({ url: `/benchmarks/files/${path}`, label });
const state = { pass: 'Aprovado', fail: 'Reprovado', unmeasured: 'Não medido' };

export function comfyLoopEvidencePath(parts) {
  const [group, area, loop, item, phase, file] = parts;
  if (group !== 'benchmark' || area !== 'pipelines-3d' || loop !== 'comfy-loop' || item !== caseId) return false;
  return parts.length === 5 ? phase === 'review-summary.json' : parts.length === 6 &&
    (phase === 'selection' ? ['best.glb', 'selection.json'].includes(file) : phases.some(([id]) => id === phase) && files.has(file));
}

async function json(locate, path) {
  const file = await locate(path);
  if (!file || file.bytes > 2 * 1024 * 1024) return null;
  try { return JSON.parse(await readFile(file.path, 'utf8')); }
  catch (e) { if (e instanceof SyntaxError || e.code === 'ENOENT') return null; throw e; }
}

async function study(locate) {
  const [summary, ...samples] = await Promise.all([
    json(locate, `${directory}/review-summary.json`),
    ...phases.map(async ([id, title]) => {
      const base = `${directory}/${id}`;
      const paths = ['run.json', 'witness.json'];
      const [r, w] = await Promise.all(paths.map(file => json(locate, `${base}/${file}`)));
      const run = r?.schemaVersion === 1 && r.caseId === caseId && r.provider === 'comfy' && r.phase === id ? r : null;
      const witness = run && w?.schemaVersion === 1 && digest(run.assetSha256) && w.sha256 === run.assetSha256 && Object.hasOwn(state, w.status) ? w : null;
      const [asset, screenshot] = witness ? await Promise.all([locate(`${base}/asset.glb`), locate(`${base}/review.png`)]) : [];
      const model = asset?.bytes ? link(`${base}/asset.glb`, 'GLB de entrega') : null;
      const image = screenshot?.bytes ? link(`${base}/review.png`, 'Vistas padronizadas no Blender CPU') : null;
      const extra = (await Promise.all([
        ['source.glb', 'GLB original do ComfyUI'], ['receipt.json', 'Recibo de autoria local'], ['reference.png', 'Imagem de condicionamento'],
        ['delivery-report.json', 'Relatório de preparação'],
      ].map(async ([file, label]) => await locate(`${base}/${file}`) ? link(`${base}/${file}`, label) : null))).filter(Boolean);
      return { id, title, base, run, witness, model, image, extra, reviews: [], reportId: `comfy-loop-lanterna-${id}` };
    }),
  ]);
  const labels = new Set();
  if (summary?.schemaVersion === 1 && Array.isArray(summary.reviewers)) for (const review of summary.reviewers) {
    const reviewer = sentence(review?.label);
    if (!reviewer || labels.has(reviewer) || !Array.isArray(review.rows)) continue;
    labels.add(reviewer);
    const seen = new Set();
    for (const row of review.rows) {
      const sample = samples.find(s => s.id === row?.phase);
      if (!sample?.image || row.provider !== 'comfy' || row.caseId !== caseId || row.repeat !== 1 || row.sha256 !== sample.witness.sha256 || seen.has(sample.id) ||
          !Array.isArray(row.scores) || row.scores.length !== 4 || !row.scores.every(n => Number.isInteger(n) && n >= 0 && n <= 2)) continue;
      seen.add(sample.id);
      sample.reviews.push({ reviewer, scores: row.scores, notes: sentence(row.notes) });
    }
  }
  const last = samples.findLastIndex(s => s.run);
  const candidates = samples.slice(0, last + 1).map(sample => {
    const source = sample.extra.some(x => x.url.endsWith('/source.glb')) && digest(sample.run?.sourceSha256) ? sample.run.sourceSha256 : null;
    return { id: sample.id, sha256: source, parentSha256: sample.run?.basedOnSourceSha256 ?? null,
      variants: sample.model ? [{ name: 'delivery', sha256: sample.witness.sha256, status: sample.witness.status,
        asset: `${sample.id}/asset.glb`, witness: `${sample.id}/witness.json` }] : [],
      reviews: sample.reviews.map(({ reviewer, scores }) => ({ reviewer, scores })) };
  });
  return { samples, manifest: { schemaVersion: 1, candidates } };
}

export async function comfyCheckpointManifests(locate) {
  const { manifest } = await study(locate);
  return manifest.candidates.length ? [{ directory, manifest }] : [];
}

function grade(reviews) {
  if (reviews.length < 2) return null;
  const sums = reviews.map(r => r.scores.reduce((a, b) => a + b, 0)).sort((a, b) => a - b);
  const i = Math.floor(sums.length / 2);
  return sums.length % 2 ? sums[i] : (sums[i - 1] + sums[i]) / 2;
}

const reasons = {
  'no-eligible': 'Nenhum candidato aprovado pode ser publicado.',
  'no-technical-pass': 'Sem aprovação técnica',
  'insufficient-reviews': 'Menos de dois pareceres',
  'insufficient-common-reviews': 'Menos de dois avaliadores em comum',
  'broken-lineage': 'Linhagem interrompida',
  'after-broken-lineage': 'Após quebra de linhagem',
  'first-eligible': 'Primeiro elegível',
  improved: 'Melhorou',
  tie: 'Empatou',
  regressed: 'Piorou',
};

export async function comfyLoopBenchmark(locate) {
  const { samples, manifest } = await study(locate);
  if (!samples.some(s => s.run)) return null;
  const decision = selectCheckpoint(manifest.candidates);
  const selected = decision.selected;
  const publication = await json(locate, `${directory}/selection/selection.json`);
  const agrees = selected && publication?.status === 'selected' && publication.selected?.id === selected.id &&
    publication.selected.variant === selected.variant && publication.selected.sha256 === selected.sha256;
  const delivery = agrees && await locate(`${directory}/selection/best.glb`) ? link(`${directory}/selection/best.glb`, 'Baixar GLB escolhido') : null;
  const variants = samples.map(s => ({ lane: s.id, label: s.title,
    status: `${state[s.witness?.status] ?? (s.run ? 'Sem GLB auditado' : 'Sem execução publicada')}${selected?.id === s.id ? ' · escolhido' : ''}`,
    model: s.model, image: s.image, imageKind: 'render', triangles: s.witness?.triangles, textures: s.witness?.textures,
    visualScore: grade(s.reviews), reportId: s.reportId, delivery: selected?.id === s.id ? delivery : null }));
  const summary = { id: 'comfy-loop-selection', title: 'Escolha automática · lanterna ComfyUI',
    description: selected ? samples.find(s => s.id === selected.id)?.title : reasons['no-eligible'],
    tables: [{ columns: ['Etapa', 'Resultado', 'Triângulos', 'Nota / 8', 'Δ contra o melhor', 'Motivo', 'Tempo de geração (s)'], rows: samples.map((s, i) => {
      const outcome = decision.decisions[i];
      return [s.title, variants[i].status, s.witness?.triangles, variants[i].visualScore, outcome?.medianDelta,
        reasons[outcome?.reason], finite(s.run?.wallSeconds)];
    }) }],
    notes: ['Rascunho = GLB arquivado, não uma nova execução. As revisões reutilizam a mesma tarefa e registram a referência de cada etapa.',
      'A nota compara o GLB de entrega, não o PNG de referência. Empate ou reprovação técnica preserva o candidato aprovado anterior.',
      'Os limites são 16 mil triângulos, altura de 0,35 m e pivô na base. O Godot valida importação e instância, não acabamento.'],
    links: [delivery, publication && link(`${directory}/selection/selection.json`, 'Relatório da escolha'),
      samples.some(s => s.reviews.length) && link(`${directory}/review-summary.json`, 'Pareceres cegos vinculados aos hashes')].filter(Boolean) };
  const reports = samples.map((s, i) => ({ id: s.reportId, title: `${s.title} · lanterna ComfyUI`, description: variants[i].status,
    notes: [sentence(s.run?.detail)].filter(Boolean),
    tables: [Array.isArray(s.witness?.checks) && { columns: ['Verificação', 'Estado', 'Detalhe'], rows: s.witness.checks.map(c => [sentence(c?.name), state[c?.status], sentence(c?.detail)]) },
      s.reviews.length && { columns: ['Parecer', 'Nota / 8', 'Observação'], rows: s.reviews.map(r => [r.reviewer, r.scores.reduce((a, b) => a + b, 0), r.notes]) }].filter(Boolean),
    models: s.model ? [s.model] : [], images: s.image ? [s.image] : [],
    links: [...(s.run ? [link(`${s.base}/run.json`, 'Execução e preparação')] : []),
      ...(s.witness ? [link(`${s.base}/witness.json`, 'Auditoria Godot')] : []), ...s.extra] }));
  return { section: { id: 'pipeline-comfy-loop', title: 'Refinamento ComfyUI e checkpoint escolhido', reports: [summary, ...reports] },
    comparison: { id: 'comfy-loop', title: 'Refinamento ComfyUI · Lanterna', variants } };
}
