import assert from 'node:assert/strict';
import test from 'node:test';
import { renderAudio } from '../src/audio.mjs';
import { inspectAudio } from '../src/quality/audio.mjs';

function chunk(id, data) {
  const bytes = Buffer.alloc(8 + data.length + (data.length & 1));
  bytes.write(id);
  bytes.writeUInt32LE(data.length, 4);
  data.copy(bytes, 8);
  return bytes;
}

function wav(samples, { rate = 4000, channels = 1, loop, junk = false } = {}) {
  const header = Buffer.alloc(12);
  header.write('RIFF');
  header.write('WAVE', 8);
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(rate * channels * 2, 8);
  fmt.writeUInt16LE(channels * 2, 12);
  fmt.writeUInt16LE(16, 14);
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => data.writeInt16LE(sample, i * 2));
  const chunks = [header, chunk('fmt ', fmt)];
  if (junk) chunks.push(chunk('JUNK', Buffer.from([0x40])));
  chunks.push(chunk('data', data));
  if (loop) {
    const smpl = Buffer.alloc(60);
    smpl.writeUInt32LE(1, 28);
    smpl.writeUInt32LE(loop.type ?? 0, 40);
    smpl.writeUInt32LE(loop.start, 44);
    smpl.writeUInt32LE(loop.end, 48);
    smpl.writeUInt32LE(loop.fraction ?? 0, 52);
    chunks.push(chunk('smpl', smpl));
  }
  const result = Buffer.concat(chunks);
  result.writeUInt32LE(result.length - 8, 4);
  return result;
}

const metric = (result, label) => result.metrics.find(item => item.label === label).value;
const check = (result, label) => result.checks.find(item => item.label === label);

const STEP = 'Salto na emenda do laço';
const SLOPE = 'Mudança de inclinação na emenda do laço';

test('distingue silêncio total de sinal fraco e mede a faixa temporal acima do limiar', () => {
  const silence = inspectAudio(wav([0, 0, 0, 0]));
  assert.equal(check(silence, 'Sinal variável').status, 'fail');
  assert.equal(metric(silence, 'Nível RMS'), 0);
  assert.equal(metric(silence, 'Fator de crista'), null);
  assert.equal(metric(silence, 'Início do sinal'), null);

  const quiet = inspectAudio(wav([0, -1, 0, 1]));
  assert.equal(check(quiet, 'Sinal variável').status, 'pass');
  assert.equal(metric(quiet, 'Início do sinal'), null);

  const result = inspectAudio(wav([0, 1, 64, -64, -1, 0], { junk: true }), { options: { expectedChannels: 2, expectedSampleRate: 4000 } });
  assert.equal(metric(result, 'Início do sinal'), 0.5);
  assert.equal(metric(result, 'Cauda abaixo do limiar'), 0.5);
  assert.equal(check(result, 'Canais esperados').status, 'fail');
  assert.equal(check(result, 'Taxa de amostragem esperada').status, 'pass');
});

test('compara somente janelas completas e não silenciosas ao medir a variação de RMS', () => {
  const block = gain => Array.from({ length: 200 }, (_, i) => i % 2 ? -gain : gain);
  const result = inspectAudio(wav([...block(1024), ...block(0), ...block(2048), 30000]));
  assert.equal(metric(result, 'Variação do RMS por janela'), 10 * Math.log10(4));
  assert.equal(metric(inspectAudio(wav(block(1024))), 'Variação do RMS por janela'), null);
});

test('distingue amostra isolada de platô por canal e não cancela DC entre canais', () => {
  const impulse = inspectAudio(wav([0, -32768, 0]));
  assert.equal(check(impulse, 'Margem digital').status, 'warn');
  assert.equal(metric(impulse, 'Pico de amostra'), 1);

  const clipped = inspectAudio(wav([0, 0, 32767, -32768, 32767, -32768, 32767, -32768, 0, 0], { channels: 2 }));
  assert.equal(check(clipped, 'Margem digital').status, 'fail');
  assert.equal(metric(clipped, 'Amostras nos limites PCM'), 6);
  assert.equal(metric(clipped, 'Maior sequência no mesmo limite PCM'), 3);
  assert.equal(metric(clipped, 'Maior componente DC por canal'), 0.6);
});

test('mede salto nos pontos smpl inclusivos, sem confundir com os limites do arquivo', () => {
  const wavWithJump = wav([0, ...Array(6).fill(8192), ...Array(6).fill(-8192), 0], { loop: { start: 1, end: 12 } });
  const diagnostic = inspectAudio(wavWithJump, { kind: 'music' });
  assert.equal(check(diagnostic, STEP).status, 'warn');
  const enforced = inspectAudio(wavWithJump, { kind: 'music', options: { requiresLoop: true, maxLoopStep: 0.49 } });
  assert.equal(check(enforced, STEP).status, 'fail');
  assert.equal(metric(enforced, STEP), 0.5);
  assert.equal(metric(enforced, SLOPE), 0);
  assert.match(check(enforced, STEP).detail, /quadros 1–12/);
  assert.equal(check(inspectAudio(wav([0, 256, 0]), { kind: 'music', options: { requiresLoop: true } }), 'Laço declarado').status, 'fail');
});

test('encontra mudança de inclinação mesmo quando o nível na emenda coincide', () => {
  const samples = [-12000, 0, 2000, 4000, 6000, 8000, 10000, 8000, 6000, 4000, 2000, 0, 12000];
  const result = inspectAudio(wav(samples, { loop: { start: 1, end: 11 } }), { options: { maxLoopSlopeChange: 0.02 } });
  assert.equal(metric(result, STEP), 0);
  assert.equal(metric(result, SLOPE), 4000 / 32768);
  assert.equal(check(result, SLOPE).status, 'fail');
  const fractional = inspectAudio(wav(samples, { loop: { start: 1, end: 11, fraction: 1 } }));
  assert.equal(metric(fractional, SLOPE), null);
  assert.equal(check(fractional, SLOPE).status, 'unmeasured');
});

test('mede os extremos de um laço alternado sem supor salto entre eles', () => {
  const samples = [0, 1024, 2048, 3072, 4096, 5120, 6144];
  const result = inspectAudio(wav(samples, { loop: { type: 1, start: 0, end: 6 } }));
  assert.equal(metric(result, STEP), 1024 / 32768);
  assert.equal(metric(result, SLOPE), 2048 / 32768);
});

test('rejeita data truncado e laços que saem dos quadros PCM', () => {
  const truncated = wav([0, 256, 0]).subarray(0, -2);
  truncated.writeUInt32LE(truncated.length - 8, 4);
  assert.throws(() => inspectAudio(truncated), /data.*ultrapassa RIFF/);
  assert.throws(() => inspectAudio(wav([0, 256, 0], { loop: { start: 0, end: 3 } })), /pontos do laço smpl/);
});

test('lê o WAV de música do Forge com cue e laço sem depender de audio.json', () => {
  const [asset] = renderAudio('music', {
    bpm: 120, beats: 0.25, loop: true, tracks: [{ oscillator: 'sine', notes: [{ start: 0, duration: 0.25, midi: 60 }] }],
  });
  const result = inspectAudio(asset.bytes, { kind: 'music', options: { requiresLoop: true, maxLoopStep: 0 } });
  assert.equal(metric(result, 'Taxa de amostragem'), 48_000);
  assert.equal(metric(result, 'Duração'), 0.125);
  assert.equal(metric(result, 'Laços smpl'), 1);
  assert.equal(check(result, 'Sinal variável').status, 'pass');
  assert.equal(check(result, STEP).status, 'pass');
});
