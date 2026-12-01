import { deflateSync } from 'node:zlib';

const MAX_CANVAS = 1024;
const MAX_FRAME = 512;
const MAX_ATLAS_EDGE = 4096;
const MAX_ATLAS_PIXELS = 8 * 1024 * 1024;
const MAX_PAINT_PIXELS = 48 * 1024 * 1024;
const MAX_FRAMES = 120;
const MAX_DURATION_MS = 120_000;
const MAX_TILES = 128;
const MAX_MAP_EDGE = 64;

const object = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
const array = (items, minItems, maxItems) => ({ type: 'array', items, minItems, maxItems });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const number = (minimum, maximum) => ({ type: 'number', minimum, maximum });
const choice = (...values) => ({ type: 'string', enum: values });
const id = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,47}(?![\\s\\S])', maxLength: 48 };
const fill = { type: 'string', pattern: '^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?(?![\\s\\S])', maxLength: 9 };
const coordinate = number(-4096, 4096);
const dimension = number(0.25, 4096);
const unit = number(0, 1);
const scale = number(0.05, 8);
const point = object({ x: coordinate, y: coordinate });
const pivot = {
  ...object({ x: number(0, MAX_CANVAS), y: number(0, MAX_CANVAS) }),
  description: 'Pivô em pixels do quadro, inclusive nas bordas. Padrão: centro do quadro; por camada: pivô do quadro.',
};
const box = { x: coordinate, y: coordinate, width: dimension, height: dimension };
const shape = {
  oneOf: [
    object({ type: choice('rect'), ...box, fill }),
    object({ type: choice('ellipse'), ...box, fill }),
    object({ type: choice('polygon'), points: array(point, 3, 24), fill }),
  ],
};
const shapes = array(shape, 1, 32);
const layers = array(object({ id, shapes, pivot, opacity: unit }, ['id', 'shapes']), 1, 32);
const regions = array(object({ id, ...box, action: id, layer: id }, ['id', 'x', 'y', 'width', 'height']), 0, 64);
const canvas = { width: integer(1, MAX_CANVAS), height: integer(1, MAX_CANVAS), layers, pivot };
const layout = object({ ...canvas, regions }, ['width', 'height', 'layers']);
const frameNumber = integer(0, MAX_FRAMES - 1);
const ease = {
  ...choice('linear', 'ease-in', 'ease-out', 'ease-in-out', 'step'),
  description: 'Curva do segmento que sai desta pose. Padrão: linear.',
};
const pose = object({
  frame: frameNumber, x: coordinate, y: coordinate, rotation: number(-1440, 1440),
  scaleX: scale, scaleY: scale, opacity: unit, ease,
}, ['frame']);
const spread = {
  ...object({ x: number(0, 32), y: number(0, 32) }),
  description: 'Deslocamento fixo sorteado pela seed entre -x e x, -y e y; preserva a trajetória da camada.',
};
const motion = object({
  ...canvas, width: integer(1, MAX_FRAME), height: integer(1, MAX_FRAME),
  columns: integer(1, 32), durations: array(integer(1, 10_000), 2, MAX_FRAMES),
  tracks: array(object({ layer: id, keys: array(pose, 1, MAX_FRAMES), spread }, ['layer', 'keys']), 1, 32),
  events: array(object({ frame: frameNumber, name: id }), 0, 128),
}, ['width', 'height', 'layers', 'columns', 'durations', 'tracks']);

export const visualSchemas = {
  sprite: object(canvas, ['width', 'height', 'layers']),
  animation2d: motion,
  vfx2d: motion,
  hud: layout,
  tiles: object({
    tileWidth: integer(1, 128), tileHeight: integer(1, 128), columns: integer(1, 32),
    mapWidth: integer(1, MAX_MAP_EDGE), mapHeight: integer(1, MAX_MAP_EDGE),
    tiles: array(object({ shapes }), 1, MAX_TILES),
    layers: array(object({
      id, opacity: unit,
      data: {
        ...array(integer(0, MAX_TILES), 1, MAX_MAP_EDGE * MAX_MAP_EDGE),
        description: 'IDs linha a linha: 0 para vazio, 1 para o primeiro tile, 2 para o segundo etc.',
      },
    }, ['id', 'data']), 1, 8),
  }),
  scene2d: layout,
};

