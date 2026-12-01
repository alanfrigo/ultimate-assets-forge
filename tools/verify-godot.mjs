import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseArgs, stripVTControlCharacters } from 'node:util';

const harness = new URL('../test/godot/', import.meta.url);
const reportPrefix = 'FORGE_GODOT_REPORT ';
const usage = 'Usage: node tools/verify-godot.mjs [--godot ABS_EXE] --rigged FILE --mesh FILE [--textured FILE]\nUse GODOT to set the executable when --godot is omitted.';

function runGodot(executable, project, phase, args) {
  const { status, signal, error, stdout, stderr } = spawnSync(
    executable, ['--headless', '--path', project, ...args], {
      encoding: 'utf8', shell: false, windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
    },
  );
  const log = stripVTControlCharacters(`${stdout ?? ''}\n${stderr ?? ''}`).trim();
  // The editor can report an import failure even when its exit code is zero.
  const loggedError = /^\s*(?:(?:SCRIPT |USER )?ERROR:|(?:Failed to import|Error when importing)\b)/im.test(log);
  if (error || status !== 0 || loggedError) {
    const reason = error?.message ?? (signal ? `signal ${signal}` : status !== 0 ? `exit code ${status}` : 'engine error in log');
    throw new Error(`Godot ${phase} failed (${reason})${log ? `\n${log}` : ''}`);
  }
  return log;
}

async function main() {
  const { values } = parseArgs({ options: {
    godot: { type: 'string' }, rigged: { type: 'string' }, mesh: { type: 'string' }, textured: { type: 'string' },
  } });
  const executable = values.godot ?? process.env.GODOT ?? '';
  if (!isAbsolute(executable) || !values.rigged || !values.mesh || values.textured === '') throw new Error(usage);

  const project = await mkdtemp(join(tmpdir(), 'forge-godot-'));
  let report;
  try {
    const assets = join(project, 'assets');
    await mkdir(assets);
    for (const file of ['project.godot', 'verify.gd']) await copyFile(new URL(file, harness), join(project, file));
    await copyFile(values.rigged, join(assets, 'character.glb'));
    await copyFile(values.mesh, join(assets, 'mesh.glb'));
    if (values.textured) await copyFile(values.textured, join(assets, 'textured.glb'));

    runGodot(executable, project, 'import', ['--import']);
    const args = ['--script', 'res://verify.gd', '--quit-after', '2'];
    if (values.textured) args.push('--', '--textured');
    const log = runGodot(executable, project, 'verification', args);
    const reports = log.split(/\r?\n/).filter(line => line.startsWith(reportPrefix));
    if (reports.length !== 1) throw new Error(`Godot verification did not produce one report:\n${log}`);
    report = JSON.parse(reports[0].slice(reportPrefix.length));
  } finally {
    await rm(project, { force: true, recursive: true });
  }
  console.log(JSON.stringify(report, null, 2));
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
