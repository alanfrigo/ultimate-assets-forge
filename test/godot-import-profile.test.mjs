import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  godotTextureImportDefaults,
  writeGodotGlbImportProfile,
  writeGodotTextureImportProfile,
} from '../src/godot-import-profile.mjs';

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'forge-godot-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('seeds an importable scene sidecar without modifying the standalone GLB', async t => {
  const root = await workspace(t);
  const original = Buffer.from('glTF example payload');

  for (const [lods, textures] of [[false, 'lossless'], [true, 'vram']]) {
    const source = join(root, `${textures}.glb`);
    await writeFile(source, original);
    const { path } = await writeGodotGlbImportProfile(source, { lods, textures });
    const sidecar = await readFile(path, 'utf8');
    assert.equal(path, `${source}.import`);
    assert.match(sidecar, /^\[remap\]\n\nimporter="scene"\ntype="PackedScene"\n/m);
    assert.match(sidecar, new RegExp(`^meshes/generate_lods=${lods}$`, 'm'));
    assert.match(sidecar, /^gltf\/embedded_image_handling=1$/m);
    assert.match(sidecar, /^gltf\/texture_map_mode=1$/m);
    assert.deepEqual(await readFile(source), original);
  }
});

test('changes only scene import settings, preserving multiline subresources, section boundaries and CRLF', async t => {
  const source = join(await workspace(t), 'walk.glb');
  const path = `${source}.import`;
  const initial = [
    '[remap]',
    'importer="scene"',
    'uid="uid://testscene"',
    'path="res://.godot/imported/walk.scn"',
    '[deps]',
    'source_file="res://assets/walk.glb"',
    '[params]',
    'meshes/generate_lods = true  ; edit this',
    'gltf/texture_map_mode=0',
    '_subresources={',
    '"meshes": {',
    '"Rig": {',
    '"generate/lods": 2',
    '}',
    '},',
    '"animations": {',
    '"walk": {',
    '"settings/loop_mode": 1',
    '}',
    '}',
    '}',
    '[custom]',
    'meshes/generate_lods=true',
    'gltf/embedded_image_handling=3',
    '',
  ].join('\r\n');
  await writeFile(path, initial);
  const currentSecond = Math.floor(Date.now() / 1000);
  await utimes(path, currentSecond, currentSecond);
  const previous = await stat(path);
  const profile = { lods: false, textures: 'vram' };

  assert.deepEqual(await writeGodotGlbImportProfile(source, profile), { path, changed: true });
  assert.equal(await readFile(path, 'utf8'), initial
    .replace('[params]\r\n', '[params]\r\ngltf/embedded_image_handling=1\r\n')
    .replace('meshes/generate_lods = true', 'meshes/generate_lods = false'));
  const updated = await stat(path);
  assert.notEqual(Math.floor(updated.mtimeMs / 1000), Math.floor(previous.mtimeMs / 1000));
  assert.deepEqual(await writeGodotGlbImportProfile(source, profile), { path, changed: false });
  assert.equal((await stat(path)).mtimeMs, updated.mtimeMs);
});

test('switches the format and pins mipmapping without losing an extracted texture generator record', async t => {
  const source = join(await workspace(t), 'walk_Image_0.png');
  const path = `${source}.import`;
  const nativeRemap = '[remap]\nimporter="texture"\ntype="CompressedTexture2D"\n' +
    'path="res://.godot/imported/walk_Image_0.png.ctex"\n' +
    'generator_parameters={\n"md5": "8a4203cf"\n}\n\n';
  const params = '[params]\ncompress/mode=0\ncompress/high_quality=true\nmipmaps/generate=false\n' +
    'roughness/mode=0\ndetect_3d/compress_to=1\ncompress/normal_map=2\n';
  await writeFile(path, nativeRemap + params);

  for (const [textures, mode] of [['vram', 2], ['lossless', 0]]) {
    const { path: result } = await writeGodotTextureImportProfile(source, { textures });
    assert.equal(result, path);
    assert.equal(await readFile(path, 'utf8'), nativeRemap + '[params]\n' +
      `compress/mode=${mode}\ncompress/high_quality=false\nmipmaps/generate=true\n` +
      'roughness/mode=1\ndetect_3d/compress_to=0\ncompress/normal_map=2\n');
    assert.deepEqual(godotTextureImportDefaults(textures), {
      'compress/mode': mode,
      'compress/high_quality': false,
      'mipmaps/generate': true,
      'roughness/mode': 1,
      'detect_3d/compress_to': 0,
    });
  }
});

test('rejects unsupported selections without seeding files or claiming unextracted textures', async t => {
  const root = await workspace(t);
  const source = join(root, 'walk.glb');

  await assert.rejects(writeGodotGlbImportProfile(join(root, 'walk.gltf'), { lods: true, textures: 'vram' }), /\.glb asset/);
  await assert.rejects(writeGodotGlbImportProfile(source, { lods: 'false', textures: 'lossless' }), /lods must be a boolean/);
  await assert.rejects(writeGodotGlbImportProfile(source, { lods: false, textures: 'basis' }), /lossless.*vram/);
  await assert.rejects(writeGodotTextureImportProfile(join(root, 'walk_Image_0.png'), { textures: 'vram' }), { code: 'ENOENT' });
  await assert.rejects(stat(`${source}.import`), { code: 'ENOENT' });
});
