import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';
import { prepare3d } from '../src/prepare3d.mjs';
import { renderSpatial } from '../src/spatial.mjs';

const exec = promisify(execFile);
const example = name => fileURLToPath(new URL(`../examples/${name}.json`, import.meta.url));
const project = new URL('../godot/locomotion/', import.meta.url);
const usage = 'npm run preview:locomotion -- [--godot EXECUTÁVEL] [--blender EXECUTÁVEL] [--output PASTA_NOVA] [--terrain] [--capture]';
const json = async path => JSON.parse(await readFile(path, 'utf8'));

async function runGodot(godot, root, args, phase, timeout) {
  let result;
  try {
    result = await exec(godot, ['--path', root, ...args], { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Godot não encontrado. Informe --godot ou GODOT.');
    throw new Error(`${phase}: ${error.message}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`, { cause: error });
  }
  const log = stripVTControlCharacters(`${result.stdout}\n${result.stderr}`).trim();
  if (/^\s*(?:(?:SCRIPT |USER )?ERROR:|Failed to import\b)/im.test(log)) throw new Error(`${phase}:\n${log}`);
  return log;
}

async function main() {
  const { values } = parseArgs({ options: { godot: { type: 'string' }, blender: { type: 'string' },
    output: { type: 'string' }, terrain: { type: 'boolean' }, capture: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) { console.log(usage); return; }
  const godot = values.godot ?? process.env.GODOT;
  if (!godot || !isAbsolute(godot)) throw new Error(`${usage}\nInforme o caminho absoluto do Godot 4, de preferência *_console.exe no Windows.`);
  const root = values.output ? resolve(values.output) : await (async () => {
    const parent = resolve(process.env.FORGE_OUTPUT || 'out', 'locomotion');
    await mkdir(parent, { recursive: true });
    return mkdtemp(join(parent, 'review-'));
  })();
  if (values.output) {
    await mkdir(dirname(root), { recursive: true });
    await mkdir(root);
  }
  console.log(`Projeto Godot: ${root}`);
  await mkdir(join(root, 'assets'));
  await mkdir(join(root, 'sources'));
  await mkdir(join(root, 'captures'));
  await Promise.all(['project.godot', 'preview.tscn', 'preview.gd', 'leg_ik.gd', 'gait.gd', 'root_driver.gd',
    'terrain_contact.gd', 'terrain_course.gd', 'terrain_audit.gd'].map(
    file => copyFile(new URL(file, project), join(root, file))));
  const [clips, rootMotion, mapping] = await Promise.all(['biped-clips', 'biped-root-motion', 'scout-map'].map(name => json(example(name))));
  for (const clip of clips.clips) if (Object.hasOwn(rootMotion, clip.name)) clip.rootMotion = rootMotion[clip.name];
  const clipFile = join(root, 'sources', 'locomotion-clips.json');
  await writeFile(clipFile, `${JSON.stringify(clips, null, 2)}\n`);

  async function bake(name, triangles, retarget = {}) {
    const { brief, recipe } = await json(example(name));
    const glb = renderSpatial(brief.kind, recipe, brief.seed).find(file => file.name === 'asset.glb');
    const input = join(root, 'sources', `${name}.glb`);
    await writeFile(input, glb.bytes);
    const { report } = await prepare3d(input, { blender: values.blender, output: join(root, 'assets', `${name}.glb`),
      triangles, batchRig: true, rig: example(`${name}-rig`), clips: clipFile, ...retarget });
    return { clips: report.motion.clips, triangles: report.glb.triangles, translationScale: report.retarget?.translationScale ?? 1 };
  }
  const [biped, scout] = await Promise.all([
    bake('biped', 2500), bake('scout', 2800, { sourceRig: example('biped-rig'), jointMap: example('scout-map') }),
  ]);
  await writeFile(join(root, 'sources', 'preview.json'), JSON.stringify({ biped, scout, joints: mapping.joints }));
  await runGodot(godot, root, ['--headless', '--import'], 'Importação Godot', 40_000);
  const flags = [values.capture && '--capture', values.terrain && '--terrain'].filter(Boolean);
  const log = await runGodot(godot, root, flags.length ? ['--', ...flags] : [], 'Laboratório Godot', values.capture ? 45_000 : 0);
  if (log) console.log(log);
  if (values.capture) {
    const report = await json(join(root, 'captures', 'visual-report.json'));
    if (!report.passed) throw new Error(`A prova de locomoção falhou. Consulte ${join(root, 'captures', 'visual-report.json')}.`);
    console.log(`Prova visual: ${join(root, 'captures')}`);
  }
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
