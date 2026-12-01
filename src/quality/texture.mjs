import { glbDocument } from './glb.mjs';
import { decodeImage } from './image.mjs';

const formats = new Map([['image/png', 'png'], ['image/jpeg', 'jpeg'], ['image/webp', 'webp'], ['image/avif', 'heif']]);
const alternates = ['KHR_texture_basisu', 'EXT_texture_webp', 'EXT_texture_avif', 'MSFT_texture_dds'];
const rgb = [0, 1, 2], rgba = [0, 1, 2, 3];
const core = [
  ['pbrMetallicRoughness', 'baseColorTexture', 'baseColor', rgb],
  ['pbrMetallicRoughness', 'metallicRoughnessTexture', 'metallicRoughness (G=roughness, B=metallic)', [1, 2]],
  [null, 'normalTexture', 'normal (RGB)', rgb],
  [null, 'occlusionTexture', 'occlusion (R)', [0]],
  [null, 'emissiveTexture', 'emissive', rgb],
];

function atIndex(values, index, label) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= values.length || !values[index]) {
    throw new Error(`${label} index ${index} does not exist.`);
  }
  return values[index];
}

function base64Bytes(data, label) {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 === 1 || (padding && data.length % 4 !== 0)) {
    throw new Error(`${label} has malformed base64.`);
  }
  return Buffer.from(data, 'base64');
}

function imageURI(uri, label) {
  const match = /^data:([^,;]+);base64,([\s\S]*)$/i.exec(uri);
  if (!match) return /^data:/i.test(uri) ? { detail: 'Unsupported image data URI encoding.' } : { detail: 'External image URI was not fetched.' };
  const mime = match[1].toLowerCase();
  if (!formats.has(mime)) return { detail: `No raster decoder for ${mime}.` };
  return { mime, buffer: base64Bytes(match[2], label) };
}

function materialSlots(json, images) {
  const materials = json.materials ?? [], textures = json.textures ?? [];
  const named = new Map();
  const slots = [];
  for (const { name } of materials) if (name) named.set(name, (named.get(name) ?? 0) + 1);
  for (const [index, material] of materials.entries()) {
    const { name, alphaMode = 'OPAQUE' } = material;
    const identity = name ? named.get(name) === 1 ? ['name', name] : null : ['index', index];
    const label = name ? `Material ${JSON.stringify(name)} (#${index})` : `Material #${index}`;
    const record = (info, role, channels, premultiply) => {
      if (!info || typeof info !== 'object') throw new Error(`${label} / ${role} must be a texture binding.`);
      const texture = atIndex(textures, info.index, 'Texture');
      const alternatives = [];
      const fallback = texture.source === undefined ? null : atIndex(images, texture.source, 'Image');
      if (fallback) fallback.roles.add(role);
      for (const key of alternates) {
        if (texture.extensions?.[key] === undefined) continue;
        const alternate = atIndex(images, texture.extensions[key]?.source, 'Alternate image');
        if (!alternatives.includes(alternate)) alternatives.push(alternate);
        alternate.roles.add(role);
      }
      if (!alternatives.length && !fallback) throw new Error(`${label} / ${role} has no image source.`);
      slots.push({ key: identity && JSON.stringify([identity, role]), label: `${label} / ${role}`, channels,
        premultiply, image: alternatives.length <= 1 ? alternatives[0] ?? fallback : null });
    };
    for (const [owner, field, role, channels] of core) {
      const info = (owner ? material[owner] : material)?.[field];
      if (info === undefined) continue;
      const alpha = field === 'baseColorTexture' && (alphaMode === 'MASK' || alphaMode === 'BLEND');
      record(info, role, alpha ? rgba : channels, alpha);
    }
    for (const [extension, values] of Object.entries(material.extensions ?? {})) {
      if (!extension.startsWith('KHR_materials_')) continue;
      for (const [field, info] of Object.entries(values)) {
        if (field.endsWith('Texture')) record(info, `${extension}.${field}`, null, false);
      }
    }
  }
  return slots;
}

