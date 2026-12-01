# Validação no Windows

## O que foi executado

- `npm test`: 7 testes passaram. Inclui os 12 tipos de exportação, alfa e evento no quadro do atlas, mapa do Tiled, GLB com chaves ordenadas e rejeição de ciclo, WAV com seed e loop, e erros de plano ComfyUI. `npm run demo` gerou os 12 pacotes; a CLI também foi executada separadamente com `--kind animation2d`.
- Chromium: envio de receita, PNG carregado na galeria, erro de plano ComfyUI com download do plano parcial e reprodução de um WAV de 0,75 s. A API retornou `206` para trecho de WAV, `416` para ranges inválidos, `404` para job ausente, `403` para origem estrangeira, `415` para tipo incorreto e `400` para JSON inválido.
- Validador glTF do Khronos `2.0.0-dev.3.10`: zero erros e avisos nos quatro exemplos GLB, no drone do Codex, nas duas malhas TripoSG do farol, no GLB pintado e na malha do baú. Isso valida o formato, não o comportamento em Godot, Unity ou Unreal.
- FFprobe: demos de SFX (0,72 s) e música (4 s) são estéreo PCM 16-bit, 48 kHz. O WAV da música tem marcador de loop verificado em teste.
- Provas focadas do **Studio original**, sem instalar a interface: `paint.ts` produziu seis paths com `crispEdges` no pixel e um node no flat, com saída idêntica ao repetir o frame e diferente ao mover a pose. `Solid3D` projetou três das seis faces de uma caixa e mudou a projeção no frame 7. Em cópia temporária, `scripts/audio.ts` gerou 20 s de áudio com dois cues; FFprobe confirmou PCM 16-bit estéreo a 48 kHz. Não houve render completo Remotion/MP4 nem chamada a agente dentro do Studio original.

## Comparação: farol espacial em pixel art

Mesmo brief para Claude Code 2.1.332 e Codex CLI 0.172.0: ícone 64×64, face octogonal verde-petróleo, lente âmbar, base compacta, perspectiva ¾, fundo transparente, até 20 formas; seed do render 42. Modelo padrão de cada CLI, não fixado. Tempos do manifesto local, uma execução por caso; não são benchmark de custo ou liderança geral de modelos.

| Provedor | Tempo | Alfa não zero | Leitura visual |
| --- | ---: | ---: | --- |
| [Claude Code](../out/1796068887721-6ea92666-3154-43b0-8d8b-38ae7489bc64/job.json) | 98,43 s | 54,4% | Base clara e perspectiva mais marcada. Farolete superior reduz a margem a 1 px. |
| [Codex](../out/1796068887752-f9153f42-e85f-4355-bf9b-f3f590c148a2/job.json) | 31,66 s | 69,6% | Lente maior e silhueta mais preenchida; resultado escolhido para este ícone. |

Ambos entregaram 19 formas, PNG RGBA e receita editável. Como ensaios adicionais, [Claude Sonnet](../out/1796069098460-70bbde44-d882-4976-a81e-3a919301a0f2/job.json) gerou um SFX de clique e sinal em 5,04 s; [Codex](../out/1796068983415-71ea789b-825d-4f50-8ad8-db2b4a0dbe36/job.json) gerou um drone de 228 triângulos, com clip rígido `hover` de 1,5 s e dois canais, em 33,13 s. Tarefas diferentes não permitem comparar os tempos desses dois ensaios entre si.

## ComfyUI: geometria por imagem

Comfy Desktop 0.46.4, CUDA, RTX 3060 de 12 GiB. Os tempos do PDF em ROCm/RX 9070 XT não se aplicam a esta medição. Os links de `out/` apontam para evidência local, não para arquivos do Git.

[SDXL → BiRefNet → TripoSG](../out/1796068887800-97572d68-355e-4dcb-968d-e6a2eb3996de/job.json) executou em 94,92 s e entregou PNG 1024×1024 e GLB de 16.730.688 bytes, 929.244 triângulos, sem textura nem rig. **A referência do farol foi rejeitada visualmente:** repete formas por toda a imagem, apesar do condicionamento de objeto único. A malha demonstra a execução, não é uma entrega aprovada. O fluxo escolhido para props orgânicos é gerar e aprovar a imagem antes de gastar GPU com geometria e pintura; só depois revisar a malha e acertar o orçamento para o jogo. Para props mecânicos, ícones transparentes, atlas, HUD e tiles, partir da receita editável é mais direto.

[SDXL → BiRefNet → TripoSG → Hunyuan3D Paint](../out/1796068991458-d3a7a7dc-802f-4c3d-93ce-99d1654ecfa5/job.json) entregou os dois GLBs em 333,15 s. A malha base teve 917.164 triângulos; a pintada teve 40.000, mapa de cor e mapa de metálico/rugosidade embutidos e nenhum skin. O grafo solicitou 2048 px, mas o GLB contém dois PNGs de 1024×1024; a resolução do arquivo é a que vale. Mesmos prompt, seed e grafo SDXL do primeiro farol: a composição repetida persistiu, mas os pixels RGBA decodificados e as malhas não foram idênticos. Para repetir uma experiência 3D, guardar e reutilizar a imagem efetiva, não só a seed.

[SDXL isolado, baú, seed 317](../out/1796069098494-b3036d56-2b1c-4734-b678-7b947d4949c4/job.json) produziu um assunto único, com margem adequada e fundo cinza. A espera total de 254,83 s inclui fila atrás do painter; não é um tempo isolado de inferência.

A PNG escolhida foi carregada como entrada e processada sem gerar outra referência. [Baú aprovado → TripoSG](../out/1796069397167-40e650aa-6e1c-4289-b92d-2fb1aac2ed6d/job.json), com 18 passos e octree 7, gerou um GLB válido de 151.084 triângulos em 28,48 s. Ainda é uma malha bruta acima do orçamento de prop do PDF. Como mudaram o objeto e os parâmetros, não é um A/B isolando efeito do octree. O percurso executado comprova a revisão da imagem antes do 3D; não comprova skinning, retarget, texturização do baú nem importação em engine.

