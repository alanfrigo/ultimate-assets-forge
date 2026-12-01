import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import experiment from '../examples/blender-mcp-realism.json' with { type: 'json' };
import briefs from '../examples/blender-mcp-pairs.json' with { type: 'json' };
import { witnessSlot } from './blender-mcp-witness.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const statuses = new Set(['pass', 'fail', 'unmeasured']);
const geometryStatus = checks => checks.some(check => check.status === 'fail') ? 'fail'
  : checks.some(check => check.status === 'unmeasured') ? 'unmeasured' : 'pass';
const optional = async path => readFile(path).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
const validWitness = (report, expected) => report?.schemaVersion === 1 && report.sha256 === expected &&
  Array.isArray(report.checks) && report.checks.length > 0 &&
  report.checks.every(check => statuses.has(check?.status)) && report.status === geometryStatus(report.checks);

async function rawWitness(directory, plan, expected) {
  const path = join(directory, 'witness.json');
  let bytes = await optional(path);
  if (bytes) {
    if (sha256(await readFile(join(directory, 'asset.glb'))) !== expected) {
      throw new Error('asset.glb does not match run.json assetSha256.');
    }
  } else {
    if (!await witnessSlot(directory, plan, undefined, { expectedSha256: expected })) {
      throw new Error('asset.glb disappeared before the raw audit.');
    }
    bytes = await readFile(path);
  }
  const report = JSON.parse(bytes);
  if (!validWitness(report, expected)) {
    throw new Error('Existing witness.json does not cover this exact asset; it was not overwritten.');
  }
  const contact = report.checks.find(check => check.name === 'Review contact sheet');
  const image = await optional(join(directory, 'review.png'));
  if (!contact || (contact.status === 'pass' ? !image || report.reviewSha256 !== sha256(image) : image || report.reviewSha256 !== undefined)) {
    throw new Error('review.png does not match its recorded raw witness; the evidence was not overwritten.');
  }
  return { report, sha256: sha256(bytes) };
}

async function recordPivotError(directory, sha256, error) {
  const path = join(directory, 'pivot-error.json');
  const staged = join(directory, `.pivot-error-${randomUUID()}.json`);
  const detail = error.message.replace(/\s+/g, ' ').trim().slice(0, 300);
  try {
    await writeFile(staged, `${JSON.stringify({ schemaVersion: 1, sha256, error: detail }, null, 2)}\n`, { flag: 'wx' });
    await rename(staged, path);
  } finally {
    await rm(staged, { force: true });
  }
}

function validateRepair(report, source) {
  if (report?.schemaVersion !== 1 || report.sourceSha256 !== source || !digest(report.outputSha256) ||
      !(report.status === 'corrected' && report.outputSha256 !== source ||
        report.status === 'unchanged' && report.outputSha256 === source)) {
    throw new Error('pivot.report.json does not identify a valid repair of this exact raw asset.');
  }
}

function retainRawFailures(corrected, raw) {
  const issues = raw.checks.filter(check => check.name !== 'Bottom-center pivot' && check.status !== 'pass');
  if (issues.length) {
    corrected.checks.push({ name: 'Raw non-pivot checks', status: geometryStatus(issues),
      detail: `Pivot repair cannot clear raw issues: ${issues.map(check => `${check.name} (${check.status})`).join(', ')}.` });
  }
  if ((raw.triangles !== null && corrected.triangles !== raw.triangles) ||
      (raw.height !== null && (corrected.height === null ||
        Math.abs(corrected.height - raw.height) > Math.max(1e-5, raw.height * 1e-5)))) {
    corrected.checks.push({ name: 'Pivot-only geometry', status: 'fail',
      detail: 'The corrected GLB does not preserve raw triangle count or height.' });
  }
  corrected.status = geometryStatus(corrected.checks);
}

