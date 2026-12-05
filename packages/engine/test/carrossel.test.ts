import { mkdirSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  KitError,
  PublishError,
  silentLogger,
  type Draft,
  type Item,
  type PrepareContext,
  type PreparedMedia,
  type Preparer,
  type PublishRequest,
  type PublishResult,
  type Publisher,
} from "@auto-curator/contracts";
import { createPreparer } from "@auto-curator/media";
import { App, StaticPromptProvider, dayKey } from "../src/index.js";
import { setup } from "./helpers.js";
import { FakeLlm, okDraft } from "../src/testing.js";

const BODY = [
  "Primeiro parágrafo com uma ideia completa sobre o assunto.",
  "Segundo parágrafo com outra ideia que complementa a primeira.",
  "Terceiro parágrafo curto e direto.",
  "Quarto parágrafo com o fechamento do raciocínio.",
  "E a pergunta final que fecha o carrossel?",
].join("\n\n");

const perfil = (over: Record<string, unknown> = {}) => ({
  destinations: [
    { platform: "linkedin", publisher: "buffer", mode: "draft" },
    { platform: "threads", publisher: "buffer", mode: "draft" },
  ],
  media: { strategy: "render", carousel: { enabled: true, slides: 6 } },
  ...over,
});

/** Preparer falso: sem prepareCarousel quando carousel=false; `fail` simula erro no preparo. */
function fakePreparer(opts: { carousel?: boolean; slides?: number; fail?: Error } = {}) {
  const p: Preparer & { carouselCalls: number } = {
    strategy: "none",
    carouselCalls: 0,
    async prepare(): Promise<PreparedMedia[]> {
      return [];
    },
  };
  if (opts.carousel !== false) {
    p.prepareCarousel = async (_item: Item, draft: Draft, ctx: PrepareContext): Promise<PreparedMedia[]> => {
      p.carouselCalls++;
      if (opts.fail) throw opts.fail;
      const dir = join(ctx.outDir, "carrossel");
      mkdirSync(dir, { recursive: true });
      const n = opts.slides ?? 6;
      const slides: PreparedMedia[] = Array.from({ length: n }, (_, i) => {
        const file = join(dir, `slide-${i + 1}.png`);
        writeFileSync(file, "png");
        return { type: "image", localPath: file, platform: "threads", width: 1080, height: 1350, thirdParty: false };
      });
      const pdf = join(dir, "carrossel.pdf");
      writeFileSync(pdf, "pdf");
      return [...slides, { type: "document", localPath: pdf, platform: "linkedin", title: draft.headline.trim(), thumbnailPath: slides[0]!.localPath, thirdParty: false }];
    };
  }
  return p;
}

/** Publicador roteirizado: `script(n)` pode lançar na n-ésima chamada. */
class ScriptedPublisher implements Publisher {
  readonly name = "buffer";
  readonly calls: PublishRequest[] = [];
  constructor(private readonly script: (n: number) => void = () => {}) {}
  async publish(req: PublishRequest): Promise<PublishResult> {
    this.calls.push(req);
    this.script(this.calls.length);
    return { externalId: `ext_${this.calls.length}`, mode: req.destination.mode ?? "draft" };
  }
}

function appWith(t: ReturnType<typeof setup>, pub: Publisher): App {
  return new App({ bundle: t.bundle, store: t.store, llm: t.llm, prompts: new StaticPromptProvider(), sources: [], preparer: t.preparer, publishers: { buffer: pub }, notifier: t.notifier, clock: t.clock });
}

async function pendingItem(t: ReturnType<typeof setup>): Promise<string> {
  const a = (await t.app.addManual("texto manual para o carrossel de teste"))!.item!;
  await t.app.runPipeline();
  return a.id;
}

