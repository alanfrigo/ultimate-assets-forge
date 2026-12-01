const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const PCM_SCALE = 32_768;
const PEAK_LIMIT = Math.floor(0.9 * PCM_SCALE);
const MAX_MUSIC_SECONDS = 120;
const MAX_EVENTS = 2_048;
const MAX_ACTIVE_FRAMES = 240 * SAMPLE_RATE;
const PITCHED = ['sine', 'triangle', 'saw', 'square'];
const TAU = 2 * Math.PI;

const number = (minimum, maximum, description) => ({
  type: 'number', minimum, maximum, ...(description && { description }),
});
const object = (properties, required) => ({
  type: 'object', additionalProperties: false, properties, required,
});
const array = (items, maxItems) => ({ type: 'array', minItems: 1, maxItems, items });
const midi = { type: 'integer', minimum: 0, maximum: 127 };
const frequency = number(8, 16_000, 'Frequência em Hz.');
const gain = number(0, 1);
const voiceControls = {
  gain,
  pan: number(-1, 1, 'Panorama estéreo: -1 à esquerda, +1 à direita.'),
  attack: number(0.001, 2, 'Tempo de ataque em segundos.'),
  release: number(0.001, 2, 'Tempo de queda em segundos, incluído na duração do evento.'),
  lowpass: number(30, 16_000, 'Frequência de corte do filtro passa-baixas em Hz.'),
};
const pitchKeys = ['frequency', 'midi', 'endFrequency', 'endMidi'];
const sfxEvent = {
  ...object({
    start: number(0, 30, 'Início em segundos.'),
    duration: number(0.001, 30, 'Duração em segundos.'),
    oscillator: { enum: [...PITCHED, 'noise'] },
    frequency,
    midi,
    endFrequency: frequency,
    endMidi: midi,
    ...voiceControls,
  }, ['start', 'duration', 'oscillator']),
  if: { properties: { oscillator: { const: 'noise' } } },
  then: { not: { anyOf: pitchKeys.map(key => ({ required: [key] })) } },
  else: {
    oneOf: [{ required: ['frequency'] }, { required: ['midi'] }],
    not: { required: ['endFrequency', 'endMidi'] },
  },
};
const note = object({
  start: number(0, 600, 'Início em batidas a partir de zero.'),
  duration: number(1 / 128, 600, 'Duração em batidas.'),
  midi,
  velocity: gain,
}, ['start', 'duration', 'midi']);
const track = object({
  oscillator: { enum: PITCHED },
  ...voiceControls,
  notes: array(note, 512),
}, ['oscillator', 'notes']);

export const audioSchemas = {
  sfx: object({
    duration: number(0.001, 30, 'Duração total em segundos. As camadas podem se sobrepor.'),
    gain,
    events: array(sfxEvent, 256),
  }, ['duration', 'events']),
  music: object({
    bpm: number(30, 300),
    beats: number(0.25, 600, 'Duração total em batidas, limitada a 120 segundos.'),
    loop: { type: 'boolean' },
    gain,
    tracks: array(track, 12),
  }, ['bpm', 'beats', 'tracks']),
};

