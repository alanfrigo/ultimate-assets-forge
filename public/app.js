import { reviewAtlas, reviewAudio } from './review.js';
import { mountStaged3D } from './staged-3d.js';
import { enhanceAssetPrompt } from './prompt-enhancement.mjs';

const form = document.querySelector('#forge');
const { name, kind, style, seed, provider, recipe, prompt, model, plan } = form.elements;
const byId = (id) => document.getElementById(id);
const submit = byId('submit');
const exampleButton = byId('load-example');
const formStatus = byId('form-status');
const galleryStatus = byId('gallery-status');
const jobsList = byId('jobs');
const compareLeft = byId('compare-left');
const compareRight = byId('compare-right');
const comparison = byId('comparison');
const fileInput = byId('plan-file');
const fileStatus = byId('file-status');
const enhanceButton = byId('enhance-prompt');
const restoreButton = byId('restore-prompt');
const enhancementStatus = byId('enhancement-status');
let promptSnapshot = null;

const modeHints = {
  recipe: 'Renderiza a receita JSON localmente. A categoria define o formato da receita; não há geração a partir de texto.',
  claude: 'Usa o Claude para gerar uma receita a partir da descrição e depois renderiza localmente. Requer o CLI do Claude configurado; a descrição é enviada ao provedor pelo CLI.',
  codex: 'Usa o Codex para gerar uma receita a partir da descrição e depois renderiza localmente. Requer o CLI do Codex configurado; a descrição é enviada ao provedor pelo CLI.',
  comfy: 'Executa um grafo no ComfyUI local. Forneça um plano JSON confiável, em formato executável pela API, com os nós e modelos já instalados. Use apenas grafos que você revisou.',
};

function syncMode() {
  const isRecipe = provider.value === 'recipe';
  const isComfy = provider.value === 'comfy';
  const isPrompt = !isRecipe && !isComfy;
  byId('recipe-fields').hidden = recipe.disabled = !isRecipe;
  byId('prompt-fields').hidden = prompt.disabled = isRecipe;
  byId('model-field').hidden = model.disabled = !isPrompt;
  byId('prompt-hint').textContent = isComfy ? 'Usada se o plano declarar um binding de prompt.' : 'Obrigatória, até 6000 caracteres.';
  byId('comfy-fields').hidden = plan.disabled = fileInput.disabled = !isComfy;
  prompt.required = isPrompt;
  plan.required = isComfy;
  byId('mode-hint').textContent = modeHints[provider.value];
}

function clearEnhancement() {
  promptSnapshot = null;
  restoreButton.hidden = true;
  enhancementStatus.textContent = '';
}

enhanceButton.addEventListener('click', () => {
  const original = prompt.value;
  if (!original.trim()) {
    enhancementStatus.textContent = 'Escreva o que deseja criar antes de aprimorar.';
    prompt.focus();
    return;
  }
  const improved = enhanceAssetPrompt(kind.value, original);
  if (improved.length > prompt.maxLength) {
    enhancementStatus.textContent = `O aprimoramento excederia ${prompt.maxLength} caracteres; o texto não foi alterado.`;
    return;
  }
  if (improved === original) {
    enhancementStatus.textContent = 'O texto já inclui as orientações desta categoria.';
    return;
  }
  promptSnapshot = { original, improved };
  prompt.value = improved;
  restoreButton.hidden = false;
  enhancementStatus.textContent = 'Orientações em inglês acrescentadas localmente. Seu texto foi preservado e continua editável.';
  prompt.focus();
});

restoreButton.addEventListener('click', () => {
  prompt.value = promptSnapshot.original;
  clearEnhancement();
  prompt.focus();
});

prompt.addEventListener('input', () => {
  if (!promptSnapshot) enhancementStatus.textContent = '';
});

async function request(path, options) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) {
    throw new Error(typeof data?.error === 'string' ? data.error : `Falha na resposta do servidor (HTTP ${response.status}).`);
  }
  return data;
}

