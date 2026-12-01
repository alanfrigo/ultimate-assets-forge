import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';

// Set to true under [rendering] for desktop VRAM imports. ETC2/ASTC is a separate mobile opt-in.
export const GODOT_DESKTOP_VRAM_SETTING = 'textures/vram_compression/import_s3tc_bptc';

function textureCompressionMode(textures) {
  if (textures === 'lossless') return 0;
  if (textures === 'vram') return 2;
  throw new TypeError('Godot textures must be "lossless" or "vram"');
}

// Use as [importer_defaults] texture={...} to configure the first extraction.
export function godotTextureImportDefaults(textures) {
  return {
    'compress/mode': textureCompressionMode(textures),
    'compress/high_quality': false,
    'mipmaps/generate': true,
    'roughness/mode': 1,
    'detect_3d/compress_to': 0,
  };
}

function setParams(source, settings) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const header = /^[ \t]*\[([\w./-]+)\][ \t]*(?:;[^\r\n]*)?(?:\r?\n)?$/;
  const assignment = /^([ \t]*([\w/-]+)[ \t]*=[ \t]*)([^;\r\n]*?)([ \t]*(?:;[^\r\n]*)?)(\r?\n)?$/;
  const start = lines.findIndex(line => header.exec(line)?.[1] === 'params');
  const pending = new Set(Object.keys(settings));
  const records = () => [...pending].map(key => `${key}=${settings[key]}${eol}`).join('');
  if (start === -1) {
    const separator = !source ? '' : source.endsWith('\n') ? eol : eol + eol;
    return `${source}${separator}[params]${eol}${eol}${records()}`;
  }
  for (let i = start + 1; i < lines.length && !header.test(lines[i]); i++) {
    lines[i] = lines[i].replace(assignment, (line, prefix, key, value, suffix, ending = '') => {
      if (!Object.hasOwn(settings, key)) return line;
      pending.delete(key);
      return `${prefix}${settings[key]}${suffix}${ending}`;
    });
  }
  if (pending.size) {
    if (!lines[start].endsWith('\n')) lines[start] += eol;
    lines.splice(start + 1, 0, records());
  }
  return lines.join('');
}

async function writeSidecar(path, settings, seed) {
  let existing;
  try {
    existing = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' || seed === undefined) throw error;
  }
  const updated = setParams(existing ?? seed, settings);
  if (updated === existing) return { path, changed: false };

  const temp = join(dirname(path), `.godot-import-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, updated, { flag: 'wx' });
    if (existing !== undefined) {
      const previous = Math.floor((await stat(path)).mtimeMs / 1000);
      if (Math.floor((await stat(temp)).mtimeMs / 1000) === previous) {
        // Godot only checks the sidecar hash if its whole-second mtime differs.
        await utimes(temp, previous + 1, previous + 1);
      }
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return { path, changed: true };
}

export async function writeGodotGlbImportProfile(glbPath, { lods, textures }) {
  if (extname(glbPath).toLowerCase() !== '.glb') throw new TypeError('Expected a .glb asset path');
  if (typeof lods !== 'boolean') throw new TypeError('Godot lods must be a boolean');
  textureCompressionMode(textures);
  // Extraction is the only scene image mode that uses the native texture importer
  // (lossless or desktop BCn), and it keeps the standalone GLB unchanged.
  const settings = { 'meshes/generate_lods': lods, 'gltf/embedded_image_handling': 1 };
  // A seeded sidecar needs the current map mode, or Godot applies the legacy default.
  const seed = '[remap]\n\nimporter="scene"\ntype="PackedScene"\n\n[params]\n\ngltf/texture_map_mode=1\n';
  return writeSidecar(`${glbPath}.import`, settings, seed);
}

export async function writeGodotTextureImportProfile(texturePath, { textures }) {
  // Godot must extract the image first: its sidecar carries the generator MD5.
  return writeSidecar(`${texturePath}.import`, godotTextureImportDefaults(textures));
}
