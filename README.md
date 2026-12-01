# Ultimate Assets Forge

Forge local de assets de jogos. Um agente pode projetar uma receita a partir do texto; o Forge compila essa receita em arquivos editáveis, sem executar código escrito pelo modelo. Para geração por difusão, o Forge também aceita planos ComfyUI com grafos exportados para a API.

## Rodar

Requer Node.js 22+. O visualizador 3D do painel usa uma dependência local instalada com `npm ci`; a geração procedural não usa GPU nem acessa a rede.

```sh
npm ci
npm start
npm run demo
npm test
```

Abra `http://127.0.0.1:4317`. Escolha a categoria, carregue um exemplo no modo **Receita** e gere. A galeria mostra o histórico em disco, prévias de imagens e áudio e os downloads. GLB é baixado para inspeção no editor/engine 3D. Cada execução cria uma pasta em `out/` com `job.json` (estado, tempo e hashes), os masters e a receita ou o plano/grafo efetivamente enviado. As revisões são novas execuções; seus arquivos anteriores não são substituídos.

Na galeria, **Revisar animação** permite tocar e avançar quadros com as durações do atlas, inspecionar o pivô e ver os eventos. **Revisar áudio** mostra pico/RMS em dBFS e permite testar a repetição quando a receita marcou o arquivo inteiro como loop. **Comparar duas execuções** coloca dois jobs da mesma categoria lado a lado; o painel não atribui notas automáticas.

| Categoria | Saída procedural |
| --- | --- |
| Sprite, HUD, cena 2D | PNG RGBA e descrição de camadas/formas/pivô em JSON |
| Animação 2D, VFX 2D | Atlas PNG e JSON com retângulo, duração, pivô e eventos por quadro |
| Tiles | Tileset PNG e mapa ortogonal JSON do Tiled |
| Mesh, cena 3D | GLB com hierarquia, normais e parâmetros de material PBR |
| Animação 3D, VFX 3D | GLB com chaves de transforms em nós rígidos; também há preparação esquelética via `prepare3d` |
| SFX, música | WAV estéreo PCM 48 kHz/16 bits, cues e medidas de áudio; música pode marcar loop |

Os renderizadores procedurais trabalham com formas, materiais e síntese definidos no JSON. Não convertem um rótulo de estilo em um modelo fotorrealista. Use `style` e `prompt` para orientar um dos agentes; no modo receita a arte vem das formas e eventos escritos. ComfyUI pode produzir raster ou superfície orgânica mais ricos, mas o formato, a fidelidade e a licença dependem do workflow e dos pesos instalados.

## MCP e skills para agentes

Inicie o Forge com `npm start` e cadastre um servidor MCP **stdio** no cliente. Use o caminho absoluto do checkout; deixe o transporte HTTP da aplicação em loopback. Configure o mesmo `FORGE_PORT` nos dois processos se mudar da porta 4317.

```json
{
  "mcpServers": {
    "ultimate-assets-forge": {
      "command": "node",
      "args": ["C:/dev/ultimate-assets-forge/src/mcp.mjs"],
      "env": { "FORGE_PORT": "4317" }
    }
  }
}
```

`npm run mcp --silent` também funciona a partir do checkout. A ponte e a interface compartilham a fila, os limites de GPU e o histórico da mesma instância do Forge. Não exponha o serviço à rede. Para gerar com Claude/Codex, instale e autentique o CLI no host do servidor; ele pode enviar o brief ao provedor. O fluxo 3D curado requer o ComfyUI local. Grafos ComfyUI **personalizados** só são aceitos pela ponte com `FORGE_MCP_ALLOW_CUSTOM_COMFY=1` no processo MCP: ative apenas para clientes e grafos confiáveis, pois os nós rodam com as permissões do ComfyUI.

Instale as skills copiando os diretórios completos para o local de skills do cliente (por exemplo, `.agents/skills/` no projeto Codex ou `.claude/skills/` no Claude Code):

