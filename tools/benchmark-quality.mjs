import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadExamples } from '../src/forge.mjs';
import { renderVisual } from '../src/visual.mjs';
import { renderSpatial } from '../src/spatial.mjs';
import { renderAudio } from '../src/audio.mjs';
import { inspectSpatial } from '../src/quality/spatial.mjs';
import { inspectRaster } from '../src/quality/raster.mjs';
import { inspectTexture } from '../src/quality/texture.mjs';
import { inspectAudio } from '../src/quality/audio.mjs';
import { categories, reviewCriteria, scoreGuide } from '../src/quality/rubric.mjs';

const standard = fileURLToPath(new URL('../examples/quality-benchmark.json', import.meta.url));
const slug = /^[a-z0-9][a-z0-9-]{0,63}$/;
const raster = new Set(['sprite', 'animation2d', 'vfx2d', 'hud', 'tiles', 'scene2d']);
const spatial = new Set(['mesh', 'animation3d', 'vfx3d', 'scene3d']);
const still = ['.png', '.jpg', '.jpeg', '.webp'];
const statusLabels = ['pass', 'fail', 'warn', 'unmeasured', 'not_applicable'];
const roles = new Set(['character', 'prop']);
const fragmentName = /^[a-z0-9][a-z0-9-]{0,63}\.json$/;
const decisions = new Set(['accepted', 'revise', 'rejected']);
const help = `npm run bench:quality -- [run] --output PASTA_NOVA [--suite MATRIZ.json] [--strict]
npm run bench:quality -- rate --output PASTA_DO_LAUDO --ratings AVALIACOES.json

run inspeciona os masters, guarda evidências e gera um formulário de avaliação humana.
--strict retorna 2 se houver falhas técnicas, sem apagar o laudo. Entradas opcionais ausentes ficam não medidas.
rate valida a rubrica e o SHA-256 antes de publicar quality-review.json, sem sobrescrever o laudo.`;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const object = item => item && typeof item === 'object' && !Array.isArray(item);
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max;
const metadataName = kind => ['animation2d', 'vfx2d'].includes(kind) ? 'atlas.json' : kind === 'tiles' ? 'map.json' : `${kind}.json`;

async function loadSuite(path) {
  const bytes = await readInput(path, 8 * 1024 * 1024);
  const source = JSON.parse(bytes);
  const manifest = [{ file: basename(path), sha256: sha(bytes) }];
  const includes = source?.includes;
  if (includes === undefined) return { suite: source, manifest };
  if (!Array.isArray(includes) || includes.length > 12 || new Set(includes).size !== includes.length ||
      includes.some(file => typeof file !== 'string' || !fragmentName.test(file)) || !Array.isArray(source.cases)) {
    throw new Error('includes aceita até 12 fragmentos JSON irmãos, sem caminhos ou duplicatas.');
  }
  const { includes: _, ...suite } = source;
  for (const file of includes) {
    const fragment = await readInput(resolve(dirname(path), file), 8 * 1024 * 1024);
    const data = JSON.parse(fragment);
    if (!Array.isArray(data?.cases) || data.includes !== undefined) throw new Error(`Fragmento inválido: ${file}.`);
    suite.cases.push(...data.cases);
    manifest.push({ file, sha256: sha(fragment) });
  }
  return { suite, manifest };
}

function mediaType(kind, filename) {
  const ext = extname(filename).toLowerCase();
  if ((raster.has(kind) || kind === 'texture') && still.includes(ext)) return 'image';
  if ((spatial.has(kind) || kind === 'texture') && ext === '.glb') return 'model';
  if ((kind === 'sfx' || kind === 'music') && ext === '.wav') return 'audio';
  throw new Error(`${kind}: extensão incompatível (${ext || 'ausente'}).`);
}

