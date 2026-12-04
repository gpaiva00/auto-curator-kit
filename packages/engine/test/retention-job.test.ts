import { mkdirSync, mkdtempSync, writeFileSync, existsSync, symlinkSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PublishError, type MediaHost } from "@auto-curator/contracts";
import { Store, runRetentionJob } from "../src/index.js";
import { fixedClock } from "../src/testing.js";

const now = new Date("2026-11-14T15:00:00.000Z");
const config = { enabled: true, dryRun: true, intervalMinutes: 360, hostMaxDays: null, bufferStatusDailyCap: 60 };
const silent = { info() {}, warn() {}, debug() {}, error() {} };
const dataDir = mkdtempSync(join(tmpdir(), "ret-job-"));

let seq = 0;
/** Insere um item e aponta a mídia preparada para dentro (ou fora) de data/media/<id>. */
function addItem(store: Store, status: "approved" | "published" | "rejected", opts: { outside?: string } = {}) {
  const item = store.insertRaw({ dedupeKey: `t:${++seq}`, origin: "manual", source: "teste", text: "item" }, { status })!;
  const file = opts.outside ?? join(dataDir, "media", item.id, "a.png");
  store.setPrepared(item.id, [{ type: "image", localPath: file, thirdParty: false }]);
  return { item: store.get(item.id)!, file };
}

const newStore = (): Store => new Store({ path: ":memory:", clock: fixedClock() });
const state = (store: Store, id: string, st: string, checkedAt: string) =>
  store.kvSet(`retention:buffer:state:${id}`, JSON.stringify({ state: st, checkedAt }));
const base = { config, now, logger: silent, dataDir, clock: fixedClock() };

