import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';

const exec = promisify(execFile);
const project = new URL('../godot/controller3d/', import.meta.url);
const rootDriver = new URL('../godot/locomotion/root_driver.gd', import.meta.url);
const example = name => fileURLToPath(new URL(`../examples/${name}.json`, import.meta.url));
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const usage = 'node tools/controller3d.mjs [--godot EXECUTÁVEL] [--blender EXECUTÁVEL | --locomotion PROJETO_VERIFICADO] [--output PASTA_NOVA] [--capture]';

async function runGodot(godot, root, args, phase, timeout) {
  let result;
  try {
    result = await exec(godot, ['--path', root, ...args], { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Godot não encontrado. Informe --godot ou GODOT.');
    throw new Error(`${phase}: ${error.message}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`, { cause: error });
  }
  const log = stripVTControlCharacters(`${result.stdout}\n${result.stderr}`).trim();
  if (/^\s*(?:(?:SCRIPT |USER )?ERROR:|(?:Failed to import|Error when importing)\b)/im.test(log)) {
    throw new Error(`${phase}:\n${log}`);
  }
  return log;
}

async function play(godot, root) {
  await new Promise((accept, reject) => {
    const child = spawn(godot, ['--path', root], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? accept() : reject(new Error(`Godot encerrou: ${signal ?? code}.`)));
  });
}

async function bake(root, target, blender) {
  const [{ prepare3d }, { renderSpatial }, { brief, recipe }, clips, motion] = await Promise.all([
    import('../src/prepare3d.mjs'), import('../src/spatial.mjs'), json(example('biped')),
    json(example('biped-clips')), json(example('biped-root-motion')),
  ]);
  for (const clip of clips.clips) if (Object.hasOwn(motion, clip.name)) clip.rootMotion = motion[clip.name];
  const input = join(root, 'sources', 'biped.glb');
  const clipFile = join(root, 'sources', 'locomotion-clips.json');
  const glb = renderSpatial(brief.kind, recipe, brief.seed).find(file => file.name === 'asset.glb');
  await Promise.all([writeFile(input, glb.bytes), writeFile(clipFile, `${JSON.stringify(clips, null, 2)}\n`)]);
  const { report } = await prepare3d(input, { blender, output: target, triangles: 2500,
    batchRig: true, rig: example('biped-rig'), clips: clipFile });
  return { asset_source: 'biped-examples', clips: report.motion.clips };
}

async function reuse(projectPath, target) {
  const root = resolve(projectPath);
  const [proof, source] = await Promise.all([
    json(join(root, 'captures', 'visual-report.json')), json(join(root, 'sources', 'preview.json')),
  ]);
  if (proof.passed !== true) throw new Error('A prova visual do projeto --locomotion não passou.');
  const clips = source.biped?.clips;
  if (!Array.isArray(clips) || !['idle-loop', 'walk-loop', 'run-loop'].every(name => clips.some(clip => clip.name === name))) {
    throw new Error('O bípede do projeto --locomotion não contém os ciclos necessários.');
  }
  await copyFile(join(root, 'assets', 'biped.glb'), target);
  return { asset_source: 'verified-locomotion', clips };
}

async function main() {
  const { values } = parseArgs({ options: { godot: { type: 'string' }, blender: { type: 'string' },
    locomotion: { type: 'string' }, output: { type: 'string' }, capture: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) { console.log(usage); return; }
  const godot = values.godot ?? process.env.GODOT;
  if (!godot || !isAbsolute(godot) || (values.blender && values.locomotion)) {
    throw new Error(`${usage}\nInforme o caminho absoluto do Godot 4 (prefira *_console.exe no Windows).`);
  }
  const parent = values.output ? dirname(resolve(values.output)) : resolve(process.env.FORGE_OUTPUT || 'out', 'controller3d');
  await mkdir(parent, { recursive: true });
  const root = values.output ? resolve(values.output) : await mkdtemp(join(parent, 'review-'));
  if (values.output) await mkdir(root);
  await Promise.all(['assets', 'sources', 'captures'].map(folder => mkdir(join(root, folder))));
  console.log(`Projeto Godot: ${root}`);
  const target = join(root, 'assets', 'biped.glb');
  const [, source] = await Promise.all([
    Promise.all([
      copyFile(rootDriver, join(root, 'root_driver.gd')),
      ...['project.godot', 'controller3d.tscn', 'controller3d.gd', 'root_character.gd'].map(file => copyFile(new URL(file, project), join(root, file))),
    ]),
    values.locomotion ? reuse(values.locomotion, target) : bake(root, target, values.blender),
  ]);
  source.asset_sha256 = createHash('sha256').update(await readFile(target)).digest('hex');
  await writeFile(join(root, 'sources', 'controller3d.json'), `${JSON.stringify(source, null, 2)}\n`);
  await runGodot(godot, root, ['--headless', '--import'], 'Importação Godot', 40_000);
  if (!values.capture) { await play(godot, root); return; }
  const log = await runGodot(godot, root, ['--', '--capture'], 'Controlador Godot', 30_000);
  if (log) console.log(log);
  const report = await json(join(root, 'captures', 'physics-report.json'));
  if (report.passed !== true) throw new Error('Falha na prova física do controlador.');
  console.log(`Prova física e capturas nativas: ${join(root, 'captures')}`);
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
