import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, copyFile, link, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./3d/prepare.py', import.meta.url));

async function requireAbsent(path) {
  try { await access(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error(`O arquivo já existe: ${path}`);
}

async function validatedGlb(path) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    const header = Buffer.alloc(12);
    if (!info.isFile() || info.size < 20 || (await file.read(header)).bytesRead !== header.length ||
        header.readUInt32LE(0) !== 0x46546c67 || header.readUInt32LE(4) !== 2 || header.readUInt32LE(8) !== info.size) {
      throw new Error(`GLB 2.0 inválido: ${path}`);
    }
    return info.size;
  } finally { await file.close(); }
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function recipe(path, option) {
  if (path === undefined) return undefined;
  const file = resolve(path);
  if ((await stat(file)).size > 1024 * 1024) throw new Error(`${option}: arquivo JSON maior que 1 MiB.`);
  try {
    const data = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Esperado um objeto JSON.');
    return data;
  }
  catch (error) { throw new Error(`${option}: ${error.message}`, { cause: error }); }
}

export async function prepare3d(inputPath, opts) {
  const { output: outputPath, triangles, rig: rigPath, clips: clipsPath, maxDrift = 0.08, timeoutMs = 120_000,
    sourceRig: sourceRigPath, jointMap: jointMapPath, batchRig = false, textureMaxEdge, repairTopology = false,
    blender = process.env.FORGE_BLENDER || (process.platform === 'win32' ? 'blender.exe' : 'blender') } = opts;
  if (!inputPath || !outputPath || [inputPath, outputPath].some(path => extname(path).toLowerCase() !== '.glb')) {
    throw new Error('Informe um GLB de entrada e --output para um novo GLB.');
  }
  if (typeof batchRig !== 'boolean' || (batchRig && rigPath === undefined)) throw new Error('--batch-rig exige --rig para criar e consolidar o skin na mesma preparação.');
  if (textureMaxEdge !== undefined && (!Number.isSafeInteger(textureMaxEdge) || textureMaxEdge < 16 || textureMaxEdge > 8192)) {
    throw new Error('--texture-max-edge: informe um inteiro de 16 a 8192.');
  }
  if (typeof repairTopology !== 'boolean' || (repairTopology && (triangles !== undefined || rigPath !== undefined))) {
    throw new Error('--repair-topology é independente de --triangles e --rig; use uma preparação separada.');
  }
  if (triangles === undefined && rigPath === undefined && textureMaxEdge === undefined && !repairTopology) {
    throw new Error('Informe --triangles, --rig, --texture-max-edge ou --repair-topology.');
  }
  if (triangles !== undefined && (!Number.isSafeInteger(triangles) || triangles < 1 || triangles > 20_000_000)) throw new Error('--triangles: informe um inteiro de 1 a 20000000.');
  if (clipsPath !== undefined && rigPath === undefined) throw new Error('--clips exige --rig.');
  if ((sourceRigPath !== undefined || jointMapPath !== undefined) &&
      (clipsPath === undefined || sourceRigPath === undefined || jointMapPath === undefined)) {
    throw new Error('Retarget exige --rig, --clips, --source-rig e --joint-map juntos.');
  }
  if (!Number.isFinite(maxDrift) || maxDrift < 0 || maxDrift > 1) throw new Error('--max-drift: informe uma fração entre 0 e 1.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) throw new Error('--timeout: informe milissegundos de 1 a 3600000.');
  const input = resolve(inputPath), output = resolve(outputPath);
  const reportPath = output.slice(0, -4) + '.report.json';
  const [rig, clips, sourceRig, jointMap] = await Promise.all([
    recipe(rigPath, '--rig'), recipe(clipsPath, '--clips'),
    recipe(sourceRigPath, '--source-rig'), recipe(jointMapPath, '--joint-map'),
  ]);
  await Promise.all([requireAbsent(output), requireAbsent(reportPath)]);
  await mkdir(dirname(output), { recursive: true });
  const work = await mkdtemp(join(dirname(output), '.forge-3d-'));
  const config = join(work, 'request.json'), staged = join(work, 'asset.glb'), stagedReport = join(work, 'report.json');
  const start = performance.now();
  try {
    // Snapshot the source actually consumed by Blender, not a file that may change while processing.
    const source = join(work, 'source.glb');
    await copyFile(input, source);
    const [inputBytes, inputSha256] = await Promise.all([validatedGlb(source), digest(source)]);
    const options = { triangles, maxDrift, rig, clips, sourceRig, jointMap, batchRig, textureMaxEdge, repairTopology };
    await writeFile(config, JSON.stringify({ input: source, output: staged, report: stagedReport, ...options }));
    try {
      await exec(blender, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', '--python', script, '--', config],
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('Blender não encontrado. Use --blender ou FORGE_BLENDER com o caminho do executável.');
      if (error.killed && error.signal) throw new Error(`Blender excedeu o limite de ${timeoutMs} ms.`);
      const log = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
      const detail = log.split(/\r?\n/).findLast(line => line.startsWith('FORGE_3D_ERROR:'))?.slice(15).trim();
      throw new Error(`Blender: ${detail || log.trim().slice(-1900) || error.code}`);
    }
    const [outputBytes, outputSha256, payload] = await Promise.all([validatedGlb(staged), digest(staged), readFile(stagedReport, 'utf8')]);
    const report = { ...JSON.parse(payload), input: { path: inputPath, bytes: inputBytes, sha256: inputSha256 },
      output: { path: outputPath, bytes: outputBytes, sha256: outputSha256 }, config: options,
      elapsedMs: Math.round(performance.now() - start) };
    await writeFile(stagedReport, `${JSON.stringify(report, null, 2)}\n`);
    await link(stagedReport, reportPath);
    try { await link(staged, output); }
    catch (error) { await rm(reportPath); throw error; }
    return { report, reportPath };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
