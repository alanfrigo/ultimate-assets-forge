import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { isQualityAsset, qualityDocuments, qualityReports } from './quality/catalog.mjs';
import { pipelineEvidencePath } from './pipeline-3d-benchmark.mjs';
import { blenderPairEvidencePath } from './blender-pair-benchmark.mjs';
import { realismEvidencePath } from './blender-realism-benchmark.mjs';
import { comfyLoopEvidencePath } from './comfy-loop-benchmark.mjs';
import { promptWorkflowEvidencePath } from './prompt-workflow-benchmark.mjs';

const runName = /^[a-z0-9][a-z0-9_-]{0,79}$/i;
const imageName = /^[a-z0-9][a-z0-9_-]{0,95}\.(?:png|webp)$/i;
const modelName = /^[a-z0-9][a-z0-9_-]{0,63}\.glb$/;
const nativeReports = new Set(['visual-report.json', 'physics-report.json', 'playable-report.json']);
const benchmarkReports = new Set(['engine-report.json', 'summary.json', 'run.json', 'visual-comparison.json', 'godot-profile-report.json', 'crowd-lod-report.json']);
const extTypes = new Map([['.json', 'application/json'], ['.png', 'image/png'], ['.webp', 'image/webp'],
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.wav', 'audio/wav'], ['.glb', 'model/gltf-binary'], ['.mp4', 'video/mp4']]);

function published(parts) {
  if (parts.join('/') === 'benchmark/comfy-resources-refined.json' || parts.join('/') === 'refined-run/gallery-comparison.webp' ||
      (parts.length === 2 && parts[0] === 'benchmark' && /^[a-z0-9][a-z0-9_-]{0,79}\.resources\.json$/i.test(parts[1]))) return true;
  const [group, run, area, lane, filename] = parts;
  if (group === 'benchmark' && run === 'prompt-workflow') return promptWorkflowEvidencePath(parts);
  if (group === 'benchmark' && run === 'pipelines-3d') {
    if (area === 'mcp-realism') return realismEvidencePath(parts);
    if (area === 'comfy-loop') return comfyLoopEvidencePath(parts);
    return area === 'mcp-pairs' ? blenderPairEvidencePath(parts) : pipelineEvidencePath(parts);
  }
  if (!runName.test(run)) return false;
  if (group === 'benchmark') {
    if (parts.length === 3) return benchmarkReports.has(area) || qualityDocuments.has(area);
    if (parts.length === 4) return (area === 'captures' && imageName.test(lane)) || (area === 'models' && modelName.test(lane));
    if (parts.length === 5) return isQualityAsset(area, lane, filename) ||
      (area === 'evidence' && runName.test(lane) &&
       (['lod.json', 'comparison.json', 'lossless.json', 'vram.json'].includes(filename) || imageName.test(filename)));
    if (parts.length === 6 && area === 'project' && lane === 'assets') {
      const name = parts[4];
      return modelName.test(`${name}.glb`) && parts[5] === `${name}.glb`;
    }
  }
  return ['locomotion', 'controller3d', 'playable2d'].includes(group) && parts.length === 4 && area === 'captures' &&
    (nativeReports.has(lane) || imageName.test(lane));
}

export async function benchmarkFile(root, path) {
  const parts = path.split('/');
  if (!published(parts)) return null;
  try {
    const base = await realpath(root);
    const expected = resolve(base, ...parts);
    const file = await realpath(expected);
    if (expected !== file) return null;
    const info = await stat(file);
    if (info.isFile()) return { path: file, name: basename(path), bytes: info.size, contentType: extTypes.get(extname(file).toLowerCase()) };
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  }
  return null;
}

const artifact = (path, label) => ({ label, url: `/benchmarks/files/${path}` });
const picture = (base, path, label) => imageName.test(path) ? artifact(`${base}/${path}`, label) : null;
const rows = (columns, data, caption) => ({ columns, rows: data, caption });
const number = (value, digits = 2) => typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
const scaled = (value, divisor, digits) => typeof value === 'number' ? number(value / divisor, digits) : null;
const mib = 1024 ** 2;
const labelFor = text => text.replaceAll('-', ' ');

async function modelLinks(root, entries) {
  const links = await Promise.all(entries.map(async ([path, label]) => (await benchmarkFile(root, path)) ? artifact(path, label) : null));
  return links.filter(Boolean);
}

function profileModel(base, name) {
  return modelName.test(`${name}.glb`) ? [`${base}/project/assets/${name}/${name}.glb`, labelFor(name)] : null;
}

async function optional(root, path) {
  const file = await benchmarkFile(root, path);
  return file ? JSON.parse(await readFile(file.path, 'utf8')) : null;
}

async function folders(root, name) {
  try {
    const list = await readdir(resolve(root, name), { withFileTypes: true });
    return list.filter(entry => entry.isDirectory() && runName.test(entry.name)).map(entry => entry.name).sort();
  } catch (error) { if (error.code !== 'ENOENT') throw error; return []; }
}

const engineTitles = {
  'biped-batched-crowd-verified': 'Bípede consolidado · 12 personagens em marcha',
  'optimized-render-verified': 'Bípede estático e texturas de 1.024, 512 e 256 px',
  'engine-refined': 'Preparação de GLBs · original e otimizado',
  'final-pbr-acceptance': 'Orçamentos de render · baú PBR e bípede',
  'mesh-blind-views': 'Revisão cega · seis malhas renderizadas no Godot',
};
const providerTitles = {
  'providers-refined': 'Receita, Claude Code e Codex · sprite, SFX e malha',
  'recipe-refined': 'Receitas locais · 12 categorias',
  'comfy-refined': 'ComfyUI · geração do sprite e da malha bruta',
};

function engineReport(run, data) {
  const path = `benchmark/${run}`;
  const frame = data.config?.animation;
  const entries = data.assets ?? [];
  const table = rows(['Asset', 'Triângulos / instância', 'Primitivas visíveis p50', 'Draw calls p50', 'Quadro p50 (ms)', 'Quadro p95 (ms)', 'Carregamento p50 (ms)', 'Δ texturas (MiB)', 'GLB (KiB)'], entries.map(x => [
    x.name, x.inventory?.triangles, x.summary?.loaded?.primitives?.p50, x.summary?.loaded?.drawCalls?.p50,
    number(x.summary?.loaded?.wallFrameMs?.p50), number(x.summary?.loaded?.wallFrameMs?.p95), number(x.summary?.loadPackedSceneMs?.p50),
    scaled(x.summary?.memory?.textureBytes?.loadedMinusBaseline?.p50, mib, 2), scaled(x.glbBytes, 1024, 1),
  ]));
  const codes = data.budgets?.counts;
  const tables = [table];
  if (data.budgets?.assets) tables.push(rows(['Asset', 'Limite', 'Teto', 'Medido', 'Resultado'], Object.entries(data.budgets.assets).flatMap(([name, item]) =>
    Object.entries(item.caps).map(([key, cap]) => [name, key, cap.limit, cap.observed, { passed: 'Passou', failed: 'Falhou', unmeasured: 'Não medido' }[cap.status]])), 'Orçamentos de importação e render'));
  return { id: run, title: engineTitles[run] ?? labelFor(run), status: codes?.failed ? 'warn' : codes?.unmeasured ? 'warn' : 'pass',
    meta: [data.engine?.version && `Godot ${data.engine.version}`, data.engine?.adapter, data.engine?.renderer,
      data.config?.repeats && `${data.config.repeats} rep. × ${data.config.frames} quadros`, frame && `${frame.instances} instâncias · ${frame.clip}`].filter(Boolean),
    tables, images: entries.flatMap(x => {
      const capture = x.captures?.contactSheet;
      return capture?.startsWith('captures/') ? [picture(`${path}/captures`, basename(capture), x.name)].filter(Boolean) : [];
    }), links: [artifact(`${path}/engine-report.json`, 'Laudo bruto e metodologia')],
    notes: ['Tempo de quadro inclui CPU e driver; não é tempo isolado da GPU. Δ texturas usa o contador global menos o baseline.'] };
}

function generationReport(run, data) {
  const path = `benchmark/${run}`;
  return { id: run, title: providerTitles[run] ?? labelFor(run),
    tables: [rows(['Provedor', 'Tarefa', 'Modelo solicitado', 'Gerados / tentativas', 'Aprovados / avaliados', 'Mediana (s)', 'Custo / aprovado'], (data.cases ?? []).map(x => [
      x.provider, x.task, x.requestedModel, `${x.generated}/${x.attempts}`, x.reviewed ? `${x.accepted}/${x.reviewed}` : null,
      scaled(x.medianWallMs, 1000, 4), x.generationCostPerAccepted ? `${x.generationCostPerAccepted.currency} ${number(x.generationCostPerAccepted.amount, 4)}` : null,
    ]))], images: [], links: [artifact(`${path}/summary.json`, 'Resumo bruto'), artifact(`${path}/run.json`, 'Proveniência e execuções')],
    notes: ['Receita já autorada não é inferência. Saída válida não é aprovação artística; células vazias não significam zero.'] };
}

function crowdReport(run, data, models) {
  const base = `benchmark/${run}`;
  const settings = data.settings ?? {};
  const scenarios = data.scenarios ?? [];
  const tables = [rows(['Bípedes', 'LOD', 'FPS', 'Δ FPS (%)', 'Quadro p50 (ms)', 'Quadro p95 (ms)', 'Primitivas visíveis (média)', 'Redução de primitivas (%)', 'Draw calls'],
    scenarios.flatMap(s => (s.modes ?? []).map(mode => [
      s.count, mode.id === 'off' ? 'Desligado' : `${mode.thresholdPixels} px`, number(mode.fps, 1), number(mode.fpsGainPercent, 1),
      number(mode.frameMsMedian, 2), number(mode.frameMsP95, 2), number(mode.visiblePrimitives, 0), number(mode.primitiveReductionPercent, 1), mode.drawCalls,
    ])))];
  const paired = scenarios.flatMap(({ count, modes = [] }) => modes.flatMap(mode => {
    const gain = mode.pairedFpsGainPercent;
    return mode.id !== 'off' && gain?.percentByRound?.length ?
      [[count, `${mode.thresholdPixels} px`, number(gain.min, 1), number(gain.max, 1), gain.fasterRounds, gain.percentByRound.length]] : [];
  }));
  if (paired.length) tables.push(rows(['Bípedes', 'LOD', 'Pior Δ FPS (%)', 'Melhor Δ FPS (%)', 'Rodadas com ganho', 'Rodadas pareadas'], paired, 'Variação em relação ao LOD desligado na mesma rodada'));
  const largest = scenarios.reduce((best, scenario) => !best || scenario.count > best.count ? scenario : best, null);
  const images = (largest?.modes ?? []).flatMap(({ id, capture, thresholdPixels }) =>
    capture === `captures/${largest.count}-${id}.png` ?
      [picture(`${base}/captures`, basename(capture), `${largest.count} bípedes · LOD ${id === 'off' ? 'desligado' : `${thresholdPixels} px`}`)].filter(Boolean) : []);
  return { id: `${run}-crowd`, title: 'FPS com multidão animada · LOD desligado, 1 px e 4 px', status: data.status === 'verified' ? 'pass' : 'warn',
    meta: [settings.godotVersion && `Godot ${settings.godotVersion}`, data.hardware?.adapter, settings.renderer,
      settings.viewportPx?.join('×'), settings.animation?.clip && `Clip ${settings.animation.clip}`,
      settings.repeats && `${settings.repeats} rodadas × ${settings.sampleFramesPerRun} quadros por modo`].filter(Boolean),
    tables, models, images, links: [artifact(`${base}/crowd-lod-report.json`, 'Laudo bruto, repetições e metodologia')],
    notes: ['Mesma multidão, câmera e sequência de poses em cada modo. FPS é quadros por segundo de tempo decorrido, sem VSync; não é o tempo isolado da GPU.',
      'O 3D interativo mostra o GLB de origem, não a seleção de LOD nativa do Godot.'] };
}

function lodReport(run, name, report) {
  const base = `benchmark/${run}/evidence/${name}`;
  const threshold = report.camera?.meshLodThresholdPixels;
  return { id: `${run}-${name}-lod`, title: `LOD por distância · ${name}${threshold != null ? ` · ${number(threshold)} px` : ''}`, status: report.status === 'selected' ? 'pass' : 'warn',
    meta: [report.renderer?.version && `Godot ${report.renderer.version}`, report.renderer?.adapter,
      report.renderer?.method, report.animation?.clip && `Pose ${report.animation.clip} a ${number(report.animation.seconds, 3)} s`,
      report.sourceSha256 && `GLB idêntico · ${report.sourceSha256.slice(0, 12)}`].filter(Boolean),
    tables: [rows(['Posição', 'Distância (m)', 'Altura aprox. (px)', 'Primitivas sem LOD', 'Primitivas com LOD', 'Diferença', 'Draw calls', 'Quadro sem LOD p50 (ms)', 'Quadro com LOD p50 (ms)'], (report.samples ?? []).map(s => [
      { near: 'Perto', mid: 'Médio', far: 'Longe', 'near-return': 'Retorno' }[s.label] ?? s.label, number(s.distance), number(s.projectedBoundsPx?.[1], 1),
      s.disabled?.visiblePrimitives, s.enabled?.visiblePrimitives, s.primitivesSaved, s.enabled?.drawCalls,
      number(s.disabled?.frameIntervalMsP50, 3), number(s.enabled?.frameIntervalMsP50, 3),
    ]))], images: ['near', 'mid', 'far'].flatMap((step, i) => [['disabled', 'Sem LOD'], ['enabled', 'Com LOD']].map(([key, label]) =>
      picture(base, `${key}-${step}.png`, `${['Perto', 'Médio', 'Longe'][i]} · ${label}`))), links: [artifact(`${base}/lod.json`, 'Laudo com níveis por superfície')],
    notes: [report.status === 'no_selection' && 'Godot gerou níveis, mas não selecionou nenhum nível simplificado no intervalo ensaiado.',
      report.status === 'no_lod' && 'O importador não gerou níveis alternativos para esta malha.',
      'Mesma câmera nas duas variantes de cada linha. A seleção usa tamanho projetado, não raios fixos. Tempos de quadro são indicativos, com poucos quadros por posição.'].filter(Boolean) };
}

function textureReport(run, name, data, lossless, vram) {
  const base = `benchmark/${run}/evidence/textures`;
  const allocation = data.allocation;
  const byTexture = new Map();
  for (const { material } of Object.values(lossless.surfaces ?? {})) {
    for (const [role, index] of Object.entries(material?.bindings ?? {})) {
      if (!byTexture.has(index)) byTexture.set(index, new Set());
      byTexture.get(index).add(({ albedo: 'Albedo', metallic: 'Metálico', roughness: 'Rugosidade', normal: 'Normal',
        ambientOcclusion: 'Oclusão', emission: 'Emissão' })[role] ?? role);
    }
  }
  const tables = [
    rows(['Métrica', 'Lossless', 'VRAM'], [
      ['∆ texturas no Godot (MiB)', scaled(allocation?.losslessAssetDelta?.textureBytes, mib, 3), scaled(allocation?.vramAssetDelta?.textureBytes, mib, 3)],
      ['∆ vídeo no Godot (MiB)', scaled(allocation?.losslessAssetDelta?.videoBytes, mib, 3), scaled(allocation?.vramAssetDelta?.videoBytes, mib, 3)],
      ['Cache importado .ctex (KiB)', scaled(data.importedTextureArtifactBytes?.lossless, 1024, 1), scaled(data.importedTextureArtifactBytes?.vram, 1024, 1)],
      ['Imagens na leitura (MiB)', scaled(data.readbackImageBytes?.lossless, mib, 3), scaled(data.readbackImageBytes?.vram, mib, 3)],
      ['PSNR da captura vs. referência (dB)', null, number(data.pixels?.psnrDb)],
    ]),
    rows(['Mapa', 'Dimensões', 'Níveis mip', 'Formato lossless', 'Formato VRAM'], (lossless.textures ?? []).map((x, i) => [
      byTexture.has(x.id) ? [...byTexture.get(x.id)].join(' / ') : `Mapa ${i + 1}`,
      x.size?.join('×'), x.mipLevelsIncludingBase, x.format?.replace('FORMAT_', ''), vram.textures?.[i]?.desktopFormat,
    ])),
  ];
  return { id: `${run}-texture`, title: `Texturas GPU · ${name ?? 'asset'} · ${labelFor(run)}`, status: data.materialCoefficientsAndChannelKeysMatch ? 'pass' : 'warn',
    meta: [data.engine?.version, data.engine?.adapter, data.engine?.renderingMethod].filter(Boolean),
    tables, images: [picture(base, 'lossless.png', 'Lossless · sem blocos GPU'), picture(base, 'vram.png', 'VRAM · compressão GPU')],
    links: [artifact(`${base}/comparison.json`, 'Comparação bruta'), artifact(`${base}/lossless.json`, 'Lossless (inventário)'), artifact(`${base}/vram.json`, 'VRAM (inventário)')],
    notes: ['Mesma resolução, mipmaps e vínculos PBR. O GLB de origem não é reescrito. Contadores são da engine; tamanho .ctex não é tamanho do jogo.',
      data.pixels?.meanAbsoluteError != null && `Erro médio de ${number(data.pixels.meanAbsoluteError)} / 255 por canal na área visível. BC1 é uma compressão com perdas.`].filter(Boolean) };
}

function gameplayReport(group, run, data) {
  const path = `${group}/${run}/captures`;
  if (group === 'locomotion') {
    return { id: `locomotion-${run}`, title: `Locomoção 3D · ${labelFor(run)}`, status: data.passed ? 'pass' : 'warn',
      meta: [data.godot_version, data.terrain ? 'Terreno irregular' : 'Pista plana'], tables: [rows(['Clip', 'Rig', 'IK', 'Raiz (m)', 'Deriva do apoio (mm/quadro)', 'Penetração da sola (mm)'],
        Object.entries(data.clips ?? {}).flatMap(([clip, entries]) => entries.map(x => [clip, x.asset, x.ik ? 'Sim' : 'Não', number(x.distance_m), scaled(x.max_contact_drift_m_per_frame, 0.001, 5), scaled(x.terrain?.max_penetration_m, 0.001, 5)])))],
      images: (data.terrain ? ['terrain-walk-ramp', 'terrain-walk-step', 'terrain-walk-descent'] : ['walk-contact', 'run-flight']).map(x => picture(path, `${x}.png`, labelFor(x))),
      links: [artifact(`${path}/visual-report.json`, 'Laudo de IK e root motion')] };
  }
  if (group === 'controller3d') {
    return { id: `controller3d-${run}`, title: `Controlador 3D · ${labelFor(run)}`, status: data.passed ? 'pass' : 'warn', meta: data.godot_version,
      tables: [rows(['Fase', 'Distância (m)', 'Descartado (m)', 'Ticks na parede', 'Resultado'], (data.phases ?? []).map(x => [x.name, number(x.distance_m), number(x.discarded_m), x.wall_ticks, x.passed ? 'Passou' : 'Falhou']))],
      images: (data.screenshots ?? []).map(file => picture(path, file, labelFor(basename(file, '.png')))).filter(Boolean), links: [artifact(`${path}/physics-report.json`, 'Laudo físico')] };
  }
  return { id: `playable2d-${run}`, title: `Kit 2D · ${labelFor(run)}`, status: data.passed ? 'pass' : 'warn', meta: data.godot_version,
    tables: [rows(['Verificação', 'Resultado'], Object.entries({ ...data.checks, ...data.objective?.checks }).map(([key, value]) => [key.replaceAll('_', ' '), value ? 'Passou' : 'Falhou']))],
    images: Object.entries(data.screenshots ?? {}).map(([name, x]) => picture(path, x.file, labelFor(name))).filter(Boolean), links: [artifact(`${path}/playable-report.json`, 'Laudo jogável')] };
}

export async function benchmarkCatalog(root) {
  const quality = { id: 'qualidade', title: 'Qualidade de assets por estilo', reports: [] };
  const lod = { id: 'lod-texturas', title: 'LOD e compressão GPU', reports: [] };
  const engine = { id: 'godot-render', title: 'Render e custo de cena no Godot', reports: [] };
  const generation = { id: 'geracao', title: 'Geração e provedores', reports: [] };
  const gameplay = { id: 'jogabilidade', title: 'Validação jogável e animação', reports: [] };
  const locate = path => benchmarkFile(root, path);
  const open = path => optional(root, path);
  for (const run of await folders(root, 'benchmark')) {
    const base = `benchmark/${run}`;
    const [qualityRun, profile, rendered, summary, crowd] = await Promise.all([
      qualityReports(run, locate, open),
      ...['godot-profile-report', 'engine-report', 'summary', 'crowd-lod-report'].map(name => open(`${base}/${name}.json`)),
    ]);
    quality.reports.push(...qualityRun);
    if (rendered) {
      const models = await modelLinks(root, (rendered.assets ?? []).filter(x => modelName.test(`${x.name}.glb`))
        .map(x => [`${base}/models/${x.name}.glb`, labelFor(x.name)]));
      engine.reports.push({ ...engineReport(run, rendered), models });
    }
    if (crowd) lod.reports.push(crowdReport(run, crowd, await modelLinks(root, [[`${base}/models/bipede.glb`, 'Bípede animado']])));
    if (summary?.cases) generation.reports.push(generationReport(run, summary));
    for (const item of profile?.benchmark?.lods ?? []) {
      const evidence = await optional(root, `${base}/${item.report}`);
      if (evidence) lod.reports.push({ ...lodReport(run, item.name, evidence), models: await modelLinks(root, [profileModel(base, item.name)].filter(Boolean)) });
    }
    if (profile?.benchmark?.textures) {
      const [comparison, lossless, vram] = await Promise.all(['comparison', 'lossless', 'vram'].map(name => optional(root, `${base}/evidence/textures/${name}.json`)));
      const name = profile.benchmark.textures.name;
      if (comparison && lossless && vram) lod.reports.push({ ...textureReport(run, name, comparison, lossless, vram),
        models: await modelLinks(root, [profileModel(base, name)].filter(Boolean)) });
    }
  }
  const rootFiles = await readdir(resolve(root, 'benchmark')).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const file of rootFiles.filter(name => name === 'comfy-resources-refined.json' || name.endsWith('.resources.json')).sort()) {
    const path = `benchmark/${file}`;
    const resources = await optional(root, path);
    if (!resources) continue;
    generation.reports.push({ id: `resources-${file}`, title: `ComfyUI · consumo amostrado · ${labelFor(file.replace(/\.(?:resources\.)?json$/, ''))}`,
      tables: [rows(['Contador', 'Antes (GiB)', 'Pico (GiB)'], [['RAM do host', scaled(resources.baseline?.ramUsedBytes, mib * 1024), scaled(resources.peaks?.ram?.peakBytes, mib * 1024)],
        ...(resources.peaks?.devices ?? []).map((x, i) => [x.name, scaled(resources.baseline?.devices?.[i]?.vramUsedBytes, mib * 1024), scaled(x.peakBytes, mib * 1024)])])],
      images: [], links: [artifact(path, 'Série de amostras')], notes: ['Contadores compartilhados do host e do dispositivo; não é consumo exclusivo do modelo.'] });
  }
  for (const [group, file] of [['locomotion', 'visual-report.json'], ['controller3d', 'physics-report.json'], ['playable2d', 'playable-report.json']]) {
    for (const run of await folders(root, group)) {
      const data = await optional(root, `${group}/${run}/captures/${file}`);
      if (data) gameplay.reports.push(gameplayReport(group, run, data));
    }
  }
  if (await benchmarkFile(root, 'refined-run/gallery-comparison.webp')) {
    gameplay.reports.push({ id: 'gallery-comparison', title: 'Galeria · comparação lado a lado', images: [
      artifact('refined-run/gallery-comparison.webp', 'Captura do Chromium: duas execuções do atlas'),
    ], tables: [], links: [] });
  }
  return { sections: [quality, lod, engine, generation, gameplay].filter(x => x.reports.length) };
}
