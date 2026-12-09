# Changelog

Formato: [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/). Versões seguem SemVer; antes da 1.0, minor pode quebrar e patch não.

## [Não lançado]

### Adicionado

- **Comandos e texto de plugin.** `plugins.commands` registra comandos do projeto no menu, na `/ajuda` e no dispatch, com `callbackPrefix` para botões e `onCallback`; o handler recebe `chatId`, `args`, `api`, `store`, `env`, `dataDir` e a mensagem original. `plugins.plainText` recebe a mensagem de texto que não é comando. O nome segue o formato do Telegram (1 a 32 caracteres, minúsculas, dígitos e `_`, então `/v2` funciona), e o buildRuntime e o doctor recusam nome ou alias que colida com comando ou alias do kit, ou entre plugins (só o nome igual a um comando do kit substitui, de propósito). Exemplo mínimo em `packages/cli/src/plugins.ts`. O `callbackPrefix` é validado junto: precisa terminar em dois pontos, ter de 2 a 32 caracteres e usar só minúsculas, dígitos, `_` e `-` antes do `:`; prefixo repetido entre plugins também barra, porque um prefixo curto como `a` desviaria os botões do kit (`ato|id`).

- **`plugins.mediaOnly`.** Gancho opcional para foto ou documento enviado sem legenda: roda só quando a mensagem não tem texto nem legenda e responde `true` quando tratou ou `false` para cair na resposta padrão de não entendido. Foto ou documento com legenda continua pelo caminho de texto, então comando com imagem vai na legenda. Documentado nos pontos de extensão do README.

- **`/pauta <assunto>` (alias `/assunto`).** Consulta o Google News na janela configurada, resolve até 8 links, lê as páginas com o leitor do `/add`, deduplica por domínio/título e exige 2 fontes úteis. Uma chamada de LLM monta o dossiê; fato sem citação literal presente no texto e link válido é descartado. O item nasce com origin `pauta`, score 100 e extra `{kind, topic, windowDays, sources, facts, insufficient, generatedAt}` e segue o pipeline normal, sem publicar sozinho. Nova config `research` (`enabled=false`, `maxSources=4`, `windowDays=7`, `hl`, `gl`). Falha/timeout/429 em uma fonte não derruba o comando. O dossiê pede no máximo 5 fatos com citação literal de uma linha e até 200 caracteres; se o LLM falhar duas vezes (JSON inválido ou truncado), um plano B extrativo usa frases literais dos textos lidos (1 a 2 por fonte), marca `extra.degraded=true` e o Telegram avisa que a pauta saiu de trechos das fontes. Erros não expõem mensagem técnica crua.

- **Fila do Buffer e aviso de falha definitiva.** Antes do `createPost`, o publicador conta os posts `scheduled` do canal (uma leitura de `posts` por organização, com a consulta de organizações cacheada) e recusa sem criar quando a fila chega a 9 de 10, deixando 1 vaga para a esteira; o `LimitReachedError` do próprio Buffer continua tratado. Se a contagem falhar (HTTP 500, erro GraphQL, timeout ou resposta inesperada), cai para 0, avisa uma vez no log sem stack trace e segue para o `createPost`; 429 no próprio count não é engolido e respeita o retry-after. Falha definitiva (`PublishError` fatal ou recusa de validação) marca `failed` como antes e envia um aviso curto no Telegram uma única vez por publicação; erro ambíguo (rede, 5xx) não avisa. Em 429, o retry-after do header é respeitado (900 s sem header): o canal fica em espera, o item volta para `queued` e o `createPost` não se repete antes do horário.

- **Job periódico da retenção (K10c).** `retention` ganhou `dryRun` (padrão `true`) e `intervalMinutes` (padrão `360`). O agendador roda `runRetentionJob`, que consulta o status das publicações pendentes no Buffer (teto diário e retry-after de 429 respeitados) e calcula o plano de cada item. Em `dryRun` só registra o que faria e não grava estado de status nem notifica, mas soma a contagem diária de chamadas ao Buffer (consumo real). Com `enabled=true` e `dryRun=false` apaga arquivos locais e cópias de host, nunca registro do banco (item, publicação, kv ou `media_uploads`); arquivo que já não existe é contado à parte como ausente, não como apagado. Desligado, o job não chama `planRetention` nem apaga nada. O log de cada execução traz modo, itens (delete/wait/keep), arquivos que sairiam e páginas/pendentes do Buffer, sem ids, caminhos, chaves ou conteúdo.