const drafts = new Map();
let examples;
let exampleRequest;
let activeKind = kind.value;

function syncRecipe({ replace = false } = {}) {
  const example = examples && Object.hasOwn(examples, activeKind) ? examples[activeKind] : undefined;
  if ((replace || !drafts.has(activeKind)) && example !== undefined) {
    drafts.set(activeKind, JSON.stringify(example, null, 2));
  }
  recipe.value = drafts.get(activeKind) ?? '';
  exampleButton.disabled = Boolean(exampleRequest) || Boolean(examples && example === undefined);
  byId('example-status').textContent = exampleRequest ? 'Carregando exemplos…'
    : examples ? (example === undefined ? 'Sem exemplo para esta categoria.' : (replace ? 'Exemplo carregado.' : 'Exemplo disponível.'))
      : 'Exemplos indisponíveis. Você pode tentar novamente ou editar o JSON.';
}

async function loadExamples(replace = false) {
  if (examples) {
    syncRecipe({ replace });
    return;
  }
  if (exampleRequest) return;
  const requestedKind = activeKind;
  const previousDraft = drafts.get(requestedKind);
  exampleRequest = request('/api/examples');
  syncRecipe();
  try {
    examples = await exampleRequest;
  } catch {
    examples = undefined;
  } finally {
    exampleRequest = undefined;
    syncRecipe({ replace: replace && activeKind === requestedKind && drafts.get(requestedKind) === previousDraft });
  }
}

provider.addEventListener('change', syncMode);
kind.addEventListener('change', () => {
  if (promptSnapshot && prompt.value === promptSnapshot.improved) prompt.value = promptSnapshot.original;
  clearEnhancement();
  activeKind = kind.value;
  syncRecipe();
});
recipe.addEventListener('input', () => drafts.set(activeKind, recipe.value));
exampleButton.addEventListener('click', () => void loadExamples(true));

function parseObject(text, title) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${title}: o texto não é um JSON válido.`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${title}: informe um objeto JSON.`);
  }
  return value;
}

