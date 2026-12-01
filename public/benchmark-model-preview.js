let runtime;
let preview;

function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

function loadRuntime() {
  return runtime ??= import('/vendor/model-viewer.min.js').then(({ ModelViewerElement }) => {
    ModelViewerElement.modelCacheSize = 0;
    return ModelViewerElement;
  }).catch(error => {
    runtime = undefined;
    throw error;
  });
}

function createPreview() {
  const dialog = element('dialog');
  dialog.className = 'benchmark-asset-dialog';
  dialog.setAttribute('aria-labelledby', 'benchmark-asset-title');
  const header = element('header');
  const title = element('h2');
  title.id = 'benchmark-asset-title';
  const close = element('button', 'Fechar');
  close.type = 'button';
  close.autofocus = true;
  close.addEventListener('click', () => dialog.close());
  header.append(title, close);
  const stage = element('div');
  stage.className = 'benchmark-asset-stage';
  const status = element('p');
  status.id = 'benchmark-asset-status';
  status.setAttribute('role', 'status');
  const play = element('button');
  play.type = 'button';
  play.hidden = true;
  play.className = 'benchmark-asset-play';
  const download = element('a', 'Baixar GLB original');
  download.download = '';
  dialog.append(header, stage, status, play, download);
  document.body.append(dialog);

  let generation = 0;
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    generation++;
    stage.replaceChildren();
    play.onclick = null;
    download.removeAttribute('href');
  });

  return async (url, label) => {
    const request = ++generation;
    title.textContent = label;
    stage.replaceChildren();
    play.hidden = true;
    play.onclick = null;
    download.href = url;
    status.textContent = 'Carregando modelo e materiais…';
    if (!dialog.open) dialog.showModal();
    const isCurrent = () => dialog.open && generation === request;
    const failed = () => {
      if (!isCurrent()) return;
      stage.replaceChildren();
      play.hidden = true;
      play.onclick = null;
      status.textContent = 'Não foi possível exibir o modelo neste navegador. Você pode baixar o GLB original.';
    };
    try {
      const ModelViewerElement = await loadRuntime();
      if (!isCurrent()) return;
      const viewer = new ModelViewerElement();
      viewer.setAttribute('alt', `Modelo 3D: ${label}`);
      viewer.setAttribute('aria-describedby', status.id);
      viewer.setAttribute('camera-controls', '');
      viewer.setAttribute('touch-action', 'none');
      viewer.setAttribute('interaction-prompt', 'none');
      viewer.setAttribute('loading', 'eager');
      viewer.addEventListener('load', () => {
        if (!isCurrent()) return;
        status.textContent = 'Arraste para girar; use a roda do mouse ou o gesto de pinça para aproximar.';
        const clip = viewer.availableAnimations[0];
        if (!clip) return;
        viewer.animationName = clip;
        play.hidden = false;
        play.textContent = 'Reproduzir animação';
        play.onclick = () => {
          if (viewer.paused) viewer.play();
          else viewer.pause();
          play.textContent = viewer.paused ? 'Reproduzir animação' : 'Pausar animação';
        };
      }, { once: true });
      viewer.addEventListener('error', failed, { once: true });
      // Load the original container, including its PBR materials and embedded image maps.
      viewer.src = url;
      stage.append(viewer);
    } catch {
      failed();
    }
  };
}

export function modelPreviewButton(source, label) {
  if (typeof source !== 'string' || !source.startsWith('/benchmarks/files/')) return null;
  const url = new URL(source, location.origin);
  if (url.origin !== location.origin || !url.pathname.startsWith('/benchmarks/files/') ||
      !url.pathname.toLowerCase().endsWith('.glb')) return null;
  const button = element('button', 'Ver em 3D');
  button.type = 'button';
  button.className = 'benchmark-asset-open';
  button.setAttribute('aria-label', `Ver em 3D: ${label}`);
  button.setAttribute('aria-haspopup', 'dialog');
  button.addEventListener('click', () => {
    preview ??= createPreview();
    void preview(url.href, label);
  });
  return button;
}
