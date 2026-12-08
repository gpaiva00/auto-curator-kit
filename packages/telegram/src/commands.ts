import type { Logger, StorePort } from "@auto-curator/contracts";
import type { InlineKeyboard, TelegramApi, Update } from "./api.js";

/** Single table: drives setMyCommands, /ajuda and dispatch. `name` is registered in the "/" menu; aliases only dispatch. */

export const BOT_COMMANDS = [
  { name: "add", aliases: [], args: "<link ou texto>", description: "Cria um item agora (colar só o link também funciona)" },
  { name: "pauta", aliases: ["assunto"], args: "<assunto>", description: "Monta a pauta de hoje com fontes datadas" },
  { name: "ler", aliases: ["scan"], args: "", description: "Roda as fontes agora" },
  { name: "pendentes", aliases: ["pending"], args: "", description: "O que espera a sua aprovação" },
  { name: "fila", aliases: ["queue"], args: "", description: "Tudo em andamento, agrupado por status" },
  { name: "agenda", aliases: ["schedule"], args: "", description: "O que está agendado no Buffer" },
  { name: "refazer", aliases: [], args: "<id> <instrução>", description: "Refaz o texto de um item antes de sair (sem fila de envio)" },
  { name: "furar", aliases: ["bump"], args: "<id>", description: "Põe um item na frente da fila" },
  { name: "desfurar", aliases: ["unbump"], args: "<id>", description: "Tira a prioridade de um item" },
  { name: "status", aliases: [], args: "", description: "Contagens, gasto de IA, limites e pausa" },
  { name: "pausar", aliases: ["pause"], args: "", description: "Pausa a geração de novos itens" },
  { name: "retomar", aliases: ["resume"], args: "", description: "Retoma a geração" },
  { name: "config", aliases: ["configs"], args: "", description: "Mostra as configurações que podem ser mudadas aqui" },
  { name: "definir", aliases: ["set"], args: "<chave> <valor>", description: "Muda uma configuração (ex.: /definir aprovacoes_dia 5)" },
  { name: "cancelar", aliases: ["cancel"], args: "", description: "Cancela a edição em andamento" },
  { name: "ajuda", aliases: ["help", "start"], args: "", description: "Lista os comandos" },
] as const;

export type CommandName = (typeof BOT_COMMANDS)[number]["name"];

export function resolveCommand(word: string): CommandName | undefined {
  const w = word.toLowerCase();
  return BOT_COMMANDS.find((c) => c.name === w || (c.aliases as readonly string[]).includes(w))?.name;
}

export const menuCommands = (custom?: Record<string, PluginCommand>) =>
  mergeCommands(custom).map((c) => ({ command: c.name, description: c.description }));

export interface CommandSpec {
  name: string;
  aliases: readonly string[];
  args: string;
  description: string;
}

/** One command registered by a project plugin. `handler` runs like a built-in: same chat, same authorization. */
export interface CommandContext {
  chatId: string;
  args: string;
  /** Original message (photo/document/caption) when the command came from a message. */
  message?: Update["message"];
  api: TelegramApi;
  store: StorePort;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  logger: Logger;
  reply(text: string): Promise<{ message_id: number }>;
  replyWithKeyboard(text: string, keyboard: InlineKeyboard): Promise<{ message_id: number }>;
}

export interface CallbackContext extends CommandContext {
  data: string;
  messageId?: number;
  /** Acknowledges the button (already called by the bot; kept for a custom toast). */
  answer(text?: string): Promise<void>;
  editKeyboard(keyboard: InlineKeyboard): Promise<void>;
}

export interface PlainTextContext extends CommandContext {
  text: string;
}

/** Project hook for a plain text reply (an edit awaiting input). Return true when it handled the message. */
export type PlainTextHandler = (ctx: PlainTextContext) => Promise<boolean>;

export interface PluginCommand {
  description: string;
  args?: string;
  aliases?: string[];
  /** callback_data prefix this command owns (e.g. "marca:"). */
  callbackPrefix?: string;
  handler(ctx: CommandContext): Promise<void>;
  onCallback?(ctx: CallbackContext): Promise<void>;
}

/** Built-in commands plus plugins; a plugin with the same `name` replaces the built-in entry in the menu and help. */
export function mergeCommands(custom: Record<string, PluginCommand> = {}): CommandSpec[] {
  const out: CommandSpec[] = BOT_COMMANDS.map((c) => ({ name: c.name, aliases: [...c.aliases], args: c.args, description: c.description }));
  for (const [name, c] of Object.entries(custom)) {
    const entry: CommandSpec = { name, aliases: [...(c.aliases ?? [])], args: c.args ?? "", description: c.description };
    const i = out.findIndex((x) => x.name === entry.name);
    if (i >= 0) out[i] = entry;
    else out.push(entry);
  }
  return out;
}