- [`forge-art-direction`](skills/forge-art-direction/SKILL.md): bíblia de arte → brief verificável → geração → revisão na escala do jogo → entrega.
- [`forge-3d-production`](skills/forge-3d-production/SKILL.md): referência aprovada por hash → malha salva → pintura → preparação, rig e prova na engine.

1. Chame `forge_catalog` para escolher a rota e `forge_schema` para consultar o contrato da categoria. O catálogo de uma categoria inclui um exemplo de receita. Esses recursos estão em `GET /api/agent/catalog` e `GET /api/agent/schema?kind=sprite`.
2. Envie o pedido a `forge_submit` e acompanhe o ID com `forge_job`; `forge_jobs` lista os jobs recentes. Use `brief.artBible: { "excerpt": "...", "source": "Guia visual §3" }` para arquivar um trecho autorizado (até 4.000 caracteres) com a origem opcional (até 200). `source` é um rótulo, não um caminho. `recipe` não interpreta esse texto: o agente incorpora as regras na receita. Claude/Codex recebem o trecho como contexto artístico; um plano ComfyUI com art bible precisa ligar pelo menos um input `from: "prompt"`.
3. Peça `delivery: "native"` para verificar os masters e guardar `quality.json` com os hashes e checks. Pacotes 2D exigem PNG e sidecar da receita; um raster ComfyUI, por si só, é referência. Para ComfyUI 3D e áudio, o gate verifica os GLBs ou WAVs PCM16 da última etapa, não escolhe um candidato por aparência. Falha técnica conserva os arquivos para diagnóstico. Um job `ready` com laudo `partial` tem critérios não medidos; nem `ready` nem `pass` comprovam arte, licença ou importação no jogo.
4. No 3D curado, use `forge_3d_create`, `forge_3d_generate`, `forge_3d_review` e `forge_3d_get`. Aprovação vincula a PNG exata, não a seed. Ao expirar a espera, consulte o item antes de reenviar; retome o mesmo estágio quando não houver trabalho ativo. A etapa de pintura concluída ainda precisa de inspeção artística e teste na engine.

Use o brief original por padrão. Teste o aprimoramento automático ou acione um especialista por causa de um problema observado: o texto extra também gerou regressões, e no ensaio de sprite/SFX os handoffs não melhoraram os resultados medidos. Preserve a melhor versão em empate, regressão ou falha técnica.

## Claude Code e Codex

Instale e autentique o CLI escolhido antes. O executável roda localmente; a inferência pode ser remota e consumir cota. O Forge pede JSON estruturado em um diretório temporário, impede ferramentas no Claude e pede sandbox somente leitura no Codex. Provedores não têm fallback silencioso.

```sh
npm run forge -- generate --provider claude --kind sprite --name farol --style "pixel art" --seed 42 --prompt "Farol espacial de lente âmbar, sem fundo, 64 por 64"
npm run forge -- generate --provider codex --kind sfx --name porta --seed 42 --prompt "Porta de metal antigo que abre com um clique e um breve rangido"
npm run forge -- schema animation2d
```

Use `--model` para fixar um modelo disponibilizado pelo CLI. Para editar e repetir uma receita sem chamada ao agente, use `npm run forge -- run pedido.json`, onde `pedido.json` tem a estrutura `{ "brief": { "name": "farol", "kind": "sprite", "seed": 42 }, "provider": "recipe", "recipe": { ... } }`. O `recipe.json` de uma execução e os arquivos em `examples/` contêm dados no formato esperado. Alterar a seed só muda a saída onde a receita usa aleatoriedade; ela não torna a chamada ao agente determinística.

Nos modos Claude, Codex e ComfyUI, **Aprimorar prompt** acrescenta orientações de produção da categoria sem enviar nada a um modelo. O texto permanece editável e **Restaurar original** desfaz o acréscimo. No ComfyUI, o texto só afeta o grafo se o plano declarar o binding de prompt.

## Otimização, rig e Godot

`prepare3d` recebe um GLB autocontido do Forge, do ComfyUI ou de outro exportador. Roda Blender em background e grava um **novo** GLB e `*.report.json`, sem sobrescrever o original. Informe `--blender` ou `FORGE_BLENDER` se o executável não estiver no PATH.

