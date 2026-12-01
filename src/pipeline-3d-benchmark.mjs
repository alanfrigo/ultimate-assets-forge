import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { comfyLoopBenchmark } from './comfy-loop-benchmark.mjs';

export const pipelineFolder = 'benchmark/pipelines-3d';
export const pipelineLanes = Object.freeze({
  comfy: 'Forge + ComfyUI', 'comfy-alt': 'ComfyUI · TRELLIS.2', 'comfy-delivery': 'ComfyUI · preparação para a engine',
  article: 'Claude Code + BlenderMCP', codex: 'Codex + Blender',
  skills: 'blender-skills + Blender', repair: 'Correções de qualidade',
});
export const pipelineSubjects = Object.freeze({ personagem: 'Agrimensor em A-pose', prop: 'Lanterna de agrimensor' });
const articleCrate = 'Caixote industrial do artigo';
const repaired = new Set(['bau-bruto', 'bau-preparado', 'tile-agua']);
const limits = 2 * 1024 * 1024;
const assetTypes = new Map([['.glb', 'model'], ['.png', 'image'], ['.webp', 'image'], ['.jpg', 'image'], ['.jpeg', 'image'], ['.json', 'report']]);
const ext = name => name.slice(name.lastIndexOf('.'));
const subject = (lane, id) => lane === 'repair' ? repaired.has(id) :
  lane === 'article' ? id === 'caixote' || id === 'prop' :
  lane === 'codex' || lane === 'comfy-alt' ? id === 'prop' : Object.hasOwn(pipelineSubjects, id);
const state = { completed: 'Concluído', partial: 'Parcial', failed: 'Falhou', pending: 'Em aberto', skipped: 'Não executado', blocked: 'Bloqueado', planned: 'Planejado', running: 'Em execução' };
const checkState = { pass: 'Passou', warn: 'Atenção', fail: 'Falhou', unmeasured: 'Não medido', not_applicable: 'Não se aplica' };
const pairedLanes = { prop: ['comfy', 'article', 'codex', 'skills'], personagem: ['comfy', 'skills'] };
const isMain = row => row.role === undefined || row.role === 'main';
const link = (path, label) => ({ label, url: `/benchmarks/files/${pipelineFolder}/${path}` });
const cell = (v, digits = 3) => typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(digits)) : null;
const table = (columns, rows, caption) => ({ columns, rows, caption });
const text = (value, fallback) => typeof value === 'string' && value.trim() ? value : fallback;
const strings = items => Array.isArray(items) ? items.filter(x => typeof x === 'string') : [];

export function pipelineEvidencePath(parts) {
  if (parts[0] !== 'benchmark' || parts[1] !== 'pipelines-3d') return false;
  if (parts.length === 3) return parts[2] === 'model-diagnostics.json' || parts[2] === 'engine-report.json';
  if (parts.length === 4 && parts[2] === 'captures') return /^[a-z0-9][a-z0-9_-]{0,95}\.png$/.test(parts[3]);
  const [, , lane, id, file] = parts;
  if (!Object.hasOwn(pipelineLanes, lane)) return false;
  if (parts.length === 4) return id === 'results.json';
  return parts.length === 5 && subject(lane, id) &&
    (/^(?:asset\.report|asset\.godot|rig-proof\.godot)\.json$/.test(file) ||
     (/^[a-z0-9][a-z0-9_-]{0,95}\.[a-z]+$/.test(file) && assetTypes.has(ext(file))));
}

async function readPipelineJson(locate, path, seal = false) {
  const file = await locate(`${pipelineFolder}/${path}`);
  if (!file || file.bytes > limits) return null;
  try {
    const raw = await readFile(file.path, 'utf8');
    const data = JSON.parse(raw);
    return seal ? { data, sha256: createHash('sha256').update(raw).digest('hex') } : data;
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') return null;
    throw error;
  }
}

async function laneManifest(locate, id) {
  const sealed = await readPipelineJson(locate, `${id}/results.json`, true);
  const manifest = sealed?.data;
  return manifest?.schemaVersion === 1 && manifest.lane === id && Array.isArray(manifest.cases) ? { ...manifest, sha256: sealed.sha256 } : null;
}

