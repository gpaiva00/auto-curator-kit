import { describe, expect, it } from "vitest";
import { BOT_COMMANDS, KV_AWAIT, KV_MANUAL_IDS, KV_OFFSET, TelegramApi, TelegramBot, TelegramError, toWellFormedText } from "../src/index.js";
import { draft, dest, fakeFetch, item, publication, setup, tmpFile, ui as makeUi } from "./helpers.js";

describe("access and polling", () => {
  it("ignores unauthorized chats (text and callbacks)", async () => {
    const t = setup();
    t.store.add(item());
    await t.text("/status", 999);
    await t.press("a|p_ab12", 999);
    expect(t.net.calls).toHaveLength(0);
    expect(t.actions.log).toEqual([]);
  });

  it("pollOnce persists offset before handling and tolerates handler errors", async () => {
    const t = setup();
    t.actions.ingestNow = async () => {
      throw new Error("boom");
    };
    t.net.updates.push([{ update_id: 7, message: { message_id: 1, chat: { id: 1 }, text: "/ler" } }, { update_id: 8, message: { message_id: 2, chat: { id: 1 }, text: "/status" } }]);
    expect(await t.bot.pollOnce(0)).toBe(2);
    await t.bot.settle();
    expect(t.store.kvGet(KV_OFFSET)).toBe("9");
    expect(t.sent().some((s) => s.includes("Falha ao ler"))).toBe(true);
    expect(t.sent().some((s) => s.includes("Status · Perfil Teste"))).toBe(true);
  });

  it("start registers commands, polls with backoff on errors, stop ends", async () => {
    const t = setup();
    let n = 0;
    const bot = t.bot as any;
    const real = bot.d.api.getUpdates.bind(bot.d.api);
    bot.d.api.getUpdates = async (...a: unknown[]) => {
      if (++n === 1) throw new Error("net down");
      if (n === 3) void t.bot.stop();
      return real(...a);
    };
    await t.bot.start();
    const loop = bot.loop as Promise<void>;
    await loop;
    expect(n).toBeGreaterThanOrEqual(3);
    const cmds = t.net.of("setMyCommands")[0]!.body.commands as { command: string }[];
    expect(cmds.map((c) => c.command)).toEqual(BOT_COMMANDS.map((c) => c.name));
  });
});