async function textureSource(buffer, retainPixels) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('Expected image or GLB bytes as a Buffer.');
  if (buffer.toString('ascii', 0, 4) !== 'glTF') {
    const pixels = await decodeImage(buffer);
    const image = { label: 'Image', roles: new Set(), bytes: buffer.length, width: pixels.width, height: pixels.height,
      pixels: retainPixels ? pixels : undefined };
    return { type: 'raster', images: [image], slots: [{ key: 'raster', label: image.label, channels: rgba, premultiply: true, image }] };
  }
  const { json, view } = glbDocument(buffer);
  const images = (json.images ?? []).map((doc, i) => ({ label: `Image #${i}`, roles: new Set(), doc }));
  const slots = materialSlots(json, images);
  const comparable = retainPixels ? new Set(slots.filter(slot => slot.key && slot.channels).map(slot => slot.image)) : null;
  const inlineBuffers = new Map();
  for (const image of images) {
    const { doc, label } = image;
    if (doc.uri !== undefined && doc.bufferView !== undefined) throw new Error(`${label} has both a URI and a buffer view.`);
    let payload;
    if (doc.uri !== undefined) {
      if (typeof doc.uri !== 'string' || !doc.uri) throw new Error(`${label} has an invalid image URI.`);
      payload = imageURI(doc.uri, label);
    } else {
      if (doc.bufferView === undefined || typeof doc.mimeType !== 'string') throw new Error(`${label} requires an image URI or a buffer view with MIME type.`);
      const descriptor = atIndex(json.bufferViews ?? [], doc.bufferView, 'Image buffer view');
      const storage = json.buffers[descriptor.buffer];
      const { mimeType: mime } = doc;
      if (storage.uri === undefined) {
        const bytes = view(doc.bufferView);
        image.bytes = bytes.length;
        payload = formats.has(mime) ? { buffer: bytes, mime } : { detail: `No raster decoder for ${mime}.` };
      } else {
        const match = /^data:[^,;]*;base64,([\s\S]*)$/i.exec(storage.uri);
        if (!match) payload = { detail: 'Image buffer is external or uses an unsupported data URI.' };
        else if (!formats.has(mime)) payload = { detail: `No raster decoder for ${mime}.` };
        else {
          let bytes = inlineBuffers.get(descriptor.buffer);
          if (!bytes) {
            bytes = base64Bytes(match[1], `Buffer #${descriptor.buffer}`);
            if (bytes.length !== storage.byteLength) throw new Error(`Buffer #${descriptor.buffer} byte length mismatch.`);
            inlineBuffers.set(descriptor.buffer, bytes);
          }
          const start = descriptor.byteOffset ?? 0;
          payload = { buffer: bytes.subarray(start, start + descriptor.byteLength), mime };
        }
      }
    }
    if (payload.buffer) {
      image.bytes = payload.buffer.length;
      const pixels = await decodeImage(payload.buffer, { dataMap: true });
      if (pixels.format !== formats.get(payload.mime)) throw new Error(`${label} bytes do not match its declared ${payload.mime} MIME type.`);
      image.width = pixels.width;
      image.height = pixels.height;
      if (comparable?.has(image)) image.pixels = pixels;
    } else image.detail = payload.detail;
  }
  return { type: 'glb', images, slots };
}

function channel(data, offset, c, premultiply) {
  const value = data[offset + c];
  return premultiply ? value * (c === 3 ? 255 : data[offset + 3]) : value;
}

