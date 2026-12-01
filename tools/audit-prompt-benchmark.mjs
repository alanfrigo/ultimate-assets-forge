import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';
import sharp from 'sharp';
import { inspectAudio } from '../src/quality/audio.mjs';
import { glbDocument } from '../src/quality/glb.mjs';
import { inspectRaster } from '../src/quality/raster.mjs';
import { inspectSpatial } from '../src/quality/spatial.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const renderer = fileURLToPath(new URL('./audit-prompt-render.py', import.meta.url));
const exec = promisify(execFile);
const defaultBlender = process.platform === 'win32'
  ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Blender Foundation', 'Blender 5.3', 'blender.exe') : 'blender';
const defaultGodot = process.platform === 'win32'
  ? join(repo, 'out/tools/godot-4.7.2/Godot_v4.7.2-stable_win64_console.exe') : 'godot';
const native = {
  sprite: ['sprite.png'], animation2d: ['atlas.png', 'atlas.json'], vfx2d: ['atlas.png', 'atlas.json'],
  hud: ['hud.png', 'hud.json'], tiles: ['tileset.png', 'map.json'], scene2d: ['scene2d.png', 'scene2d.json'],
  mesh: ['asset.glb'], animation3d: ['asset.glb'], vfx3d: ['asset.glb'], scene3d: ['asset.glb'],
  sfx: ['audio.wav'], music: ['audio.wav'],
};
const crew = { sprite: ['asset.png'], sfx: ['asset.wav'] };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => `${JSON.stringify(value, null, 2)}\n`;
const localName = /^[a-z0-9][a-z0-9._-]*\.(?:png|webp|wav|glb|json)$/i;
const reserved = new Set(['run.json', 'audit.json', 'review.png']);
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
function requirePng(bytes) {
  if (!bytes.subarray(0, 8).equals(pngSignature)) throw new Error('Expected PNG signature.');
}
const describe = error => error.code ?? String(error.message).slice(0, 500);

// No discovery outside the fixed matrix, including through junctions/symlinks.
const info = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
async function installed(root, slot) {
  let path = root;
  for (const segment of slot) {
    path = join(path, segment);
    if (!(await info(path))?.isDirectory()) return;
  }
  return path;
}
async function readLocal(directory, name) {
  const path = join(directory, name);
  if (!(await info(path))?.isFile()) throw new Error(`${name}: missing or not a regular file.`);
  return readFile(path);
}
async function publish(directory, name, bytes) {
  const stage = join(directory, `.audit-${randomUUID()}.tmp`);
  try {
    await writeFile(stage, bytes, { flag: 'wx' });
    await rename(stage, join(directory, name));
  } finally {
    await rm(stage, { force: true });
  }
}

const godotProject = `config_version=5
[application]
config/name="Forge prompt benchmark audit"
[rendering]
renderer/rendering_method="gl_compatibility"
[threading]
worker_pool/max_threads=2
`;
const godotProbe = `extends SceneTree

func _initialize() -> void:
    call_deferred("run")

func run() -> void:
    var packed := load("res://asset.glb") as PackedScene
    if packed == null:
        quit(1)
        return
    var instance := packed.instantiate() as Node3D
    if instance == null:
        quit(1)
        return
    root.add_child(instance)
    var meshes := 1 if instance is MeshInstance3D and instance.mesh != null and instance.mesh.get_surface_count() > 0 else 0
    for node in instance.find_children("*", "MeshInstance3D", true, false):
        if node.mesh != null and node.mesh.get_surface_count() > 0:
            meshes += 1
    var clips := []
    for player in instance.find_children("*", "AnimationPlayer", true, false):
        for clip in player.get_animation_list():
            if clip != &"RESET":
                var animation: Animation = player.get_animation(clip)
                clips.append({"seconds": animation.length, "tracks": animation.get_track_count()})
    print("FORGE_PROMPT_SCENE " + JSON.stringify({"meshNodes": meshes, "nodes": 1 + instance.find_children("*", "", true, false).size(), "clips": clips}))
    quit()
`;