## Preparação 3D e importação no Godot

Blender 5.3.0 (`prepare3d`) e Godot 4.7.2 oficial (projeto descartável, importação pelo editor headless e execução pelo runtime). As contagens finais abaixo são as vistas no Godot e no validador Khronos; os relatórios do Blender também distinguem a contagem na cena antes da exportação.

| Asset | Triângulos no GLB de origem | Triângulos importados | Deriva da caixa no Blender |
| --- | ---: | ---: | ---: |
| [Baú TripoSG](../out/prepared/final/chest-8k.report.json) | 151.084 | 7.999 | 0,023% da diagonal |
| [Malha pintada Hunyuan](../out/prepared/final/painted-12k.report.json) | 40.000 | 11.997 | 0,100% da diagonal |
| [Robô bípede](../out/prepared/final/biped-skinned.report.json) | 13.608 | 2.497 | 0,010% da diagonal |

O Godot carregou UV0, albedo de 1024×1024 e texturas de metálico e rugosidade na malha pintada. O GLB PBR ficou **maior** (3,49 MB → 3,66 MB) apesar de reduzir triângulos: a etapa não comprime texturas. O bípede manteve 31 superfícies; a redução geométrica não consolida draw calls.

O robô importou com 14 ossos, 31 instâncias com `Skin` e 1.388 vértices amostrados. O maior erro de soma de pesos foi 0,000031, com no máximo três influências observadas, e o maior resíduo das inverse bind matrices foi inferior a 0,000001. O `AnimationPlayer` reproduziu `idle` (2 s), `walk` (1,2 s) e `run` (0,8 s) com loop linear do importador. A pose mudou durante cada clip; ao passar do fim com `advance()`, a pose e as posições previstas para os vértices pela CPU coincidiram com a busca direta ao mesmo instante. A prova não mede skinning na GPU, foot sliding nem qualidade artística. Os clips são in-place; não incluem IK, root motion ou retarget.

`npm test`: 8/8. Khronos glTF Validator: zero erros e avisos nos três GLBs finais. Também foram rejeitados orçamento impossível, decimação de GLB já skinnado, chave final que quebra o loop e tentativa de importar uma malha estática como personagem. [Laudo Godot e métricas de runtime](../out/prepared/final/godot-report.json).

## IK, root motion e retarget em render nativo

`npm run preview:locomotion -- --capture` executou Blender e o Godot 4.7.2 com OpenGL 3.3 na RTX 3060. O laboratório comparou FK, IK sobre o mesmo bípede e IK no Scout. Ambos os clips foram reproduzidos a 60 Hz por duas voltas. [Captura de marcha](../out/locomotion/verified/captures/walk-contact.png) · [corrida em suspensão](../out/locomotion/verified/captures/run-flight.png) · [laudo](../out/locomotion/verified/captures/visual-report.json).

| Clip | Avanço do bípede | Avanço do Scout | Deriva máxima do tornozelo em apoio por quadro: FK → IK (bípede) |
| --- | ---: | ---: | ---: |
| Marcha | 1,20 m | 1,64 m | 17,76 mm → <0,001 mm |
| Corrida | 1,84 m | 2,52 m | 47,34 mm → <0,001 mm |

O Scout usa nomes distintos e pernas mais longas; o fator de translação calculado foi 1,3684. A extração atravessou as emendas sem transladar o osso-raiz de novo, inclusive numa chamada de 2,25 voltas com o corpo girado em 90°. O IK manteve o tornozelo a menos de 0,003 mm do alvo nos apoios medidos, sem limitar um apoio; também resolveu um alvo fora do alcance e um alvo coincidente com o quadril. Esses limites são da pista plana e medem o osso, não contato por colisão da sola com o terreno.

`npm test`: 9/9. `npm run test:godot`: regressão de importação passou. Khronos: zero erros e avisos nos dois GLBs de locomoção. Testes de entrada: rejeição de raiz vertical e mapa duplicado; clip só com root motion em X/Z transferido. Os GLBs contêm trilhas esqueléticas e de raiz; o IK fica no runtime Godot.

## IK com colisão em terreno irregular

`npm run preview:locomotion -- --terrain --capture` abriu o Godot 4.7.2 com OpenGL na RTX 3060. Marcha e corrida atravessaram a subida, o patamar, um degrau de 14 cm e a descida. As três faixas compararam FK, IK no mesmo bípede e IK no Scout com retarget. As capturas vieram do viewport nativo: [subida](../out/locomotion/terrain-verified/captures/terrain-walk-ramp.png), [degrau](../out/locomotion/terrain-verified/captures/terrain-run-step.png), [descida](../out/locomotion/terrain-verified/captures/terrain-walk-descent.png).

Em 11 ciclos de marcha e 7 de corrida a 60 Hz, os dois rigs com IK acertaram apoios nas quatro seções, com zero apoios sem colisão detectada e zero alvos de apoio limitados pelo alcance. A maior inclinação medida foi 10,89°. Uma segunda sondagem, na sola já posicionada, mediu até 0,003 mm de penetração e erro de inclinação inferior a 0,001°. A deriva máxima do tornozelo entre quadros no mesmo apoio ficou abaixo de 0,002 mm. São medidas discretas do modelo de sola usado no teste, não da malha renderizada inteira.

O teste também confirmou que a camada errada não detecta o chão, que uma consulta sem terreno não inventa apoio e que a auditoria detecta penetração intencional. `npm test` passou 9/9; a importação `test:godot` e a captura da pista plana também passaram. [Laudo de colisão](../out/locomotion/terrain-verified/captures/visual-report.json).

## Kits jogáveis e revisão

