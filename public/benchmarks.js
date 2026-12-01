import { reviewAtlas } from './review.js';

const byId = (id) => document.getElementById(`benchmark-${id}`);
const filters = byId('filters');
const search = byId('search');
const category = byId('category');
const reset = byId('reset');
const retry = byId('retry');
const status = byId('status');
const jump = byId('jump');
const jumpList = byId('jump-list');
const results = byId('sections');
const benchmarkPath = location.pathname;
const pipelinePage = benchmarkPath === '/benchmarks/pipelines-3d';
const blenderMcpPage = benchmarkPath === '/benchmarks/blender-mcp';
const realismPage = benchmarkPath === '/benchmarks/realismo-3d';
const promptWorkflowPage = benchmarkPath === '/benchmarks/prompt-workflow';
const matchedPage = blenderMcpPage || realismPage || promptWorkflowPage;
const comparisonPage = pipelinePage || matchedPage;
const endpoint = comparisonPage ? `/api${benchmarkPath}` : '/api/benchmarks';
const sections = [];
let reportCount = 0;
const activePreviews = new Map();
let activePlayer;
let viewerRuntime;
let runtimeAttempt = 0;
let webGLAvailable = false;
const modelAttempts = new Map();

const numbers = new Intl.NumberFormat('pt-BR', { maximumSignificantDigits: 21 });
const list = (value) => Array.isArray(value) ? value : [];
const text = (value) => typeof value === 'string' ? value.trim() : '';
const normalize = (value) => value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('pt-BR');

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content) node.textContent = content;
  return node;
}

function localUrl(value, pathPattern) {
  if (!text(value)) return null;
  try {
    const url = new URL(value, location.href);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === location.origin &&
        !url.username && !url.password && (!pathPattern || pathPattern.test(url.pathname))) {
      return url.href;
    }
  } catch {
    // A malformed URL is not an evidence link.
  }
  return null;
}

function sourceUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      (url.hostname === 'github.com' || url.hostname === 'x.com') ? url.href : null;
  } catch {
    return null;
  }
}

function link(label, url) {
  const anchor = element('a', '', label);
  anchor.href = url;
  return anchor;
}

function renderMeta(meta, record) {
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    const details = element('dl', 'benchmark-meta');
    for (const [key, raw] of Object.entries(meta)) {
      const label = text(key);
      const value = (Array.isArray(raw) ? raw : [raw]).map(record).filter(Boolean).join(' · ');
      if (!label || !value) continue;
      record(label);
      const item = element('div');
      item.append(element('dt', '', label), element('dd', '', value));
      details.append(item);
    }
    return details.childElementCount ? details : null;
  }
  const value = (Array.isArray(meta) ? meta : [meta]).map(record).filter(Boolean).join(' · ');
  return value ? element('p', 'hint', value) : null;
}

function renderTable(data, index, record) {
  const columns = list(data?.columns);
  if (!columns.length) return null;
  const caption = record(text(data.caption) || (index === 0 ? 'Medições' : `Medições ${index + 1}`));
  const viewport = element('div', 'benchmark-table');
  viewport.setAttribute('role', 'region');
  viewport.setAttribute('aria-label', caption);
  viewport.tabIndex = 0;
  const table = element('table');
  table.append(element('caption', '', caption));
  const header = table.createTHead().insertRow();
  for (const column of columns) {
    const cell = element('th', '', record(column));
    cell.scope = 'col';
    header.append(cell);
  }
  const body = table.createTBody();
  for (const dataRow of list(data.rows)) {
    if (!Array.isArray(dataRow)) continue;
    const row = body.insertRow();
    for (let i = 0; i < columns.length; i++) {
      const value = dataRow[i];
      const cell = element(i === 0 ? 'th' : 'td', Number.isFinite(value) ? 'benchmark-number' : '', record(value));
      if (i === 0) cell.scope = 'row';
      if (value == null) {
        const dash = element('span', '', '—');
        dash.setAttribute('aria-hidden', 'true');
        cell.append(dash, element('span', 'benchmark-sr-only', 'Não informado'));
      }
      row.append(cell);
    }
  }
  if (!body.rows.length) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = columns.length;
    cell.textContent = 'Nenhuma medição publicada nesta tabela.';
  }
  viewport.append(table);
  return viewport;
}

function renderVisuals(images, record) {
  const visuals = element('div', 'benchmark-visuals');
  const grid = element('div', 'benchmark-visual-grid');
  const frames = [];

  function updateScale() {
    let availableWidth = Infinity;
    let widest = 0;
    for (const { image, stage } of frames) {
      availableWidth = Math.min(availableWidth, stage.clientWidth);
      widest = Math.max(widest, image.naturalWidth);
    }
    if (!availableWidth || !widest) return;
    // One pixel scale per set, even when the source dimensions differ.
    const scale = Math.min(1, availableWidth / widest);
    for (const { image } of frames) {
      if (!image.naturalWidth) continue;
      const width = Math.max(1, Math.round(image.naturalWidth * scale));
      const height = Math.max(1, Math.round(image.naturalHeight * scale));
      if (image.getAttribute('width') !== String(width)) image.width = width;
      if (image.getAttribute('height') !== String(height)) image.height = height;
      image.classList.remove('benchmark-image-pending');
    }
  }

  for (const item of list(images)) {
    const url = localUrl(item?.url);
    if (!url) continue;
    const label = record(text(item.label) || 'Captura');
    const figure = element('figure', 'benchmark-capture');
    const caption = element('figcaption');
    const original = link('Abrir original', url);
    original.setAttribute('aria-label', `Abrir original: ${label}`);
    caption.append(element('span', '', label), original);
    const stage = element('div', 'benchmark-image-stage');
    const image = element('img', 'benchmark-image-pending');
    image.alt = label;
    image.loading = 'lazy';
    image.width = 1;
    image.height = 1;
    const failure = element('p', 'hint', 'Captura indisponível.');
    failure.hidden = true;
    image.addEventListener('load', updateScale, { once: true });
    image.addEventListener('error', () => {
      image.hidden = true;
      failure.hidden = false;
    }, { once: true });
    image.src = url;
    stage.append(image, failure);
    figure.append(caption, stage);
    grid.append(figure);
    frames.push({ image, stage });
  }
  if (!frames.length) return null;
  visuals.append(element('p', 'benchmark-block-title', 'Capturas'), grid);
  if (frames.length > 1) {
    grid.dataset.layout = 'compare';
    grid.before(element('p', 'hint', 'As capturas do conjunto são exibidas na mesma escala.'));
  }
  new ResizeObserver(updateScale).observe(grid);
  return visuals;
}

