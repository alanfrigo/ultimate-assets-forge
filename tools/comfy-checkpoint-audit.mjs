import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { prepare3d } from '../src/prepare3d.mjs';
import { glbDocument } from '../src/quality/glb.mjs';
import { decodeImage } from '../src/quality/image.mjs';
import { inspectSpatial } from '../src/quality/spatial.mjs';
import { witnessSlot } from './blender-mcp-witness.mjs';

const caseId = 'lanterna-realista';
const phases = ['draft', 'review-1', 'review-2'];
const root = fileURLToPath(new URL(`../out/benchmark/pipelines-3d/comfy-loop/${caseId}/`, import.meta.url));
const archive = fileURLToPath(new URL('../out/benchmark/pipelines-3d/comfy/prop/asset.glb', import.meta.url));
const briefFile = new URL('../examples/blender-mcp-pairs.json', import.meta.url);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const saveJson = (path, value) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
const metric = (data, label) => data.metrics.find(row => row.label === label)?.value ?? null;
const exists = path => stat(path).then(() => true, error => {
  if (error.code !== 'ENOENT') throw error;
  return false;
});
const blender = process.env.BLENDER ?? (process.platform === 'win32'
  ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Blender Foundation', 'Blender 5.3', 'blender.exe') : 'blender');
const statusOf = checks => checks.some(({ status }) => status === 'fail') ? 'fail' :
  checks.some(({ status }) => status === 'unmeasured') ? 'unmeasured' : 'pass';

// Hunyuan Paint exports a static prop as one identity mesh/material binding. Refuse to guess
// transforms, compare ambiguous UV bindings or rewrite shared/morphed positions from another format.
function propDocument(bytes) {
  const doc = glbDocument(bytes);
  const { json } = doc;
  const node = json.nodes?.[0], mesh = json.meshes?.[node?.mesh], primitive = mesh?.primitives?.[0];
  if (json.nodes?.length !== 1 || json.meshes?.length !== 1 || json.scenes?.length !== 1 ||
      !isDeepStrictEqual(json.scenes[json.scene ?? 0]?.nodes, [0]) || mesh?.primitives?.length !== 1 ||
      ['matrix', 'translation', 'rotation', 'scale', 'children', 'skin', 'extensions'].some(key => key in node) ||
      (primitive.mode ?? 4) !== 4 || primitive.targets !== undefined || primitive.extensions !== undefined ||
      json.animations?.length || json.skins?.length || !json.materials?.[primitive.material]) {
    throw new Error('Expected the single static, identity-node, triangle-mesh Hunyuan Paint prop profile.');
  }
  if (json.buffers.some(buffer => buffer.uri !== undefined) || json.images?.some(image => image.uri !== undefined)) {
    throw new Error('Paint profile requires embedded BIN buffers and image views.');
  }
  return { ...doc, primitive };
}

function normalize({ json, bin, view, primitive }, height) {
  const accessor = json.accessors[primitive.attributes.POSITION];
  if (accessor?.type !== 'VEC3' || accessor.componentType !== 5126 || accessor.sparse !== undefined || accessor.normalized) {
    throw new Error('Delivery normalization requires a dense float VEC3 POSITION accessor.');
  }
  const positions = view(accessor.bufferView), stride = json.bufferViews[accessor.bufferView].byteStride ?? 12;
  const start = accessor.byteOffset ?? 0;
  if (!Number.isSafeInteger(accessor.count) || accessor.count < 1 || stride < 12 || !Number.isSafeInteger(start) ||
      start < 0 || start + (accessor.count - 1) * stride + 12 > positions.length) {
    throw new Error('POSITION accessor exceeds its buffer view.');
  }
  const end = start + stride * accessor.count;
  function bounds() {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let offset = start; offset < end; offset += stride) {
      for (let axis = 0; axis < 3; axis++) {
        const value = positions.readFloatLE(offset + 4 * axis);
        if (!Number.isFinite(value)) throw new Error('Non-finite POSITION value.');
        if (value < min[axis]) min[axis] = value;
        if (value > max[axis]) max[axis] = value;
      }
    }
    return { min, max };
  }
  const { min, max } = bounds();
  const bottomCenter = [(min[0] + max[0]) / 2, min[1], (min[2] + max[2]) / 2];
  const uniformScale = height / (max[1] - min[1]);
  if (!Number.isFinite(uniformScale) || uniformScale <= 0) throw new Error('Cannot normalize a prop without a positive height.');
  for (let offset = start; offset < end; offset += stride) {
    for (let axis = 0; axis < 3; axis++) {
      const index = offset + 4 * axis;
      positions.writeFloatLE((positions.readFloatLE(index) - bottomCenter[axis]) * uniformScale, index);
    }
  }
  const normalized = bounds();
  Object.assign(accessor, normalized);
  const metadata = Buffer.from(JSON.stringify(json));
  const length = Math.ceil(metadata.length / 4) * 4;
  const bytes = Buffer.allocUnsafe(28 + length + bin.length);
  bytes.writeUInt32LE(0x46546c67, 0);
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(length, 12);
  bytes.writeUInt32LE(0x4e4f534a, 16);
  metadata.copy(bytes, 20);
  bytes.fill(0x20, 20 + metadata.length, 20 + length);
  bytes.writeUInt32LE(bin.length, 20 + length);
  bytes.writeUInt32LE(0x004e4942, 24 + length);
  bin.copy(bytes, 28 + length);
  return { bytes, bottomCenter, uniformScale, bounds: normalized };
}