- [Impacto na sala 2D](../out/playable2d/objective-kit/captures/impact.png) · [vitória 03/03](../out/playable2d/objective-kit/captures/victory.png) · [laudo nativo](../out/playable2d/objective-kit/captures/playable-report.json): 115 tiles sólidos com polígonos conferidos, 51,2 px percorridos por input e erro de parada na parede inferior a 0,005 px. O quadro de impacto de 195 ms emitiu um evento por ataque, iniciando VFX e SFX no mesmo tick e com atividade observada no mixer WASAPI. A sala foi zerada com input: um pulso em cada relé, sem repetição ao segurar o botão e saída alcançada. A música repetiu no Godot dos samples 0 a 192.000 a 48 kHz; isso não mede qualidade perceptiva ou latência na caixa de som.
- [Controlador 3D](../out/controller3d/review-sgqKEU/captures/controller3d.png) · [laudo físico](../out/controller3d/review-sgqKEU/captures/physics-report.json): a parede descartou 1,94 m de root motion solicitado; após girar 90°, o corpo percorreu os 0,92 m esperados sem recuperar deslocamento bloqueado. As poses `idle`, `walk` e `run` passaram. O ensaio de terreno com IK continuou passando separadamente.
- [Comparação no Chromium](../out/refined-run/gallery-comparison.webp): geração de uma segunda animação pelo formulário, revisão lado a lado, avanço de quadro e evento no atlas, pico/RMS e opção de loop no áudio. No mesmo painel, a aprovação/rejeição de candidatas foi persistida; gerar malha sem aprovação retornou 409.

## Produção 3D retomável

[Checkpoint do baú](../out/refined-run/staged-3d/bau-staged/checkpoint.json): três candidatas SDXL; seed 317 rejeitada por duplicatas, 318 por tampa aberta e sombra, 319 aprovada pelo SHA‑256 dos bytes exatos. A malha TripoSG foi gerada uma vez. Na pintura, o ComfyUI carregou essa mesma malha (581.570 faces). A execução Hunyuan levou 650,2 s na etapa de pintura e excedeu o prazo antigo do cliente. Retomar recuperou **o mesmo prompt ID**, não gerou uma segunda malha nem enviou novo prompt de pintura. Repetir os comandos de geometria e pintura apontando a um endpoint fechado devolveu os mesmos artefatos já verificados. Testes também cobrem três IDs independentes e detectam corrupção de entradas.

## Amostra de geração e revisão cega

| Tarefa | Receita local: mediana | Claude Code `sonnet`: mediana | Codex `gpt-6.2-sol`: mediana | Aceitos na revisão cega |
| --- | ---: | ---: | ---: | --- |
| Sprite | 13,5 ms | 22,06 s | 39,72 s | 6/6 |
| SFX | 15,5 ms | 6,45 s | 18,56 s | Audição comparativa não executada |
| Mesh | 10,5 ms | 14,03 s | 53,11 s | 1/6, do Codex |

Cada célula tem duas tentativas. As 18 execuções entregaram um master inspecionável; receita local compilou desenhos já autorados, enquanto os CLIs também precisaram criá-los. Claude Code 2.1.332 reportou `claude-sonnet-5-5`, com estimativa de US$ 0,0453 por sprite aceito. Codex CLI 0.172.0 confirmou o modelo no catálogo, não por chamada; o custo não veio no resultado. A revisão de mesh comparou três vistas nativas, não substitui verificação de escala e orçamento. A taxa de aceitação não foi extrapolada a outros briefs. Também foram gerados [24 masters das 12 categorias locais](../out/benchmark/recipe-refined/summary.json), em 8–62 ms por execução. [Resumo](../out/benchmark/providers-refined/summary.json) · [Pacote cego](../out/benchmark/providers-refined/review/index.html).

A malha aprovada visualmente também passou na conferência separada no Godot: 1.152 triângulos, largura de 1 m e mínimo Y=0. No ensaio separado do ComfyUI 0.46.4, ambos os artefatos exportaram, mas nenhum era uma entrega direta: o sprite de 28,22 s tinha objetos repetidos e nenhuma margem alfa; a malha de 71,02 s tinha 394.606 triângulos contra o teto de 8.000. [Pareceres](../out/benchmark/comfy-refined/summary.json) · [Amostras de recursos](../out/benchmark/comfy-resources-refined.json): 129 amostras, sem lacunas, VRAM do dispositivo de 1,39 GiB antes a pico amostrado de 10,71 GiB, RAM do host de 56,40 a 60,88 GiB. Não é consumo exclusivo dos modelos.

## Custo de cena no Godot

Sete GLBs, três processos por asset, uma instância em 960×540 com câmera e luz controladas; preparação e capturas não entram no tempo de quadro. Godot 4.7.2, OpenGL Compatibility, RTX 3060. Os dez limites configurados passaram. [Relatório](../out/benchmark/engine-refined/engine-report.json) · [Baú gerado e pintado, em três vistas](../out/benchmark/engine-refined/captures/staged-bau-paint-contact-sheet.png).

| Comparação | Triângulos no Godot | GLB | Mediana de carregamento do recurso | Draw calls |
| --- | ---: | ---: | ---: | ---: |
| Baú anterior, original → preparado | 151.084 → 7.999 | 2,72 → 0,62 MB | 51,4 → 5,6 ms | 1 → 1 |
| Malha PBR anterior, original → preparada | 40.000 → 11.997 | 3,49 → 3,66 MB | 116,0 → 110,6 ms | 1 → 1 |
| Bípede com skin | 2.497 | 0,12 MB | 8,5 ms | 31 |
| Baú novo, forma → pintura | 581.570 → 40.000 | 10,47 → 3,36 MB | 177,5 → 108,3 ms | 1 → 1 |