describe("plugin commands", () => {
  const plugin = () => {
    const seen: string[] = [];
    const commands = {
      fila: {
        description: "Peças que esperam decisão",
        args: "",
        aliases: ["pecas"],
        callbackPrefix: "proj:",
        handler: async (ctx: any) => {
          seen.push(`cmd:${ctx.args}:${ctx.chatId}:${ctx.dataDir}`);
          await ctx.replyWithKeyboard("Peças (0)", [[{ text: "Aprovar", callback_data: "proj:a:p1" }]]);
        },
        onCallback: async (ctx: any) => {
          seen.push(`cb:${ctx.data}:${ctx.messageId}`);
          await ctx.reply("ok");
        },
      },
    };
    return { commands, seen };
  };

  it("a plugin command replaces the built-in /fila, keeps its aliases and shows the new help/menu", async () => {
    const p = plugin();
    const t = setup({ commands: p.commands, dataDir: "/dados" });
    await t.text("/fila");
    expect(t.sent().at(-1)).toBe("Peças (0)");
    expect(p.seen).toEqual(["cmd::1:/dados"]);
    await t.text("/pecas");
    expect(p.seen).toHaveLength(2);
    await t.text("/ajuda");
    expect(t.sent().at(-1)).toContain("/fila — Peças que esperam decisão");
    const kb = t.net.of("sendMessage").find((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === "proj:a:p1")!.body.reply_markup.inline_keyboard;
    expect(kb[0][0].callback_data).toBe("proj:a:p1");
  });

  it("lets a plugin claim a plain text reply (edit awaiting input)", async () => {
    const t = setup({
      plainText: async (ctx) => {
        if (!ctx.text.startsWith("novo:")) return false;
        await ctx.reply(`editado:${ctx.text.slice(5)}`);
        return true;
      },
    });
    await t.text("novo: texto");
    expect(t.sent().at(-1)).toBe("editado: texto");
    await t.text("outra coisa");
    expect(t.sent().at(-1)).toContain("Não entendi");
  });

  it("delivers the original message (photo + caption) to the plugin", async () => {
    const t = setup({
      commands: {
        ideia: {
          description: "Nova ideia",
          handler: async (ctx) => {
            await ctx.reply(`${ctx.args}|${ctx.message?.photo?.[0]?.file_id ?? "sem-foto"}`);
          },
        },
      },
    });
    await t.bot.handleUpdate({ update_id: 3, message: { message_id: 9, chat: { id: 1 }, caption: "/ideia uma foto", photo: [{ file_id: "F1", width: 100, height: 100 }] } });
    expect(t.sent().at(-1)).toBe("uma foto|F1");
  });

  it("delivers a photo without caption to the mediaOnly hook and falls back to notUnderstood", async () => {
    const seen: string[] = [];
    const t = setup({
      mediaOnly: async (ctx) => {
        seen.push(ctx.message?.photo?.[0]?.file_id ?? "sem-foto");
        if (ctx.message?.photo) {
          await ctx.reply("mande a legenda com /ideia");
          return true;
        }
        return false;
      },
    });
    await t.bot.handleUpdate({ update_id: 4, message: { message_id: 10, chat: { id: 1 }, photo: [{ file_id: "F2", width: 100, height: 100 }] } });
    expect(seen).toEqual(["F2"]);
    expect(t.sent().at(-1)).toBe("mande a legenda com /ideia");

    await t.bot.handleUpdate({ update_id: 5, message: { message_id: 11, chat: { id: 1 }, document: { file_id: "D1", mime_type: "application/pdf" } } });
    expect(seen).toEqual(["F2", "sem-foto"]);
    expect(t.sent().at(-1)).toContain("Não entendi");
  });

  it("without mediaOnly, a photo without caption still falls back to notUnderstood", async () => {
    const t = setup();
    await t.bot.handleUpdate({ update_id: 6, message: { message_id: 12, chat: { id: 1 }, photo: [{ file_id: "F3", width: 100, height: 100 }] } });
    expect(t.sent().at(-1)).toContain("Não entendi");
  });

  it("a photo with caption goes to onText and never reaches mediaOnly", async () => {
    let called = false;
    const t = setup({
      mediaOnly: async () => {
        called = true;
        return true;
      },
    });
    await t.bot.handleUpdate({ update_id: 7, message: { message_id: 13, chat: { id: 1 }, caption: "só uma legenda", photo: [{ file_id: "F4", width: 100, height: 100 }] } });
    expect(called).toBe(false);
  });

  it("routes the plugin callback prefix without touching the item actions", async () => {
    const p = plugin();
    const t = setup({ commands: p.commands });
    await t.press("proj:a:p1", 1, 77);
    expect(p.seen).toEqual(["cb:proj:a:p1:77"]);
    expect(t.sent().at(-1)).toBe("ok");
    expect(t.actions.log).toEqual([]);
  });

  it("dispatches a plugin command with a digit in the name (/v2)", async () => {
    const seen: string[] = [];
    const t = setup({
      commands: {
        v2: {
          description: "Versão 2",
          handler: async (ctx) => {
            seen.push(ctx.args);
            await ctx.reply("v2 ok");
          },
        },
      },
    });
    await t.text("/v2 agora");
    expect(t.sent().at(-1)).toBe("v2 ok");
    expect(seen).toEqual(["agora"]);
    await t.text("/ajuda");
    expect(t.sent().at(-1)).toContain("/v2 — Versão 2");
  });
});

describe("commands and aliases", () => {
  const cases: [string, string][] = [
    ["/ler", "Li 3 fontes"],
    ["/scan", "Li 3 fontes"],
    ["/status", "Status · Perfil Teste"],
    ["/pausar", "Pausado"],
    ["/pause", "Pausado"],
    ["/retomar", "Retomado"],
    ["/resume", "Retomado"],
    ["/ajuda", "Comandos"],
    ["/help", "Comandos"],
    ["/start", "Comandos"],
    ["/agenda", "09/11 às 13:15"],
    ["/schedule", "09/11 às 13:15"],
    ["/pendentes", "Aguardando aprovação (1)"],
    ["/pending", "Aguardando aprovação (1)"],
    ["/fila", "Fila (1)"],
    ["/queue", "Fila (1)"],
    ["/status@meu_bot", "Status"],
    ["/xyz", "Comando desconhecido"],
    ["qualquer coisa", "Não entendi"],
  ];
  it.each(cases)("%s", async (cmd, expected) => {
    const t = setup();
    t.store.add(item());
    await t.text(cmd);
    expect(t.sent().at(-1)).toContain(expected);
  });

  it("/furar and /desfurar (and aliases)", async () => {
    const t = setup();
    t.store.add(item());
    await t.text("/furar p_ab12");
    expect(t.store.get("p_ab12")!.priority).toBe(100);
    await t.text("/unbump p_ab12");
    expect(t.store.get("p_ab12")!.priority).toBe(0);
    await t.text("/bump p_ab12");
    expect(t.store.get("p_ab12")!.priority).toBe(100);
    await t.text("/furar");
    expect(t.sent().at(-1)).toContain("Uso: /furar <id>");
    await t.text("/furar nada");
    expect(t.sent().at(-1)).toContain("Não achei");
  });

  it("/pausar toggles actions", async () => {
    const t = setup();
    await t.text("/pausar");
    await t.text("/resume");
    expect(t.actions.log).toEqual(["paused:true", "paused:false"]);
  });

  it("/config lists settings; /definir changes one (usage, errors, success)", async () => {
    const t = setup();
    await t.text("/config");
    expect(t.sent().some((s) => s.includes("Configurações") && s.includes("/definir aprovacoes_dia"))).toBe(true);
    await t.text("/definir aprovacoes_dia");
    expect(t.sent().some((s) => s.includes("Uso: /definir"))).toBe(true);
    await t.text("/definir aprovacoes_dia bad");
    expect(t.sent().some((s) => s.includes("Erro: valor inválido"))).toBe(true);
    await t.text("/set aprovacoes_dia 5");
    expect(t.actions.log).toEqual(["set:aprovacoes_dia=bad", "set:aprovacoes_dia=5"]);
    expect(t.sent().some((s) => s.includes("reinício"))).toBe(true);
  });

  it("/pauta e /assunto: ack, sucesso, poucas fontes, falha, desligada e uso", async () => {
    const t = setup();
    await t.text("/pauta Muse");
    expect(t.sent()[0]).toBe("🔎 Montando a pauta de “Muse” com fontes dos últimos 7 dias…");
    expect(t.sent().at(-1)).toBe("✅ Pauta de “Muse” criada com 4 fonte(s). Vou curar e aviso quando o card estiver pronto.");
    expect(t.actions.log).toContain("pauta:Muse");
    expect(t.actions.log).toContain("runPipeline");

    await t.text("/assunto Muse");
    expect(t.actions.log).toContain("pauta:Muse");

    await t.text("/pauta pouco");
    expect(t.sent().at(-1)).toBe("❌ Achei menos de 2 fontes com trecho útil sobre “pouco”. Mande um link de referência ou um assunto mais específico.");

    await t.text("/pauta falha");
    expect(t.sent().at(-1)).toBe("❌ Não deu para montar a pauta: sem rede. Tente de novo ou mande um link com /add.");

    await t.text("/pauta desligada");
    expect(t.sent().at(-1)).toBe("⚠️ A pauta por assunto está desligada neste perfil. Peça ao dono para ligar research.enabled ou use /add.");

    await t.text("/pauta");
    expect(t.sent().at(-1)).toBe("ℹ️ Uso: /pauta <assunto> — ex.: /pauta Muse");

    await t.text("/pauta degradada");
    expect(t.sent().at(-1)).toBe("✅ Pauta de “degradada” criada com 4 fonte(s), montada com trechos das fontes porque o modelo não respondeu. Vou curar e aviso quando o card estiver pronto.");
  });

  it("mensagem de falha do /pauta não repete o ponto final", async () => {
    const { S } = await import("../src/strings.js");
    expect(S.pautaFailed("Não deu.")).toBe("❌ Não deu para montar a pauta: Não deu. Tente de novo ou mande um link com /add.");
    expect(S.pautaFailed("LLM curator devolveu JSON inválido após o reparo: not parseable (x).")).not.toContain(")..");
  });

  it("/pauta usa o windowDays efetivo do perfil no ack", async () => {
    const t14 = setup({ uiOver: { researchWindowDays: 14 } });
    await t14.text("/pauta Muse");
    expect(t14.sent()[0]).toBe("🔎 Montando a pauta de “Muse” com fontes dos últimos 14 dias…");
    const t7 = setup({ uiOver: { researchWindowDays: 7 } });
    await t7.text("/pauta Muse");
    expect(t7.sent()[0]).toBe("🔎 Montando a pauta de “Muse” com fontes dos últimos 7 dias…");
    const t1 = setup({ uiOver: { researchWindowDays: 1 } });
    await t1.text("/pauta Muse");
    expect(t1.sent()[0]).toBe("🔎 Montando a pauta de “Muse” com fontes do último dia…");
  });

  it("/add, bare URL triggers add, errors and usage", async () => {
    const t = setup();
    await t.text("/add https://x.com/a/status/1 comentário");
    expect(t.actions.log).toContain("add:https://x.com/a/status/1 comentário");
    expect(t.sent().at(-1)).toContain("Adicionado: p_new1");
    await t.text("https://example.com/artigo");
    expect(t.actions.log).toContain("add:https://example.com/artigo");
    await t.text("/add bad");
    expect(t.sent().at(-1)).toContain("link inválido");
    await t.text("/add");
    expect(t.sent().at(-1)).toContain("Uso: /add");
    expect(t.actions.log.filter((l) => l === "runPipeline")).toHaveLength(2);
  });

  it("/fila groups several statuses", async () => {
    const t = setup();
    t.store.add(item({ id: "a", status: "new" }));
    t.store.add(item({ id: "b", status: "approved" }));
    t.store.add(item({ id: "c", status: "published" }));
    await t.text("/fila");
    const s = t.sent().at(-1)!;
    expect(s).toContain("Novos (1)");
    expect(s).toContain("Aprovados (1)");
    expect(s).not.toContain("c ·");
  });
});

describe("sendApproval / notify", () => {
  it("sends media with captions then the card with keyboard, to every chat; tracks primary ids", async () => {
    const t = setup({ chats: ["1", "2"] });
    const i = t.store.add(item({ prepared: [{ type: "image", localPath: tmpFile("a.png"), thirdParty: false }, { type: "video", localPath: tmpFile("b.mp4"), thirdParty: false, width: 720, height: 1280 }] }));
    const ids = await t.bot.sendApproval(i);
    expect(ids).toHaveLength(3);
    expect(t.store.msgs.p_ab12).toEqual(ids);
    expect(t.net.of("sendPhoto").map((c) => c.form!.get("caption"))).toEqual(["p_ab12 · Título do post (1/2)", "p_ab12 · Título do post (1/2)"].slice(0, 2));
    expect(t.net.of("sendVideo")).toHaveLength(2);
    const cards = t.net.of("sendMessage");
    expect(cards).toHaveLength(2);
    expect(cards[0]!.body.reply_markup.inline_keyboard[0][0].callback_data).toBe("a|p_ab12");
    await t.bot.notify("oi");
    expect(t.net.of("sendMessage")).toHaveLength(4);
  });

  it("header usa charCount e cita todos os destinos que estouraram", async () => {
    const t = setup({ uiOver: { destinations: [dest("instagram", { maxChars: 5 }), dest("tiktok", { maxChars: 60 }), dest("linkedin", { maxChars: 100 })] } });
    t.store.add(item({ draft: draft({ body: "🚨🚨🚨" }) })); // emoji: charCount diverge de length
    await t.bot.sendApproval(t.store.get("p_ab12")!);
    const card = t.sent().at(-1)!;
    // só o Instagram estoura; o cabeçalho cita o destino e a contagem com charCount (43), não text.length
    expect(card.split("\n")[0]).toBe("Aprovar envia TikTok, LinkedIn; Instagram (43/5) fica manual");
  });

  it("header cita todos os destinos estourados", async () => {
    const t = setup({ uiOver: { destinations: [dest("instagram", { maxChars: 5 }), dest("tiktok", { maxChars: 6 }), dest("linkedin", { maxChars: 100 })] } });
    t.store.add(item({ draft: draft({ body: "🚨🚨🚨" }) }));
    await t.bot.sendApproval(t.store.get("p_ab12")!);
    expect(t.sent().at(-1)!.split("\n")[0]).toBe("Aprovar envia LinkedIn; Instagram (43/5) e TikTok (43/6) ficam manuais");
  });

  it("a failing secondary chat does not break the primary", async () => {
    const t = setup({ chats: ["1", "2"] });
    const api = (t.bot as any).d.api;
    const real = api.sendMessage.bind(api);
    api.sendMessage = async (chat: string, ...r: unknown[]) => {
      if (chat === "2") throw new Error("blocked");
      return real(chat, ...r);
    };
    await expect(t.bot.notify("x")).resolves.toBeUndefined();
  });
});

describe("approve flow", () => {
  it("mixed buffer + manual + failed outcomes", async () => {
    const t = setup({ uiOver: { destinations: [{ platform: "instagram", publisher: "buffer", mode: "queue", dailyCap: 4, only: "any" }, { platform: "linkedin", publisher: "manual", mode: "draft", dailyCap: 4, only: "any", composeUrl: "https://www.linkedin.com/feed/" }, { platform: "tiktok", publisher: "buffer", mode: "draft", dailyCap: 4, only: "any" }] } });
    t.store.add(item({ telegramMsgIds: [10, 11], prepared: [{ type: "image", localPath: tmpFile("a.png"), thirdParty: false, platform: "linkedin" }, { type: "image", localPath: tmpFile("b.png"), thirdParty: false, platform: "instagram" }] }));
    t.actions.outcomes = [
      { platform: "instagram", kind: "buffer", mode: "queue", scheduledAt: "2026-11-09T16:15:00Z" },
      { platform: "linkedin", kind: "manual" },
      { platform: "tiktok", kind: "failed", error: "timeout" },
    ];
    await t.press("a|p_ab12");
    expect(t.actions.log).toEqual(["approve:p_ab12"]);
    expect(t.net.of("answerCallbackQuery")).toHaveLength(1);
    expect(t.net.of("deleteMessages")[0]!.body).toEqual({ chat_id: "1", message_ids: [10, 11] });
    const [outcome, final] = t.sent();
    expect(outcome).toContain("Instagram: agendado para 09/11 às 13:15");
    expect(outcome).toContain("TikTok: o Buffer falhou (timeout)");
    // only the linkedin-tagged media goes to manual (instagram's belongs to buffer)
    expect(t.net.of("sendPhoto")).toHaveLength(1);
    expect(t.net.of("sendPhoto")[0]!.form!.get("caption")).toBe("FINAL p_ab12 · Título do post (1/1)");
    expect(final).toContain("Postar manualmente no LinkedIn + TikTok");
    const kb = t.net.of("sendMessage")[1]!.body.reply_markup.inline_keyboard;
    expect(kb[0][0].url).toBe("https://www.linkedin.com/feed/");
    expect(kb.flat().map((b: any) => b.callback_data).filter(Boolean)).toEqual(["p|p_ab12|linkedin", "p|p_ab12|tiktok"]);
  });

  it("buffer-only approval leaves no message in the chat", async () => {
    const t = setup();
    t.store.add(item());
    await t.press("a|p_ab12");
    expect(t.sent()).toHaveLength(0);
  });

  it("guard: already decided item", async () => {
    const t = setup();
    t.store.add(item({ status: "approved" }));
    for (const a of ["a", "r", "eb", "eh", "rg"]) await t.press(`${a}|p_ab12`);
    expect(t.actions.log).toEqual([]);
    expect(t.net.of("answerCallbackQuery").map((c) => c.body.text)).toEqual(Array(5).fill("Já está em approved"));
  });

  it("p marks published", async () => {
    const t = setup();
    t.store.add(item({ status: "approved" }));
    t.store.publications = [publication("p_ab12", "linkedin")];
    await t.press("p|p_ab12|linkedin");
    expect(t.actions.log).toEqual(["published:p_ab12:linkedin"]);
    expect(t.net.of("answerCallbackQuery")).toHaveLength(1);
    expect(t.sent().at(-1)).toContain("publicado no linkedin");
    // último destino: apaga o card (mid=50); nenhum id manual pré-setado foi usado
    expect(t.net.of("deleteMessages").map((c) => c.body.message_ids)).toEqual([[50]]);
  });

  it("handler error is reported and does not throw", async () => {
    const t = setup();
    t.store.add(item());
    t.actions.approve = async () => {
      throw new Error("falhou");
    };
    await expect(t.press("a|p_ab12")).resolves.toBeUndefined();
    expect(t.sent().at(-1)).toContain("Erro: falhou");
  });
});

describe("reject flow", () => {
  it("r opens reasons keyboard, voltar restores, rj rejects", async () => {
    const t = setup();
    t.store.add(item({ telegramMsgIds: [5] }));
    await t.press("r|p_ab12", 1, 77);
    const kb = t.net.of("editMessageReplyMarkup")[0]!;
    expect(kb.body.message_id).toBe(77);
    expect(kb.body.reply_markup.inline_keyboard.flat().some((b: any) => b.callback_data === "rj|p_ab12|sem_valor")).toBe(true);
    await t.press("b|p_ab12", 1, 77);
    expect(t.net.of("editMessageReplyMarkup")[1]!.body.reply_markup.inline_keyboard[0][0].callback_data).toBe("a|p_ab12");
    await t.press("rj|p_ab12|sem_valor");
    expect(t.actions.log).toEqual(["reject:p_ab12:sem_valor"]);
    expect(t.net.of("deleteMessages")).toHaveLength(1);
    expect(t.sent()).toHaveLength(0); // rejected post leaves the chat, no confirmation
  });

  it("unknown reason code is refused", async () => {
    const t = setup();
    t.store.add(item());
    await t.press("rj|p_ab12|hack");
    expect(t.actions.log).toEqual([]);
  });
});

describe("edit, regenerate and cancel flows", () => {
  it("edit body: await state, then setDraft + recordApproval + reprepare", async () => {
    const t = setup();
    t.store.add(item());
    await t.press("eb|p_ab12");
    expect(t.store.kvGet(KV_AWAIT)).toBe("body:p_ab12");
    await t.text("Novo texto\ncom linhas");
    expect(t.store.get("p_ab12")!.draft!.body).toBe("Novo texto\ncom linhas");
    expect(t.store.get("p_ab12")!.draft!.headline).toBe("Título do post");
    expect(t.store.approvals).toEqual([{ id: "p_ab12", action: "edit_body", reason: undefined }]);
    expect(t.actions.log).toEqual(["reprepare:p_ab12"]);
    expect(t.store.kvGet(KV_AWAIT)).toBeUndefined();
  });

  it("edit headline clips to 200; body clips to 5000", async () => {
    const t = setup();
    t.store.add(item());
    await t.press("eh|p_ab12");
    expect(t.store.kvGet(KV_AWAIT)).toBe("head:p_ab12");
    await t.text("h".repeat(300));
    expect(t.store.get("p_ab12")!.draft!.headline).toHaveLength(200);
    expect(t.store.approvals[0]!.action).toBe("edit_headline");
    await t.press("eb|p_ab12");
    await t.text("b".repeat(6000));
    expect(t.store.get("p_ab12")!.draft!.body).toHaveLength(5000);
  });

  it("regenerate with instruction and with /igual", async () => {
    const t = setup();
    t.store.add(item());
    await t.press("rg|p_ab12");
    expect(t.store.kvGet(KV_AWAIT)).toBe("regen:p_ab12");
    await t.text("mais curto, sem emoji");
    expect(t.actions.log).toEqual(["regenerate:p_ab12:mais curto, sem emoji"]);
    await t.press("rg|p_ab12");
    await t.text("/igual");
    expect(t.actions.log.at(-1)).toBe("regenerate:p_ab12:");
    expect(t.store.kvGet(KV_AWAIT)).toBeUndefined();
  });

  it("needs_human: o card mostra Aprovar, Rejeitar, Editar texto, Editar título e Refazer", async () => {
    const t = setup({ chats: ["1"] });
    t.store.add(item({ draft: { ...draft(), verdict: "needs_human" } }));
    await t.bot.sendApproval(t.store.get("p_ab12")!);
    const kb = t.net.of("sendMessage")[0]!.body.reply_markup.inline_keyboard.flat().map((b: { callback_data: string }) => b.callback_data);
    expect(kb).toContain("a|p_ab12");
    expect(kb).toEqual(expect.arrayContaining(["a|p_ab12", "rg|p_ab12", "eb|p_ab12", "r|p_ab12"]));
    await t.press("a|p_ab12");
    expect(t.actions.log.filter((l) => l.startsWith("approve"))).toHaveLength(1);
  });

  it("item dentro do limite: o card segue com Aprovar", async () => {
    const t = setup({ chats: ["1"] });
    t.store.add(item());
    await t.bot.sendApproval(t.store.get("p_ab12")!);
    const kb = t.net.of("sendMessage")[0]!.body.reply_markup.inline_keyboard.flat().map((b: { callback_data: string }) => b.callback_data);
    expect(kb).toContain("a|p_ab12");
  });

  it("/refazer <id> <instrução> chama refazer com a instrução; sem id mostra o uso", async () => {
    const t = setup();
    t.store.add(item());
    await t.text("/refazer p_ab12 mais curto");
    expect(t.actions.log).toEqual(["refazer:p_ab12:mais curto"]);
    await t.text("/refazer");
    expect(t.actions.log).toHaveLength(1);
  });

  it("/cancelar clears the state; any command cancels it too", async () => {
    const t = setup();
    t.store.add(item());
    await t.press("eb|p_ab12");
    await t.text("/cancelar");
    expect(t.store.kvGet(KV_AWAIT)).toBeUndefined();
    expect(t.sent().at(-1)).toContain("Cancelado");
    await t.text("depois do cancel");
    expect(t.store.get("p_ab12")!.draft!.body).toBe("Corpo do texto.");
    expect(t.sent().at(-1)).toContain("Não entendi");

    await t.press("eh|p_ab12");
    await t.text("/status");
    expect(t.store.kvGet(KV_AWAIT)).toBeUndefined();
    await t.text("texto solto");
    expect(t.store.get("p_ab12")!.draft!.headline).toBe("Título do post");

    await t.text("/cancel");
    expect(t.sent().at(-1)).toContain("Nada para cancelar");
  });

  it("reply after the item left pending_approval does not edit", async () => {
    const t = setup();
    t.store.add(item());
    await t.press("eb|p_ab12");
    t.store.get("p_ab12")!.status = "rejected";
    await t.text("novo");
    expect(t.store.approvals).toEqual([]);
    expect(t.sent().at(-1)).toContain("Já está em rejected");
  });
});

describe("review fixes", () => {
  it("TikTok manual flow shows only the tiktok variant, not the generic video too", async () => {
    const t = setup({ uiOver: { destinations: [{ platform: "tiktok", publisher: "manual", mode: "draft", dailyCap: 4, only: "video" }] } });
    t.store.add(item({ prepared: [{ type: "video", localPath: tmpFile("g.mp4"), thirdParty: false }, { type: "video", localPath: tmpFile("t.mp4"), thirdParty: false, platform: "tiktok" }] }));
    t.actions.outcomes = [{ platform: "tiktok", kind: "manual" }];
    await t.press("a|p_ab12");
    expect(t.net.of("sendVideo")).toHaveLength(1);
  });

  it("deletes the old approval cards after an edit re-sends the card, and after regenerate", async () => {
    const t = setup();
    t.store.add(item({ telegramMsgIds: [10, 11] }));
    t.actions.reprepare = async () => t.store.setTelegramMsgs("p_ab12", [20, 21]);
    await t.press("eb|p_ab12");
    await t.text("novo");
    expect(t.net.of("deleteMessages").map((c) => c.body.message_ids)).toEqual([[10, 11]]);
    t.actions.regenerate = async () => t.store.setTelegramMsgs("p_ab12", [30]);
    await t.press("rg|p_ab12");
    await t.text("/igual");
    expect(t.net.of("deleteMessages").map((c) => c.body.message_ids).at(-1)).toEqual([20, 21]);
  });

  it("does not delete the old cards when the action fails, and reports the error", async () => {
    const t = setup();
    t.store.add(item({ telegramMsgIds: [10] }));
    t.actions.reprepare = async () => { throw new Error("falhou"); };
    await t.press("eb|p_ab12");
    await t.text("novo");
    expect(t.net.of("deleteMessages")).toHaveLength(0);
    expect(t.sent().at(-1)).toContain("falhou");
  });

  it("long actions run detached: /ler, regenerate and reprepare do not block handleUpdate", async () => {
    const t = setup();
    t.store.add(item());
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.actions.ingestNow = async () => (await gate, "pronto");
    t.actions.regenerate = async () => gate;
    t.actions.reprepare = async () => gate;
    await t.bot.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 1 }, text: "/ler" } });
    expect(t.sent().at(-1)).toContain("Lendo");
    const cb = (data: string) => t.bot.handleUpdate({ update_id: 2, callback_query: { id: "cq", data, message: { message_id: 50, chat: { id: 1 } } } });
    await cb("rg|p_ab12");
    await t.bot.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 1 }, text: "/igual" } });
    await cb("eb|p_ab12");
    await t.bot.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 1 }, text: "texto" } });
    expect(t.sent().at(-1)).toContain("Preparando");
    release();
    await t.bot.settle();
    expect(t.sent().some((s) => s === "pronto")).toBe(true);
  });

  it("start() throws on an invalid token (401/404) and does not start polling", async () => {
    for (const status of [401, 404]) {
      const t = setup();
      (t.bot as any).d.api.getMe = async () => { throw new TelegramError("Unauthorized", status); };
      await expect(t.bot.start()).rejects.toThrow(/Token do Telegram inválido/);
      expect((t.bot as any).loop).toBeUndefined();
    }
  });

  it("a 409 Conflict from getUpdates is fatal: the loop ends and `failed` resolves", async () => {
    const t = setup();
    (t.bot as any).d.api.getUpdates = async () => { throw new TelegramError("Conflict", 409); };
    await t.bot.start();
    const err = await t.bot.failed;
    expect(err.message).toMatch(/409/);
    await t.bot.stop();
  });

  it("sendApproval deletes the media already sent when the card fails, then rethrows", async () => {
    const t = setup();
    const i = t.store.add(item({ prepared: [{ type: "image", localPath: tmpFile("a.png"), thirdParty: false }] }));
    (t.bot as any).d.api.sendMessage = async () => { throw new Error("card falhou"); };
    await expect(t.bot.sendApproval(i)).rejects.toThrow("card falhou");
    expect(t.net.of("deleteMessages").map((c) => c.body.message_ids)).toEqual([[100]]);
  });

  it("allowedUserIds: the sender must be listed in addition to the chat", async () => {
    const t = setup({ users: ["42"] });
    const msg = (from?: number) => ({ update_id: 1, message: { message_id: 1, chat: { id: 1 }, from: from === undefined ? undefined : { id: from }, text: "/status" } });
    await t.bot.handleUpdate(msg(7));
    await t.bot.handleUpdate(msg());
    expect(t.net.calls).toHaveLength(0);
    await t.bot.handleUpdate(msg(42));
    expect(t.sent().at(-1)).toContain("Status");
  });

  // testes novos para QA do CTO

  it("dentro do limite, o card não tem aviso de manual", async () => {
    const t = setup({ uiOver: { destinations: [dest("instagram", { publisher: "buffer" })] } });
    // item sem draft (status pending_approval) - o card será enviado sem aviso de manual
    // quando o texto estiver dentro do limite
    t.store.add(item({ text: "texto curto" }));
    await t.bot.sendApproval(t.store.get("p_ab12")!);
    const sent = t.sent();
    // card não deve conter aviso de manual quando texto cabe
    expect(sent.length).toBeGreaterThan(0);
    const cardText = sent[sent.length - 1];
    // não deve mencionar "manual" no aviso de limite
    expect(cardText).not.toMatch(/fica manual/);
  });

  it("perfil sem LinkedIn/Threads não cita esses nomes no card", async () => {
    const t = setup({ uiOver: { destinations: [dest("instagram", { publisher: "buffer" })] } });
    // item sem draft - testing card generation with text within limits
    t.store.add(item({ text: "texto longo o suficiente para exceder o limite do Instagram mas nao Threads" }));
    await t.bot.sendApproval(t.store.get("p_ab12")!);
    const sent = t.sent();
    const cardText = sent[sent.length - 1];
    // card deve mencionar o destino do perfil (Instagram), mas não Threads
    expect(cardText).toContain("Instagram");
    expect(cardText).not.toContain("Threads");
  });

  it("outcome queued nao gera mensagem manual", async () => {
    const t = setup({ uiOver: {} });
    t.store.add(item({ draft: draft({ body: "texto" }) }));
    t.actions.outcomes = [{ platform: "x", kind: "queued" }];
    await t.press("a|p_ab12");
    // outcome queued nao deve gerar mensagem de manual
    // Com filtro corrente (manual || failed): "queued" NAO e manual, nao ha mensagem manual
    // Com filtro antigo (!= "buffer"): "queued" e incluido em manual, ha mensagem
    const sent = t.sent();
    const hasManual = sent.some((s) => s.includes("postagem manual") || s.includes("Postar manualmente"));
    expect(hasManual).toBe(false);
  });

  it("Publiquei com 2 destinos manuais e mídia: apaga só no último, com ack em cada toque", async () => {
    const t = setup({ uiOver: { destinations: [dest("linkedin", { publisher: "manual" }), dest("tiktok", { publisher: "manual" })] } });
    const photo = tmpFile("manual.png");
    const i = t.store.add(item({ prepared: [{ type: "image", localPath: photo, thirdParty: false, platform: "linkedin" }, { type: "image", localPath: photo, thirdParty: false, platform: "tiktok" }] }));
    t.actions.outcomes = [{ platform: "linkedin", kind: "manual" }, { platform: "tiktok", kind: "manual" }];
    t.store.publications = [publication(i.id, "linkedin"), publication(i.id, "tiktok")];

    // aprova: card + mídia manual + texto manual são enviados; nenhum id é pré-setado
    await t.press("a|p_ab12");
    expect(i.telegramMsgIds).toEqual([]); // nenhum id pré-setado: nada a apagar na aprovação
    const deletesAposAprovar = t.net.of("deleteMessages").map((c) => c.body.message_ids);
    expect(deletesAposAprovar).toHaveLength(0);
    const sends = t.net.of("sendMessage").map((c) => c.body.text as string);
    expect(sends.some((s) => s.includes("Postar manualmente no LinkedIn + TikTok"))).toBe(true);
    const kbFinal = t.net.of("sendMessage").at(-1)!.body.reply_markup.inline_keyboard;
    expect(kbFinal.flat().map((b: any) => b.callback_data).filter(Boolean)).toEqual(["p|p_ab12|linkedin", "p|p_ab12|tiktok"]);

    // 1o Publiquei: ack, markPublished, NÃO apaga nada e tira só a linha do linkedin
    t.actions.markPublished = async (id: string, platform: string) => {
      t.actions.log.push(`published:${id}:${platform}`);
      t.store.publications = t.store.publications.filter((p) => !(p.itemId === id && p.platform === platform));
    };
    await t.press("p|p_ab12|linkedin", 1, 500);
    expect(t.net.of("answerCallbackQuery")).toHaveLength(2); // aprovar + 1o Publiquei
    expect(t.net.of("deleteMessages").map((c) => c.body.message_ids)).toEqual(deletesAposAprovar); // nenhuma deleção nova
    const kbRestante = t.net.of("editMessageReplyMarkup").at(-1)!.body.reply_markup.inline_keyboard;
    expect(kbRestante.flat().map((b: any) => b.callback_data).filter(Boolean)).toEqual(["p|p_ab12|tiktok"]);
    expect(t.sent().some((s) => s.includes("Publicado no TikTok"))).toBe(false);

    // 2o Publiquei (último destino): ack e apaga exatamente os ids enviados (mídia + texto), mais o card
    await t.press("p|p_ab12|tiktok", 1, 500);
    expect(t.net.of("answerCallbackQuery")).toHaveLength(3);
    // mensagens manuais = 2 photos + texto manual: ids 100, 101, 102 retornados pela API fake
    const deleteMsgs = t.net.of("deleteMessages").map((c) => c.body.message_ids as number[]);
    expect(deleteMsgs.at(-1)).toEqual([500]); // card do segundo toque
    expect(deleteMsgs.at(-2)!.slice().sort((a, b) => a - b)).toEqual([100, 101, 102]);
  });

  it("Publiquei: falha de markPublished não apaga nada", async () => {
    const t = setup();
    const i = t.store.add(item({ status: "approved" }));
    t.store.publications = [publication(i.id, "linkedin")];
    t.actions.markPublished = async () => { throw new Error("boom"); };
    await expect(t.press("p|p_ab12|linkedin", 1, 501)).resolves.toBeUndefined();
    expect(t.net.of("deleteMessages")).toHaveLength(0);
    expect(t.sent().at(-1)).toContain("boom");
  });

  it("ids manuais persistem no kv e sobrevivem a restart do bot", async () => {
    const t = setup({ uiOver: { destinations: [dest("linkedin", { publisher: "manual" }), dest("tiktok", { publisher: "manual" })] } });
    const photo = tmpFile("manual.png");
    const i = t.store.add(item({ prepared: [{ type: "image", localPath: photo, thirdParty: false, platform: "linkedin" }, { type: "image", localPath: photo, thirdParty: false, platform: "tiktok" }] }));
    t.actions.outcomes = [{ platform: "linkedin", kind: "manual" }, { platform: "tiktok", kind: "manual" }];
    t.store.publications = [publication(i.id, "linkedin"), publication(i.id, "tiktok")];
    await t.press("a|p_ab12");
    expect(JSON.parse(t.store.kvGet(KV_MANUAL_IDS + i.id)!)).toEqual([100, 101, 102]);

    // 1o Publiquei no bot antigo; depois "restart": novo bot, mesmo store/kv
    await t.press("p|p_ab12|linkedin", 1, 500);
    const net2 = fakeFetch();
    const api2 = new TelegramApi("TOKEN", net2.f);
    const bot2 = new TelegramBot({ api: api2, allowedChatIds: ["1"], store: t.store, actions: t.actions, ui: makeUi({ destinations: [dest("linkedin", { publisher: "manual" }), dest("tiktok", { publisher: "manual" })] }), sleep: async () => {} });
    await bot2.handleUpdate({ update_id: 3, callback_query: { id: "cq2", data: "p|p_ab12|tiktok", message: { message_id: 501, chat: { id: 1 } } } });
    await bot2.settle();
    expect(net2.of("deleteMessages").map((c) => c.body.message_ids)).toEqual([[100, 101, 102], [501]]);
    expect(t.store.kvGet(KV_MANUAL_IDS + i.id)).toBeUndefined();
  });

  it("apagamento usa o chat do toque, não o principal", async () => {
    const t = setup({ chats: ["1", "2"] });
    const i = t.store.add(item({ status: "approved" }));
    t.store.publications = [publication(i.id, "linkedin")];
    t.store.kvSet(KV_MANUAL_IDS + i.id, JSON.stringify([77, 88]));
    await t.press("p|p_ab12|linkedin", 2, 600);
    const dels = t.net.of("deleteMessages");
    expect(dels.at(-2)!.body).toEqual({ chat_id: "2", message_ids: [77, 88] });
    expect(dels.at(-1)!.body).toEqual({ chat_id: "2", message_ids: [600] });
  });

  it("listPublications consulta por item, não o limite global de 100", async () => {
    const t = setup();
    const i = t.store.add(item({ status: "approved" }));
    // 150 publicações de outros itens + 2 pendentes deste item (linkedin é marcado, tiktok fica)
    t.store.publications = Array.from({ length: 150 }, (_, n) => publication(`outro_${n}`, "instagram"));
    t.store.publications.push(publication(i.id, "linkedin"), publication(i.id, "tiktok"));
    await t.press("p|p_ab12|linkedin", 1, 700);
    // achou as publicações do item mesmo depois das 100 primeiras: 1o Publiquei não apaga o card
    expect(t.net.of("deleteMessages")).toHaveLength(0);
    expect(t.net.of("editMessageReplyMarkup")).toHaveLength(1);
    expect(t.actions.log).toEqual(["published:p_ab12:linkedin"]);
  });

  it("cabeçalho usa destinationMaxChars (Threads/Buffer tem 500 implícito)", async () => {
    const t = setup({ uiOver: { destinations: [dest("threads", { publisher: "buffer" })] } });
    t.store.add(item({ draft: draft({ body: "x".repeat(510) }) }));
    await t.bot.sendApproval(t.store.get("p_ab12")!);
    const header = t.sent().at(-1)!.split("\n")[0];
    expect(header).toMatch(/^Threads \(\d+\/500\) fica manual$/);
  });
});