function* referenceRows(reference, w, h, channels, premultiply, transpose) {
  const rw = transpose ? reference.height : reference.width;
  const rh = transpose ? reference.width : reference.height;
  const { length } = channels;
  const cached = new Float64Array(w * length), row = new Float64Array(w * length);
  let cachedY = -1;
  for (let y = 0; y < h; y++) {
    row.fill(0);
    const y0 = y * rh, y1 = y0 + rh;
    for (let sy = Math.floor(y0 / h); sy * h < y1; sy++) {
      if (sy !== cachedY) {
        cachedY = sy;
        cached.fill(0);
        for (let x = 0; x < w; x++) {
          const x0 = x * rw, x1 = x0 + rw;
          for (let sx = Math.floor(x0 / w); sx * w < x1; sx++) {
            const overlap = Math.min(x1, (sx + 1) * w) - Math.max(x0, sx * w);
            const from = (transpose ? sx * rh + sy : sy * rw + sx) * 4;
            for (let i = 0; i < length; i++) cached[x * length + i] += overlap * channel(reference.data, from, channels[i], premultiply);
          }
        }
      }
      const overlap = Math.min(y1, (sy + 1) * h) - Math.max(y0, sy * h);
      for (let i = 0; i < row.length; i++) row[i] += overlap * cached[i];
    }
    yield row;
  }
}

function decodedDifference(variant, reference, channels, premultiply) {
  const { width, height } = variant;
  const { width: rw, height: rh } = reference;
  const resized = width !== rw || height !== rh;
  // Filter along the cheaper axis first to bound work for anisotropic sizes.
  const transpose = resized && (height * rw < width * rh || (height * rw === width * rh && height < width));
  const w = transpose ? height : width, h = transpose ? width : height;
  const rows = resized ? referenceRows(reference, w, h, channels, premultiply, transpose) : null;
  const scale = premultiply ? 255 ** 2 : 255;
  let absolute = 0, square = 0, peak = 0;
  for (let y = 0; y < h; y++) {
    const row = rows?.next().value;
    for (let x = 0; x < w; x++) {
      const to = (transpose ? x * h + y : y * w + x) * 4;
      for (let i = 0; i < channels.length; i++) {
        const c = channels[i];
        const baseline = resized ? row[x * channels.length + i] / (rw * rh) : channel(reference.data, to, c, premultiply);
        const delta = Math.abs(channel(variant.data, to, c, premultiply) - baseline) / scale;
        absolute += delta;
        square += delta ** 2;
        peak = Math.max(peak, delta);
      }
    }
  }
  const count = w * h * channels.length;
  return { mae: absolute / count, rmse: Math.sqrt(square / count), peak, resized };
}

function compare(variant, baseline, options, { metric, check, notes }) {
  const refs = new Map(baseline.slots.filter(slot => slot.key).map(slot => [slot.key, slot]));
  const seen = new Set();
  let count = 0, unmeasured = 0, resizedCount = 0;
  for (const slot of variant.slots) {
    const ref = refs.get(slot.key);
    if (ref) seen.add(slot.key);
    const error = !slot.key ? 'Ambiguous material name.'
      : !ref ? 'No reference with the same material identity and texture role.'
      : !slot.channels ? 'No declared channel comparison for this extension role.'
      : !slot.image || !ref.image ? 'Multiple alternate image sources; active source is ambiguous.'
      : !slot.image.pixels || !ref.image.pixels ? 'At least one source is external or not decodable.'
      : slot.premultiply !== ref.premultiply ? 'Material alpha semantics differ.' : null;
    if (error) {
      check(`${slot.label} reference comparison`, 'unmeasured', error);
      unmeasured++;
      continue;
    }
    const { mae, rmse, peak, resized } = decodedDifference(slot.image.pixels, ref.image.pixels, slot.channels, slot.premultiply);
    count++;
    if (resized) resizedCount++;
    metric(`${slot.label} decoded MAE`, mae);
    metric(`${slot.label} decoded RMSE`, rmse);
    metric(`${slot.label} largest decoded channel error`, peak);
    if (resized) metric(`${slot.label} reference resampling`, `${ref.image.pixels.width}×${ref.image.pixels.height} → ${slot.image.pixels.width}×${slot.image.pixels.height}; normalized box area`);
    if (options.maxRmse !== undefined) {
      check(`${slot.label} decoded RMSE budget`, rmse <= options.maxRmse ? 'pass' : 'fail', `Measured ${rmse.toFixed(6)}; maximum ${options.maxRmse}.`);
    }
  }
  for (const slot of baseline.slots) {
    if (seen.has(slot.key)) continue;
    check(`${slot.label} reference coverage`, 'unmeasured', 'Reference slot has no unambiguous matching variant slot.');
    unmeasured++;
  }
  metric('Compared reference slots', count);
  if (!count || unmeasured) check('Complete decoded reference comparison', 'unmeasured', count ? 'Only the reported matching slots are comparable.' : 'No aligned comparable texture slots.');
  else check('Complete decoded reference comparison', 'pass', `${count} aligned decoded slot(s) measured.`);
  if (count) notes.push('Errors are normalized 8-bit channel errors, not perceptual scores. RGBA comparisons use premultiplied RGB and alpha; packed roles use their specified channels.');
  if (resizedCount) notes.push('Resampling averages the reference footprint in normalized image coordinates; it cannot measure details lost below the variant resolution.');
  if (variant.type === 'glb') notes.push('GLB comparison pairs unique material names (or indices for unnamed materials) and slot roles, not image indices.');
}

