import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dedupePreparedMedia, mediaForDestination } from "../src/index.js";
import { setup } from "./helpers.js";

const dir = () => mkdtempSync(join(tmpdir(), "dedupe-"));
const file = (root: string, name: string, bytes: Buffer | string) => {
  const p = join(root, name);
  writeFileSync(p, bytes);
  return p;
};
// 1x1 PNG sintético: prova igualdade de bytes sem guardar imagem de terceiros no repo.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const media = (localPath: string, over: Record<string, unknown> = {}) => ({ type: "image" as const, localPath, thirdParty: false, ...over });
const log = () => ({ warns: [] as string[], warn(m: string) { this.warns.push(m); } });

describe("dedupePreparedMedia", () => {
  it("keeps the first of two identical files and preserves order", async () => {
    const root = dir();
    const a = file(root, "a.png", PNG), b = file(root, "b.png", PNG);
    expect(await dedupePreparedMedia([media(a), media(b)], log())).toEqual([media(a)]);
  });

  it("keeps distinct files and a single file", async () => {
    const root = dir();
    const a = file(root, "a.png", PNG), b = file(root, "b.png", Buffer.from("outra imagem"));
    expect(await dedupePreparedMedia([media(a), media(b)], log())).toHaveLength(2);
    expect(await dedupePreparedMedia([media(a)], log())).toHaveLength(1);
  });

  it("same bytes with different platforms stay", async () => {
    const root = dir();
    const a = file(root, "a.png", PNG), b = file(root, "b.png", PNG);
    const out = await dedupePreparedMedia([media(a, { platform: "threads" }), media(b, { platform: "linkedin" })], log());
    expect(out.map((m) => m.platform)).toEqual(["threads", "linkedin"]);
  });

  it("generic + threads with the same bytes keeps only the generic", async () => {
    const root = dir();
    const a = file(root, "a.png", PNG), b = file(root, "b.png", PNG);
    const out = await dedupePreparedMedia([media(a), media(b, { platform: "threads" })], log());
    expect(out).toHaveLength(1);
    expect(out[0]!.platform).toBeUndefined();
    expect(out[0]!.localPath).toBe(a);
  });

  it("threads first and generic later: the generic wins at the first index of the group", async () => {
    const root = dir();
    const a = file(root, "a.png", PNG), b = file(root, "b.png", PNG);
    const before = media(b, { platform: "threads" });
    const out = await dedupePreparedMedia([media(a, { platform: "threads" }), media(b)], log());
    expect(out).toHaveLength(1);
    expect(out[0]!.platform).toBeUndefined();
    expect(out[0]!.localPath).toBe(b);
    expect(out[0]).not.toBe(before);
  });

  it("same bytes as image and document stay separate", async () => {
    const root = dir();
    const a = file(root, "a.png", PNG), b = file(root, "b.png", PNG);
    const out = await dedupePreparedMedia([media(a), { ...media(b), type: "document" as const, platform: "linkedin" }], log());
    expect(out.map((m) => m.type)).toEqual(["image", "document"]);
  });

  it("deduplicates video by bytes too", async () => {
    const root = dir();
    const a = file(root, "a.mp4", "clip-bytes"), b = file(root, "b.mp4", "clip-bytes");
    const out = await dedupePreparedMedia([{ type: "video", localPath: a, thirdParty: false }, { type: "video", localPath: b, thirdParty: false }], log());
    expect(out).toHaveLength(1);
    expect(out[0]!.localPath).toBe(a);
  });

  it("keeps an unreadable file, logs it and does not throw", async () => {
    const root = dir();
    const good = file(root, "a.png", PNG);
    const logger = log();
    const out = await dedupePreparedMedia([media(good), media(join(root, "missing.png"))], logger);
    expect(out).toHaveLength(2);
    expect(logger.warns[0]).toMatch(/não consegui ler/);
  });

  it("two identical attachments from different paths become one image for Threads and LinkedIn", async () => {
    const t = setup({ media: "none", profile: { destinations: [{ platform: "threads", publisher: "buffer" }, { platform: "linkedin", publisher: "buffer" }] } as never });
    const a = (await t.app.addManual("texto do post com duas imagens iguais na origem"))!.item!;
    await t.app.tick();
    expect(t.store.get(a.id)!.status).toBe("pending_approval");

    const root = dir();
    const p1 = file(root, "dl-primeira.png", PNG), p2 = file(root, "dl-segunda.png", PNG);
    t.preparer.prepare = async () => [media(p1), media(p2)];
    await t.app.reprepare(a.id);

    const item = t.store.get(a.id)!;
    expect(item.prepared).toHaveLength(1);
    expect(item.prepared[0]!.localPath).toBe(p1);
    expect(mediaForDestination(item, { platform: "threads", publisher: "buffer", only: "any" } as never)).toHaveLength(1);
    expect(mediaForDestination(item, { platform: "linkedin", publisher: "buffer", only: "any" } as never)).toHaveLength(1);
  });
});
