import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';

const exec = promisify(execFile);
const project = new URL('../godot/measurement/', import.meta.url);
const portableWindows = fileURLToPath(new URL('../out/tools/godot-4.7.2/Godot_v4.7.2-stable_win64_console.exe', import.meta.url));
const preparedNames = ['chest-8k', 'painted-12k', 'biped-skinned'];
const renderers = ['gl_compatibility', 'mobile', 'forward_plus'];
const reportPrefix = 'FORGE_ENGINE_MEASUREMENT ';
const frameColumns = ['wallFrameMs', 'drawCalls', 'primitives', 'renderedObjects'];
const memoryCounters = ['videoBytes', 'textureBytes', 'bufferBytes', 'staticBytes'];
const phases = ['baseline', 'loaded'];
const assetName = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const budgetKeys = ['importedTriangles', 'glbBytes', 'medianDrawCalls', 'maxTextureEdge'];
const usage = `Usage: node tools/measure-engine.mjs [options]
  --godot ABS_EXE          Godot 4 editor executable (GODOT, Windows portable, or godot on PATH)
  --input-dir DIR          Directory of prepared GLBs (out/prepared/final)
  --asset NAME=FILE        Benchmark explicit GLBs instead of chest-8k, painted-12k, biped-skinned; repeatable
  --original NAME=FILE     Add an optional original GLB to the same comparison; repeatable
  --output NEW_DIR         Write engine-report.json, models and captures here (default: fresh out/engine/measurement-* directory)
  --repeats N              Fresh Godot processes per asset (3)
  --warmup N               Discard this many rendered frames per phase (30)
  --frames N               Sample this many rendered frames per phase (60)
  --width N --height N     Offscreen viewport dimensions (960 × 540)
  --renderer METHOD        gl_compatibility (default), mobile, or forward_plus
  --clip NAME              Animate this exact imported clip on both explicit --asset GLBs
  --instances N            Independently skinned actors per asset with --clip (1–64, default 1)
  --pose-time SECONDS      Shared fixed capture pose with --clip (default: 25% of the shorter clip)
  --no-capture             Skip the separate native viewport screenshot pass
  --budgets FILE           Evaluate per-asset caps from JSON (see examples/engine-budgets.json)
  --fail-on-budget         Exit 2 after writing the report if any measured cap fails

The import stage is headless; measurements require a working graphical renderer and display.
Animated mode requires two --asset options and at least two sampled frames. The same fixed
pose schedule and camera grid are used for both assets. Pose captures show one actor per
asset at the same clip time and with the same camera framing; --no-capture skips them.
Budget files map asset names to { profile, caps }. Asset caps override named profiles.
Available caps: importedTriangles, glbBytes, medianDrawCalls (loaded viewport p50), maxTextureEdge (largest reported material texture edge).
An asset not run or a texture dimension not available is unmeasured, not a budget failure.
Example: node tools/measure-engine.mjs --budgets examples/engine-budgets.json --fail-on-budget`;

const options = {
  help: { type: 'boolean' },
  godot: { type: 'string' },
  'input-dir': { type: 'string' },
  output: { type: 'string' },
  asset: { type: 'string', multiple: true },
  original: { type: 'string', multiple: true },
  repeats: { type: 'string' },
  warmup: { type: 'string' },
  frames: { type: 'string' },
  width: { type: 'string' },
  height: { type: 'string' },
  renderer: { type: 'string' },
  clip: { type: 'string' },
  instances: { type: 'string' },
  'pose-time': { type: 'string' },
  'no-capture': { type: 'boolean' },
  budgets: { type: 'string' },
  'fail-on-budget': { type: 'boolean' },
};

function count(values, name, fallback, min, max) {
  const value = values[name] === undefined ? fallback : Number(values[name]);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`--${name} must be an integer from ${min} through ${max}.`);
  return value;
}

