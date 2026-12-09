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

/**
 * Foto ou documento enviado sem legenda. O kit não entrega essa mensagem a nenhum comando
 * (não há texto para casar com "/comando"), então um plugin que aceita mídia declara aqui
 * como avisar o usuário. Retorne true quando tratou a mensagem.
 */
export type MediaHandler = (ctx: CommandContext) => Promise<boolean>;

/** Project hook for a plain text reply (an edit awaiting input). Return true when it handled the message. */
export type PlainTextHandler = (ctx: PlainTextContext) => Promise<boolean>;

export interface PluginCommand {
  description: string;
  args?: string;
  aliases?: string[];
  /** callback_data prefix this command owns (e.g. "proj:"). */
  callbackPrefix?: string;
  handler(ctx: CommandContext): Promise<void>;
  onCallback?(ctx: CallbackContext): Promise<void>;
}

/** A Telegram command word: 1-32 chars, lowercase letters, digits and underscore (the rule of setMyCommands). */
export const COMMAND_WORD = /^[a-z0-9_]{1,32}$/;

/**
 * Prefixo de callback de plugin: 2 a 32 caracteres, termina em ":" e só usa minúsculas,
 * dígitos, "_" e "-" antes dos dois pontos. O ":" é o que separa o callback do plugin dos
 * botões do kit, que usam ato|id (a, r, rj, b, eb, eh, rg, p, ca).
 */
export const CALLBACK_PREFIX = /^[a-z0-9_-]{1,31}:$/;

/**
 * Recusa, antes do bot subir, o que quebraria o menu, a ajuda ou o dispatch:
 * nome de comando fora do formato do Telegram, e nome ou alias de plugin que colide com
 * um nome ou alias do kit ou com outro plugin. Um nome de plugin igual a um comando do kit
 * é override explícito (menu, ajuda e dispatch passam a mostrar o plugin) e continua válido.
 */
export function validatePluginCommands(custom: Record<string, PluginCommand> = {}): string[] {
  const errors: string[] = [];
  // palavra do kit -> descrição para a mensagem de erro
  const kit = new Map<string, string>();
  for (const c of BOT_COMMANDS) {
    kit.set(c.name, `o comando /${c.name}`);
    for (const a of c.aliases) kit.set(a, `o alias /${a} do comando /${c.name}`);
  }
  // palavra de plugin já usada -> dono para a mensagem de erro
  const used = new Map<string, string>();
  // prefixo de callback já usado -> dono para a mensagem de erro
  const prefixes = new Map<string, string>();

  for (const [name, cmd] of Object.entries(custom)) {
    if (!COMMAND_WORD.test(name)) {
      errors.push(`plugins.commands: o nome "${name}" é inválido (use de 1 a 32 caracteres: minúsculas, dígitos e _).`);
    }
    if (cmd.callbackPrefix !== undefined) {
      const prefix = String(cmd.callbackPrefix);
      if (!CALLBACK_PREFIX.test(prefix)) {
        errors.push(`plugins.commands: o callbackPrefix "${prefix}" do comando "${name}" é inválido (precisa terminar em dois pontos: de 2 a 32 caracteres, minúsculas, dígitos, _ e - antes do ":").`);
      } else {
        const owner = prefixes.get(prefix);
        if (owner) errors.push(`plugins.commands: o callbackPrefix "${prefix}" do comando "${name}" colide com o callbackPrefix do comando "${owner}"; escolha outro prefixo.`);
        else prefixes.set(prefix, name);
      }
    }
    const aliases = cmd.aliases ?? [];
    for (const alias of aliases) {
      if (!COMMAND_WORD.test(alias)) {
        errors.push(`plugins.commands: o alias "${alias}" do comando "${name}" é inválido (use de 1 a 32 caracteres: minúsculas, dígitos e _).`);
      }
    }
    const words: [string, string][] = [["nome", name], ...aliases.filter((a) => a !== name).map((a): [string, string] => ["alias", a])];
    for (const [kind, word] of words) {
      const w = word.toLowerCase();
      const label = kind === "nome" ? `o nome "${name}"` : `o alias "${word}" do comando "${name}"`;
      // Um nome de plugin igual ao nome de um comando do kit é override explícito; qualquer outra colisão é erro.
      const kitHit = kit.get(w);
      const override = kind === "nome" && w === name.toLowerCase() && kitHit === `o comando /${w}`;
      if (kitHit && !override) {
        errors.push(`plugins.commands: ${label} colide com ${kitHit}; escolha outro ${kind}.`);
        continue;
      }
      const owner = used.get(w);
      if (owner) {
        errors.push(`plugins.commands: ${label} colide com ${owner}; escolha outro ${kind}.`);
        continue;
      }
      used.set(w, label);
    }
  }
  return errors;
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