async function materialInventory({ json, primitive, view }, decodeCache) {
  const { pbrMetallicRoughness: pbr = {}, extensions = {}, alphaMode = 'OPAQUE',
    alphaCutoff = 0.5, doubleSided = false, emissiveFactor = [0, 0, 0],
    normalTexture, occlusionTexture, emissiveTexture } = json.materials[primitive.material];
  const { baseColorFactor = [1, 1, 1, 1], metallicFactor = 1, roughnessFactor = 1,
    baseColorTexture, metallicRoughnessTexture } = pbr;
  const slots = { baseColorTexture, metallicRoughnessTexture, normalTexture, occlusionTexture, emissiveTexture };
  const extraFactors = {};
  for (const [extension, values] of Object.entries(extensions)) {
    const factors = extraFactors[extension] = {};
    for (const [field, value] of Object.entries(values)) {
      if (field.endsWith('Texture')) slots[`${extension}.${field}`] = value;
      else factors[field] = value;
    }
  }
  const maps = {};
  for (const [role, info] of Object.entries(slots)) {
    if (info === undefined) continue;
    const { index, texCoord = 0, ...parameters } = info;
    const texture = json.textures?.[index], image = json.images?.[texture?.source];
    const uv = parameters.extensions?.KHR_texture_transform?.texCoord ?? texCoord;
    if (primitive.attributes[`TEXCOORD_${uv}`] === undefined || !image || texture.extensions !== undefined) {
      throw new Error(`Cannot establish embedded image and UV binding for ${role}.`);
    }
    const data = view(image.bufferView), imageSha256 = sha(data);
    if (!decodeCache.has(imageSha256)) {
      const decoded = await decodeImage(data, { dataMap: true });
      decodeCache.set(imageSha256, { width: decoded.width, height: decoded.height, rgbaSha256: sha(decoded.data) });
    }
    const { magFilter = null, minFilter = null, wrapS = 10497, wrapT = 10497 } = json.samplers?.[texture.sampler] ?? {};
    if (role === 'normalTexture') parameters.scale ??= 1;
    if (role === 'occlusionTexture') parameters.strength ??= 1;
    maps[role] = { uv, mime: image.mimeType, bytes: data.length, imageSha256, ...decodeCache.get(imageSha256),
      parameters, sampler: { magFilter, minFilter, wrapS, wrapT } };
  }
  return { factors: { baseColorFactor, metallicFactor, roughnessFactor, doubleSided, alphaMode,
    ...(alphaMode === 'MASK' && { alphaCutoff }), emissiveFactor, extensions: extraFactors }, maps };
}

function measureMaterial(doc, decodeCache) {
  return materialInventory(doc, decodeCache).catch(error => ({ error: error.message }));
}