function validateSuite(suite) {
  if (!object(suite) || suite.schemaVersion !== 1 || !Number.isSafeInteger(suite.seed) ||
      !Array.isArray(suite.cases) || suite.cases.length < 1 || suite.cases.length > 120) {
    throw new Error('Matriz exige schemaVersion 1, seed inteira e de 1 a 120 casos.');
  }
  const ids = new Set();
  for (const c of suite.cases) {
    if (!object(c) || typeof c.id !== 'string' || !slug.test(c.id) || ids.has(c.id) || !Object.hasOwn(categories, c.kind) ||
        !text(c.label, 160) || !text(c.style, 80) || (c.group !== undefined && (typeof c.group !== 'string' || !slug.test(c.group))) ||
        ((c.role !== undefined || c.archetype !== undefined) && (!roles.has(c.role) || !text(c.archetype, 100) ||
         (!raster.has(c.kind) && !spatial.has(c.kind)))) ||
        (c.options !== undefined && !object(c.options)) || (c.seed !== undefined && !Number.isSafeInteger(c.seed)) ||
        (c.example !== undefined && c.example !== true) || (c.recipe !== undefined && !object(c.recipe)) ||
        (c.optional !== undefined && typeof c.optional !== 'boolean') || (c.asset !== undefined && !text(c.asset, 4096)) ||
        (c.metadata !== undefined && (!c.asset || !text(c.metadata, 4096))) ||
        (c.reference !== undefined && (c.kind !== 'texture' || !text(c.reference, 4096))) ||
        [c.example, c.recipe, c.asset].filter(Boolean).length !== 1) {
      throw new Error(`Caso inválido ou duplicado: ${String(c?.id)}. Informe categoria, estilo e exatamente uma fonte (example, recipe ou asset).`);
    }
    if (c.asset) mediaType(c.kind, c.asset);
    if (c.reference) mediaType(c.kind, c.reference);
    ids.add(c.id);
  }
}

async function readInput(path, max = 128 * 1024 * 1024) {
  const info = await stat(path);
  if (!info.isFile() || info.size > max) throw new Error('Entrada não é um arquivo ou excede o limite de leitura.');
  return readFile(path);
}

function generate(c, examples, seed) {
  const target = c.kind === 'texture' ? 'sprite' : c.kind;
  const recipe = c.example ? examples[target] : c.recipe;
  const render = raster.has(target) ? renderVisual : spatial.has(target) ? renderSpatial : renderAudio;
  const files = render(target, recipe, seed);
  const master = files.find(f => !f.name.endsWith('.json'));
  if (!master) throw new Error('A receita não produziu um master.');
  return { master, sidecar: files.find(f => f.name === metadataName(target)), recipe };
}

function technical(checks) {
  if (checks.some(x => x.status === 'fail')) return 'fail';
  if (checks.some(x => x.status === 'warn')) return 'warn';
  if (checks.some(x => x.status === 'unmeasured')) return checks.some(x => x.status === 'pass') ? 'partial' : 'unmeasured';
  return checks.length ? 'pass' : 'unmeasured';
}

async function archive(dir, id, filename, bytes) {
  const path = `quality-assets/${id}/${filename}`;
  await writeFile(join(dir, path), bytes, { flag: 'wx' });
  return { file: path, sha256: sha(bytes), bytes: bytes.length };
}