function renderEvidence(links, record, sources) {
  const items = element('ul');
  for (const item of list(links)) {
    const url = localUrl(item?.url);
    if (!url) continue;
    const row = element('li');
    row.append(link(record(text(item.label) || 'Arquivo original'), url));
    items.append(row);
  }
  for (const item of list(sources)) {
    const url = sourceUrl(item?.url);
    if (!url) continue;
    const row = element('li');
    row.append(link(record(text(item.label) || 'Fonte de referência'), url));
    items.append(row);
  }
  if (!items.childElementCount) return null;
  const evidence = element('div', 'benchmark-evidence');
  evidence.append(element('p', 'benchmark-block-title', 'Evidências e arquivos originais'), items);
  return evidence;
}

const hiddenContent = (node) => node.closest('[hidden], details:not([open])');

function closeAtlasReviews(container) {
  for (const details of container.querySelectorAll('details.media-review[open]')) details.open = false;
}

function pauseHiddenMedia() {
  if (activePlayer && (document.hidden || !activePlayer.isConnected || hiddenContent(activePlayer))) activePlayer.pause();
}

function closeHiddenPreviews() {
  for (const { panel, close } of activePreviews.values()) {
    if (!panel.isConnected || hiddenContent(panel)) close();
  }
  pauseHiddenMedia();
}

function renderPlayable(kind, url, label, { loop, context }) {
  const audio = kind === 'audio';
  const track = element('div', 'benchmark-media-track');
  const head = element('div', 'benchmark-media-head');
  head.append(element('p', 'benchmark-block-title', label));
  const player = element(kind);
  if (audio) player.dataset.benchmarkAudio = '';
  else player.playsInline = true;
  player.controls = true;
  player.preload = 'none';
  player.setAttribute('aria-label', context ? `${context}: ${label}` : label);
  if (loop === true) {
    player.loop = true;
    const toggle = element('label', 'benchmark-audio-repeat');
    const repeat = element('input');
    repeat.dataset.benchmarkAudioLoop = '';
    repeat.type = 'checkbox';
    repeat.checked = true;
    repeat.addEventListener('change', () => { player.loop = repeat.checked; });
    toggle.append(repeat, 'Repetir');
    head.append(toggle);
  }
  const failure = element('p', 'hint error', audio
    ? 'Não foi possível carregar esta amostra de áudio.'
    : 'Não foi possível carregar este vídeo.');
  failure.setAttribute('role', 'status');
  failure.hidden = true;
  player.addEventListener('error', () => { failure.hidden = false; });
  player.addEventListener('play', () => {
    if (document.hidden || !player.isConnected || hiddenContent(player)) {
      player.pause();
      return;
    }
    if (activePlayer !== player) activePlayer?.pause();
    activePlayer = player;
  });
  const release = () => {
    if (activePlayer === player) activePlayer = null;
  };
  player.addEventListener('pause', release);
  player.addEventListener('ended', release);
  player.src = url;
  track.append(head, player, failure);
  return track;
}

function renderAudio(items, record) {
  const grid = element('div', 'benchmark-audio-grid');
  for (const item of list(items)) {
    const url = localUrl(item?.url);
    if (!url) continue;
    const label = record(text(item.label) || 'Amostra de áudio');
    grid.append(renderPlayable('audio', url, label, { loop: item.loop }));
  }
  if (!grid.childElementCount) return null;
  const audio = element('div', 'benchmark-audio');
  audio.append(element('p', 'benchmark-block-title', 'Amostras de áudio'), grid);
  return audio;
}

function loadViewerRuntime() {
  if (!viewerRuntime) {
    const path = '/vendor/model-viewer.min.js';
    viewerRuntime = import(runtimeAttempt ? `${path}?tentativa=${runtimeAttempt}` : path)
      .then(({ ModelViewerElement }) => {
        ModelViewerElement.modelCacheSize = 0;
        return ModelViewerElement;
      })
      .catch((error) => {
        viewerRuntime = null;
        runtimeAttempt++;
        throw error;
      });
  }
  return viewerRuntime;
}

function previewButton(kind, action, label) {
  const button = element('button', '', label);
  button.type = 'button';
  button.dataset[`benchmark${kind}${action}`] = '';
  return button;
}