function compareMaterials(source, delivery) {
  if (source.error || delivery.error) {
    const errors = [source.error && `source: ${source.error}`, delivery.error && `delivery: ${delivery.error}`].filter(Boolean);
    return { status: 'fail', detail: `Could not verify the embedded PBR binding (${errors.join('; ')}).` };
  }
  const roles = new Set([...Object.keys(source.maps), ...Object.keys(delivery.maps)]);
  const maps = {};
  for (const role of roles) {
    const a = source.maps[role], b = delivery.maps[role];
    const encodedIdentical = !!a && !!b && a.mime === b.mime && a.imageSha256 === b.imageSha256;
    const rgbaIdentical = !!a && !!b && a.width === b.width && a.height === b.height && a.rgbaSha256 === b.rgbaSha256;
    const bindingIdentical = !!a && !!b && a.uv === b.uv && isDeepStrictEqual(a.parameters, b.parameters);
    const samplerIdentical = !!a && !!b && isDeepStrictEqual(a.sampler, b.sampler);
    // Match the prior Forge delivery proof: the exporter can add trilinear mip filtering.
    const mipFilteringOnly = !!a && !!b && a.sampler.minFilter === 9729 && b.sampler.minFilter === 9987 &&
      isDeepStrictEqual({ ...a.sampler, minFilter: 9987 }, b.sampler);
    maps[role] = { encodedIdentical, rgbaIdentical, bindingIdentical, samplerIdentical, mipFilteringOnly };
  }
  const factorsIdentical = isDeepStrictEqual(source.factors, delivery.factors);
  const required = ['baseColorTexture', 'metallicRoughnessTexture'].every(role => source.maps[role] && delivery.maps[role]);
  const preserved = factorsIdentical && required && Object.values(maps).every(map =>
    map.encodedIdentical && map.rgbaIdentical && map.bindingIdentical && (map.samplerIdentical || map.mipFilteringOnly));
  return { status: preserved ? 'pass' : 'fail', factorsIdentical, maps,
    detail: preserved ? 'Active base color and packed roughness (G) / metallic (B) maps are byte- and RGBA-identical. Material factors, UV roles and wrapping agree; the only allowed sampler delta is linear to trilinear minification.'
      : 'Missing required painted roles, or a change to map identity, UV binding, material factors or sampler beyond linear to trilinear minification.' };
}

