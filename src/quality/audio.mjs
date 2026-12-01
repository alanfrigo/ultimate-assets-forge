const SCALE = 32_768;
const ACTIVITY_LEVEL = 32;
const DYNAMICS_WINDOW_MS = 50;
const LOOP_WINDOW_MS = 1;
const LOOP_WARNING_FLOOR = 0.02 * SCALE;
const PCM_SUBFORMAT = Buffer.from('0100000000001000800000aa00389b71', 'hex');

function invalid(reason) {
  throw new Error(`WAV inválido: ${reason}.`);
}

function readFormat(buffer, start, size) {
  if (size < 16 || size === 17) invalid('tamanho do bloco fmt');
  const tag = buffer.readUInt16LE(start);
  const channels = buffer.readUInt16LE(start + 2);
  const rate = buffer.readUInt32LE(start + 4);
  const byteRate = buffer.readUInt32LE(start + 8);
  const align = buffer.readUInt16LE(start + 12);
  const bits = buffer.readUInt16LE(start + 14);
  const extra = size >= 18 ? buffer.readUInt16LE(start + 16) : 0;
  if (size >= 18 && extra !== size - 18) invalid('extensão do bloco fmt fora dos limites declarados');
  const extensiblePcm = tag === 0xfffe && extra >= 22 && buffer.readUInt16LE(start + 18) === 16
    && buffer.subarray(start + 24, start + 40).equals(PCM_SUBFORMAT);
  if ((tag !== 1 && !extensiblePcm) || bits !== 16) invalid('esperado PCM linear assinado de 16 bits');
  if (!channels || !rate || align !== channels * 2 || byteRate !== align * rate) {
    invalid('canais, taxa ou alinhamento PCM inconsistentes');
  }
  return { channels, rate, align };
}

function parseWav(buffer) {
  if (buffer.length < 12 || buffer.toString('latin1', 0, 4) !== 'RIFF' || buffer.toString('latin1', 8, 12) !== 'WAVE') {
    invalid('cabeçalho RIFF/WAVE ausente');
  }
  if (buffer.readUInt32LE(4) + 8 !== buffer.length) invalid('tamanho RIFF difere do arquivo');
  let format;
  let dataStart;
  let dataSize;
  let loopsStart;
  let loopCount = 0;
  for (let pos = 12; pos < buffer.length;) {
    if (buffer.length - pos < 8) invalid('cabeçalho de bloco truncado');
    const chunk = buffer.toString('latin1', pos, pos + 4);
    const size = buffer.readUInt32LE(pos + 4);
    const start = pos + 8;
    pos = start + size + (size & 1);
    if (pos > buffer.length) invalid(`bloco ${JSON.stringify(chunk)} ultrapassa RIFF (incluindo preenchimento)`);
    if (chunk === 'fmt ') {
      if (format) invalid('mais de um bloco fmt');
      format = readFormat(buffer, start, size);
    } else if (chunk === 'data') {
      if (!format || dataStart !== undefined) invalid('bloco data duplicado ou anterior a fmt');
      if (size === 0 || size % format.align !== 0) invalid('bloco data sem quadros PCM completos');
      dataStart = start;
      dataSize = size;
    } else if (chunk === 'smpl') {
      if (loopsStart !== undefined || size < 36) invalid('bloco smpl duplicado ou truncado');
      loopCount = buffer.readUInt32LE(start + 28);
      const samplerDataSize = buffer.readUInt32LE(start + 32);
      if (36 + loopCount * 24 + samplerDataSize !== size) invalid('descritores de repetição ou dados smpl fora dos limites');
      loopsStart = start + 36;
    }
  }
  if (dataStart === undefined) invalid('bloco data ausente');
  const pcm = new DataView(buffer.buffer, buffer.byteOffset + dataStart, dataSize);
  return { ...format, pcm, frames: dataSize / format.align, loopsStart, loopCount };
}