describe("🧩 Carrossel no App", () => {
  it("gera N imagens e 1 PDF via preparer, não publica e volta o item para pending_approval", async () => {
    const preparer = fakePreparer({ slides: 6 });
    const t = setup({ preparer, profile: perfil() as never });
    const id = await pendingItem(t);
    await t.app.generateCarousel(id);

    const item = t.store.get(id)!;
    expect(item.status).toBe("pending_approval");
    const images = item.prepared.filter((m) => m.type === "image");
    const docs = item.prepared.filter((m) => m.type === "document");
    expect(images).toHaveLength(6);
    expect(docs).toHaveLength(1);
    expect(images.every((m) => m.platform === "threads" && m.width === 1080 && m.height === 1350)).toBe(true);
    expect(docs[0]).toMatchObject({ platform: "linkedin", title: item.draft!.headline.trim(), thumbnailPath: images[0]!.localPath });
    expect(item.prepared.every((m) => existsSync(m.localPath))).toBe(true);
    expect(item.prepared.every((m) => m.localPath.startsWith(join(t.bundle.dataDir, "media", id, "carrossel")))).toBe(true);
    expect(t.store.publicationsOf(id)).toHaveLength(0);
    expect(t.notifier.approvals).toHaveLength(2); // card inicial + card com o carrossel
    expect(t.notifier.notices).toHaveLength(0);
  });

  it("gerar de novo substitui a lista preparada e não acumula arquivo nem publication", async () => {
    const t = setup({ preparer: fakePreparer({ slides: 6 }), profile: perfil() as never });
    const id = await pendingItem(t);
    await t.app.generateCarousel(id);
    const first = t.store.get(id)!.prepared.map((m) => m.localPath);
    await t.app.generateCarousel(id);
    expect(t.store.get(id)!.prepared.map((m) => m.localPath)).toEqual(first);
    const dir = join(t.bundle.dataDir, "media", id, "carrossel");
    expect(readdirSync(dir).sort()).toEqual(["carrossel.pdf", "slide-1.png", "slide-2.png", "slide-3.png", "slide-4.png", "slide-5.png", "slide-6.png"]);
    expect(t.store.publicationsOf(id)).toHaveLength(0);
  });

  it("texto curto (CAROUSEL_TOO_SHORT) avisa com a mensagem do erro e mantém o prepared", async () => {
    const preparer = fakePreparer({ fail: new KitError("Carrossel derivado com 2 slides; o mínimo é 5", "CAROUSEL_TOO_SHORT") });
    const t = setup({ preparer, profile: perfil() as never });
    const id = await pendingItem(t);
    const antes = t.store.get(id)!.prepared;
    await t.app.generateCarousel(id);
    expect(t.store.get(id)!.prepared).toEqual(antes);
    expect(t.notifier.notices.at(-1)).toBe("⚠️ Carrossel derivado com 2 slides; o mínimo é 5. O post segue como está.");
    expect(t.notifier.approvals).toHaveLength(1);
  });

  it("preparer sem prepareCarousel avisa que o carrossel não está disponível", async () => {
    const t = setup({ preparer: fakePreparer({ carousel: false }), profile: perfil() as never });
    const id = await pendingItem(t);
    const antes = t.store.get(id)!.prepared;
    await t.app.generateCarousel(id);
    expect(t.store.get(id)!.prepared).toEqual(antes);
    expect(t.notifier.notices.at(-1)).toBe("⚠️ Carrossel indisponível neste perfil.");
    expect(t.notifier.approvals).toHaveLength(1);
  });

  it("erro de preparo mantém o prepared e avisa", async () => {
    const t = setup({ preparer: fakePreparer({ fail: new Error("boom") }), profile: perfil() as never });
    const id = await pendingItem(t);
    const antes = t.store.get(id)!.prepared;
    await t.app.generateCarousel(id);
    expect(t.store.get(id)!.prepared).toEqual(antes);
    expect(t.notifier.notices.at(-1)).toBe("⚠️ Carrossel não gerado (boom). O post continua como está.");
    expect(t.notifier.approvals).toHaveLength(1);
  });

  it("com media.strategy original o preparer real gera o carrossel pelo App", async () => {
    const media = { strategy: "original", carousel: { enabled: true, slides: 5 } };
    const preparer = createPreparer({ media } as never, { logger: silentLogger });
    const t = setup({ preparer, profile: { ...perfil(), media } as never });
    const id = await pendingItem(t);
    t.store.setDraft(id, { ...t.store.get(id)!.draft!, body: BODY });
    await t.app.generateCarousel(id);
    const item = t.store.get(id)!;
    expect(item.status).toBe("pending_approval");
    expect(item.prepared.filter((m) => m.type === "image" && m.platform === "threads")).toHaveLength(5);
    expect(item.prepared.filter((m) => m.type === "document" && m.platform === "linkedin")).toHaveLength(1);
    expect(t.store.publicationsOf(id)).toHaveLength(0);
    expect(t.notifier.approvals).toHaveLength(2);
  }, 120000);

  it("item que não está em pending_approval é recusado", async () => {
    const t = setup({ preparer: fakePreparer(), profile: perfil() as never });
    const id = await pendingItem(t);
    t.store.transition(id, "approved");
    await expect(t.app.generateCarousel(id)).rejects.toThrow(/já está em approved/);
  });
});