async function evaluate(c, { examples, suite, basedir, dir }) {
  const seed = c.seed ?? suite.seed;
  const result = { id: c.id, kind: c.kind, category: categories[c.kind][0], label: c.label, style: c.style, group: c.group,
    ...(c.role && { subject: { role: c.role, archetype: c.archetype, dimension: spatial.has(c.kind) ? '3D' : '2D' } }),
    source: c.asset ? { type: 'file', path: c.asset } : { type: c.example ? 'example' : 'recipe', seed },
    options: c.options ?? {}, rubric: reviewCriteria(c.kind), asset: null, metrics: [], checks: [], notes: [] };
  const check = (label, status, detail) => result.checks.push({ label, status, detail });
  let stage = 'Fonte';
  try {
    let generated;
    const input = c.asset ? await readInput(resolve(basedir, c.asset)) : (generated = generate(c, examples, seed)).master.bytes;
    const filename = c.asset ?? generated.master.name;
    const ext = extname(filename).toLowerCase();
    await mkdir(join(dir, 'quality-assets', c.id));
    result.asset = { ...await archive(dir, c.id, `asset${ext}`, input), media: mediaType(c.kind, filename) };
    if (generated) result.recipe = await archive(dir, c.id, 'recipe.json', json(generated.recipe));
    stage = 'Metadados';
    const metadataBytes = c.metadata ? await readInput(resolve(basedir, c.metadata), 8 * 1024 * 1024) : generated?.sidecar?.bytes;
    const metadata = metadataBytes ? JSON.parse(metadataBytes.toString('utf8')) : undefined;
    if (metadataBytes) result.metadata = await archive(dir, c.id, 'metadata.json', metadataBytes);
    let reference;
    if (c.reference) {
      try {
        reference = await readInput(resolve(basedir, c.reference));
        result.reference = await archive(dir, c.id, `reference${extname(c.reference).toLowerCase()}`, reference);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        check('Referência alinhada', 'unmeasured', `Referência ausente: ${c.reference}. O master foi medido separadamente.`);
      }
    }
    stage = 'Inspeção do master';
    const options = result.options;
    const measured = c.kind === 'texture' ? await inspectTexture(input, { reference, options }) :
      raster.has(c.kind) ? await inspectRaster(input, { kind: c.kind, metadata, options }) :
      spatial.has(c.kind) ? await inspectSpatial(input, { ...options, kind: c.kind }) : inspectAudio(input, { kind: c.kind, options });
    if (!measured?.checks?.length || measured.checks.some(x => !statusLabels.includes(x.status))) throw new Error('O inspetor não produziu verificações válidas.');
    result.metrics = [{ label: 'Master em disco', value: input.length, unit: 'B' }, ...measured.metrics];
    result.checks.push(...measured.checks);
    result.notes = measured.notes;
  } catch (error) {
    if (stage === 'Fonte' && error.code === 'ENOENT' && c.optional) check(stage, 'unmeasured', `Arquivo opcional indisponível: ${c.asset}.`);
    else check(stage, 'fail', error.message);
  }
  result.technical = technical(result.checks);
  return result;
}

async function run(values) {
  const suitePath = resolve(values.suite ?? standard);
  const { suite, manifest } = await loadSuite(suitePath);
  const suiteBytes = json(suite);
  validateSuite(suite);
  const examples = await loadExamples();
  const dir = resolve(values.output);
  await mkdir(dirname(dir), { recursive: true });
  await mkdir(dir);
  await mkdir(join(dir, 'quality-assets'));
  await writeFile(join(dir, 'quality-suite.json'), suiteBytes, { flag: 'wx' });
  const startedAt = new Date().toISOString();
  const cases = [];
  for (const c of suite.cases) cases.push(await evaluate(c, { examples, suite, basedir: dirname(suitePath), dir }));
  const summary = { pass: 0, warn: 0, fail: 0, partial: 0, unmeasured: 0 };
  for (const c of cases) summary[c.technical]++;
  const report = { schemaVersion: 1, startedAt, finishedAt: new Date().toISOString(), suiteSha256: sha(suiteBytes), seed: suite.seed,
    categoryCount: new Set(cases.map(c => c.kind)).size, styleCount: new Set(cases.map(c => c.style)).size, sourceManifests: manifest,
    node: process.version, summary, scoreGuide, cases };
  const reportBody = json(report);
  const template = { schemaVersion: 1, reportSha256: sha(reportBody), reviewer: '', ratings: cases.filter(c => c.asset).map(c => ({
    id: c.id, assetSha256: c.asset.sha256, decision: null, scores: Object.fromEntries(c.rubric.map(x => [x.id, null])), evidence: '',
  })) };
  await writeFile(join(dir, 'quality-ratings-template.json'), json(template), { flag: 'wx' });
  const path = join(dir, 'quality-report.json');
  await writeFile(path, reportBody, { flag: 'wx' });
  console.log(`Qualidade: ${cases.length} casos · ${report.categoryCount} categorias · ${report.styleCount} estilos.`);
  console.log(Object.entries(summary).map(([key, count]) => `${key}=${count}`).join(' '));
  console.log(`Laudo: ${path}`);
  if (values.strict && summary.fail) process.exitCode = 2;
}

