import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';
import sharp from 'sharp';
import { glbDocument } from '../src/quality/glb.mjs';
import { inspectSpatial } from '../src/quality/spatial.mjs';
import { inspectTexture } from '../src/quality/texture.mjs';

const scripts = new URL('./blender-mcp-witness/', import.meta.url);
const runFile = promisify(execFile);
const runtimePrefix = 'FORGE_MCP_GODOT ';
const method = 'Headless editor import → ResourceLoader PackedScene → instantiate in a live SceneTree';
const engineError = /^\s*(?:(?:SCRIPT |USER )?ERROR:|(?:Failed to import|Error when importing)\b)/im;
const providers = ['claude', 'codex'];
const repetitions = ['1', '2'];
const views = [['three-quarter', 'FRONT 3/4'], ['front', 'FRONT · +Z'], ['rear', 'REAR · −Z']];
const metric = (report, label) => report.metrics.find(row => row.label === label)?.value ?? null;
const statusOf = checks => checks.some(row => row.status === 'fail') ? 'fail'
  : checks.some(row => row.status === 'unmeasured') ? 'unmeasured' : 'pass';
const passFail = value => value ? 'pass' : 'fail';
const present = async path => (await stat(path).catch(error => {
  if (error.code !== 'ENOENT') throw error;
}))?.isFile() ?? false;

