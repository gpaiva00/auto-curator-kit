# Backlog

## Mídia hospedada para o Buffer: pré-configurada e clara na UI

**Origem:** o perfil do LinkedIn precisou de Cloudflare R2 configurado à mão. Quando o post tem mídia, o kit sobe o arquivo, obtém uma URL pública e a passa para a API do Buffer.

**Problema:** essa configuração é manual, não aparece na UI e não há orientação de qual provedor usar.

**Pedido:**
- Na UI (`bun run ui`), uma seção "Hospedagem de mídia" mostra o provedor ativo, o estado (configurado ou não) e um teste de upload.
- Provedores suportados, escolhidos por variável ou pela UI: Cloudflare R2 (já existe), imgBB (já existe), Vercel Blob (novo), AWS S3 (novo, aceita bucket com URL pública).
- Cada provedor tem um passo a passo curto e as variáveis necessárias, com os nomes já presentes no `.env.example`.
- Sem provedor configurado, o kit avisa antes de aprovar um post com mídia, em vez de descartar a mídia em silêncio.

**Onde no código:** `packages/publishers/src/media-hosts.ts` (interface `MediaHost` em `packages/contracts/src/ports.ts`).

**Estado:** não iniciado.

## Reels: perda de escrita no reels.json com edições concorrentes

**Origem:** revisão de segurança do commit 8c0b062 (achado 3, LOW).

**Problema:** o plugin do Telegram lê o `reels.json`, altera o status de um Reel e grava num `.tmp` de nome fixo. Duas edições simultâneas (Aprovar e Descartar em Reels diferentes) podem perder uma das gravações.

**Pedido:**
- Serializar as escritas do `reels.json` (fila por pasta ou lock de arquivo).
- Usar nome único de `.tmp` por escrita para evitar corrida no rename.
- Cobrir com teste de duas edições concorrentes.

**Onde no código:** `packages/media/pilot/telegram-reel.ts` (`lerManifesto`, `gravarManifesto`).

**Estado:** não iniciado.

## Kit: reserva de prefixo de callback entre plugins

**Origem:** revisão de segurança do commit 8c0b062 (achado 4, LOW).

**Problema:** o roteamento de callback usa `startsWith` e fica com o primeiro plugin que casa. Um prefixo futuro como `reel:extra:` cairia no plugin dono de `reel:`, não no dono do prefixo mais longo.

**Pedido:**
- Validar na carga que nenhum `callbackPrefix` é prefixo de outro, ou escolher o match mais longo.
- Cobrir com teste de prefixos sobrepostos.

**Onde no código:** `packages/telegram/src/bot.ts` (`pluginCallbackFor`) e `packages/telegram/src/commands.ts` (`validatePluginCommands`).

**Estado:** não iniciado.
