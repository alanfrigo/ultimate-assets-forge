import { createHash } from 'node:crypto';
import { boundsInside, decodeImage, imageStats, pixelDifference } from './image.mjs';

const kinds = new Set(['sprite', 'animation2d', 'vfx2d', 'hud', 'tiles', 'scene2d']);
const integer = value => Number.isSafeInteger(value) && value > 0;
const identifier = value => typeof value === 'string' && value.length > 0;
const pivotInside = (point, width, height) => point && Number.isFinite(point.x) && Number.isFinite(point.y) &&
  point.x >= 0 && point.y >= 0 && point.x <= width && point.y <= height;
const at = (image, x, y) => (y * image.width + x) * 4;
const difference = (image, a, b) => {
  let sum = 0;
  for (let y = 0; y < a.height; y++) {
    let i = at(image, a.x, a.y + y), j = at(image, b.x, b.y + y);
    for (let x = 0; x < a.width; x++, i += 4, j += 4) sum += pixelDifference(image.data, i, j);
  }
  return sum / (a.width * a.height);
};

function limit(value, key, low, high) {
  if (!Number.isFinite(value) || value < low || value > high) throw new RangeError(`${key} must be between ${low} and ${high}.`);
  return value;
}

function motion(image, meta, kind, options, { metric, check, notes }) {
  const { frames, frameWidth: w, frameHeight: h, columns, pivot, events } = meta;
  const count = Array.isArray(frames) ? frames.length : 0;
  if (!count) {
    check('Frame atlas', 'fail', 'No frame records.');
    return;
  }
  metric('Frames', count);
  const validGrid = integer(w) && integer(h) && integer(columns) && columns <= count &&
    image.width === w * columns && image.height === h * Math.ceil(count / columns);
  const rectsValid = validGrid && frames.every((frame, i) => frame?.frame === i &&
    boundsInside(frame, image.width, image.height) && frame.width === w && frame.height === h &&
    frame.x === i % columns * w && frame.y === Math.floor(i / columns) * h);
  check('Frame atlas', rectsValid ? 'pass' : 'fail', 'Indexed, disjoint Forge grid rectangles within the decoded image.');
  const layerPivots = Array.isArray(meta.layers) && meta.layers.every(layer => layer &&
    (!Object.hasOwn(layer, 'pivot') || pivotInside(layer.pivot, w, h)));
  check('Frame pivots', pivotInside(pivot, w, h) && layerPivots ? 'pass' : 'fail', 'Global and declared layer pivots in local frame coordinates; edges allowed.');

  let duration = 0, shortest = Infinity, longest = 0;
  const timing = frames.every(frame => {
    if (frame?.startMs !== duration || !integer(frame.durationMs) || !Number.isSafeInteger(duration + frame.durationMs)) return false;
    duration += frame.durationMs;
    shortest = Math.min(shortest, frame.durationMs);
    longest = Math.max(longest, frame.durationMs);
    return true;
  }) && duration === meta.totalDurationMs;
  check('Frame timing', timing ? 'pass' : 'fail', 'Positive integer durations, contiguous starts and matching total.');
  if (timing) {
    metric('Duration', duration, 'ms');
    metric('Shortest frame', shortest, 'ms');
    metric('Longest frame', longest, 'ms');
  }
  const byFrame = new Map();
  let lastEvent = -1;
  const eventValidity = Array.isArray(events) && events.every(event => {
    if (!event || !Number.isSafeInteger(event.frame) || event.frame < 0 || event.frame >= count ||
      !identifier(event.name) || event.frame < lastEvent || !frames[event.frame] ||
      event.timeMs !== frames[event.frame].startMs) return false;
    lastEvent = event.frame;
    const names = byFrame.get(event.frame) ?? new Set();
    if (names.has(event.name)) return false;
    names.add(event.name);
    byFrame.set(event.frame, names);
    return true;
  });
  if (Array.isArray(events)) metric('Events', events.length);
  check('Frame events', eventValidity && timing ? 'pass' : eventValidity ? 'unmeasured' : 'fail',
    'Unique names per frame, ordered by frame, with timestamps at the declared frame start.');
  if (!rectsValid) return;

  const hashes = new Set();
  let empty = 0, repeated = 0, maxChange = 0, maxRate = 0, lastVisible = -1;
  let peakMeanAlpha = 0, peakFrame = 0, finalMeanAlpha = 0;
  for (let i = 0; i < count; i++) {
    const frame = frames[i];
    const stats = imageStats(image, frame);
    if (!stats.visible) empty++;
    else lastVisible = i;
    if (stats.meanAlpha > peakMeanAlpha) {
      peakMeanAlpha = stats.meanAlpha;
      peakFrame = i;
    }
    finalMeanAlpha = stats.meanAlpha;
    const hash = createHash('sha256');
    for (let y = frame.y; y < frame.y + h; y++) {
      const start = at(image, frame.x, y);
      hash.update(image.data.subarray(start, start + w * 4));
    }
    hashes.add(hash.digest('hex'));
    if (i) {
      const delta = difference(image, frames[i - 1], frame);
      if (!delta) repeated++;
      maxChange = Math.max(maxChange, delta);
      if (timing) maxRate = Math.max(maxRate, delta * 1000 / frames[i - 1].durationMs);
    }
  }
  metric('Empty frames', empty);
  metric('Distinct frame RGBA buffers', hashes.size);
  metric('Visually identical adjacent frames', repeated);
  metric('Largest adjacent frame difference', count > 1 ? maxChange : null);
  metric('Peak frame difference per second', timing && count > 1 ? maxRate : null, '1/s');
  check('Visible frames', empty === count ? 'fail' : empty && options.requireVisibleFrames ? 'fail' : 'pass',
    `${count - empty}/${count} frames contain nonzero alpha; empty frames can be intentional.`);
  if (options.expectMotion) check('Measured atlas motion', maxChange > 0 ? 'pass' : 'fail',
    'At least two adjacent frames must differ in visible pixels; durations alone do not imply motion.');
  if (options.loop || options.maxLoopDifference !== undefined) {
    const delta = difference(image, frames.at(-1), frames[0]);
    metric('Last-to-first frame difference', delta);
    if (options.maxLoopDifference !== undefined) {
      const max = limit(options.maxLoopDifference, 'maxLoopDifference', 0, 1);
      check('Loop boundary difference budget', delta <= max ? 'pass' : 'fail', `Measured ${delta.toFixed(4)}; maximum ${max}.`);
    }
    notes.push('The wrap difference measures endpoint pixels, not intended poses or playback smoothness.');
  }
  if (kind === 'vfx2d') {
    metric('Peak frame mean alpha', peakMeanAlpha);
    metric('Peak opacity frame', peakMeanAlpha ? peakFrame : null);
    metric('Final frame mean alpha', finalMeanAlpha);
    metric('Final-to-peak mean alpha ratio', peakMeanAlpha ? finalMeanAlpha / peakMeanAlpha : null);
    metric('Peak-to-end duration', timing && peakMeanAlpha ? duration - frames[peakFrame].startMs : null, 'ms');
    metric('Trailing fully transparent time', timing && lastVisible >= 0 ? duration - (frames[lastVisible].startMs + frames[lastVisible].durationMs) : null, 'ms');
    notes.push('VFX intensity is mean frame alpha (coverage × opacity), not perceived brightness or additive-renderer energy.');
  }
}