async function engine(executable, args, cwd, logDirectory, name, timeout) {
  let status = 'pass', result, detail;
  try {
    result = await exec(executable, args, { cwd, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    result = error;
    status = ['ENOENT', 'EACCES', 'EPERM', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(error.code) || error.killed ? 'unmeasured' : 'fail';
    detail = error.killed ? 'Execution deadline exceeded.' : `Local engine did not finish (${error.code ?? error.signal ?? 'unknown exit'}).`;
  }
  const log = stripVTControlCharacters(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  await publish(logDirectory, `${name}.log`, `${detail ?? 'Engine exited successfully.'}\n${log}`);
  if (status === 'pass' && /^\s*(?:(?:SCRIPT |USER )?ERROR:|(?:Failed to import|Error when importing)\b)/im.test(log)) {
    status = 'fail';
    detail = 'Engine reported an error; see private log.';
  }
  return { status, detail, log };
}

async function verifyGodot(directory, logs, executable, motion, check, metric) {
  await writeFile(join(directory, 'project.godot'), godotProject);
  await writeFile(join(directory, 'verify.gd'), godotProbe);
  const args = ['--headless', '--path', directory];
  const imported = await engine(executable, [...args, '--editor', '--import'], directory, logs, 'godot-import', 60_000);
  const sidecar = imported.status === 'pass' && (await info(join(directory, 'asset.glb.import')))?.isFile();
  check('Godot editor import', imported.status !== 'pass' ? imported.status : sidecar ? 'pass' : 'fail',
    imported.detail ?? (sidecar ? 'Headless editor produced the GLB import sidecar.' : 'Missing GLB import sidecar.'));
  if (!sidecar) {
    check('Godot scene instance', 'unmeasured', 'GLB did not complete headless editor import.');
    return;
  }
  const run = await engine(executable, [...args, '--script', 'res://verify.gd', '--quit-after', '240'], directory, logs, 'godot-instance', 20_000);
  if (run.status !== 'pass') {
    check('Godot scene instance', run.status, run.detail);
    return;
  }
  const line = run.log.split(/\r?\n/).find(row => row.startsWith('FORGE_PROMPT_SCENE '));
  const observed = line && JSON.parse(line.slice('FORGE_PROMPT_SCENE '.length));
  if (!observed?.meshNodes) {
    check('Godot scene instance', 'fail', 'No instantiated Node3D with drawable mesh nodes was observed.');
    return;
  }
  check('Godot scene instance', 'pass', 'PackedScene instantiated into the live headless SceneTree.');
  metric('Godot instantiated nodes', observed.nodes);
  metric('Godot mesh nodes', observed.meshNodes);
  metric('Godot imported clips (excluding RESET)', observed.clips.length);
  for (const [index, { seconds, tracks }] of observed.clips.entries()) {
    metric(`Godot clip ${index + 1} duration (s)`, seconds);
    metric(`Godot clip ${index + 1} tracks`, tracks);
  }
  if (motion) check('Godot imported animation', observed.clips.some(row => row.seconds > 0 && row.tracks > 0) ? 'pass' : 'fail',
    'Requires at least one non-RESET clip with positive duration and tracks.');
}

async function renderBlender(directory, logs, executable, motion, check) {
  const rendered = await engine(executable, ['--background', '--factory-startup', '--disable-autoexec', '-t', '2',
    '--python-exit-code', '1', '--python', renderer, '--', join(directory, 'asset.glb'), motion ? 'motion' : 'static'], directory, logs, 'blender', 180_000);
  if (rendered.status !== 'pass') {
    check('Blender CPU review sheet', rendered.status, rendered.detail);
    return;
  }
  const frames = JSON.parse(await readLocal(directory, 'frames.json'));
  const angles = [['three-quarter', '3/4'], ['front', 'Front'], ['rear', 'Rear']];
  const size = 256, caption = 26, gap = 4, rowHeight = size + caption + gap;
  const rows = [angles];
  if (frames.length > 1) rows.push(frames.map((_, index) => [`frame-${index}`, `${Math.round(100 * index / (frames.length - 1))}%`]));
  const width = Math.max(...rows.map(row => row.length)) * (size + gap) - gap;
  const height = rows.length * rowHeight - gap;
  const panels = [];
  const labels = [];
  for (const [row, entries] of rows.entries()) {
    const start = Math.floor((width - entries.length * (size + gap) + gap) / 2);
    for (const [col, [name, label]] of entries.entries()) {
      const left = start + col * (size + gap), top = row * rowHeight;
      panels.push({ input: join(directory, `${name}.png`), left, top });
      labels.push(`<text x="${left + size / 2}" y="${top + size + 18}">${label}</text>`);
    }
  }
  panels.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><g fill="#edf1f6" font-family="sans-serif" font-size="13" text-anchor="middle">${labels.join('')}</g></svg>`), left: 0, top: 0 });
  const preview = await sharp({ create: { width, height, channels: 3, background: '#242a33' } }).composite(panels).png().toBuffer();
  check('Blender CPU review sheet', motion && frames.length < 2 ? 'unmeasured' : 'pass',
    `Three angles, same framing, Cycles CPU at two threads.${motion ? frames.length > 1 ? ' Four samples from the enabled clip; stills do not prove smooth playback.' : ' No animation frame range was observed.' : ''}`);
  return preview;
}

async function spatial(primary, settings, check, metric, record) {
  const { kind, slot, blender, godot, privateRoot } = settings;
  const motion = kind === 'animation3d' || kind === 'vfx3d';
  const { json } = glbDocument(primary);
  const embedded = [...(json.buffers ?? []), ...(json.images ?? [])].every(row => row.uri === undefined || /^data:/i.test(row.uri));
  check('Self-contained GLB', embedded ? 'pass' : 'fail', embedded ? 'No external resource URI.' : 'External resources must not be fetched during audit.');
  record(inspectSpatial(primary, { kind, expectMotion: motion }));
  const logs = join(privateRoot, ...slot, hash(primary));
  if (!embedded) {
    check('Godot editor import', 'unmeasured', 'Requires a self-contained GLB.');
    check('Blender CPU review sheet', 'unmeasured', 'Requires a self-contained GLB.');
    return;
  }
  await mkdir(logs, { recursive: true });
  const directory = await mkdtemp(join(tmpdir(), 'forge-prompt-audit-'));
  try {
    await writeFile(join(directory, 'asset.glb'), primary);
    try {
      await verifyGodot(directory, logs, godot, motion, check, metric);
    } catch (error) {
      check('Godot witness', 'unmeasured', describe(error));
    }
    try {
      return await renderBlender(directory, logs, blender, motion, check);
    } catch (error) {
      check('Blender CPU review sheet', 'fail', describe(error));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function audit(directory, receiptBytes, settings) {
  const { slot, kind, media, sidecar } = settings;
  const [provider, , arm] = slot;
  const report = { schemaVersion: 1, sha256: null, status: 'unmeasured', checks: [], metrics: [] };
  const check = (name, status, detail = 'Verified by the technical inspector.') => report.checks.push({ name, status, detail });
  const metric = (label, value) => report.metrics.push({ label, value });
  const record = (evidence, skip) => {
    for (const row of evidence.checks) {
      if (row.status !== 'not_applicable' && row.label !== skip) check(row.label, row.status, row.detail);
    }
    for (const row of evidence.metrics) metric(row.unit ? `${row.label} (${row.unit})` : row.label, row.value);
  };
  let reference = false, preview;
  try {
    const receipt = JSON.parse(receiptBytes);
    if (receipt.schemaVersion !== 1 || receipt.provider !== provider || receipt.kind !== kind || receipt.arm !== arm || !Array.isArray(receipt.artifacts)) {
      throw new Error('Receipt does not match the installed benchmark slot.');
    }
    const ready = receipt.status === 'ready';
    reference = provider === 'comfy' && receipt.status === 'reference-only';
    if (!ready && !reference) check('Producer receipt', receipt.status === 'failed' ? 'fail' : 'unmeasured', `No ready native delivery (${receipt.status === 'failed' ? 'failed' : 'not ready'}).`);
    const primaryName = reference ? receipt.artifacts.some(row => row?.name === 'reference.webp') ? 'reference.webp' : 'reference.png' : media;
    const contents = new Map();
    const seen = new Set();
    let verified = 0;
    for (const row of receipt.artifacts) {
      const name = row?.name;
      if (typeof name !== 'string' || !localName.test(name) || reserved.has(name.toLowerCase()) || seen.has(name.toLowerCase()) ||
          !Number.isSafeInteger(row.bytes) || row.bytes < 1 || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)) {
        check('Artifact manifest entry', 'fail', 'Invalid or duplicate artifact binding.');
        continue;
      }
      seen.add(name.toLowerCase());
      try {
        const bytes = await readLocal(directory, name);
        const sha256 = hash(bytes);
        if (name === primaryName) report.sha256 = sha256;
        if (bytes.length !== row.bytes || sha256 !== row.sha256) throw new Error(`${name}: actual bytes or SHA-256 differ from the receipt.`);
        verified++;
        if (name === primaryName || name === sidecar) contents.set(name, bytes);
      } catch (error) {
        check('Artifact bytes and SHA-256', 'fail', describe(error));
      }
    }
    if (verified && verified === receipt.artifacts.length) check('Artifact bytes and SHA-256', 'pass', `${verified} declared artifact(s) match.`);
    const primary = contents.get(primaryName);
    if ((ready || reference) && !primary) check('Primary artifact', 'fail', `Missing verified ${primaryName}.`);
    if (reference && primary) {
      if (primaryName === 'reference.webp') {
        const image = sharp(primary, { animated: true });
        const { format, width, pageHeight, pages } = await image.metadata();
        if (format !== 'webp' || !(pages > 1)) throw new Error('Expected an animated WebP reference.');
        await image.stats();
        metric('Reference width (px)', width);
        metric('Reference frame height (px)', pageHeight);
        metric('Reference frames', pages);
        check('Animated reference decode', 'pass', 'Decoded as an animated WebP; not a validated Forge frame atlas.');
      } else {
        requirePng(primary);
        record(await inspectRaster(primary, { kind: 'sprite' }), 'Forge sidecar');
      }
      check('Native playability', 'unmeasured', 'Comfy reference image only; no playable native artifact is being attested.');
    } else if (ready && primary) {
      if (media.endsWith('.png')) {
        requirePng(primary);
        const metadata = sidecar && contents.has(sidecar) ? JSON.parse(contents.get(sidecar)) : undefined;
        if (sidecar && metadata === undefined) check('Required sidecar', 'fail', `Missing verified ${sidecar}.`);
        record(await inspectRaster(primary, { kind, metadata, options: { loop: kind === 'animation2d' } }), sidecar ? undefined : 'Forge sidecar');
      } else if (media.endsWith('.wav')) {
        record(inspectAudio(primary, { kind, options: { requiresLoop: kind === 'music' } }));
        metric('Audio review limitation', 'PCM measurements do not establish perceived loudness, identity, masking, audible clicks or a clean loop. Listen to the original WAV; for music, listen across a repeated seam.');
      } else {
        preview = await spatial(primary, settings, check, metric, record);
      }
    }
  } catch (error) {
    check('Artifact inspection', 'fail', describe(error));
  }
  report.status = report.checks.some(row => row.status === 'fail') ? 'fail'
    : reference ? 'reference-only' : report.checks.some(row => row.status === 'unmeasured') ? 'unmeasured' : 'pass';
  if (preview) {
    await publish(directory, 'review.png', preview);
    report.preview = { name: 'review.png', bytes: preview.length, sha256: hash(preview) };
  }
  await publish(directory, 'audit.json', encode(report));
  return report.status;
}

async function main() {
  const { values } = parseArgs({ options: {
    root: { type: 'string' }, 'private-root': { type: 'string' }, provider: { type: 'string' },
    kind: { type: 'string' }, arm: { type: 'string' }, blender: { type: 'string' }, godot: { type: 'string' },
    'missing-only': { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node tools/audit-prompt-benchmark.mjs [--root SLOT_ROOT] [--private-root LOG_ROOT] [--provider PROVIDER] [--kind KIND] [--arm ARM] [--missing-only] [--blender EXE] [--godot EXE]');
    return;
  }
  const root = resolve(values.root ?? join(process.env.FORGE_OUTPUT ?? join(repo, 'out'), 'benchmark', 'prompt-workflow'));
  const privateRoot = resolve(values['private-root'] ?? join(repo, 'out/prepared/prompt-benchmark/audit'));
  const absoluteExe = path => /[\\/]/.test(path) ? resolve(path) : path;
  const engines = {
    blender: absoluteExe(values.blender ?? process.env.BLENDER ?? defaultBlender),
    godot: absoluteExe(values.godot ?? process.env.GODOT ?? defaultGodot),
  };
  const slots = ['claude', 'codex', 'comfy', 'solo', 'crew'].flatMap(provider => {
    const workflow = provider === 'solo' || provider === 'crew';
    return Object.entries(workflow ? crew : native).flatMap(([kind, [media, sidecar]]) => (workflow ? ['workflow'] : ['simple', 'enhanced'])
      .map(arm => ({ slot: [provider, kind, arm], kind, media: provider === 'comfy' && kind === 'sprite' ? 'image.png' : media, sidecar })));
  });
  const selected = slots.filter(({ slot }) => [values.provider, values.kind, values.arm].every((value, i) => value === undefined || value === slot[i]));
  if (!selected.length) throw new Error('No benchmark slots match the selected filters.');
  const relativePrivate = privateRoot.replaceAll('\\', '/').toLowerCase();
  const relativePublic = root.replaceAll('\\', '/').toLowerCase();
  if (relativePrivate === relativePublic || relativePrivate.startsWith(`${relativePublic}/`)) throw new Error('Private logs must be outside the slot root.');
  let count = 0;
  for (const settings of selected) {
    const directory = await installed(root, settings.slot);
    if (!directory || !(await info(join(directory, 'run.json')))?.isFile()) continue;
    if (values['missing-only'] && (await info(join(directory, 'audit.json')))?.isFile()) continue;
    const receipt = await readLocal(directory, 'run.json');
    const status = await audit(directory, receipt, { ...settings, ...engines, privateRoot });
    console.log(`${settings.slot.join('/')}: ${status}`);
    count++;
  }
  console.log(`Audited ${count} installed slot(s).`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
