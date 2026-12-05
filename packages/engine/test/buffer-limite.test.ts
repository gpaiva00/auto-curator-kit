import { describe, expect, it } from "vitest";
import { PublishError, type Item, type PublishRequest, type PublishResult, type Publisher } from "@auto-curator/contracts";
import { App, StaticPromptProvider } from "../src/index.js";
import { setup } from "./helpers.js";

const DEST = (platform: string) => ({ platform, publisher: "buffer", mode: "draft" });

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

async function pendingItem(t: ReturnType<typeof setup>, text = "texto manual para testar o limite do buffer"): Promise<Item> {
  const a = (await t.app.addManual(text))!.item!;
  await t.app.runPipeline();
  return t.store.get(a.id)!;
}

const iso = (ms: number) => new Date(ms).toISOString();

describe("limite do Buffer: approve", () => {
  it("429 guarda hold de 900s, deixa queued e avisa uma vez; nova instância respeita o hold", async () => {
    const t = setup({ profile: { destinations: [DEST("linkedin")] } as never });
    const first = await pendingItem(t, "primeiro post do buffer com 429");
    const pub = new ScriptedPublisher((n) => {
      if (n === 1) throw new PublishError("Buffer: rate limit", { retryAfterSec: 900, fatal: true });
    });
    const app = appWith(t, pub);
    const out = await app.approve(first.id);
    expect(out[0]).toMatchObject({ kind: "queued" });
    const hold = iso(t.clock.now().getTime() + 900_000);
    expect(t.store.publicationsOf(first.id)[0]).toMatchObject({ status: "queued", scheduledAt: hold, error: null });
    expect(t.store.kvGet("buffer:hold-until")).toBe(hold);
    expect(t.notifier.notices).toHaveLength(1);
    expect(t.notifier.notices[0]).toContain("limite de requisições");
    expect(t.notifier.notices[0]).toContain("volta às");

    // Outra instância, mesmo store, antes do horário: nenhuma chamada.
    const second = await pendingItem(t, "segundo post durante o hold");
    const pub2 = new ScriptedPublisher();
    const out2 = await appWith(t, pub2).approve(second.id);
    expect(pub2.calls).toHaveLength(0);
    expect(out2[0]).toMatchObject({ kind: "queued" });
    expect(t.store.publicationsOf(second.id)[0]).toMatchObject({ status: "queued", scheduledAt: hold });
    expect(t.notifier.notices).toHaveLength(1); // mesmo hold não repete o aviso

    // Depois do horário: publica e limpa o kv.
    t.clock.set(new Date(t.clock.now().getTime() + 901_000).toISOString());
    const third = await pendingItem(t, "terceiro post depois do hold");
    const pub3 = new ScriptedPublisher();
    const out3 = await appWith(t, pub3).approve(third.id);
    expect(pub3.calls).toHaveLength(1);
    expect(out3[0]).toMatchObject({ kind: "buffer" });
    expect(t.store.kvGet("buffer:hold-until")).toBeUndefined();
    expect(t.store.kvGet("buffer:hold-notified")).toBeUndefined();
  });

  it("novo hold avisa de novo", async () => {
    const t = setup({ profile: { destinations: [DEST("linkedin")] } as never });
    const pub = new ScriptedPublisher(() => {
      throw new PublishError("Buffer: rate limit", { retryAfterSec: 60, fatal: true });
    });
    const a = await pendingItem(t, "primeiro 429 para o aviso");
    await appWith(t, pub).approve(a.id);
    expect(t.notifier.notices).toHaveLength(1);
    t.clock.set(new Date(t.clock.now().getTime() + 61_000).toISOString());
    const b = await pendingItem(t, "segundo 429 depois do hold");
    await appWith(t, pub).approve(b.id);
    expect(pub.calls).toHaveLength(2);
    expect(t.notifier.notices).toHaveLength(2);
  });

  it("fila cheia (LimitReachedError) segura 2h só no canal e não bloqueia o outro", async () => {
    const t = setup({ profile: { destinations: [DEST("linkedin"), DEST("threads")] } as never });
    const item = await pendingItem(t, "post com fila cheia no linkedin");
    const pub = new ScriptedPublisher((n) => {
      if (n === 1) throw new PublishError("Buffer: linkedin atingiu o limite de posts agendados", { limitReached: true });
    });
    const out = await appWith(t, pub).approve(item.id);
    expect(pub.calls).toHaveLength(2); // linkedin falhou, threads seguiu
    const hold = iso(t.clock.now().getTime() + 2 * 60 * 60 * 1000);
    expect(t.store.publicationsOf(item.id).find((p) => p.platform === "linkedin")).toMatchObject({ status: "queued", scheduledAt: hold });
    expect(t.store.publicationsOf(item.id).find((p) => p.platform === "threads")).toMatchObject({ status: "scheduled" });
    expect(t.store.kvGet("buffer:hold-until:linkedin")).toBe(hold);
    expect(t.store.kvGet("buffer:hold-until")).toBeUndefined();
    expect(t.notifier.notices).toHaveLength(1);
    expect(t.notifier.notices[0]).toContain("limite no LinkedIn");
    expect(t.notifier.notices[0]).toContain("Resposta do Buffer: linkedin atingiu o limite de posts agendados");
  });

  it("itemLabel corta por code point: emoji fora do BMP não vira surrogate solto no aviso", async () => {
    const t = setup({ profile: { destinations: [DEST("linkedin")] } as never });
    const item = await pendingItem(t, "post com emoji no titulo");
    const headline = `${"a".repeat(58)}\u{1D690}${"b".repeat(10)}`;
    t.store.setDraft(item.id, { ...item.draft!, headline });
    const pub = new ScriptedPublisher(() => {
      throw new PublishError("Buffer: rate limit", { retryAfterSec: 900, fatal: true });
    });
    await appWith(t, pub).approve(item.id);
    const msg = t.notifier.notices[0]!;
    expect(msg).toContain(`${"a".repeat(58)}\u{1D690}…`);
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(loneSurrogate.test(msg)).toBe(false);
  });

  it("hold ativo não fura o teto: sem vaga no destino, vai para manual", async () => {
    const t = setup({ profile: { destinations: [{ ...DEST("linkedin"), dailyCap: 1, maxDeferDays: 0 }] } as never });
    const first = await pendingItem(t, "primeiro post que ocupa o teto");
    const pub = new ScriptedPublisher();
    await appWith(t, pub).approve(first.id);
    t.store.kvSet("buffer:hold-until", iso(t.clock.now().getTime() + 900_000));

    const second = await pendingItem(t, "segundo post durante o hold com teto cheio");
    const out = await appWith(t, pub).approve(second.id);
    expect(pub.calls).toHaveLength(1); // só o primeiro publicou
    expect(out[0]).toMatchObject({ kind: "manual" });
    expect(out[0]!.error).toContain("sem vaga");
    expect(t.store.publicationsOf(second.id)[0]).toMatchObject({ status: "manual" });
  });

  it("hold ativo usa o slot quando ele é depois do hold", async () => {
    const t = setup({ profile: { destinations: [{ ...DEST("linkedin"), dailyCap: 4, window: { start: "13:00", end: "16:00" } }] } as never });
    const item = await pendingItem(t, "post durante hold com janela mais tarde");
    t.store.kvSet("buffer:hold-until", iso(t.clock.now().getTime() + 900_000));
    const out = await appWith(t, new ScriptedPublisher()).approve(item.id);
    expect(out[0]).toMatchObject({ kind: "queued", scheduledAt: "2026-11-14T16:00:00.000Z" });
    expect(t.store.publicationsOf(item.id)[0]).toMatchObject({ scheduledAt: "2026-11-14T16:00:00.000Z" });
  });

  it("vários itens em hold esperam em horários diferentes e só o devido sai depois", async () => {
    const t = setup({ profile: { destinations: [{ ...DEST("linkedin"), dailyCap: 4, minIntervalMinutes: 60 }] } as never });
    const hold = iso(t.clock.now().getTime() + 900_000); // 12:15 locais
    t.store.kvSet("buffer:hold-until", hold);
    const pub = new ScriptedPublisher();
    const app = appWith(t, pub);
    const head = [];
    for (let i = 0; i < 3; i++) head.push((await pendingItem(t, `post ${i} em espera escalonada`)).id);
    for (const id of head) await app.approve(id);

    const times = head.map((id) => t.store.publicationsOf(id)[0]!.scheduledAt);
    expect(new Set(times).size).toBe(3);
    expect(times[0]).toBe(hold);
    expect(Date.parse(times[1]!)).toBeGreaterThan(Date.parse(times[0]!));
    expect(Date.parse(times[2]!)).toBeGreaterThan(Date.parse(times[1]!));
    expect(pub.calls).toHaveLength(0);

    // Depois do hold, só o primeiro vence; os outros ficam para os seus horários.
    t.clock.set(new Date(Date.parse(hold) + 60_000).toISOString());
    const pub2 = new ScriptedPublisher();
    expect(await appWith(t, pub2).releaseDue()).toBe("fila: 1 enviado(s), 0 com falha");
    expect(pub2.calls).toHaveLength(1);
    expect(t.store.publicationsOf(head[0]!)[0]).toMatchObject({ status: "scheduled" });
    expect(t.store.publicationsOf(head[1]!)[0]).toMatchObject({ status: "queued" });
    expect(t.store.publicationsOf(head[2]!)[0]).toMatchObject({ status: "queued" });
  });

  it.each([
    ["5xx", new PublishError("Buffer respondeu HTTP 503")],
    ["timeout/rede", new PublishError("Buffer: falha de rede (fetch failed)")],
  ])("%s segue failed, uma chamada, sem hold", async (_nome, err) => {
    const t = setup({ profile: { destinations: [DEST("linkedin")] } as never });
    const item = await pendingItem(t, "post com erro ambíguo no buffer");
    const pub = new ScriptedPublisher(() => {
      throw err;
    });
    const out = await appWith(t, pub).approve(item.id);
    expect(pub.calls).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "failed" });
    expect(t.store.publicationsOf(item.id)[0]).toMatchObject({ status: "failed" });
    expect(t.store.kvGet("buffer:hold-until")).toBeUndefined();
    expect(t.notifier.notices).toHaveLength(0);
  });
});

