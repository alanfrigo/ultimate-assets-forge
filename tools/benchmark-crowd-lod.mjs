import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';
import { GODOT_DESKTOP_VRAM_SETTING, godotTextureImportDefaults, writeGodotGlbImportProfile } from '../src/godot-import-profile.mjs';

const exec = promisify(execFile);
const script = new URL('../godot/optimized/benchmark_crowd_lod.gd', import.meta.url);
const portable = fileURLToPath(new URL('../out/tools/godot-4.7.2/Godot_v4.7.2-stable_win64_console.exe', import.meta.url));
const help = `Uso: node tools/benchmark-crowd-lod.mjs --asset ARQUIVO.glb --output PASTA_NOVA [--godot CAMINHO]
       [--counts 12,48,96] [--width 960] [--height 540] [--frames 120] [--warmup 40] [--repeats 3|6]
       [--animation NOME] [--capture]

Mede uma multidão animada no Godot gráfico em LOD off / 1 px / 4 px. --capture grava PNGs nativos fora da medição.
Padrão: seis rodadas por população, 120 quadros medidos por rodada/modo. GODOT também pode indicar o executável.`;

function integer(name, value, min, max) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} espera um inteiro de ${min} a ${max}.`);
  }
  return number;
}

async function run(godot, project, label, args, timeout) {
  const details = ({ stdout, stderr }) => stripVTControlCharacters(`${stdout ?? ''}\n${stderr ?? ''}`).trim();
  let result;
  try {
    result = await exec(godot, ['--path', project, ...args], { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    const reason = error.code === 'ENOENT' ? 'Godot não encontrado; informe --godot ou GODOT.' : [error.message, details(error)].filter(Boolean).join('\n');
    throw new Error(`${label}: ${reason}`, { cause: error });
  }
  const log = details(result);
  if (/^\s*(?:FORGE_CROWD_ERROR:|(?:SCRIPT |USER )?ERROR:|(?:Failed to import|Error when importing)\b)/im.test(log)) {
    throw new Error(`${label}: Godot reportou erro.\n${log}`);
  }
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, godot: { type: 'string' }, output: { type: 'string' }, asset: { type: 'string' },
    counts: { type: 'string', default: '12,48,96' }, width: { type: 'string', default: '960' }, height: { type: 'string', default: '540' },
    frames: { type: 'string', default: '120' }, warmup: { type: 'string', default: '40' }, repeats: { type: 'string', default: '6' },
    animation: { type: 'string', default: '' }, capture: { type: 'boolean', default: false },
  } });
  if (values.help) { console.log(help); return; }
  if (!values.asset || !values.output || values.godot === '') throw new Error(help);
  const asset = resolve(values.asset);
  const input = await stat(asset, { throwIfNoEntry: false });
  if (extname(asset).toLowerCase() !== '.glb' || !input?.isFile() || input.size < 20) throw new Error(`GLB ausente ou inválido: ${asset}`);
  const counts = values.counts.split(',').map(value => integer('--counts', value, 1, 192));
  if (counts.length > 8 || counts.some((count, i) => i > 0 && count <= counts[i - 1])) {
    throw new Error('--counts espera até oito populações, distintas e ordenadas por tamanho (ex.: 12,48,96).');
  }
  const repeats = integer('--repeats', values.repeats, 3, 6);
  if (repeats !== 3 && repeats !== 6) throw new Error('--repeats espera 3 ou 6 para completar a rotação das ordens.');
  const config = {
    counts, repeats, animation: values.animation, capture: values.capture,
    width: integer('--width', values.width, 320, 3840), height: integer('--height', values.height, 240, 2160),
    frames: integer('--frames', values.frames, 24, 1200), warmup: integer('--warmup', values.warmup, 8, 300),
  };
  const godot = values.godot ?? process.env.GODOT ?? (process.platform === 'win32' && (await stat(portable, { throwIfNoEntry: false }))?.isFile() ? portable : 'godot');
  const output = resolve(values.output);
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output);
  const startedAt = new Date().toISOString();
  let project;
  try {
    project = await mkdtemp(join(tmpdir(), 'forge-crowd-lod-'));
    const staged = join(project, 'bipede.glb');
    await copyFile(asset, staged);
    await copyFile(script, join(project, 'benchmark_crowd_lod.gd'));
    await writeGodotGlbImportProfile(staged, { lods: true, textures: 'vram' });
    await writeFile(join(project, 'project.godot'), `config_version=5

[application]
config/name="Ultimate Assets Forge · Benchmark de multidão"

[display]
window/size/viewport_width=${config.width}
window/size/viewport_height=${config.height}
window/size/resizable=false
window/vsync/vsync_mode=0

[rendering]
renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
${GODOT_DESKTOP_VRAM_SETTING}=true

[importer_defaults]
texture=${JSON.stringify(godotTextureImportDefaults('vram'))}
`);
    await run(godot, project, 'Importação nativa com geração de LODs', ['--headless', '--import'], 120_000);
    await writeFile(join(project, 'crowd-config.json'), JSON.stringify(config));
    console.log(`Medindo Godot gráfico: ${counts.join(', ')} instâncias; ${repeats} rodadas por população.`);
    await run(godot, project, 'Benchmark gráfico', ['--disable-vsync', '--script', 'res://benchmark_crowd_lod.gd'], 300_000);
    const report = JSON.parse(await readFile(join(project, 'crowd-result.json'), 'utf8'));
    if (report.status !== 'verified' || report.schemaVersion !== 1 || report.asset.sha256 !== await hashFile(staged)) {
      throw new Error('Laudo nativo incompleto ou SHA-256 do modelo divergente.');
    }
    await mkdir(join(output, 'models'));
    await copyFile(staged, join(output, 'models', 'bipede.glb'));
    report.asset.model = 'models/bipede.glb';
    report.asset.bytes = (await stat(staged)).size;
    if (config.capture) {
      await mkdir(join(output, 'captures'));
      for (const scenario of report.scenarios) for (const mode of scenario.modes) {
        const filename = `${scenario.count}-${mode.id}.png`;
        mode.capture = `captures/${filename}`;
        await copyFile(join(project, filename), join(output, mode.capture));
      }
    }
    report.startedAt = startedAt;
    report.finishedAt = new Date().toISOString();
    const path = join(output, 'crowd-lod-report.json');
    await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    console.log(`Laudo Godot: ${path}`);
  } catch (error) {
    await rmdir(output).catch(() => {});
    throw error;
  } finally {
    if (project) await rm(project, { recursive: true, force: true });
  }
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
