import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { selectCheckpoint } from '../src/checkpoint-selection.mjs';

const usage = `Usage: node tools/promote-checkpoint.mjs --manifest FILE --output NEW_DIR

Read a schemaVersion 1 manifest with ordered candidates, SHA-256 lineage, and
optional pre-authenticated blind reviews. Each passing variant needs a .glb
asset and a bound Godot .json witness, both relative to the manifest directory.
NEW_DIR must not exist, and its parent must already exist. Publishes
selection.json and, only if a checkpoint is selected, its verified best.glb.`;

const missing = error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code);
const pathStat = path => lstat(path).catch(error => { if (!missing(error)) throw error; return null; });
const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const safeComponent = value => value && !/[<>:"|?*\x00-\x1f]/.test(value) && !/[. ]$/.test(value) &&
  !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\.|$)/i.test(value);

async function evidencePath(root, value, extension) {
  if (typeof value !== 'string' || extname(value).toLowerCase() !== extension) return null;
  const parts = value.split(/[\\/]/);
  if (!parts.every(safeComponent)) return null;
  let path = root;
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    const info = await pathStat(path);
    if (!(i === parts.length - 1 ? info?.isFile() : info?.isDirectory())) return null;
  }
  const actual = await realpath(path).catch(error => { if (!missing(error)) throw error; return null; });
  return actual && relative(path, actual) === '' ? actual : null;
}

async function withFile(path, use) {
  const before = await pathStat(path);
  if (!before?.isFile()) return null;
  const file = await open(path, openFlags).catch(error => { if (!missing(error)) throw error; return null; });
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || before.dev !== info.dev || before.ino !== info.ino) return null;
    return await use(file, info.size);
  } finally {
    await file.close();
  }
}

async function digest(file, destination) {
  const hash = createHash('sha256');
  const source = file.createReadStream({ autoClose: false });
  if (destination) {
    await pipeline(source, async function* (chunks) {
      for await (const chunk of chunks) { hash.update(chunk); yield chunk; }
    }, createWriteStream(destination, { flags: 'wx' }));
  } else {
    for await (const chunk of source) hash.update(chunk);
  }
  return hash.digest('hex');
}

async function assessVariant(root, variant) {
  if (variant?.status !== 'pass') return 'not-declared-pass';
  const witnessPath = await evidencePath(root, variant.witness, '.json');
  if (!witnessPath) return 'witness-unavailable';
  const text = await withFile(witnessPath, file => file.readFile('utf8'));
  if (text === null) return 'witness-unavailable';
  let witness;
  try { witness = JSON.parse(text); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; return 'invalid-witness'; }
  if (witness?.schemaVersion !== 1 || witness.status !== 'pass') return 'invalid-witness';
  if (witness.sha256 !== variant.sha256) return 'witness-hash-mismatch';
  const godot = witness.godot;
  if (godot?.instantiated !== true || (Object.hasOwn(godot, 'status') && godot.status !== 'pass') ||
      (Object.hasOwn(godot, 'imported') && godot.imported !== true)) return 'godot-not-approved';
  if (Object.hasOwn(witness, 'checks') && (!Array.isArray(witness.checks) ||
      !witness.checks.every(check => check?.status === 'pass'))) return 'invalid-witness';
  const assetPath = await evidencePath(root, variant.asset, '.glb');
  if (!assetPath) return 'asset-unavailable';
  return (await withFile(assetPath, async (file, bytes) => {
    if (Object.hasOwn(witness, 'bytes') && witness.bytes !== bytes) return 'invalid-witness';
    return await digest(file) === variant.sha256 ? 'verified' : 'asset-hash-mismatch';
  })) ?? 'asset-unavailable';
}

export async function promoteCheckpoint(manifestPath, outputPath) {
  const manifestFile = resolve(manifestPath), output = resolve(outputPath), parent = dirname(output);
  if (relative(manifestFile, await realpath(manifestFile)) !== '') throw new Error('Manifest path must not contain symlinks or aliases.');
  if (!safeComponent(basename(output)) || relative(parent, await realpath(parent)) !== '' || !(await pathStat(parent))?.isDirectory()) {
    throw new Error('Output must have an existing directory parent without symlinks or aliases.');
  }
  const ensureNewOutput = async () => {
    if (await pathStat(output)) throw new Error('Output already exists; refusing to overwrite it.');
  };
  await ensureNewOutput();
  const manifestText = await withFile(manifestFile, file => file.readFile('utf8'));
  if (manifestText === null) throw new Error('Manifest must be a regular file.');
  const manifest = JSON.parse(manifestText);
  if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.candidates)) throw new Error('Expected a schemaVersion 1 manifest with a candidates array.');

  const root = dirname(manifestFile), candidates = [], evidence = [];
  for (const candidate of manifest.candidates) {
    const variants = [], results = [];
    for (const variant of Array.isArray(candidate?.variants) ? candidate.variants : []) {
      const reason = await assessVariant(root, variant);
      results.push({ variant: typeof variant?.name === 'string' ? variant.name : null, reason });
      variants.push({ ...variant, status: reason === 'verified' ? 'pass' : 'unverified' });
    }
    candidates.push({ ...candidate, variants });
    evidence.push(results);
  }
  const report = { schemaVersion: 1, ...selectCheckpoint(candidates) };
  for (const [index, decision] of report.decisions.entries()) decision.evidence = evidence[index];

  const staged = await mkdtemp(join(parent, '.forge-checkpoint-'));
  let published = false;
  try {
    if (report.selected) {
      const { id, variant, sha256 } = report.selected;
      const source = candidates.find(row => row.id === id).variants
        .find(row => row.status === 'pass' && row.name === variant && row.sha256 === sha256);
      const path = await evidencePath(root, source.asset, '.glb');
      if (!path || await withFile(path, file => digest(file, join(staged, 'best.glb'))) !== sha256) {
        throw new Error('Selected asset changed before publication.');
      }
    }
    await writeFile(join(staged, 'selection.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    await ensureNewOutput();
    // Rename the complete directory so readers never encounter a partial selection.
    await rename(staged, output);
    published = true;
  } finally {
    if (!published) await rm(staged, { recursive: true, force: true });
  }
  return report;
}

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: 'string' }, output: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(usage); return; }
  if (!values.manifest || !values.output) throw new Error(usage);
  await promoteCheckpoint(values.manifest, values.output);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