describe("limite do Buffer: releaseDue", () => {
  async function queued(t: ReturnType<typeof setup>, label: string, platform = "linkedin", at = "2026-11-14T14:00:00.000Z"): Promise<Item> {
    const item = await pendingItem(t, label);
    t.store.transition(item.id, "approved");
    t.store.addPublication({ itemId: item.id, platform, publisher: "buffer", status: "queued", scheduledAt: at });
    return item;
  }

  it("429 no primeiro item: uma chamada, para o laço, reagenda os dois e devolve em espera", async () => {
    const t = setup({ profile: { destinations: [DEST("linkedin")] } as never });
    const a = await queued(t, "primeiro da fila com 429");
    const b = await queued(t, "segundo da fila não deve ser tentado");
    const pub = new ScriptedPublisher((n) => {
      if (n === 1) throw new PublishError("Buffer: rate limit", { retryAfterSec: 900, fatal: true });
    });
    const summary = await appWith(t, pub).releaseDue();
    expect(pub.calls).toHaveLength(1);
    const hold = iso(t.clock.now().getTime() + 900_000);
    expect(summary).toMatch(/^fila: em espera até \d{2}:\d{2}$/);
    expect(t.store.publicationsOf(a.id)[0]).toMatchObject({ status: "queued", scheduledAt: hold });
    expect(t.store.publicationsOf(b.id)[0]).toMatchObject({ status: "queued", scheduledAt: hold });
  });

  it("fila cheia no meio da fila respeita o canal e não tenta os seguintes dele", async () => {
    const t = setup({ profile: { destinations: [DEST("linkedin")] } as never });
    const a = await queued(t, "primeiro da fila cheia");
    const b = await queued(t, "segundo da fila do mesmo canal");
    const pub = new ScriptedPublisher(() => {
      throw new PublishError("Buffer: fila cheia", { limitReached: true });
    });
    const summary = await appWith(t, pub).releaseDue();
    expect(pub.calls).toHaveLength(1);
    const hold = iso(t.clock.now().getTime() + 2 * 60 * 60 * 1000);
    expect(summary).toBe(`fila: em espera até ${new Intl.DateTimeFormat("pt-BR", { timeZone: t.bundle.profile.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(hold))}`);
    expect(t.store.publicationsOf(a.id)[0]).toMatchObject({ status: "queued", scheduledAt: hold });
    expect(t.store.publicationsOf(b.id)[0]).toMatchObject({ status: "queued", scheduledAt: hold });
    expect(t.store.kvGet("buffer:hold-until:linkedin")).toBe(hold);
  });

  it("falha definitiva marca failed e avisa uma vez, sem repetir no ciclo seguinte", async () => {
    const t = setup({ profile: { destinations: [DEST("linkedin")] } as never });
    const a = await queued(t, "post que falha de vez");
    const pub = new ScriptedPublisher(() => {
      throw new PublishError("Buffer: o LinkedIn recusou o texto", { fatal: true });
    });
    const app = appWith(t, pub);
    expect(await app.releaseDue()).toBe("fila: 0 enviado(s), 1 com falha");
    expect(t.store.publicationsOf(a.id)[0]).toMatchObject({ status: "failed" });
    const avisos = () => t.notifier.notices.filter((n) => n.includes("falha definitiva"));
    expect(avisos()).toHaveLength(1);
    expect(avisos()[0]).toContain("LinkedIn");
    expect(avisos()[0]).toContain("recusou o texto");
    await app.releaseDue();
    expect(avisos()).toHaveLength(1);
  });

  it("falha definitiva no approve também avisa", async () => {
    const t = setup({ profile: { destinations: [DEST("linkedin")] } as never });
    const item = await pendingItem(t, "post que falha no approve");
    const pub = new ScriptedPublisher(() => {
      throw new PublishError("Buffer: recusa definitiva no approve", { fatal: true });
    });
    const out = await appWith(t, pub).approve(item.id);
    expect(out[0]).toMatchObject({ kind: "failed" });
    expect(t.store.publicationsOf(item.id)[0]).toMatchObject({ status: "failed" });
    expect(t.notifier.notices.filter((n) => n.includes("falha definitiva"))).toHaveLength(1);
  });

  it("sucesso depois do hold limpa o kv e publica", async () => {
    const t = setup({ profile: { destinations: [DEST("linkedin")] } as never });
    const a = await queued(t, "post que espera o hold");
    t.store.kvSet("buffer:hold-until", "2026-11-14T15:30:00.000Z");
    const pub = new ScriptedPublisher();
    const summary = await appWith(t, pub).releaseDue();
    expect(summary).toMatch(/^fila: em espera até /);
    expect(pub.calls).toHaveLength(0);
    expect(t.store.publicationsOf(a.id)[0]).toMatchObject({ status: "queued", scheduledAt: "2026-11-14T15:30:00.000Z" });

    t.clock.set("2026-11-14T15:31:00.000Z");
    const summary2 = await appWith(t, pub).releaseDue();
    expect(summary2).toBe("fila: 1 enviado(s), 0 com falha");
    expect(pub.calls).toHaveLength(1);
    expect(t.store.publicationsOf(a.id)[0]).toMatchObject({ status: "scheduled" });
    expect(t.store.kvGet("buffer:hold-until")).toBeUndefined();
  });
});
