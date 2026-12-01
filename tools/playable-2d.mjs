import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';
import { renderAudio } from '../src/audio.mjs';
import { renderVisual } from '../src/visual.mjs';

const exec = promisify(execFile);
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const project = new URL('../godot/playable2d/', import.meta.url);
const examples = new URL('../examples/', import.meta.url);
const usage = 'node tools/playable-2d.mjs [--godot EXECUTÁVEL_ABSOLUTO] [--output PASTA_NOVA] [--capture | --smoke]';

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
  if (log) console.log(log);
}

function roomMasters(recipe) {
  const { room, seed, tiles: { tileWidth, tileHeight, columns, palette } } = recipe;
  const width = room[0].length;
  const symbols = new Map(palette.map(({ symbol }, index) => [symbol, index + 1]));
  const collision = Object.fromEntries(palette.flatMap(({ collision }, i) => collision ? [[i + 1, collision]] : []));
  const cells = room.flatMap((row, y) => {
    if (row.length !== width) throw new Error(`Linha ${y + 1} da sala tem largura inválida.`);
    return Array.from(row, (symbol, x) => {
      const gid = symbols.get(symbol === '.' && (x * 13 + y * 17 + seed) % 11 === 0 ? ':' : symbol);
      if (!gid) throw new Error(`Tile desconhecido em ${x},${y}: ${symbol}`);
      return gid;
    });
  });
  for (const [x, y] of [recipe.spawn, recipe.exit, ...recipe.relays.map(relay => relay.cell)]) {
    if (x < 0 || x >= width || y < 0 || y >= room.length || Object.hasOwn(collision, cells[y * width + x])) {
      throw new Error(`Ponto da sala fora de piso livre: ${x},${y}`);
    }
  }
  const master = { tileWidth, tileHeight, columns, mapWidth: width, mapHeight: room.length,
    tiles: palette.map(({ shapes }) => ({ shapes })), layers: [{ id: 'sala', data: cells }] };
  return { master, collision };
}

// RIFF sampler loops store an inclusive end; the Forge JSON and Godot use a half-open range.
function wavLoop(wav, metadata) {
  for (let offset = 12; offset + 8 <= wav.length;) {
    const bytes = wav.readUInt32LE(offset + 4);
    if (wav.toString('ascii', offset, offset + 4) === 'smpl' && bytes >= 60 && wav.readUInt32LE(offset + 36) === 1) {
      const cueId = wav.readUInt32LE(offset + 44);
      const mode = wav.readUInt32LE(offset + 48);
      const startFrame = wav.readUInt32LE(offset + 52);
      const endFrame = wav.readUInt32LE(offset + 56) + 1;
      const plays = wav.readUInt32LE(offset + 64);
      const loop = metadata.loop;
      if (mode === 0 && plays === 0 && loop && cueId === loop.cueId && startFrame === loop.startFrame && endFrame === loop.endFrame) {
        return { cueId, startFrame, endFrame };
      }
      break;
    }
    offset += 8 + bytes + (bytes & 1);
  }
  throw new Error('O loop WAV da música não corresponde ao marcador Forge.');
}

async function stage(root, folder, masters) {
  const path = join(root, 'assets', folder);
  await mkdir(path, { recursive: true });
  await Promise.all(masters.map(({ name, bytes }) => writeFile(join(path, name), bytes)));
}

async function main() {
  const { values } = parseArgs({ options: { godot: { type: 'string' }, output: { type: 'string' },
    capture: { type: 'boolean' }, smoke: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) { console.log(usage); return; }
  const godot = values.godot ?? process.env.GODOT;
  if (!godot || !isAbsolute(godot)) throw new Error(`${usage}\nInforme o caminho absoluto do Godot 4 (use *_console.exe no Windows).`);
  const capture = values.capture || values.smoke;
  const [recipe, visual, audio] = await Promise.all(['playable2d', 'visual', 'audio'].map(name => json(new URL(`${name}.json`, examples))));
  const { seed, spawn, exit, relays, clips } = recipe;
  const { master, collision } = roomMasters(recipe);
  const { width, height, columns, pivot, layers } = visual.animation2d;
  const music = renderAudio('music', audio.music, seed);
  const marker = wavLoop(music[0].bytes, JSON.parse(music[1].bytes));

  const output = values.output ? resolve(values.output) : null;
  const parent = output ? dirname(output) : resolve(process.env.FORGE_OUTPUT || 'out', 'playable2d');
  await mkdir(parent, { recursive: true });
  const root = output ?? await mkdtemp(join(parent, 'room-'));
  if (output) await mkdir(root);
  console.log(`Projeto Godot: ${root}`);
  await Promise.all([
    ...['project.godot', 'room.tscn', 'room.gd', 'atlas_player.gd', 'smoke.gd'].map(file => copyFile(new URL(file, project), join(root, file))),
    mkdir(join(root, 'captures')),
    stage(root, '', [{ name: 'room.json', bytes: `${JSON.stringify({ spawn, exit, relays, collision, marker }, null, 2)}\n` }]),
    stage(root, 'tiles', renderVisual('tiles', master, seed)),
    stage(root, 'hud', renderVisual('hud', visual.hud, seed)),
    stage(root, 'impact', renderVisual('vfx2d', visual.vfx2d, seed)),
    stage(root, 'impact-audio', renderAudio('sfx', audio.sfx, seed)),
    stage(root, 'music', music),
    ...Object.entries(clips).map(([id, clip]) => stage(root, id,
      renderVisual('animation2d', { width, height, columns, pivot, layers, ...clip }, seed))),
  ]);
  await runGodot(godot, root, ['--headless', '--import'], 'Importação Godot', 40_000);
  const reportPath = join(root, 'captures', 'playable-report.json');
  await runGodot(godot, root, capture ? ['--', '--capture'] : [],
    capture ? `Captura da sala Godot (relatório: ${reportPath})` : 'Sala Godot', capture ? 25_000 : 0);
  if (capture) {
    const report = await json(reportPath);
    if (report.passed !== true) throw new Error(`A prova da sala falhou. Consulte ${reportPath}.`);
    console.log(`Prova da sala: ${join(root, 'captures')}`);
  }
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
