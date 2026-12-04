import { describe, expect, it } from "vitest";
import { PublishError, type Item, type MediaHost, type MediaUpload, type Publication } from "@auto-curator/contracts";
import { applyRetention, estimateBufferStatusCalls, planRetention, pollBufferStatuses } from "../src/index.js";
import { Store } from "../src/index.js";
import { FakePublisher } from "../src/testing.js";
import { setup } from "./helpers.js";

const now = new Date("2026-11-14T15:00:00.000Z");
const config = { enabled: true, dryRun: true, intervalMinutes: 360, hostMaxDays: null, bufferStatusDailyCap: 100 };

const item = (over: Partial<Item> = {}): Item =>
  ({
    id: "i1",
    status: "approved",
    prepared: [{ type: "image", localPath: "/midia/i1/a.png", thirdParty: false }],
    media: [],
    updatedAt: "2026-11-14T10:00:00.000Z",
    ...over,
  }) as unknown as Item;

const pub = (over: Partial<Publication> = {}): Publication => ({
  id: "p1",
  itemId: "i1",
  platform: "linkedin",
  publisher: "manual",
  externalId: null,
  mode: "draft",
  status: "manual",
  scheduledAt: null,
  error: null,
  note: null,
  createdAt: "2026-11-14T10:00:00.000Z",
  ...over,
});

const upload = (over: Partial<MediaUpload> = {}): MediaUpload => ({
  itemId: "i1",
  localPath: "/midia/i1/a.png",
  url: "https://cdn.test/a.png",
  host: "r2",
  createdAt: "2026-11-14T10:00:00.000Z",
  ...over,
});

