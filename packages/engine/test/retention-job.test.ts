import { describe, expect, it, vi } from "vitest";
import { PublishError, type MediaHost } from "@auto-curator/contracts";
import { Store, runRetentionJob } from "../src/index.js";
import { fixedClock } from "../src/testing.js";

const now = new Date("2026-11-14T15:00:00.000Z");
const config = { enabled: true, dryRun: true, intervalMinutes: 360, hostMaxDays: null, bufferStatusDailyCap: 60 };
const silent = { info() {}, warn() {}, debug() {}, error() {} };

function storeWithRejected(file = "/midia/i1/a.png"): Store {
  const store = new Store({ path: ":memory:", clock: fixedClock() });
  store.insertRaw(
    {
      dedupeKey: "t:1",
      origin: "manual",
      source: "teste",
      text: "item descartado com mídia local",
      media: [{ type: "image", localPath: file }],
    },
    { status: "rejected", reason: "teste" },
  );
  return store;
}

describe("job da retenção", () => {
  it("enabled=false não planeja nem apaga", async () => {
    const store = storeWithRejected();
    const removeLocal = vi.fn();
    const statuses = vi.fn();
    const r = await runRetentionJob({ store, config: { ...config, enabled: false }, now, logger: silent, removeLocal, buffer: { statuses }, clock: fixedClock() });
    expect(r.mode).toBe("off");
    expect(r.items).toBe(0);
    expect(removeLocal).not.toHaveBeenCalled();
    expect(statuses).not.toHaveBeenCalled();
    expect(r.summary).toContain("desligada");
  });

  it("dry run calcula, loga e não apaga", async () => {
    const store = storeWithRejected();
    const removeLocal = vi.fn();
    const r = await runRetentionJob({ store, config, now, logger: silent, removeLocal, clock: fixedClock() });
    expect(r.mode).toBe("dry-run");
    expect(r.delete).toBe(1);
    expect(r.localFiles).toBe(1);
    expect(r.localDeleted).toBe(0);
    expect(removeLocal).not.toHaveBeenCalled();
    expect(r.summary).toContain("modo dry run");
    expect(r.summary).toContain("1 delete");
  });

  it("modo real apaga só arquivos, nunca o registro do banco", async () => {
    const store = storeWithRejected();
    const item = store.listAll(["rejected"])[0]!;
    const removeLocal = vi.fn();
    const r = await runRetentionJob({ store, config: { ...config, dryRun: false }, now, logger: silent, removeLocal, clock: fixedClock() });
    expect(r.mode).toBe("apply");
    expect(removeLocal).toHaveBeenCalledWith("/midia/i1/a.png");
    expect(r.localDeleted).toBe(1);
    expect(store.get(item.id)).toBeDefined();
    expect(store.listAll(["rejected"])).toHaveLength(1);
  });

  it("falha do host mantém a cópia remota", async () => {
    const store = storeWithRejected();
    const item = store.listAll(["rejected"])[0]!;
    store.recordMediaUpload({ itemId: item.id, localPath: "/midia/i1/a.png", url: "https://cdn.test/a.png", host: "r2", createdAt: now.toISOString() });
    const host: MediaHost = {
      name: "r2",
      supports: () => true,
      upload: async () => "https://cdn.test/a.png",
      remove: async () => {
        throw new Error("host fora do ar");
      },
    };
    const r = await runRetentionJob({ store, config: { ...config, dryRun: false }, now, logger: silent, hosts: { r2: host }, removeLocal: () => {}, clock: fixedClock() });
    expect(r.hostFiles).toBe(1);
    expect(r.hostDeleted).toBe(0);
    expect(store.mediaUploads(item.id)).toHaveLength(1);
  });

  it("429 mantém os arquivos e registra o retry-after", async () => {
    const store = new Store({ path: ":memory:", clock: fixedClock() });
    store.insertRaw(
      { dedupeKey: "t:2", origin: "manual", source: "teste", text: "aprovado", media: [{ type: "image", localPath: "/midia/i2/a.png" }] },
      { status: "approved" },
    );
    const item = store.listAll(["approved"])[0]!;
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "queued", externalId: "e1", scheduledAt: now.toISOString() });
    const removeLocal = vi.fn();
    const r = await runRetentionJob({
      store,
      config: { ...config, dryRun: false },
      now,
      logger: silent,
      removeLocal,
      buffer: {
        statuses: async () => {
          throw new PublishError("rate limit", { retryAfterSec: 120, calls: 1 });
        },
      },
      clock: fixedClock(),
    });
    expect(r.pausedUntil).toBe("2026-11-14T15:02:00.000Z");
    expect(removeLocal).not.toHaveBeenCalled();
    expect(store.kvGet("retention:buffer:paused-until")).toBe("2026-11-14T15:02:00.000Z");
  });

  it("dry run não grava estado em kv nem notifica", async () => {
    const store = new Store({ path: ":memory:", clock: fixedClock() });
    store.insertRaw(
      { dedupeKey: "t:4", origin: "manual", source: "teste", text: "aprovado", media: [{ type: "image", localPath: "/midia/i4/a.png" }] },
      { status: "approved" },
    );
    const item = store.listAll(["approved"])[0]!;
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "queued", externalId: "e4", scheduledAt: now.toISOString() });
    const since = "2026-11-11T10:00:00.000Z"; // 77h antes: passaria do aviso de 72h
    store.kvSet("retention:buffer:unknown-since:e4", since);
    const notifier = { notify: vi.fn() };
    const r = await runRetentionJob({
      store,
      config,
      now,
      logger: silent,
      notifier,
      buffer: { statuses: async () => ({ statuses: new Map([["e4", "unknown"]]), calls: 1, pages: 1, pending: 0 }) },
      clock: fixedClock(),
    });
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(store.kvGet("retention:buffer:state:e4")).toBeUndefined();
    expect(store.kvGet("retention:buffer:unknown-since:e4")).toBe(since);
    // A cota é consumo real e entra mesmo em dry run; o resto do estado não.
    expect(store.kvGet("retention:buffer:calls:2026-11-14")).toBe("1");
    expect(store.kvGet("retention:buffer:paused-until")).toBeUndefined();
    expect(r.delete).toBe(0);
  });

  it("dry run respeita o teto diário contado pelas chamadas reais", async () => {
    const store = new Store({ path: ":memory:", clock: fixedClock() });
    store.insertRaw(
      { dedupeKey: "t:5", origin: "manual", source: "teste", text: "aprovado", media: [{ type: "image", localPath: "/midia/i5/a.png" }] },
      { status: "approved" },
    );
    const item = store.listAll(["approved"])[0]!;
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "queued", externalId: "e5", scheduledAt: now.toISOString() });
    store.kvSet("retention:buffer:calls:2026-11-14", "60");
    const statuses = vi.fn();
    const r = await runRetentionJob({ store, config, now, logger: silent, buffer: { statuses }, clock: fixedClock() });
    expect(statuses).not.toHaveBeenCalled();
    expect(r.bufferCalls).toBe(0);
    expect(store.kvGet("retention:buffer:calls:2026-11-14")).toBe("60");
  });

  it("arquivo local já ausente loga em tom informativo, sem erro", async () => {
    const store = storeWithRejected("/midia/i9/sumiu.png");
    const logger = { info: vi.fn(), warn: vi.fn(), debug() {}, error() {} };
    const r = await runRetentionJob({ store, config: { ...config, dryRun: false }, now, logger, clock: fixedClock() });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info.mock.calls.some(([m]) => String(m).includes("arquivo local já ausente"))).toBe(true);
    expect(r.mode).toBe("apply");
    expect(r.localDeleted).toBe(0);
    expect(r.localAbsent).toBe(1);
    expect(r.summary).toContain("0 local, 1 já ausentes");
  });

  it("status pending no Buffer mantém a mídia", async () => {
    const store = new Store({ path: ":memory:", clock: fixedClock() });
    store.insertRaw(
      { dedupeKey: "t:3", origin: "manual", source: "teste", text: "aprovado", media: [{ type: "image", localPath: "/midia/i3/a.png" }] },
      { status: "approved" },
    );
    const item = store.listAll(["approved"])[0]!;
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "queued", externalId: "e2", scheduledAt: now.toISOString() });
    const removeLocal = vi.fn();
    const r = await runRetentionJob({
      store,
      config: { ...config, dryRun: false },
      now,
      logger: silent,
      removeLocal,
      buffer: { statuses: async () => ({ statuses: new Map([["e2", "queued"]]), calls: 1, pages: 1, pending: 0 }) },
      clock: fixedClock(),
    });
    expect(r.delete).toBe(0);
    expect(removeLocal).not.toHaveBeenCalled();
  });
});
