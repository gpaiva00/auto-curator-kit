import type { MediaHost, Publisher } from "@auto-curator/contracts";
import type { SourcePlugin } from "@auto-curator/sources";
import type { MediaHandler, PlainTextHandler, PluginCommand } from "@auto-curator/telegram";

/**
 * Pontos de extensão do projeto (seção 3). Sem registro global obrigatório.
 *
 * Exemplo mínimo, sem nada do kit e sem dado real:
 * ```ts
 * const plugins: KitPlugins = {
 *   commands: {
 *     proj: {
 *       description: "Lista os itens do projeto",
 *       callbackPrefix: "proj:",
 *       handler: async (ctx) => { await ctx.reply(`itens: ${ctx.args || "todos"}`); },
 *       onCallback: async (ctx) => { await ctx.reply(`toque: ${ctx.data}`); },
 *     },
 *   },
 *   plainText: async (ctx) => {
 *     if (!ctx.text.startsWith("obs:")) return false;
 *     await ctx.reply(`anotado: ${ctx.text.slice(4)}`);
 *     return true;
 *   },
 * };
 * ```
 * `commands` entra no menu, na /ajuda e no dispatch. Nome ou alias não podem colidir com o kit
 * nem entre plugins (erro no buildRuntime e no doctor); só um nome igual a um comando do kit
 * substitui o comando, de propósito. Nomes seguem o formato do Telegram: 1 a 32 caracteres,
 * minúsculas, dígitos e `_`. `plainText` recebe a mensagem de texto que não é comando.
 */
export interface KitPlugins {
  /** type -> fábrica de Source (ou { factory, override: true } para substituir um tipo do kit). */
  sources?: Record<string, SourcePlugin>;
  /** id -> Publisher, ou função (env, host) que devolve esse mapa. Sem isto, vale o Buffer pelo .env. */
  publishers?: Record<string, Publisher> | ((env: NodeJS.ProcessEnv, host: MediaHost | undefined) => Record<string, Publisher>);
  /** Substitui createMediaHostFromEnv. */
  mediaHost?: MediaHost | ((env: NodeJS.ProcessEnv) => MediaHost | undefined);
  /** name -> comando do projeto. Um nome igual ao de um comando do kit o substitui no menu, na ajuda e no dispatch. */
  commands?: Record<string, PluginCommand>;
  /** Handler for a plain text reply (e.g. the new text of an edit awaiting input). */
  plainText?: PlainTextHandler;
  /** Handler for a photo/document sent without a caption; return true when it replied. */
  mediaOnly?: MediaHandler;
}
