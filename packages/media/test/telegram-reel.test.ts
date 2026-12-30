import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { item, setup } from "../../telegram/test/helpers.js";
import { pluginsDoReel, type ContextoReel, type ReelPiloto } from "../pilot/telegram-reel.js";

const ID = "reel-teste-1";

const reel = (over: Partial<ReelPiloto> = {}): ReelPiloto => ({
  id: ID,
  nivel: "a",
  gancho: "NOVO",
  manchete: "Agente pode dirigir seu desktop pelo navegador",
  credito: "Fonte: publicação de @lahfir no X",
  acrescenta: "Em linguagem simples: um programa de IA pode mexer no seu computador à distância.",
  checagem: { ok: true, problemas: [] },
  mp4: `${ID}.mp4`,
  legenda: `legenda-${ID}.txt`,
  status: "pendente",
  ...over,
});

let pasta: string;

const gravar = (reels: ReelPiloto[]) => writeFileSync(join(pasta, "reels.json"), JSON.stringify(reels, null, 2));
const ler = (): ReelPiloto[] => JSON.parse(readFileSync(join(pasta, "reels.json"), "utf8")) as ReelPiloto[];

beforeEach(() => {
  pasta = mkdtempSync(join(tmpdir(), "reel-bot-"));
  writeFileSync(join(pasta, `${ID}.mp4`), "mp4");
  writeFileSync(join(pasta, `legenda-${ID}.txt`), "Legenda de teste com crédito.");
  gravar([reel()]);
});

afterEach(() => {
  rmSync(pasta, { recursive: true, force: true });
});

const bot = (commands = pluginsDoReel({ pasta }).commands) =>
  setup({ commands, env: { TELEGRAM_ALLOWED_CHAT_IDS: "1" }, dataDir: pasta });