function mountPreview(panel, models, close, compact = false) {
  const controls = element('div', 'benchmark-model-controls');
  const dismiss = previewButton('Model', 'Close', 'Fechar prévia 3D');
  let select;
  if (models.length > 1) {
    select = element('select');
    select.dataset.benchmarkModelSelect = '';
    for (const { label } of models) select.append(element('option', '', label));
    const label = element('label', 'benchmark-model-choice', 'Modelo');
    label.append(select);
    controls.append(label);
  }
  const animationSelect = element('select');
  animationSelect.dataset.benchmarkModelClip = '';
  const animationChoice = element('label', 'benchmark-model-choice', 'Clip');
  animationChoice.append(animationSelect);
  animationChoice.hidden = true;
  controls.append(animationChoice);
  const play = previewButton('Model', 'Play', 'Reproduzir animação');
  const resetCamera = previewButton('Model', 'Reset', 'Redefinir câmera');
  const retryModel = previewButton('Model', 'Retry', 'Tentar novamente');
  controls.append(play, resetCamera);
  const notice = element('p', 'hint benchmark-model-status');
  notice.dataset.benchmarkModelStatus = '';
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-atomic', 'true');
  notice.tabIndex = -1;
  const feedback = element('div', 'benchmark-feedback');
  feedback.append(notice, retryModel);
  const help = element('p', compact ? 'benchmark-sr-only' : 'hint', 'Arraste para girar. Use a roda do mouse ou faça um gesto de pinça para dar zoom. Com foco no modelo, use as setas e Page Up / Page Down.');
  help.id = `${panel.id}-help`;
  const stage = element('div', 'benchmark-model-stage');
  if (compact) {
    panel.append(dismiss, stage, controls, feedback, help);
  } else {
    controls.prepend(dismiss);
    panel.append(controls, feedback, help, stage);
  }

  let viewer;
  let revision = 0;
  let wantsPlayback = false;
  function playback() {
    if (!viewer?.loaded || play.hidden) return;
    const shouldPlay = wantsPlayback && viewer.modelIsVisible && !document.hidden;
    if (shouldPlay && viewer.paused) viewer.play();
    if (!shouldPlay && !viewer.paused) viewer.pause();
    play.textContent = wantsPlayback ? 'Pausar animação' : 'Reproduzir animação';
  }
  function releaseViewer() {
    if (!viewer) return;
    if (viewer.loaded) {
      viewer.pause();
      viewer.src = null;
    }
    viewer.remove();
    viewer = null;
  }
  function failed(message) {
    const viewerHadFocus = viewer && document.activeElement === viewer;
    releaseViewer();
    stage.hidden = play.hidden = animationChoice.hidden = help.hidden = resetCamera.disabled = true;
    notice.classList.add('error');
    notice.textContent = message;
    retryModel.hidden = false;
    if (viewerHadFocus) retryModel.focus({ preventScroll: true });
  }

  async function showModel() {
    const current = ++revision;
    releaseViewer();
    const { label, url } = models[select?.selectedIndex ?? 0];
    if (document.activeElement === retryModel) notice.focus({ preventScroll: true });
    stage.hidden = !compact;
    play.hidden = animationChoice.hidden = help.hidden = retryModel.hidden = resetCamera.disabled = true;
    notice.classList.remove('error');
    notice.textContent = `Carregando ${label}…`;
    if (!webGLAvailable) {
      const context = element('canvas').getContext('webgl2');
      if (!context) {
        failed('WebGL 2 indisponível. Ative a aceleração gráfica ou use outro navegador.');
        return;
      }
      context.getExtension('WEBGL_lose_context')?.loseContext();
      webGLAvailable = true;
    }
    let ModelViewerElement;
    try {
      ModelViewerElement = await loadViewerRuntime();
    } catch {
      if (current === revision) failed('Não foi possível iniciar o visualizador 3D.');
      return;
    }
    if (current !== revision) return;
    const node = viewer = new ModelViewerElement();
    node.setAttribute('alt', `Modelo 3D: ${label}`);
    if (compact) node.setAttribute('aria-describedby', help.id);
    node.setAttribute('camera-controls', '');
    node.setAttribute('disable-pan', '');
    node.setAttribute('disable-tap', '');
    node.setAttribute('touch-action', 'pan-y');
    node.setAttribute('interaction-prompt', 'none');
    node.setAttribute('loading', 'eager');
    node.addEventListener('load', () => {
      if (viewer !== node) {
        // The runtime may finish decoding after its disconnected scene was cleared.
        node.src = null;
        return;
      }
      const clips = node.availableAnimations;
      const clip = clips.find((name) => /walk|marcha|caminhad/i.test(name)) ?? clips[0];
      play.hidden = clip == null;
      animationSelect.replaceChildren(...clips.map(name => element('option', '', name)));
      animationChoice.hidden = clips.length < 2;
      if (clip != null) {
        node.animationCrossfadeDuration = 0;
        node.animationName = animationSelect.value = clip;
      }
      wantsPlayback = !matchMedia('(prefers-reduced-motion: reduce)').matches;
      playback();
      resetCamera.disabled = help.hidden = false;
      notice.textContent = clip == null ? `${label} · Sem animação` : `${label} · Animação: ${clip}`;
    }, { once: true });
    node.addEventListener('error', ({ detail }) => {
      if (detail?.type === 'loadfailure') {
        // The runtime caches failed source URLs; a retry needs a fresh URL key.
        modelAttempts.set(url, (modelAttempts.get(url) ?? 0) + 1);
      }
      if (viewer !== node) return;
      failed(detail?.type === 'webglcontextlost'
        ? 'A conexão com WebGL foi interrompida. Tente novamente ou reabra a página.'
        : 'Não foi possível carregar este modelo 3D. Confira se o arquivo está disponível e tente novamente.');
    });
    node.addEventListener('model-visibility', playback);
    const attempt = modelAttempts.get(url);
    const source = new URL(url);
    if (attempt) source.searchParams.set('benchmark-preview-retry', attempt);
    node.src = source.href;
    stage.hidden = false;
    stage.append(node);
  }

  dismiss.addEventListener('click', () => close(true));
  select?.addEventListener('change', showModel);
  animationSelect.addEventListener('change', () => {
    if (!viewer?.loaded) return;
    const { label } = models[select?.selectedIndex ?? 0];
    viewer.animationName = animationSelect.value;
    notice.textContent = `${label} · Animação: ${viewer.animationName}`;
  });
  retryModel.addEventListener('click', showModel);
  play.addEventListener('click', () => {
    wantsPlayback = !wantsPlayback;
    playback();
  });
  resetCamera.addEventListener('click', () => {
    viewer.cameraOrbit = 'auto auto auto';
    viewer.fieldOfView = 'auto';
    viewer.jumpCameraToGoal();
  });
  document.addEventListener('visibilitychange', playback);
  dismiss.focus({ preventScroll: true });
  showModel();

  return () => {
    revision++;
    document.removeEventListener('visibilitychange', playback);
    releaseViewer();
  };
}

function renderInteractivePreview({ kind, type, id, title, hint, context, poster, independent = false, mount }) {
  const className = `benchmark-${kind.toLowerCase()}`;
  const block = element('div', className);
  const opener = previewButton(kind, 'Open', `Abrir prévia ${type}`);
  const panel = element('div', `${className}-panel`);
  panel.id = `${id}-${kind.toLowerCase()}`;
  panel.hidden = true;
  const group = independent ? id : null;
  if (context) opener.setAttribute('aria-label', `${opener.textContent}: ${context}`);
  opener.setAttribute('aria-controls', panel.id);
  opener.setAttribute('aria-expanded', 'false');
  if (title) block.append(element('p', 'benchmark-block-title', title));
  if (hint) block.append(element('p', 'hint', hint));
  if (poster) block.append(poster);
  block.append(opener, panel);
  opener.addEventListener('click', () => {
    activePreviews.get(group)?.close();
    opener.setAttribute('aria-expanded', 'true');
    opener.hidden = true;
    if (poster) poster.hidden = true;
    panel.hidden = false;
    const close = (restoreFocus = false) => {
      activePreviews.delete(group);
      dispose?.();
      panel.hidden = true;
      panel.replaceChildren();
      opener.hidden = false;
      if (poster) poster.hidden = false;
      opener.setAttribute('aria-expanded', 'false');
      if (restoreFocus) opener.focus({ preventScroll: true });
    };
    const dispose = mount(panel, close);
    activePreviews.set(group, { panel, close });
  });
  return block;
}

function renderPreview(rawModels, record, id) {
  const models = [];
  for (const item of list(rawModels)) {
    const url = localUrl(item?.url);
    if (url) models.push({ url, label: record(text(item.label) || 'Modelo 3D') });
  }
  if (!models.length) return null;
  return renderInteractivePreview({
    kind: 'Model', type: '3D', id, title: 'Prévia interativa',
    hint: 'A prévia no navegador não faz parte da medição do benchmark.',
    mount: (panel, close) => mountPreview(panel, models, close),
  });
}

