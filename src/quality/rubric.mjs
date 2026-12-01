export const categories = Object.freeze({
  sprite: ['Sprite', 'silhueta:Reconhecível no tamanho do jogo', 'estilo:Aderência à grade, ao traço e à paleta do brief', 'recorte:Contornos, transparência e pivô no cenário'],
  animation2d: ['Animação 2D', 'poses:Clareza das poses e intenção em silhueta', 'timing:Peso, antecipação, impacto e recuperação', 'continuidade:Arcos, pivô e emenda na reprodução'],
  vfx2d: ['VFX 2D', 'leitura:Leitura da área e do instante de impacto', 'contraste:Separação do cenário sem esconder alvos', 'cauda:Antecipação, pico e dissipação coerentes'],
  hud: ['UI/HUD', 'hierarquia:Leitura da informação importante no tamanho final', 'acessibilidade:Contraste em jogo e estados não dependentes só da cor', 'consistencia:Tipografia, margens e estados coerentes'],
  tiles: ['Tiles', 'emenda:Emendas perceptíveis no mapa composto', 'repeticao:Repetição, transições e variedade no contexto do nível', 'estilo:Grade, paleta e escala consistentes'],
  scene2d: ['Ambiente 2D', 'composicao:Foco e separação dos planos', 'jogabilidade:Áreas interativas distinguíveis da decoração', 'estilo:Paleta e detalhes coerentes na resolução de jogo'],
  mesh: ['Malha 3D', 'silhueta:Silhueta e proporções em pelo menos três vistas', 'superficie:Costuras, normais e artefatos sob luz rasante', 'estilo:Detalhe apropriado ao estilo e à distância de uso'],
  texture: ['Textura', 'detalhe:Detalhe e nitidez no tamanho de entrega', 'superficie:Emendas, borrões, stretching e qualidade sob luz neutra', 'material:Material, cor e leitura de rugosidade coerentes'],
  animation3d: ['Animação 3D', 'poses:Pose, silhueta e arco de movimento', 'peso:Timing, contato, transferência de peso e deformação', 'continuidade:Loop, alinhamento do root e transições em jogo'],
  vfx3d: ['VFX 3D', 'leitura:Momento, alcance e forma sob vários ângulos', 'composicao:Emissão e transparência sem prejudicar a leitura do jogo', 'timing:Antecipação, pico e dissipação em movimento'],
  scene3d: ['Ambiente 3D', 'composicao:Navegação visual e pontos de interesse', 'escala:Escala e modularidade coerentes com o jogador', 'acabamento:Costuras, iluminação e detalhes sem ruído visual'],
  sfx: ['Efeito sonoro', 'leitura:Evento, material e intenção reconhecíveis na mixagem', 'envelope:Ataque, corpo e cauda adequados à ação', 'mixagem:Sem mascaramento, saturação ou corte audível indesejado'],
  music: ['Música', 'estilo:Clima da cena e adequação ao brief musical', 'mixagem:Equilíbrio e espaço para diálogo e efeitos', 'loop:Continuidade de frase, ritmo e mix ao repetir em jogo'],
});

export function reviewCriteria(kind) {
  return categories[kind].slice(1).map(item => {
    const colon = item.indexOf(':');
    return { id: item.slice(0, colon), label: item.slice(colon + 1) };
  });
}

export const scoreGuide = '1 = inadequado; 2 = requer revisão substancial; 3 = utilizável com ajustes; 4 = atende ao brief; 5 = excepcional no contexto de uso.';