```sh
npm run forge -- prepare3d prop.glb --output out/prop-8k.glb --triangles 8000
npm run forge -- run examples/biped.json
npm run forge -- prepare3d out/<job-do-bipede>/asset.glb --output out/biped-skinned.glb --triangles 2500 --batch-rig --rig examples/biped-rig.json --clips examples/biped-clips.json
npm run forge -- prepare3d prop-pbr.glb --output out/prop-pbr-512.glb --texture-max-edge 512
npm run forge -- prepare3d prop-pbr.glb --output out/prop-pbr-reparado.glb --repair-topology
npm run test:godot -- --godot /caminho/para/godot --rigged out/biped-skinned.glb --mesh out/prop-8k.glb
```

A meta de triângulos é um teto para a cena, não um orçamento por objeto. `--max-drift` controla a deriva aceitável da caixa envolvente em relação à diagonal original (padrão `0.08`). A etapa mede triângulos, limites, UVs e materiais; ainda é necessário revisar silhueta, costuras e detalhes finos. Para assets já com skin, decime a malha de origem e refaça o rig em vez de simplificar pesos silenciosamente.

`--repair-topology` é uma etapa opt-in para GLBs estáticos triangulados. Corrige faces degeneradas e abas topológicas que consegue identificar sem solda global; o laudo distingue reparos de incidências não resolvidas. Gere um novo arquivo para preservar o comparativo.

Para corrigir automaticamente o pivô de uma **malha estática**, sem reexportar texturas no Blender:

```sh
npm run forge -- pivot3d prop-pbr.glb --output out/prop-pbr-centralizado.glb
```

`pivot3d` posiciona o centro da base geométrica na origem da cena glTF. Preserva o original, a hierarquia e o binário de malha e texturas. Se já estiver centrado, a cópia mantém o mesmo SHA-256. Não use para reposicionar rigs, morphs, animações ou assets com pivô de gameplay deliberadamente fora do centro. O filtro de entrega recusa estruturas que não puder medir com segurança.

O rig define juntas, hierarquia, pontos em metros no espaço glTF (Y para cima) e raios de influência. O Forge gera pesos em até quatro juntas deformantes, normaliza e exporta a bind pose. `--clips` adiciona chaves locais; `-loop` marca os ciclos para o importador Godot. A posição das juntas continua sendo definida no JSON do rig.

`--batch-rig` consolida as peças vinculadas ao novo esqueleto por material, preservando os parâmetros PBR, pesos e clips. Não funde materiais diferentes nem vértices; a saída deixa de ter um nó separado por peça. Omita a opção se o jogo precisa manipular essas peças como nós individuais.

`--texture-max-edge` reduz imagens PBR embutidas maiores que o lado indicado, sem aumentar imagens pequenas. Usada sozinha, a opção não reimporta a cena no Blender: a geometria, os canais de material e os clips continuam no GLB original. Confira imagens protegidas e dimensões no relatório; o teto de entrega pode ser verificado no Godot com `--budgets`.

No Godot 4, importe o GLB como cena. `npm run test:godot` faz a importação em projeto descartável usando o executável real, verifica os assets no runtime headless e aceita `--textured out/prop-pbr.glb` para validar também uma superfície texturizada. No Windows, prefira o executável `*_console.exe` da distribuição.

### LOD e compressão para Godot

```sh
npm run prepare:godot -- --asset bau=out/prepared/optimized-render/bau-pbr-512.glb \
  --asset bipede=out/prepared/optimized-render/biped-batched.glb \
  --output out/benchmark/lod-compactacao --benchmark --texture-asset bau
```

Abra `project/project.godot` na pasta gerada ou copie as pastas de assets, incluindo texturas extraídas e arquivos `.import`, para o projeto de destino. O padrão liga LOD de malha no importador e comprime as texturas para VRAM no perfil desktop Godot. Ative `rendering/textures/vram_compression/import_s3tc_bptc` no projeto de destino. O GLB mestre fica byte a byte igual. `--lods off` desliga LOD e `--textures lossless` mantém texturas sem compressão em blocos; ambas as opções de textura usam mipmaps. O parâmetro `--benchmark --texture-asset NOME` mede o mesmo GLB nas variantes separadas e salva laudos e capturas; pode ser omitido na preparação de produção.