function renderComparisonPoster(variant, imageUrl, hasModel) {
  const stage = element('div', 'benchmark-image-stage benchmark-comparison-image');
  if (!imageUrl) {
    stage.append(element('p', 'hint', hasModel ? 'Sem imagem publicada'
      : promptWorkflowPage ? 'Sem prévia publicada' : 'Sem imagem ou GLB publicado'));
    return stage;
  }
  const kind = variant.imageKind === 'reference' ? 'Referência' : variant.imageKind === 'render' ? 'Render' : 'Imagem';
  const label = text(variant.image.label) || kind;
  const image = element('img');
  image.alt = label;
  image.loading = 'lazy';
  image.decoding = 'async';
  const failure = element('p', 'hint', 'Imagem indisponível.');
  failure.hidden = true;
  image.addEventListener('error', () => {
    image.hidden = true;
    failure.hidden = false;
  }, { once: true });
  image.src = imageUrl;
  stage.append(image, failure);
  const caption = element('figcaption');
  const original = link('Abrir original', imageUrl);
  original.setAttribute('aria-label', `Abrir original: ${label}`);
  caption.append(element('span', '', kind), original);
  const figure = element('figure', 'benchmark-capture');
  figure.append(caption, stage);
  return figure;
}

function renderComparisonAtlas(atlas, label) {
  const imageUrl = localUrl(atlas?.image?.url, /\.png$/i);
  const metadataUrl = localUrl(atlas?.metadata?.url, /\.json$/i);
  if (!imageUrl || !metadataUrl) return null;
  const preview = reviewAtlas(imageUrl, metadataUrl);
  const summary = preview.firstElementChild;
  summary.textContent = 'Revisar animação do atlas';
  summary.setAttribute('aria-label', `${summary.textContent}: ${label}`);
  return preview;
}

function renderComparisonCard(variant, panelId, index, reportTargets, subject, stage) {
  const label = text(variant?.label);
  if (!label) return null;
  const card = element('article', 'benchmark-comparison-card');
  card.dataset.lane = text(variant.lane) || text(variant.id);
  const id = `${panelId}-variant-${index + 1}`;
  const heading = element('h3', '', label);
  heading.id = id;
  card.setAttribute('aria-labelledby', id);
  const header = element('header');
  header.append(heading, element('p', 'hint', text(variant.status) || 'Sem estado publicado'));
  card.append(header);

  const modelUrl = localUrl(variant.model?.url);
  const imageUrl = localUrl(variant.image?.url);
  const alternateUrl = localUrl(variant.alternateModel?.url);
  const audioUrl = localUrl(variant.audio?.url, /\.wav$/i);
  const videoUrl = localUrl(variant.video?.url, /\.mp4$/i);
  const atlas = promptWorkflowPage ? renderComparisonAtlas(variant.atlas, label) : null;
  const poster = imageUrl || modelUrl || (!audioUrl && !videoUrl && !atlas)
    ? renderComparisonPoster(variant, imageUrl, !!modelUrl) : null;
  const media = element('div', 'benchmark-comparison-media');
  card.append(media);
  if (modelUrl) {
    const models = [{ url: modelUrl, label: alternateUrl ? 'Original' : text(variant.model.label) || label }];
    if (alternateUrl) models.push({ url: alternateUrl, label: text(variant.alternateModel.label) || 'Pivô corrigido' });
    media.append(renderInteractivePreview({
      kind: 'Model', type: '3D', id, context: label, poster, independent: true,
      mount: (panel, close) => mountPreview(panel, models, close, true),
    }));
  } else if (poster) {
    media.append(poster);
    if (imageUrl && !promptWorkflowPage) media.append(element('p', 'hint', 'Sem GLB publicado'));
  }
  if (atlas) media.append(atlas);
  if (audioUrl) media.append(renderPlayable('audio', audioUrl, text(variant.audio.label) || 'Amostra de áudio', {
    context: label, loop: variant.audio.loop,
  }));
  if (videoUrl) media.append(renderPlayable('video', videoUrl, text(variant.video.label) || 'Vídeo', { context: label }));

  const footer = element('footer', 'benchmark-comparison-footer');
  const metrics = element('dl', 'benchmark-meta');
  for (const [name, value, extra] of [['Triângulos', variant.triangles], ['Texturas', variant.textures],
    ['Clips', variant.clips, true], [promptWorkflowPage ? 'Nota cega / 8' : 'Nota visual / 8', variant.visualScore, true],
    ['Tempo ponta a ponta (s)', promptWorkflowPage ? variant.seconds : null, true]]) {
    const measured = Number.isFinite(value);
    if (!measured && (!modelUrl || extra)) continue;
    const metric = element('div');
    const count = element('dd', '', measured ? numbers.format(value) : '');
    if (!measured) {
      const dash = element('span', '', '—');
      dash.setAttribute('aria-hidden', 'true');
      count.append(dash, element('span', 'benchmark-sr-only', 'Não informado'));
    }
    metric.append(element('dt', '', name), count);
    metrics.append(metric);
  }
  if (metrics.childElementCount) footer.append(metrics);
  const target = reportTargets.get(text(variant.reportId));
  if (target) {
    const evidence = link('Ver evidências', `#${encodeURIComponent(target.id)}`);
    evidence.setAttribute('aria-label', `Ver evidências: ${label}`);
    footer.append(evidence);
  }
  const deliveryUrl = localUrl(variant.delivery?.url, /\.glb$/i);
  if (deliveryUrl) {
    const caption = text(variant.delivery.label) || 'Baixar GLB escolhido';
    const delivery = link(caption, deliveryUrl);
    delivery.className = 'benchmark-comparison-download';
    delivery.download = '';
    delivery.setAttribute('aria-label', `${caption}: ${subject} · ${label}${stage ? ` · ${stage}` : ''}`);
    footer.append(delivery);
  }
  if (footer.childElementCount) card.append(footer);
  return card;
}

const matchedLanes = [['claude', 'Claude Code'], ['codex', 'Codex']];
const initialRepetition = realismPage ? 'r1-draft' : blenderMcpPage ? 'r1' : null;
const checkpointLabels = { draft: 'Rascunho', 'review-1': 'Revisão 1', 'review-2': 'Revisão 2' };

function completePair(repetition) {
  return matchedLanes.every(([lane]) =>
    list(repetition?.variants).some(item => item?.lane === lane && localUrl(item.model?.url)));
}