function invalid(path, why) {
  throw new TypeError(`${path}: ${why}.`);
}

function validate(schema, value, path) {
  if (schema.oneOf) {
    const variant = schema.oneOf.find(({ properties }) => properties.type.enum[0] === value?.type);
    if (!variant) invalid(`${path}.type`, 'use rect, ellipse ou polygon');
    validate(variant, value, path);
    return;
  }
  switch (schema.type) {
    case 'object':
      if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(path, 'esperado um objeto');
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key)) invalid(`${path}.${key}`, 'campo obrigatório');
      }
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties, key)) invalid(`${path}.${key}`, 'campo desconhecido');
        validate(schema.properties[key], value[key], `${path}.${key}`);
      }
      break;
    case 'array':
      if (!Array.isArray(value)) invalid(path, 'esperada uma lista');
      if (value.length < schema.minItems || value.length > schema.maxItems) {
        invalid(path, `use de ${schema.minItems} a ${schema.maxItems} itens`);
      }
      for (let i = 0; i < value.length; i++) validate(schema.items, value[i], `${path}[${i}]`);
      break;
    case 'integer':
    case 'number':
      if (!Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value)) ||
          value < schema.minimum || value > schema.maximum) {
        invalid(path, `esperado ${schema.type === 'integer' ? 'um inteiro' : 'um número finito'} de ${schema.minimum} a ${schema.maximum}`);
      }
      break;
    case 'string':
      if (typeof value !== 'string') invalid(path, 'esperado um texto');
      if (schema.enum && !schema.enum.includes(value)) invalid(path, `use ${schema.enum.join(', ')}`);
      if (schema.maxLength !== undefined && (value.length > schema.maxLength || !new RegExp(schema.pattern).test(value))) {
        invalid(path, schema === fill ? 'use #RRGGBB ou #RRGGBBAA' : 'use um identificador ASCII de até 48 caracteres, começando com uma letra');
      }
      break;
  }
}

function uniqueIds(items, path) {
  const ids = new Set();
  for (const [i, { id }] of items.entries()) {
    if (ids.has(id)) invalid(`${path}[${i}].id`, 'identificador duplicado');
    ids.add(id);
  }
  return ids;
}

function checkPivot(pivot, width, height, path) {
  if (pivot && (pivot.x > width || pivot.y > height)) invalid(path, 'o pivô deve estar dentro do quadro ou na borda');
}

function checkShapes(groups, path, maxShapes) {
  let count = 0;
  for (const [i, { shapes }] of groups.entries()) {
    count += shapes.length;
    for (const [j, { points }] of shapes.entries()) {
      if (!points) continue;
      const first = points[0];
      const second = points.find(({ x, y }) => x !== first.x || y !== first.y);
      if (second && points.some(({ x, y }) => (x - first.x) * (second.y - first.y) !== (y - first.y) * (second.x - first.x))) continue;
      invalid(`${path}[${i}].shapes[${j}].points`, 'o polígono precisa de três pontos não colineares');
    }
  }
  if (count > maxShapes) invalid(path, `use no máximo ${maxShapes} formas no total`);
}

function checkCanvas(recipe) {
  const { width, height, layers, pivot, regions } = recipe;
  const layerIds = uniqueIds(layers, 'recipe.layers');
  checkPivot(pivot, width, height, 'recipe.pivot');
  for (const [i, layer] of layers.entries()) checkPivot(layer.pivot, width, height, `recipe.layers[${i}].pivot`);
  checkShapes(layers, 'recipe.layers', 256);
  if (regions) {
    uniqueIds(regions, 'recipe.regions');
    for (const [i, { x, y, width: w, height: h, layer }] of regions.entries()) {
      if (x < 0 || y < 0 || x + w > width || y + h > height) invalid(`recipe.regions[${i}]`, 'a região deve caber no quadro');
      if (layer !== undefined && !layerIds.has(layer)) invalid(`recipe.regions[${i}].layer`, 'camada não encontrada');
    }
  }
  return layerIds;
}