async function preserve(path, bytes) {
  try { await writeFile(path, bytes, { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!(await readFile(path)).equals(bytes)) throw new Error(`Existing immutable artifact differs: ${path}`);
  }
}

async function loadReceipt(path, phase, sourceSha256, bytes) {
  if (!path) return null;
  const payload = await readFile(path);
  const receipt = JSON.parse(payload);
  const binding = receipt.sources?.['painted.glb'];
  if (receipt.stage !== phase || binding?.sha256 !== sourceSha256 || binding.bytes !== bytes) {
    throw new Error('Author receipt stage or painted source hash/size does not match the supplied GLB.');
  }
  const basedOnSourceSha256 = receipt.predecessor?.paintedGlb?.sha256;
  if (basedOnSourceSha256 !== undefined && !/^[0-9a-f]{64}$/.test(basedOnSourceSha256)) {
    throw new Error('Author receipt predecessor has an invalid painted GLB hash.');
  }
  const referenceBinding = receipt.sources?.['reference.png'];
  const reference = referenceBinding && await readFile(join(dirname(path), 'reference.png')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (reference && (referenceBinding.sha256 !== sha(reference) || referenceBinding.bytes !== reference.length)) {
    throw new Error('Adjacent reference.png does not match the author receipt.');
  }
  const times = Object.values(receipt.jobs ?? {}).map(job => job.wallSeconds);
  const validTime = time => Number.isFinite(time) && time >= 0;
  const wallSeconds = validTime(receipt.wallSeconds) ? receipt.wallSeconds :
    times.length && times.every(validTime) ? Math.round(times.reduce((sum, time) => sum + time, 0) * 1000) / 1000 : undefined;
  return { payload, reference, evidence: {
    file: 'receipt.json', origin: relative(process.cwd(), resolve(path)), sha256: sha(payload), kind: receipt.kind,
    status: receipt.status, wallSeconds, sources: receipt.sources, predecessor: receipt.predecessor, basedOnSourceSha256,
  } };
}

async function audit(phase, input, receiptPath) {
  const { cases } = JSON.parse(await readFile(briefFile));
  const plan = cases.find(row => row.id === caseId);
  const directory = join(root, phase);
  const sourcePath = join(directory, 'source.glb');
  const inputBytes = await readFile(input), sourceSha256 = sha(inputBytes);
  if (phase === 'draft' && sha(await readFile(archive)) !== sourceSha256) {
    throw new Error('Draft must be an exact copy of the historical Comfy painted asset, not the reconstruction.');
  }
  const author = await loadReceipt(receiptPath, phase, sourceSha256, inputBytes.length);
  const receipt = author?.evidence;
  await mkdir(directory, { recursive: true });
  if (await exists(join(directory, 'run.json'))) throw new Error(`${phase} already has a finalized run.`);
  await Promise.all([
    preserve(sourcePath, inputBytes),
    author && preserve(join(directory, 'receipt.json'), author.payload),
    author?.reference && preserve(join(directory, 'reference.png'), author.reference),
  ]);
  const work = await mkdtemp(join(directory, '.audit-'));
  const provenance = phase === 'draft' ? 'Historical painted Comfy baseline, byte-for-byte; no new inference.' :
    'Comfy painted checkpoint input; unchanged in source.glb.';
  const run = { schemaVersion: 1, caseId, repeat: 1, phase, status: 'fail', provider: 'comfy', sourceSha256,
    ...(receipt?.basedOnSourceSha256 && { basedOnSourceSha256: receipt.basedOnSourceSha256 }),
    ...(receipt?.wallSeconds !== undefined && { wallSeconds: receipt.wallSeconds }) };
  try {
    const raw = propDocument(inputBytes), spatial = inspectSpatial(inputBytes), decodeCache = new Map();
    const triangles = metric(spatial, 'Active scene triangles (ordinary nodes)');
    if (!triangles) throw new Error('No measurable source triangles.');
    const source = { file: 'source.glb', kind: 'painted provider output, before game delivery', sha256: sourceSha256,
      bytes: inputBytes.length, triangles, spanInSourceUnits: Array.from('XYZ', axis => metric(spatial, `Active scene base-mesh span ${axis}`)),
      degenerateTriangles: metric(spatial, 'Geometrically degenerate faces'),
      boundaryEdges: metric(spatial, 'Exact-position boundary edges'),
      nonManifoldEdges: metric(spatial, 'Exact-position edges with >2 incident faces'),
      material: await measureMaterial(raw, decodeCache), ...(receipt && { receipt }) };
    let capped = raw, reduction = null;
    if (triangles > plan.triangles) {
      const output = join(work, 'capped.glb');
      const { report } = await prepare3d(sourcePath, { output, triangles: plan.triangles, maxDrift: 0.02,
        blender: process.env.FORGE_BLENDER ?? blender });
      if (report.input.sha256 !== sourceSha256) throw new Error('Forge prepared a different source snapshot.');
      reduction = report.geometry;
      capped = propDocument(await readFile(output));
    }
    const { bytes, ...normalization } = normalize(capped, plan.height);
    const material = await measureMaterial(propDocument(bytes), decodeCache);
    const comparison = compareMaterials(source.material, material);
    const assetSha256 = sha(bytes);
    await writeFile(join(work, 'asset.glb'), bytes);
    const witness = await witnessSlot(work, plan, undefined, { expectedSha256: assetSha256 });
    witness.caseId = caseId;
    witness.source = source;
    witness.delivery = { file: 'asset.glb', targetHeightMeters: plan.height, heightToleranceMeters: plan.heightTolerance,
      triangleCap: plan.triangles, normalizedFrom: reduction ? 'Forge DECIMATE_COLLAPSE (maximum bounds drift 0.02)' : 'source below triangle cap',
      normalization, reduction, material, comparison };
    witness.checks.push({ name: 'Painted PBR preserved from source', status: comparison.status, detail: comparison.detail });
    witness.status = statusOf(witness.checks);
    await saveJson(join(work, 'witness.json'), witness);
    for (const name of ['asset.glb', 'witness.json', ...(witness.reviewSha256 ? ['review.png'] : [])]) {
      await rename(join(work, name), join(directory, name));
    }
    Object.assign(run, { status: witness.status, assetSha256, detail: `${provenance} asset.glb is the separate CPU game-delivery derivative; this status is technical only. Visual approval requires review.` });
    await saveJson(join(work, 'run.json'), run);
    await rename(join(work, 'run.json'), join(directory, 'run.json'));
    console.log(`${phase}: ${run.status}; ${triangles} source → ${witness.triangles} delivery triangles, ${witness.height} m, maps ${comparison.status}, Godot ${witness.godot.status}.`);
  } catch (error) {
    run.detail = `${provenance} Delivery audit did not finalize: ${error.message}`;
    await saveJson(join(work, 'run.json'), run);
    await rename(join(work, 'run.json'), join(directory, 'run.json'));
    throw error;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

try {
  const { values } = parseArgs({ options: { phase: { type: 'string' }, input: { type: 'string' },
    receipt: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) console.log('node tools/comfy-checkpoint-audit.mjs --phase draft|review-1|review-2 --input GLB [--receipt JSON]');
  else {
    if (!phases.includes(values.phase) || !values.input) throw new Error('Supply --phase draft|review-1|review-2 and --input GLB.');
    await audit(values.phase, values.input, values.receipt);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