function measureSignal({ pcm, frames, channels, rate }) {
  const dcSums = new Float64Array(channels);
  const previous = new Int16Array(channels);
  const railRuns = new Uint32Array(channels);
  const windowFrames = Math.max(1, Math.round(rate * DYNAMICS_WINDOW_MS / 1000));
  let peak = 0;
  let squareSum = 0;
  let railSamples = 0;
  let longestRailRun = 0;
  let firstActive = -1;
  let lastActive = -1;
  let variable = false;
  let minWindowSquares = Infinity;
  let maxWindowSquares = 0;
  let activeWindows = 0;
  let offset = 0;
  for (let start = 0; start < frames; start += windowFrames) {
    const end = Math.min(start + windowFrames, frames);
    let windowSquares = 0;
    for (let frame = start; frame < end; frame++) {
      let active = false;
      for (let channel = 0; channel < channels; channel++, offset += 2) {
        const sample = pcm.getInt16(offset, true);
        const magnitude = Math.abs(sample);
        if (magnitude > peak) peak = magnitude;
        if (magnitude >= ACTIVITY_LEVEL) active = true;
        windowSquares += sample * sample;
        dcSums[channel] += sample;
        if (!variable && frame && previous[channel] !== sample) variable = true;
        if (sample === -SCALE || sample === SCALE - 1) {
          railSamples++;
          const run = frame && previous[channel] === sample ? railRuns[channel] + 1 : 1;
          railRuns[channel] = run;
          if (run > longestRailRun) longestRailRun = run;
        }
        previous[channel] = sample;
      }
      if (active) {
        if (firstActive < 0) firstActive = frame;
        lastActive = frame;
      }
    }
    squareSum += windowSquares;
    if (end - start === windowFrames && windowSquares > 0) {
      minWindowSquares = Math.min(minWindowSquares, windowSquares);
      maxWindowSquares = Math.max(maxWindowSquares, windowSquares);
      activeWindows++;
    }
  }
  let dc = 0;
  for (const sum of dcSums) dc = Math.max(dc, Math.abs(sum));
  return {
    peak: peak / SCALE, rms: Math.sqrt(squareSum / (frames * channels)) / SCALE, dc: dc / (SCALE * frames),
    railSamples, longestRailRun, firstActive, lastActive, variable,
    rmsSpread: activeWindows >= 2 ? 10 * Math.log10(maxWindowSquares / minWindowSquares) : null,
  };
}

function measureLoop({ pcm, channels, rate, align }, start, end, alternating) {
  const span = Math.min(end - start, Math.max(1, Math.round(rate * LOOP_WINDOW_MS / 1000)));
  let step = 0;
  let slope = span ? 0 : null;
  let abruptStep = false;
  let abruptSlope = false;
  for (let channel = 0; channel < channels; channel++) {
    const startOffset = start * align + channel * 2;
    const endOffset = end * align + channel * 2;
    const first = pcm.getInt16(startOffset, true);
    const last = pcm.getInt16(endOffset, true);
    let previousFirst = first;
    let previousLast = last;
    let previousIn = 0;
    let previousOut = 0;
    let localStep = 0;
    let localCurvature = 0;
    let slopeEvidence = 0;
    let seamStep = alternating ? 0 : Math.abs(first - last);
    for (let distance = 1; distance <= span; distance++) {
      const a = pcm.getInt16(startOffset + distance * align, true);
      const b = pcm.getInt16(endOffset - distance * align, true);
      const incoming = previousLast - b;
      const outgoing = a - previousFirst;
      localStep = Math.max(localStep, Math.abs(incoming), Math.abs(outgoing));
      if (distance > 1) {
        localCurvature = Math.max(localCurvature, Math.abs(incoming - previousIn), Math.abs(outgoing - previousOut));
      } else if (alternating) {
        seamStep = localStep;
      }
      const mismatch = (alternating ? 2 * Math.max(Math.abs(a - first), Math.abs(last - b))
        : Math.abs((a - first) - (last - b))) / distance;
      slope = Math.max(slope, mismatch);
      // A smooth curve can change slope across this interval by its local curvature times the span.
      if (mismatch > LOOP_WARNING_FLOOR) slopeEvidence = Math.max(slopeEvidence, mismatch / (distance + 2));
      previousFirst = a;
      previousLast = b;
      previousIn = incoming;
      previousOut = outgoing;
    }
    step = Math.max(step, seamStep);
    abruptStep ||= !alternating && seamStep > Math.max(LOOP_WARNING_FLOOR, 3 * localStep);
    abruptSlope ||= span >= 2 && slopeEvidence > localCurvature;
  }
  return { step: step / SCALE, slope: slope === null ? null : slope / SCALE, abruptStep, abruptSlope };
}

