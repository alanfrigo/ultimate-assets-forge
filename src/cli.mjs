import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createJob, loadExamples, performJob, schemaFor } from './forge.mjs';
import { prepare3d } from './prepare3d.mjs';
import { repairPivotFile } from './pivot3d.mjs';

const usage = `Ultimate Assets Forge

  npm start
  npm run demo -- [--kind CATEGORIA] [--output PASTA]
  npm run forge -- schema CATEGORIA
  npm run forge -- run pedido.json [--output PASTA] [--comfy-url URL] [--timeout MS]
  npm run forge -- generate --provider claude|codex|comfy --kind CATEGORIA --name NOME
                   --prompt TEXTO [--style ESTILO] [--seed N] [--model NOME]
                   [--plan PLANO.json] [--comfy-url URL] [--timeout MS] [--output PASTA]
  npm run forge -- prepare3d ENTRADA.glb --output SAIDA.glb [--triangles N] [--max-drift FRAÇÃO]
                    [--rig RIG.json] [--clips CLIPS.json] [--source-rig RIG_ORIGEM.json --joint-map MAPA.json]
                    [--batch-rig] [--texture-max-edge PX] [--repair-topology]
                    [--blender EXECUTÁVEL] [--timeout MS]
  npm run forge -- pivot3d ENTRADA.glb --output SAIDA.glb
`;

async function readJson(path) { return JSON.parse(await readFile(path, 'utf8')); }

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['help', '--help', '-h'].includes(command)) { process.stdout.write(usage); return; }
  if (command === 'pivot3d') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { output: { type: 'string' } } });
    if (positionals.length !== 1 || values.output === undefined) throw new Error('Informe um GLB de entrada e --output para um novo GLB.');
    const { report, reportPath } = await repairPivotFile(positionals[0], values.output);
    console.log(`${values.output}: ${report.status === 'corrected' ? 'pivô corrigido' : 'pivô inalterado'}\n  ${reportPath}`);
    return;
  }
  if (command === 'prepare3d') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      output: { type: 'string' }, triangles: { type: 'string' }, rig: { type: 'string' }, clips: { type: 'string' },
      'max-drift': { type: 'string' }, blender: { type: 'string' }, timeout: { type: 'string' },
      'source-rig': { type: 'string' }, 'joint-map': { type: 'string' },
      'batch-rig': { type: 'boolean' }, 'texture-max-edge': { type: 'string' },
      'repair-topology': { type: 'boolean' },
    } });
    if (positionals.length !== 1) throw new Error('prepare3d espera um GLB de entrada.');
    const integer = option => {
      const value = values[option];
      if (value !== undefined && !/^\d+$/.test(value)) throw new Error(`--${option}: informe um inteiro decimal.`);
      return value === undefined ? undefined : Number(value);
    };
    const { report, reportPath } = await prepare3d(positionals[0], {
      ...values, triangles: integer('triangles'), timeoutMs: integer('timeout'),
      sourceRig: values['source-rig'], jointMap: values['joint-map'],
      batchRig: values['batch-rig'], textureMaxEdge: integer('texture-max-edge'),
      repairTopology: values['repair-topology'],
      maxDrift: values['max-drift'] === undefined ? undefined : values['max-drift'].trim() ? Number(values['max-drift']) : NaN,
    });
    const texture = report.textures;
    const textureSummary = texture ? `\n  Texturas: ${texture.before.imageBytes} → ${texture.after.imageBytes} bytes; `
      + `${texture.overBudget.length} acima de ${texture.maxEdge} px, ${texture.unknownDimensions.length} sem dimensão conhecida.` : '';
    const repair = report.repair;
    const repairSummary = repair ? `\n  Topologia: removidas ${repair.degenerateFacesRemoved} faces degeneradas e `
      + `${repair.finFacesRemoved} faces de abas isoladas; ${repair.nonmanifoldEdgesAfter} arestas com mais de duas faces permanecem.` : '';
    console.log(`${values.output}: ${report.geometry.before} → ${report.glb.triangles} triângulos, ${report.glb.surfaces} superfície(s), ${report.glb.skins} skin(s), ${report.glb.animations.length} clips${textureSummary}${repairSummary}\n  ${reportPath}`);
    return;
  }
  const { values: flags, positionals } = parseArgs({ args, allowPositionals: true, options: {
    output: { type: 'string' }, kind: { type: 'string' }, provider: { type: 'string' }, name: { type: 'string' },
    prompt: { type: 'string' }, style: { type: 'string' }, seed: { type: 'string' }, model: { type: 'string' },
    plan: { type: 'string' }, 'comfy-url': { type: 'string' }, timeout: { type: 'string' },
  } });
  if (command === 'schema' && positionals.length === 1 && !Object.keys(flags).length) {
    console.log(JSON.stringify(schemaFor(positionals[0]), null, 2));
    return;
  }
  const root = resolve(flags.output || process.env.FORGE_OUTPUT || 'out');
  const endpoint = flags['comfy-url'] || process.env.FORGE_COMFY_URL;
  const timeoutMs = flags.timeout === undefined ? undefined : Number(flags.timeout);
  if (timeoutMs !== undefined && (!/^\d+$/.test(flags.timeout) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)) throw new Error('--timeout: informe milissegundos entre 1 e 3600000.');
  async function run(input) {
    const { job, request } = await createJob(input, root);
    const result = await performJob(job, request, { root, endpoint, timeoutMs });
    const location = resolve(root, job.id);
    if (result.status === 'failed') {
      console.error(`${input.brief.name}: ${result.error}\n  ${location}`);
      process.exitCode = 1;
    } else console.log(`${input.brief.name}: ${result.artifacts.map(item => item.name).join(', ')} (${result.elapsedMs} ms)\n  ${location}`);
  }
  if (command === 'demo' && !positionals.length) {
    const examples = await loadExamples();
    const selected = flags.kind ? [flags.kind] : Object.keys(examples);
    for (const kind of selected) {
      schemaFor(kind);
      await run({ brief: { name: `demo-${kind}`, kind, style: 'procedural', seed: 42 }, provider: 'recipe', recipe: examples[kind] });
    }
    return;
  }
  if (command === 'run' && positionals.length === 1) { await run(await readJson(positionals[0])); return; }
  if (command === 'generate' && !positionals.length) {
    if (!['claude', 'codex', 'comfy'].includes(flags.provider)) throw new Error('Informe --provider claude, codex ou comfy.');
    if (flags.seed !== undefined && !/^\d+$/.test(flags.seed)) throw new Error('--seed: informe um inteiro decimal sem sinal.');
    await run({ provider: flags.provider, model: flags.model, plan: flags.plan ? await readJson(flags.plan) : undefined,
      brief: { name: flags.name, kind: flags.kind, style: flags.style, prompt: flags.prompt, seed: flags.seed === undefined ? 0 : Number(flags.seed) } });
    return;
  }
  throw new Error(`Comando ou argumentos inválidos.\n\n${usage}`);
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
