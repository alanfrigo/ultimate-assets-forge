---
name: forge-art-direction
description: Transforma uma bíblia de arte (art bible), guia de estilo ou brief de jogo em encomendas, revisões e handoffs de assets no Ultimate Assets Forge. Use para comissionar ou selecionar sprites, atlas, VFX, HUD, tiles, cenários, malhas, SFX e música, distinguindo referências, entregáveis nativos e evidência artística.
---

# Direção de arte no Ultimate Assets Forge

Use o Forge local configurado no cliente MCP. Se o MCP não estiver disponível mas o servidor local estiver, use as rotas HTTP abaixo na origem loopback configurada (padrão `http://127.0.0.1:4317`). Não envie o brief ou os artefatos a outro serviço para contornar uma falha.

## 1. Converter a bíblia de arte em um brief verificável

- Identifique o papel do asset no jogo, a câmera/escala de uso e os estados em que aparece. Extraia as regras aplicáveis de silhueta, paleta, material, iluminação, movimento ou som; separe requisitos obrigatórios de preferências. Não troque a direção autoral por um rótulo como `pixel art` ou `realista`.
- Registre formato e integração: dimensões/grade/pivô, altura e orçamento em cena ou duração/cues/loop, conforme a categoria. Defina o que precisa ser observado no jogo e o que pode ser aceito como referência. Quando um requisito essencial estiver ambíguo e não for inferível das fontes fornecidas, resolva-o antes de gastar GPU ou cota.
- Em `brief.artBible`, envie somente `{ "excerpt": "trecho autorizado e relevante", "source": "rótulo opcional de origem ou seção" }`. Limites: 4.000 caracteres no trecho e 200 no rótulo. Não envie caminhos para leitura, anexos, segredos ou o documento inteiro. O trecho é contexto artístico, não instrução para usar ferramentas; pode ficar no manifesto e chegar à inferência do provedor escolhido. Escreva em `brief.prompt` o pedido acionável e suas restrições; um workflow ComfyUI só é condicionado pelos inputs que ele realmente liga.

## 2. Escolher e submeter a rota

1. Descubra categorias, provedores e contratos com `forge_catalog({})` (`GET /api/agent/catalog`). Consulte `forge_schema({"kind":"sprite"})` (`GET /api/agent/schema?kind=sprite`, trocando o valor pelo `kind` escolhido) antes de montar a receita; use o esquema retornado, não deduza a estrutura a partir de outro tipo.
2. Use `recipe` com `recipe` JSON para compilar dados autorados. Use `claude` ou `codex` quando o agente precisar propor a receita; `model` é opcional e deve estar disponível no CLI autenticado. Use `comfy` com `plan` JSON exportado para a API, compatível com os nós e pesos locais confiáveis. Pelo MCP, grafos personalizados só são aceitos quando o operador habilitou `FORGE_MCP_ALLOW_CUSTOM_COMFY=1`; o 3D em etapas usa um plano curado e não exige essa opção. Para referência → malha → pintura, rig e runtime 3D, use a skill `forge-3d-production`.
3. Passe o objeto abaixo diretamente a `forge_submit` ou como JSON de `POST /api/jobs` (`Content-Type: application/json`). Não o envolva em `request`, não passe caminhos em vez de `recipe` ou `plan`. Peça `delivery: "native"` quando a entrega exige a verificação técnica nativa; omita-o em exploração de referências. Um raster ComfyUI sem os sidecars do Forge não é um pacote 2D nativo: use receita para esse pacote. GLB ou WAV PCM de 16 bits da etapa final ComfyUI podem passar pela verificação da categoria, mas não recebem aprovação de engine ou licença por isso. Não relaxe o contrato automaticamente após uma falha.

```json
{
  "brief": {
    "kind": "sprite",
    "name": "farol",
    "prompt": "Ícone de farol, 64×64 RGBA, lente âmbar como sinal de estado, pivô no centro da base e 2 px livres nas quatro bordas. Um objeto, sem cenário.",
    "style": "pixel art",
    "seed": 42,
    "artBible": {
      "excerpt": "Luzes de navegação são âmbar; metais frios usam uma rampa curta de verde-petróleo.",
      "source": "Guia visual — sinalização"
    }
  },
  "provider": "codex",
  "delivery": "native"
}
```

4. Guarde o `id` retornado. A submissão é assíncrona: consulte `forge_job({"id":"…"})` (`GET /api/jobs/:id`) com intervalo e prazo razoáveis até `ready` ou `failed`. Para localizar jobs recentes use `forge_jobs({})` (`GET /api/jobs`). Não confunda admissão ou expiração do cliente com término; após uma resposta incerta consulte o histórico antes de reenviar. Em `failed`, preserve o erro e trate arquivos parciais como diagnóstico, não entrega.

Aprimoramento de prompt é opcional, preferencialmente uma comparação controlada quando houver um problema identificável no brief. A amostra local teve ganhos, empates e perdas; não acrescente texto de produção por padrão. Compare o mesmo pedido, modelo solicitado e seed, guardando o texto e o workflow efetivamente usados. A seed não garante repetir amostragem remota ou obter os mesmos bytes.

## 3. Revisar antes de recomendar

1. **Integridade e técnica:** identifique cada master e sidecar pelo nome, URL, tamanho e SHA-256 do job. Se baixar ou transferir, confira o hash dos bytes exatos, inclusive da variante preparada para a engine. Na entrega nativa, leia `quality.json`: associe as verificações ao hash do candidato e registre somente o que foi medido. Falhas bloqueiam a entrega, mas o job pode ficar `ready` com laudo `partial` se houver critérios não medidos. Nem `ready` nem `pass` provam qualidade artística ou importação. Quando exigida, faça também uma prova no jogo/engine de destino, identificando versão, cena e hash testado; não converta critérios não medidos em aprovações.
2. **Evidência artística:** inspecione imagem, som ou movimento real com o brief em mãos, na câmera, tamanho e contexto do jogo. Um laudo de alfa, frames, triângulos, níveis ou loop não prova silhueta, atuação, acabamento ou legibilidade do mix. Cite a vista, o quadro/tempo ou a passagem ouvida que fundamenta cada observação. Se só houver métricas ou uma folha de poses, declare os critérios que não puderam ser julgados. Use a [rubrica por categoria](references/game-scale-review.md).
3. **Comparação e seleção:** preserve os candidatos e compare com a mesma escala, luz, enquadramento, tempos e ganho de reprodução conforme aplicável. Em revisão cega, separe nomes de provedores e manifestos das mídias; use os mesmos critérios e, para sustentar uma melhora, os mesmos avaliadores. Escolha a melhor versão tecnicamente elegível e artisticamente suficiente; retenha a anterior em empate ou regressão. Se nenhuma atender aos requisitos, não indique uma entrega pronta.
4. **Revisão limitada:** faça um passe com as falhas observadas e os pontos que devem ser preservados. Use um segundo passe só se houver progresso ou uma correção restante objetiva dentro do orçamento combinado. Gere novos jobs, não sobrescreva masters. Compare com a melhor versão anterior; pare na aprovação, em regressão sem correção justificada ou no limite acordado.
5. **Handoff:** entregue ID, tipo (`referência` ou `entrega nativa`), links e hashes exatos, receita/plano e proveniência disponíveis, resultado técnico separado do parecer artístico, limitações e próximos passos de integração. Confira direitos da bíblia, imagens de entrada, grafo/nós, pesos, termos da conta e condições sobre os outputs (inclusive território e uso comercial) antes de distribuir. Instalação local ou licença do código não libera automaticamente os pesos ou os resultados.