function measureLoops(buffer, wav, options, metrics, checks, notes) {
  const { loopCount, loopsStart, frames } = wav;
  metrics.push({ label: 'Laços smpl', value: loopCount });
  if (!loopCount) {
    const status = options.requiresLoop ? 'fail' : options.maxLoopStep !== undefined || options.maxLoopSlopeChange !== undefined ? 'unmeasured' : 'not_applicable';
    checks.push({ label: 'Laço declarado', status, detail: 'Nenhum laço no bloco smpl.' });
    return;
  }
  checks.push({ label: 'Laço declarado', status: 'pass' });
  let alternating = false;
  const step = { label: 'Salto na emenda do laço', unit: 'FS', limit: options.maxLoopStep, max: null, missing: 0, warning: 0 };
  const slope = { label: 'Mudança de inclinação na emenda do laço', unit: 'FS/quadro', limit: options.maxLoopSlopeChange, max: null, missing: 0, warning: 0 };
  const record = (stat, value, warning, index, start, end) => {
    if (value === null) stat.missing++;
    else if (stat.max === null || value > stat.max) {
      stat.max = value;
      stat.points = `Laço ${index + 1}, quadros ${start}–${end} (inclusive).`;
    }
    if (warning) stat.warning++;
  };
  for (let i = 0; i < loopCount; i++) {
    const offset = loopsStart + i * 24;
    const type = buffer.readUInt32LE(offset + 4);
    const start = buffer.readUInt32LE(offset + 8);
    const end = buffer.readUInt32LE(offset + 12);
    const fraction = buffer.readUInt32LE(offset + 16);
    if (start > end || end >= frames) invalid(`pontos do laço smpl ${i + 1} fora dos quadros PCM`);
    if (type > 2 || fraction !== 0) {
      step.missing++;
      slope.missing++;
      continue;
    }
    alternating ||= type === 1;
    const measured = measureLoop(wav, start, end, type === 1);
    record(step, measured.step, measured.abruptStep, i, start, end);
    record(slope, measured.slope, measured.abruptSlope, i, start, end);
  }
  for (const { label, unit, limit, max, points, missing, warning } of [step, slope]) {
    metrics.push({ label, value: max, unit });
    const incomplete = missing ? ` ${missing} de ${loopCount} laço(s) sem medida: posição fracionária, modo não suportado ou apenas um quadro para inclinação.` : '';
    if (limit !== undefined && max !== null && max > limit) {
      checks.push({ label, status: 'fail', detail: `${points} ${max} ${unit} > ${limit} ${unit}.${incomplete}` });
    } else if (limit === undefined && warning) {
      checks.push({ label, status: 'warn', detail: `${warning} de ${loopCount} laço(s) destacam-se da variação local. Maior medida: ${points}${incomplete}` });
    } else if (missing) {
      checks.push({ label, status: 'unmeasured', detail: `${incomplete.trimStart()}${points ? ` Maior medida disponível: ${points}` : ''}` });
    } else {
      checks.push({ label, status: 'pass', detail: points });
    }
  }
  notes.push(`Emendas: maior medida entre laços e canais; inclinação compara variações médias por quadro em janelas de até ${LOOP_WINDOW_MS} ms em cada lado.`);
  if (alternating) notes.push('Nos laços alternados, mede-se cada inversão sem repetir o quadro extremo.');
}

export function inspectAudio(buffer, { kind = 'sfx', options = {} } = {}) {
  if (kind !== 'sfx' && kind !== 'music') throw new Error(`Tipo de áudio inválido: ${kind}.`);
  for (const key of ['maxLoopStep', 'maxLoopSlopeChange']) {
    const limit = options[key];
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 0)) {
      throw new Error(`${key}: informe um limite finito e não negativo.`);
    }
  }
  const wav = parseWav(buffer);
  const { channels, rate, frames } = wav;
  const { peak, rms, dc, railSamples, longestRailRun, firstActive, lastActive, variable, rmsSpread } = measureSignal(wav);
  const metrics = [
    { label: 'Canais', value: channels },
    { label: 'Taxa de amostragem', value: rate, unit: 'Hz' },
    { label: 'Duração', value: frames / rate, unit: 's' },
    { label: 'Pico de amostra', value: peak, unit: 'FS' },
    { label: 'Nível RMS', value: rms, unit: 'FS' },
    { label: 'Fator de crista', value: rms ? 20 * Math.log10(peak / rms) : null, unit: 'dB' },
    { label: 'Variação do RMS por janela', value: rmsSpread, unit: 'dB' },
    { label: 'Maior componente DC por canal', value: dc, unit: 'FS' },
    { label: 'Amostras nos limites PCM', value: railSamples },
    { label: 'Maior sequência no mesmo limite PCM', value: longestRailRun, unit: 'quadros' },
    { label: 'Início do sinal', value: firstActive < 0 ? null : 1000 * firstActive / rate, unit: 'ms' },
    { label: 'Cauda abaixo do limiar', value: lastActive < 0 ? null : 1000 * (frames - 1 - lastActive) / rate, unit: 'ms' },
  ];
  const checks = [
    { label: 'WAV PCM16', status: 'pass' },
    { label: 'Sinal variável', status: variable ? 'pass' : 'fail', ...(!variable && { detail: peak ? 'Sinal constante em cada canal (somente DC).' : 'Todas as amostras são zero.' }) },
    { label: 'Margem digital', status: longestRailRun >= 3 ? 'fail' : railSamples ? 'warn' : 'pass',
      ...(railSamples && { detail: `${railSamples} amostra(s) nos limites PCM; maior sequência no mesmo limite: ${longestRailRun} quadro(s) em um canal. Uma amostra isolada não demonstra recorte.` }) },
  ];
  for (const [label, target, actual] of [['Canais esperados', options.expectedChannels, channels], ['Taxa de amostragem esperada', options.expectedSampleRate, rate]]) {
    if (target !== undefined) checks.push({ label, status: actual === target ? 'pass' : 'fail', detail: `Esperado: ${target}; medido: ${actual}.` });
  }
  const notes = [
    'Início e cauda usam o primeiro e o último quadro que atingem 32/32768 da escala em qualquer canal (aprox. −60 dBFS).',
    `Variação RMS: diferença entre a janela mais forte e a mais fraca, considerando somente janelas não nulas e completas de ${DYNAMICS_WINDOW_MS} ms (mínimo de duas). RMS, DC e fator de crista não estimam volume percebido.`,
  ];
  measureLoops(buffer, wav, options, metrics, checks, notes);
  return { metrics, checks, notes };
}