LOD usa o tamanho projetado, não distâncias fixas. O padrão é 1 px; `--lod-threshold 4` antecipa a troca de nível no viewport principal e no benchmark. Pode não haver redução para toda superfície. O perfil desktop não testa formatos mobile. A compressão para VRAM é diferente de limitar a resolução com `--texture-max-edge`. Use lossless se o comparativo revelar artefatos em detalhes importantes.

### IK, root motion e retarget

```sh
npm run preview:locomotion -- --godot /caminho/para/godot --blender /caminho/para/blender
npm run preview:locomotion -- --godot /caminho/para/godot --blender /caminho/para/blender --capture
```

O laboratório abre um projeto nativo do Godot com três faixas: bípede em FK, o mesmo bípede com IK de pés e o Scout com a animação transferida e IK. Use `1` para marcha, `2` para corrida, `Espaço` para pausar, `M` para ocultar os marcadores e `R` para reiniciar. `--capture` renderiza quatro PNGs e confere numericamente dois ciclos por clip, com resultados em `out/locomotion/*/captures/`.

- **IK:** [`leg_ik.gd`](godot/locomotion/leg_ik.gd) resolve coxa, canela e pé em espaço mundial, orienta a sola, limita alvos inalcançáveis e mantém o comprimento da perna. O laboratório combina alvos de apoio/balanço e ajuste de quadril.
- **Root motion:** em um clip `-loop`, inclua `"rootMotion": {"joint": "root", "displacement": [0, 0, 0.60]}`. A junta é raiz, não deformante; o deslocamento horizontal linear é em metros glTF por volta. O GLB contém essa trilha. No Godot, [`root_driver.gd`](godot/locomotion/root_driver.gd) extrai o delta de um `AnimationTree` e aplica no nó que carrega o personagem. Para gameplay com colisão, integre o delta ao controlador físico; o laboratório move um `Node3D`.
- **Retarget de rig autorado:** em `prepare3d`, passe o rig do destino em `--rig`, os clips da origem em `--clips`, o rig fonte em `--source-rig` e o [mapa de juntas](examples/scout-map.json) em `--joint-map`. O Forge valida a hierarquia, converte as chaves entre bases de repouso e escala a translação e o root motion pela altura relativa do quadril. Não detecta mapeamentos nem transfere pesos de skin. As diferenças de contato no destino são tratadas pelo IK no runtime, não gravadas no GLB.

### IK com colisão no terreno

```sh
npm run preview:locomotion -- --godot /caminho/para/godot --blender /caminho/para/blender --terrain --capture
```

Retire `--capture` para usar a pista interativa. `--terrain` troca a pista plana por rampa, patamar e degrau com `StaticBody3D`. O [`terrain_contact.gd`](godot/locomotion/terrain_contact.gd) consulta a camada física 4 a cada passo de física: ajusta o tornozelo e a orientação pela normal do apoio, considera a largura, o calcanhar e a ponta da sola e abre espaço para o pé em balanço. Sem contato caminhável, o solver reporta ausência de apoio. O pé não escorrega por seguir a raiz durante a fase de apoio; a âncora permanece no espaço mundial.

O teste usa outra sondagem para medir a sola **depois** do IK. Ela mede uma aproximação da sola, não colisão volumétrica contínua do pé nem colisão do corpo ou desvio de obstáculos. Os assets de teste usam chão estático e incluem os ajustes de quadril apenas no runtime.

### Kits e controlador jogáveis

```sh
npm run preview:2d -- --capture
npm run preview:controller3d -- --capture
```

Defina `GODOT` com o caminho absoluto ou passe `--godot`; para o controlador, defina também `FORGE_BLENDER` ou passe `--blender`. Sem `--capture`, o projeto 2D aceita WASD/setas e Espaço para atacar; o controlador 3D usa o delta de root motion no passo físico em vez de transladar o `Node3D` diretamente. Os projetos gerados são cenas de referência, não um importador universal para projetos externos.