function tileSeam(image, rect) {
  const { x, y, width, height } = rect;
  let horizontal = 0, vertical = 0;
  for (let row = y; row < y + height; row++) horizontal += pixelDifference(image.data, at(image, x, row), at(image, x + width - 1, row));
  for (let col = x; col < x + width; col++) vertical += pixelDifference(image.data, at(image, col, y), at(image, col, y + height - 1));
  return Math.max(horizontal / height, vertical / width);
}

function tileMap(image, meta, options, { metric, check, notes }) {
  const set = meta.tilesets?.[0];
  const { width, height, tilewidth: w, tileheight: h, layers } = meta;
  const grid = meta.orientation === 'orthogonal' && meta.infinite === false &&
    Array.isArray(meta.tilesets) && meta.tilesets.length === 1 && set &&
    integer(w) && integer(h) && integer(set.columns) && integer(set.tilecount) && set.firstgid === 1 &&
    set.tilewidth === w && set.tileheight === h && set.imagewidth === image.width && set.imageheight === image.height &&
    set.margin === 0 && set.spacing === 0 && set.columns * w === image.width && image.height % h === 0 &&
    set.tilecount === set.columns * (image.height / h);
  check('Tileset atlas lookup', grid ? 'pass' : 'fail', 'One packed orthogonal Forge tileset with matching decoded dimensions.');
  const layerIds = new Set(), used = new Set();
  let occupied = 0;
  const validLayers = integer(width) && integer(height) && Number.isSafeInteger(width * height) &&
    Array.isArray(layers) && layers.length > 0 && layers.every(layer => {
      if (!layer || layer.type !== 'tilelayer' || !integer(layer.id) || layerIds.has(layer.id) ||
        layer.width !== width || layer.height !== height || !Array.isArray(layer.data) || layer.data.length !== width * height) return false;
      layerIds.add(layer.id);
      return layer.data.every(gid => {
        if (!Number.isSafeInteger(gid) || gid < 0 || (grid && gid > set.tilecount)) return false;
        if (gid) {
          used.add(gid);
          occupied++;
        }
        return true;
      });
    });
  check('Tile layer IDs and cells', validLayers && grid ? 'pass' : validLayers ? 'unmeasured' : 'fail',
    'Unique layer IDs, matching cell counts and valid atlas GIDs; GID 0 denotes an empty cell.');
  if (grid) metric('Addressable atlas cells', set.tilecount);
  if (validLayers) {
    metric('Nonempty map cells', occupied);
    metric('Unique referenced tile IDs', used.size);
  }
  if (!grid || !validLayers) return;
  const rect = gid => ({ x: (gid - 1) % set.columns * w, y: Math.floor((gid - 1) / set.columns) * h, width: w, height: h });
  let empty = 0;
  for (const gid of used) if (!imageStats(image, rect(gid)).visible) empty++;
  metric('Referenced transparent tile cells', empty);
  if (empty) check('Referenced tile visibility', 'warn', 'Some referenced cells are fully transparent; Forge map metadata cannot distinguish atlas padding from an intentionally blank tile.');
  if (!options.seamlessTiles) return;
  const intended = options.seamlessTiles === true ? used : new Set(options.seamlessTiles);
  const max = limit(options.maxTileSeamDifference ?? 0, 'maxTileSeamDifference', 0, 1);
  let worst = 0, compared = 0, invalid = 0, failing = 0;
  for (const gid of intended) {
    if (!integer(gid) || gid > set.tilecount) {
      invalid++;
      continue;
    }
    const delta = tileSeam(image, rect(gid));
    if (delta > max) failing++;
    worst = Math.max(worst, delta);
    compared++;
  }
  metric('Repeat tile cells compared', compared);
  metric('Worst intended tile edge difference', compared ? worst : null);
  check('Intended tile self-wrap', invalid || failing ? 'fail' : compared ? 'pass' : 'unmeasured',
    `${failing}/${compared} compared tile(s) exceed ${max}; ${invalid} invalid GIDs. Only opposite edges of explicitly repeatable tiles are compared.`);
  notes.push('The seam proxy compares boundary texels, not filtering at runtime or arbitrary neighboring tiles.');
}