/** Preparer que devolve um card no prepare e 6 slides + PDF no carrossel; `short` simula texto curto. */
class EditingPreparer implements Preparer {
  readonly strategy = "none" as const;
  short = false;
  error?: Error;
  async prepare(_item: Item, _draft: Draft, ctx: PrepareContext): Promise<PreparedMedia[]> {
    mkdirSync(ctx.outDir, { recursive: true });
    const file = join(ctx.outDir, "card.png");
    writeFileSync(file, "card");
    return [{ type: "image", localPath: file, thirdParty: false }];
  }
  async prepareCarousel(_item: Item, draft: Draft, ctx: PrepareContext): Promise<PreparedMedia[]> {
    if (this.error) throw this.error;
    if (this.short) throw new KitError("Carrossel derivado com 2 slides; o mínimo é 5", "CAROUSEL_TOO_SHORT");
    const dir = join(ctx.outDir, "carrossel");
    mkdirSync(dir, { recursive: true });
    const slides: PreparedMedia[] = Array.from({ length: 6 }, (_, i) => {
      const file = join(dir, `slide-${i + 1}.png`);
      writeFileSync(file, "png");
      return { type: "image", localPath: file, platform: "threads", width: 1080, height: 1350, thirdParty: false };
    });
    const pdf = join(dir, "carrossel.pdf");
    writeFileSync(pdf, "pdf");
    return [...slides, { type: "document", localPath: pdf, platform: "linkedin", title: draft.headline.trim(), thumbnailPath: slides[0]!.localPath, thirdParty: false }];
  }
}