async function run(executable, args, cwd, timeout, detectError) {
  const started = performance.now();
  let log, status = 'pass', detail;
  try {
    const { stdout, stderr } = await runFile(executable, args, { cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    log = stripVTControlCharacters(`${stdout}\n${stderr}`);
    if (detectError?.test(log)) {
      status = 'fail';
      detail = 'The engine reported an error even though it exited with code 0.';
    }
  } catch (error) {
    log = stripVTControlCharacters(`${error.stdout ?? ''}\n${error.stderr ?? ''}`);
    status = error.code === 'ENOENT' || error.code === 'EACCES' || error.killed ? 'unmeasured' : 'fail';
    detail = error.killed ? 'The engine exceeded its execution deadline.' : `The engine did not complete (${error.code ?? error.signal ?? 'no exit code'}).`;
  }
  return { status, detail, log, seconds: Math.round(performance.now() - started) / 1000 };
}

async function verifyGodot(executable, project) {
  await Promise.all([
    copyFile(new URL('verify.gd', scripts), join(project, 'verify.gd')),
    writeFile(join(project, 'project.godot'), 'config_version=5\n[application]\nconfig/name="Forge paired witness"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n[threading]\nworker_pool/max_threads=2\n'),
  ]);
  const report = { method, imported: null, instantiated: null, importSeconds: null, instantiateSeconds: null };
  const args = ['--headless', '--path', project];
  const imported = await run(executable, [...args, '--editor', '--import'], project, 60000, engineError);
  report.importSeconds = imported.seconds;
  if (imported.status !== 'pass') return { ...report, status: imported.status,
    imported: imported.status === 'fail' ? false : null, detail: `Editor import: ${imported.detail}` };
  report.imported = await present(join(project, 'asset.glb.import'));
  if (!report.imported) return { ...report, status: 'fail', detail: 'Editor import did not create the GLB import sidecar.' };

  const runtime = await run(executable, [...args, '--script', 'res://verify.gd', '--quit-after', '240'], project, 20000, engineError);
  report.instantiateSeconds = runtime.seconds;
  const rows = runtime.log.split(/\r?\n/).filter(line => line.startsWith(runtimePrefix));
  const observed = rows.length === 1 ? JSON.parse(rows[0].slice(runtimePrefix.length)) : null;
  if (runtime.status !== 'pass') return { ...report, ...observed, status: runtime.status,
    detail: observed?.error ?? `Runtime instantiation: ${runtime.detail}` };
  if (!observed?.instantiated) return { ...report, ...observed, status: 'fail', detail: 'The runtime did not report an instantiated Node3D.' };
  return { ...report, ...observed, status: 'pass' };
}

async function renderReview(executable, project, output) {
  const result = await run(executable, ['--background', '--factory-startup', '--disable-autoexec', '-t', '2',
    '--python-exit-code', '1', '--python', fileURLToPath(new URL('render.py', scripts)), '--', join(project, 'asset.glb')], project, 120000);
  if (result.status !== 'pass') return result;
  const size = 320, footer = 34, gutter = 4;
  const panels = views.map(([file], i) => ({ input: join(project, `${file}.png`), left: i * (size + gutter), top: 0 }));
  if (!(await Promise.all(panels.map(panel => present(panel.input)))).every(Boolean)) {
    return { status: 'fail', detail: 'Blender did not produce all three PNG views.' };
  }
  const width = panels.length * size + (panels.length - 1) * gutter;
  const captions = views.map(([, label], i) => `<text x="${i * (size + gutter) + size / 2}" y="22">${label}</text>`).join('');
  panels.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${footer}"><g fill="#edf1f6" font-family="sans-serif" font-size="13" text-anchor="middle" letter-spacing="1">${captions}</g></svg>`), left: 0, top: size });
  await sharp({ create: { width, height: size + footer, channels: 3, background: '#242a33' } }).composite(panels).png().toFile(output);
  return { status: 'pass', detail: 'Cycles CPU, 2 render threads; left to right: front three-quarter, +Z front, −Z rear.' };
}

function checkRuntime(witness, check, plan) {
  const data = witness.godot;
  if (data.status !== 'pass') {
    check('Godot import and instantiation', data.status, data.detail);
    check('Bottom-center pivot', 'unmeasured', 'No instantiated Godot bounds and origin.');
    return;
  }
  const delta = Math.max(1e-5, (witness.height ?? 0) * 1e-5);
  const valid = data.triangles > 0 && data.invalidSurfaces === 0 && data.zeroAreaTriangles === 0 && data.cameraLightNodes === 0 && data.height !== null;
  const comparable = witness.triangles !== null && witness.height !== null;
  const agrees = comparable && data.triangles === witness.triangles && Math.abs(data.height - witness.height) <= delta;
  data.status = !valid || (comparable && !agrees) ? 'fail' : agrees ? 'pass' : 'unmeasured';
  check('Godot import and instantiation', data.status, `${data.meshInstances} mesh nodes, ${data.surfaces} surfaces, ${data.triangles} triangles, ${data.height ?? 'unknown'} m height; ` +
    `${data.invalidSurfaces} invalid surfaces, ${data.zeroAreaTriangles} zero-area world triangles, ${data.cameraLightNodes} camera/light nodes. ` +
    (agrees ? 'Triangle count and height agree with the GLB.' : comparable ? 'Triangle count or height does not agree with the GLB.' : 'GLB triangle count or height unavailable.'));

  const tolerance = Math.max(plan.height * 0.02, 0.005);
  const { bottomCenter: bottom, rootOrigin: pivot } = data;
  if (bottom === null || !pivot?.every(Number.isFinite) || !bottom.every(Number.isFinite)) {
    check('Bottom-center pivot', 'unmeasured', 'No finite instantiated bounds and origin.');
    return;
  }
  const offset = Math.hypot(...bottom.map((value, axis) => value - pivot[axis]));
  const originOffset = Math.hypot(...pivot);
  check('Bottom-center pivot', passFail(offset <= tolerance && originOffset <= tolerance),
    `Imported bottom center is ${offset.toFixed(6)} m from the instance pivot; the pivot is ${originOffset.toFixed(6)} m from GLB origin (maximum ${tolerance} m for each).`);
}

const defaults = {
  blender: process.env.BLENDER ?? (process.platform === 'win32' ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Blender Foundation', 'Blender 5.3', 'blender.exe') : 'blender'),
  godot: process.env.GODOT ?? (process.platform === 'win32'
    ? fileURLToPath(new URL('../out/tools/godot-4.7.2/Godot_v4.7.2-stable_win64_console.exe', import.meta.url)) : 'godot'),
};

export async function witnessSlot(directory, plan, engines = defaults, {
  assetName = 'asset.glb', reportName = 'witness.json', render = true, expectedSha256,
} = {}) {
  const asset = await readFile(join(directory, assetName)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!asset) return null;
  const witness = { schemaVersion: 1, status: null, checks: [], triangles: null, height: null, textures: null,
    bytes: asset.length, sha256: createHash('sha256').update(asset).digest('hex'), godot: { status: 'unmeasured', method } };
  if (expectedSha256 !== undefined && witness.sha256 !== expectedSha256) {
    throw new Error(`${assetName} does not match its expected SHA-256.`);
  }
  const check = (name, status, detail) => witness.checks.push({ name, status, detail });
  let json, selfContained = false;
  try {
    ({ json } = glbDocument(asset));
    const lightExtension = 'KHR_lights_punctual';
    const images = json.images ?? [], nodes = json.nodes ?? [], cameras = json.cameras ?? [];
    const lights = json.extensions?.[lightExtension]?.lights ?? [];
    if (![images, nodes, cameras, lights].every(Array.isArray)) throw new Error('GLB image, node, camera and punctual light lists must be arrays.');
    const hasCameras = cameras.length > 0 || nodes.some(node => node.camera !== undefined);
    const hasLights = lights.length > 0 || nodes.some(node => node.extensions?.[lightExtension]);
    check('No cameras or lights', passFail(!hasCameras && !hasLights), !hasCameras && !hasLights ? 'No GLB camera or punctual light declarations.' : 'GLB contains a camera or punctual light.');
    const inline = resource => resource?.uri === undefined || /^data:/i.test(resource.uri);
    selfContained = (json.buffers ?? []).every(inline) && images.every(inline);
    check('Self-contained GLB', passFail(selfContained), selfContained ? 'No external resource references.' : 'External resources are not accessed by the witness.');
  } catch (error) {
    check('GLB structure', 'fail', error.message);
  }
  if (json) {
    try {
      const data = inspectSpatial(asset);
      witness.triangles = metric(data, 'Active scene triangles (ordinary nodes)');
      witness.height = metric(data, 'Active scene base-mesh span Y');
      for (const { label, status, detail } of data.checks) {
        if (['Geometry coverage', 'Mesh indices', 'Geometric degeneracy', 'Scene scale coverage'].includes(label) || status === 'fail') {
          check(label, status === 'warn' ? 'pass' : status, detail);
        }
      }
      const area = metric(data, 'Unique accessor triangle area (mesh-local)');
      if (area !== null && !(area > 0 && Number.isFinite(area))) check('Mesh-local triangle area', 'fail', 'No finite positive area in decoded triangles.');
    } catch (error) {
      check('GLB geometry', 'fail', error.message);
    }
    try {
      const data = await inspectTexture(asset);
      witness.textures = metric(data, 'Decoded texture images');
      const declared = metric(data, 'Texture images');
      const issues = declared > witness.textures
        ? data.checks.filter(row => row.status === 'unmeasured').map(row => `${row.label}: ${row.detail}`)
        : [];
      check('Texture decoding', declared === witness.textures ? 'pass' : 'unmeasured', declared === 0
        ? 'No embedded images; material-only PBR is valid.' : `${witness.textures} of ${declared} images decoded.${issues.length ? ` ${issues.join('; ')}` : ''}`);
    } catch (error) {
      check('Texture decoding', 'fail', error.message);
    }
  }
  check('Triangle budget', witness.triangles === null ? 'unmeasured' : passFail(witness.triangles > 0 && witness.triangles <= plan.triangles),
    `${witness.triangles ?? 'Unavailable'} active-scene triangles; maximum ${plan.triangles} and at least one required.`);
  const minimum = plan.height - plan.heightTolerance, maximum = plan.height + plan.heightTolerance;
  check('Exact planned height', witness.height === null ? 'unmeasured' : passFail(witness.height > 0 && witness.height >= minimum && witness.height <= maximum),
    `GLB Y span ${witness.height ?? 'unavailable'} m; target ${plan.height} m ± ${plan.heightTolerance} m.`);

  const review = join(directory, 'review.png');
  const stagedReview = render ? join(directory, `.review-${randomUUID()}.png`) : null;
  const stagedReport = join(directory, `.witness-${randomUUID()}.json`);
  let staged;
  try {
    if (selfContained) {
      staged = await mkdtemp(join(tmpdir(), 'forge-paired-witness-'));
      await writeFile(join(staged, 'asset.glb'), asset);
      witness.godot = await verifyGodot(engines.godot, staged);
      checkRuntime(witness, check, plan);
      if (render) {
        const rendered = await renderReview(engines.blender, staged, stagedReview);
        check('Review contact sheet', rendered.status, rendered.detail);
        if (rendered.status === 'pass') {
          witness.reviewSha256 = createHash('sha256').update(await readFile(stagedReview)).digest('hex');
          await rename(stagedReview, review);
        } else await rm(review, { force: true });
      }
    } else {
      witness.godot.detail = 'No self-contained GLB to import.';
      checkRuntime(witness, check, plan);
      if (render) {
        check('Review contact sheet', 'unmeasured', 'No self-contained GLB to render.');
        await rm(review, { force: true });
      }
    }
    witness.status = statusOf(witness.checks);
    await writeFile(stagedReport, `${JSON.stringify(witness, null, 2)}\n`, { flag: 'wx' });
    await rename(stagedReport, join(directory, reportName));
  } finally {
    await Promise.all([
      stagedReview && rm(stagedReview, { force: true }),
      rm(stagedReport, { force: true }),
    ]);
    if (staged) await rm(staged, { recursive: true, force: true });
  }
  return witness;
}

async function main() {
  const { values } = parseArgs({ options: {
    case: { type: 'string' }, provider: { type: 'string' }, repeat: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node tools/blender-mcp-witness.mjs [--case ID] [--provider claude|codex] [--repeat 1|2]\nEnvironment: BLENDER and GODOT executable paths; FORGE_OUTPUT output root (default: out).');
    return;
  }
  const { cases } = JSON.parse(await readFile(new URL('../examples/blender-mcp-pairs.json', import.meta.url), 'utf8'));
  if (values.case !== undefined && !cases.some(plan => plan.id === values.case)) throw new Error(`Unknown case: ${values.case}`);
  if (values.provider !== undefined && !providers.includes(values.provider)) throw new Error('--provider must be claude or codex.');
  if (values.repeat !== undefined && !repetitions.includes(values.repeat)) throw new Error('--repeat must be 1 or 2.');
  const root = resolve(process.env.FORGE_OUTPUT ?? fileURLToPath(new URL('../out/', import.meta.url)), 'benchmark', 'pipelines-3d', 'mcp-pairs');
  for (const plan of cases) {
    if (values.case !== undefined && plan.id !== values.case) continue;
    for (const provider of values.provider ? [values.provider] : providers) {
      for (const repeat of values.repeat ? [values.repeat] : repetitions) {
        const slot = `${plan.id}/${provider}/r${repeat}`;
        const report = await witnessSlot(join(root, slot), plan);
        console.log(`${slot}: ${report?.status ?? 'unmeasured (no asset.glb)'}`);
        if (report?.status === 'fail') process.exitCode = 1;
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
