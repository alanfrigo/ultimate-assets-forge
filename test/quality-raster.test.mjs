import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { loadExamples } from '../src/forge.mjs';
import { renderVisual } from '../src/visual.mjs';
import { inspectRaster } from '../src/quality/raster.mjs';
import { inspectTexture } from '../src/quality/texture.mjs';

const pixel = (r, g, b, a = 255) => [r, g, b, a];
const png = (width, height, pixels) => sharp(Buffer.from(pixels.flat()), { raw: { width, height, channels: 4 } }).png().toBuffer();
const value = (result, label) => result.metrics.find(metric => metric.label === label)?.value;
const status = (result, label) => result.checks.find(check => check.label === label)?.status;
const rectangle = fill => ({ type: 'rect', x: 0, y: 0, width: 1, height: 1, fill });
const forge = (kind, recipe) => {
  const [image, sidecar] = renderVisual(kind, recipe);
  return { buffer: image.bytes, metadata: JSON.parse(sidecar.bytes) };
};

function glb(images, textures, materials) {
  let byteLength = 0;
  const bufferViews = [];
  const entries = images.map(image => {
    if (!Buffer.isBuffer(image)) return image;
    const byteOffset = byteLength;
    byteLength = Math.ceil((byteOffset + image.length) / 4) * 4;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: image.length });
    return { bufferView: bufferViews.length - 1, mimeType: 'image/png' };
  });
  const json = JSON.stringify({ asset: { version: '2.0' }, images: entries, textures, materials,
    ...(byteLength ? { bufferViews, buffers: [{ byteLength }] } : {}) });
  const jsonLength = Math.ceil(Buffer.byteLength(json) / 4) * 4;
  const bytes = Buffer.alloc(20 + jsonLength + (byteLength ? 8 + byteLength : 0));
  bytes.write('glTF');
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(jsonLength, 12);
  bytes.write('JSON', 16);
  bytes.fill(32, 20, 20 + jsonLength);
  bytes.write(json, 20);
  if (byteLength) {
    const end = 20 + jsonLength;
    bytes.writeUInt32LE(byteLength, end);
    bytes.write('BIN\0', end + 4);
    let i = 0;
    for (const image of images) if (Buffer.isBuffer(image)) image.copy(bytes, end + 8 + bufferViews[i++].byteOffset);
  }
  return bytes;
}

const noFailures = result => assert.deepEqual(result.checks.filter(check => check.status === 'fail'), []);

test('raster counts actual visible pixels without penalizing a hard-edged limited palette', async () => {
  const { buffer, metadata } = forge('sprite', {
    width: 4, height: 2, pivot: { x: 4, y: 2 }, layers: [{ id: 'ink', shapes: [rectangle('#ff00ff')] }],
  });
  const result = await inspectRaster(buffer, { kind: 'sprite', metadata, options: { requireAlpha: true } });
  assert.equal(value(result, 'Visible RGB colors'), 1);
  assert.equal(value(result, 'Visible bounds'), '0,0 1×1');
  assert.equal(value(result, 'Partially transparent pixels'), 0);
  assert.equal(value(result, 'Fully transparent pixels'), 7);
  assert.equal(status(result, 'Canvas pivot'), 'pass');
  noFailures(result);
  const opaque = await png(1, 1, [pixel(1, 1, 1)]);
  assert.equal(status(await inspectRaster(opaque, { kind: 'sprite', options: { requireAlpha: true } }), 'Required alpha'), 'fail');
  await assert.rejects(inspectRaster(Buffer.from('invalid png'), { kind: 'sprite' }));
});