const sources = {
  id: 'pipeline-sources', title: 'O que cada fluxo realmente entrega',
  description: 'Os PDFs descrevem reconstrução por IA a partir de imagem; blender-skills orienta criação e acabamento dentro do Blender. Os laudos locais abaixo separam o que foi observado do que é só documentado.',
  tables: [table(['Etapa', 'Pipeline Texto para 3D', 'A Fábrica de Mundos', 'blender-skills'], [
    ['Entrada', 'Brief + estilo chibi fixo → SDXL, 1 imagem 1.024² (p. 1)', 'Guia de classe + candidatas SDXL, seleção antes do 3D (pp. 5, 12–15)', 'Brief → blender-director escolhe especialistas. Foto é opcional para a rota de referência.'],
    ['Forma', 'BiRefNet, margem 10% e TripoSG, 25 passos, octree 8 (pp. 1–2)', 'TripoSG → casco/reparo quando necessário → decimação (pp. 15–20)', 'Blockout e modelagem; hard-surface no prop, proporção, escultura e retopologia no personagem.'],
    ['Superfície', 'Hunyuan3D Paint, seis vistas 512² e bake PBR; 2.048 px solicitado/documentado (pp. 1–2)', 'Limpar/reduzir antes de pintar; pintura PBR e inspeção (pp. 15–22)', 'UV/workflow de materiais e textura, revisão sob luz e exportação de materiais compatíveis.'],
    ['Rig e movimento', 'Não faz parte do fluxo apresentado', 'Rig de 18 ossos no exemplo, até quatro pesos por vértice e ciclos; corrigir comparando a mesma pose (pp. 23–27)', 'Rigging e animação constam na rota de personagem; o laudo indica se foram executados.'],
    ['Entrega', 'GLB de forma + GLB pintado; efeito pixel é pós-processamento separado (pp. 1–3)', 'Checkpoint, catálogo, revisão e GLB para engine (pp. 28–34)', 'Arquivo Blender editável, GLB/engine export e QA; sem obrigação de difusão.'],
  ])],
  sources: [{ label: 'Ver a revisão usada de blender-skills', url: 'https://github.com/arjun988/blender-skills/tree/904f095d8f36a6e72adaebb08d07f884a074743d' }],
  notes: ['A RX 9070 XT/ROCm dos PDFs e os tempos publicados não são baseline de desempenho da execução local.',
    'O estilo realista é o alvo comum, não uma reprodução do chibi do primeiro PDF. Uma medida de contagem não aprova a aparência.',
    'Fonte externa: arjun988/blender-skills, README e workflows Hero Hard Surface Prop e Game Character; a revisão usada na execução consta no laudo da própria rota.'],
};

const protocol = {
  id: 'pipeline-protocol', title: 'Mesmo brief: o que comparar',
  tables: [table(['Caso', 'Brief comum'], [
    [pipelineSubjects.personagem, 'Homem adulto, proporções realistas, corpo inteiro em A-pose; jaqueta encerada verde-petróleo com bolsos, calça cargo cáqui, botas marrons escuras, cabelo escuro curto, mãos vazias.'],
    [pipelineSubjects.prop, 'Lanterna antiga portátil de agrimensura, latão gasto, base de ferro fundido escuro, lente frontal circular âmbar e alça arqueada. Objeto único, sem pedestal.'],
  ])],
  notes: ['Para Claude Code e Codex na lanterna: 0,35 m (±2%), até 16 mil triângulos, pivô no centro da base, materiais PBR no GLB, sem câmeras ou luzes. Para os demais resultados, registre os mesmos indicadores, sem confundir orçamento pretendido com medidas.',
    'Faça a revisão primeiro pelo brief e depois por silhueta, lateral/traseira, sinais de projeção ou deformação, material sob luz e entrega no Godot. Custo por asset aprovado exige rodadas repetidas.',
    'As métricas estáticas se referem ao GLB selecionado, não à referência 2D nem ao projeto Blender. Cor/material constante não equivale a mapa PBR embutido.',
    'A perspectiva no visualizador é ajustada por modelo. Use várias vistas para a revisão; este painel não calcula diferença pixel a pixel entre rotas.'],
};