describe("edição depois do carrossel", () => {
  it("editar o corpo mantém as 6 imagens de Threads e o PDF, sem publication", async () => {
    const preparer = new EditingPreparer();
    const t = setup({ preparer, profile: perfil() as never });
    const id = await pendingItem(t);
    await t.app.generateCarousel(id);
    t.store.setDraft(id, { ...t.store.get(id)!.draft!, body: BODY });
    await t.app.reprepare(id);

    const item = t.store.get(id)!;
    expect(item.status).toBe("pending_approval");
    expect(item.prepared.filter((m) => m.type === "image" && m.platform === "threads")).toHaveLength(6);
    expect(item.prepared.filter((m) => m.type === "document" && m.platform === "linkedin")).toHaveLength(1);
    expect(t.store.publicationsOf(id)).toHaveLength(0);
  });

  it("texto curto depois da edição volta para a mídia original com o aviso", async () => {
    const preparer = new EditingPreparer();
    const t = setup({ preparer, profile: perfil() as never });
    const id = await pendingItem(t);
    await t.app.generateCarousel(id);
    preparer.short = true;
    t.store.setDraft(id, { ...t.store.get(id)!.draft!, body: "Curto." });
    await t.app.reprepare(id);

    const item = t.store.get(id)!;
    expect(item.status).toBe("pending_approval");
    expect(item.prepared).toHaveLength(1);
    expect(item.prepared[0]).toMatchObject({ type: "image", localPath: join(t.bundle.dataDir, "media", id, "card.png") });
    expect(t.notifier.notices).toContain("⚠️ Texto curto para carrossel depois da edição (2 slides, mínimo 5). O post voltou para a mídia original.");
    expect(t.store.publicationsOf(id)).toHaveLength(0);
  });

  it("erro comum ao refazer o carrossel volta para a mídia normal com aviso", async () => {
    const preparer = new EditingPreparer();
    const t = setup({ preparer, profile: perfil() as never });
    const id = await pendingItem(t);
    await t.app.generateCarousel(id);
    preparer.error = new Error("satori falhou");
    t.store.setDraft(id, { ...t.store.get(id)!.draft!, body: BODY });
    await t.app.reprepare(id);

    const item = t.store.get(id)!;
    expect(item.status).toBe("pending_approval");
    expect(item.prepared).toHaveLength(1);
    expect(item.prepared[0]).toMatchObject({ type: "image", localPath: join(t.bundle.dataDir, "media", id, "card.png") });
    expect(item.prepared.some((m) => m.type === "document")).toBe(false);
    expect(t.notifier.notices).toContain("⚠️ Não consegui refazer o carrossel (satori falhou). O post voltou para a mídia original.");
  });

  it("regenerate de item com carrossel usa o rascunho novo e mantém 6 imagens e 1 PDF", async () => {
    const preparer = new EditingPreparer();
    const llm = new FakeLlm({ curator: [okDraft(), okDraft({ headline: "Título novo", body: BODY })] });
    const t = setup({ preparer, llm, profile: perfil() as never });
    const id = await pendingItem(t);
    await t.app.generateCarousel(id);
    await t.app.regenerate(id, "mais direto");

    const item = t.store.get(id)!;
    expect(item.status).toBe("pending_approval");
    expect(item.draft!.headline).toBe("Título novo");
    expect(item.prepared.filter((m) => m.type === "image" && m.platform === "threads")).toHaveLength(6);
    const doc = item.prepared.find((m) => m.type === "document")!;
    expect(doc).toMatchObject({ platform: "linkedin", title: "Título novo" });
    expect(t.store.publicationsOf(id)).toHaveLength(0);
    expect(t.notifier.approvals).toHaveLength(3); // inicial, carrossel e refeito
  });

  it("regenerate de item sem carrossel segue o prepare normal", async () => {
    const preparer = new EditingPreparer();
    const llm = new FakeLlm({ curator: [okDraft(), okDraft({ headline: "Outro título", body: BODY })] });
    const t = setup({ preparer, llm, profile: perfil() as never });
    const id = await pendingItem(t);
    await t.app.regenerate(id, "de novo");
    const item = t.store.get(id)!;
    expect(item.status).toBe("pending_approval");
    expect(item.prepared).toHaveLength(1);
    expect(item.prepared.some((m) => m.type === "document")).toBe(false);
    expect(t.notifier.notices).toHaveLength(0);
  });

  it("regenerate com texto novo curto volta para a mídia normal com aviso", async () => {
    const preparer = new EditingPreparer();
    const llm = new FakeLlm({ curator: [okDraft(), okDraft({ headline: "Curto", body: "Curto." })] });
    const t = setup({ preparer, llm, profile: perfil() as never });
    const id = await pendingItem(t);
    await t.app.generateCarousel(id);
    preparer.short = true;
    await t.app.regenerate(id, "encurta");

    const item = t.store.get(id)!;
    expect(item.status).toBe("pending_approval");
    expect(item.prepared).toHaveLength(1);
    expect(item.prepared.some((m) => m.type === "document")).toBe(false);
    expect(t.notifier.notices.at(-1)).toBe("⚠️ Texto curto para carrossel depois da edição (2 slides, mínimo 5). O post voltou para a mídia original.");
  });

  it("item sem carrossel continua no prepare normal", async () => {
    const preparer = new EditingPreparer();
    const t = setup({ preparer, profile: perfil() as never });
    const id = await pendingItem(t);
    await t.app.reprepare(id);
    expect(t.store.get(id)!.prepared).toHaveLength(1);
    expect(t.notifier.notices).toHaveLength(0);
  });
});