function validate(schema, value, path) {
  if (schema.enum) {
    if (!schema.enum.includes(value)) throw new Error(`${path}: use ${schema.enum.join(', ')}.`);
    return;
  }
  switch (schema.type) {
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${path}: informe um objeto.`);
      }
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key)) throw new Error(`${path}.${key}: campo obrigatório.`);
      }
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties, key)) throw new Error(`${path}.${key}: campo desconhecido.`);
        validate(schema.properties[key], value[key], `${path}.${key}`);
      }
      return;
    }
    case 'array':
      if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) {
        throw new Error(`${path}: informe uma lista com ${schema.minItems} a ${schema.maxItems} itens.`);
      }
      for (let i = 0; i < value.length; i++) validate(schema.items, value[i], `${path}[${i}]`);
      return;
    case 'boolean':
      if (typeof value !== 'boolean') throw new Error(`${path}: use true ou false.`);
      return;
    case 'number':
    case 'integer':
      if (!Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value)) ||
          value < schema.minimum || value > schema.maximum) {
        const type = schema.type === 'integer' ? 'um inteiro' : 'um número';
        throw new Error(`${path}: informe ${type} entre ${schema.minimum} e ${schema.maximum}.`);
      }
  }
}

function midiHz(midiNote) {
  return 440 * 2 ** ((midiNote - 69) / 12);
}

function eventPlan(kind, recipe, total, framesPerUnit, frames) {
  const events = [];
  const lastTime = total + 4 * Number.EPSILON * total;
  let activeFrames = 0;

  function add(path, timing, voice, frequency, endFrequency, track) {
    const end = timing.start + timing.duration;
    if (end > lastTime) throw new Error(`${path}: início + duração ultrapassa o fim da faixa.`);
    if (events.length === MAX_EVENTS) throw new Error(`Receita: limite de ${MAX_EVENTS} eventos.`);
    const startFrame = Math.round(timing.start * framesPerUnit);
    const endFrame = Math.min(frames, Math.round(end * framesPerUnit));
    if ((activeFrames += endFrame - startFrame) > MAX_ACTIVE_FRAMES) {
      throw new Error(`Receita: a soma das durações dos eventos não pode exceder 240 segundos.`);
    }
    const cue = { id: events.length + 1, startFrame, endFrame, oscillator: voice.oscillator };
    if (frequency !== null) Object.assign(cue, { frequency, endFrequency });
    if (timing.midi !== undefined) cue.midi = timing.midi;
    if (track !== undefined) cue.track = track;
    events.push({ cue, voice, gain: (voice.gain ?? 0.5) * (timing.velocity ?? 1) });
  }

  if (kind === 'sfx') {
    recipe.events.forEach((event, i) => {
      const path = `receita.events[${i}]`;
      if (event.oscillator === 'noise') {
        if (pitchKeys.some(key => Object.hasOwn(event, key))) {
          throw new Error(`${path}: o oscilador noise não aceita frequência nem MIDI.`);
        }
        add(path, event, event, null, null);
        return;
      }
      if ((event.frequency === undefined) === (event.midi === undefined)) {
        throw new Error(`${path}: informe exatamente um de frequency ou midi.`);
      }
      if (event.endFrequency !== undefined && event.endMidi !== undefined) {
        throw new Error(`${path}: escolha somente um de endFrequency ou endMidi.`);
      }
      const startHz = event.frequency ?? midiHz(event.midi);
      const endHz = event.endFrequency ?? (event.endMidi === undefined ? startHz : midiHz(event.endMidi));
      add(path, event, event, startHz, endHz);
    });
  } else {
    recipe.tracks.forEach((voice, trackIndex) => {
      voice.notes.forEach((note, noteIndex) => {
        const hz = midiHz(note.midi);
        add(`receita.tracks[${trackIndex}].notes[${noteIndex}]`, note, voice, hz, hz, trackIndex);
      });
    });
  }
  return events;
}

function eventSeed(seed, id) {
  let state = seed ^ Math.imul(id, 0x9e3779b9);
  state = Math.imul(state ^ (state >>> 16), 0x21f0aaad);
  state = Math.imul(state ^ (state >>> 15), 0x735a2d97);
  return (state ^ (state >>> 15)) || 1;
}

function smooth(t) {
  return t * t * (3 - 2 * t);
}

// Correct discontinuities of saw and square waves within one sample of each edge.
function polyBlep(phase, step) {
  if (phase < step) {
    const t = phase / step;
    return t + t - t * t - 1;
  }
  if (phase > 1 - step) {
    const t = (phase - 1) / step;
    return t * t + t + t + 1;
  }
  return 0;
}

function mixEvent(mix, { cue, voice, gain }, seed) {
  if (gain === 0) return;
  const { id, startFrame, endFrame, oscillator, frequency, endFrequency } = cue;
  const last = endFrame - startFrame - 1;
  let attack = Math.round((voice.attack ?? 0.005) * SAMPLE_RATE);
  let release = Math.round((voice.release ?? 0.02) * SAMPLE_RATE);
  if (attack + release > last) {
    attack = Math.max(1, Math.floor(last * attack / (attack + release)));
    release = last - attack;
  }

  const pan = ((voice.pan ?? 0) + 1) * Math.PI / 4;
  const left = Math.cos(pan) * gain;
  const right = Math.sin(pan) * gain;
  const filter = voice.lowpass === undefined ? 1 : 1 - Math.exp(-TAU * voice.lowpass / SAMPLE_RATE);
  let filtered = 0;
  let state = eventSeed(seed, id);
  let phase = (state >>> 0) / 0x1_0000_0000;
  let step = (frequency ?? 0) / SAMPLE_RATE;
  const glide = endFrequency === frequency ? 1 : (endFrequency / frequency) ** (1 / last);

  let offset = startFrame * CHANNELS;
  for (let i = 0; i <= last; i++, offset += CHANNELS) {
    let wave;
    switch (oscillator) {
      case 'sine': wave = Math.sin(TAU * phase); break;
      case 'triangle': wave = 1 - 4 * Math.abs(phase - 0.5); break;
      case 'saw': wave = 2 * phase - 1 - polyBlep(phase, step); break;
      case 'square': {
        const shifted = phase < 0.5 ? phase + 0.5 : phase - 0.5;
        wave = (phase < 0.5 ? 1 : -1) + polyBlep(phase, step) - polyBlep(shifted, step);
        break;
      }
      case 'noise':
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        wave = (state >>> 0) / 0x8000_0000 - 1;
        break;
    }
    phase += step;
    if (phase >= 1) phase -= 1;
    step *= glide;
    if (filter !== 1) {
      filtered += filter * (wave - filtered);
      wave = filtered;
    }
    if (i < attack) wave *= smooth(i / attack);
    else if (last - i < release) wave *= smooth((last - i) / release);
    mix[offset] += wave * left;
    mix[offset + 1] += wave * right;
  }
}

function fadeLoopSeam(mix, frames) {
  const fade = Math.min(Math.floor(frames / 2), SAMPLE_RATE * 0.005);
  for (let i = 0; i < fade; i++) {
    const scale = smooth(i / fade);
    const start = i * CHANNELS;
    const end = (frames - 1 - i) * CHANNELS;
    mix[start] *= scale;
    mix[start + 1] *= scale;
    mix[end] *= scale;
    mix[end + 1] *= scale;
  }
}

function encodeWav(mix, frames, cues, loop, gain) {
  let rawPeak = 0;
  for (let i = 0; i < mix.length; i++) rawPeak = Math.max(rawPeak, Math.abs(mix[i]));
  const appliedGain = rawPeak * gain > PEAK_LIMIT / PCM_SCALE ? PEAK_LIMIT / (PCM_SCALE * rawPeak) : gain;
  const scale = appliedGain * PCM_SCALE;
  const dataSize = mix.length * 2;
  const cueCount = cues.length + (loop ? 1 : 0);
  const cueSize = 4 + 24 * cueCount;
  const cueOffset = 44 + dataSize;
  const loopOffset = cueOffset + 8 + cueSize;
  const wav = Buffer.allocUnsafe(loopOffset + (loop ? 68 : 0));
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(CHANNELS, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * CHANNELS * 2, 28);
  wav.writeUInt16LE(CHANNELS * 2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataSize, 40);

  const pcm = new DataView(wav.buffer, wav.byteOffset + 44, dataSize);
  let peak = 0;
  let sumSquares = 0;
  for (let i = 0; i < mix.length; i++) {
    const sample = Math.round(mix[i] * scale);
    peak = Math.max(peak, Math.abs(sample));
    sumSquares += sample * sample;
    pcm.setInt16(i * 2, sample, true);
  }

  wav.fill(0, cueOffset);
  wav.write('cue ', cueOffset);
  wav.writeUInt32LE(cueSize, cueOffset + 4);
  wav.writeUInt32LE(cueCount, cueOffset + 8);
  for (let i = 0; i < cueCount; i++) {
    const offset = cueOffset + 12 + i * 24;
    wav.writeUInt32LE(cues[i]?.id ?? loop.cueId, offset);
    wav.write('data', offset + 8);
    wav.writeUInt32LE(cues[i]?.startFrame ?? loop.startFrame, offset + 20);
  }
  if (loop) {
    wav.write('smpl', loopOffset);
    wav.writeUInt32LE(60, loopOffset + 4);
    wav.writeUInt32LE(Math.round(1e9 / SAMPLE_RATE), loopOffset + 16);
    wav.writeUInt32LE(60, loopOffset + 20);
    wav.writeUInt32LE(1, loopOffset + 36);
    wav.writeUInt32LE(loop.cueId, loopOffset + 44);
    // The chunk stores an inclusive end; JSON frame ranges are half-open.
    wav.writeUInt32LE(frames - 1, loopOffset + 56);
  }
  return { wav, appliedGain, peak: peak / PCM_SCALE, rms: Math.sqrt(sumSquares / mix.length) / PCM_SCALE };
}

export function renderAudio(kind, recipe, seed = 0) {
  if (kind !== 'sfx' && kind !== 'music') throw new Error(`Tipo de áudio inválido: ${String(kind)}.`);
  validate(audioSchemas[kind], recipe, 'receita');
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    throw new Error('Semente: informe um inteiro entre 0 e 4294967295.');
  }

  const music = kind === 'music';
  const total = music ? recipe.beats : recipe.duration;
  const framesPerUnit = music ? SAMPLE_RATE * 60 / recipe.bpm : SAMPLE_RATE;
  const frames = Math.round(total * framesPerUnit);
  if (music && frames > MAX_MUSIC_SECONDS * SAMPLE_RATE) {
    throw new Error(`receita.beats: a duração da música não pode exceder ${MAX_MUSIC_SECONDS} segundos no BPM informado.`);
  }
  const events = eventPlan(kind, recipe, total, framesPerUnit, frames);
  const mix = new Float32Array(frames * CHANNELS);
  for (const event of events) mixEvent(mix, event, seed);
  const loop = music && recipe.loop ? { startFrame: 0, endFrame: frames, cueId: events.length + 1 } : null;
  if (loop) fadeLoopSeam(mix, frames);
  const cues = events.map(event => event.cue);
  const { wav, appliedGain, peak, rms } = encodeWav(mix, frames, cues, loop, recipe.gain ?? 1);
  const metadata = {
    format: 'pcm_s16le', sampleRate: SAMPLE_RATE, channels: CHANNELS, frames,
    duration: frames / SAMPLE_RATE, appliedGain, peakCeiling: PEAK_LIMIT / PCM_SCALE,
    peak, rms, loop, cues,
  };
  if (music) Object.assign(metadata, { bpm: recipe.bpm, beats: total });
  return [
    { name: 'audio.wav', bytes: wav },
    { name: 'audio.json', bytes: Buffer.from(JSON.stringify(metadata)) },
  ];
}
