import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const qualityDocuments = new Set(['quality-report.json', 'quality-review.json', 'quality-ratings-template.json', 'quality-suite.json']);
const caseId = /^[a-z0-9][a-z0-9-]{0,63}$/;
const archivedMedia = /^(?:asset|reference)\.(?:png|jpe?g|webp|glb|wav)$/;
export function isQualityAsset(area, id, filename) {
  return area === 'quality-assets' && caseId.test(id) && (['metadata.json', 'recipe.json'].includes(filename) || archivedMedia.test(filename));
}

const technical = { pass: 'Passou nos checks medidos', warn: 'Atenção', fail: 'Falha técnica', partial: 'Parcial', unmeasured: 'Não medido' };
const artistic = { accepted: 'Aprovado em revisão', revise: 'Revisar', rejected: 'Rejeitado em revisão' };
const subjectName = ({ role, dimension }) => `${role === 'character' ? 'Personagem' : 'Prop'} ${dimension}`;
const url = (base, path) => `/benchmarks/files/${base}/${path}`;
const link = (base, path, label) => ({ label, url: url(base, path) });
const table = (columns, rows, caption) => ({ columns, rows, caption });
const format = value => typeof value === 'number' ? (Number.isFinite(value) ? Number(value.toPrecision(6)) : null) : value;

function metricTable(cases) {
  const names = new Map();
  const rows = cases.map(c => {
    const metrics = new Map();
    for (const item of c.metrics ?? []) {
      const key = JSON.stringify([item.label, item.unit ?? '']);
      const field = { label: item.label, unit: item.unit ?? null };
      if (!names.has(key)) names.set(key, field);
      metrics.set(key, format(item.value));
    }
    return metrics;
  });
  return table(['Métrica', 'Unidade', ...cases.map(x => x.label)], [...names].map(([key, field]) => [field.label, field.unit, ...rows.map(row => row.get(key) ?? null)]), 'Comparável apenas entre variantes do mesmo asset e perfil declarado');
}

function assets(r) {
  const { asset, reference, metadata, recipe, id } = r;
  const assetDir = `quality-assets/${id}/`;
  const validated = candidate => candidate?.file?.startsWith(assetDir) && archivedMedia.test(candidate.file.slice(assetDir.length));
  return {
    asset: validated(asset) ? asset : null,
    reference: validated(reference) ? reference : null,
    metadata: metadata?.file === `${assetDir}metadata.json` && metadata,
    recipe: recipe?.file === `${assetDir}recipe.json` && recipe,
  };
}

function atlasData(metadata) {
  const { frameWidth, frameHeight, frames, events } = metadata ?? {};
  if (![frameWidth, frameHeight].every(n => Number.isInteger(n) && n > 0 && n <= 4096) || !Array.isArray(frames) || frames.length > 1024 || frames.length < 2 ||
      !frames.every(f => Number.isInteger(f.x) && f.x >= 0 && Number.isInteger(f.y) && f.y >= 0 && Number.isFinite(f.durationMs) && f.durationMs > 0)) return null;
  return { frameWidth, frameHeight, frames: frames.map(({x, y, durationMs}) => ({x, y, durationMs})),
    events: (Array.isArray(events) ? events : []).filter(e => typeof e.name === 'string' && Number.isInteger(e.frame) && e.frame >= 0 && e.frame < frames.length && Number.isFinite(e.timeMs))
      .map(({frame, name, timeMs}) => ({frame, name, timeMs})) };
}

async function caseReport(base, run, c, ratings, open) {
  const { asset, reference, metadata, recipe } = assets(c);
  const review = ratings.get(c.id);
  const reviewed = asset && review?.assetSha256 === asset.sha256 && artistic[review.decision];
  const atlas = asset?.media === 'image' && metadata && ['animation2d', 'vfx2d'].includes(c.kind) ?
    atlasData(await open(`${base}/${metadata.file}`)) : null;
  const links = [asset && link(base, asset.file, 'Master medido'), reference && link(base, reference.file, 'Referência alinhada'),
    metadata && link(base, metadata.file, 'Metadados do master'), recipe && link(base, recipe.file, 'Receita exata')].filter(Boolean);
  const tables = [];
  if (!c.group && c.metrics?.length) tables.push(table(['Métrica', 'Valor', 'Unidade'], c.metrics.map(m => [m.label, format(m.value), m.unit])));
  if (c.checks?.length) tables.push(table(['Verificação', 'Resultado', 'Detalhe'], c.checks.map(x => [x.label,
    { pass: 'Passou', warn: 'Atenção', fail: 'Falhou', unmeasured: 'Não medido', not_applicable: 'Não se aplica' }[x.status], x.detail])));
  tables.push(table(['Rubrica artística', 'Nota / 5'], (c.rubric ?? []).map(axis => [axis.label, reviewed ? review.scores[axis.id] : null]), 'Revisão humana — não é calculada pelas métricas técnicas'));
  return { id: `${run}-quality-${c.id}`, title: `${c.category} · ${c.label}`,
    meta: [c.subject && `${subjectName(c.subject)} · ${c.subject.archetype}`, `Estilo: ${c.style}`,
      `Técnico: ${technical[c.technical]}`, reviewed || 'Arte: não avaliada', c.group && `Comparativo: ${c.group}`].filter(Boolean),
    tables, links, notes: [...(c.notes ?? []), ...(reviewed ? [review.evidence] : [])],
    images: asset?.media === 'image' && !atlas ? [link(base, asset.file, c.label)] : [],
    models: asset?.media === 'model' ? [link(base, asset.file, c.label)] : [],
    audio: asset?.media === 'audio' ? [{ ...link(base, asset.file, c.label), loop: c.kind === 'music' && c.technical === 'pass' && c.options?.requiresLoop && c.source?.type !== 'file' }] : [],
    ...(atlas ? { atlas: { ...atlas, ...link(base, asset.file, c.label), loop: c.options?.loop === true } } : {}),
  };
}

