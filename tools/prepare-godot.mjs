import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';
import { GODOT_DESKTOP_VRAM_SETTING, godotTextureImportDefaults, writeGodotGlbImportProfile,
  writeGodotTextureImportProfile } from '../src/godot-import-profile.mjs';

const exec = promisify(execFile);
const scripts = new URL('../godot/optimized/', import.meta.url);
const portable = fileURLToPath(new URL('../out/tools/godot-4.7.2/Godot_v4.7.2-stable_win64_console.exe', import.meta.url));
const texturePrefix = 'FORGE_GODOT_TEXTURES ';
const namePattern = /^[a-z0-9][a-z0-9-]{0,47}$/;
const help = `Uso: npm run prepare:godot -- --asset NOME=ARQUIVO.glb [--asset ...] --output PASTA_NOVA
       [--godot CAMINHO] [--lods on|off] [--lod-threshold PIXELS] [--textures vram|lossless]
       [--benchmark --texture-asset NOME]

Perfil padrão: LODs nativos ligados e texturas desktop comprimidas em VRAM.
A saída inclui um projeto Godot importável. --benchmark compara o mesmo GLB com
LOD ligado/desligado e, para o asset indicado, armazenamento lossless/VRAM.
`;

function parseAsset(value) {
  const split = value.indexOf('=');
  const name = value.slice(0, split);
  const path = value.slice(split + 1);
  if (split < 1 || !namePattern.test(name) || extname(path).toLowerCase() !== '.glb') {
    throw new Error('--asset exige NOME=ARQUIVO.glb, com nome minúsculo alfanumérico e hífens.');
  }
  return { name, path: resolve(path) };
}

function projectConfig(lodThresholdPixels) {
  return `config_version=5

[application]
config/name="Ultimate Assets Forge · Importação 3D"

[display]
window/size/viewport_width=960
window/size/viewport_height=540

[rendering]
renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
mesh_lod/lod_change/threshold_pixels=${lodThresholdPixels.toFixed(8)}
${GODOT_DESKTOP_VRAM_SETTING}=true
`;
}