function layout(image, meta, kind, { metric, check, notes }) {
  const { layers, regions, pivot } = meta;
  const { width, height } = image;
  if (pivot !== undefined) check('Canvas pivot', pivotInside(pivot, width, height) ? 'pass' : 'fail', 'Canvas edges are valid pivot positions.');
  const ids = new Set();
  const validLayers = Array.isArray(layers) && layers.length > 0 && layers.every(layer => {
    if (!identifier(layer?.id) || ids.has(layer.id)) return false;
    ids.add(layer.id);
    return (layer.pivot === undefined || pivotInside(layer.pivot, width, height)) &&
      (layer.opacity === undefined || (Number.isFinite(layer.opacity) && layer.opacity >= 0 && layer.opacity <= 1));
  });
  check('Declared layer stack', validLayers ? 'pass' : 'fail', 'Layer IDs are unique, with valid opacity and pivots when supplied.');
  if (validLayers) {
    metric('Declared layers', layers.length);
    metric('Declared nonzero-opacity layers', layers.filter(layer => layer.opacity !== 0).length);
    if (kind === 'scene2d') {
      metric('Declared layer order (back to front)', layers.map(layer => layer.id).join(' → '));
      check('Per-layer visibility after composition', 'unmeasured', 'A flattened image does not isolate composited contributions by layer.');
    }
  }
  if (regions === undefined) return;
  const names = new Set();
  const validRegions = Array.isArray(regions) && regions.every(rect => {
    if (!identifier(rect?.id) || names.has(rect.id) || (rect.layer !== undefined && !ids.has(rect.layer))) return false;
    names.add(rect.id);
    return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.x >= 0 && rect.y >= 0 &&
      rect.width > 0 && rect.height > 0 && rect.x + rect.width <= width && rect.y + rect.height <= height;
  });
  if (Array.isArray(regions)) metric('Declared regions', regions.length);
  check('Layout regions', validRegions && validLayers ? 'pass' : validRegions ? 'unmeasured' : 'fail', 'Unique, in-bounds regions referring to declared layers.');
  if (kind === 'hud') notes.push('Region geometry does not establish legibility or usable click targets.');
}

