const base = '/api/staged-3d';
const phases = new Map([['reference', 'Referência'], ['approval', 'Aguardando aprovação'], ['mesh', 'Geometria'], ['paint', 'Pintura'], ['complete', 'Concluído']]);
const decisions = new Map([['pending', 'Pendente'], ['approved', 'Aprovada'], ['rejected', 'Rejeitada']]);

function element(tag, text, className) {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}

export function mountStaged3D(panel, request) {
  const form = panel.querySelector('form');
  const itemsList = panel.querySelector('ul.jobs');
  const status = panel.querySelector('[role="status"]');
  const refresh = panel.querySelector('[data-refresh]');
  let busy = false;
  let loaded = false;

  function button(label, run, action) {
    const result = element('button', label);
    result.type = 'button';
    result.addEventListener('click', () => void act(run, action));
    return result;
  }

  async function post(url, body) {
    return request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }

  async function act(run, progress) {
    if (busy) return;
    busy = true;
    const controls = [...panel.querySelectorAll('button')].filter(button => !button.disabled);
    for (const control of controls) control.disabled = true;
    status.classList.remove('error');
    status.textContent = progress;
    let error;
    try { await run(); } catch (failure) { error = failure; }
    try {
      const items = await request(base);
      render(items);
      loaded = true;
      status.textContent = items.length ? `${items.length} ${items.length === 1 ? 'item' : 'itens'} no fluxo.` : 'Nenhum item de produção criado.';
    } catch (failure) {
      error ??= failure;
    } finally {
      if (error) {
        status.classList.add('error');
        status.textContent = error.message;
      }
      busy = false;
      for (const control of controls) control.disabled = false;
    }
  }

  function render(items) {
    itemsList.replaceChildren(...items.map(item => {
      const route = `${base}/${encodeURIComponent(item.id)}`;
      const card = element('li', undefined, 'job');
      const heading = element('div', undefined, 'job-head');
      heading.append(element('h3', item.name), element('span', phases.get(item.phase), 'badge'));
      const actions = element('div', undefined, 'actions');
      const addStage = (stage, label, body = () => ({})) =>
        actions.append(button(label, () => post(`${route}/${stage}`, body()), `${label}… O status será atualizado ao concluir a etapa.`));
      if (item.phase === 'reference' || item.phase === 'approval') {
        const label = element('label', 'Seed inicial (3 candidatas)');
        const seed = element('input');
        seed.type = 'number';
        seed.min = '0';
        seed.max = '4294967295';
        seed.step = '1';
        const allRejected = item.candidates.length && item.candidates.every(candidate => candidate.status === 'rejected');
        seed.value = String(allRejected ? (item.candidates.at(-1).seed + 1) >>> 0 : item.seed);
        label.append(seed);
        actions.append(label);
        addStage('reference', 'Gerar ou completar candidatas', () => {
          if (!Number.isInteger(seed.valueAsNumber) || !seed.checkValidity()) throw new Error('Escolha uma seed inteira entre 0 e 4294967295.');
          return { seeds: Array.from({ length: 3 }, (_, i) => (seed.valueAsNumber + i) >>> 0) };
        });
      }
      if (item.phase === 'mesh') addStage('mesh', 'Gerar geometria');
      if (item.phase === 'paint') addStage('paint', 'Pintar malha salva');
      for (const [stage, label] of [['mesh', 'Baixar geometria'], ['paint', 'Baixar GLB pintado']]) {
        if (!item[stage]) continue;
        const link = element('a', label);
        link.href = `${route}/assets/${stage}`;
        actions.append(link);
      }
      card.append(heading, element('p', item.prompt, 'job-meta'));
      if (actions.childElementCount) card.append(actions);
      if (item.candidates.length) {
        const candidates = element('ul', undefined, 'artifacts candidates');
        for (const candidate of item.candidates) {
          const preview = element('li');
          const image = element('img');
          image.src = `${route}/candidates/${candidate.sha256}`;
          image.alt = `Candidata, seed ${candidate.seed}`;
          image.loading = 'lazy';
          preview.append(image, element('small', `Seed ${candidate.seed} · ${decisions.get(candidate.status)} · ${candidate.sha256.slice(0, 12)}`));
          if ((item.phase === 'reference' || item.phase === 'approval') && candidate.status === 'pending') {
            const choose = element('div', undefined, 'actions');
            for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) {
              const action = button(label, () => post(`${route}/review`, { sha256: candidate.sha256, decision }), 'Registrando revisão…');
              action.setAttribute('aria-label', `${label} candidata seed ${candidate.seed}`);
              choose.append(action);
            }
            preview.append(choose);
          }
          candidates.append(preview);
        }
        card.append(candidates);
      }
      return card;
    }));
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const { id, prompt, seed } = form.elements;
    void act(async () => {
      await post(base, { id: id.value, name: id.value, prompt: prompt.value, seed: seed.valueAsNumber });
      form.reset();
    }, 'Criando item…');
  });
  refresh.addEventListener('click', () => void act(() => {}, 'Buscando checkpoints…'));
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void act(() => {}, 'Buscando checkpoints…'); });
}