describe("retenção: plano", () => {
  it("rejeitado e descartado apagam o local na hora", () => {
    for (const status of ["rejected", "skipped"] as const) {
      const plan = planRetention({ item: item({ status }), publications: [], uploads: [], config, now });
      expect(plan.action).toBe("delete");
      expect(plan.deleteLocal).toEqual(["/midia/i1/a.png"]);
    }
  });

  it("aprovado sem Buffer apaga 24h depois do último uso", () => {
    const wait = planRetention({ item: item(), publications: [pub()], uploads: [], config, now });
    expect(wait.action).toBe("wait");
    expect(wait.deleteAt).toBe("2026-11-15T10:00:00.000Z");

    const later = new Date("2026-11-15T11:00:00.000Z");
    const del = planRetention({ item: item(), publications: [pub()], uploads: [], config, now: later });
    expect(del.action).toBe("delete");
    expect(del.deleteLocal).toEqual(["/midia/i1/a.png"]);
  });

  it("aprovado manual com queued ou failed fica guardado", () => {
    for (const status of ["queued", "failed"] as const) {
      const plan = planRetention({ item: item(), publications: [pub({ status })], uploads: [], config, now });
      expect(plan.action).toBe("keep");
      expect(plan.deleteLocal).toEqual([]);
      expect(plan.reason).toContain(status);
    }
  });

  it("failed com pacote manual conta as 24h a partir do envio", () => {
    const failedPub = pub({ id: "pf", status: "failed" });
    const del = planRetention({
      item: item(),
      publications: [failedPub],
      uploads: [upload({ createdAt: "2026-11-10T10:00:00.000Z" })],
      config,
      now,
      manualSent: { pf: "2026-11-13T10:00:00.000Z" }, // 29h antes
    });
    expect(del.action).toBe("delete");
    expect(del.deleteLocal).toEqual(["/midia/i1/a.png"]);
    expect(del.deleteHost).toEqual([{ host: "r2", url: "https://cdn.test/a.png" }]);

    const wait = planRetention({ item: item(), publications: [failedPub], uploads: [], config, now, manualSent: { pf: "2026-11-14T13:00:00.000Z" } });
    expect(wait.action).toBe("wait");
    expect(wait.deleteAt).toBe("2026-11-15T13:00:00.000Z");
  });

  it("failed sem pacote manual continua guardado; queued com pacote também", () => {
    const noPackage = planRetention({ item: item(), publications: [pub({ id: "pf", status: "failed" })], uploads: [], config, now });
    expect(noPackage.action).toBe("keep");
    expect(noPackage.reason).toContain("sem pacote manual");

    const queued = planRetention({ item: item(), publications: [pub({ id: "pq", status: "queued" })], uploads: [], config, now, manualSent: { pq: "2026-11-13T10:00:00.000Z" } });
    expect(queued.action).toBe("keep");
    expect(queued.reason).toContain("queued");
  });

  it("Buffer pending mantém; saída só apaga 24h depois", () => {
    const bufferPub = [pub({ publisher: "buffer", status: "scheduled", externalId: "e1" })];
    const pending = planRetention({ item: item(), publications: bufferPub, uploads: [], buffer: { state: "pending", checkedAt: now.toISOString() }, config, now });
    expect(pending.action).toBe("keep");

    const exitAt = "2026-11-14T16:00:00.000Z";
    const wait = planRetention({ item: item(), publications: bufferPub, uploads: [], buffer: { state: "published", checkedAt: exitAt }, config, now });
    expect(wait.action).toBe("wait");
    expect(wait.deleteAt).toBe("2026-11-15T16:00:00.000Z");

    const del = planRetention({ item: item(), publications: bufferPub, uploads: [], buffer: { state: "deleted", checkedAt: exitAt }, config, now: new Date("2026-11-15T17:00:00.000Z") });
    expect(del.action).toBe("delete");
  });

  it("usa a data de publicação do Buffer; checkedAt é só fallback", () => {
    const bufferPub = [pub({ publisher: "buffer", status: "published", externalId: "e1" })];
    const old = planRetention({
      item: item(),
      publications: bufferPub,
      uploads: [],
      config,
      now,
      buffer: { state: "published", checkedAt: now.toISOString(), publishedAt: "2026-11-12T10:00:00.000Z" },
    });
    expect(old.action).toBe("delete");

    const recent = planRetention({
      item: item(),
      publications: bufferPub,
      uploads: [],
      config,
      now,
      buffer: { state: "published", checkedAt: "2026-11-13T10:00:00.000Z", publishedAt: "2026-11-14T08:00:00.000Z" },
    });
    expect(recent.action).toBe("wait");
    expect(recent.deleteAt).toBe("2026-11-15T08:00:00.000Z");

    const fallback = planRetention({
      item: item(),
      publications: bufferPub,
      uploads: [],
      config,
      now,
      buffer: { state: "published", checkedAt: "2026-11-12T10:00:00.000Z" },
    });
    expect(fallback.action).toBe("delete");
  });

  it("status desconhecido fica guardado e avisa uma vez após 72h", () => {
    const bufferPub = [pub({ publisher: "buffer", status: "scheduled", externalId: "e1" })];
    const since = "2026-11-11T10:00:00.000Z"; // 77h antes
    const first = planRetention({ item: item(), publications: bufferPub, uploads: [], buffer: { state: "unknown" }, config, now, unknownSince: since });
    expect(first.action).toBe("keep");
    expect(first.notify).toContain("72h");

    const again = planRetention({ item: item(), publications: bufferPub, uploads: [], buffer: { state: "unknown" }, config, now, unknownSince: since, unknownNotifiedAt: since });
    expect(again.notify).toBeUndefined();
  });

  it("enabled=false não apaga nada", () => {
    const plan = planRetention({ item: item({ status: "rejected" }), publications: [], uploads: [upload()], config: { ...config, enabled: false }, now });
    expect(plan).toEqual({ action: "keep", deleteLocal: [], deleteHost: [], reason: "retenção desligada" });
  });

  it("hostMaxDays apaga só a cópia do host vencida, depois que o post saiu", () => {
    const bufferPub = [pub({ publisher: "buffer", status: "published", externalId: "e1" })];
    const exited = planRetention({
      item: item(),
      publications: bufferPub,
      uploads: [upload({ createdAt: "2026-11-13T10:00:00.000Z" })],
      config: { ...config, hostMaxDays: 1 },
      now,
      buffer: { state: "published", checkedAt: "2026-11-14T14:00:00.000Z" },
    });
    expect(exited.action).toBe("wait");
    expect(exited.deleteHost).toEqual([{ host: "r2", url: "https://cdn.test/a.png" }]);
    expect(exited.deleteLocal).toEqual([]);
  });

  it("queued ou failed sem pacote nunca perde a cópia no host por hostMaxDays", () => {
    const oldUpload = [upload({ createdAt: "2026-11-13T10:00:00.000Z" })];
    for (const publication of [pub({ status: "queued" as const }), pub({ status: "failed" as const })]) {
      const plan = planRetention({ item: item(), publications: [publication], uploads: oldUpload, config: { ...config, hostMaxDays: 1 }, now });
      expect(plan.action).toBe("keep");
      expect(plan.deleteHost).toEqual([]);
      expect(plan.deleteLocal).toEqual([]);
    }
    const pending = planRetention({
      item: item(),
      publications: [pub({ publisher: "buffer", status: "scheduled", externalId: "e1" })],
      uploads: oldUpload,
      config: { ...config, hostMaxDays: 1 },
      now,
      buffer: { state: "pending" },
    });
    expect(pending.deleteHost).toEqual([]);
  });
});