O baú anterior ficou mais barato de carregar, mas o teste de uma instância não demonstrou ganho generalizável de FPS. A malha PBR preparada manteve max. 1024 px por textura; decimar não comprime textura. O bípede ainda tem custo por superfície; a medição foi em repouso, não durante o skinning de uma multidão.

O baú novo também percorreu a rota completa até o perfil de prop: o Blender reduziu o PBR para 7.999 triângulos; o Godot confirmou 1 draw call, texturas de até 1.024 px e GLB de 3,18 MB. Esse asset passou nos quatro tetos. No mesmo [ensaio de orçamento](../out/benchmark/final-pbr-acceptance/engine-report.json), o perfil estrito de 20 draw calls rejeitou corretamente o bípede de 31; a CLI devolveu código 2 e preservou o laudo. [Três vistas do baú final](../out/benchmark/final-pbr-acceptance/captures/staged-bau-8k-contact-sheet.png).

## Consolidação do bípede e orçamento de texturas

Godot 4.7.2, OpenGL Compatibility, RTX 3060, viewport de 960×540. O [benchmark animado](../out/benchmark/biped-batched-crowd-verified/engine-report.json) usou 12 bípedes, a mesma amostragem do `walk-loop`, a mesma câmera e cinco repetições de 60 quadros depois do aquecimento. O Godot confirmou mudança de pose num osso com peso em todas as instâncias. Os tempos são entre quadros completos, não tempo isolado da GPU.

| Bípede | Draw calls por instância | Draw calls com 12 em marcha | Tempo de quadro mediano / p95 | GLB |
| --- | ---: | ---: | ---: | ---: |
| Original | 31 | 372 | 6,25 / 7,02 ms | 116.432 B |
| Consolidado | 6 | 72 | 1,78 / 2,47 ms | 99.768 B |

O bípede passou de 31 instâncias de malha com skin para uma, com os mesmos seis materiais, 2.497 triângulos, 14 ossos e três clips. [Conferência estrutural](../out/prepared/optimized-render/structural-comparison.json): pesos por junta, UVs, materiais e chaves de animação coincidiram; nenhuma face perdeu orientação. Nas três capturas de marcha (0,30 s), nenhuma diferença excedeu 1/255 por canal. [Antes](../out/benchmark/biped-batched-crowd-verified/captures/biped-before-contact-sheet.png) · [Depois](../out/benchmark/biped-batched-crowd-verified/captures/biped-batched-contact-sheet.png).

O bípede usa materiais sólidos, sem texturas. A comparação de texturas usou o baú PBR de 7.999 triângulos, sem alterar sua geometria. O [benchmark estático](../out/benchmark/optimized-render-verified/engine-report.json) teve três repetições por variante e os cinco tetos do [perfil de exemplo](../examples/godot-optimization-budgets.json) passaram.

| Duas texturas do baú | GLB | Texturas: acréscimo mediano no contador Godot | Carregamento mediano do recurso |
| --- | ---: | ---: | ---: |
| 1.024² | 3,18 MB | 8,00 MiB | 113,9 ms |
| 512² | 1,57 MB | 2,00 MiB | 35,4 ms |
| 256² | 1,04 MB | 0,50 MiB | 16,8 ms |

Otimizar para 512² preservou albedo, metálico/rugosidade e UV0 na [importação](../out/prepared/optimized-render/godot-import-report.json); views binárias de dados não associados a imagens ficaram byte a byte idênticas. A variante 512² reteve mais detalhe da madeira e dos metais que 256². O [comparativo de pixels](../out/benchmark/optimized-render-verified/visual-comparison.json) usa a área enquadrada do prop em três vistas e não substitui revisão perceptiva. Não houve ganho de tempo de quadro mensurável para um único baú nesse cenário. Repetir 512² não alterou o GLB. O limite mantém mapas normais intactos e reporta eventuais imagens protegidas acima do teto.

## LOD nativo e compressão de texturas para GPU

Godot 4.7.2, OpenGL Compatibility, RTX 3060. [Perfil de 1 px](../out/benchmark/lod-textures-verified/godot-profile-report.json) e [perfil de 4 px](../out/benchmark/lod-textures-threshold-4px/godot-profile-report.json). Cada linha compara a mesma câmera, com e sem LOD, a partir do mesmo GLB. O ensaio do bípede fixa `walk` a 0,333 s e verifica as transformações de 13 ossos com pesos; o controle próximo em detalhe máximo não apresentou diferenças acima do limiar de pixels do teste.

| Asset e distância | Sem LOD | LOD a 1 px | LOD a 4 px | Draw calls |
| --- | ---: | ---: | ---: | ---: |
| Bípede perto, 4,31 m | 2.497 | 2.497 | 2.243 | 6 |
| Bípede médio, 17,22 m | 2.497 | 2.243 | 782 | 6 |
| Bípede longe, 137,80 m | 2.497 | 268 | 73 | 6 |
| Baú longe, 161,15 m | 7.999 | 7.999 | 4.377 | 1 |

O baú tinha um LOD importado, mas não o selecionou no intervalo testado a 1 px; a 4 px, selecionou a partir da amostra a 80,57 m. O bípede a 4 px já simplificou na primeira posição: mantenha 1 px quando o detalhe de perto tiver prioridade. O retorno à câmera inicial restaurou contagens e imagens em ambos os perfis. Esta medição demonstra redução geométrica, não ganho de FPS nem redução de draw calls.

No [teste de compressão](../out/benchmark/lod-textures-verified/evidence/textures/comparison.json), o baú reteve os encaixes PBR de albedo e metalicidade/rugosidade, as dimensões 512×512 e dez níveis mip por textura. BC1 reduziu o acréscimo de texturas no contador Godot de **2,00 MiB para 0,33 MiB (−83,3%)**, e o cache de duas `.ctex` de **763,6 para 341,5 KiB (−55,3%)**; o GLB mestre não mudou. A imagem a 960×540 teve PSNR de 28,83 dB e erro absoluto médio de 4,54/255 por canal na área visível. [Lossless](../out/benchmark/lod-textures-verified/evidence/textures/lossless.png) · [BC1](../out/benchmark/lod-textures-verified/evidence/textures/vram.png). BC1 tem perdas; use lossless se pequenos detalhes importarem. Não houve ensaio mobile.