function renderMatchedBrief(group, panel, reportTargets, preferredRepetitions) {
  const workflow = promptWorkflowPage && group.id === 'workflow';
  const scope = workflow ? 'workflow' : null;
  const pattern = realismPage ? /^r[12]-(?:draft|review-[12])$/ : /^(?:r[12]|extended)$/;
  const repetitions = list(group.repetitions).filter(item => promptWorkflowPage ? text(item?.id) : pattern.test(text(item?.id)));
  if (!repetitions.length) return null;
  const select = element('select');
  select.dataset.benchmarkRepetitionSelect = '';
  for (const repetition of repetitions) {
    const id = repetition.id;
    const fallback = promptWorkflowPage ? id : realismPage ? `Repetição ${id[1]} · ${checkpointLabels[id.slice(3)]}`
      : id === 'extended' ? 'Exploratório' : `Repetição ${id[1]}`;
    const option = element('option', '', text(repetition.title) || fallback);
    option.value = repetition.id;
    select.append(option);
  }
  const choice = element('label', 'benchmark-model-choice benchmark-repetition-choice',
    promptWorkflowPage ? (workflow ? 'Item' : 'Fornecedor') : realismPage ? 'Etapa da repetição' : 'Repetição');
  choice.append(select);
  const controls = element('div', 'benchmark-matched-controls');
  const details = [text(group.style), text(group.description)].filter((value) => value && value !== text(group.title));
  if (details.length) controls.append(element('p', 'hint', details.join(' · ')));
  controls.append(choice);
  const grid = element('div', 'benchmark-comparison-grid benchmark-matched-grid');
  panel.append(controls, grid);

  function show() {
    const preferred = preferredRepetitions.get(scope);
    const repetition = repetitions.find(({ id }) => id === preferred)
      ?? repetitions.find(({ id }) => id === initialRepetition)
      ?? (realismPage ? repetitions.find(completePair) : null) ?? repetitions[0];
    select.value = repetition.id;
    if (grid.dataset.repetition === repetition.id) return;
    const variants = list(repetition.variants);
    const displayVariants = promptWorkflowPage ? variants : matchedLanes.map(([lane, label]) => {
      const variant = variants.find((item) => item?.lane === lane);
      return { ...variant, lane, label: text(variant?.label) || label };
    });
    clear();
    const id = `${panel.id}-${repetition.id}`;
    const stage = select.selectedOptions[0].textContent;
    for (const [index, variant] of displayVariants.entries()) {
      const card = renderComparisonCard(variant, id, index, reportTargets, text(group.title), stage);
      if (card) grid.append(card);
    }
    grid.dataset.repetition = repetition.id;
  }
  function clear() {
    if (!grid.dataset.repetition) return;
    if (promptWorkflowPage) closeAtlasReviews(grid);
    for (const player of grid.querySelectorAll('audio, video')) {
      if (activePlayer === player) activePlayer = null;
      player.pause();
      player.removeAttribute('src');
      player.load();
    }
    grid.replaceChildren();
    delete grid.dataset.repetition;
  }
  select.addEventListener('change', () => {
    preferredRepetitions.set(scope, select.value);
    show();
    closeHiddenPreviews();
  });
  return { show, clear };
}

function renderComparison(groups) {
  const comparison = byId('comparison');
  const reportTargets = new Map(sections.flatMap(({ reports }) =>
    reports.map(({ node }) => [node.dataset.reportId, node])));
  const tablist = element('div', 'benchmark-comparison-tabs');
  tablist.setAttribute('role', 'tablist');
  const groupLabel = promptWorkflowPage ? 'Categoria ou ablação' : realismPage ? 'Objeto' : 'Brief';
  tablist.setAttribute('aria-label', realismPage ? 'Objeto comparado' : groupLabel);
  const tabs = [];
  let firstCompletePair;
  const preferredRepetitions = new Map();
  const ordered = pipelinePage
    ? list(groups).slice().sort((a, b) => Number(b?.id === 'prop') - Number(a?.id === 'prop'))
    : list(groups);
  for (const group of ordered) {
    const id = text(group?.id);
    const title = text(group?.title);
    if (!id || !title) continue;
    const panel = element('div', matchedPage ? 'benchmark-matched-brief' : 'benchmark-comparison-grid');
    panel.id = `benchmark-comparison-${id}`;
    panel.dataset.brief = id;
    panel.setAttribute('role', 'tabpanel');
    panel.tabIndex = 0;
    let matched;
    if (matchedPage) {
      matched = renderMatchedBrief(group, panel, reportTargets, preferredRepetitions);
    } else {
      for (const [index, variant] of list(group.variants).entries()) {
        const card = renderComparisonCard(variant, panel.id, index, reportTargets, title);
        if (card) panel.append(card);
      }
    }
    if (!panel.childElementCount) continue;
    const tab = element('button', '', title);
    tab.id = `benchmark-comparison-tab-${id}`;
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    panel.setAttribute('aria-labelledby', tab.id);
    tab.addEventListener('click', () => selectTab(tab));
    tablist.append(tab);
    tabs.push({ tab, panel, matched });
    if (initialRepetition && matched && !firstCompletePair) {
      const first = list(group.repetitions).find(repetition => repetition?.id === initialRepetition);
      if (completePair(first)) firstCompletePair = tab;
    }
  }
  if (!tabs.length) {
    if (realismPage || promptWorkflowPage) {
      const empty = element('p', 'hint', promptWorkflowPage
        ? 'Ainda não há comparações de prompts ou fluxos publicadas.'
        : 'Ainda não há etapas de comparação publicadas.');
      empty.setAttribute('role', 'status');
      comparison.append(empty);
      comparison.hidden = false;
    }
    return;
  }

  comparison.append(tablist);
  let briefSelect;
  if (matchedPage) {
    briefSelect = element('select');
    briefSelect.dataset.benchmarkBriefSelect = '';
    for (const { tab, panel } of tabs) {
      const option = element('option', '', tab.textContent);
      option.value = panel.dataset.brief;
      briefSelect.append(option);
    }
    const choice = element('label', 'benchmark-brief-choice', groupLabel);
    choice.append(briefSelect);
    comparison.append(choice);
    briefSelect.addEventListener('change', () => selectTab(tabs[briefSelect.selectedIndex].tab));

    const narrow = matchMedia('(max-width: 40rem)');
    const updateBriefControl = () => {
      const focused = document.activeElement;
      tablist.hidden = narrow.matches;
      choice.hidden = !narrow.matches;
      for (const { panel } of tabs) {
        panel.setAttribute('role', narrow.matches ? 'group' : 'tabpanel');
        panel.tabIndex = narrow.matches ? -1 : 0;
      }
      if (narrow.matches && tablist.contains(focused)) briefSelect.focus({ preventScroll: true });
      else if (!narrow.matches && focused === briefSelect) {
        tabs[briefSelect.selectedIndex].tab.focus({ preventScroll: true });
      }
    };
    narrow.addEventListener('change', updateBriefControl);
    updateBriefControl();
  }

  function selectTab(selected) {
    for (const { tab, panel, matched } of tabs) {
      const active = tab === selected;
      panel.hidden = !active;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active) {
        if (briefSelect) {
          briefSelect.value = panel.dataset.brief;
          briefSelect.setAttribute('aria-controls', panel.id);
        }
        matched?.show();
      } else {
        matched?.clear();
      }
    }
    closeHiddenPreviews();
  }
  tablist.addEventListener('keydown', (event) => {
    const index = tabs.findIndex(({ tab }) => tab === event.target);
    if (index < 0) return;
    const last = tabs.length - 1;
    let next;
    switch (event.key) {
      case 'ArrowLeft': next = index === 0 ? last : index - 1; break;
      case 'ArrowRight': next = index === last ? 0 : index + 1; break;
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      default: return;
    }
    event.preventDefault();
    const { tab } = tabs[next];
    selectTab(tab);
    tab.focus();
  });
  selectTab(firstCompletePair ?? tabs[0].tab);
  const hint = promptWorkflowPage
    ? 'Escolha uma categoria e um fornecedor para comparar os prompts. Na ablação de fluxo, escolha o item que deseja comparar.'
    : 'Abra as prévias 3D para girar e aproximar os modelos.';
  comparison.append(element('p', 'hint', hint), ...tabs.map(({ panel }) => panel));
  comparison.hidden = false;
}