function input(value, kind) {
  const equals = value.indexOf('=');
  const name = value.slice(0, equals);
  const path = value.slice(equals + 1);
  if (equals < 1 || !assetName.test(name) || extname(path).toLowerCase() !== '.glb') {
    throw new Error(`--${kind} must be NAME=FILE.glb with a lowercase alphanumeric name (hyphens and underscores allowed): ${value}`);
  }
  return { name, kind, path: resolve(path) };
}

function budgetObject(value, where, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} must be an object.`);
  for (const key of Object.keys(value)) {
    if (fields && !fields.includes(key)) throw new Error(`${where} has an unknown field: ${key}.`);
  }
  return value;
}

function budgetCaps(value, where) {
  for (const [key, limit] of Object.entries(budgetObject(value, where, budgetKeys))) {
    if (!Number.isFinite(limit) || limit < 0 || (key !== 'medianDrawCalls' && !Number.isSafeInteger(limit))) {
      throw new Error(`${where}.${key} must be a nonnegative ${key === 'medianDrawCalls' ? 'number' : 'safe integer'}.`);
    }
  }
  return value;
}

async function readBudgets(file) {
  const path = resolve(file);
  let data;
  try {
    data = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read budget file ${path}: ${error.message}`, { cause: error });
  }
  const label = `Budget file ${path}`;
  const document = budgetObject(data, label, ['profiles', 'assets']);
  const profiles = new Map();
  if (document.profiles !== undefined) {
    for (const [name, caps] of Object.entries(budgetObject(document.profiles, `${label}: profiles`))) {
      if (!assetName.test(name)) throw new Error(`${label}: invalid profile name: ${name}.`);
      profiles.set(name, budgetCaps(caps, `${label}: profiles.${name}`));
    }
  }
  const entries = Object.entries(budgetObject(document.assets, `${label}: assets`));
  if (!entries.length) throw new Error(`${label}: assets must contain at least one asset budget.`);
  const rules = entries.map(([name, value]) => {
    const where = `${label}: assets.${name}`;
    if (!assetName.test(name)) throw new Error(`${where} is not a valid asset name.`);
    const { profile, caps } = budgetObject(value, where, ['profile', 'caps']);
    if (profile !== undefined && !profiles.has(profile)) throw new Error(`${where} references an unknown profile: ${JSON.stringify(profile)}.`);
    const limits = { ...profiles.get(profile), ...(caps === undefined ? {} : budgetCaps(caps, `${where}.caps`)) };
    if (!Object.keys(limits).length) throw new Error(`${where} must resolve to at least one cap.`);
    return { name, profile: profile ?? null, limits };
  });
  return { path, rules };
}

function textureMaxEdge(textures) {
  if (!textures?.length) return null;
  let edge = 0;
  for (const { width, height } of textures) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null;
    edge = Math.max(edge, width, height);
  }
  return edge;
}

function evaluateBudgets(budgets, assets, failOnBudget) {
  const byName = new Map(assets.map(asset => [asset.name, asset]));
  const counts = { passed: 0, failed: 0, unmeasured: 0 };
  const statusOf = totals => totals.failed ? 'failed' : totals.unmeasured ? 'unmeasured' : 'passed';
  const results = budgets.rules.map(({ name, profile, limits }) => {
    const asset = byName.get(name);
    const actual = asset && {
      importedTriangles: asset.inventory?.triangles,
      glbBytes: asset.glbBytes,
      medianDrawCalls: asset.summary.loaded.drawCalls.p50,
      maxTextureEdge: Object.hasOwn(limits, 'maxTextureEdge') ? textureMaxEdge(asset.inventory?.textures) : null,
    };
    const totals = { passed: 0, failed: 0, unmeasured: 0 };
    const caps = Object.fromEntries(Object.entries(limits).map(([key, limit]) => {
      const observed = actual?.[key];
      const status = Number.isFinite(observed) ? (observed <= limit ? 'passed' : 'failed') : 'unmeasured';
      totals[status]++;
      counts[status]++;
      return [key, status === 'unmeasured' ? {
        limit, observed: null, status,
        reason: !asset ? 'asset-not-selected' : key === 'maxTextureEdge' ? 'no-complete-texture-dimensions' : 'metric-unavailable',
      } : { limit, observed, status }];
    }));
    return [name, { profile, status: statusOf(totals), caps }];
  });
  return { path: budgets.path, failOnBudget, status: statusOf(counts), counts, assets: Object.fromEntries(results) };
}