## FPS com 12, 48 e 96 bípedes animados

No [laudo da multidão](../out/benchmark/biped-lod-crowd-verified/crowd-lod-report.json), Godot 4.7.2/OpenGL rodou a 960×540 (RTX 3060, Xeon E5-2697A v4). Foram seis rodadas balanceadas; cada modo teve 40 quadros de aquecimento e 180 medidos por rodada. Sem VSync ou teto no Godot. A mesma câmera, o mesmo GLB e as mesmas poses de marcha foram usados nos três modos. Cada personagem tinha seu próprio esqueleto e fase. Todos se animaram e todas as superfícies esperadas foram submetidas em cada quadro.

| Bípedes | FPS sem LOD | FPS 1 px | FPS 4 px | Redução de primitivas 1 px / 4 px | Draw calls |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 12 | 486,0 | 455,6 | 445,0 | 28,6% / 85,4% | 72 |
| 48 | 194,5 | 179,5 | 197,4 | 39,5% / 88,0% | 288 |
| 96 | 81,7 | 82,8 | 82,8 | 49,4% / 90,2% | 576 |

Com 96 atores, a queda de primitivas foi consistente; a melhora agregada de FPS foi de apenas 1,3–1,4%, com ganho em quatro das seis rodadas para cada limiar. A 4 px, a diferença por rodada foi de −2,1% a +5,8%; o p95 passou de 14,22 ms para 13,97 ms. Com 12 atores, 1 px ficou abaixo do controle nas seis rodadas deste ensaio. Esses dados não justificam ativar 4 px globalmente por desempenho. O teste não isola o custo da GPU, do skinning ou da submissão de draw calls.

O painel exibe as capturas nativas e permite girar e aproximar o bípede animado. A prévia interativa abre o GLB original, não a cena da multidão nem os LODs importados pelo Godot.

## Qualidade de assets por estilo e arquétipo

O [laudo técnico](../out/benchmark/quality-verified/quality-report.json) executou 31 casos, 13 categorias e 18 rótulos de estilo. Inclui 4 personagens 2D, 6 personagens 3D, 4 props 2D e 5 props 3D, contando as variantes do mesmo asset. Personagens incluem humanoides, robôs, criatura 2D, sabujo quadrúpede e caracol. Props incluem cristal, poção, chave, vagem, lanterna, banca voxel, bateria modular e baú PBR. São estilos selecionados, não uma validação de fotorrealismo.

27 casos passaram nas verificações aplicáveis. O tile de água (GID 3) falhou no autoencaixe exato, e o baú bruto tinha dois triângulos degenerados. O baú decimado (40.000 → 7.999 faces) removeu as degenerações, mas reteve uma aresta com mais de duas faces incidentes após solda exata; isso pede inspeção, não prova de auto-interseção. O cenário 2D ficou parcial: o PNG composto não prova a contribuição de cada camada.

No baú texturizado, RMSE normalizado do albedo foi **0,0105 a 512 px** e **0,0208 a 256 px**, após reamostrar a referência de 1.024 px na resolução de cada saída. Isso mede erro de canal comparável ao nível escolhido, não detalhe abaixo dessa resolução ou fidelidade perceptiva. O bípede consolidado reteve 2.497 faces e os loops de pose medidos ao passar de 31 para 6 primitivas GLB.

Os validadores verificam topologia, pesos e clips no GLB; dimensões e canais PBR nas texturas; pixels, quadros, eventos, contraste declarado e tiles em 2D; e sinal, clipping e emenda declarada em WAV. A revisão artística fica em branco até alguém inspecionar as prévias pelo brief. O laudo não mede fidelidade de IK e deformação em jogo, legibilidade no contexto final nem comportamento de sistemas de partículas nativos.

## Reparo das falhas e comparação de pipelines 3D

Os [reparos](../out/benchmark/pipelines-3d/repair/results.json) preservaram as entradas. O tile de água passou de diferença de borda 0,006618 para zero. O baú bruto passou de 40.000 para 39.996 triângulos; o preparado, de 7.999 para 7.998. Ambos passaram no perfil fechado, sem solda global. Texturas e UVs dos cantos retidos coincidiram, assim como três máscaras de silhueta; o Blender alterou o filtro de minificação da versão bruta. Os dois reparados importaram no Godot. Na [reexecução estrita](../out/benchmark/quality-after-repair/quality-report.json): 29 passaram, zero falhas, dois parciais (normais não autoradas no baú bruto e contribuição por camada não mensurada no cenário 2D).

