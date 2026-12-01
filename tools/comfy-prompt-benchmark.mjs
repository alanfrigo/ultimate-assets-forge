import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { runComfy } from '../src/comfy.mjs';
import { prepare3d } from '../src/prepare3d.mjs';
import { enhanceAssetPrompt } from '../src/prompt-enhancement.mjs';
import { glbDocument } from '../src/quality/glb.mjs';

const endpoint = 'http://127.0.0.1:8190';
const local = path => fileURLToPath(new URL(`../${path}`, import.meta.url));
const publicRoot = local('out/benchmark/prompt-workflow/comfy');
const privateRoot = local('out/prepared/prompt-benchmark/comfy');
const sdxl = 'sd_xl_base_1.0.safetensors';
const biref = 'birefnet.safetensors';
const wan = 'wan2.2_fun_control_5B_bf16.safetensors';
const wanClip = 'umt5_xxl_fp8_e4m3fn_scaled.safetensors';
const wanVae = 'wan2.2_vae.safetensors';
const tripo = 'VAST-AI/TripoSG (fp16)';
const arms = ['simple', 'enhanced'];
const blender = process.env.FORGE_BLENDER || (process.platform === 'win32'
  ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Blender Foundation', 'Blender 5.3', 'blender.exe') : 'blender');
const tripoRoot = process.env.FORGE_TRIPOSG_DIR || (process.platform === 'win32' && process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, 'Comfy-Desktop', 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI', 'models', 'triposg', 'TripoSG') : null);
const tripoBundle = [
  'model_index.json', 'feature_extractor_dinov2/preprocessor_config.json', 'scheduler/scheduler_config.json',
  'transformer/config.json', 'transformer/diffusion_pytorch_model.safetensors',
  'image_encoder_dinov2/config.json', 'image_encoder_dinov2/model.safetensors',
  'vae/config.json', 'vae/diffusion_pytorch_model.safetensors',
];

// This order keeps native deliverables ahead of concept/motion witnesses; no GPU jobs overlap.
const formats = {
  sprite: { size: [1024, 1024], output: [64, 64], alpha: true, cue: 'Single centered game sprite, ample margin around all edges, neutral isolated background.', negative: 'duplicates, grid, border, cropped subject, scenery, ground shadow' },
  mesh: { size: [1024, 1024], alpha: true, cue: 'Single prop, fully visible in three-quarter view, isolated on a plain white background, no cast shadow.', negative: 'multiple subjects, views, cropping, scenery, pedestal, cast shadow' },
  hud: { size: [1536, 640], output: [144, 60], alpha: true, cue: 'One compact wide game HUD strip, transparent gameplay space, isolated on a uniform dark background.', detail: 'Arte do HUD; não contém metadados de controles, estados ou regiões.' },
  scene2d: { size: [1280, 768], output: [320, 192], cue: 'Wide 2D game scene composition, fixed side view.', detail: 'Arte plana de cena; não contém camadas separadas, colisões ou regiões de jogo.' },
  tiles: { size: [1024, 1024], output: [256, 256], cue: 'Straight top-down orthogonal game tileset concept sheet on a regular grid.', detail: 'Conceito visual de tiles; não contém células validadas, mapa Tiled ou prova de emendas.' },
  animation3d: { size: [1024, 1024], cue: 'Single isolated three-quarter 3D game asset concept render.', detail: 'Conceito estático de drone; não contém malha, hierarquia ou clip GLB.' },
  vfx3d: { size: [1024, 1024], cue: 'Single three-quarter concept render of a spatial game effect, neutral background.', detail: 'Conceito estático de efeito espacial; não contém malha ou animação GLB.' },
  scene3d: { size: [1216, 832], cue: 'Wide three-quarter game environment concept, all of the scene visible.', detail: 'Conceito visual da cena; não contém geometria modular, escala espacial ou caminho navegável em GLB.' },
  animation2d: { motion: true, cue: 'A single locked-off front view, one short game animation, fixed ground line and stable framing.' },
  vfx2d: { motion: true, cue: 'One short game effect on an isolated flat dark background, fixed camera, centered origin and generous margins.' },
  sfx: { audio: true },
  music: { audio: true },
};
const saveJson = (path, value) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const note = error => String(error?.message ?? error).slice(0, 1500);

async function api(path) {
  const response = await fetch(`${endpoint}${path}`, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`ComfyUI ${path}: HTTP ${response.status}`);
  return response.json();
}

function enumOptions(field) {
  return Array.isArray(field?.[0]) ? field[0] : field?.[0] === 'COMBO' ? field[1].options : undefined;
}

async function inventory(directory) {
  const [nodes, system] = await Promise.all([api('/object_info'), api('/system_stats')]);
  const loaderEnums = {};
  for (const [name, node] of Object.entries(nodes)) {
    if (node.api_node || !/loader|model\/loaders/i.test(`${name} ${node.category}`)) continue;
    const fields = {};
    for (const [key, field] of Object.entries({ ...node.input?.required, ...node.input?.optional })) {
      const options = enumOptions(field);
      if (Array.isArray(options)) fields[key] = options;
    }
    loaderEnums[name] = fields;
  }
  // The custom loader has no filename enum. A missing model_index would trigger an unauthorized download.
  async function localEvidence(relative) {
    if (!tripoRoot) return { relative, bytes: null };
    try {
      const file = await stat(join(tripoRoot, relative));
      return { relative, bytes: file.isFile() && file.size > 0 ? file.size : null };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { relative, bytes: null };
    }
  }
  const tripoFiles = await Promise.all(tripoBundle.map(localEvidence));
  await Promise.all([
    saveJson(join(directory, 'object-info.json'), nodes),
    saveJson(join(directory, 'runtime.json'), system),
    saveJson(join(directory, 'model-inventory.json'), { endpoint, loaderEnums, tripoRoot, tripoFiles }),
  ]);
  return { nodes, loaderEnums, tripoFiles };
}

const node = (class_type, inputs) => ({ class_type, inputs });
const output = (node, key, label, extension) => ({ node, key, label, extension });
const saveImage = (image, prefix) => node('SaveImage', { images: [image, 0], filename_prefix: prefix });

function graphFor(kind, prompt, style, seed, prefix) {
  const format = formats[kind];
  const text = `${prompt}\n\nStyle: ${style}. ${format.cue}`;
  if (format.audio) return null;
  if (format.motion) {
    const width = 320, height = 320, length = 33, fps = 16;
    const workflow = {
      1: node('UNETLoader', { unet_name: wan, weight_dtype: 'default' }),
      2: node('CLIPLoader', { clip_name: wanClip, type: 'wan', device: 'default' }),
      3: node('VAELoader', { vae_name: wanVae }),
      4: node('CLIPTextEncode', { clip: ['2', 0], text }),
      5: node('CLIPTextEncode', { clip: ['2', 0], text: 'camera movement, cuts, motion blur, captions, text, watermark' }),
      6: node('Wan22FunControlToVideo', { positive: ['4', 0], negative: ['5', 0], vae: ['3', 0], width, height, length, batch_size: 1 }),
      7: node('ModelSamplingSD3', { model: ['1', 0], shift: 8 }),
      8: node('KSampler', { model: ['7', 0], positive: ['6', 0], negative: ['6', 1], latent_image: ['6', 2], seed, steps: 20, cfg: 5, sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1 }),
      9: node('VAEDecode', { samples: ['8', 0], vae: ['3', 0] }),
      10: node('SaveAnimatedWEBP', { images: ['9', 0], filename_prefix: prefix, fps, lossless: true, quality: 88, method: 'fastest' }),
    };
    return { model: wan, normalized: { width, height, frames: length, fps },
      weights: [['UNETLoader', 'unet_name', wan], ['CLIPLoader', 'clip_name', wanClip], ['VAELoader', 'vae_name', wanVae]],
      workflow, outputs: [output('10', 'images', 'motion', 'webp')] };
  }
  const [width, height] = format.size;
  const negative = ['text, lettering, watermark', format.negative].filter(Boolean).join(', ');
  const workflow = {
    1: node('CheckpointLoaderSimple', { ckpt_name: sdxl }),
    2: node('CLIPTextEncodeSDXL', { clip: ['1', 1], width, height, crop_w: 0, crop_h: 0, target_width: width, target_height: height, text_g: text, text_l: text }),
    3: node('CLIPTextEncode', { clip: ['1', 1], text: negative }),
    4: node('EmptyLatentImage', { width, height, batch_size: 1 }),
    5: node('KSampler', { model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], seed, steps: 25, cfg: 7, sampler_name: 'dpmpp_2m', scheduler: 'karras', denoise: 1 }),
    6: node('VAEDecode', { samples: ['5', 0], vae: ['1', 2] }),
  };
  const weights = [['CheckpointLoaderSimple', 'ckpt_name', sdxl]];
  if (format.alpha) {
    workflow[7] = node('LoadBackgroundRemovalModel', { bg_removal_name: biref });
    workflow[8] = node('RemoveBackground', { bg_removal_model: ['7', 0], image: ['6', 0] });
    weights.push(['LoadBackgroundRemovalModel', 'bg_removal_name', biref]);
  }
  if (kind === 'mesh') {
    workflow[9] = saveImage('6', `${prefix}-reference`);
    workflow[10] = node('TripoSGLoaderROCm', { precision: 'fp16' });
    workflow[11] = node('TripoSGImageToMeshROCm', { model: ['10', 0], image: ['6', 0], mask: ['8', 0], steps: 18, guidance: 7, seed, octree_depth: 7, attention: 'pytorch', keep_loaded: false });
    workflow[12] = node('SaveGLB', { mesh: ['11', 0], filename_prefix: prefix });
    return { model: `${sdxl} → ${tripo}`, weights, workflow, outputs: [output('9', 'images', 'image', 'png'), output('12', '3d', 'mesh', 'glb')] };
  }
  let source = '6';
  if (format.alpha) {
    // RemoveBackground returns foreground; JoinImageWithAlpha expects the inverted Comfy image mask.
    workflow[9] = node('InvertMask', { mask: ['8', 0] });
    workflow[10] = node('JoinImageWithAlpha', { image: ['6', 0], alpha: ['9', 0] });
    source = '10';
  }
  if (format.output) {
    const [width, height] = format.output;
    workflow[11] = node('ImageScale', { image: [source, 0], upscale_method: kind === 'sprite' ? 'nearest-exact' : 'area', width, height, crop: 'disabled' });
    source = '11';
  }
  workflow[12] = saveImage(source, prefix);
  return { model: sdxl, weights, workflow, outputs: [output('12', 'images', 'image', 'png')] };
}

function unavailable(kind, graph, { nodes, loaderEnums, tripoFiles }) {
  if (!graph) return 'Os loaders locais não enumeram pesos de geração de áudio para este caso; nós de áudio sem pesos e serviços remotos não foram usados.';
  const missing = new Set();
  for (const { class_type: type } of Object.values(graph.workflow)) {
    if (!Object.hasOwn(nodes, type) || nodes[type].api_node) missing.add(type);
  }
  for (const [loader, field, name] of graph.weights) {
    if (!loaderEnums[loader]?.[field]?.includes(name)) missing.add(name);
  }
  if (kind === 'mesh') for (const file of tripoFiles) if (!file.bytes) missing.add(`TripoSG/${file.relative}`);
  return missing.size ? `Sem nó local ou peso verificado: ${[...missing].join(', ')}. Nenhum download foi solicitado.` : null;
}

async function waitIdle() {
  const deadline = Date.now() + 20_000;
  do {
    const { queue_running, queue_pending } = await api('/queue');
    if (!Array.isArray(queue_running) || !Array.isArray(queue_pending)) throw new Error('Resposta inválida de /queue.');
    if (!queue_running.length && !queue_pending.length) return;
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error('ComfyUI não está ocioso; nenhuma nova tentativa foi enfileirada.');
}

async function requireAbsent(path) {
  try { await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error(`A tentativa já foi registrada: ${path}`);
}

async function publish(stage, run, name, bytes) {
  await writeFile(join(stage, name), bytes, { flag: 'wx' });
  run.artifacts.push({ name, bytes: bytes.length, sha256: hash(bytes) });
}

async function exportOutput(receipt, stage, graph, run) {
  const { kind } = run;
  const format = formats[kind];
  if (format.motion) {
    const image = sharp(join(receipt, 'comfy.benchmark.motion.webp'), { animated: true });
    const { width, pageHeight, pages, delay } = await image.metadata();
    const { frames, fps } = graph.normalized;
    if (width !== graph.normalized.width || pageHeight !== graph.normalized.height || pages !== frames || delay?.length !== frames) {
      throw new Error(`WebP motion inesperado: ${width}×${pageHeight}, ${pages} quadros.`);
    }
    await publish(stage, run, 'reference.webp', await image.webp({ lossless: true, delay, loop: 0 }).toBuffer());
    run.status = 'reference-only';
    run.detail = `Referência em movimento (${frames} quadros, ${fps} fps); não é atlas jogável, não tem transparência nem pivô ou eventos de jogo.`;
    return;
  }
  // Re-encoding strips Comfy graph metadata and keeps exact provider bytes in the private receipt.
  const image = sharp(join(receipt, 'comfy.benchmark.image.png'));
  const { width, height, hasAlpha } = await image.metadata();
  if (width !== (format.output ?? format.size)[0] || height !== (format.output ?? format.size)[1]) {
    throw new Error(`Dimensão PNG inesperada: ${width}×${height}.`);
  }
  if (kind === 'sprite') {
    const { channels } = await image.stats();
    if (!hasAlpha || channels[3].min === 255 || channels[3].max === 0) throw new Error('O sprite não contém recorte alfa visível.');
    await publish(stage, run, 'image.png', await image.png().toBuffer());
    run.detail = `${width}×${height} RGBA; recorte BiRefNet e redução nearest-neighbor.`;
    run.status = 'ready';
    return;
  }
  await publish(stage, run, 'reference.png', await image.png().toBuffer());
  if (kind !== 'mesh') {
    run.detail = format.detail;
    run.status = 'reference-only';
    return;
  }
  const prepared = join(receipt, 'prepared.glb');
  const { report } = await prepare3d(join(receipt, 'comfy.benchmark.mesh.glb'), { output: prepared, triangles: 8000, blender });
  const bytes = await readFile(prepared);
  const { json } = glbDocument(bytes);
  let triangles = 0;
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives) {
    if ((primitive.mode ?? 4) !== 4) throw new Error('O GLB preparado não é triangular.');
    triangles += json.accessors[primitive.indices ?? primitive.attributes.POSITION].count / 3;
  }
  if (!Number.isInteger(triangles) || triangles < 1 || triangles > 8000 || json.animations?.length ||
      json.buffers.some(buffer => buffer.uri !== undefined)) throw new Error('O prop GLB não atende ao contrato estático autocontido de até 8000 triângulos.');
  await publish(stage, run, 'asset.glb', bytes);
  run.status = 'ready';
  run.detail = `GLB de geometria apenas (geometry only), ${triangles} triângulos depois de decimação Blender no CPU (${report.elapsedMs} ms); sem Paint ou materiais derivados. Latão e âmbar aparecem somente na referência SDXL, não no GLB.`;
}

async function attempt(item, arm, session, capabilities) {
  const { kind, style, seed } = item;
  const prompt = arm === 'simple' ? item.prompt : enhanceAssetPrompt(kind, item.prompt);
  const graph = graphFor(kind, prompt, style, seed, `forge/prompt-benchmark/${session}/${kind}`);
  const receipt = join(privateRoot, 'sessions', session, kind, arm);
  const stage = join(receipt, 'publish');
  const destination = join(publicRoot, kind, arm);
  const run = { schemaVersion: 1, provider: 'comfy', kind, arm, status: 'failed', prompt,
    requestedModel: graph?.model ?? 'áudio local (sem pesos instalados)', seed, elapsedMs: 0, artifacts: [] };
  const missing = unavailable(kind, graph, capabilities);
  await mkdir(stage, { recursive: true });
  const brief = { name: `benchmark-${kind}`, kind, prompt, style, seed };
  await saveJson(join(receipt, 'request.json'), { brief, endpoint, graph, unavailable: missing });
  let lastPrompt;
  if (missing) {
    run.status = 'unsupported';
    run.detail = missing;
  } else {
    await waitIdle();
    const start = performance.now();
    try {
      const { metadata } = await runComfy({ stages: [{ id: 'benchmark', workflow: graph.workflow, outputs: graph.outputs }] }, brief, {
        endpoint, timeoutMs: formats[kind].motion ? 480_000 : 240_000,
        onArtifact: ({ name, bytes }) => writeFile(join(receipt, name), bytes, { flag: 'wx' }),
        checkpoint: { save: async checkpoint => {
          if (checkpoint && checkpoint.promptId !== lastPrompt) {
            lastPrompt = checkpoint.promptId;
            await saveJson(join(receipt, `queue-${lastPrompt}.json`), checkpoint);
          }
        } },
      });
      run.actualModel = graph.model;
      await saveJson(join(receipt, 'job.json'), metadata);
      await exportOutput(receipt, stage, graph, run);
    } catch (error) {
      run.detail = note(error);
      await saveJson(join(receipt, 'failure.json'), { error: note(error), cause: error.cause ? note(error.cause) : undefined });
    }
    run.elapsedMs = Math.round(performance.now() - start);
    if (lastPrompt) {
      try { await saveJson(join(receipt, 'history.json'), await api(`/history/${lastPrompt}`)); }
      catch (error) { await saveJson(join(receipt, 'history-error.json'), { error: note(error) }); }
    }
  }
  await saveJson(join(stage, 'run.json'), run);
  await mkdir(dirname(destination), { recursive: true });
  await rename(stage, destination);
  console.log(`${kind}/${arm} ${run.status} ${run.elapsedMs} ms${run.detail ? ` — ${run.detail}` : ''}`);
}

async function main() {
  const specification = JSON.parse(await readFile(local('examples/prompt-benchmark.json'), 'utf8'));
  const kinds = Object.keys(formats);
  const cases = new Map(specification.cases.map(item => [item.kind, item]));
  if (specification.schemaVersion !== 1 || cases.size !== kinds.length || specification.cases.length !== kinds.length || kinds.some(kind => !cases.has(kind))) {
    throw new Error('A especificação deve conter exatamente uma entrada de cada categoria oficial.');
  }
  const requested = process.argv.slice(2);
  if (requested.some(kind => !cases.has(kind))) throw new Error('Use nomes de categorias do benchmark como argumentos ou nenhum para executar todas.');
  const selected = requested.length ? kinds.filter(kind => requested.includes(kind)) : kinds;
  await mkdir(privateRoot, { recursive: true });
  const lockPath = join(privateRoot, 'gpu.lock');
  const lock = await open(lockPath, 'wx');
  try {
    await lock.writeFile(`${process.pid}\n`);
    for (const kind of selected) for (const arm of arms) await requireAbsent(join(publicRoot, kind, arm));
    await waitIdle();
    const session = randomUUID();
    const sessionRoot = join(privateRoot, 'sessions', session);
    await mkdir(sessionRoot, { recursive: true });
    const capabilities = await inventory(sessionRoot);
    await saveJson(join(sessionRoot, 'specification.json'), specification);
    for (const kind of selected) for (const arm of arms) await attempt(cases.get(kind), arm, session, capabilities);
  } finally {
    await lock.close();
    await rm(lockPath);
  }
}

main().catch(error => { console.error(note(error)); process.exitCode = 1; });