/** Inspect a raster or GLB Buffer; `reference` is another Buffer, and options may specify maxEdge (px) and maxRmse (0–1). */
export async function inspectTexture(buffer, { reference, options = {} } = {}) {
  if (options.maxEdge !== undefined && (!Number.isSafeInteger(options.maxEdge) || options.maxEdge < 1)) {
    throw new RangeError('maxEdge must be a positive integer.');
  }
  if (options.maxRmse !== undefined && (!Number.isFinite(options.maxRmse) || options.maxRmse < 0 || options.maxRmse > 1)) {
    throw new RangeError('maxRmse must be between 0 and 1.');
  }
  const variant = await textureSource(buffer, reference !== undefined);
  const { type, images } = variant;
  const metrics = [], checks = [], notes = [];
  const metric = (label, value, unit) => metrics.push({ label, value, ...(unit ? { unit } : {}) });
  const check = (label, status, detail) => checks.push({ label, status, detail });
  metric('Texture images', images.length);
  let largest = 0, count = 0;
  for (const image of images) {
    const { label, width, height, bytes } = image;
    if (type === 'glb') metric(`${label} material roles`, [...image.roles].join('; ') || null);
    metric(`${label} encoded bytes`, bytes ?? null, 'B');
    metric(`${label} width`, width ?? null, 'px');
    metric(`${label} height`, height ?? null, 'px');
    if (width === undefined) {
      check(`${label} decoded dimensions`, 'unmeasured', image.detail);
      if (options.maxEdge !== undefined) check(`${label} max edge budget`, 'unmeasured', image.detail);
      continue;
    }
    count++;
    const edge = Math.max(width, height);
    check(`${label} decoded dimensions`, 'pass', `${width}×${height} px.`);
    largest = Math.max(largest, edge);
    if (options.maxEdge !== undefined) check(`${label} max edge budget`, edge <= options.maxEdge ? 'pass' : 'fail', `Measured ${edge}px; maximum ${options.maxEdge}px.`);
  }
  metric('Decoded texture images', count);
  metric('Largest decoded edge', largest || null, 'px');
  if (!images.length) check('Texture presence', 'unmeasured', 'No images are declared; an untextured material can be intentional.');
  if (type === 'glb') notes.push('Decoded textures do not establish UV alignment, filtering, or mesh seams.');
  if (reference !== undefined) {
    const baseline = await textureSource(reference, true);
    if (type !== baseline.type) check('Complete decoded reference comparison', 'unmeasured', 'Use raster-to-raster or GLB-to-GLB comparison.');
    else compare(variant, baseline, options, { metric, check, notes });
  } else if (options.maxRmse !== undefined) check('Decoded RMSE budget', 'unmeasured', 'A reference image or GLB is required.');
  return { metrics, checks, notes };
}