describe("plugin de Reels no bot do kit", () => {
  it("/reel envia o MP4 e a prévia com REEL no topo, os campos e os dois botões", async () => {
    const t = bot();
    await t.text("/reel");

    const videos = t.net.of("sendVideo");
    expect(videos).toHaveLength(1);
    expect(videos[0]!.form!.get("caption")).toBe("REEL");
    expect(String(videos[0]!.form!.get("chat_id"))).toBe("1");

    const cartao = t.net.of("sendMessage").at(-1)!;
    const texto = cartao.body.text as string;
    expect(texto.split("\n")[0]).toBe(`REEL · ${ID}`);
    expect(texto).toContain("Nível da mídia: a");
    expect(texto).toContain("Gancho: NOVO");
    expect(texto).toContain("Manchete: Agente pode dirigir seu desktop pelo navegador");
    expect(texto).toContain("Crédito: Fonte: publicação de @lahfir no X");
    expect(texto).toContain("O que este Reel acrescenta: Em linguagem simples");
    expect(texto).toContain("Checagem do gancho: ok");

    const teclado = cartao.body.reply_markup.inline_keyboard as { text: string; callback_data: string }[][];
    expect(teclado.flat().map((b) => b.text)).toEqual(["Aprovar", "Descartar"]);
    expect(teclado.flat().map((b) => b.callback_data)).toEqual([`reel:a:${ID}`, `reel:d:${ID}`]);
  });

  it("Aprovar marca aprovado no JSON, tira os botões e devolve MP4 e legenda sem publicar", async () => {
    const t = bot();
    await t.press(`reel:a:${ID}`);

    const json = ler();
    expect(json[0]!.status).toBe("aprovado");
    expect(typeof json[0]!.decididoEm).toBe("string");
    expect(t.net.of("editMessageReplyMarkup")).toHaveLength(1);
    expect(t.net.of("editMessageReplyMarkup")[0]!.body.reply_markup.inline_keyboard).toEqual([]);
    const respostas = t.net.of("sendMessage").map((c) => c.body.text as string);
    expect(respostas.some((s) => s.includes("aprovado") && s.includes("Nada foi publicado"))).toBe(true);
    expect(respostas.some((s) => s.includes(`MP4: ${join(pasta, `${ID}.mp4`)}`))).toBe(true);
    expect(respostas.some((s) => s.includes("Legenda de teste com crédito."))).toBe(true);
    expect(t.actions.log).toEqual([]);
    expect(t.store.list("approved")).toHaveLength(0);

    // Segundo toque não muda o status nem reenvia arquivos.
    await t.press(`reel:a:${ID}`);
    expect(ler()[0]!.status).toBe("aprovado");
    expect(t.sent().some((s) => s.includes("já foi aprovado"))).toBe(true);
  });

  it("Descartar marca descartado no JSON e tira os botões", async () => {
    const t = bot();
    await t.press(`reel:d:${ID}`);

    const json = ler();
    expect(json[0]!.status).toBe("descartado");
    expect(typeof json[0]!.decididoEm).toBe("string");
    expect(t.net.of("editMessageReplyMarkup")).toHaveLength(1);
    expect(t.sent().some((s) => s.includes("descartado") && s.includes("Nada foi publicado"))).toBe(true);
    expect(t.actions.log).toEqual([]);

    await t.text("/reel");
    expect(t.net.of("sendVideo")).toHaveLength(0);
    expect(t.sent().at(-1)).toBe("Nenhum Reel pendente no piloto.");
  });

  it("roteia reel: para o plugin de Reels sem cair nos outros plugins nem nos botões do kit", async () => {
    const vistos: string[] = [];
    const outro = {
      description: "Outro plugin",
      callbackPrefix: "marca:",
      handler: async () => {},
      onCallback: async (ctx: { data: string; reply: (t: string) => Promise<unknown> }) => {
        vistos.push(ctx.data);
        await ctx.reply(`outro:${ctx.data}`);
      },
    };
    const t = setup({ commands: { ...pluginsDoReel({ pasta }).commands, outro }, env: { TELEGRAM_ALLOWED_CHAT_IDS: "1" }, dataDir: pasta });
    t.store.add(item({ id: "p_ab12", status: "pending_approval" }));

    await t.press(`reel:a:${ID}`);
    expect(vistos).toEqual([]);
    expect(ler()[0]!.status).toBe("aprovado");
    expect(t.store.get("p_ab12")!.status).toBe("pending_approval");
    expect(t.actions.log).toEqual([]);

    await t.press("marca:a:x1");
    expect(vistos).toEqual(["marca:a:x1"]);
    expect(t.sent().at(-1)).toBe("outro:marca:a:x1");

    // O callback "a|id" do kit continua funcionando para o item do curador.
    await t.press("a|p_ab12");
    expect(t.actions.log).toContain("approve:p_ab12");
  });

  it("ignora texto e callback de chat não autorizado", async () => {
    const t = bot();
    await t.text("/reel", 999);
    await t.press(`reel:a:${ID}`, 999);
    await t.press(`reel:d:${ID}`, 999);
    expect(t.net.calls).toHaveLength(0);
    expect(ler()[0]!.status).toBe("pendente");
  });

  it("defesa do plugin: handler e callback ignoram chat não autorizado sem responder", async () => {
    const plugin = pluginsDoReel({ pasta }).commands.reel;
    const respostas: string[] = [];
    const ctx: ContextoReel = {
      chatId: "999",
      args: "",
      env: { TELEGRAM_ALLOWED_CHAT_IDS: "1" },
      dataDir: pasta,
      api: {
        sendVideo: async () => {
          throw new Error("não deveria enviar vídeo");
        },
      },
      reply: async (texto: string) => {
        respostas.push(texto);
        return { message_id: 1 };
      },
      replyWithKeyboard: async (_texto: string) => {
        respostas.push("cartão");
        return { message_id: 1 };
      },
    };
    await plugin.handler(ctx);
    let editou = false;
    await plugin.onCallback!({
      ...ctx,
      data: `reel:a:${ID}`,
      editKeyboard: async () => {
        editou = true;
      },
    });
    expect(respostas).toEqual([]);
    expect(editou).toBe(false);
    expect(ler()[0]!.status).toBe("pendente");
  });

  it("recusa mp4 com caminho absoluto ou com '..' fora da pasta dos Reels", async () => {
    for (const mp4 of ["/etc/hosts", "../fora.mp4"]) {
      gravar([reel({ mp4 })]);
      const t = bot();
      await t.text("/reel");
      expect(t.net.of("sendVideo")).toHaveLength(0);
      expect(t.sent().some((s) => s.includes("caminho fora da pasta dos Reels"))).toBe(true);
    }
  });

  it("recusa legenda com caminho absoluto ou com '..' e não aprova", async () => {
    for (const legenda of ["/etc/hosts", "../segredo.txt"]) {
      gravar([reel({ legenda })]);
      const t = bot();
      await t.press(`reel:a:${ID}`);
      expect(ler()[0]!.status).toBe("pendente");
      expect(t.sent().some((s) => s.includes("caminho fora da pasta dos Reels"))).toBe(true);
      expect(t.sent().some((s) => s.includes("localhost"))).toBe(false);
    }
  });

  it("checagem do gancho reprovada não envia prévia e devolve a pauta para reescrita", async () => {
    gravar([reel({ checagem: { ok: false, problemas: ['gancho "NOVO" pede veredito que a fonte não traz'] } })]);
    const t = bot();
    await t.text("/reel");
    expect(t.net.of("sendVideo")).toHaveLength(0);
    expect(t.net.of("sendMessage").every((c) => !c.body.reply_markup)).toBe(true);
    expect(t.sent().some((s) => s.includes("voltou para reescrita") && s.includes("pede veredito"))).toBe(true);
  });
});
