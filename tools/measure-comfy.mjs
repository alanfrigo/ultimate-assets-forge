import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const benchmark = fileURLToPath(new URL('./benchmark-forge.mjs', import.meta.url));
const usage = `node tools/measure-comfy.mjs --stats FILE [--comfy-url URL] [--interval MS] -- BENCHMARK_RUN_OPTIONS
Executa bench:forge run --provider comfy e amostra /system_stats antes e durante o lote.
`;

function bytesUsed(total, free) {
  return Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(free) && free >= 0 && free <= total ? total - free : null;
}

async function sample(origin, start) {
  const response = await fetch(`${origin}/system_stats`, { redirect: 'error', signal: AbortSignal.timeout(2500) });
  if (!response.ok) throw new Error(`ComfyUI /system_stats: HTTP ${response.status}`);
  const { system, devices } = await response.json();
  return {
    elapsedMs: Math.round(performance.now() - start),
    ramUsedBytes: bytesUsed(system?.ram_total, system?.ram_free),
    devices: Array.isArray(devices) ? devices.map((device, index) => ({
      index, name: device.name ?? null, vramUsedBytes: bytesUsed(device.vram_total, device.vram_free),
    })) : [],
  };
}

function extrema(samples) {
  let observedSamples = 0;
  let peakBytes = null;
  for (const value of samples) {
    if (value == null) continue;
    observedSamples++;
    if (peakBytes === null || value > peakBytes) peakBytes = value;
  }
  return { observedSamples, peakBytes };
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args[0] === '--help') { console.log(usage); return; }
  const boundary = args.indexOf('--');
  if (boundary < 0) throw new Error(usage);
  const { values } = parseArgs({ args: args.slice(0, boundary), options: {
    stats: { type: 'string' }, 'comfy-url': { type: 'string' }, interval: { type: 'string' },
  } });
  if (!values.stats) throw new Error('--stats é obrigatório.');
  const flags = args.slice(boundary + 1);
  if (flags.some(value => /^--(?:provider|comfy-url)(?:=|$)/.test(value))) throw new Error('O amostrador fixa o provedor ComfyUI; informe --comfy-url antes do separador.');
  const destination = resolve(values.stats);
  const url = new URL(values['comfy-url'] ?? process.env.FORGE_COMFY_URL ?? 'http://127.0.0.1:8188');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(url.hostname === '[::1]' || (isIP(url.hostname) === 4 && url.hostname.startsWith('127.')))) {
    throw new Error('Use uma origem de loopback literal, sem caminho, query ou credenciais.');
  }
  const intervalMs = Number(values.interval ?? 750);
  if (!Number.isInteger(intervalMs) || intervalMs < 250 || intervalMs > 10000) throw new Error('--interval deve ser inteiro de 250 a 10000 ms.');
  await mkdir(dirname(destination), { recursive: true });
  // Fail before starting the benchmark if the evidence filename is already occupied.
  await writeFile(destination, '', { flag: 'wx' });
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const baseline = await sample(url.origin, start).catch(error => ({ error: error.message }));
  const samples = [];
  const missing = [];
  const stopped = new AbortController();
  const child = spawn(process.execPath, [benchmark, 'run', '--provider', 'comfy', '--comfy-url', url.origin, ...flags], { stdio: 'inherit' });
  const exit = once(child, 'exit').then(([code, signal]) => ({ code, signal }), error => ({ code: 1, error: error.message }))
    .finally(() => stopped.abort());
  while (!stopped.signal.aborted) {
    try { await delay(intervalMs, undefined, { signal: stopped.signal }); } catch { break; }
    try { samples.push(await sample(url.origin, start)); } catch (error) {
      missing.push({ elapsedMs: Math.round(performance.now() - start), error: error.message });
    }
  }
  const result = await exit;
  const observedDevices = samples.find(row => row.devices.length)?.devices ?? [];
  const report = { startedAt, finishedAt: new Date().toISOString(), endpoint: url.origin, intervalMs, baseline, samples, missing, benchmarkExit: result,
    scope: 'RAM total/free do host e VRAM total/free dos dispositivos reportados pelo ComfyUI; não são contadores atribuídos ao processo nem a cada nó.',
    peaks: { ram: extrema(samples.map(row => row.ramUsedBytes)), devices: observedDevices.map(({ index, name }) => ({
      index, name, ...extrema(samples.map(row => row.devices.find(device => device.index === index && device.name === name)?.vramUsedBytes)),
    })) },
  };
  await writeFile(destination, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Recursos: ${destination} (${samples.length} amostras, ${missing.length} ausentes)`);
  process.exitCode = result.code || (result.signal || !samples.length ? 1 : 0);
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