describe("fallback de carrossel no publish", () => {
  const doc = { type: "document" as const, localPath: "/tmp/x/carrossel.pdf", platform: "linkedin", title: "Título", thumbnailPath: "/tmp/x/slide-1.png", thirdParty: false };
  const slides = [1, 2].map((n) => ({ type: "image" as const, localPath: `/tmp/x/slide-${n}.png`, platform: "threads", width: 1080, height: 1350, thirdParty: false }));

  async function approved(t: ReturnType<typeof setup>, prepared: PreparedMedia[]) {
    const a = (await t.app.addManual("texto manual para o fallback do carrossel"))!.item!;
    await t.app.runPipeline();
    t.store.setPrepared(a.id, prepared);
    return a.id;
  }

  it("recusa explícita do carrossel: tenta de novo sem mídia, grava note e error fica NULL", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [doc]);
    const pub = new ScriptedPublisher((n) => {
      if (n === 1) throw new PublishError("Buffer: LinkedIn recusou o documento", { rejected: true });
    });
    const out = await appWith(t, pub).approve(id);
    expect(pub.calls).toHaveLength(2);
    expect(pub.calls[1]!.media).toEqual([]);
    expect(pub.calls[1]!.text).toBe(pub.calls[0]!.text);
    expect(out[0]).toMatchObject({ platform: "linkedin", kind: "buffer" });
    expect(t.store.publicationsOf(id)[0]).toMatchObject({ status: "scheduled", error: null, note: "carrossel recusado; saiu como texto" });
    expect(t.store.publicationsOnDay("linkedin", dayKey(t.clock.now(), t.bundle.profile.timezone))).toBe(1);
    expect(t.notifier.notices).toContain("⚠️ LinkedIn: o carrossel foi recusado (LinkedIn recusou o documento). O post saiu como texto.");
    expect(t.store.get(id)!.status).toBe("published");
  });

  it("se a segunda tentativa também falhar, a publication fica failed com error e sem note", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [doc]);
    const pub = new ScriptedPublisher(() => {
      throw new PublishError("Buffer: recusado de novo", { rejected: true });
    });
    const out = await appWith(t, pub).approve(id);
    expect(pub.calls).toHaveLength(2);
    expect(out[0]).toMatchObject({ platform: "linkedin", kind: "failed" });
    expect(t.store.publicationsOf(id)[0]).toMatchObject({ status: "failed", error: "Buffer: recusado de novo", note: null });
  });

  it("slides de Threads também caem para texto quando o carrossel é recusado", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "threads", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, slides);
    const pub = new ScriptedPublisher((n) => {
      if (n === 1) throw new PublishError("Buffer: Threads não aceita álbum", { rejected: true });
    });
    const out = await appWith(t, pub).approve(id);
    expect(pub.calls).toHaveLength(2);
    expect(pub.calls[1]!.media).toEqual([]);
    expect(out[0]).toMatchObject({ kind: "buffer" });
    expect(t.notifier.notices).toContain("⚠️ Threads: o carrossel foi recusado (Threads não aceita álbum). O post saiu como texto.");
  });

  it("rate limit entra em espera em vez de falhar", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [doc]);
    const pub = new ScriptedPublisher(() => {
      throw new PublishError("Buffer: muitas requisições", { retryAfterSec: 60 });
    });
    const out = await appWith(t, pub).approve(id);
    expect(pub.calls).toHaveLength(1);
    expect(out[0]).toMatchObject({ platform: "linkedin", kind: "queued" });
    expect(t.store.publicationsOf(id)[0]).toMatchObject({ status: "queued" });
    expect(t.notifier.notices.join("\n")).toContain("limite de requisições");
  });

  it.each([
    ["fatal", new PublishError("Buffer: canal desconectado", { fatal: true })],
    ["erro comum", new Error("rede caiu")],
  ])("%s não cai para texto: falha como antes", async (_nome, err) => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [doc]);
    const pub = new ScriptedPublisher(() => {
      throw err;
    });
    const out = await appWith(t, pub).approve(id);
    expect(pub.calls).toHaveLength(1);
    expect(out[0]).toMatchObject({ platform: "linkedin", kind: "failed" });
    expect(t.store.publicationsOf(id)[0]).toMatchObject({ status: "failed" });
    const definitiva = err instanceof PublishError && err.opts.fatal === true;
    expect(t.notifier.notices.filter((n) => n.includes("falha definitiva"))).toHaveLength(definitiva ? 1 : 0);
  });

  it.each([
    ["timeout/rede", new PublishError("Buffer: falha de rede (fetch failed)")],
    ["5xx", new PublishError("Buffer respondeu HTTP 503")],
    ["resposta vazia", new PublishError("Buffer: createPost não devolveu o post")],
  ])("%s sem rejected não tenta de novo: uma chamada e failed", async (_nome, err) => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [doc]);
    const pub = new ScriptedPublisher(() => {
      throw err;
    });
    const out = await appWith(t, pub).approve(id);
    expect(pub.calls).toHaveLength(1);
    expect(out[0]).toMatchObject({ platform: "linkedin", kind: "failed" });
    expect(t.store.publicationsOf(id)[0]).toMatchObject({ status: "failed", note: null });
    expect(t.notifier.notices).toHaveLength(0);
  });

  it("item sem carrossel não tenta de novo", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [{ type: "image", localPath: "/tmp/x/card.png", thirdParty: false }]);
    const pub = new ScriptedPublisher(() => {
      throw new PublishError("Buffer: imagem recusada");
    });
    const out = await appWith(t, pub).approve(id);
    expect(pub.calls).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "failed" });
  });

  it("releaseDue não tenta de novo sem mídia quando o erro é fatal", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [doc]);
    t.store.transition(id, "approved");
    t.store.addPublication({ itemId: id, platform: "linkedin", publisher: "buffer", status: "queued", scheduledAt: "2026-11-14T14:00:00.000Z" });
    const pub = new ScriptedPublisher(() => {
      throw new PublishError("Buffer: canal desconectado", { fatal: true });
    });
    expect(await appWith(t, pub).releaseDue()).toBe("fila: 0 enviado(s), 1 com falha");
    expect(pub.calls).toHaveLength(1);
    expect(t.store.publicationsOf(id)[0]).toMatchObject({ status: "failed", error: "Buffer: canal desconectado", note: null });
    expect(t.notifier.notices.filter((n) => n.includes("falha definitiva"))).toHaveLength(1);
  });

  it("releaseDue sem recusa explícita não tenta de novo", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [doc]);
    t.store.transition(id, "approved");
    t.store.addPublication({ itemId: id, platform: "linkedin", publisher: "buffer", status: "queued", scheduledAt: "2026-11-14T14:00:00.000Z" });
    const pub = new ScriptedPublisher(() => {
      throw new PublishError("Buffer respondeu HTTP 502");
    });
    expect(await appWith(t, pub).releaseDue()).toBe("fila: 0 enviado(s), 1 com falha");
    expect(pub.calls).toHaveLength(1);
    expect(t.store.publicationsOf(id)[0]).toMatchObject({ status: "failed", error: "Buffer respondeu HTTP 502", note: null });
  });

  it("releaseDue também cai para texto quando o carrossel é recusado", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [doc]);
    t.store.transition(id, "approved");
    t.store.addPublication({ itemId: id, platform: "linkedin", publisher: "buffer", status: "queued", scheduledAt: "2026-11-14T14:00:00.000Z" });
    const pub = new ScriptedPublisher((n) => {
      if (n === 1) throw new PublishError("Buffer: documento recusado na fila", { rejected: true });
    });
    expect(await appWith(t, pub).releaseDue()).toBe("fila: 1 enviado(s), 0 com falha");
    expect(pub.calls).toHaveLength(2);
    expect(pub.calls[1]!.media).toEqual([]);
    expect(t.store.publicationsOf(id)[0]).toMatchObject({ status: "scheduled", error: null, note: "carrossel recusado; saiu como texto" });
    expect(t.notifier.notices).toContain("⚠️ LinkedIn: o carrossel foi recusado (documento recusado na fila). O post saiu como texto.");
  });
});