test('motion validates atlas indexing, time and event faults independently and measures VFX tail', async () => {
  const { buffer, metadata } = forge('vfx2d', {
    width: 2, height: 2, columns: 3, durations: [20, 50, 30],
    layers: [{ id: 'pulse', shapes: [rectangle('#ffffff')] }],
    tracks: [{ layer: 'pulse', keys: [{ frame: 0 }, { frame: 1 }, { frame: 2, opacity: 0 }] }],
    events: [{ frame: 1, name: 'hit' }],
  });
  const result = await inspectRaster(buffer, { kind: 'vfx2d', metadata, options: { loop: true } });
  assert.equal(value(result, 'Duration'), 100);
  assert.equal(value(result, 'Peak frame mean alpha'), 0.25);
  assert.equal(value(result, 'Empty frames'), 1);
  assert.equal(value(result, 'Visually identical adjacent frames'), 1);
  assert.equal(value(result, 'Final-to-peak mean alpha ratio'), 0);
  assert.equal(value(result, 'Trailing fully transparent time'), 30);
  assert.equal(value(result, 'Last-to-first frame difference'), 0.25);
  noFailures(result);
  const loop = await inspectRaster(buffer, { kind: 'vfx2d', metadata, options: { maxLoopDifference: 0.2, requireVisibleFrames: true } });
  assert.equal(status(loop, 'Loop boundary difference budget'), 'fail');
  assert.equal(status(loop, 'Visible frames'), 'fail');

  metadata.frames[1].x = 0;
  metadata.frames[1].durationMs = 0;
  metadata.events[0].timeMs = 21;
  metadata.pivot.x = -1;
  const faulty = await inspectRaster(buffer, { kind: 'vfx2d', metadata });
  for (const check of ['Frame atlas', 'Frame timing', 'Frame events', 'Frame pivots']) assert.equal(status(faulty, check), 'fail');
  assert.equal(value(faulty, 'Largest adjacent frame difference'), undefined);
});

test('tile validation checks only the selected self-wraps and rejects invalid map GIDs', async () => {
  const { buffer, metadata } = forge('tiles', {
    tileWidth: 2, tileHeight: 1, mapWidth: 2, mapHeight: 1, columns: 2,
    tiles: [
      { shapes: [{ ...rectangle('#ffffff'), width: 2 }] },
      { shapes: [rectangle('#ff0000')] },
    ], layers: [{ id: 'base', data: [1, 2] }],
  });
  const selected = await inspectRaster(buffer, { kind: 'tiles', metadata, options: { seamlessTiles: [1] } });
  assert.equal(value(selected, 'Worst intended tile edge difference'), 0);
  assert.equal(status(selected, 'Intended tile self-wrap'), 'pass');
  const other = await inspectRaster(buffer, { kind: 'tiles', metadata, options: { seamlessTiles: [2] } });
  assert.equal(status(other, 'Intended tile self-wrap'), 'fail');
  metadata.layers[0].data[1] = 3;
  assert.equal(status(await inspectRaster(buffer, { kind: 'tiles', metadata }), 'Tile layer IDs and cells'), 'fail');
});

test('the authored water ripple wraps exactly across both sides of its tile', async () => {
  const { tiles } = await loadExamples();
  const { buffer, metadata } = forge('tiles', tiles);
  const result = await inspectRaster(buffer, { kind: 'tiles', metadata, options: { seamlessTiles: [3] } });
  assert.equal(status(result, 'Intended tile self-wrap'), 'pass');
  const { data } = await sharp(buffer)
    .extract({ left: 2 * tiles.tileWidth, top: 11, width: tiles.tileWidth, height: 1 })
    .raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([...data.subarray(0, 4)], [68, 124, 149, 255]);
  assert.deepEqual([...data.subarray((tiles.tileWidth - 1) * 4)], [68, 124, 149, 255]);
});

test('HUD contrast requires a known opaque sample and scene layers are not inferred from composite pixels', async () => {
  const buffer = await png(3, 1, [pixel(0, 0, 0), pixel(255, 255, 255), pixel(255, 255, 255, 127)]);
  const unspecified = await inspectRaster(buffer, { kind: 'hud' });
  assert.equal(status(unspecified, 'Foreground/background contrast'), 'unmeasured');
  const opaque = await inspectRaster(buffer, { kind: 'hud', options: { contrast: { foreground: [0, 0], background: [1, 0], minRatio: 7 } } });
  assert.equal(value(opaque, 'Specified pair contrast ratio'), 21);
  assert.equal(status(opaque, 'Specified pair contrast budget'), 'pass');
  const translucent = await inspectRaster(buffer, { kind: 'hud', options: { contrast: { foreground: [2, 0], background: '#000000', minRatio: 7 } } });
  assert.equal(status(translucent, 'Foreground/background contrast'), 'unmeasured');
  const scene = forge('scene2d', { width: 2, height: 2, layers: [
    { id: 'back', shapes: [rectangle('#ffffff')] }, { id: 'front', shapes: [rectangle('#000000')] },
  ] });
  const layered = await inspectRaster(scene.buffer, { kind: 'scene2d', metadata: scene.metadata });
  assert.equal(value(layered, 'Declared layer order (back to front)'), 'back → front');
  assert.equal(status(layered, 'Per-layer visibility after composition'), 'unmeasured');
});