let fileVersion = 0;
plan.addEventListener('input', () => {
  fileVersion += 1;
  fileInput.value = '';
  plan.setCustomValidity('');
  fileStatus.textContent = '';
});
fileInput.addEventListener('change', async () => {
  const version = ++fileVersion;
  const file = fileInput.files[0];
  if (!file) return;
  fileStatus.textContent = 'Lendo arquivo…';
  plan.setCustomValidity('Aguarde a leitura do arquivo.');
  try {
    const text = (await file.text()).replace(/^\uFEFF/, '');
    if (version !== fileVersion) return;
    parseObject(text, 'Plano');
    plan.value = text;
    plan.setCustomValidity('');
    fileStatus.textContent = `Arquivo carregado: ${file.name}`;
  } catch (error) {
    if (version !== fileVersion) return;
    fileInput.value = '';
    plan.setCustomValidity('Selecione um arquivo válido ou edite o plano JSON.');
    fileStatus.textContent = `Arquivo não carregado. ${error.message}`;
  }
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  formStatus.classList.remove('error');
  const body = {
    brief: { name: name.value, kind: kind.value, style: style.value.trim(), prompt: '', seed: seed.valueAsNumber },
    provider: provider.value,
  };
  let field;
  try {
    switch (body.provider) {
      case 'recipe':
        field = recipe;
        body.recipe = parseObject(recipe.value, 'Receita');
        break;
      case 'comfy':
        field = plan;
        body.brief.prompt = prompt.value.trim();
        body.plan = parseObject(plan.value, 'Plano');
        break;
      default:
        field = prompt;
        body.brief.prompt = prompt.value.trim();
        if (!body.brief.prompt) throw new Error('Descreva o asset que deseja gerar.');
        if (model.value.trim()) body.model = model.value.trim();
    }
  } catch (error) {
    formStatus.classList.add('error');
    formStatus.textContent = error.message;
    field.focus();
    return;
  }

  submit.disabled = true;
  formStatus.textContent = 'Enviando job…';
  try {
    const job = await request('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    formStatus.textContent = `Job ${job.id} aceito. Acompanhe na galeria.`;
    void refreshJobs();
  } catch (error) {
    formStatus.classList.add('error');
    formStatus.textContent = `Não foi possível confirmar o envio. ${error.message}`;
  } finally {
    submit.disabled = false;
  }
});

const categories = new Map(Array.from(kind.options, (option) => [option.value, option.textContent]));
const providers = new Map(Array.from(provider.options, (option) => [option.value, option.textContent]));
const statuses = new Map([['running', 'Em processamento'], ['ready', 'Pronto'], ['failed', 'Falhou']]);

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function artifactURL(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value, location.href);
    return url.protocol === location.protocol && url.origin === location.origin && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function renderArtifacts(artifacts, { compact = false } = {}) {
  const list = element('ul', undefined, 'artifacts');
  const atlas = artifactURL(artifacts.find(file => file.name === 'atlas.json')?.url);
  const audioMeta = artifactURL(artifacts.find(file => file.name === 'audio.json')?.url);
  for (const { name, url, width, height, bytes } of artifacts) {
    if (compact && /\.(?:json)$/i.test(name)) continue;
    const item = element('li');
    const href = artifactURL(url);
    if (!href) {
      item.append(element('span', `${name} — link indisponível`));
      list.append(item);
      continue;
    }
    if (/\.(?:png|jpe?g|webp|gif)$/i.test(name)) {
      const image = element('img');
      if (['atlas.png', 'tileset.png', 'sprite.png'].includes(name)) image.className = 'pixel-art';
      image.alt = `Prévia de ${name}`;
      image.loading = 'lazy';
      image.src = href;
      item.append(image);
      if (name === 'atlas.png' && atlas) item.append(reviewAtlas(href, atlas));
    } else if (/\.(?:wav|flac|mp3|opus|ogg)$/i.test(name)) {
      const audio = element('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.setAttribute('aria-label', `Ouvir ${name}`);
      audio.src = href;
      item.append(audio);
      if (name === 'audio.wav' && audioMeta) item.append(reviewAudio(audio, audioMeta));
    }
    if (Number.isFinite(bytes) || (width && height)) {
      const facts = [width && height ? `${width}×${height}` : null, Number.isFinite(bytes) ? `${(bytes / 1024).toFixed(1)} KiB` : null];
      item.append(element('small', facts.filter(Boolean).join(' · ')));
    }
    const link = element('a', `Baixar ${name}`);
    link.href = href;
    link.download = name;
    item.append(link);
    list.append(item);
  }
  return list;
}

function renderJob(job) {
  const item = element('li', undefined, 'job');
  const heading = element('div', undefined, 'job-head');
  const status = statuses.has(job.status) ? job.status : 'unknown';
  heading.append(element('h3', job.brief?.name || 'Asset sem nome'), element('span', statuses.get(status) ?? 'Status desconhecido', `badge ${status}`));
  const info = [categories.get(job.brief?.kind), providers.get(job.provider),
    Number.isInteger(job.brief?.seed) ? `Seed ${job.brief.seed}` : null,
    Number.isFinite(job.elapsedMs) ? `${(job.elapsedMs / 1000).toFixed(2)} s` : null,
    `Job ${job.id}`].filter(Boolean);
  item.append(heading, element('p', info.join(' · '), 'job-meta'));
  if (status === 'running') item.append(element('p', 'Aguardando resultado do servidor.', 'hint'));
  if (status === 'failed') item.append(element('p', job.error || 'O servidor não detalhou a falha.', 'error'));
  if (job.artifacts?.length) item.append(renderArtifacts(job.artifacts));
  else if (status === 'ready') item.append(element('p', 'Nenhum arquivo foi informado pelo servidor.', 'hint'));
  return item;
}

// Keep unchanged cards in place so polling does not reset playback or keyboard focus.
const cards = new Map();
let comparable = new Map();
let compared = [];
function renderComparison() {
  const left = comparable.get(compareLeft.value);
  const right = comparable.get(compareRight.value);
  const selected = [left, right];
  if (selected.every((item, i) => item === compared[i])) return;
  compared = selected;
  comparison.replaceChildren();
  if (!left || !right) return;
  if (left.id === right.id) { comparison.append(element('p', 'Escolha duas execuções diferentes.', 'hint')); return; }
  if (left.brief.kind !== right.brief.kind) { comparison.append(element('p', 'Escolha duas execuções da mesma categoria.', 'hint')); return; }
  for (const job of selected) {
    const column = element('section');
    column.append(element('h3', job.brief.name),
      element('p', `${providers.get(job.provider)} · seed ${job.brief.seed}`, 'hint'),
      renderArtifacts(job.artifacts, { compact: true }));
    comparison.append(column);
  }
}

function updateComparison(jobs) {
  const next = new Map(jobs.filter(job => job.status === 'ready' && job.artifacts?.length)
    .map(job => [job.id, comparable.get(job.id) ?? job]));
  if ([...next.keys()].join() === [...comparable.keys()].join()) return;
  comparable = next;
  for (const select of [compareLeft, compareRight]) {
    const value = select.value;
    select.replaceChildren(new Option('Selecione um job', ''), ...[...next.values()].map(job =>
      new Option(`${job.brief.name} · ${categories.get(job.brief.kind)} · ${job.id.slice(-6)}`, job.id)));
    select.value = next.has(value) ? value : '';
  }
  renderComparison();
}

compareLeft.addEventListener('change', renderComparison);
compareRight.addEventListener('change', renderComparison);
function showJobs(jobs) {
  const unseen = new Set(cards.keys());
  let next = jobsList.firstElementChild;
  for (const job of jobs) {
    unseen.delete(job.id);
    const signature = JSON.stringify(job);
    let card = cards.get(job.id);
    if (!card || card.signature !== signature) {
      const node = renderJob(job);
      if (card?.node === next) next = node;
      card?.node.replaceWith(node);
      card = { signature, node };
      cards.set(job.id, card);
    }
    if (card.node !== next) jobsList.insertBefore(card.node, next);
    next = card.node.nextElementSibling;
  }
  for (const id of unseen) {
    cards.get(id).node.remove();
    cards.delete(id);
  }
  updateComparison(jobs);
  const running = jobs.filter((job) => job.status === 'running').length;
  setGalleryStatus(jobs.length === 0 ? 'Nenhum job enviado ainda.' :
    `${jobs.length} ${jobs.length === 1 ? 'job recente' : 'jobs recentes'} · ${running} em processamento.`);
}

function setGalleryStatus(message, error = false) {
  galleryStatus.classList.toggle('error', error);
  if (galleryStatus.textContent !== message) galleryStatus.textContent = message;
}

let pollTimer;
let refreshing = false;
let refreshPending = false;
async function refreshJobs() {
  clearTimeout(pollTimer);
  if (refreshing) {
    refreshPending = true;
    return;
  }
  refreshing = true;
  try {
    showJobs(await request('/api/jobs', { cache: 'no-store' }));
  } catch (error) {
    setGalleryStatus(`Não foi possível atualizar os jobs. ${error.message}`, true);
  } finally {
    refreshing = false;
    if (refreshPending) {
      refreshPending = false;
      void refreshJobs();
    } else {
      pollTimer = setTimeout(refreshJobs, 2500);
    }
  }
}

byId('refresh').addEventListener('click', () => void refreshJobs());
syncMode();
void loadExamples();
void refreshJobs();
mountStaged3D(byId('staged-3d'), request);