function mountAtlas(panel, { url, label, width, height, frames, ends, events, loop }, close) {
  const controls = element('div', 'benchmark-atlas-controls');
  const dismiss = previewButton('Atlas', 'Close', 'Fechar prévia 2D');
  const play = previewButton('Atlas', 'Play', 'Reproduzir animação');
  play.hidden = true;
  controls.append(dismiss, play);
  const zoom = element('select');
  zoom.dataset.benchmarkAtlasZoom = '';
  for (const scale of [1, 2, 4, 8]) {
    const option = element('option', '', `${scale}×`);
    option.value = String(scale);
    zoom.append(option);
  }
  const zoomChoice = element('label', 'benchmark-model-choice', 'Zoom');
  zoomChoice.append(zoom);
  zoomChoice.hidden = true;
  controls.append(zoomChoice);

  const notice = element('p', 'hint benchmark-atlas-status', 'Carregando atlas…');
  notice.setAttribute('role', 'status');
  const canvas = element('canvas');
  canvas.dataset.benchmarkAtlasCanvas = '';
  canvas.width = width;
  canvas.height = height;
  zoom.value = Math.max(width, height) <= 64 ? '4' : Math.max(width, height) <= 128 ? '2' : '1';
  const updateZoom = () => { canvas.style.width = `${width * Number(zoom.value)}px`; };
  zoom.addEventListener('change', updateZoom);
  updateZoom();
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', `Quadro atual: ${label}`);
  const stage = element('div', 'benchmark-atlas-stage');
  stage.hidden = true;
  stage.append(canvas);
  const frameInfo = element('p', 'hint benchmark-atlas-frame');
  frameInfo.dataset.benchmarkAtlasFrame = '';
  frameInfo.hidden = true;
  const scrub = element('input');
  scrub.type = 'range';
  scrub.min = '0';
  scrub.max = String(frames.length - 1);
  scrub.value = '0';
  scrub.dataset.benchmarkAtlasScrub = '';
  const scrubLabel = element('label', 'benchmark-atlas-scrub', 'Quadro do atlas');
  scrubLabel.hidden = true;
  scrubLabel.append(scrub);

  const eventInfo = element('div', 'benchmark-atlas-events');
  eventInfo.dataset.benchmarkAtlasEvents = '';
  eventInfo.append(element('p', 'benchmark-block-title', 'Eventos da animação'));
  const eventList = element('ul');
  const eventsByFrame = new Map();
  for (const { frame, name, timeMs } of events) {
    const description = `${name} (${numbers.format(timeMs)} ms)`;
    const atFrame = eventsByFrame.get(frame);
    eventsByFrame.set(frame, atFrame ? `${atFrame}, ${description}` : description);
    eventList.append(element('li', '', `Quadro ${frame + 1} · ${description}`));
  }
  eventInfo.append(events.length ? eventList : element('p', 'hint', 'Nenhum evento registrado.'));
  panel.append(controls, notice, stage, scrubLabel, frameInfo, eventInfo);
  dismiss.addEventListener('click', () => close(true));
  dismiss.focus({ preventScroll: true });

  const context = canvas.getContext('2d');
  function fail() {
    notice.textContent = 'Não foi possível exibir este atlas. Feche a prévia e abra novamente para tentar de novo.';
    notice.classList.add('error');
  }
  if (!context) {
    fail();
    return;
  }
  context.imageSmoothingEnabled = false;
  const image = element('img');
  const duration = ends.at(-1);
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let wantsPlayback = !motion.matches;
  let visible = false;
  let disposed = false;
  let timer;
  let startedAt;
  let position = 0;
  let index = 0;
  const elapsedPosition = () => {
    const elapsed = performance.now() - startedAt;
    return loop ? elapsed % duration : Math.min(elapsed, duration);
  };

  function paint(next) {
    index = next;
    const { x, y, durationMs } = frames[next];
    context.clearRect(0, 0, width, height);
    context.drawImage(image, x, y, width, height, 0, 0, width, height);
    scrub.value = String(next);
    const start = ends[next] - durationMs;
    const cue = eventsByFrame.get(next);
    const description = `${next + 1} / ${frames.length} · ${numbers.format(start)}–${numbers.format(ends[next])} ms · Duração: ${numbers.format(durationMs)} ms${cue ? ` · Eventos: ${cue}` : ''}`;
    scrub.setAttribute('aria-valuetext', description);
    frameInfo.textContent = description;
  }

  function tick() {
    if (document.hidden) {
      syncPlayback();
      return;
    }
    const elapsed = elapsedPosition();
    if (!loop && elapsed >= duration) {
      position = duration;
      timer = undefined;
      wantsPlayback = false;
      paint(frames.length - 1);
      syncPlayback();
      return;
    }
    let next = index && elapsed < ends[index - 1] ? 0 : index;
    while (elapsed >= ends[next]) next++;
    if (next !== index) paint(next);
    // Wake at the next authored frame boundary, not at the monitor refresh rate.
    timer = setTimeout(tick, Math.ceil(ends[next] - elapsed));
  }
  function syncPlayback() {
    play.textContent = wantsPlayback ? 'Pausar animação' : 'Reproduzir animação';
    if (wantsPlayback && visible && !document.hidden && frames.length > 1) {
      if (timer !== undefined) return;
      if (position === duration) position = 0;
      startedAt = performance.now() - position;
      tick();
    } else if (timer !== undefined) {
      position = elapsedPosition();
      clearTimeout(timer);
      timer = undefined;
    }
  }
  function motionChanged() {
    if (motion.matches) {
      wantsPlayback = false;
      syncPlayback();
    }
  }
  const observer = new IntersectionObserver(([entry]) => {
    if (disposed) return;
    visible = entry.isIntersecting;
    syncPlayback();
  });
  play.addEventListener('click', () => {
    wantsPlayback = !wantsPlayback;
    syncPlayback();
  });
  scrub.addEventListener('input', () => {
    wantsPlayback = false;
    syncPlayback();
    const next = scrub.valueAsNumber;
    position = next ? ends[next - 1] : 0;
    paint(next);
  });
  motion.addEventListener('change', motionChanged);
  document.addEventListener('visibilitychange', syncPlayback);
  image.src = url;
  image.decode().then(() => {
    if (disposed) return;
    if (frames.some(({ x, y }) => x + width > image.naturalWidth || y + height > image.naturalHeight)) {
      fail();
      return;
    }
    paint(0);
    notice.hidden = true;
    stage.hidden = frameInfo.hidden = zoomChoice.hidden = false;
    scrubLabel.hidden = play.hidden = frames.length < 2;
    syncPlayback();
    observer.observe(stage);
  }, () => { if (!disposed) fail(); });

  return () => {
    disposed = true;
    clearTimeout(timer);
    observer.disconnect();
    document.removeEventListener('visibilitychange', syncPlayback);
    motion.removeEventListener('change', motionChanged);
    image.removeAttribute('src');
  };
}

