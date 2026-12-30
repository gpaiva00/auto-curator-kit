/**
 * Plugin de prévia dos Reels do piloto no Telegram, usando só os pontos de extensão do kit
 * (commands com callbackPrefix "reel:", sem tocar no núcleo). Nada é publicado: Aprovar só
 * marca o Reel como aprovado no reels.json e devolve o MP4 e a legenda; Descartar só marca.
 *
 * Manifesto: <pasta>/reels.json com uma lista de ReelPiloto. Caminhos de mp4 e legenda são
 * relativos à pasta quando não são absolutos.
 */
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const PREFIXO_REEL = "reel:";
export const MANIFESTO_REEL = "reels.json";

export interface ChecagemReel {
  ok: boolean;
  problemas: string[];
}

export type StatusReel = "pendente" | "aprovado" | "descartado";

export interface ReelPiloto {
  id: string;
  nivel: "a" | "b" | "c";
  gancho: string;
  manchete: string;
  credito: string;
  acrescenta: string;
  checagem: ChecagemReel;
  mp4: string;
  legenda?: string;
  status?: StatusReel;
  decididoEm?: string;
  [chave: string]: unknown;
}

/** Botão inline no formato que o Telegram e o kit esperam. */
export interface BotaoReel {
  text: string;
  callback_data?: string;
  url?: string;
}

/** Subconjunto de CommandContext que o plugin usa. */
export interface ContextoReel {
  chatId: string;
  args: string;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  api: {
    sendVideo(chatId: string, localPath: string, caption?: string, size?: { width?: number; height?: number }): Promise<{ message_id: number }>;
  };
  reply(text: string): Promise<{ message_id: number }>;
  replyWithKeyboard(text: string, keyboard: BotaoReel[][]): Promise<{ message_id: number }>;
}

export interface ContextoCallbackReel extends ContextoReel {
  data: string;
  messageId?: number;
  editKeyboard(keyboard: BotaoReel[][]): Promise<void>;
}

export interface OpcoesReel {
  /** Pasta com reels.json, MP4 e legenda. Sem isto, usa <dataDir>/reels-piloto. */
  pasta?: string;
}

const chatsPermitidos = (env: NodeJS.ProcessEnv): string[] => {
  const raw = env.TELEGRAM_ALLOWED_CHAT_IDS?.trim() || env.TELEGRAM_ALLOWED_CHAT_ID?.trim() || "";
  return raw.split(/[,\s;]+/).map((x) => x.trim()).filter(Boolean);
};

const chatAutorizado = (ctx: { chatId: string; env: NodeJS.ProcessEnv }): boolean =>
  chatsPermitidos(ctx.env).includes(String(ctx.chatId));

const erroTexto = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function pastaDosReels(ctx: { dataDir: string }, opcoes: OpcoesReel = {}): string {
  return opcoes.pasta ? path.resolve(opcoes.pasta) : path.join(ctx.dataDir || ".", "reels-piloto");
}

function checagemDe(r: ReelPiloto): ChecagemReel {
  const c = r.checagem;
  if (c && typeof c.ok === "boolean") {
    return { ok: c.ok, problemas: Array.isArray(c.problemas) ? c.problemas.map(String) : [] };
  }
  return { ok: false, problemas: ["checagem do gancho ausente no manifesto"] };
}

export function textoDoReel(r: ReelPiloto): string {
  const c = checagemDe(r);
  return [
    `REEL · ${r.id}`,
    `Nível da mídia: ${r.nivel}`,
    `Gancho: ${r.gancho}`,
    `Manchete: ${r.manchete}`,
    `Crédito: ${r.credito}`,
    `O que este Reel acrescenta: ${r.acrescenta}`,
    c.ok ? "Checagem do gancho: ok" : `Checagem do gancho: falhou\n- ${c.problemas.join("\n- ")}`,
  ].join("\n");
}

export function tecladoDoReel(id: string): BotaoReel[][] {
  return [[
    { text: "Aprovar", callback_data: `${PREFIXO_REEL}a:${id}` },
    { text: "Descartar", callback_data: `${PREFIXO_REEL}d:${id}` },
  ]];
}

/** Resolve mp4/legenda só dentro da pasta do manifesto; recusa caminho absoluto e '..'. */
export function caminhoNaPasta(pasta: string, relativo: string): string {
  const base = path.resolve(pasta);
  const alvo = path.resolve(base, relativo);
  const rel = path.relative(base, alvo);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`caminho fora da pasta dos Reels: ${relativo}`);
  }
  return alvo;
}

async function lerManifesto(pasta: string): Promise<ReelPiloto[]> {
  const bruto = await readFile(path.join(pasta, MANIFESTO_REEL), "utf8");
  const dados: unknown = JSON.parse(bruto);
  if (!Array.isArray(dados)) throw new Error(`${MANIFESTO_REEL} precisa ser uma lista de Reels`);
  return dados as ReelPiloto[];
}

