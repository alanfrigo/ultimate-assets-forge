import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { loadExamples } from '../src/forge.mjs';
import { glbDocument } from '../src/quality/glb.mjs';
import { renderSpatial, spatialTriangles } from '../src/spatial.mjs';

const examples = await loadExamples();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const types = ['box', 'sphere', 'cylinder', 'cone', 'torus', 'plane'];
const kit = (shapes, names = shapes.map((_, i) => `part-${i}`)) => ({
  root: 'kit',
  materials: [{ name: 'paint', baseColor: [0.5, 0.5, 0.5, 1], metallic: 0, roughness: 0.5 }],
  nodes: shapes.map((shape, i) => ({ name: names[i], translation: [i, 0, 0],
    primitive: { type: shape.type, material: 'paint', size: shape.type === 'plane' ? [1, 1] : [1, 0.8, 0.6], ...shape } })),
});

function renderedTriangles(bytes) {
  const { json } = glbDocument(bytes);
  return json.nodes.filter(node => node.mesh !== undefined).map(node => ({
    name: node.name,
    triangles: json.meshes[node.mesh].primitives.reduce((sum, primitive) => {
      const { count } = json.accessors[primitive.indices];
      assert.equal(count % 3, 0);
      return sum + count / 3;
    }, 0),
  }));
}

test('receitas sem segments renderizam byte a byte como antes do controle de tesselação', () => {
  // Hashes captured from the renderer before tessellation became configurable.
  assert.equal(sha256(renderSpatial('mesh', examples.mesh, 7)[0].bytes), '0d7e1d4ea4c8bc5037566bcf61a98d37022e69a7cd4aeb404e6fa98e1e259dcc');
  assert.equal(sha256(renderSpatial('animation3d', examples.animation3d, 7)[0].bytes), '8241d075c69bdceda2fd31ed21e48024ec7bbd550ec6fa7c77cb29a051517a29');
  assert.equal(sha256(renderSpatial('mesh', kit(types.map(type => ({ type })), types), 7)[0].bytes), '080bed42eda1b458475f209edf1739c170893116957ece8c33e870590816dfa9');
});

test('spatialTriangles coincide com os índices do GLB em todas as primitivas e tesselações', () => {
  const shapes = [
    ...types.map(type => ({ type })),
    { type: 'sphere', segments: 6 }, { type: 'sphere', segments: 7 }, { type: 'sphere', segments: 13 }, { type: 'sphere', segments: 24 },
    { type: 'cylinder', segments: 3 }, { type: 'cylinder', segments: 6 }, { type: 'cylinder', segments: 17 },
    { type: 'cone', segments: 3 }, { type: 'cone', segments: 8 },
    { type: 'torus', segments: 6, tubeSegments: 3 }, { type: 'torus', segments: 8 }, { type: 'torus', tubeSegments: 4 },
  ];
  const recipe = kit(shapes);
  const counted = spatialTriangles(recipe);
  const rendered = renderedTriangles(renderSpatial('mesh', recipe, 1)[0].bytes);
  assert.deepEqual(counted.nodes.map(({ name, triangles }) => ({ name, triangles })), rendered);
  assert.equal(counted.total, rendered.reduce((sum, node) => sum + node.triangles, 0));
  assert.deepEqual(counted.nodes.map(node => node.triangles), [
    12, 528, 96, 48, 768, 2,
    24, 2 * 7 * 3, 2 * 13 * 6, 528,
    12, 24, 68,
    6, 16,
    36, 192, 256,
  ]);
  assert.deepEqual(counted.nodes.slice(0, 6).map(node => node.type), types);
});

test('segments explícitos iguais ao padrão compartilham a mesma geometria', () => {
  const implicit = renderSpatial('mesh', kit([{ type: 'sphere' }, { type: 'sphere' }]), 1)[0].bytes;
  const explicit = renderSpatial('mesh', kit([{ type: 'sphere' }, { type: 'sphere', segments: 24 }]), 1)[0].bytes;
  assert.equal(sha256(explicit), sha256(implicit));
});

test('tesselação aceita somente inteiros nos intervalos de cada primitiva', () => {
  for (const [shape, path] of [
    [{ type: 'sphere', segments: 5 }, 'segments'], [{ type: 'sphere', segments: 25 }, 'segments'],
    [{ type: 'cylinder', segments: 2 }, 'segments'], [{ type: 'cone', segments: 6.5 }, 'segments'],
    [{ type: 'torus', segments: 33 }, 'segments'], [{ type: 'torus', tubeSegments: 2 }, 'tubeSegments'],
    [{ type: 'box', segments: 6 }, 'segments'],
  ]) {
    assert.throws(() => renderSpatial('mesh', kit([shape]), 1), new RegExp(`primitive\\.${path}: (expected an integer|unknown field)`));
  }
});
