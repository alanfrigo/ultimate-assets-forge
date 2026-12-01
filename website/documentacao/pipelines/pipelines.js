import { modelPreviewButton } from '/benchmark-model-preview.js?v=clips';
import { reviewAtlas } from '/review.js';

const $ = id => document.getElementById(id);
const labels = { nativo:'Entrega nativa', referencia:'Referência', parcial:'Entrega parcial', 'nao-executado':'Não executado', processo:'Prova de processo' };
const types = { geracao:'Rotas de geração', variante:'Variantes de ensaio', preparo:'Preparo e validação' };
const families = [
  ['forja','Forge, prompts e autoria'],
  ['overboard','Pipelines nativas e Parallel 3D'],
  ['estudos','Reconstrução, Blender e engine'],
];
const fold = text => text.normalize('NFD').replace(/\p{M}/gu,'').toLocaleLowerCase('pt-BR');
const make = (tag, text, css) => {
  const item = document.createElement(tag);
  if (text != null) item.textContent = text;
  if (css) item.className = css;
  return item;
};
function url(value, options = {}) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const target = new URL(value, location.origin);
    if (target.origin === location.origin && target.pathname.startsWith(options.file ? '/benchmarks/files/' : '/benchmarks/')) return target.href;
    if (options.file && target.origin === location.origin && target.pathname === '/media/glb-to-pixel.gif') return target.href;
    if (options.source && target.origin === 'https://github.com' && /^\/alanfrigo\/ultimate-assets-forge\/(?:blob|tree)\//.test(target.pathname)) return target.href;
  } catch { return null; }
  return null;
}
function anchor(text, href, css) {
  const item = make('a', text, css);
  item.href = href;
  return item;
}
function badge(text, tone) {
  const item = make('span',text,'guide-tag');
  if (tone) item.dataset.tone=tone;
  return item;
}
function briefing({ label,text,source }) {
  const item = make('blockquote',null,'guide-brief');
  item.append(make('h4',label),make('p',text));
  const href = url(source,{source:true});
  if (href) item.append(anchor('Ver fonte do pedido',href));
  return item;
}
function example(entry) {
  const item = make('section',null,'guide-media');
  item.append(badge(labels[entry.status] ?? entry.status,entry.status),make('h4',entry.title),make('p',entry.details));
  const view = url(entry.preview,{file:true});
  const asset = url(entry.asset,{file:true});
  const poster = url(entry.poster,{file:true});
  const mediaURL = view ?? poster;
  if (mediaURL && /\.(png|webp|jpg|jpeg|gif)$/i.test(new URL(mediaURL).pathname)) {
    const image = make('img',null,'guide-image');
    image.alt = `Prévia: ${entry.title}`;
    image.loading='lazy'; image.decoding='async'; image.src=mediaURL;
    const link = anchor('',mediaURL);
    link.append(image);
    item.append(link);
  } else if (view && /\.mp4$/i.test(new URL(view).pathname)) {
    const video=make('video');
    video.controls=true; video.preload='none'; video.playsInline=true;
    video.setAttribute('aria-label',entry.title); video.src=view;
    if (poster) video.poster=poster;
    item.append(video);
  }
  const atlas = url(entry.atlas,{file:true});
  if (view && atlas) item.append(reviewAtlas(view,atlas));
  if (asset) {
    const path=new URL(asset).pathname;
    if (/\.wav$/i.test(path)) {
      const audio=make('audio');
      audio.controls=true; audio.preload='none'; audio.setAttribute('aria-label',entry.title); audio.src=asset;
      item.append(audio);
    }
    const preview=modelPreviewButton(path,entry.title);
    if (preview) item.append(preview);
    item.append(anchor(/\.glb$/i.test(path)?'Baixar GLB':/\.wav$/i.test(path)?'Baixar WAV':'Abrir arquivo original',asset));
  }
  if (view && /\.mp4$/i.test(new URL(view).pathname)) item.append(anchor('Abrir vídeo original',view));
  const report=url(entry.report,{source:true});
  if (report) item.append(anchor('Ver laudo ou execução',report));
  return item;
}
function controls(kind, title) {
  const params = new URLSearchParams({ tipo:kind });
  const button = anchor(`Ver pipelines de ${title}`,`?${params}#fluxos`,'guide-kind-link');
  button.addEventListener('click', event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    $('guide-category').value=kind;
    $('guide-search').value='';
    $('guide-mode').value='';
    history.pushState(null,'',button.href);
    filter(false);
    $('fluxos').scrollIntoView();
    $('guide-category').focus({preventScroll:true});
  });
  return button;
}
function assetCard(row) {
  const card=make('article',null,'guide-card guide-example');
  card.id=`asset-${row.id}`;
  const head=make('header');
  head.append(make('h3',row.title),make('p',row.deliverables));
  const meta=make('div',null,'guide-meta');
  meta.append(controls(row.id,row.title));
  head.append(meta);
  card.append(head);
  const detail=make('details');
  detail.append(make('summary','Abrir pedido e exemplo'));
  const body=make('div',null,'guide-detail');
  body.append(briefing(row.brief),example(row.example));
  detail.append(body);
  card.append(detail);
  return card;
}
function pipelineCard(row, names) {
  const card=make('article',null,'guide-card');
  card.id=`pipeline-${row.id}`;
  const head=make('header');
  const meta=make('div',null,'guide-meta');
  for (const key of row.categories) if (names.has(key)) meta.append(badge(names.get(key)));
  head.append(make('h3',row.title),make('p',row.summary),meta);
  card.append(head);
  const details=make('details');
  details.append(make('summary','Passo a passo, pedido e exemplo'));
  const body=make('div',null,'guide-detail');
  body.append(make('h4','Passo a passo'));
  const steps=make('ol',null,'guide-step-list');
  for (const step of row.steps) steps.append(make('li',step));
  body.append(steps,briefing(row.brief),example(row.example),make('p',row.limits,'guide-limit'));
  details.append(body);
  card.append(details);
  return card;
}