function contrast(image, option, { metric, check }) {
  if (!option) {
    check('Foreground/background contrast', 'unmeasured', 'No intended color pair or sample coordinates supplied.');
    return;
  }
  const luminance = source => {
    let r, g, b;
    if (typeof source === 'string' && /^#[\da-f]{6}$/i.test(source)) {
      const color = parseInt(source.slice(1), 16);
      r = color >> 16;
      g = (color >> 8) & 255;
      b = color & 255;
    } else if (Array.isArray(source) && source.length === 2 && source.every(Number.isSafeInteger) &&
      source[0] >= 0 && source[0] < image.width && source[1] >= 0 && source[1] < image.height) {
      const i = at(image, ...source);
      if (image.data[i + 3] !== 255) return null;
      r = image.data[i];
      g = image.data[i + 1];
      b = image.data[i + 2];
    } else return null;
    const linear = byte => byte / 255 <= 0.04045 ? byte / 255 / 12.92 : ((byte / 255 + 0.055) / 1.055) ** 2.4;
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  };
  const a = luminance(option.foreground), b = luminance(option.background);
  if (a === null || b === null) {
    check('Foreground/background contrast', 'unmeasured', 'Both samples must be opaque in-bounds pixels or intended #RRGGBB colors.');
    return;
  }
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  metric('Specified pair contrast ratio', ratio, ':1');
  if (option.minRatio !== undefined) {
    const min = limit(option.minRatio, 'contrast.minRatio', 1, 21);
    check('Specified pair contrast budget', ratio >= min ? 'pass' : 'fail', `Measured ${ratio.toFixed(2)}:1; minimum ${min}:1. Applies only to the specified pair.`);
  }
}

/**
 * Inspect decoded pixels and an optional parsed Forge sidecar.
 * Options: requireAlpha, requireVisibleFrames, expectMotion, loop, maxLoopDifference (0–1),
 * seamlessTiles (true for referenced GIDs or an explicit GID list),
 * maxTileSeamDifference (0–1, default 0), and HUD contrast
 * {foreground, background, minRatio?} with opaque [x,y] samples or #RRGGBB.
 */
export async function inspectRaster(buffer, { kind, metadata, options = {} }) {
  if (!kinds.has(kind)) throw new TypeError(`Unsupported raster kind: ${kind}.`);
  if (options.seamlessTiles !== undefined && typeof options.seamlessTiles !== 'boolean' && !Array.isArray(options.seamlessTiles)) {
    throw new TypeError('seamlessTiles must be a boolean or an array of GIDs.');
  }
  const image = await decodeImage(buffer);
  const stats = imageStats(image, undefined, true);
  const metrics = [], checks = [], notes = [];
  const metric = (label, value, unit) => metrics.push({ label, value, ...(unit ? { unit } : {}) });
  const check = (label, status, detail) => checks.push({ label, status, detail });
  const output = { metric, check, notes };
  metric('Width', image.width, 'px');
  metric('Height', image.height, 'px');
  metric('Fully transparent pixels', stats.transparent);
  metric('Partially transparent pixels', stats.partial);
  metric('Opaque pixels', stats.opaque);
  metric('Visible RGB colors', stats.colors);
  metric('Visible bounds', stats.bounds ? `${stats.bounds.x},${stats.bounds.y} ${stats.bounds.width}×${stats.bounds.height}` : null, 'px');
  check('Visible content', stats.visible ? 'pass' : 'fail', `${stats.visible} pixels have nonzero alpha.`);
  if (options.requireAlpha) check('Required alpha', stats.transparent || stats.partial ? 'pass' : 'fail', 'At least one pixel must be non-opaque.');
  if (metadata === undefined) {
    check('Forge sidecar', 'unmeasured', 'No sidecar supplied; decoded pixel measurements do not require one.');
  } else {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new TypeError('Expected parsed Forge sidecar metadata.');
    const kindMatches = kind === 'tiles' ? metadata.type === 'map' : metadata.kind === kind;
    const sizeMatches = kind === 'tiles' || (metadata.width === image.width && metadata.height === image.height);
    check('Forge sidecar', kindMatches && sizeMatches ? 'pass' : 'fail',
      kind === 'tiles' ? 'Declared map sidecar; atlas dimensions checked separately.' : 'Declared asset kind and image dimensions match.');
    if (kind === 'animation2d' || kind === 'vfx2d') motion(image, metadata, kind, options, output);
    else if (kind === 'tiles') tileMap(image, metadata, options, output);
    else layout(image, metadata, kind, output);
  }
  if (kind === 'hud') contrast(image, options.contrast, output);
  return { metrics, checks, notes };
}