- **Plano da retenção não apaga item com post por sair.** Item com qualquer publicação `queued` ou `failed` sem pacote manual enviado fica `keep`, mesmo que outra publicação já tenha saído. Publicação do Buffer sem estado conhecido (nunca consultada, teto diário atingido ou fallback por id sem resposta) vale `unknown` e segura o item. Sem pendência, as 24h contam da saída mais recente, usando o `sentAt` que a API do Buffer devolve (com `checkedAt` só como fallback), não da primeira. `hostMaxDays` não remove a cópia do host de item `queued` nem de `failed` sem pacote manual enviado; a cópia só sai depois que o post sai. A remoção local só apaga caminho dentro de `data/media/<item.id>`, comparando o caminho real (`realpath`) dos dois lados; symlink que resolve para dentro conta como dentro, e caminho inexistente é canonicalizado pelo ancestral existente. Fora disso, não apaga e registra aviso. Se algum caminho local do plano foi bloqueado, a cópia do item no host também é mantida por segurança e contada em `hostBlocked`, fora de `hostDeleted`.

- **`pipeline.firstScanTake`.** Inteiro positivo opcional (padrão `null`). Na primeira varredura bem-sucedida de cada fonte, o ingest aceita até esse número de itens; as seguintes usam `maxNewPerSource`. O estado fica no banco por fonte (`src:<nome>:scanned`) e só é gravado depois de um `fetch` bem-sucedido, mesmo com 0 itens; falha de fonte não grava. O `maxPerScan` da fonte continua sendo o teto absoluto.
- **Descartes do x-feed com motivo.** `RawItem` ganhou `skipReason` opcional. O `x-feed` devolve também os posts que o prefiltro descarta, com `skipReason` `x: <motivo>`; o ingest grava esses itens como `skipped` com `reason` `prefiltro: x: <motivo>`, conta em `filtered` e não os manda para a triagem. O dedupe roda antes, então varreduras repetidas não duplicam. É observabilidade: nenhuma decisão de curadoria muda.

Compatibilidade: os dois campos são opcionais. Perfis sem `firstScanTake` continuam com `maxNewPerSource` em todas as varreduras, e fontes que não devolvem `skipReason` mantêm o comportamento antigo. A mudança visível é o motivo novo em itens `skipped` vindos do `x-feed`.

- **Retenção de mídia (engine, K10a).** Config `retention` (`enabled=false`, `hostMaxDays=null`, `bufferStatusDailyCap=60`). Nova migração `media_uploads` grava o que subiu ao host; `Publisher.status?`/`statuses?` consultam o Buffer em lote (uma listagem por organização por ciclo de 2h, 1h após falha; cada página conta 1 requisição no teto diário) e `MediaHost.remove?` apaga a cópia (R2; imgBB não tem). `planRetention` calcula o que apagar e quando: descartado apaga local na hora; aprovado manual 24h após o último uso (queued/failed seguram); aprovado com Buffer só depois de sair do Buffer +24h; status desconhecido mantém e avisa após 72h. O `releaseDue`, quando falha, passa a mandar o pacote manual ao Telegram como o ✅ faz.

- **Contagem real e teto de páginas do lote de status.** `Publisher.statuses` recebe `maxCalls`/`maxPages` e devolve `{ statuses, calls, pages, pending, capped, pagesCapped }`; `calls` conta cada página de 100 posts e a consulta de organizações. O `bufferStatusDailyCap` vira orçamento de requisições e o ciclo gasta no máximo 3 páginas, parando antes de estourar a cota; o restante retoma no ciclo seguinte pelo cursor. O log do ciclo registra páginas e pendentes. A estimativa de pior caso passou a usar 3 páginas por ciclo. `statuses` ainda aceita devolver só o `Map`, contado como 1 chamada.

### Corrigido

- **Chrome de leitura sobe sempre oculto e minimizado.** O modo `window` agora inicia com `--no-startup-window`, sem URL de argumento, e o motor cria a primeira aba minimizada via CDP antes de qualquer navegação e confere `Browser.getWindowBounds`; janela maximizada passa por `normal` antes de `minimized` (o macOS ignora `minimized` direto) e todas as janelas são conferidas por duas passadas estáveis, o que pega janela que apareça no meio. Antes de abrir, o kit apaga só os dados de restauração de sessão do perfil (`Default/Sessions` e `Current/Last Session/Tabs`), nunca cookies, Login Data, histórico ou preferências; o login do X continua. Não há fallback de Automação/Acessibilidade: sem garantia de janela minimizada, o motor encerra a instância que abriu e a leitura devolve `NOT_AVAILABLE`, em vez de deixar uma janela visível. Porta já aberta e modo `headless` continuam como estavam.

## [0.3.0] - 2026-11-20

Asset `auto-curator-kit-0.3.0.tgz` · SHA-256 `f6e91165cfce53aa69bb26fd271d1d56277cc1134dc49bbc60f0bc0acc33c7c2`

### Adicionado