## ComfyUI

Rode o ComfyUI no mesmo computador. O padrão é `http://127.0.0.1:8188`; use `--comfy-url` na CLI ou `FORGE_COMFY_URL` ao iniciar a interface (por exemplo, `http://127.0.0.1:8190` no Comfy Desktop). O Forge só conecta a endereços loopback. Use apenas grafos e nós instalados de confiança: o Forge valida entrada, bindings e arquivos, mas não isola o código dos custom nodes nem promete bloquear acesso à rede dentro do ComfyUI. Os planos abaixo não usam nós remotos.

```sh
npm run forge -- generate --provider comfy --kind mesh --name farol-3d --seed 42 --prompt "A teal octagonal space beacon with an amber lens and a compact base" --plan examples/comfy-triposg.json --comfy-url http://127.0.0.1:8190
```

- `examples/comfy-sdxl.json` (`--kind sprite`): uma PNG de referência usando `sd_xl_base_1.0.safetensors`. Fundo branco do grafo, não sprite transparente por contrato.
- `examples/comfy-triposg.json` (`--kind mesh`): referência SDXL → máscara BiRefNet/recorte do nó → malha TripoSG → GLB sem textura.
- `examples/comfy-triposg-paint.json` (`--kind mesh`): acrescenta Hunyuan3D Paint e exporta também um GLB texturizado. Requer custom nodes e pesos do pack. Se o hardware não suportar o painter, use o plano separado de forma para não perder o GLB base.

Na interface, **Produção 3D** cria um item com ID estável, gera três candidatas e permite aprovar uma pelo SHA‑256. Rejeite referências com objetos repetidos, recortes ou sombras confundidas com geometria. Em seguida execute **Gerar geometria** e **Pintar malha salva** separadamente. A retomada verifica os arquivos salvos; não regera uma etapa concluída com a entrada aprovada. O processo guarda os grafos efetivos em `out/staged-3d/<id>/`. Para automatizar, use `npm run staged:3d -- --help`.

A pintura em etapas espera até 20 minutos por padrão. Se a espera acabar enquanto o ComfyUI ainda estiver processando, retome a etapa do mesmo item: o Forge consulta o prompt registrado antes de enviar trabalho novo.

Em um plano próprio, `stages[]` contém `id`, `workflow` (JSON exportado pela API, indexado pelo id do nó), `outputs[]` e `bindings[]` opcionais. A saída especifica `{ "node": "8", "key": "images", "label": "ref", "kind": "image", "extension": "png" }`. O binding `{ "node": "1", "input": "image", "from": "image", "stage": "ref", "label": "ref" }` envia ao ComfyUI uma imagem da etapa anterior. `from: "seed"` e `from: "prompt"` substituem inputs declarados pelo brief; deixar a descrição em branco mantém o texto do grafo. O plano deve entregar mídia coerente com a categoria; falhas preservam os arquivos intermediários já validados. `--timeout` regula a espera em milissegundos na CLI (padrão: 3 min para agentes, 6 min para ComfyUI); expirar a espera não interrompe globalmente a fila do ComfyUI.

`FORGE_OUTPUT` muda a pasta de jobs para CLI e interface; `FORGE_PORT` muda a porta do servidor. O servidor aceita apenas conexões em `127.0.0.1` e usa até dois trabalhos ativos, com uma etapa ComfyUI por vez na interface.

## Evidência e qualidade

[Engenharia reversa e rubrica de animação](docs/referencias.md) distingue o comportamento observado nas referências das decisões do Forge. Antes de importar no jogo, revise silhueta à escala final, pixels de margem, pontos de ancoragem, loop e acentos. Em 3D, revise também orçamento de faces, normais, UV, materiais, escala, contato e deformação no destino; formato válido não garante asset pronto para produção.

[Resultados medidos e decisões por provedor](docs/validacao.md) inclui os jobs executados e os limites da validação.

