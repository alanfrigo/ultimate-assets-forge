import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createStagedItem, listStagedItems, readStagedItem, reviewStagedCandidate, runStagedStage } from '../src/staged3d.mjs';

const usage = `Ultimate Assets Forge — 3D em etapas

  node tools/staged-3d.mjs create ID --prompt TEXTO [--name NOME] [--seed N] [--plan PLANO.json]
  node tools/staged-3d.mjs list
  node tools/staged-3d.mjs status ID
  node tools/staged-3d.mjs reference ID [--seed N ...]
  node tools/staged-3d.mjs approve ID SHA256
  node tools/staged-3d.mjs reject ID SHA256
  node tools/staged-3d.mjs mesh ID
  node tools/staged-3d.mjs paint ID

  --output PASTA    raiz Forge (FORGE_OUTPUT ou out)
  --comfy-url URL   origem local para reference, mesh e paint (FORGE_COMFY_URL ou http://127.0.0.1:8188)
  --timeout MS      espera por execução (360000 para referência/malha, 1200000 para pintura)

Repita o comando da etapa interrompida, com as mesmas seeds, para retomar.
O checkpoint e seus artefatos ficam em PASTA/staged-3d/ID/.
`;

const argumentsFor = {
  create: { count: 1, flags: ['prompt', 'name', 'seed', 'plan'] },
  list: { count: 0, flags: [] },
  status: { count: 1, flags: [] },
  reference: { count: 1, flags: ['seed', 'comfy-url', 'timeout'] },
  approve: { count: 2, flags: [] },
  reject: { count: 2, flags: [] },
  mesh: { count: 1, flags: ['comfy-url', 'timeout'] },
  paint: { count: 1, flags: ['comfy-url', 'timeout'] },
};

function integer(value, flag) {
  if (!/^\d+$/.test(value)) throw new Error(`--${flag}: informe um inteiro decimal sem sinal.`);
  return Number(value);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['help', '--help', '-h'].includes(command)) return process.stdout.write(usage);
  if (!Object.hasOwn(argumentsFor, command)) throw new Error(`Comando inválido.\n\n${usage}`);
  const { count, flags } = argumentsFor[command];
  const options = Object.fromEntries(['output', ...flags].map(name => [name, { type: 'string', multiple: name === 'seed' && command === 'reference' }]));
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options });
  if (positionals.length !== count) throw new Error(`Argumentos inválidos para ${command}.\n\n${usage}`);
  const [id, hash] = positionals;
  const root = resolve(values.output || process.env.FORGE_OUTPUT || 'out');
  if (command === 'list') return listStagedItems(root);
  if (command === 'status') {
    const item = await readStagedItem(root, id);
    if (!item) throw new Error(`Item 3D não encontrado: ${id}.`);
    return item;
  }
  if (command === 'create') {
    const plan = values.plan === undefined ? undefined : JSON.parse(await readFile(values.plan, 'utf8'));
    return createStagedItem(root, { id, name: values.name, prompt: values.prompt,
      seed: values.seed === undefined ? undefined : integer(values.seed, 'seed'), plan });
  }
  if (command === 'approve' || command === 'reject') return reviewStagedCandidate(root, id, { sha256: hash, decision: command });
  const endpoint = values['comfy-url'] || process.env.FORGE_COMFY_URL;
  const timeoutMs = values.timeout === undefined ? undefined : integer(values.timeout, 'timeout');
  return runStagedStage(root, id, command, { seeds: values.seed?.map(seed => integer(seed, 'seed')), endpoint, timeoutMs });
}

try {
  const result = await main();
  if (typeof result === 'object') console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
