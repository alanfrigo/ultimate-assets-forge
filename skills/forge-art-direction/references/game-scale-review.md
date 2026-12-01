# Rubrica de revisão na escala do jogo

Defina a câmera, o tamanho no viewport, o fundo ou mix real e o papel do asset antes de julgar. A coluna técnica descreve verificações a buscar no arquivo ou destino, não verificações que o laudo do Forge necessariamente contém.

| Kind | Técnica / integração | Arte a observar |
| --- | --- | --- |
| `sprite` | PNG RGBA; recorte, margens, dimensões e pivô; grade sem reamostragem no pixel art. | Silhueta no tamanho final, leitura de um único assunto, rampa de valores e ausência de halos nos fundos de uso. |
| `animation2d` | Retângulos do atlas, durações, pivôs, tags e eventos; reproduzir na engine sem suavizar pixel art e conferir o disparo no quadro correto. | Poses extremas e contato, antecipação → impacto → recuperação, arcos, spacing e contato com o chão. Rever na velocidade real e quadro a quadro, com e sem som. |
| `vfx2d` | Padding em todos os quadros, alfa, origem estável e evento de gameplay alinhado. | Forma e alcance do impacto sobre fundos claros e escuros, direção do movimento e dissipação que não encobre alvos. |
| `hud` | Dimensões, âncoras e metadados de regiões; testar estados e resoluções-alvo. | Hierarquia, margem e alinhamento na tela; informação crítica não depende só da cor, e HUD não esconde informação do jogo. |
| `tiles` | Grade, IDs e mapa do Tiled; checar colisões no destino se fazem parte do brief e testar junções com cantos/transições. | Emenda no mapa composto, repetição indesejada, escala e separação visual entre passagem e bloqueio. |
| `scene2d` | Conferir os planos/âncoras descritos e as camadas realmente presentes; um PNG composto não prova camadas independentes. | Hierarquia de planos, rota navegável, espaço para os atores e separação entre decoração e elementos interativos. |
| `mesh` | GLB importável, unidades, pivô e orçamento do tipo de objeto; conferir normais, UVs e PBR quando requeridos. | Silhueta de frente, lado e trás, espessura e assentamento plausíveis; costuras, reflexos e material sob luz controlada e na cena real. |
| `scene3d` | Cena instanciável, nós reutilizáveis, unidade e alinhamento modular; orçamento na densidade prevista. | Legibilidade da rota, landmarks, escala do jogador e distinção entre cenário e objetos interativos sob a câmera do jogo. |
| `animation3d` | Confirmar clip e hierarquia; se esquelética, testar skin, pesos e chaves na engine; medir loop, raiz e transições requeridas. | Intenção e arco em silhueta, peso e apoio real, deformações nas poses extremas e continuidade em vários ciclos. |
| `vfx3d` | Confirmar origem, clip, canais de material e limites de visibilidade; GLB animado não equivale a sistema nativo de partículas. | Ler volume, direção, antecipação, pico e dissipação de vários ângulos sem obstruir gameplay. |
| `sfx` | WAV, nível sem clipping, duração e cue; acionar em jogo junto ao evento, inclusive em repetições rápidas. | Ataque e cauda comunicam a ação? Energia, textura e volume funcionam com voz, música e outros efeitos? |
| `music` | WAV, marcadores e intervalo de loop quando pedido; testar emendas e transições no motor de áudio. | Escutar vários ciclos e as mudanças de estado; motivo, dinâmica e emenda devem funcionar sem mascarar alertas críticos. |

Para loops, examine o primeiro ciclo, a emenda em repetição e o corte para o estado vizinho. Para sincronismo audiovisual, compare o evento registrado com o ataque audível e o frame de impacto, depois reveja sem som. Um check de costura, pico ou RMS não substitui audição; uma folha de poses não substitui playback. Critérios sem mídia ou cenário adequados ficam **não observados**.