- **`maxChars` por destino.** `Destination.maxChars` (inteiro positivo, opcional) é o limite do texto final de cada destino: corpo, hashtags e crédito. Sem o campo, só o Threads por Buffer tem padrão (500), por compatibilidade com perfis antigos.
- **Contagem no cartão de aprovação.** Uma linha por destino com limite: `Threads: 487/500 ✅`, ou `Threads: 612/500 ⚠️ vai para envio manual a menos que você edite`. Aprovar continua liberado.
- **Aviso no `doctor`.** Destino com mídia ou Threads por Buffer sem `maxChars` aparece como aviso.

### Corrigido

- **Texto acima do limite do destino vai para envio manual, com a nota certa.** Antes, o Threads recusava o texto no publicador e o item ficava como falha. Agora a regra é genérica no motor, antes da fila e do teto diário: o destino sai como manual com a nota `texto de N caracteres passa do limite de M`. A constante fixa `THREADS_MAX_CHARS` saiu do publicador.

Compatibilidade: um perfil com `maxChars` não carrega no kit 0.2.3 (o schema de destino é estrito). Os outros perfis não mudam.

## [0.2.3] - 2026-11-20

### Corrigido

- **Teto de gasto tenta o fallback que couber.** Antes, quando o principal estourava o teto de gasto mensal, a chamada falhava inteira, mesmo com um fallback mais barato dentro do teto. Agora cada provider da cadeia entra só se o custo estimado dele (entrada estimada pelo tamanho do texto, mais saída no pior caso com o `maxTokens` do próprio provider, com o preço dele) couber no teto restante. Se o principal não couber, o primeiro fallback que couber é usado, com log de troca sem valores. Se nenhum couber, `BudgetExceededError` é lançado sem nenhuma requisição, como antes.

Não muda contrato: só fica mais permissivo. O erro de teto continua existindo, com o mesmo código, e só é lançado quando nenhum provider cabe.

## [0.2.2] - 2026-11-20

### Corrigido

- **Chave de provider na cadeia de fallback.** Um papel (`triage`, `curator`) é válido quando pelo menos um provider da cadeia tem chave. Antes, a carga e o `start` exigiam a chave do principal, e o bot não subia com a chave só de um fallback. Providers sem chave saem da cadeia ativa na carga, e o `LlmClient` nunca tenta um deles. Papel sem nenhuma chave continua falhando, com a lista das variáveis aceitas.
- **Uma regra só para a cadeia.** `resolveRoleChain` decide a cadeia ativa por papel, e o `doctor`, o `start`, o `eval` e o `LlmClient` usam essa mesma função.
- **Log na carga, sem valores:** `triage: ativo openrouter/<modelo>; pulados: groq (GROQ_API_KEY ausente)`.
- **Teto de gasto com o preço do modelo efetivamente chamado.** Coberto por teste: o gasto registrado no fallback usa o preço do fallback.

Não muda contrato: fica mais permissivo, e nenhum perfil válido deixa de carregar.

## [0.2.1] - 2026-11-19

### Corrigido

- **Curadoria não para no primeiro erro do curador.** Antes, uma falha de rede ou de provedor num item interrompia a curadoria do tick inteiro, e o próximo pontuado só era curado no ciclo seguinte. Agora a falha conta como tentativa do item e a curadoria segue; quando um item termina em skip ou falha, a vaga do teto diário (`dailyApprovalCap`) é liberada no mesmo ciclo. Só o teto de orçamento interrompe.
- **sharp 0.33.5 → 0.35.5** (dependência de execução do pacote de mídia): corrige CVEs de libvips e libheif do `npm audit` (severidade alta). Sem mudança de API.

### Alterado

- Dependência `sharp` em `^0.35.5`.

### Conhecido

- **Aviso de segurança alto no `zod` (2 avisos, GHSA-mrhx-c7xc-m3w5 e relacionados).** A correção publicada é a 4.6.6 ou posterior, que é uma major; este pacote continua em 3.25.x. Aceito pelo CTO e pelo dono: o `zod` valida só a configuração local do perfil, as respostas do LLM (limitadas por `maxTokens`) e os itens do scan local, sem entrada grande e não confiável vinda direto da internet. A migração para zod 4 está prevista para a 0.3.0 (K9).
- **Aviso moderado no `satori` (sem correção publicada), aceito.** O SVG é rasterizado localmente e não é servido a navegador; o texto passa por `sanitizeText`.
- **Regra para o futuro:** se o `zod` passar a validar entrada externa diretamente, essa entrada precisa de limite de tamanho antes do `safeParse`.

## [0.2.0] - 2026-11-18

### Quebra