describe("retenção: aplicar", () => {
  it("remove no host só quando o host tem remove", async () => {
    const removed: string[] = [];
    const r2: MediaHost & { remove: (u: string) => Promise<void> } = { name: "r2", supports: () => true, upload: async () => "x", remove: async (u) => void removed.push(u) };
    const imgbb: MediaHost = { name: "imgbb", supports: () => true, upload: async () => "y" };
    const local: string[] = [];
    const plan = planRetention({
      item: item({ status: "rejected" }),
      publications: [],
      uploads: [upload({ host: "r2", url: "https://r2/a" }), upload({ host: "imgbb", url: "https://imgbb/b" })],
      config,
      now,
    });
    const res = await applyRetention(plan, { hosts: { r2, imgbb }, removeLocal: (p) => void local.push(p) });
    expect(res).toEqual({ localDeleted: 1, hostDeleted: 1, hostSkipped: 1 });
    expect(removed).toEqual(["https://r2/a"]);
    expect(local).toEqual(["/midia/i1/a.png"]);
  });
});

describe("retenção: consulta ao Buffer", () => {
  it("429 pausa a varredura e devolve o horário", async () => {
    let calls = 0;
    const r = await pollBufferStatuses({
      status: async () => {
        calls++;
        throw new PublishError("Buffer: rate limit", { retryAfterSec: 60, fatal: true });
      },
      queries: [
        { itemId: "i1", externalId: "e1" },
        { itemId: "i2", externalId: "e2" },
        { itemId: "i3", externalId: "e3" },
      ],
      dailyCap: 100,
      now,
    });
    expect(calls).toBe(1);
    expect(r.results).toEqual([]);
    expect(r.pausedUntil).toBe("2026-11-14T15:01:00.000Z");
    expect(r.skipped).toBe(3);
  });

  it("respeita o teto diário", async () => {
    const r = await pollBufferStatuses({
      status: async () => ({ status: "pending" }),
      queries: [
        { itemId: "i1", externalId: "e1" },
        { itemId: "i2", externalId: "e2" },
      ],
      dailyCap: 1,
      now,
    });
    expect(r.results).toHaveLength(1);
    expect(r.skipped).toBe(1);
  });

  it("estimativa de pior caso: 3 páginas por ciclo, 4 e 20 posts, com 206 já gastas", () => {
    const four = estimateBufferStatusCalls(4, { spent30Days: 206 });
    expect(four).toMatchObject({
      publish: 4, statusBatch: 36, perDay: 40, per30Days: 1200,
      spent30Days: 206, headroom30Days: 1800, headroomAfterSpent30Days: 1594,
    });
    const twenty = estimateBufferStatusCalls(20, { spent30Days: 206 });
    expect(twenty).toMatchObject({
      publish: 20, statusBatch: 36, perDay: 56, per30Days: 1680,
      headroom30Days: 1320, headroomAfterSpent30Days: 1114,
    });
    const twoPages = estimateBufferStatusCalls(4, { batchCallsPerOrg: 2 });
    expect(twoPages).toMatchObject({ statusBatch: 24, perDay: 28, per30Days: 840, headroom30Days: 2160 });
    expect(four.note).toContain("3 páginas");
  });

  it("lote: uma chamada para todos os ids do ciclo", async () => {
    let calls = 0;
    const r = await pollBufferStatuses({
      statuses: async (ids) => {
        calls++;
        expect(ids).toEqual(["e1", "e2", "e3"]);
        return new Map([["e1", "published"], ["e3", "pending"]]);
      },
      queries: [
        { itemId: "i1", externalId: "e1" },
        { itemId: "i2", externalId: "e2" },
        { itemId: "i3", externalId: "e3" },
      ],
      dailyCap: 60,
      now,
    });
    expect(calls).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.results.map((x) => x.status)).toEqual(["published", "unknown", "pending"]);
    expect(r.skipped).toBe(0);
  });

  it("lote conta cada página, repassa o orçamento e registra páginas/pendentes", async () => {
    const budgets: (number | undefined)[] = [];
    const pageLimits: (number | undefined)[] = [];
    const logs: string[] = [];
    const r = await pollBufferStatuses({
      statuses: async (_ids, opts) => {
        budgets.push(opts?.maxCalls);
        pageLimits.push(opts?.maxPages);
        return { statuses: new Map([["e1", "published"]]), calls: 4, pages: 3, pending: 1, capped: true };
      },
      queries: [
        { itemId: "i1", externalId: "e1" },
        { itemId: "i2", externalId: "e2" },
      ],
      dailyCap: 10,
      usedToday: 4,
      now,
      log: (m) => void logs.push(m),
    });
    expect(budgets).toEqual([6]);
    expect(pageLimits).toEqual([3]);
    expect(r.calls).toBe(4);
    expect(r.pages).toBe(3);
    expect(r.pending).toBe(1);
    expect(logs).toEqual(["retenção: status em 3 página(s), 1 pendente(s) para o próximo ciclo"]);
    expect(r.results.map((x) => x.status)).toEqual(["published", "unknown"]);
  });

  it("429 no lote pausa e respeita o retry-after", async () => {
    const r = await pollBufferStatuses({
      statuses: async () => {
        throw new PublishError("Buffer: rate limit", { retryAfterSec: 120, fatal: true });
      },
      queries: [{ itemId: "i1", externalId: "e1" }],
      dailyCap: 60,
      now,
    });
    expect(r.pausedUntil).toBe("2026-11-14T15:02:00.000Z");
    expect(r.results).toEqual([]);
    expect(r.calls).toBe(1);
  });

  it("429 no lote conta as requisições já feitas antes do erro", async () => {
    const r = await pollBufferStatuses({
      statuses: async () => {
        throw new PublishError("Buffer: rate limit", { retryAfterSec: 120, fatal: true, calls: 3 });
      },
      queries: [{ itemId: "i1", externalId: "e1" }],
      dailyCap: 60,
      now,
    });
    expect(r.calls).toBe(3);
    expect(r.pausedUntil).toBe("2026-11-14T15:02:00.000Z");
  });
});