// Each PNG row starts with filter type 0. Atlas views share that same byte buffer.
function surface(width, height) {
  const stride = 4 * width + 1;
  return { width, height, stride, offset: 1, bytes: Buffer.alloc(stride * height) };
}

function view(image, x, y, width, height) {
  return { width, height, stride: image.stride, offset: image.offset + y * image.stride + x * 4, bytes: image.bytes };
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

function pngChunk(buffer, start, type, size) {
  const end = start + 8 + size;
  buffer.writeUInt32BE(size, start);
  buffer.write(type, start + 4, 4, 'ascii');
  let crc = 0xffffffff;
  for (let i = start + 4; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ buffer[i]) & 255];
  buffer.writeUInt32BE((crc ^ 0xffffffff) >>> 0, end);
  return end + 4;
}

function encodePng({ width, height, bytes }) {
  const data = deflateSync(bytes);
  const png = Buffer.allocUnsafe(57 + data.length);
  pngSignature.copy(png);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  png.set([8, 6, 0, 0, 0], 24); // 8-bit RGBA, no interlacing
  const idat = pngChunk(png, 8, 'IHDR', 13);
  data.copy(png, idat + 8);
  pngChunk(png, pngChunk(png, idat, 'IDAT', data.length), 'IEND', 0);
  return png;
}

function prepareShapes(shapes) {
  return shapes.map(({ fill, ...shape }) => {
    const color = Buffer.from(fill.length === 7 ? `${fill.slice(1)}ff` : fill.slice(1), 'hex');
    if (shape.type !== 'rect') return { ...shape, color };
    const { x, y, width, height } = shape;
    return { color, points: [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }] };
  });
}

function blend(bytes, i, r, g, b, alpha) {
  const behind = bytes[i + 3] * (255 - alpha) / 255;
  const a = alpha + behind;
  bytes[i] = Math.round((r * alpha + bytes[i] * behind) / a);
  bytes[i + 1] = Math.round((g * alpha + bytes[i + 1] * behind) / a);
  bytes[i + 2] = Math.round((b * alpha + bytes[i + 2] * behind) / a);
  bytes[i + 3] = Math.round(a);
}

function spend(work, pixels) {
  work.left -= pixels;
  if (work.left < 0) invalid('recipe', 'limite de composição excedido; reduza quadros, dimensões ou sobreposição de formas');
}

const edge = (value, limit) => Math.min(limit, Math.max(0, Math.ceil(value - 0.5)));

function span(target, y, left, right, color, work, bounds) {
  const x0 = edge(left, target.width);
  const x1 = edge(right, target.width);
  if (x0 >= x1) return;
  spend(work, x1 - x0);
  if (bounds) {
    bounds.left = Math.min(bounds.left, x0);
    bounds.right = Math.max(bounds.right, x1);
    bounds.top = Math.min(bounds.top, y);
    bounds.bottom = Math.max(bounds.bottom, y + 1);
  }
  const { bytes, stride, offset } = target;
  const row = offset + stride * y;
  const start = row + x0 * 4;
  const end = row + x1 * 4;
  if (color[3] === 255) bytes.fill(color, start, end);
  else for (let i = start; i < end; i += 4) blend(bytes, i, color[0], color[1], color[2], color[3]);
}

const identity = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const ascending = (a, b) => a - b;