export async function qualityReports(run, locate, open) {
  const base = `benchmark/${run}`;
  const key = `${base}/quality-report.json`;
  const file = await locate(key);
  if (!file) return [];
  const raw = await readFile(file.path);
  const data = JSON.parse(raw);
  if (data.schemaVersion !== 1 || !Array.isArray(data.cases)) return [];
  const review = await open(`${base}/quality-review.json`);
  const acceptedReview = review?.schemaVersion === 1 && Array.isArray(review.ratings) && review.reportSha256 === createHash('sha256').update(raw).digest('hex');
  const ratings = new Map(acceptedReview ? review.ratings.map(x => [x.id, x]) : []);
  const countReviewed = data.cases.filter(c => ratings.get(c.id)?.assetSha256 && ratings.get(c.id).assetSha256 === c.asset?.sha256).length;
  const subjects = new Map();
  for (const c of data.cases) {
    if (!c.subject) continue;
    const key = subjectName(c.subject);
    if (!subjects.has(key)) subjects.set(key, { cases: 0, measured: 0, archetypes: new Set(), styles: new Set() });
    const row = subjects.get(key);
    row.cases++;
    if (c.metrics?.length) row.measured++;
    row.archetypes.add(c.subject.archetype);
    row.styles.add(c.style);
  }
  const coverage = subjects.size ? [table(['Cobertura', 'Casos medidos / declarados', 'Arquétipos', 'Estilos'],
    [...subjects].map(([key, row]) => [key, `${row.measured}/${row.cases}`, [...row.archetypes].join('; '), [...row.styles].join('; ')]))] : [];
  const overview = {
    id: `${run}-quality`, title: `Qualidade por estilo · ${run.replaceAll('-', ' ')}`,
    meta: [`${data.cases.length} casos · ${data.categoryCount} categorias · ${data.styleCount} estilos`, `Seed ${data.seed}`],
    tables: [...coverage, table(['Caso', 'Categoria', 'Tipo de asset', 'Estilo', 'Técnico', 'Arte'], data.cases.map(c => [
      c.label, c.category, c.subject && `${subjectName(c.subject)} · ${c.subject.archetype}`, c.style, technical[c.technical],
      ratings.get(c.id)?.assetSha256 && ratings.get(c.id).assetSha256 === c.asset?.sha256 ? artistic[ratings.get(c.id).decision] : 'Não avaliada']))],
    links: [link(base, 'quality-report.json', 'Laudo bruto e hashes'), link(base, 'quality-suite.json', 'Matriz de entrada'),
      link(base, 'quality-ratings-template.json', 'Formulário de avaliação'), ...(acceptedReview ? [link(base, 'quality-review.json', `Revisão de ${review.reviewer}`)] : [])],
    notes: ['Checks técnicos não aprovam arte nem medem qualidade absoluta. Compare variantes do mesmo asset; estilos diferentes têm metas diferentes.',
      `Revisão humana: ${countReviewed}/${data.cases.length} casos. ${data.scoreGuide}`],
  };
  const groups = new Map();
  for (const c of data.cases) {
    if (!c.group) continue;
    if (!groups.has(c.group)) groups.set(c.group, []);
    groups.get(c.group).push(c);
  }
  const comparisons = [...groups].map(([group, cases]) => ({ id: `${run}-compare-${group}`, title: `Comparativo · ${group.replaceAll('-', ' ')}`,
    meta: [cases[0].style], tables: [metricTable(cases)],
    notes: ['Orçamento de triângulos, redução de tamanho e fidelidade são eixos distintos. Use as prévias e rubricas dos casos para decidir a variante.'] }));
  const reports = await Promise.all(data.cases.map(c => caseReport(base, run, c, ratings, open)));
  return [overview, ...comparisons, ...reports];
}