- **`run` recebe opções, não posição.** Antes: `run(argv, env, io, profilesRoot)`. Agora: `run(argv, { env, io, profilesRoot, plugins })`.
  - Como migrar: `run(argv)` continua igual. Quem passava `env`, `io` ou `profilesRoot` troca por `run(argv, { env, io, profilesRoot })`.
- **`destinations[].publisher` é obrigatório, sem padrão.** O padrão `"manual"` saiu. O valor é um id: `"manual"` (copiar e colar pelo Telegram), `"buffer"`, ou um id de `plugins.publishers`. `"manual"` é reservado pelo kit: um plugin com esse id dá erro na carga.
  - Como migrar: adicione `"publisher": "manual"` (ou `"buffer"`) a cada destino do `profile.json`. Sem o campo, a carga recusa e sugere os dois ids.
- **Schemas estritos em `profile.json` e `models.json`.** Chave desconhecida é erro, com o caminho (`destinations[0].tipo`). O doctor lista todas as chaves de uma vez.
  - Como migrar: remova ou corrija cada chave indicada na mensagem. As opções de fonte (`sources[].url`, `query` etc.) já eram estritas.
- **Dados padrão em `<pasta do perfil>/data`.** Antes: `data/<id>` na raiz do kit. `CURADOR_DATA_DIR` continua como sobrescrita.
  - Como migrar: mova `data/<id>` para `<perfil>/data`, ou defina `CURADOR_DATA_DIR` com uma pasta fora do pacote. Com o kit instalado, o perfil é explícito (`--profile <caminho>` ou `CURADOR_PROFILE`); busca por id exige `PROFILES_DIR`.
- **Perfil ou dados dentro de `node_modules` são recusados** antes de criar o banco.
  - Como migrar: copie o perfil para uma pasta sua e aponte `--profile` para ela.
- **`style-guide.md` e `prompts/` são exigidos na carga.** Perfil sem eles não carrega, e a mensagem mostra o caminho.
  - Como migrar: crie `style-guide.md` no perfil e os prompts `triage.md` e `curator.md` (no perfil ou no template).
- **Piso do Node é 22.13.0** (ou 23.4.0+). Versões anteriores não têm `node:sqlite` sem flag.
  - Como migrar: atualize o Node. Bun não é suportado no consumidor.
- **`@types/node` é peer (`>=22`), não dependência.** Se o projeto não o tiver, o npm instala automaticamente.
- **Variáveis exigidas pelas partes ligadas viram erro na carga**, antes de qualquer rede: `BUFFER_API_KEY` para destino `buffer`; host de mídia (`IMGBB_API_KEY` ou `R2_*`) para destino `buffer` com mídia; chave do modelo primário de cada papel; `TELEGRAM_*` quando o Telegram está ligado.
  - Como migrar: defina as variáveis listadas na mensagem. Nenhum valor é exibido.

### Adicionado

- **Threads como destino do Buffer**, com o limite de 500 caracteres (o publicador recusa o post acima disso, sem chamar o Buffer). Sem comentário do LinkedIn; falha isolada por destino.
- **Testes de paridade com o linkedin-curador**: vídeo como asset no LinkedIn, idade máxima de item, triagem 0-1 para 0-100, duplicata no `/add`, e fallback do LLM em 429, 400 e chave ausente.
- **Plugins do projeto** em `run` e `buildRuntime`, sem registro global:
  - `plugins.sources`: tipos de fonte do projeto. Tipo repetido do kit é erro, a não ser com `override: true`.
  - `plugins.publishers`: mapa `id → Publisher`, ou função `(env, host) => mapa`.
  - `plugins.mediaHost`: substitui o host configurado pelo `.env`.
- **`kitProfileVersion`** no `profile.json`. Versão maior que a suportada é erro; menor gera aviso com o link da migração.
- **`ProfileBundle.warnings`**: avisos de carga que não impedem o uso.
- **Aviso na aprovação** quando um destino com mídia não tem host: o cartão do Telegram mostra a linha, além do doctor.
- **Binário `auto-curator`** (`dist/bin.js`).
- **Checagem de runtime** antes de carregar o motor: Bun e Node abaixo de 22.13 recebem mensagem em português e código 1.
- **`BuildOptions.llm`**: substitui o cliente de LLM (para testes, sem rede).

### Alterado

- Publicação usa o id do destino (`publishers[dest.publisher]`), não só `buffer`.
- `registerSource` está obsoleto; use `plugins.sources`. Continua funcionando.
- `kitProfileVersion` ausente conta como a versão atual, sem aviso.

### Corrigido

- A trava de escrita compara caminhos reais (symlinks resolvidos), inclusive para pastas que ainda não existem.
- A linha de falha do Buffer não repete o prefixo "Buffer:" ("o Buffer falhou (o Threads aceita...)").