async function pivotAudit(directory, plan, raw) {
  const model = 'pivot.glb', repairReport = 'pivot.report.json', witnessReport = 'pivot-witness.json';
  const source = raw.report.sha256;
  const cached = await optional(join(directory, repairReport));
  if (cached) {
    const repair = JSON.parse(cached);
    validateRepair(repair, source);
    const [asset, bytes] = await Promise.all([optional(join(directory, model)), optional(join(directory, witnessReport))]);
    if (repair.status === 'unchanged') {
      if (asset || bytes) throw new Error('An unchanged pivot must reuse the raw model and witness.');
      return { repair, witness: raw.report };
    }
    const witness = bytes && JSON.parse(bytes);
    if (!asset || sha256(asset) !== repair.outputSha256 || !validWitness(witness, repair.outputSha256) ||
        witness.sourceSha256 !== source || witness.rawWitnessSha256 !== raw.sha256) {
      throw new Error('Existing pivot evidence does not match the repaired model and raw witness.');
    }
    return { repair, witness };
  }
  if ((await readdir(directory)).some(name => name === model || name === witnessReport)) {
    throw new Error('Found pivot artifacts without pivot.report.json; existing artifacts were not overwritten.');
  }

  let repairPivotFile;
  try {
    ({ repairPivotFile } = await import('../src/pivot3d.mjs'));
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || error.url !== new URL('../src/pivot3d.mjs', import.meta.url).href) throw error;
    throw new Error('Pivot repair is unavailable; use --raw-only to audit without it.', { cause: error });
  }
  const staged = await mkdtemp(join(directory, '.pivot-'));
  const published = [];
  try {
    const { report: repair } = await repairPivotFile(join(directory, 'asset.glb'), join(staged, model));
    validateRepair(repair, source);
    let witness = raw.report;
    const files = [];
    if (repair.status === 'corrected') {
      witness = await witnessSlot(staged, plan, undefined, { assetName: model, reportName: witnessReport,
        render: false, expectedSha256: repair.outputSha256 });
      if (!witness) throw new Error('Pivot repair reported a correction but did not produce pivot.glb.');
      witness.sourceSha256 = source;
      witness.rawWitnessSha256 = raw.sha256;
      retainRawFailures(witness, raw.report);
      await writeFile(join(staged, witnessReport), `${JSON.stringify(witness, null, 2)}\n`);
      files.push(model, witnessReport);
    }
    files.push(repairReport);
    for (const name of files) {
      const path = join(directory, name);
      await link(join(staged, name), path);
      published.push(path);
    }
    return { repair, witness };
  } catch (error) {
    await Promise.all(published.map(path => rm(path, { force: true })));
    throw error;
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

async function audit(directory, identity, plan, rawOnly) {
  const manifest = JSON.parse(await readFile(join(directory, 'run.json')));
  if (manifest?.schemaVersion !== 1 || Object.entries(identity).some(([key, value]) => manifest[key] !== value)) {
    throw new Error('run.json does not match the requested case, provider, repeat and phase.');
  }
  if (!['completed', 'interim'].includes(manifest.status)) throw new Error(`run.json status ${JSON.stringify(manifest.status)} is not auditable.`);
  if (!digest(manifest.assetSha256)) throw new Error('run.json lacks a valid assetSha256.');

  const lock = join(directory, '.realism-audit-lock');
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Audit already locked; remove .realism-audit-lock only if the prior audit process has exited.');
  }
  try {
    const raw = await rawWitness(directory, plan, manifest.assetSha256);
    console.log(`Raw audit: ${raw.report.status} · ${join(directory, 'witness.json')}`);
    if (rawOnly) return raw.report;
    const errorPath = join(directory, 'pivot-error.json');
    try {
      if (!raw.report.checks.some(check => check.name === 'Self-contained GLB' && check.status === 'pass')) {
        throw new Error('Pivot repair requires a self-contained static GLB.');
      }
      const pivot = await pivotAudit(directory, plan, raw);
      await rm(errorPath, { force: true });
      console.log(`Pivot audit: ${pivot.repair.status} · ${pivot.witness.status} · ${join(directory, 'pivot.report.json')}`);
      return pivot.witness;
    } catch (error) {
      await recordPivotError(directory, manifest.assetSha256, error);
      throw new Error(`Pivot audit: ${error.message}`, { cause: error });
    }
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    case: { type: 'string' }, provider: { type: 'string' }, repeat: { type: 'string' }, phase: { type: 'string' },
    'raw-only': { type: 'boolean' }, root: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node tools/blender-mcp-realism-audit.mjs --case ID --provider ID --repeat 1|2 --phase draft|review-1|review-2 [--raw-only] [--root DIR]\n--root points to an alternate experiment root. Environment: BLENDER and GODOT paths; FORGE_OUTPUT output root (default: out).');
    return;
  }
  const caseId = values.case, provider = values.provider, repeat = Number(values.repeat), phase = values.phase;
  const plan = briefs.cases.find(brief => brief.id === caseId);
  if (!plan || !experiment.caseIds.includes(caseId)) throw new Error(`--case must be one of ${experiment.caseIds.join(', ')}.`);
  if (!experiment.providers.includes(provider)) throw new Error(`--provider must be one of ${experiment.providers.join(', ')}.`);
  if (String(repeat) !== values.repeat || !experiment.repeats.includes(repeat)) throw new Error('--repeat must be 1 or 2.');
  if (!experiment.phases.some(entry => entry.id === phase)) throw new Error(`--phase must be one of ${experiment.phases.map(entry => entry.id).join(', ')}.`);
  const root = values.root ?? resolve(process.env.FORGE_OUTPUT ?? fileURLToPath(new URL('../out/', import.meta.url)), 'benchmark', 'pipelines-3d', 'mcp-realism');
  const directory = resolve(root, caseId, provider, `r${repeat}`, phase);
  const report = await audit(directory, { caseId, provider, repeat, phase }, plan, values['raw-only']);
  if (report.status === 'fail') process.exitCode = 1;
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