function modelMetrics(record) {
  if (!record) return [];
  return [table(['Métrica do GLB selecionado', 'Valor', 'Unidade'], (record.metrics ?? []).map(x => [x.label, typeof x.value === 'number' ? cell(x.value, 6) : x.value, x.unit])),
    table(['Verificação', 'Resultado', 'Detalhe'], (record.checks ?? []).map(x => [x.label, checkState[x.status], x.detail]))];
}

async function assetsFor(locate, lane, id, list) {
  const assets = [];
  for (const a of Array.isArray(list) ? list : []) {
    if (typeof a?.file !== 'string' || a.file.split('/').length !== 2 || !a.file.startsWith(`${id}/`)) continue;
    const path = `${lane}/${a.file}`;
    const local = await locate(`${pipelineFolder}/${path}`);
    if (local?.bytes && assetTypes.get(ext(a.file)) === a.kind) {
      assets.push({ ...link(path, text(a.label, a.file)), kind: a.kind, file: a.file });
    }
  }
  return assets;
}

async function caseReport(locate, lane, manifest, item, quality) {
  const { id } = item;
  const assets = await assetsFor(locate, lane, id, item.artifacts);
  const publishedModel = row => row.lane === lane && row.id === id &&
    assets.some(a => a.kind === 'model' && a.url === link(`${lane}/${row.file}`).url);
  const measured = quality.find(row => isMain(row) && publishedModel(row));
  const rig = quality.find(row => row.role === 'rig-witness' && publishedModel(row));
  const stages = Array.isArray(item.stages) ? item.stages : [];
  const title = text(item.title, pipelineSubjects[id] ?? id.replaceAll('-', ' '));
  const fault = item.status === 'failed' || item.status === 'blocked' || item.status === 'partial';
  const rigTable = rig ? [table(['Prova de rig separada', 'Skins', 'Clips', 'Triângulos', 'Observação'], [
    [rig.label, rig.summary?.skins, rig.summary?.clips, rig.summary?.triangles, rig.error],
  ])] : [];
  return {
    id: `pipeline-${lane}-${id}`,
    title: `${title} · ${pipelineLanes[lane]}`,
    ...(fault ? { status: 'warn' } : {}),
    description: text(item.description, text(manifest.method, '')),
    meta: [state[item.status] ?? 'Sem estado publicado', Number.isFinite(item.wallSeconds) && `${cell(item.wallSeconds, 1)} s na rota`,
      measured?.sha256 && `SHA-256 ${measured.sha256.slice(0, 12)} (${measured.file.split('/').at(-1)})`].filter(Boolean),
    tables: [table(['Etapa', 'Estado', 'Tempo (s)', 'Evidência / decisão'], stages.map(s => [s.name, state[s.status] ?? s.status, cell(s.seconds, 2), s.detail])), ...modelMetrics(measured), ...rigTable],
    notes: [...strings(manifest.notes), ...strings(item.notes), ...strings(measured?.notes), measured?.error].filter(Boolean),
    links: [link(`${lane}/results.json`, 'Laudo da rota'), ...assets.filter(a => a.kind !== 'image'), ...((measured || rig) ? [link('model-diagnostics.json', 'Diagnóstico estático dos GLBs')] : [])],
    models: assets.filter(a => a.kind === 'model'), images: assets.filter(a => a.kind === 'image'),
    pipeline: { status: state[item.status] ?? 'Sem estado publicado', metrics: measured?.summary, sha256: measured?.sha256 },
  };
}