let cards=[];
let sections=[];
function filter(updateURL) {
  const category=$('guide-category').value;
  const type=$('guide-mode').value;
  const search=$('guide-search').value.trim();
  const terms=fold(search).split(/\s+/).filter(Boolean);
  if (updateURL) {
    const current=new URL(location.href);
    for (const [key,value] of [['tipo',category],['etapa',type],['q',search]]) {
      if (value) current.searchParams.set(key,value);
      else current.searchParams.delete(key);
    }
    history.replaceState(null,'',current);
  }
  let visible=0;
  for(const item of cards) {
    const show=(!category||item.categories.includes(category))&&(!type||item.type===type)&&terms.every(term=>item.index.includes(term));
    item.card.hidden=!show;
    if(show) visible++;
  }
  for(const {section,children} of sections) section.hidden=children.every(card=>card.hidden);
  $('guide-status').textContent=visible?`${visible} de ${cards.length} fichas visíveis.`:'Nenhuma ficha nesse recorte. Ajuste os filtros.';
}

function readFilters() {
  const params=new URLSearchParams(location.search);
  $('guide-search').value=params.get('q')??'';
  for(const [id,key] of [['guide-category','tipo'],['guide-mode','etapa']]) {
    const select=$(id);
    select.value=[...select.options].some(o=>o.value===params.get(key))?params.get(key):'';
  }
  filter(false);
}
function revealHash() {
  const id=location.hash.slice(1);
  const card=document.getElementById(id);
  if (!card || !(id.startsWith('pipeline-')||id.startsWith('asset-'))) return;
  if (card.hidden) {
    $('guide-category').value=$('guide-mode').value=$('guide-search').value='';
    filter(true);
  }
  const details=card.querySelector('details');
  if (details) details.open=true;
  card.scrollIntoView();
}
async function json(name) {
  const res=await fetch(`/documentacao/pipelines/data/${name}.json?v=1`);
  if(!res.ok) throw Error(`HTTP ${res.status}`);
  return res.json();
}

try {
  const [assets,...lists]=await Promise.all([json('assets'),...families.map(([key])=>json(key))]);
  const names=new Map(assets.map(({id,title})=>[id,title]));
  for (const row of assets) {
    $('asset-index').append(anchor(row.title,`#asset-${row.id}`));
    $('guide-category').append(new Option(row.title,row.id));
    $('asset-examples').append(assetCard(row));
  }
  for(const [i,rows] of lists.entries()) {
    const section=make('section',null,'guide-family');
    section.append(make('h3',families[i][1]));
    const grid=make('div',null,'guide-family-grid');
    const children=[];
    for(const row of rows) {
      const card=pipelineCard(row,names);
      const index=fold([row.title,row.summary,row.brief.text,row.example.title,types[row.type],...row.categories.map(c=>names.get(c))].join(' '));
      cards.push({card, index, type:row.type,categories:row.categories});
      children.push(card);
      grid.append(card);
    }
    section.append(grid);
    sections.push({section,children});
    $('guide-list').append(section);
  }
  $('guide-filters').addEventListener('submit',event=>event.preventDefault());
  $('guide-search').addEventListener('input',()=>filter(true));
  for(const id of ['guide-category','guide-mode']) $(id).addEventListener('change',()=>filter(true));
  window.addEventListener('popstate',readFilters);
  window.addEventListener('hashchange',revealHash);
  readFilters();
  revealHash();
} catch (error) {
  $('guide-status').textContent='Não foi possível carregar as fichas. Recarregue a página ou consulte a coleção de laudos.';
} finally {
  $('guide-list').setAttribute('aria-busy','false');
}