async function stageAsset(projectDir, entry, index) {
  const file = `${index}.glb`;
  const stagedPath = join(projectDir, 'assets', file);
  const digest = createHash('sha256');
  let glbBytes = 0;
  await pipeline(createReadStream(entry.path), async function* (chunks) {
    for await (const chunk of chunks) {
      digest.update(chunk);
      glbBytes += chunk.length;
      yield chunk;
    }
  }, createWriteStream(stagedPath));
  return { ...entry, stagedPath, glbBytes, sha256: digest.digest('hex'), resource: `res://assets/${file}` };
}

async function runGodot(godot, projectDir, renderer, label, args) {
  let result;
  try {
    result = await exec(godot, ['--path', projectDir, '--rendering-method', renderer, ...args], {
      timeout: 120_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Godot was not found. Set GODOT or pass --godot with the Godot 4 editor executable.');
    const log = stripVTControlCharacters(`${error.stdout ?? ''}\n${error.stderr ?? ''}`).trim();
    throw new Error(`${label}: ${error.message}${log ? `\n${log}` : ''}`, { cause: error });
  }
  const log = stripVTControlCharacters(`${result.stdout}\n${result.stderr}`).trim();
  if (/^\s*(?:(?:SCRIPT |USER )?ERROR:|(?:Failed to import|Error when importing)\b)/im.test(log)) {
    throw new Error(`${label}: Godot reported an error.\n${log}`);
  }
  return log;
}

function readReport(log, label) {
  const lines = log.split(/\r?\n/).filter(line => line.startsWith(reportPrefix));
  if (lines.length !== 1) throw new Error(`${label}: Godot did not emit one measurement report.\n${log}`);
  return JSON.parse(lines[0].slice(reportPrefix.length));
}

function animationRequest(values, config) {
  const { clip, instances, 'pose-time': poseTime } = values;
  if (clip === undefined) {
    if (instances !== undefined || poseTime !== undefined) throw new Error('--instances and --pose-time require --clip NAME.');
    return null;
  }
  if (!clip.trim() || clip !== clip.trim()) throw new Error('--clip must be an exact, nonempty imported animation name.');
  if (values.asset?.length !== 2 || values.original?.length || values['input-dir'] !== undefined) {
    throw new Error('--clip requires exactly two explicit --asset NAME=FILE.glb options, without --original or --input-dir.');
  }
  if (config.frames < 2) throw new Error('--clip requires --frames of at least 2 to verify sampled bone movement.');
  const captureTimeSeconds = poseTime === undefined ? null : Number(poseTime);
  if (poseTime !== undefined && (!config.capture || !poseTime.trim() || !Number.isFinite(captureTimeSeconds) || captureTimeSeconds < 0)) {
    throw new Error('--pose-time requires captures and a finite, nonnegative value in seconds.');
  }
  return { clip, instances: count(values, 'instances', 1, 1, 64),
    poseSteps: Math.min(config.frames, 60), capture: config.capture, captureTimeSeconds };
}

function validateSample(sample, config, label) {
  if (sample.engine?.displayServer === 'headless' || sample.engine?.renderer !== config.renderer ||
      sample.stage?.viewport?.[0] !== config.width || sample.stage?.viewport?.[1] !== config.height) {
    throw new Error(`${label}: Godot did not render with the requested graphical renderer and viewport. ` +
      `Observed: ${JSON.stringify({ engine: sample.engine, viewport: sample.stage?.viewport })}`);
  }
  for (const phase of phases) {
    const data = sample[phase];
    if (data?.frames?.length !== config.frames || !data.frames.every(row =>
      row.length === frameColumns.length && row.every(Number.isFinite) && row[0] > 0 &&
      row.slice(1).every(value => Number.isInteger(value) && value >= 0) &&
      (phase !== 'loaded' || (row[1] > 0 && row[2] > 0)))) {
      throw new Error(`${label}: ${phase} did not yield ${config.frames} real timed frames with valid viewport counters. ` +
        'Keep the graphical session active and check the renderer; headless or dummy counters are not supported.');
    }
    if (!memoryCounters.every(key => Number.isSafeInteger(data.memory?.[key]) && data.memory[key] >= 0)) {
      throw new Error(`${label}: ${phase} did not yield valid Godot memory counters.`);
    }
  }
  if (!memoryCounters.some(key => sample.loaded.memory[key] > 0)) {
    throw new Error(`${label}: Godot reported no nonzero memory counter; use a graphical editor build with allocation accounting.`);
  }
  if (config.animation) {
    const { clip, instances } = config.animation;
    const expectedPrimitives = sample.inventory.triangles * instances;
    if (sample.animation?.clip !== clip || sample.animation?.instances !== instances ||
        sample.animation?.actorsWithSampledBoneMovement !== instances) {
      throw new Error(`${label}: sampled skin poses did not move on every requested actor.`);
    }
    if (sample.loaded.frames.some(row => row[2] < expectedPrimitives)) {
      throw new Error(`${label}: a loaded frame rendered fewer primitives than the ${expectedPrimitives} imported triangles across all actors.`);
    }
  }
}

function distribution(values) {
  values.sort((a, b) => a - b);
  const last = values.length - 1;
  const at = q => {
    const index = q * last;
    const lower = Math.floor(index);
    return values[lower] + (values[Math.ceil(index)] - values[lower]) * (index - lower);
  };
  return { min: values[0], p50: at(0.5), p95: at(0.95), max: values[last], mean: values.reduce((sum, value) => sum + value, 0) / values.length };
}

function summarize(runs) {
  const summary = {};
  for (const phase of phases) {
    const columns = frameColumns.map(() => []);
    for (const run of runs) for (const row of run[phase].frames) {
      for (let i = 0; i < columns.length; i++) columns[i].push(row[i]);
    }
    summary[phase] = Object.fromEntries(frameColumns.map((key, i) => [key, distribution(columns[i])]));
    summary[phase].frameCount = columns[0].length;
    summary[phase].wallFramesPerSecond = 1000 / summary[phase].wallFrameMs.mean;
  }
  summary.loadPackedSceneMs = distribution(runs.map(run => run.loadPackedSceneMs));
  summary.instantiateMs = distribution(runs.map(run => run.instantiateMs));
  summary.memory = Object.fromEntries(memoryCounters.map(key => {
    const measured = runs.filter(run => run.baseline.memory[key] > 0 || run.loaded.memory[key] > 0);
    return [key, measured.length ? {
      status: 'reported',
      repeats: measured.length,
      baseline: distribution(measured.map(run => run.baseline.memory[key])),
      loaded: distribution(measured.map(run => run.loaded.memory[key])),
      loadedMinusBaseline: distribution(measured.map(run => run.loaded.memory[key] - run.baseline.memory[key])),
    } : { status: 'zero-or-unreported' }];
  }));
  return summary;
}

async function capture(run, scriptArgs, entry, directory, animation) {
  try {
    return readReport(await run(`${entry.name} capture`, scriptArgs('capture', entry, directory, entry.name, ...animation)), `${entry.name} capture`);
  } catch (error) {
    return { status: 'unavailable', views: [], contactSheet: null, errors: [error.message] };
  }
}

async function main() {
  const { values } = parseArgs({ options });
  if (values.help) { console.log(usage); return; }
  const failOnBudget = values['fail-on-budget'] ?? false;
  if (failOnBudget && values.budgets === undefined) throw new Error('--fail-on-budget requires --budgets FILE.');
  const budgets = values.budgets === undefined ? null : await readBudgets(values.budgets);
  const renderer = values.renderer ?? 'gl_compatibility';
  if (!renderers.includes(renderer)) throw new Error(`--renderer must be one of: ${renderers.join(', ')}.`);
  const config = {
    renderer,
    repeats: count(values, 'repeats', 3, 1, 20),
    warmupFramesPerPhase: count(values, 'warmup', 30, 1, 1000),
    frames: count(values, 'frames', 60, 1, 1000),
    width: count(values, 'width', 960, 64, 4096),
    height: count(values, 'height', 540, 64, 4096),
    capture: !values['no-capture'],
  };
  const animated = animationRequest(values, config);
  const godot = values.godot !== undefined ? resolve(values.godot) : process.env.GODOT ||
    (process.platform === 'win32' && existsSync(portableWindows) ? portableWindows : 'godot');
  const inputDir = resolve(values['input-dir'] ?? 'out/prepared/final');
  const inputs = values.asset ? values.asset.map(value => input(value, 'asset')) :
    preparedNames.map(name => ({ name, kind: 'prepared', path: join(inputDir, `${name}.glb`) }));
  inputs.push(...(values.original ?? []).map(value => input(value, 'original')));
  const names = new Set();
  for (const entry of inputs) {
    if (names.has(entry.name)) throw new Error(`Duplicate asset name: ${entry.name}`);
    names.add(entry.name);
    const file = await stat(entry.path, { throwIfNoEntry: false });
    if (!file?.isFile() || !file.size) {
      throw new Error(`Missing or empty GLB for ${entry.name}: ${entry.path}. Supply a real exported GLB via --input-dir or --asset.`);
    }
  }
  const output = values.output !== undefined ? resolve(values.output) : null;
  const parent = output ? dirname(output) : resolve(process.env.FORGE_OUTPUT || 'out', 'engine');
  await mkdir(parent, { recursive: true });
  if (output) await mkdir(output);
  const outputDir = output ?? await mkdtemp(join(parent, 'measurement-'));

  const projectDir = await mkdtemp(join(tmpdir(), 'forge-engine-'));
  const run = (label, args) => runGodot(godot, projectDir, renderer, label, args);
  const scriptArgs = (mode, entry, ...args) => ['--disable-crash-handler', '--script', 'res://measure.gd', '--',
    mode, entry.resource, String(config.width), String(config.height), ...args.map(String)];
  try {
    const startedAt = new Date().toISOString();
    await mkdir(join(projectDir, 'assets'));
    for (const file of ['project.godot', 'measure.gd']) await copyFile(new URL(file, project), join(projectDir, file));
    const staged = [];
    for (const entry of inputs) staged.push(await stageAsset(projectDir, entry, staged.length));
    await run('Godot editor import', ['--headless', '--import']);
    let animationAssets;
    if (animated) {
      const label = `Animated preflight (${staged.map(entry => entry.name).join(', ')})`;
      const result = readReport(await run(label,
        scriptArgs('plan', staged[0], staged[1].resource, JSON.stringify(animated))), label);
      config.animation = result.plan;
      animationAssets = result.assets;
    }
    const animationArgs = index => animated ?
      [JSON.stringify({ ...config.animation, witness: animationAssets[index].witness })] : [];

    const assets = staged.map(({ resource, stagedPath, ...entry }) => ({ ...entry, runs: [] }));
    let engine;
    let stage;
    // Interleave repeat rounds; no imports, viewport readbacks or other benchmark processes run concurrently.
    for (let repeat = 1; repeat <= config.repeats; repeat++) {
      for (const [index, entry] of staged.entries()) {
        const label = `${entry.name}, repeat ${repeat}`;
        const log = await run(label, scriptArgs('sample', entry, config.warmupFramesPerPhase, config.frames, ...animationArgs(index)));
        const sample = readReport(log, label);
        validateSample(sample, config, label);
        engine ??= sample.engine;
        stage ??= sample.stage;
        if (JSON.stringify(engine) !== JSON.stringify(sample.engine) || JSON.stringify(stage) !== JSON.stringify(sample.stage)) {
          throw new Error(`${label}: the Godot runtime or controlled stage changed between samples.`);
        }
        const asset = assets[index];
        asset.inventory ??= sample.inventory;
        asset.camera ??= sample.camera;
        if (animated) asset.animation ??= animationAssets[index];
        asset.runs.push({ repeat, loadPackedSceneMs: sample.loadPackedSceneMs, instantiateMs: sample.instantiateMs,
          baseline: sample.baseline, loaded: sample.loaded, ...(animated && { animation: sample.animation }) });
      }
    }
    const captureDir = join(outputDir, 'captures');
    if (config.capture) await mkdir(captureDir);
    const modelsDir = join(outputDir, 'models');
    await mkdir(modelsDir);
    for (const [index, asset] of assets.entries()) {
      // Archive the exact GLB that Godot loaded, not a mutable input path.
      asset.model = `models/${asset.name}.glb`;
      await copyFile(staged[index].stagedPath, join(outputDir, asset.model));
      asset.summary = summarize(asset.runs);
      asset.captures = config.capture ? await capture(run, scriptArgs, staged[index], captureDir, animationArgs(index)) : { status: 'disabled' };
      if (config.capture && asset.captures.status !== 'complete') {
        console.error(`${asset.name}: native captures ${asset.captures.status}. See the report for details.`);
      }
    }

    const report = {
      schemaVersion: 1,
      startedAt,
      config,
      engine,
      stage,
      methodology: {
        shared: 'A disposable project uses the Godot GLB editor import. Each asset/repeat runs in a fresh graphical process. The paired baseline and loaded phase share one offscreen SubViewport, lighting, rendering settings and warmup/sample lengths. The root window hosts the loop but draws no 3D.',
        assetSpecific: animated ?
          'Only the selected imported GLB enters each loaded viewport, as independent skinned scenes sharing imported resources. Both assets use an identical camera and orthographic grid, framed using the union of both assets’ rest and baked skin bounds at every scheduled pose. Animations seek once per rendered frame with no wall-clock delta: time = (phase-frame index mod poseSteps) × common duration / poseSteps; warmup and sampling each start at frame zero. Imported lights are hidden. Inventory is per actor; viewport counters are for the entire grid.' :
          'Only the selected imported GLB enters the loaded viewport. Camera orientation is fixed, framed around each asset’s visible world bounds, with no changes to mesh transforms or materials. Imported lights are hidden. Animations are inactive: skinned assets are measured at rest, not while animating.',
        clock: 'Time.get_ticks_usec intervals between RenderingServer.frame_post_draw signals. Includes Godot loop/CPU and driver or compositor scheduling; not GPU execution time. Load and instantiation are separate wall measurements with OS caches uncontrolled.',
        counters: 'SubViewport.get_render_info(VISIBLE) after frame_post_draw. Viewport counts reflect rendered passes, not the GLB triangle count; non-visible passes are not included.',
        memory: 'End-of-phase RenderingServer video/texture/buffer accounting and Performance.MEMORY_STATIC (Godot allocation counter, not process RSS). Global values include shared renderer/stage allocations; paired differences show observed additions, not exact per-asset VRAM. Zero-only pairs may mean unreported. GLB bytes are on-disk source size; texture dimensions are imported resource metadata.',
        capture: animated ?
          'Separate graphical processes after all sampled runs. Both assets show one actor at the same fixed clip time and use the same framing for each of three angles. Native SubViewport readback is checked against the empty stage.' :
          'Separate graphical processes after all sampled runs. Native SubViewport readback at three angles, checked against a readback of the empty stage. Each contact sheet shows the three views in report order.',
      },
      frameColumns,
      assets,
    };
    if (budgets) report.budgets = evaluateBudgets(budgets, assets, failOnBudget);
    const reportPath = join(outputDir, 'engine-report.json');
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    console.log(`Engine benchmark: ${reportPath}`);
    if (report.budgets) {
      const { passed, failed, unmeasured } = report.budgets.counts;
      console.log(`Budget caps: ${passed} passed, ${failed} failed, ${unmeasured} unmeasured.`);
      if (failOnBudget && failed) process.exitCode = 2;
    }
  } finally {
    await rm(projectDir, { recursive: true, force: true });
  }
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