async function rate(values) {
  const dir = resolve(values.output);
  const reportBytes = await readInput(join(dir, 'quality-report.json'), 8 * 1024 * 1024);
  const report = JSON.parse(reportBytes);
  const ratings = JSON.parse(await readInput(resolve(values.ratings), 8 * 1024 * 1024));
  const digest = sha(reportBytes);
  if (report.schemaVersion !== 1 || ratings?.schemaVersion !== 1 || ratings.reportSha256 !== digest ||
      !text(ratings.reviewer, 120) || !Array.isArray(ratings.ratings) || ratings.ratings.length > report.cases.length) {
    throw new Error('Informe o avaliador e use o formulário correspondente à versão exata do laudo.');
  }
  const byId = new Map(report.cases.map(c => [c.id, c]));
  const reviewed = [];
  const seen = new Set();
  for (const r of ratings.ratings) {
    const c = byId.get(r?.id);
    if (!c?.asset || seen.has(r.id) || r.assetSha256 !== c.asset.sha256 || !object(r.scores) ||
        Object.keys(r.scores).length !== c.rubric.length || !c.rubric.every(axis => Object.hasOwn(r.scores, axis.id))) {
      throw new Error(`Caso, hash ou rubrica inválida: ${String(r?.id)}.`);
    }
    seen.add(r.id);
    if (r.decision === null && Object.values(r.scores).every(n => n === null) && r.evidence === '') continue;
    if (!decisions.has(r.decision) || !text(r.evidence, 2000) || !Object.values(r.scores).every(n => Number.isInteger(n) && n >= 1 && n <= 5) ||
        (r.decision === 'accepted' && ['fail', 'unmeasured'].includes(c.technical))) {
      throw new Error(`${r.id}: informe decisão, notas inteiras de 1 a 5 e evidência. Um caso com falha técnica ou não medido não pode ser aprovado.`);
    }
    if (!new RegExp(`^quality-assets/${c.id}/asset\\.(?:png|jpe?g|webp|glb|wav)$`).test(c.asset.file) ||
        sha(await readInput(join(dir, c.asset.file))) !== r.assetSha256) throw new Error(`${r.id}: o master arquivado mudou.`);
    reviewed.push({ id: r.id, assetSha256: r.assetSha256, decision: r.decision, scores: r.scores, evidence: r.evidence.trim() });
  }
  if (!reviewed.length) throw new Error('Preencha ao menos uma revisão completa.');
  const path = join(dir, 'quality-review.json');
  await writeFile(path, json({ schemaVersion: 1, reportSha256: digest, reviewer: ratings.reviewer.trim(), reviewedAt: new Date().toISOString(), ratings: reviewed }), { flag: 'wx' });
  console.log(`Revisão publicada: ${reviewed.length} caso(s) · ${path}`);
}

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean' }, output: { type: 'string' }, suite: { type: 'string' }, strict: { type: 'boolean' }, ratings: { type: 'string' },
  } });
  const [command = 'run'] = positionals;
  if (values.help) console.log(help);
  else if (positionals.length > 1 || !values.output || !['run', 'rate'].includes(command) ||
    (command === 'rate' ? !values.ratings || values.suite || values.strict : values.ratings !== undefined)) throw new Error(help);
  else if (command === 'rate') await rate(values);
  else await run(values);
} catch (error) { console.error(error.message); process.exitCode = 1; }