export async function pipelineBenchmarkCatalog(locate) {
  const lanes = Object.keys(pipelineLanes);
  const [diagnostic, engine, ...manifests] = await Promise.all([
    readPipelineJson(locate, 'model-diagnostics.json'), readPipelineJson(locate, 'engine-report.json'),
    ...lanes.map(id => laneManifest(locate, id)),
  ]);
  const byLane = Object.fromEntries(lanes.map((lane, index) => [lane, manifests[index]]));
  const quality = diagnostic?.schemaVersion === 1 && Array.isArray(diagnostic.models) ?
    diagnostic.models.filter(x => diagnostic.manifests?.[x.lane] && diagnostic.manifests[x.lane] === byLane[x.lane]?.sha256) : [];
  const overview = table(['Caso', 'Rota local', 'Estado', 'Tempo do case (s)', 'Triângulos em cena', 'Imagens decodificadas', 'Lado máx. (px)', 'Skins', 'Clips'],
    [
      ...Object.entries(pipelineSubjects).flatMap(([id, label]) => pairedLanes[id].map(lane => [id, label, lane])),
      ['caixote', articleCrate, 'article'],
    ].map(([id, label, lane]) => {
      const item = byLane[lane]?.cases.find(row => row?.id === id);
      const measured = quality.find(row => row.lane === lane && row.id === id && isMain(row) && !row.error);
      return [label, pipelineLanes[lane], item ? state[item.status] : 'Sem laudo publicado', cell(item?.wallSeconds, 1), measured?.summary?.triangles,
        measured?.summary?.textures, measured?.summary?.textureMaxEdge, measured?.summary?.skins, measured?.summary?.clips];
    }));
  const propBudget = table(['Lanterna', 'Altura GLB (m)', '0,35 m ±2%', 'Até 16 mil triângulos', 'Faces degeneradas', 'Arestas >2 faces'],
    [...pairedLanes.prop, 'comfy-alt', ...(byLane['comfy-delivery']?.cases.some(x => x?.id === 'prop') ? ['comfy-delivery'] : [])].map(lane => {
      const m = quality.find(row => row.lane === lane && row.id === 'prop' && isMain(row) && !row.error)?.summary;
      const gate = (value, passes) => Number.isFinite(value) ? (passes ? 'Dentro' : 'Fora') : null;
      return [pipelineLanes[lane], cell(m?.heightMeters), gate(m?.heightMeters, Math.abs(m?.heightMeters - 0.35) <= 0.007 + Number.EPSILON),
        gate(m?.triangles, m?.triangles <= 16_000), m?.degenerate, m?.nonManifold];
    }), 'Mesmo alvo de entrega aplicado aos GLBs entregues; não corrige automaticamente escala/pivô, nem mede realismo.');
  const comparison = { id: 'pipeline-results-overview', title: 'Resultados técnicos', tables: [overview, propBudget],
    notes: ['Campos vazios significam não medido. Tempos são durações reportadas de cada rota, não rodadas pareadas, medida de GPU isolada ou taxa de aprovação artística.',
      'O caixote do artigo é um controle de entrega para outro brief. Seu tamanho, orçamento e tempo não competem com a lanterna.'] };
  const article = { id: 'pipeline-article-method', title: 'Método de Lummox · ciclo de entrega', tables: [
    table(['Passo', 'Critério do ensaio'], [
      ['Inspecionar e especificar', 'Cena isolada. Caixote 1,0 × 0,8 × 0,9 m, ≤800 triângulos, escala em metros, metal e amarelo de sinalização.'],
      ['Construir, olhar e corrigir', 'bpy via um único BlenderMCP; conferir vistas e wireframe, dimensões, pivô no centro da base, nomes e transformações.'],
      ['Exportar e provar', 'Exportar só o caixote em GLB, sem câmeras/luzes. Conferir os mesmos limites no Godot, não apenas no Blender.'],
    ]),
  ], sources: [{ label: 'Ler o artigo de Lummox', url: 'https://x.com/lummox_eth/article/2117215758472073446' }],
  notes: ['A alternativa de bridge escolhida deve constar no laudo.',
    'É um protocolo de execução e QA; não se confunde com o roteamento de especialistas do blender-skills nem com difusão.'] };
  const sections = [{ id: 'metodo-3d', title: 'Metodologia e resultados técnicos', reports: [protocol, sources, article, comparison] }];
  const caseReports = new Map();
  for (const [i, lane] of lanes.entries()) {
    const data = manifests[i];
    if (!data) continue;
    const reports = await Promise.all(data.cases.filter(c => c && subject(lane, c.id)).map(item => caseReport(locate, lane, data, item, quality)));
    for (const report of reports) caseReports.set(report.id, report);
    const provenance = strings(data.provenance);
    if (provenance.length) reports.push({
      id: `pipeline-${lane}-provenance`, title: `Proveniência · ${pipelineLanes[lane]}`,
      notes: [...provenance, ...strings(data.notes)], links: [link(`${lane}/results.json`, 'Abrir registro original')],
    });
    if (reports.length) sections.push({ id: `pipeline-${lane}`, title: pipelineLanes[lane], summary: data.method, reports });
  }
  const nativeViews = new Map();
  if (Array.isArray(engine?.assets) && engine.assets.length) {
    await Promise.all(engine.assets.map(async asset => {
      const path = asset.captures?.views?.find(view => view.angle === 'three-quarter')?.path;
      if (!/^[a-f0-9]{64}$/.test(asset.sha256) || !/^captures\/[a-z0-9][a-z0-9_-]{0,95}\.png$/.test(path)) return;
      if (await locate(`${pipelineFolder}/${path}`)) nativeViews.set(asset.sha256, link(path, 'Vista 3/4 do Godot'));
    }));
    const images = engine.assets.flatMap(x => /^captures\/[a-z0-9][a-z0-9_-]{0,95}\.png$/.test(x.captures?.contactSheet) ?
      [link(x.captures.contactSheet, x.name)] : []);
    sections.push({ id: 'pipeline-godot', title: 'Importação gráfica no Godot', reports: [{ id: 'pipeline-native', title: 'Conferência dos GLBs entregues no Godot',
      meta: [engine.engine?.version, engine.engine?.adapter].filter(Boolean),
      tables: [table(['Asset', 'Triângulos importados', 'Draw calls p50', 'Carregamento p50 (ms)'], engine.assets.map(x => [
        x.name, x.inventory?.triangles, x.summary?.loaded?.drawCalls?.p50, cell(x.summary?.loadPackedSceneMs?.p50, 2),
      ]))], images, links: [link('engine-report.json', 'Laudo do Godot e configurações')],
      notes: ['Uma verificação gráfica de importação, sem comparação de FPS. Capturas usam as mesmas orientações, com enquadramento por asset.'] }] });
  }
  const variant = (lane, id, { raw = false, label = pipelineLanes[lane] } = {}) => {
    const report = caseReports.get(`pipeline-${lane}-${id}`);
    if (!report) return { lane, label, status: 'Sem laudo publicado' };
    const model = raw ? report.models.find(x => x.file === `${id}/raw.glb`) :
      report.models.find(x => x.file === `${id}/asset.glb`) ?? report.models.find(x => x.file !== `${id}/rig-proof.glb`);
    const inspection = raw ? quality.find(x => x.lane === lane && x.id === id && x.file === model?.file) : null;
    const metrics = raw ? inspection?.summary : report.pipeline.metrics;
    const render = !raw && report.images.find(x => /\/(?:hero|render|result)\.(?:png|jpe?g|webp)$/.test(x.file));
    const reference = report.images.find(x => x.file === `${id}/reference.png`);
    const image = nativeViews.get(raw ? inspection?.sha256 : report.pipeline.sha256) || render || reference;
    return { lane, label, status: raw && model ? 'Forma reconstruída' : report.pipeline.status,
      model, image, imageKind: image && (image === reference ? 'reference' : 'render'),
      triangles: metrics?.triangles, textures: metrics?.textures, clips: metrics?.clips, reportId: report.id };
  };
  const comparisons = ['prop', 'personagem'].map(id => ({
    id, title: pipelineSubjects[id], variants: pairedLanes[id].map(lane => variant(lane, id)),
  }));
  comparisons.push({ id: 'modelos', title: 'Reconstrução ComfyUI: mesma referência',
    variants: [variant('comfy', 'prop', { raw: true, label: 'TripoSG · forma bruta' }),
      variant('comfy-alt', 'prop', { raw: true, label: 'TRELLIS.2 · forma bruta' })] });
  const comfyLoop = await comfyLoopBenchmark(locate);
  if (comfyLoop) { sections.push(comfyLoop.section); comparisons.push(comfyLoop.comparison); }
  return { sections, comparisons };
}