async function run(godot, project, label, args) {
  let result;
  try {
    result = await exec(godot, ['--path', project, ...args], { timeout: 120_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    const output = stripVTControlCharacters(`${error.stdout ?? ''}\n${error.stderr ?? ''}`).trim();
    throw new Error(`${label}: ${error.code === 'ENOENT' ? 'Godot não encontrado; informe --godot ou GODOT.' : output || error.message}`, { cause: error });
  }
  const log = stripVTControlCharacters(`${result.stdout}\n${result.stderr}`);
  if (/^\s*(?:(?:SCRIPT |USER )?ERROR:|(?:Failed to import|Error when importing)\b)/im.test(log)) {
    throw new Error(`${label}: Godot reportou erro.\n${log.trim()}`);
  }
  return log;
}

async function stage(project, assets, lodThresholdPixels) {
  await mkdir(project);
  const defaults = new Set(assets.map(asset => asset.profile.textures));
  const textureDefaults = godotTextureImportDefaults(defaults.size === 1 ? assets[0].profile.textures : 'lossless');
  await writeFile(join(project, 'project.godot'), `${projectConfig(lodThresholdPixels)}\n[importer_defaults]\ntexture=${JSON.stringify(textureDefaults)}\n`);
  await mkdir(join(project, 'assets'));
  for (const asset of assets) {
    const dir = join(project, 'assets', asset.name);
    await mkdir(dir);
    const file = join(dir, `${asset.name}.glb`);
    await copyFile(asset.path, file);
    await writeGodotGlbImportProfile(file, asset.profile);
    asset.staged = file;
    asset.resource = `res://assets/${asset.name}/${asset.name}.glb`;
  }
}

async function importer(godot, project, assets) {
  await run(godot, project, 'Importação de cenas e extração de texturas', ['--headless', '--import']);
  let changed = false;
  for (const asset of assets) {
    const folder = dirname(asset.staged);
    const files = await readdir(folder);
    asset.textures = [];
    for (const name of files) {
      if (!/\.(?:png|jpe?g|webp|tga|bmp|exr|hdr)\.import$/i.test(name)) continue;
      const texture = name.slice(0, -'.import'.length);
      const update = await writeGodotTextureImportProfile(join(folder, texture), { textures: asset.profile.textures });
      changed ||= update.changed;
      asset.textures.push(texture);
    }
    const sidecar = await readFile(`${asset.staged}.import`, 'utf8');
    if (!/^path="res:\/\/\.godot\/imported\/.+\.scn"$/m.test(sidecar.replaceAll('\r', ''))) {
      throw new Error(`Godot não produziu um PackedScene importado para ${asset.name}.`);
    }
  }
  if (changed) await run(godot, project, 'Reimportação dos perfis de textura', ['--headless', '--import']);
  for (const asset of assets) {
    const expected = asset.profile.textures === 'vram' ? /^path\.s3tc="res:\/\/\.godot\/imported\/([^"\r\n]+\.ctex)"\r?$/m
      : /^path="res:\/\/\.godot\/imported\/([^"\r\n]+\.ctex)"\r?$/m;
    asset.cacheTextures = [];
    for (const texture of asset.textures) {
      const sidecar = await readFile(join(dirname(asset.staged), `${texture}.import`), 'utf8');
      const cache = expected.exec(sidecar)?.[1];
      const file = cache && await stat(join(project, '.godot', 'imported', cache), { throwIfNoEntry: false });
      if (!file?.isFile()) throw new Error(`Godot não comprovou o cache ${asset.profile.textures} de ${asset.name}/${texture}.`);
      asset.cacheTextures.push({ source: texture, bytes: file.size });
    }
  }
}

async function save(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
}

function jsonLine(log, prefix) {
  const lines = log.split(/\r?\n/).filter(line => line.startsWith(prefix));
  if (lines.length !== 1) throw new Error(`Esperado um laudo ${prefix.trim()}.\n${log.trim()}`);
  return JSON.parse(lines[0].slice(prefix.length));
}

