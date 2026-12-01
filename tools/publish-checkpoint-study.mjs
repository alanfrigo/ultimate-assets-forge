import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { benchmarkFile } from '../src/benchmark-catalog.mjs';
import { realismCheckpointManifests } from '../src/blender-realism-benchmark.mjs';
import { comfyCheckpointManifests } from '../src/comfy-loop-benchmark.mjs';
import { promoteCheckpoint } from './promote-checkpoint.mjs';

const studies = { realism: realismCheckpointManifests, comfy: comfyCheckpointManifests };
const usage = 'Uso: node tools/publish-checkpoint-study.mjs --study realism|comfy [--root PASTA_FORGE]\n';

async function main() {
  const { values } = parseArgs({ options: { study: { type: 'string' }, root: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) { process.stdout.write(usage); return; }
  if (!Object.hasOwn(studies, values.study)) throw new Error(usage.trim());
  const root = await realpath(resolve(values.root ?? process.env.FORGE_OUTPUT ?? 'out'));
  const manifests = await studies[values.study](relative => benchmarkFile(root, relative));
  const ready = manifests.filter(({ manifest }) => manifest.candidates.length);
  if (!ready.length) throw new Error('Nenhum checkpoint arquivado neste benchmark.');
  for (const { directory, manifest } of ready) {
    const parent = join(root, directory);
    if (await realpath(parent) !== parent) throw new Error(`Diretório de evidências não pode ser alias: ${directory}.`);
    const file = join(parent, 'selection-input.json');
    const input = `${JSON.stringify(manifest, null, 2)}\n`;
    try { await writeFile(file, input, { flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (await realpath(file) !== file || await readFile(file, 'utf8') !== input) {
        throw new Error(`As evidências mudaram desde a tentativa de publicação: ${directory}. Use outra raiz.`);
      }
    }
    const report = await promoteCheckpoint(file, join(parent, 'selection'));
    console.log(`${directory}: ${report.selected ? `${report.selected.id} (${report.selected.variant})` : 'nenhum candidato elegível'}`);
  }
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