describe("releaseDue: falha manda o pacote manual", () => {
  it("publicação failed chama notifier.sendManual", async () => {
    const t = setup({ profile: { destinations: [{ platform: "linkedin", publisher: "buffer", mode: "draft" }] } as never });
    const a = (await t.app.addManual("texto manual para falhar no envio"))!.item!;
    await t.app.runPipeline();
    t.store.transition(a.id, "approved");
    t.store.addPublication({ itemId: a.id, platform: "linkedin", publisher: "buffer", status: "queued", scheduledAt: "2026-11-14T14:00:00.000Z" });
    t.buffer.failWith = new Error("Buffer fora do ar");
    expect(await t.app.releaseDue()).toBe("fila: 0 enviado(s), 1 com falha");
    expect(t.notifier.manuals).toEqual([{ itemId: a.id, platforms: ["linkedin"] }]);
    const failedPub = t.store.publicationsOf(a.id)[0]!;
    expect(t.store.kvGet(`manual-sent:${failedPub.id}`)).toBe("2026-11-14T15:00:00.000Z");
  });
});

describe("store: registro de uploads", () => {
  it("grava uma linha por arquivo/url/host", () => {
    const s = new Store(":memory:");
    s.recordMediaUpload(upload());
    s.recordMediaUpload(upload()); // dedupe
    s.recordMediaUpload(upload({ url: "https://cdn.test/b.png" }));
    expect(s.mediaUploads("i1")).toHaveLength(2);
    s.deleteMediaUpload("i1", "https://cdn.test/a.png");
    expect(s.mediaUploads("i1")).toHaveLength(1);
  });
});