function renderAtlas(atlas, record, id) {
  const url = localUrl(atlas?.url);
  if (!url) return null;
  const { frameWidth: width, frameHeight: height } = atlas;
  const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
  if (!positiveInteger(width) || !positiveInteger(height)) return null;
  const frames = list(atlas.frames);
  if (!frames.length) return null;
  const ends = [];
  let duration = 0;
  for (const frame of frames) {
    const { x, y, durationMs } = frame ?? {};
    if (!Number.isSafeInteger(x) || x < 0 || !Number.isSafeInteger(y) || y < 0 || !positiveInteger(durationMs)) return null;
    duration += durationMs;
    if (!Number.isSafeInteger(duration)) return null;
    ends.push(duration);
  }
  const label = record(text(atlas.label) || 'Atlas de animação');
  const events = [];
  for (const event of list(atlas.events)) {
    const name = text(event?.name);
    if (!name || !Number.isSafeInteger(event.frame) || event.frame < 0 || event.frame >= frames.length ||
        !Number.isSafeInteger(event.timeMs) || event.timeMs < 0 || event.timeMs >= duration) continue;
    record(name);
    events.push({ frame: event.frame, name, timeMs: event.timeMs });
  }
  return renderInteractivePreview({
    kind: 'Atlas', type: '2D', id, title: 'Prévia do atlas',
    hint: `${label} · ${record(width)} × ${record(height)} px por quadro`,
    mount: (panel, close) => mountAtlas(panel, { url, label, width, height, frames, ends, events, loop: atlas.loop === true }, close),
  });
}

function renderReport(data, sectionKey) {
  const id = text(data?.id);
  const title = text(data?.title);
  if (!id || !title) return null;
  const parts = [id, title];
  function record(value) {
    const display = Number.isFinite(value) ? numbers.format(value) : typeof value === 'boolean' ? (value ? 'Sim' : 'Não') : text(value);
    if (display) parts.push(display);
    if (Number.isFinite(value) && display !== String(value)) parts.push(String(value));
    return display;
  }
  const report = element('article', 'benchmark-report');
  report.dataset.reportId = id;
  if (comparisonPage) {
    report.id = `benchmark-report-${sectionKey}/${encodeURIComponent(id)}`;
    report.tabIndex = -1;
  }
  const heading = element('h3', '', title);
  heading.id = `benchmark-report-title-${sectionKey}/${encodeURIComponent(id)}`;
  report.setAttribute('aria-labelledby', heading.id);
  const header = element('div', 'benchmark-report-head');
  header.append(heading);
  if (data.status === 'pass') header.append(element('span', 'badge ready', record('Aprovado')));
  if (data.status === 'warn') header.append(element('span', 'badge running', record('Atenção')));
  report.append(header);
  const description = record(data.description);
  if (description) report.append(element('p', 'hint', description));
  const meta = renderMeta(data.meta, record);
  if (meta) report.append(meta);

  let hasEvidence = false;
  list(data.tables).forEach((table, index) => {
    const node = renderTable(table, index, record);
    if (!node) return;
    report.append(node);
    hasEvidence = true;
  });
  const preview = renderPreview(data.models, record, heading.id);
  if (preview) report.append(preview);
  const atlas = renderAtlas(data.atlas, record, heading.id);
  if (atlas) report.append(atlas);
  const audio = renderAudio(data.audio, record);
  if (audio) report.append(audio);
  const visuals = renderVisuals(data.images, record);
  if (visuals) report.append(visuals);
  const evidence = renderEvidence(data.links, record, comparisonPage && data.sources);
  if (evidence) report.append(evidence);
  if (!hasEvidence && !preview && !atlas && !audio && !visuals && !evidence) {
    report.append(element('p', 'hint', 'Este relatório não tem medições, capturas ou arquivos disponíveis.'));
  }
  const notes = element('ul');
  for (const note of list(data.notes)) {
    if (text(note)) notes.append(element('li', '', record(note)));
  }
  if (notes.childElementCount) {
    const block = element('div', 'benchmark-notes');
    block.append(element('p', 'benchmark-block-title', 'Notas e metodologia'), notes);
    report.append(block);
  }
  return { node: report, terms: normalize(parts.join(' ')) };
}

function renderSection(data) {
  const id = text(data?.id);
  const title = text(data?.title);
  if (!id || !title) return null;
  const key = encodeURIComponent(id);
  const summary = text(data.summary);
  const section = comparisonPage
    ? disclosure(title)
    : element('section', 'panel benchmark-section');
  section.id = `benchmark-section-${key}`;
  section.dataset.sectionId = id;
  let body = section;
  if (comparisonPage) {
    body = section.lastElementChild;
    if (summary) body.append(element('p', 'hint', summary));
  } else {
    const heading = element('h2', '', title);
    heading.id = `benchmark-section-title-${key}`;
    section.setAttribute('aria-labelledby', heading.id);
    const head = element('div', 'benchmark-section-head');
    head.append(heading);
    if (summary) head.append(element('p', 'hint', summary));
    section.append(head);
  }
  const reports = [];
  for (const dataReport of list(data.reports)) {
    const report = renderReport(dataReport, key);
    if (!report) continue;
    reports.push(report);
    body.append(report.node);
  }
  if (!reports.length) return null;
  const option = element('option', '', title);
  option.value = id;
  category.append(option);
  const navItem = element('li');
  navItem.append(link(title, `#${encodeURIComponent(section.id)}`));
  jumpList.append(navItem);
  results.append(section);
  return { id, node: section, navItem, reports, terms: normalize(`${id} ${title} ${summary}`) };
}