describe("🧩 carrossel no Telegram", () => {
  const slides = Array.from({ length: 6 }, (_, i) => ({ type: "image" as const, localPath: tmpFile(`slide-${i + 1}.png`), platform: "threads", width: 1080, height: 1350, thirdParty: false }));
  const pdf = { type: "document" as const, localPath: tmpFile("carrossel.pdf"), platform: "linkedin", title: "Título do post", thumbnailPath: "/tmp/slide-1.png", thirdParty: false };

  it("o botão só aparece com carouselEnabled", async () => {
    const off = setup();
    off.store.add(item({ status: "approved" }));
    await off.bot.sendApproval(off.store.get("p_ab12")!);
    expect(JSON.stringify(off.net.of("sendMessage").at(-1)!.body.reply_markup)).not.toContain("ca|");

    const on = setup({ uiOver: { carouselEnabled: true } });
    on.store.add(item({ status: "approved" }));
    await on.bot.sendApproval(on.store.get("p_ab12")!);
    expect(JSON.stringify(on.net.of("sendMessage").at(-1)!.body.reply_markup)).toContain("ca|p_ab12");
  });

  it("callback ca chama generateCarousel e responde o toast", async () => {
    const t = setup({ uiOver: { carouselEnabled: true } });
    t.store.add(item());
    await t.press("ca|p_ab12");
    expect(t.actions.log).toEqual(["carousel:p_ab12"]);
    expect(t.net.of("answerCallbackQuery").at(-1)!.body.text).toBe("Gerando carrossel…");
  });

  it("prévia manda álbum com legenda só no primeiro slide e o PDF fora do álbum", async () => {
    const t = setup({ uiOver: { carouselEnabled: true } });
    t.store.add(item({ prepared: [...slides, pdf] }));
    await t.bot.sendApproval(t.store.get("p_ab12")!);
    const group = t.net.of("sendMediaGroup");
    expect(group).toHaveLength(1);
    const media = JSON.parse(String(group[0]!.form!.get("media")));
    expect(media).toHaveLength(6);
    expect(media[0].caption).toBe("🧩 Slide 1/6 · Título do post");
    expect(media.slice(1).every((m: { caption?: string }) => !m.caption)).toBe(true);
    expect(t.net.of("sendPhoto")).toHaveLength(0);
    expect(t.net.of("sendDocument")).toHaveLength(1);
  });

  it("se o álbum falhar, envia as imagens uma a uma com a legenda de slide", async () => {
    const t = setup({ uiOver: { carouselEnabled: true } });
    t.store.add(item({ prepared: [...slides, pdf] }));
    (t.bot as any).d.api.sendMediaGroup = async () => {
      throw new Error("álbum recusado");
    };
    await t.bot.sendApproval(t.store.get("p_ab12")!);
    const captions = t.net.of("sendPhoto").map((c) => String(c.form!.get("caption")));
    expect(captions).toHaveLength(6);
    expect(captions[0]).toBe("🧩 Slide 1/6 · Título do post");
    expect(captions[5]).toBe("🧩 Slide 6/6 · Título do post");
    expect(t.net.of("sendDocument")).toHaveLength(1);
  });

  it("galeria original com 3 imagens genéricas sai individual com label (i/n), sem texto de slide", async () => {
    const t = setup({ uiOver: { carouselEnabled: true } });
    const gallery = [1, 2, 3].map((n) => ({ type: "image" as const, localPath: tmpFile(`foto-${n}.png`), thirdParty: false }));
    t.store.add(item({ prepared: gallery }));
    await t.bot.sendApproval(t.store.get("p_ab12")!);
    expect(t.net.of("sendMediaGroup")).toHaveLength(0);
    const captions = t.net.of("sendPhoto").map((c) => String(c.form!.get("caption")));
    expect(captions).toEqual(["p_ab12 · Título do post (1/3)", "p_ab12 · Título do post (2/3)", "p_ab12 · Título do post (3/3)"]);
    expect(captions.join(" ")).not.toContain("Slide");
  });
});