Com `npm start`, abra [Benchmarks e comparativos](http://127.0.0.1:4317/benchmarks). A página reúne os laudos e capturas que existem em `out/` (`FORGE_OUTPUT`, quando configurado). Salve novas execuções de benchmark em `out/benchmark/<nome>` para que apareçam no painel.

Nos relatórios com GLB disponível, escolha **Abrir prévia 3D** para girar, aproximar e reproduzir clips sem sair do painel. O navegador mostra o GLB original; capturas e contadores registram o comportamento no Godot.

Use a página [Pipelines 3D](http://127.0.0.1:4317/benchmarks/pipelines-3d) para comparar os dois PDFs de referência, a rota Forge + ComfyUI, o ensaio de [blender-skills](https://github.com/arjun988/blender-skills) e o [ciclo de entrega de Lummox](https://x.com/lummox_eth/article/2117215758472073446). Ela mostra os briefs, os estágios, os artefatos por rota e os reparos de qualidade. O caixote do artigo tem um brief próprio; não compare seu orçamento com o da lanterna. `npm run bench:3d-pipelines` atualiza as métricas dos GLBs publicados a partir dos laudos em `out/benchmark/pipelines-3d`.

Use [BlenderMCP pareado](http://127.0.0.1:4317/benchmarks/blender-mcp) para ver Claude Code e Codex no mesmo brief, com duas repetições independentes de cada CLI. Os [seis briefs](examples/blender-mcp-pairs.json) cobrem um personagem e um prop em cada estilo: realista, low poly e voxel. Os modelos são estáticos; a aprovação técnica e a nota visual cega aparecem separadas.

Em [Realismo 3D](http://127.0.0.1:4317/benchmarks/realismo-3d), selecione o rascunho ou uma das duas revisões do mesmo asset. O painel guarda o GLB original, valida a cópia com pivô corrigido no Godot e recomenda uma versão somente com aprovação técnica e duas avaliações cegas. Os [tempos e etapas](examples/blender-mcp-realism.json) são idênticos para os dois CLIs.

Em **Pipelines 3D → Refinamento ComfyUI · Lanterna**, compare o rascunho e as revisões pelo mesmo brief. Depois de conciliar os pareceres, publique a escolha sem indicar uma fase manualmente:

```sh
node tools/publish-checkpoint-study.mjs --study comfy
node tools/publish-checkpoint-study.mjs --study realism
```

O comando verifica a linhagem, as duas avaliações e a aprovação do GLB exato no Godot. Um candidato posterior precisa melhorar a nota usando pelo menos dois dos mesmos avaliadores. Publique em uma nova raiz com `--root` para repetir o ensaio sem substituir a entrega anterior. Cada pasta `selection/` guarda `selection.json` com os motivos e `best.glb` somente se houver um candidato elegível; o cartão oferece **Baixar GLB escolhido**. Para uma cadeia fora dos benchmarks, use `node tools/promote-checkpoint.mjs --help`.

Use [Prompts e workflows](http://127.0.0.1:4317/benchmarks/prompt-workflow) para comparar um item das 12 categorias, com a mesma seed e modelo solicitado, com e sem o aprimoramento. A aba **Generalista × especialistas** mantém o mesmo orçamento de três chamadas por braço. O painel distingue assets de entrega, referências visuais e rotas sem os requisitos locais.

### Benchmarks reproduzíveis

```sh
npm run bench:forge -- run --output out/benchmark/local --repeat 2
npm run bench:engine -- --output out/benchmark/engine --budgets examples/engine-budgets.json
npm run bench:crowd-lod -- --asset out/prepared/optimized-render/biped-batched.glb --output out/benchmark/biped-lod-crowd-local --capture
npm run bench:comfy -- --stats out/benchmark/comfy.resources.json --comfy-url http://127.0.0.1:8190 -- --output out/benchmark/comfy --task sprite --task mesh --licenses examples/benchmark-comfy-licenses.json
```

Para repetir um slot BlenderMCP sem sobrescrever o benchmark, escolha uma nova raiz de saída e uma porta local livre. O harness exige os dois CLIs autenticados e o runtime BlenderMCP fixado (veja [versões usadas](docs/validacao.md#claude-code-e-codex-na-mesma-ponte-blendermcp); `--stock` aponta para o runtime preparado, não instala dependências):

```sh
FORGE_OUTPUT=out/novo-ensaio
export FORGE_OUTPUT
node tools/blender-mcp-pairs.mjs --case vigia-low-poly --provider codex --repeat 1 --port 29981 --output "$FORGE_OUTPUT/benchmark/pipelines-3d/mcp-pairs"
node tools/blender-mcp-witness.mjs --case vigia-low-poly --provider codex --repeat 1
```

O witness registra a auditoria mesmo quando a saída não passa. Ao fechar um lote pareado, `tools/blender-mcp-blind.mjs prepare --root ... --packet ...` cria as imagens anônimas; `merge --review ...` vincula os pareceres aos hashes antes de publicar.

O benchmark Godot mede uma instância de cada GLB, em câmera e luz controladas; `--original nome=entrada.glb` inclui o original no mesmo ensaio. `--budgets` aplica os tetos por classe e asset; `--fail-on-budget` devolve código 2 para uma violação medida sem perder o relatório. `bench:comfy` mede picos **amostrados** de RAM do host e VRAM do dispositivo, não consumo isolado do processo de IA.

`bench:crowd-lod` exige um Godot com renderer gráfico. Ele mantém a mesma malha, arranjo, câmera e sequência de poses por tamanho de multidão e varia apenas o limiar nativo de LOD (desligado, 1 px e 4 px). Use FPS de tempo decorrido e consulte as repetições e o p95 para separar ganho consistente de variação.

Para comparar o bípede em movimento, passe dois GLBs com o mesmo clip e a mesma pose de captura:

```sh
npm run bench:engine -- --asset original=biped-original.glb --asset consolidado=biped-skinned.glb --clip walk-loop --instances 12 --pose-time 0.30 --output out/benchmark/biped
```

O modo animado usa câmera e grade compartilhadas nos dois GLBs e só aceita a medição se os ossos de todas as instâncias se moverem. O tempo de quadro é medido entre quadros completos, não é uma medição isolada da GPU.

### Qualidade de assets por estilo

```sh
npm run bench:quality -- --output out/benchmark/quality-local
```

O painel **Qualidade de assets por estilo** separa medidas, verificações técnicas e revisão humana. Busque `Personagem 2D`, `Personagem 3D`, `Prop 2D`, `Prop 3D` ou o nome do estilo para encontrar os casos. As prévias permitem girar GLBs e selecionar clips, reproduzir e ampliar cada quadro do atlas sem suavização, e ouvir WAVs.

Use a [matriz](examples/quality-benchmark.json) e o [corpus de personagens e props](examples/quality-subjects.json) como referência. `--suite arquivo.json` aceita `example: true`, uma `recipe` inline, ou `asset` apontando para o master. Caminhos são relativos à matriz; `includes` aceita fragmentos JSON irmãos com `cases`. Para comparar versões do mesmo asset, use o mesmo `group`, estilo, brief e protocolo de inspeção. Em textura, `reference` aponta para a versão alinhada a comparar; para atlas e tiles externos, `metadata` aponta para o sidecar. Arquivos opcionais ausentes ficam **não medidos**. `--strict` retorna código 2 apenas para falhas técnicas e preserva o laudo.

Para revisar arte, copie `quality-ratings-template.json`, informe o avaliador e preencha os casos inspecionados (notas de 1 a 5, decisão `accepted`, `revise` ou `rejected`, e uma observação com evidência). Publique com `npm run bench:quality -- rate --output out/benchmark/quality-local --ratings minhas-notas.json`. A revisão confere o hash do laudo e dos masters; não preenche notas por conta própria.

Separe o pacote de revisão cega do manifesto de execução. Faça a avaliação à escala de jogo, com o mesmo brief e sem consultar os dados do provedor. Use `npm run bench:forge -- --help` para selecionar provedores e juntar as notas. A comparação inclui os jobs rejeitados e com falha no custo por asset aprovado quando há custos observados; custo não informado fica indisponível. Para referências de terceiros, confira as licenças de código, modelos e pesos antes de distribuir qualquer saída.