function disclosure(title) {
  const details = element('details', 'panel benchmark-details');
  const summary = element('summary');
  summary.append(element('h2', '', title));
  details.append(summary, element('div', 'benchmark-details-body'));
  details.addEventListener('toggle', closeHiddenPreviews);
  return details;
}

function collapseEvidence() {
  const details = disclosure('Relatórios e referências');
  details.id = 'benchmark-evidence-details';
  const controls = filters.closest('.benchmark-controls');
  const methodology = byId('methodology');
  methodology.tabIndex = -1;
  controls.before(details);
  details.lastElementChild.append(controls, results, methodology);
}

function revealEvidence(hash) {
  if (!hash) return;
  let target;
  try {
    target = document.getElementById(decodeURIComponent(hash.slice(1)));
  } catch {
    return;
  }
  if (!target || !byId('evidence-details')?.contains(target)) return;
  if (target.closest('[hidden]')) {
    filters.reset();
    applyFilters();
  }
  for (let details = target.closest('details'); details; details = details.parentElement.closest('details')) {
    details.open = true;
  }
  const focus = target.matches('details') ? target.firstElementChild : target;
  focus.focus({ preventScroll: true });
  target.scrollIntoView();
}

function setStatus(message, error = false) {
  status.classList.toggle('error', error);
  status.textContent = message;
}

function applyFilters() {
  const query = normalize(search.value.trim());
  const words = query ? query.split(/\s+/u) : [];
  const selected = category.value;
  reset.disabled = !query && !selected;
  let visible = 0;
  for (const section of sections) {
    const enabled = !selected || selected === section.id;
    let matches = 0;
    for (const report of section.reports) {
      const match = enabled && words.every((word) => section.terms.includes(word) || report.terms.includes(word));
      report.node.hidden = !match;
      if (match) matches++;
    }
    section.node.hidden = section.navItem.hidden = !matches;
    visible += matches;
  }
  closeHiddenPreviews();
  jump.hidden = visible === 0;
  if (!reportCount) setStatus('Ainda não há relatórios de benchmark publicados.');
  else if (!visible) setStatus('Nenhum relatório corresponde aos filtros. Altere a busca ou limpe os filtros.');
  else setStatus(`${visible} de ${reportCount} ${reportCount === 1 ? 'relatório' : 'relatórios'} com os filtros atuais.`);
}

async function load() {
  retry.hidden = true;
  results.setAttribute('aria-busy', 'true');
  setStatus('Carregando relatórios…');
  try {
    const response = await fetch(endpoint, { mode: 'same-origin', headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data?.sections)) throw new Error('Resposta inválida');
    for (const dataSection of data.sections) {
      const section = renderSection(dataSection);
      if (!section) continue;
      sections.push(section);
      reportCount += section.reports.length;
    }
    filters.hidden = search.disabled = category.disabled = !reportCount;
    applyFilters();
    if (comparisonPage) {
      collapseEvidence();
      renderComparison(data.comparisons);
    }
  } catch {
    setStatus('Não foi possível carregar os relatórios de benchmark.', true);
    retry.hidden = false;
  } finally {
    results.setAttribute('aria-busy', 'false');
  }
  if (comparisonPage) revealEvidence(location.hash);
  else if (location.hash.startsWith('#benchmark-section-')) {
    const target = sections.find(({ node }) => `#${encodeURIComponent(node.id)}` === location.hash);
    target?.node.scrollIntoView();
  }
}

filters.addEventListener('submit', (event) => event.preventDefault());
search.addEventListener('input', applyFilters);
category.addEventListener('change', applyFilters);
reset.addEventListener('click', () => {
  filters.reset();
  search.focus();
  applyFilters();
});
retry.addEventListener('click', () => {
  status.focus();
  load();
});
document.addEventListener('visibilitychange', () => {
  pauseHiddenMedia();
  if (promptWorkflowPage && document.hidden) closeAtlasReviews(byId('comparison'));
});
window.addEventListener('pagehide', () => {
  for (const preview of activePreviews.values()) preview.close();
  activePlayer?.pause();
  if (promptWorkflowPage) closeAtlasReviews(byId('comparison'));
});
if (comparisonPage) {
  const title = promptWorkflowPage ? 'Benchmark de prompts e fluxos de trabalho'
    : realismPage ? 'Realismo 3D: Claude Code × Codex'
    : blenderMcpPage ? 'Claude Code × Codex via BlenderMCP' : 'Benchmark de pipelines 3D';
  document.title = `${title} · Ultimate Assets Forge`;
  byId('page-title').textContent = title;
  byId('page-copy').textContent = promptWorkflowPage
    ? 'Compare o prompt simples com o aprimorado em 12 categorias, dentro de cada fornecedor. Em uma comparação separada, veja o que mudou entre um generalista e um fluxo com especialistas.'
    : realismPage
      ? 'Compare os modelos de cada rodada, do rascunho às duas revisões, com a mesma ponte BlenderMCP. Os resultados descrevem apenas estas execuções.'
      : blenderMcpPage
        ? 'Mesma ponte BlenderMCP, três estilos e duas repetições por brief. Os resultados descrevem apenas estas execuções, sem apontar um vencedor geral.'
        : 'Compare as rotas que partiram do mesmo brief.';
  byId('nav-main').removeAttribute('aria-current');
  const nav = promptWorkflowPage ? 'nav-prompt-workflow' : realismPage ? 'nav-realismo'
    : blenderMcpPage ? 'nav-blender-mcp' : 'nav-pipelines';
  byId(nav).setAttribute('aria-current', 'page');
  if (matchedPage) document.body.classList.add('benchmarks-matched');
  if (promptWorkflowPage) {
    byId('comparison-title').textContent = 'Resultados lado a lado';
    byId('methodology-preview').textContent = 'A nota cega, quando publicada, vai de 0 a 8. Quando houver GLB, abra a prévia para girar e aproximar o modelo. A aparência no navegador não faz parte da avaliação.';
    search.placeholder = 'Ex.: Claude, Codex, ComfyUI ou sprites';
  } else if (matchedPage) {
    byId('methodology-preview').textContent = realismPage
      ? 'A prévia abre o GLB original por padrão. Quando houver uma versão com pivô corrigido, troque de versão na mesma prévia. A aparência no navegador não faz parte da medição.'
      : 'A prévia interativa abre o GLB original. A aparência e o desempenho no navegador não fazem parte da medição.';
    search.placeholder = 'Ex.: repetição, Claude, Codex ou Blender';
  } else {
    search.placeholder = 'Ex.: agrimensor, rig, textura ou Blender';
  }
  window.addEventListener('hashchange', () => revealEvidence(location.hash));
  byId('main').addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target.closest('a[href^="#"]');
    if (anchor?.hash === location.hash) revealEvidence(anchor.hash);
  });
}
load();
