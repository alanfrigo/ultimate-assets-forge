function node(tag, text) {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  return result;
}

async function readMetadata(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function reviewPanel(title, load) {
  const details = node('details');
  details.className = 'media-review';
  const status = node('p', 'Carregando prévia…');
  status.className = 'hint';
  details.append(node('summary', title), status);
  let pending = false;
  details.addEventListener('toggle', async () => {
    if (!details.open || pending) return;
    pending = true;
    try {
      await load(details, status);
      status.remove();
    } catch {
      status.textContent = 'Não foi possível revisar este arquivo. Feche e abra para tentar de novo.';
      pending = false;
    }
  });
  return details;
}

export function reviewAtlas(imageURL, metadataURL) {
  return reviewPanel('Revisar animação', async (details) => {
    const image = new Image();
    image.src = imageURL;
    const [data] = await Promise.all([readMetadata(metadataURL), image.decode()]);
    const { frames, frameWidth: width, frameHeight: height, totalDurationMs: duration, pivot, events } = data;
    let end = 0;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 512 || height > 512 ||
        !Array.isArray(frames) || frames.length < 1 || frames.length > 120 ||
        !frames.every(({ x, y, startMs, durationMs, width: w, height: h }) => {
          if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || w !== width || h !== height ||
              x + w > image.naturalWidth || y + h > image.naturalHeight || startMs !== end ||
              !Number.isInteger(durationMs) || durationMs <= 0) return false;
          end += durationMs;
          return true;
        }) || end !== duration || !pivot || !Number.isFinite(pivot.x) || !Number.isFinite(pivot.y) ||
        !Array.isArray(events)) throw new Error('Atlas inválido');

    const canvas = node('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.setAttribute('aria-label', 'Quadro atual do atlas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas indisponível');
    const controls = node('div');
    controls.className = 'actions';
    const play = node('button', 'Reproduzir');
    const step = node('button', 'Avançar quadro');
    play.type = step.type = 'button';
    const caption = node('p');
    caption.className = 'hint';
    const scrub = node('input');
    scrub.type = 'range';
    scrub.min = '0';
    scrub.max = String(frames.length - 1);
    scrub.setAttribute('aria-label', 'Quadro do atlas');
    const cueNames = frames.map((_, i) => events.filter(event => event?.frame === i && typeof event.name === 'string').map(event => event.name).join(', '));
    controls.append(play, step);
    details.append(canvas, scrub, controls, caption);
    let index = 0;
    let nextFrame = 0;
    let start = 0;
    function paint(i) {
      index = i;
      scrub.value = String(i);
      const frame = frames[i];
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(image, frame.x, frame.y, width, height, 0, 0, width, height);
      ctx.strokeStyle = '#fff';
      ctx.beginPath();
      ctx.moveTo(pivot.x - 2, pivot.y + 0.5);
      ctx.lineTo(pivot.x + 3, pivot.y + 0.5);
      ctx.moveTo(pivot.x + 0.5, pivot.y - 2);
      ctx.lineTo(pivot.x + 0.5, pivot.y + 3);
      ctx.stroke();
      caption.textContent = `${i + 1}/${frames.length} · ${frame.startMs}–${frame.startMs + frame.durationMs} ms · Pivô ${pivot.x}, ${pivot.y}${cueNames[i] ? ` · Evento: ${cueNames[i]}` : ''}`;
    }
    function pause() {
      cancelAnimationFrame(nextFrame);
      nextFrame = 0;
      play.textContent = 'Reproduzir';
    }
    function tick(now) {
      if (!details.isConnected || !details.open) { pause(); return; }
      const at = (now - start) % duration;
      let i = index;
      if (at < frames[i].startMs) i = 0;
      while (i < frames.length - 1 && at >= frames[i + 1].startMs) i++;
      if (i !== index) paint(i);
      nextFrame = requestAnimationFrame(tick);
    }
    play.addEventListener('click', () => {
      if (nextFrame) { pause(); return; }
      start = performance.now() - frames[index].startMs;
      nextFrame = requestAnimationFrame(tick);
      play.textContent = 'Pausar';
    });
    scrub.addEventListener('input', () => { pause(); paint(scrub.valueAsNumber); });
    step.addEventListener('click', () => { pause(); paint((index + 1) % frames.length); });
    details.addEventListener('toggle', () => { if (!details.open) pause(); });
    paint(0);
  });
}

export function reviewAudio(audio, metadataURL) {
  return reviewPanel('Revisar áudio', async (details) => {
    const { duration, frames, sampleRate, peak, rms, loop, cues } = await readMetadata(metadataURL);
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isInteger(sampleRate) || sampleRate <= 0 ||
        !Number.isFinite(peak) || !Number.isFinite(rms)) throw new Error('Áudio inválido');
    const db = (value) => value > 0 ? `${(20 * Math.log10(value)).toFixed(1)} dBFS` : '−∞ dBFS';
    const stats = node('p', `${duration.toFixed(3)} s · ${(sampleRate / 1000).toFixed(1)} kHz · Pico ${db(peak)} · RMS ${db(rms)} · ${Array.isArray(cues) ? cues.length : 0} eventos`);
    stats.className = 'hint';
    const isWholeLoop = loop?.startFrame === 0 && loop?.endFrame === frames;
    details.append(stats);
    const markers = Array.isArray(cues) ? cues.filter(cue => Number.isInteger(cue?.startFrame) &&
      cue.startFrame >= 0 && cue.startFrame < frames).sort((a, b) => a.startFrame - b.startFrame) : [];
    if (markers.length) {
      const label = node('label', 'Ir para evento');
      const seek = node('select');
      const placeholder = new Option('Escolha um evento', '');
      placeholder.disabled = true;
      placeholder.selected = true;
      seek.append(placeholder, ...markers.map(cue => {
        const time = cue.startFrame / sampleRate;
        return new Option(`${time.toFixed(3)} s · ${cue.oscillator ?? 'evento'} #${cue.id}`, String(time));
      }));
      seek.addEventListener('change', () => { if (seek.value) audio.currentTime = Number(seek.value); });
      label.append(seek);
      details.append(label);
    }
    if (isWholeLoop) {
      const label = node('label');
      const repeat = node('input');
      repeat.type = 'checkbox';
      repeat.addEventListener('change', () => { audio.loop = repeat.checked; });
      label.className = 'loop-toggle';
      label.append(repeat, ' Testar loop do arquivo');
      details.append(label);
    }
  });
}