async function benchmark(godot, output, sources, textureName, lodThresholdPixels) {
  const temp = await mkdtemp(join(tmpdir(), 'forge-godot-profiles-'));
  const project = join(temp, 'project');
  const data = join(output, 'evidence');
  await mkdir(data);
  try {
    const variants = sources.flatMap(asset => [
      { ...asset, name: `off-${asset.name}`, profile: { lods: false, textures: 'lossless' } },
      { ...asset, name: `on-${asset.name}`, profile: { lods: true, textures: 'lossless' } },
    ]);
    const vram = { ...sources.find(asset => asset.name === textureName), name: `vram-${textureName}`, profile: { lods: false, textures: 'vram' } };
    variants.push(vram);
    await stage(project, variants, lodThresholdPixels);
    await importer(godot, project, variants);
    await Promise.all(['verify_lod.gd', 'inspect_textures.gd'].map(file => copyFile(new URL(file, scripts), join(project, file))));
    const lodConfig = join(temp, 'lod-config.json');
    await save(lodConfig, { lod_threshold_pixels: lodThresholdPixels });
    const probes = [];
    for (const [i, asset] of sources.entries()) {
      const dir = join(data, asset.name);
      await mkdir(dir);
      await run(godot, project, `LOD de ${asset.name}`, ['--script', 'res://verify_lod.gd', '--', variants[2 * i].resource, variants[2 * i + 1].resource, dir, lodConfig]);
      const report = JSON.parse(await readFile(join(dir, 'lod.json'), 'utf8'));
      probes.push({ name: asset.name, report: `evidence/${asset.name}/lod.json`, status: report.status });
    }
    const uncompressed = variants.find(asset => asset.name === `off-${textureName}`);
    const dir = join(data, 'textures');
    await mkdir(dir);
    for (const [kind, asset] of [['lossless', uncompressed], ['vram', vram]]) {
      const log = await run(godot, project, `Texturas: ${kind}`, ['--script', 'res://inspect_textures.gd', '--', 'sample', kind,
        asset.resource, join(dir, `${kind}.png`), '960', '540']);
      await save(join(dir, `${kind}.json`), { ...jsonLine(log, texturePrefix), cacheTextures: asset.cacheTextures });
    }
    const comparison = await run(godot, project, 'Comparação de texturas', ['--headless', '--script', 'res://inspect_textures.gd', '--',
      'compare', join(dir, 'lossless.json'), join(dir, 'vram.json')]);
    await save(join(dir, 'comparison.json'), jsonLine(comparison, texturePrefix));
    return { lods: probes, textures: { name: textureName, report: 'evidence/textures/comparison.json' } };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, godot: { type: 'string' }, output: { type: 'string' }, asset: { type: 'string', multiple: true },
    lods: { type: 'string' }, 'lod-threshold': { type: 'string' }, textures: { type: 'string' }, benchmark: { type: 'boolean' },
    'texture-asset': { type: 'string' },
  } });
  if (values.help) { console.log(help); return; }
  if (!values.asset?.length || !values.output) throw new Error(help);
  const textures = values.textures ?? 'vram';
  const lods = values.lods ?? 'on';
  if (!['lossless', 'vram'].includes(textures) || !['on', 'off'].includes(lods)) throw new Error('Use --textures vram|lossless e --lods on|off.');
  const lodThresholdPixels = Number(values['lod-threshold'] ?? 1);
  if (!Number.isFinite(lodThresholdPixels) || lodThresholdPixels < 0.01 || lodThresholdPixels > 32) {
    throw new Error('--lod-threshold exige um valor de 0.01 a 32 pixels.');
  }
  const profile = { lods: lods === 'on', lodThresholdPixels, textures };
  const assets = values.asset.map(parseAsset);
  const names = new Set(assets.map(asset => asset.name));
  if (names.size !== assets.length) throw new Error('Cada --asset deve ter nome único.');
  const textureName = values['texture-asset'];
  if (values.benchmark ? !names.has(textureName) : textureName !== undefined) throw new Error('--benchmark e --texture-asset (um dos nomes de --asset) devem ser usados juntos.');
  const godot = values.godot ?? process.env.GODOT ?? (process.platform === 'win32' && (await stat(portable, { throwIfNoEntry: false }))?.isFile() ? portable : 'godot');
  for (const asset of assets) {
    const file = await stat(asset.path, { throwIfNoEntry: false });
    if (!file?.isFile() || file.size < 20) throw new Error(`GLB ausente ou truncado: ${asset.path}`);
  }
  const output = resolve(values.output);
  await mkdir(dirname(output), { recursive: true });
  const startedAt = new Date().toISOString();
  await mkdir(output);
  const project = join(output, 'project');
  const production = assets.map(asset => ({ ...asset, profile }));
  await stage(project, production, lodThresholdPixels);
  await importer(godot, project, production);
  const report = { schemaVersion: 1, startedAt, profile, renderer: 'gl_compatibility', assets: [] };
  for (const asset of production) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(asset.staged)) hash.update(chunk);
    report.assets.push({ name: asset.name, source: asset.path, glbBytes: (await stat(asset.staged)).size, sha256: hash.digest('hex'),
      resource: asset.resource, extractedTextures: asset.cacheTextures });
  }
  console.log(`Projeto Godot: ${project}`);
  if (values.benchmark) report.benchmark = await benchmark(godot, output, assets, textureName, lodThresholdPixels);
  report.finishedAt = new Date().toISOString();
  const path = join(output, 'godot-profile-report.json');
  await save(path, report);
  console.log(`Laudo Godot: ${path}`);
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