test('texture metrics compare decoded pixels after reference resampling and enforce only explicit budgets', async () => {
  const original = await png(3, 1, [pixel(0, 0, 0), pixel(60, 60, 60), pixel(240, 240, 240)]);
  const variant = await png(1, 1, [pixel(100, 100, 100)]);
  const matched = await inspectTexture(variant, { reference: original, options: { maxRmse: 0 } });
  assert.equal(value(matched, 'Image decoded RMSE'), 0);
  assert.match(value(matched, 'Image reference resampling'), /3×1 → 1×1; normalized box area/);
  const changed = await inspectTexture(original, { reference: variant, options: { maxEdge: 2, maxRmse: 0.05 } });
  assert.equal(status(changed, 'Image max edge budget'), 'fail');
  assert.equal(status(changed, 'Image decoded RMSE budget'), 'fail');
  assert.ok(Math.abs(value(changed, 'Image decoded MAE') - 70 / 255) < 1e-14);
  assert.equal(status(await inspectTexture(variant, { options: { maxRmse: 0.1 } }), 'Decoded RMSE budget'), 'unmeasured');
});

test('GLB matching follows named material roles, not positions, and scores only packed metallic/roughness channels', async () => {
  const [first, second, firstVariant] = await Promise.all([
    png(1, 1, [pixel(0, 40, 90)]), png(1, 1, [pixel(10, 100, 150)]), png(1, 1, [pixel(255, 40, 90)]),
  ]);
  const material = (name, index) => ({ name, pbrMetallicRoughness: { metallicRoughnessTexture: { index } } });
  const textures = [{ source: 0 }, { source: 1 }];
  const reference = glb([first, second], textures, [material('A', 0), material('B', 1)]);
  const variant = glb([second, firstVariant], textures, [material('B', 0), material('A', 1)]);
  const result = await inspectTexture(variant, { reference, options: { maxRmse: 0 } });
  assert.equal(value(result, 'Compared reference slots'), 2);
  assert.equal(value(result, 'Material "A" (#1) / metallicRoughness (G=roughness, B=metallic) decoded RMSE'), 0);
  assert.equal(status(result, 'Complete decoded reference comparison'), 'pass');
  noFailures(result);

  const external = glb([{ uri: 'remote.png' }], [{ source: 0 }], [material('A', 0)]);
  const unavailable = await inspectTexture(external, { reference, options: { maxEdge: 1024, maxRmse: 0 } });
  assert.equal(value(unavailable, 'Compared reference slots'), 0);
  assert.equal(status(unavailable, 'Complete decoded reference comparison'), 'unmeasured');
  assert.equal(status(unavailable, 'Image #0 max edge budget'), 'unmeasured');
  assert.ok(!unavailable.checks.some(check => check.status === 'pass'));
});

test('texture reference resampling aligns both axes and keeps each decoded channel separate', async () => {
  const colors = values => values.map(r => pixel(r, 20, 150));
  const [reference, variant] = await Promise.all([
    png(2, 4, colors([10, 30, 50, 70, 90, 110, 130, 150])),
    png(4, 2, colors([30, 30, 50, 50, 110, 110, 130, 130])),
  ]);
  const result = await inspectTexture(variant, { reference });
  assert.equal(value(result, 'Image decoded RMSE'), 0);
  assert.equal(value(result, 'Image largest decoded channel error'), 0);
});
