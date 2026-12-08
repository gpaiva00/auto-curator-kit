import type { MediaHost, Publisher } from "@auto-curator/contracts";
import type { SourcePlugin } from "@auto-curator/sources";
import type { PlainTextHandler, PluginCommand } from "@auto-curator/telegram";

/** Pontos de extensão do projeto (seção 3). Sem registro global obrigatório. */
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
}