function polygon(target, points, matrix, color, work, bounds) {
  const { a, b, c, d, e, f } = matrix;
  const vertices = matrix === identity ? points : points.map(({ x, y }) => ({ x: a * x + c * y + e, y: b * x + d * y + f }));
  let top = Infinity;
  let bottom = -Infinity;
  for (const { y } of vertices) {
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  const intersections = [];
  const end = edge(bottom, target.height);
  for (let y = edge(top, target.height); y < end; y++) {
    const cy = y + 0.5;
    intersections.length = 0;
    let prev = vertices[vertices.length - 1];
    for (const next of vertices) {
      if ((prev.y > cy) !== (next.y > cy)) {
        intersections.push(prev.x + (cy - prev.y) * (next.x - prev.x) / (next.y - prev.y));
      }
      prev = next;
    }
    intersections.sort(ascending);
    for (let i = 1; i < intersections.length; i += 2) span(target, y, intersections[i - 1], intersections[i], color, work, bounds);
  }
}

function ellipse(target, { x, y, width, height, color }, { a, b, c, d, e, f }, work, bounds) {
  const rx = width / 2;
  const ry = height / 2;
  const cx = a * (x + rx) + c * (y + ry) + e;
  const cy = b * (x + rx) + d * (y + ry) + f;
  // Horizontal slices of the transformed ellipse, not a polygon approximation.
  const uy = b * rx;
  const vy = d * ry;
  const yy = uy * uy + vy * vy;
  const heightRadius = Math.sqrt(yy);
  const widthRadius = (a * d - b * c) * rx * ry / heightRadius;
  const skew = (a * rx * uy + c * ry * vy) / yy;
  const end = edge(cy + heightRadius, target.height);
  for (let row = edge(cy - heightRadius, target.height); row < end; row++) {
    const dy = row + 0.5 - cy;
    const center = cx + skew * dy;
    const half = widthRadius * Math.sqrt(Math.max(0, 1 - dy * dy / yy));
    span(target, row, center - half, center + half, color, work, bounds);
  }
}

function paintShapes(target, shapes, matrix, work, bounds) {
  for (const shape of shapes) {
    if (!shape.color[3]) continue;
    if (shape.points) polygon(target, shape.points, matrix, shape.color, work, bounds);
    else ellipse(target, shape, matrix, work, bounds);
  }
}

function composite(target, layer, matrix, opacity, work) {
  if (opacity === 0) return;
  if (opacity === 1) {
    paintShapes(target, layer.shapes, matrix, work);
    return;
  }
  // Fade the flattened layer, so overlaps within it do not change the fade.
  const scratch = work.scratch ??= surface(target.width, target.height);
  const bounds = { left: target.width, right: 0, top: target.height, bottom: 0 };
  paintShapes(scratch, layer.shapes, matrix, work, bounds);
  if (bounds.left >= bounds.right) return;
  spend(work, (bounds.right - bounds.left) * (bounds.bottom - bounds.top));
  const source = scratch.bytes;
  for (let y = bounds.top; y < bounds.bottom; y++) {
    const rowStart = scratch.offset + y * scratch.stride;
    const rowEnd = rowStart + bounds.right * 4;
    let dest = target.offset + y * target.stride + bounds.left * 4;
    for (let i = rowStart + bounds.left * 4; i < rowEnd; i += 4, dest += 4) {
      const alpha = Math.round(source[i + 3] * opacity);
      if (alpha) blend(target.bytes, dest, source[i], source[i + 1], source[i + 2], alpha);
      source[i + 3] = 0;
    }
  }
}

function json(name, data) {
  return { name, bytes: Buffer.from(JSON.stringify(data)) };
}

function art(name, canvas, document) {
  return [{ name: `${name}.png`, bytes: encodePng(canvas) }, json(`${name}.json`, document)];
}

function atlasDimensions(frameWidth, frameHeight, columns, count) {
  if (columns > count) invalid('recipe.columns', 'o número de colunas não pode exceder o de quadros ou tiles');
  const width = columns * frameWidth;
  const height = Math.ceil(count / columns) * frameHeight;
  if (width > MAX_ATLAS_EDGE || height > MAX_ATLAS_EDGE || width * height > MAX_ATLAS_PIXELS) {
    invalid('recipe', `o atlas excede ${MAX_ATLAS_EDGE} pixels por lado ou ${MAX_ATLAS_PIXELS} pixels no total`);
  }
  return { width, height };
}

const rest = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 };
const poseChannels = Object.keys(rest);

