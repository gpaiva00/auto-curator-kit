# Spike K2: kit como dependência git

Data: 2026-11-18. Branch: `spike/git-dependency`, a partir de `chore/baseline` @ `08e05ee7d9d1f1be10d533a6afc8926752d75d97`.
Descartável: nada foi feito na branch `chore/baseline`; sem push, merge, tag ou deploy.

## Resultado em uma linha

A suspeita da seção 1.1 se confirma: o kit como está **não instala** como dependência git. O protótipo de pacote único (B) **instala, importa e roda o `doctor`**, mas exige duas correções antes da K3: resolver a raiz pelo pacote, não por `../../..`, e gerar `.d.ts` sem imports `@auto-curator/*`.

## Ferramentas

- **bun 1.3.13**: não instalou nenhuma dependência `git+file://`, nem o kit nem um repositório mínimo de um arquivo. Erro: `no commit matching "..." found ... (but repository exists)`. Testado com commit completo, nome de branch e sem fragmento. Isso é um problema do bun neste ambiente, separado do kit. Por isso A e B foram instalados com **npm 11.12.1**.
- **npm 11.12.1**: instala `git+file://` normalmente (repositório mínimo verificado).

## Caso A: kit como está

- **Install: falhou.** `npm install git+file:///…/auto-curator-kit#08e05ee7…` retorna `EUNSUPPORTEDPROTOCOL: Unsupported URL Type "workspace:": workspace:*`. Causa: os pacotes internos usam `workspace:*`, que o npm não resolve fora do monorepo.
- **Import:** não testado; sem instalação não há o que importar.
- **Typecheck e doctor:** não testados, pelo mesmo motivo.

## Caso B: protótipo de pacote único (só no spike)

Feito numa cópia clonada do kit em `$TMPDIR`, sem alterar a branch do kit. Protótipo: `bun build` do `packages/cli/src/index.ts` em um `dist/index.js` com os pacotes internos embutidos e seis dependências externas (`zod`, `satori`, `sharp`, `playwright-core`, `@resvg/resvg-js`, `@fontsource/inter`); `.d.ts` via tsc; `package.json` sem `private` e sem `workspaces`, com `exports` para `dist/`.

- **Install: funcionou** (npm). `npm audit` avisou sobre vulnerabilidades; não foram analisadas.
- **Import: funcionou.** `run` e `buildRuntime` são funções; o módulo exporta 20 símbolos.
- **Typecheck do consumidor:**
  - Com `skipLibCheck: false`: 8 erros, todos `Cannot find module '@auto-curator/contracts' | engine | telegram` dentro dos `.d.ts` do pacote. Sem `@types/node` no consumidor, aparecem também erros `Cannot find namespace 'NodeJS'`.
  - Com `skipLibCheck: true`: passa (exit 0). O código do consumidor que importa `run` e `buildRuntime` compila.
- **Doctor** (`run(["doctor","--profile","astronomia"], env, undefined, profilesDir)`):
  - Com env vazio: falha logo no primeiro check. Erro: `Template "news-card" não encontrado em <consumidor>/templates/news-card`. Causa: `REPO_ROOT = resolve(dirname(import.meta.url), "..", "..", "..")` (`packages/engine/src/config.ts:15`). No `dist/index.js`, `../../..` aponta para a raiz do projeto consumidor, não para o pacote.
  - Com `TEMPLATES_DIR` apontando para o `templates/` instalado: o doctor roda até o fim. Resultado: 6 problemas, todos de variável de ambiente (`GROQ/DEEPSEEK/GEMINI/OPENROUTER_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_CHAT_IDS`, `BUFFER_API_KEY`, `IMGBB_API_KEY` ou `R2_*`). O resto passou: profile, models, prompts, style-guide, fontes RSS e Google News, ffmpeg, yt-dlp, pasta de dados. Nenhum `.env` foi lido nem criado; o perfil `astronomia` só tem `.env.example`, e o env passado foi vazio.

## Recomendação

**Confirmada, com dois ajustes para a K3:**

1. Pacote único com `dist/` é o caminho certo. O caso A falha no install e o caso B instala e roda.
2. `REPO_ROOT` precisa virar `KIT_ROOT`, resolvido pelo `package.json` do pacote e não por `../../..`. Hoje o pacote instalado procura template, perfil e script na raiz do consumidor. Mesmo ajuste para `DEFAULT_READER_SCRIPT` (`../../../../scripts/chrome-reader.sh`) no bundle.
3. Os `.d.ts` não podem importar `@auto-curator/*`. Ou o build embute os tipos internos, ou o pacote declara tudo em um `.d.ts` próprio. Sem isso, o consumidor precisa de `skipLibCheck`.

**Pergunta aberta:** o consumidor usa bun ou npm? Com bun 1.3.13 neste ambiente, nem um repositório mínimo instala por `git+file://`. Antes de escolher a forma de consumo da tag, é preciso testar bun com `github:` ou com outra versão.

## Não verificado

- Install de A depois de remover `workspace:*`. Não foi tentado, porque a remoção mudaria o kit.
- Bun com `github:` ou `git+https://`. Não testado; só `git+file` foi testado.
- Doctor com as variáveis preenchidas. Fora de escopo, e não há `.env` a usar.
- Testes do kit (`bun run test`) e o typecheck do próprio kit nesta branch. Esta branch só adiciona este documento; nenhum código foi alterado.
- O protótipo (B) ficou fora do kit: a cópia em `$TMPDIR` foi apagada ao final do spike.