O [comparativo de pipelines](http://127.0.0.1:4317/benchmarks/pipelines-3d) usa o mesmo agrimensor em A-pose e a mesma lanterna no ComfyUI e no [blender-skills](https://github.com/arjun988/blender-skills/tree/904f095d8f36a6e72adaebb08d07f884a074743d). A tabela distingue receita documentada, etapa executada e validação. As duas referências são `pipeline_texto_para_3d.pdf` (SHA-256 `0dfa73efda211bafbd7ea2e7b5619c15a5ccc89226d3189a74b15a098faee6fe`) e `a_fabrica_de_mundos.pdf` (`6ee92779a284480c1ca2bc10eca3671f8b7bd657cce461ecce385b6192741dbd`).

O ensaio [Blender Skills](../out/benchmark/pipelines-3d/skills/results.json) usou Blender 5.3 isolado via BlenderMCP stock, com scripts `bpy` autorais guiados pelas skills. O refinamento eliminou as 96 faces degeneradas do agrimensor (35.740 triângulos) e as seis da lanterna (14.428), ajustada de 0,3378 para 0,3500 m. Os três GLBs (incluindo o rig separado) importaram no Godot. A face do agrimensor continua procedural. A prova de rig tem 22 ossos, gesto FK de 1,83 s e deslocamento da mão esquerda de 0,288 m no Godot; não é rig de produção.

A [rota ComfyUI](../out/benchmark/pipelines-3d/comfy/results.json) aprovou referências SDXL `img2img` após rejeitar candidatas fora do brief. TripoSG produziu 156.242 triângulos no agrimensor e 451.072 na lanterna. Hunyuan Paint entregou 40.000 triângulos e dois mapas 1024² em cada GLB, apesar de o grafo solicitar 2048². A [variante estática do agrimensor](../out/benchmark/pipelines-3d/comfy-delivery/results.json) reduziu para 32.997, com os mapas idênticos e sem mudança material de silhueta nas seis vistas (IoU ≥ 0,999766), mas ficou com 77 arestas abertas e 96 sobre-incidentes. O rig bruto tem 18 juntas e dois loops; a adução de estresse produziu 857 pares de interseção braço–jaqueta. O rig não faz parte do GLB pintado.

O controle [TRELLIS.2](../out/benchmark/pipelines-3d/comfy-alt/results.json) usou a mesma imagem aprovada da lanterna e máscara BiRefNet recuperada de cache. Não é teste isolado de pintura: os modelos reconstrutores usam condicionamento e geometria diferentes. O GLB PBR de TRELLIS.2 tem 95.335 triângulos, duas imagens 1024², 20.467 arestas de fronteira e 4.039 sobre-incidentes. O TripoSG bruto não mostrou esses defeitos pelo mesmo critério.

[Codex CLI](../out/benchmark/pipelines-3d/codex/results.json) (`gpt-6.2-sol`) gerou scripts `bpy`, auditados e executados no Blender local. A primeira lanterna falhou no orçamento (19.744 triângulos); a revisão das três vistas orientou a redução para 14.404 e a melhora do desgaste do latão, do âmbar da lente e do contraste da base. O Godot confirmou sete superfícies PBR texturizadas e o pivô após rotação e translação. O tempo de uma execução não é comparação causal entre modelos nem custo por asset aprovado.

[Claude Code + BlenderMCP](../out/benchmark/pipelines-3d/article/results.json) (`claude-sonnet-5-5`) executou o [ciclo de Lummox](https://x.com/lummox_eth/article/2117215758472073446) em separado. O caixote passou com 596/800 triângulos após duas revisões de faixas, sobreposições e UV. Na lanterna, as revisões fecharam 40 arestas e passaram de zero para cinco dos cinco raios frontais atingindo primeiro a lente. O GLB final tem 6.196 triângulos em 0,35 m; o Godot confirmou o pivô dos dois modelos.

A preparação da lanterna ComfyUI atingiu 16 mil triângulos e 0,35 m, preservou os PNGs e o pivô e passou no Godot headless. O pé de ferro fundido continuou ausente e o reflexo veio pintado no albedo; a variante ficou parcial. No [ensaio gráfico](../out/benchmark/pipelines-3d/engine-report.json), nove GLBs tiveram três vistas nativas completas com a mesma luz, orientação e enquadramento por objeto. Para esta lanterna, Codex deu o melhor acabamento visual observado; Claude é a escolha mais leve entre as que reproduziram o brief. Para o agrimensor, ComfyUI serve como base visual e Blender como base editável/de rig: nenhum resultado passou como personagem realista final. Esse recorte não é ranking de FPS nem vitória geral de um modelo.

## Claude Code e Codex na mesma ponte BlenderMCP

O [benchmark pareado](http://127.0.0.1:4317/benchmarks/blender-mcp) compara os [mesmos seis briefs](../examples/blender-mcp-pairs.json), com um personagem e um prop em cada estilo (realista, low poly, voxel). Duas cenas independentes por CLI e brief, 14 chamadas e até 300 s de autoria. Ambos usam `mcp-for-blender` 2.4.0, addon `3b8cb5d047408a1cc0d5430deea6d2d85ec67073`, Blender 5.3.0 e só `get_scene_info`/`execute_blender_code`. Autoria observada: Claude Code 2.1.332 (`claude-sonnet-5-5`) e Codex 0.172.0 (`gpt-6.2-sol`). Os CLIs usam as contas configuradas, não inferência comprovadamente offline.

Um ensaio de calibração detectou um import tardio no exportador glTF integrado. Após pré-carregar o exportador antes da auditoria, o save e o export via MCP passaram; as tentativas pré-ajuste foram preservadas em `out/prepared/blender-mcp-calibration/`, fora das 24 tentativas definitivas. A verificação independente usa o GLB exato, instancia no Godot 4.7.2 e aplica altura, orçamento, materiais, geometria e tolerância do pivô: centro X/Z dos bounds do asset e Y mínimo. As três vistas para a revisão visual são feitas no Blender CPU; resultados de revisão não substituem a importação nem provam qualidade de animação.

Na rodada principal, Claude exportou 12/12 GLBs (mediana de parede 52,37 s) e aprovou 5/12; Codex exportou 8/12 (mediana 291,80 s incluindo os quatro timeouts realistas) e aprovou 8/12. Os 20 GLBs exportados foram importados e instanciados no Godot. As sete reprovações Claude foram exclusivamente pelo pivô; o valor estimado pelo CLI foi US$ 1,0043 no total, **US$ 0,2009 por aprovação técnica**. Codex não informou valor monetário; o uso capturado em timeout é parcial.

Dois agentes avaliaram, sem rótulos de provedor, as 16 capturas dos oito pares com dois GLBs. Codex ficou à frente em sete e empatou na primeira poção. Nos quatro pares voxel ficou com 8/8 em ambos os pareceres; por exemplo, os óculos da exploradora e os dois fechos da caixa ficaram legíveis nas três vistas. A revisão cega principal não cobre os casos realistas, pois nenhum teve exportação Codex em 300 s.

O controle separado de **600 s** manteve o brief da lanterna e as duas ferramentas. Ambos exportaram: Claude em 95,228 s (3.952 triângulos, pivô fora da tolerância, nota visual **4/8**) e Codex em 392,056 s (15.318 triângulos, aprovação no Godot, **7/8**). Os dois pareceres cegos chegaram às mesmas notas nesse controle. Ele não entra na taxa das duas repetições de 300 s.

Em cópias separadas, a centralização determinística do pivô eliminou o erro do [agrimensor](../out/prepared/blender-mcp-pivot/agrimensor-realista/claude/r1/placement.json) (54,545 mm → 0) e da [caixa voxel](../out/prepared/blender-mcp-pivot/caixa-voxel/claude/r2/placement.json) (15 mm → 0), confirmados no Godot após translação e rotação. Normais, UVs, materiais e contagem de triângulos foram preservados. Os GLBs e resultados originais não foram substituídos.

## Pivô automático e revisões realistas

`pivot3d` mede a geometria desenhada pela cena ativa, coloca o centro da base do AABB na origem glTF e publica um novo GLB com laudo e hashes. Não reescreve o binário da malha ou das texturas; desloca as raízes da cena. Nos [sete casos históricos reprovados apenas pelo pivô](../out/prepared/pivot-automated/summary.json), sete cópias passaram na reimportação Godot; em duas foi conferido o posicionamento em âncora não nula após rotação e translação. A contagem histórica não foi sobrescrita: separado o ajuste, Claude teria 12/12 aprovações técnicas em vez de 5/12; as 8/12 de Codex permanecem as mesmas.

O [novo benchmark](http://127.0.0.1:4317/benchmarks/realismo-3d) repete lanterna e agrimensor em duas cenas independentes por autor. Usa BlenderMCP 2.4.0, Blender 5.3.0 e os mesmos limites para os dois CLIs: 780 s de autoria no rascunho, dois passes de até 420 s, e 14 chamadas por passe. Cada passe recebe só o checkpoint anterior, críticas das vistas e falhas técnicas observadas. A ligação dos arquivos e do feedback é conferida por SHA-256. Se faltar checkpoint utilizável, as revisões dependentes não são executadas.

A auditoria guarda o original, gera três vistas padronizadas em CPU e, quando a translação é necessária e suportada, importa a cópia corrigida novamente no Godot. Aprovação da cópia não significa acabamento melhor. Dois pareceristas cegos por brief avaliam os quatro critérios de cada captura. A recomendação mantém versões anteriores em caso de empate, regressão ou reprovação técnica no passe posterior. Este desenho mede o efeito do processo combinado (tempo adicional **e** feedback); não isola qual dos dois causou eventual ganho.

Das 24 fases planejadas, 23 foram executadas e 21 exportaram GLB. Todos os 21 foram instanciados no Godot; **11** passaram na auditoria completa antes da correção e **20** depois. A translação foi aplicada a 13 cópias, oito GLBs já estavam centrados, e o binário de malha/texturas de todas as 13 cópias permaneceu idêntico. O único GLB reprovado após o passe de pivô foi o primeiro rascunho da lanterna Codex, por dois triângulos de área zero detectados no Godot. As duas revisões desse GLB passaram.

Na rodada anterior de 300 s, Codex não exportou nenhum dos quatro casos realistas; no protocolo de 780 s e entrega antecipada, exportou os quatro rascunhos. Ao revisar os agrimensores, duas tentativas esgotaram o limite de chamadas após rejeições de código pelo gate, sem novo checkpoint; uma revisão dependente não rodou. Claude concluiu 12/12 fases e Codex 9/12. O custo apresentado é o informado pela CLI: Claude, US$ 1,59728 em 12 fases; Codex não informou valor monetário.

Nos 13 pares com avaliação cega completa, a 1ª revisão melhorou **3/7** e empatou em 4; a 2ª melhorou **2/6** e empatou em 4. Nenhum dos pares com duas imagens perdeu nota; as duas revisões sem exportação contam como falhas técnicas, não como empates. Dos oito checkpoints recomendados, dois são rascunhos, quatro são primeiras revisões e dois são segundas revisões. Os dois agrimensores Claude se beneficiaram do segundo passe; as duas lanternas Codex empataram no segundo. O ensaio não comprova que mais ciclos, por si só, melhoram um asset.

## Escolha automática do checkpoint no ComfyUI

A lanterna realista repete o mesmo brief. O rascunho é o GLB arquivado; as duas revisões foram geradas localmente em uma RTX 3060 com SDXL, BiRefNet, TripoSG e Hunyuan3D 2.1 Paint. As revisões reconstroem e repintam a malha; não são edições da geometria anterior. A auditoria prepara uma cópia para a engine, preserva os mapas PBR da etapa e verifica o GLB no Godot 4.7.2. As 13 verificações técnicas passaram nos três estágios, todos com 0,35 m de altura e pivô no centro da base.

| Checkpoint | Triângulos | Nota cega / 8 | Tempo dos jobs de autoria |
|---|---:|---:|---:|
| Rascunho arquivado | 16.000 | 6,0 | — |
| 1ª revisão | 15.985 | 4,0 | 769,918 s |
| 2ª revisão, escolhida | 16.000 | 6,5 | 199,091 s |

A 1ª revisão perdeu dois pontos apesar da aprovação técnica: a base ainda não era contínua e surgiu uma saliência em gancho. O rascunho continuou sendo a melhor opção após esse passe. A 2ª revisão recuperou o acabamento da base e superou o rascunho em 0,5 ponto, tornando-se a escolhida. A lente é legível, mas os dois pareceres apontam reflexo pouco distinto. Resultado de um prop: não estima o ganho de um terceiro passe, de outro estilo ou de um personagem. Os tempos somam três jobs por estágio; duas observações não estabelecem ganho de desempenho.

O painel **Pipelines 3D → Refinamento ComfyUI · Lanterna** expõe as três prévias, os pareceres e `selection.json`. As etapas locais de autoria, os workflows efetivamente submetidos e os recibos estão em `out/prepared/comfy-checkpoint-author/`, com `reproduction.json` para reexecução separada. A licença do Hunyuan deve ser conferida antes de distribuir o GLB.

## Prompt simples × aprimorado; generalista × especialistas

O [painel de prompts e workflows](http://127.0.0.1:4317/benchmarks/prompt-workflow) usa [12 briefs fixos](../examples/prompt-benchmark.json). Para cada fornecedor e caso, os braços simples e aprimorado recebem a mesma descrição inicial, estilo, seed e modelo solicitado. O braço aprimorado acrescenta orientações da categoria antes da geração, sem outra chamada. Os CLIs convertem o texto em receita; no ComfyUI o texto condiciona o mesmo grafo nos dois braços. A seed controla a parte local, não a amostragem dos CLIs. As rotas entregam formatos diferentes e não sustentam um ranking cruzado de fornecedores.

A auditoria confirma hashes e checa PNG/atlas, WAV ou GLB. GLBs recebem importação e instanciação no Godot quando a verificação está disponível. Os pareceres cegos comparam mídia anônima em quatro critérios (0–2); o delta usa dois avaliadores em comum. Folhas de movimento são evidência de poses amostradas, não de reprodução integral. PCM, níveis e medidas de costura não substituem escuta, e referências sem atlas, layout ou clip nativo ficam fora da avaliação de jogo.

A referência Animated Shorts Studio usa uma sessão retomável no modo Fast (`app/server/lib/pipeline.mjs`, 541–547 e 590–605) e handoffs especializados no modo Crew (483–497 e 827–843). Os dois compartilham um gate determinístico com correções limitadas (377–403 e 1076–1116). O teste do Forge isola a comparação de workflow do teste de prompt: usa o mesmo Codex/modelo solicitado, entrada, seed, gate e três chamadas por braço em sprite e SFX. O generalista recebe o histórico e os especialistas recebem o handoff anterior; isso testa o conjunto papel mais contexto, não uma sessão Fast retomada. O QA da ablação leu a receita e as métricas, não a mídia.

Dos 72 braços da matriz, 68 executaram geração: 47 entregaram o formato nativo, 16 produziram apenas referências ComfyUI e cinco foram rejeitados pelo compilador de receitas. Os quatro braços de SFX/música do ComfyUI não executaram por falta de pesos locais. As malhas ComfyUI são de geometria sem pintura. Nos 16 pares com duas notas cegas completas, o aprimoramento melhorou quatro, empatou sete e piorou cinco. O maior ganho foi o VFX 2D no Claude (4 → 7); o pátio do Codex perdeu três pontos (8 → 5). Sem transições ou repetição no material submetido, alguns critérios de movimento ou costura receberam apenas parecer parcial.

Na ablação, generalista e especialistas ficaram em 7,5/8 para o sprite e ambos passaram os gates de sprite e SFX; não houve escuta cega do SFX. Os quatro pareceres automatizados de QA mantiveram a primeira entrega. Isso favorece testar um especialista acionado por falha concreta antes de pagar por handoffs sempre, não prova que as duas arquiteturas tenham a mesma qualidade em outros casos.

Para reproduzir sem misturar lotes, execute em um diretório de trabalho com saídas novas e as dependências locais configuradas. Os recibos e workflows efetivos ficam no `out` da execução.

```sh
node tools/prompt-benchmark.mjs claude codex
node tools/comfy-prompt-benchmark.mjs
node tools/prompt-crew-benchmark.mjs
node tools/audit-prompt-benchmark.mjs --missing-only
node tools/review-prompt-benchmark.mjs prepare --packet out/prepared/prompt-benchmark/revisao --native-only
node tools/review-prompt-benchmark.mjs merge --packet out/prepared/prompt-benchmark/revisao --review parecer-a.json --review parecer-b.json
```

Separe `briefs.json` e as mídias da chave `.private/`. Cada parecer usa `{ "label", "rows": [{ "id", "scores", "notes" }] }`; marque com `null` um critério não observável. Pareceres parciais ficam visíveis, mas não contam na nota total nem no delta. O merge verifica os hashes da amostra, do entregável e da prévia antes de publicar.

## Proveniência e licenças

Os manifestos guardam as entradas efetivas, hashes e versões observadas. Versão catalogada ou selecionada não é o mesmo que identificação reportada em cada chamada. A seed é a do Forge/workflow, não uma promessa de determinismo do provedor; arquive o artefato aprovado.

- [SDXL Base 1.0](https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/blob/main/LICENSE.md): CreativeML Open RAIL++‑M, com restrições de uso. [BiRefNet](https://huggingface.co/ZhengPeng7/BiRefNet/discussions/23) e [TripoSG](https://huggingface.co/VAST-AI/TripoSG) declaram MIT no upstream; isso não confirma identidade ou revisão de um peso convertido instalado localmente. [Registro de benchmark](../examples/benchmark-comfy-licenses.json).
- [Hunyuan3D-2.1](https://github.com/tencent-hunyuan/Hunyuan3D-2.1/blob/main/LICENSE): licença comunitária Tencent, não MIT. A seção 5c inclui restrições territoriais para o uso e a distribuição de outputs, inclusive na UE, Reino Unido e Coreia do Sul. Conferir também os pesos auxiliares e custom nodes do ambiente instalado antes de publicar.
- Claude e Codex: o CLI instalado usa termos e cota da conta configurada. Um caminho local até o executável não comprova inferência offline, licença de redistribuição nem custo zero.