function seededOffset(seed, layer, spread) {
  if (!spread) return null;
  const input = `${typeof seed}:${seed}:${layer}`;
  let n = 2166136261;
  for (let i = 0; i < input.length; i++) n = Math.imul(n ^ input.charCodeAt(i), 16777619);
  function sample() {
    n = (n + 0x6d2b79f5) | 0;
    let t = Math.imul(n ^ (n >>> 15), n | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x80000000 - 1;
  }
  return { x: sample() * spread.x, y: sample() * spread.y };
}

function compileTracks(tracks, layerIds, frames, seed) {
  const output = new Map();
  for (const [i, track] of tracks.entries()) {
    const path = `recipe.tracks[${i}]`;
    if (!layerIds.has(track.layer)) invalid(`${path}.layer`, 'camada não encontrada');
    if (output.has(track.layer)) invalid(`${path}.layer`, 'cada camada pode ter apenas uma trilha');
    let previous = rest;
    const keys = track.keys.map(({ frame, ease, ...channels }, j) => {
      if (frame >= frames.length || (j === 0 ? frame !== 0 : frame <= previous.frame)) {
        invalid(`${path}.keys[${j}].frame`, 'as poses devem iniciar no quadro 0 e citar quadros existentes em ordem crescente');
      }
      previous = { ...previous, ...channels, frame, ease, time: frames[frame].startMs };
      return previous;
    });
    output.set(track.layer, { keys, cursor: 0, offset: seededOffset(seed, track.layer, track.spread) });
  }
  return output;
}

function curve(t, ease) {
  switch (ease) {
    case 'step': return 0;
    case 'ease-in': return t * t * t;
    case 'ease-out': return 1 - (1 - t) ** 3;
    case 'ease-in-out': return t * t * (3 - 2 * t);
    default: return t;
  }
}

function samplePose(track, frame, time) {
  const { keys } = track;
  while (track.cursor + 1 < keys.length && keys[track.cursor + 1].frame <= frame) track.cursor++;
  const a = keys[track.cursor];
  const b = keys[track.cursor + 1];
  if (frame === a.frame || !b || a.ease === 'step') return a;
  const t = curve((time - a.time) / (b.time - a.time), a.ease);
  const result = {};
  for (const channel of poseChannels) result[channel] = a[channel] + (b[channel] - a[channel]) * t;
  return result;
}

function transform(pivot, pose, offset) {
  const x = pose.x + (offset?.x ?? 0);
  const y = pose.y + (offset?.y ?? 0);
  if (!pose.rotation && pose.scaleX === 1 && pose.scaleY === 1) return x || y ? { ...identity, e: x, f: y } : identity;
  const angle = pose.rotation * Math.PI / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const a = cos * pose.scaleX;
  const b = sin * pose.scaleX;
  const c = -sin * pose.scaleY;
  const d = cos * pose.scaleY;
  return { a, b, c, d, e: pivot.x + x - a * pivot.x - c * pivot.y, f: pivot.y + y - b * pivot.x - d * pivot.y };
}

function renderMotion(kind, recipe, pivot, layers, layerIds, seed, work) {
  const { width, height, columns, durations } = recipe;
  const dimensions = atlasDimensions(width, height, columns, durations.length);
  let totalDurationMs = 0;
  const frames = durations.map((durationMs, frame) => {
    const startMs = totalDurationMs;
    totalDurationMs += durationMs;
    return { frame, x: frame % columns * width, y: Math.floor(frame / columns) * height, width, height, startMs, durationMs };
  });
  if (totalDurationMs > MAX_DURATION_MS) invalid('recipe.durations', `a duração total não pode exceder ${MAX_DURATION_MS} ms`);
  const tracks = compileTracks(recipe.tracks, layerIds, frames, seed);
  const seen = new Set();
  const events = (recipe.events ?? []).map(({ frame, name }, i) => {
    const id = `${frame}:${name}`;
    if (frame >= frames.length) invalid(`recipe.events[${i}].frame`, 'quadro não encontrado');
    if (seen.has(id)) invalid(`recipe.events[${i}]`, 'evento duplicado no mesmo quadro');
    seen.add(id);
    return { frame, name, timeMs: frames[frame].startMs };
  }).sort((a, b) => a.frame - b.frame);

  const atlas = surface(dimensions.width, dimensions.height);
  for (const { x, y, frame, startMs } of frames) {
    const cell = view(atlas, x, y, width, height);
    for (const layer of layers) {
      const track = tracks.get(layer.id);
      const pose = track ? samplePose(track, frame, startMs) : rest;
      const opacity = layer.opacity * pose.opacity;
      if (opacity) composite(cell, layer, transform(layer.pivot, pose, track?.offset), opacity, work);
    }
  }
  return art('atlas', atlas, {
    kind, image: 'atlas.png', ...dimensions, frameWidth: width, frameHeight: height, columns,
    pivot, totalDurationMs, frames, events, seed, layers: recipe.layers, tracks: recipe.tracks,
  });
}

function renderTiles(recipe, work) {
  const { tiles, layers, columns, tileWidth, tileHeight, mapWidth, mapHeight } = recipe;
  const dimensions = atlasDimensions(tileWidth, tileHeight, columns, tiles.length);
  checkShapes(tiles, 'recipe.tiles', 512);
  uniqueIds(layers, 'recipe.layers');
  for (const [i, { data }] of layers.entries()) {
    const path = `recipe.layers[${i}].data`;
    if (data.length !== mapWidth * mapHeight) invalid(path, `esperadas ${mapWidth * mapHeight} células`);
    for (const [j, gid] of data.entries()) {
      if (gid > tiles.length) invalid(`${path}[${j}]`, 'tile não encontrado');
    }
  }
  const atlas = surface(dimensions.width, dimensions.height);
  for (const [i, tile] of tiles.entries()) {
    const cell = view(atlas, i % columns * tileWidth, Math.floor(i / columns) * tileHeight, tileWidth, tileHeight);
    paintShapes(cell, prepareShapes(tile.shapes), identity, work);
  }
  return [{ name: 'tileset.png', bytes: encodePng(atlas) }, json('map.json', {
    type: 'map', version: '1.10', tiledversion: '1.11.0', orientation: 'orthogonal', renderorder: 'right-down', infinite: false,
    width: mapWidth, height: mapHeight, tilewidth: tileWidth, tileheight: tileHeight,
    nextlayerid: layers.length + 1, nextobjectid: 1,
    layers: layers.map(({ id, data, opacity = 1 }, i) => ({
      id: i + 1, name: id, type: 'tilelayer', visible: true, opacity, x: 0, y: 0, width: mapWidth, height: mapHeight, data,
    })),
    tilesets: [{
      firstgid: 1, name: 'tileset', columns, margin: 0, spacing: 0, tilecount: columns * (dimensions.height / tileHeight),
      image: 'tileset.png', imagewidth: dimensions.width, imageheight: dimensions.height, tilewidth: tileWidth, tileheight: tileHeight,
    }],
  })];
}

export function renderVisual(kind, recipe, seed = 0) {
  if (typeof kind !== 'string' || !Object.hasOwn(visualSchemas, kind)) invalid('kind', 'tipo de ativo 2D desconhecido');
  if (!(Number.isSafeInteger(seed) || (typeof seed === 'string' && seed.length <= 128))) invalid('seed', 'use um inteiro seguro ou um texto de até 128 caracteres');
  validate(visualSchemas[kind], recipe, 'recipe');
  const work = { left: MAX_PAINT_PIXELS };
  if (kind === 'tiles') return renderTiles(recipe, work);
  const layerIds = checkCanvas(recipe);
  const { width, height, pivot = { x: width / 2, y: height / 2 } } = recipe;
  const layers = recipe.layers.map(layer => ({
    id: layer.id, pivot: layer.pivot ?? pivot, opacity: layer.opacity ?? 1, shapes: prepareShapes(layer.shapes),
  }));
  if (kind === 'animation2d' || kind === 'vfx2d') return renderMotion(kind, recipe, pivot, layers, layerIds, seed, work);
  const canvas = surface(width, height);
  for (const layer of layers) composite(canvas, layer, identity, layer.opacity, work);
  return art(kind, canvas, { kind, image: `${kind}.png`, ...recipe, pivot });
}