describe("job da retenção", () => {
  it("enabled=false não planeja nem apaga", async () => {
    const store = newStore();
    addItem(store, "rejected");
    const removeLocal = vi.fn();
    const statuses = vi.fn();
    const r = await runRetentionJob({ ...base, store, config: { ...config, enabled: false }, removeLocal, buffer: { statuses } });
    expect(r.mode).toBe("off");
    expect(r.items).toBe(0);
    expect(removeLocal).not.toHaveBeenCalled();
    expect(statuses).not.toHaveBeenCalled();
    expect(r.summary).toContain("desligada");
  });

  it("dry run calcula, loga e não apaga", async () => {
    const store = newStore();
    addItem(store, "rejected");
    const removeLocal = vi.fn();
    const r = await runRetentionJob({ ...base, store, removeLocal });
    expect(r.mode).toBe("dry-run");
    expect(r.delete).toBe(1);
    expect(r.localFiles).toBe(1);
    expect(r.localDeleted).toBe(0);
    expect(removeLocal).not.toHaveBeenCalled();
    expect(r.summary).toContain("modo dry run");
    expect(r.summary).toContain("1 delete");
  });

  it("modo real apaga só arquivos, nunca o registro do banco", async () => {
    const store = newStore();
    const { item, file } = addItem(store, "rejected");
    const removeLocal = vi.fn();
    const r = await runRetentionJob({ ...base, store, config: { ...config, dryRun: false }, removeLocal });
    expect(r.mode).toBe("apply");
    expect(removeLocal).toHaveBeenCalledWith(file);
    expect(r.localDeleted).toBe(1);
    expect(store.get(item.id)).toBeDefined();
    expect(store.listAll(["rejected"])).toHaveLength(1);
  });

  it("falha do host mantém a cópia remota", async () => {
    const store = newStore();
    const { item, file } = addItem(store, "rejected");
    store.recordMediaUpload({ itemId: item.id, localPath: file, url: "https://cdn.test/a.png", host: "r2", createdAt: now.toISOString() });
    const host: MediaHost = {
      name: "r2",
      supports: () => true,
      upload: async () => "https://cdn.test/a.png",
      remove: async () => {
        throw new Error("host fora do ar");
      },
    };
    const r = await runRetentionJob({ ...base, store, config: { ...config, dryRun: false }, hosts: { r2: host }, removeLocal: () => {} });
    expect(r.hostFiles).toBe(1);
    expect(r.hostDeleted).toBe(0);
    expect(store.mediaUploads(item.id)).toHaveLength(1);
  });

  it("429 mantém os arquivos e registra o retry-after", async () => {
    const store = newStore();
    const { item } = addItem(store, "approved");
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "queued", externalId: "e1", scheduledAt: now.toISOString() });
    const removeLocal = vi.fn();
    const r = await runRetentionJob({
      ...base,
      store,
      config: { ...config, dryRun: false },
      removeLocal,
      buffer: {
        statuses: async () => {
          throw new PublishError("rate limit", { retryAfterSec: 120, calls: 1 });
        },
      },
    });
    expect(r.pausedUntil).toBe("2026-11-14T15:02:00.000Z");
    expect(removeLocal).not.toHaveBeenCalled();
    expect(store.kvGet("retention:buffer:paused-until")).toBe("2026-11-14T15:02:00.000Z");
  });

  it("dry run não grava estado em kv nem notifica", async () => {
    const store = newStore();
    const { item } = addItem(store, "approved");
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "queued", externalId: "e4", scheduledAt: now.toISOString() });
    const since = "2026-11-11T10:00:00.000Z"; // 77h antes: passaria do aviso de 72h
    store.kvSet("retention:buffer:unknown-since:e4", since);
    const notifier = { notify: vi.fn() };
    const r = await runRetentionJob({
      ...base,
      store,
      notifier,
      buffer: { statuses: async () => ({ statuses: new Map([["e4", "unknown"]]), calls: 1, pages: 1, pending: 0 }) },
    });
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(store.kvGet("retention:buffer:state:e4")).toBeUndefined();
    expect(store.kvGet("retention:buffer:unknown-since:e4")).toBe(since);
    // A cota é consumo real e entra mesmo em dry run; o resto do estado não.
    expect(store.kvGet("retention:buffer:calls:2026-11-14")).toBe("1");
    expect(store.kvGet("retention:buffer:paused-until")).toBeUndefined();
    expect(r.delete).toBe(0);
  });

  it("dry run usa a data de publicação do Buffer (sentAt) sem gravar estado", async () => {
    const store = newStore();
    const { item } = addItem(store, "published");
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "scheduled", externalId: "e20" });
    const removeLocal = vi.fn();
    const r = await runRetentionJob({
      ...base,
      store,
      removeLocal,
      buffer: {
        statuses: async () => ({
          statuses: new Map([["e20", "published"]]),
          publishedAt: new Map([["e20", "2026-11-12T10:00:00.000Z"]]), // 2 dias antes
          calls: 1,
          pages: 1,
          pending: 0,
        }),
      },
    });
    expect(r.delete).toBe(1);
    expect(r.wait).toBe(0);
    expect(removeLocal).not.toHaveBeenCalled();
    expect(store.kvGet("retention:buffer:state:e20")).toBeUndefined();
    expect(store.kvGet("retention:buffer:calls:2026-11-14")).toBe("1");
  });

  it("modo real guarda a data de publicação junto do estado", async () => {
    const store = newStore();
    const { item } = addItem(store, "published");
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "scheduled", externalId: "e21" });
    await runRetentionJob({
      ...base,
      store,
      config: { ...config, dryRun: false },
      removeLocal: () => {},
      buffer: {
        statuses: async () => ({
          statuses: new Map([["e21", "published"]]),
          publishedAt: new Map([["e21", "2026-11-14T13:00:00.000Z"]]),
          calls: 1,
          pages: 1,
          pending: 0,
        }),
      },
    });
    const saved = JSON.parse(store.kvGet("retention:buffer:state:e21")!) as { publishedAt?: string };
    expect(saved.publishedAt).toBe("2026-11-14T13:00:00.000Z");
  });

  it("dry run respeita o teto diário contado pelas chamadas reais", async () => {
    const store = newStore();
    const { item } = addItem(store, "approved");
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "queued", externalId: "e5", scheduledAt: now.toISOString() });
    store.kvSet("retention:buffer:calls:2026-11-14", "60");
    const statuses = vi.fn();
    const r = await runRetentionJob({ ...base, store, buffer: { statuses } });
    expect(statuses).not.toHaveBeenCalled();
    expect(r.bufferCalls).toBe(0);
    expect(store.kvGet("retention:buffer:calls:2026-11-14")).toBe("60");
  });

  it("arquivo local já ausente loga em tom informativo, sem erro", async () => {
    const store = newStore();
    addItem(store, "rejected"); // arquivo não é criado no disco
    const logger = { info: vi.fn(), warn: vi.fn(), debug() {}, error() {} };
    const r = await runRetentionJob({ ...base, store, config: { ...config, dryRun: false }, logger });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info.mock.calls.some(([m]) => String(m).includes("arquivo local já ausente"))).toBe(true);
    expect(r.mode).toBe("apply");
    expect(r.localDeleted).toBe(0);
    expect(r.localAbsent).toBe(1);
    expect(r.summary).toContain("0 local, 1 já ausentes");
  });

  it("publicação queued segura o item mesmo com outra já publicada", async () => {
    const store = newStore();
    const { item } = addItem(store, "published");
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "published", externalId: "e10" });
    store.addPublication({ itemId: item.id, platform: "x", publisher: "buffer", status: "queued" }); // sem externalId
    state(store, "e10", "published", "2026-11-13T10:00:00.000Z");
    const removeLocal = vi.fn();
    const r = await runRetentionJob({ ...base, store, config: { ...config, dryRun: false }, removeLocal });
    expect(r.delete).toBe(0);
    expect(removeLocal).not.toHaveBeenCalled();
  });

  it("publicação do Buffer sem estado vale unknown e segura o item", async () => {
    const store = newStore();
    const { item } = addItem(store, "published");
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "published", externalId: "e11" });
    store.addPublication({ itemId: item.id, platform: "x", publisher: "buffer", status: "scheduled", externalId: "e12" });
    state(store, "e11", "published", "2026-11-13T10:00:00.000Z");
    // e12 nunca consultada (teto atingido): sem estado, vale unknown.
    store.kvSet("retention:buffer:calls:2026-11-14", "60");
    const removeLocal = vi.fn();
    const r = await runRetentionJob({ ...base, store, config: { ...config, dryRun: false }, removeLocal });
    expect(r.delete).toBe(0);
    expect(removeLocal).not.toHaveBeenCalled();
  });

  it("as 24h contam da saída mais recente do item", async () => {
    const store = newStore();
    const { item } = addItem(store, "published");
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "published", externalId: "e13" });
    store.addPublication({ itemId: item.id, platform: "x", publisher: "buffer", status: "published", externalId: "e14" });
    state(store, "e13", "published", "2026-11-13T10:00:00.000Z"); // já passou das 24h
    state(store, "e14", "error", "2026-11-14T10:00:00.000Z"); // saída mais recente
    const r = await runRetentionJob({ ...base, store, config: { ...config, dryRun: false }, removeLocal: () => {} });
    expect(r.delete).toBe(0);
    expect(r.wait).toBe(1);
    expect(r.summary).toContain("0 delete, 1 wait");
  });

  it("não apaga arquivo fora de data/media/<item>", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "ret-fora-"));
    const outside = join(outsideDir, "fora.png");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outside, "x");
    const store = newStore();
    addItem(store, "rejected", { outside });
    const logger = { info: vi.fn(), warn: vi.fn(), debug() {}, error() {} };
    const r = await runRetentionJob({ ...base, store, config: { ...config, dryRun: false }, logger });
    expect(existsSync(outside)).toBe(true);
    expect(logger.warn.mock.calls.some(([m]) => String(m).includes("fora de data/media"))).toBe(true);
    expect(r.localDeleted).toBe(0);
    expect(r.localBlocked).toBe(1);
  });

  it("symlink apontando para dentro da raiz conta como dentro", async () => {
    const store = newStore();
    const { item, file } = addItem(store, "rejected");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "x");
    const link = join(mkdtempSync(join(tmpdir(), "ret-link-")), "media");
    symlinkSync(dirname(file), link);
    store.setPrepared(item.id, [{ type: "image", localPath: join(link, "a.png"), thirdParty: false }]);
    const r = await runRetentionJob({ ...base, store, config: { ...config, dryRun: false } });
    expect(r.localDeleted).toBe(1);
    expect(r.localBlocked).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it("caminho inexistente fora da raiz fica bloqueado", async () => {
    const outside = join(mkdtempSync(join(tmpdir(), "ret-nope-")), "sumiu.png");
    const store = newStore();
    addItem(store, "rejected", { outside });
    const logger = { info: vi.fn(), warn: vi.fn(), debug() {}, error() {} };
    const r = await runRetentionJob({ ...base, store, config: { ...config, dryRun: false }, logger });
    expect(r.localBlocked).toBe(1);
    expect(r.localAbsent).toBe(0);
    expect(logger.warn.mock.calls.some(([m]) => String(m).includes("fora de data/media"))).toBe(true);
  });

  it("caminho local bloqueado também mantém a cópia no host", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "ret-fora-host-"));
    const outside = join(outsideDir, "fora.png");
    writeFileSync(outside, "x");
    const store = newStore();
    const { item } = addItem(store, "rejected", { outside });
    store.recordMediaUpload({ itemId: item.id, localPath: outside, url: "https://cdn.test/fora.png", host: "r2", createdAt: now.toISOString() });
    const remove = vi.fn(async () => {});
    const host: MediaHost = { name: "r2", supports: () => true, upload: async () => "https://cdn.test/fora.png", remove };
    const r = await runRetentionJob({ ...base, store, config: { ...config, dryRun: false }, hosts: { r2: host } });
    expect(remove).not.toHaveBeenCalled();
    expect(r.localDeleted).toBe(0);
    expect(r.localBlocked).toBe(1);
    expect(r.hostDeleted).toBe(0);
    expect(r.hostBlocked).toBe(1);
  });

  it("status pending no Buffer mantém a mídia", async () => {
    const store = newStore();
    const { item } = addItem(store, "approved");
    store.addPublication({ itemId: item.id, platform: "linkedin", publisher: "buffer", status: "queued", externalId: "e2", scheduledAt: now.toISOString() });
    const removeLocal = vi.fn();
    const r = await runRetentionJob({
      ...base,
      store,
      config: { ...config, dryRun: false },
      removeLocal,
      buffer: { statuses: async () => ({ statuses: new Map([["e2", "queued"]]), calls: 1, pages: 1, pending: 0 }) },
    });
    expect(r.delete).toBe(0);
    expect(removeLocal).not.toHaveBeenCalled();
  });
});