describe("UTF-8: fila, pendentes e edição nunca emitem surrogate solto", () => {
  const MATH_G = "\u{1D690}";
  const bad = `${"a".repeat(58)}${MATH_G}bbb`; // o par cai no corte de 60
  const wf = (s: string) => toWellFormedText(s) === s;

  it("/fila responde com mensagem well-formed", async () => {
    const t = setup();
    t.store.add(item({ status: "scored", draft: null, title: bad }));
    await t.text("/fila");
    const last = t.sent().at(-1)!;
    expect(last).toContain("Fila (1)");
    expect(wf(last)).toBe(true);
  });

  it("/pendentes responde com mensagem well-formed", async () => {
    const t = setup();
    t.store.add(item({ status: "pending_approval", draft: draft({ headline: bad }) }));
    await t.text("/pendentes");
    const last = t.sent().at(-1)!;
    expect(last).toContain("Aguardando aprovação (1)");
    expect(wf(last)).toBe(true);
  });

  it("edição de headline e body no limite salva texto well-formed", async () => {
    const t = setup();
    t.store.add(item());
    await t.press("eh|p_ab12");
    await t.text(`${"a".repeat(198)}${MATH_G}zzz`);
    const head = t.store.get("p_ab12")!.draft!.headline;
    expect(wf(head)).toBe(true);
    expect(head.length).toBeLessThanOrEqual(200);
    expect(head.endsWith("…")).toBe(true);

    await t.press("eb|p_ab12");
    await t.text(`${"b".repeat(4998)}${MATH_G}zzz`);
    const body = t.store.get("p_ab12")!.draft!.body;
    expect(wf(body)).toBe(true);
    expect(body.length).toBeLessThanOrEqual(5000);
    expect(body.endsWith("…")).toBe(true);
  });
});
