import { mkdirSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PublishError, type PreparedMedia, type PublishRequest, type PublishResult, type Publisher } from "@auto-curator/contracts";
import { App, StaticPromptProvider } from "../src/index.js";
import { FakeLlm, okDraft } from "../src/testing.js";
import { setup } from "./helpers.js";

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

async function pendingItem(t: ReturnType<typeof setup>, body = BODY): Promise<string> {
  const a = (await t.app.addManual("texto manual para o carrossel de teste"))!.item!;
  await t.app.runPipeline();
  t.store.setDraft(a.id, { ...t.store.get(a.id)!.draft!, body });
  return a.id;
}

describe("🧩 Carrossel no App", () => {
  it("gera N imagens e 1 PDF, não publica e volta o item para pending_approval", async () => {
    const t = setup({ llm: new FakeLlm({ curator: okDraft({ body: BODY }) }), profile: perfil() as never });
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
    for (const m of item.prepared) expect(existsSync(m.localPath)).toBe(true);
    expect(t.store.publicationsOf(id)).toHaveLength(0);
    expect(t.notifier.approvals).toHaveLength(2); // card inicial + card com o carrossel
    expect(t.notifier.notices).toHaveLength(0);
  }, 120000);

  it("gerar de novo substitui a lista preparada e não acumula arquivo nem publication", async () => {
    const t = setup({ llm: new FakeLlm({ curator: okDraft({ body: BODY }) }), profile: perfil() as never });
    const id = await pendingItem(t);
    await t.app.generateCarousel(id);
    const first = t.store.get(id)!.prepared.map((m) => m.localPath);
    await t.app.generateCarousel(id);
    const again = t.store.get(id)!.prepared;
    expect(again.map((m) => m.localPath)).toEqual(first);
    const dir = join(t.bundle.dataDir, "media", id, "carrossel");
    expect(readdirSync(dir).sort()).toEqual(["carrossel.pdf", "slide-1.png", "slide-2.png", "slide-3.png", "slide-4.png", "slide-5.png", "slide-6.png"]);
    expect(t.store.publicationsOf(id)).toHaveLength(0);
  }, 120000);

  it("texto curto não gera nada e avisa com o total derivado", async () => {
    const t = setup({ llm: new FakeLlm({ curator: okDraft({ body: "Curto." }) }), profile: perfil() as never });
    const id = await pendingItem(t, "Curto.");
    const antes = t.store.get(id)!.prepared;
    await t.app.generateCarousel(id);
    expect(t.store.get(id)!.prepared).toEqual(antes);
    expect(t.notifier.notices.at(-1)).toBe("⚠️ Texto curto para carrossel: deu 2 slides, o mínimo é 5. O post segue como está.");
    expect(t.notifier.approvals).toHaveLength(1);
  });

  it("erro de render mantém o prepared e avisa", async () => {
    const t = setup({ llm: new FakeLlm({ curator: okDraft({ body: BODY }) }), profile: perfil() as never });
    const id = await pendingItem(t);
    const antes = t.store.get(id)!.prepared;
    const outDir = join(t.bundle.dataDir, "media", id, "carrossel");
    mkdirSync(join(t.bundle.dataDir, "media", id), { recursive: true });
    writeFileSync(outDir, "sou um arquivo, não uma pasta");
    await t.app.generateCarousel(id);
    expect(t.store.get(id)!.prepared).toEqual(antes);
    expect(t.notifier.notices.at(-1)).toMatch(/^⚠️ Carrossel não gerado \(.+\)\. O post continua como está\.$/);
    expect(t.notifier.approvals).toHaveLength(1);
  });

  it("item que não está em pending_approval é recusado", async () => {
    const t = setup({ llm: new FakeLlm({ curator: okDraft({ body: BODY }) }), profile: perfil() as never });
    const id = await pendingItem(t);
    t.store.transition(id, "approved");
    await expect(t.app.generateCarousel(id)).rejects.toThrow(/já está em approved/);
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

  it("PublishError não fatal recusa o carrossel: tenta de novo sem mídia e registra a nota", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [doc]);
    const pub = new ScriptedPublisher((n) => {
      if (n === 1) throw new PublishError("Buffer: LinkedIn recusou o documento");
    });
    const out = await appWith(t, pub).approve(id);
    expect(pub.calls).toHaveLength(2);
    expect(pub.calls[1]!.media).toEqual([]);
    expect(pub.calls[1]!.text).toBe(pub.calls[0]!.text);
    expect(out[0]).toMatchObject({ platform: "linkedin", kind: "buffer" });
    expect(t.store.publicationsOf(id)[0]).toMatchObject({ status: "scheduled", error: "carrossel recusado; saiu como texto" });
    expect(t.notifier.notices).toContain("⚠️ LinkedIn: o carrossel foi recusado (LinkedIn recusou o documento). O post saiu como texto.");
    expect(t.store.get(id)!.status).toBe("published");
  });

  it("slides de Threads também caem para texto quando o carrossel é recusado", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "threads", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, slides);
    const pub = new ScriptedPublisher((n) => {
      if (n === 1) throw new PublishError("Buffer: Threads não aceita álbum");
    });
    const out = await appWith(t, pub).approve(id);
    expect(pub.calls).toHaveLength(2);
    expect(pub.calls[1]!.media).toEqual([]);
    expect(out[0]).toMatchObject({ kind: "buffer" });
    expect(t.notifier.notices).toContain("⚠️ Threads: o carrossel foi recusado (Threads não aceita álbum). O post saiu como texto.");
  });

  it.each([
    ["fatal", new PublishError("Buffer: canal desconectado", { fatal: true })],
    ["rate limit", new PublishError("Buffer: muitas requisições", { retryAfterSec: 60 })],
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

  it("releaseDue também cai para texto quando o carrossel é recusado", async () => {
    const t = setup({ profile: { ...perfil(), destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const id = await approved(t, [doc]);
    t.store.transition(id, "approved");
    t.store.addPublication({ itemId: id, platform: "linkedin", publisher: "buffer", status: "queued", scheduledAt: "2026-11-14T14:00:00.000Z" });
    const pub = new ScriptedPublisher((n) => {
      if (n === 1) throw new PublishError("Buffer: documento recusado na fila");
    });
    expect(await appWith(t, pub).releaseDue()).toBe("fila: 1 enviado(s), 0 com falha");
    expect(pub.calls).toHaveLength(2);
    expect(pub.calls[1]!.media).toEqual([]);
    expect(t.store.publicationsOf(id)[0]).toMatchObject({ status: "scheduled", error: "carrossel recusado; saiu como texto" });
    expect(t.notifier.notices).toContain("⚠️ LinkedIn: o carrossel foi recusado (documento recusado na fila). O post saiu como texto.");
  });
});