async function gravarManifesto(pasta: string, reels: ReelPiloto[]): Promise<void> {
  const alvo = path.join(pasta, MANIFESTO_REEL);
  const temporario = `${alvo}.tmp`;
  await writeFile(temporario, `${JSON.stringify(reels, null, 2)}\n`, "utf8");
  await rename(temporario, alvo);
}

const rotuloStatus = (status: StatusReel): string => (status === "aprovado" ? "aprovado" : "descartado");

/** Devolve os pontos de extensão do plugin de Reels. */
export function pluginsDoReel(opcoes: OpcoesReel = {}) {
  return {
    commands: {
      reel: {
        description: "Prévia dos Reels do piloto",
        args: "[id]",
        callbackPrefix: PREFIXO_REEL,
        handler: async (ctx: ContextoReel): Promise<void> => {
          if (!chatAutorizado(ctx)) return;
          const pasta = pastaDosReels(ctx, opcoes);
          let reels: ReelPiloto[];
          try {
            reels = await lerManifesto(pasta);
          } catch (e) {
            return void (await ctx.reply(`Não consegui ler ${path.join(pasta, MANIFESTO_REEL)}: ${erroTexto(e)}`));
          }
          const filtro = ctx.args.trim();
          const alvo = reels.filter((r) => (r.status ?? "pendente") === "pendente" && (!filtro || r.id === filtro || r.id.includes(filtro)));
          if (alvo.length === 0) {
            return void (await ctx.reply(filtro ? `Nenhum Reel pendente com "${filtro}".` : "Nenhum Reel pendente no piloto."));
          }
          let enviados = 0;
          for (const r of alvo) {
            const checagem = checagemDe(r);
            if (!checagem.ok) {
              await ctx.reply(`REEL ${r.id} voltou para reescrita: a checagem do gancho falhou.\n- ${checagem.problemas.join("\n- ")}`);
              continue;
            }
            let mp4: string;
            try {
              mp4 = caminhoNaPasta(pasta, String(r.mp4));
            } catch (e) {
              await ctx.reply(`REEL ${r.id}: ${erroTexto(e)}`);
              continue;
            }
            if (!existsSync(mp4)) {
              await ctx.reply(`REEL ${r.id}: MP4 não encontrado em ${mp4}`);
              continue;
            }
            await ctx.api.sendVideo(ctx.chatId, mp4, "REEL", { width: 1080, height: 1920 });
            await ctx.replyWithKeyboard(textoDoReel(r), tecladoDoReel(r.id));
            enviados++;
          }
          if (enviados === 0) await ctx.reply("Nenhuma prévia foi enviada.");
        },
        onCallback: async (ctx: ContextoCallbackReel): Promise<void> => {
          // O bot já ignora chat não autorizado; a checagem aqui é defesa extra.
          if (!chatAutorizado(ctx)) return;
          const m = /^reel:([ad]):(.+)$/.exec(ctx.data);
          if (!m) return void (await ctx.reply("Botão inválido."));
          const acao = m[1] as "a" | "d";
          const id = m[2]!;
          const pasta = pastaDosReels(ctx, opcoes);
          let reels: ReelPiloto[];
          try {
            reels = await lerManifesto(pasta);
          } catch (e) {
            return void (await ctx.reply(`Não consegui ler ${path.join(pasta, MANIFESTO_REEL)}: ${erroTexto(e)}`));
          }
          const r = reels.find((x) => x.id === id);
          if (!r) return void (await ctx.reply(`REEL ${id} não encontrado.`));
          const status = r.status ?? "pendente";
          if (status !== "pendente") {
            await ctx.editKeyboard([]);
            return void (await ctx.reply(`REEL ${id} já foi ${rotuloStatus(status)}.`));
          }
          let mp4: string;
          let legendaCaminho: string | undefined;
          try {
            mp4 = caminhoNaPasta(pasta, String(r.mp4));
            if (r.legenda) legendaCaminho = caminhoNaPasta(pasta, String(r.legenda));
          } catch (e) {
            return void (await ctx.reply(`REEL ${id}: ${erroTexto(e)}`));
          }
          r.status = acao === "a" ? "aprovado" : "descartado";
          r.decididoEm = new Date().toISOString();
          try {
            await gravarManifesto(pasta, reels);
          } catch (e) {
            return void (await ctx.reply(`Não consegui salvar ${path.join(pasta, MANIFESTO_REEL)}: ${erroTexto(e)}`));
          }
          await ctx.editKeyboard([]);
          if (acao === "d") return void (await ctx.reply(`REEL ${id} descartado. Nada foi publicado.`));
          let legenda = "";
          if (legendaCaminho) {
            try {
              legenda = (await readFile(legendaCaminho, "utf8")).trim();
            } catch {
              // legenda é opcional na prévia
            }
          }
          const linhas = [`REEL ${id} aprovado. Nada foi publicado.`, `JSON: ${path.join(pasta, MANIFESTO_REEL)}`, `MP4: ${mp4}`];
          if (legenda) linhas.push(`Legenda:\n${legenda}`);
          await ctx.reply(linhas.join("\n"));
        },
      },
    },
  };
}
