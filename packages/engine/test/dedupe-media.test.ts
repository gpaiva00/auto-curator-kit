import { describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dedupePreparedMedia, mediaForDestination } from "../src/index.js";
import { setup } from "./helpers.js";

const dir = () => mkdtempSync(join(tmpdir(), "dedupe-"));
const file = (root: string, name: string, bytes: string) => {
  const p = join(root, name);
  writeFileSync(p, bytes);
  return p;
};
const media = (localPath: string, over: Record<string, unknown> = {}) => ({ type: "image" as const, localPath, thirdParty: false, ...over });
const log = () => ({ warns: [] as string[], warn(m: string) { this.warns.push(m); } });

describe("dedupePreparedMedia", () => {
  it("keeps the first of two identical files and preserves order", () => {
    const root = dir();
    const a = file(root, "a.jpg", "same-bytes"), b = file(root, "b.jpg", "same-bytes");
    expect(dedupePreparedMedia([media(a), media(b)], log())).toEqual([media(a)]);
  });

  it("keeps distinct files and a single file", () => {
    const root = dir();
    const a = file(root, "a.jpg", "one"), b = file(root, "b.jpg", "two");
    expect(dedupePreparedMedia([media(a), media(b)], log())).toHaveLength(2);
    expect(dedupePreparedMedia([media(a)], log())).toHaveLength(1);
  });

  it("same bytes with different platforms stay", () => {
    const root = dir();
    const a = file(root, "a.jpg", "same"), b = file(root, "b.jpg", "same");
    const out = dedupePreparedMedia([media(a, { platform: "threads" }), media(b, { platform: "linkedin" })], log());
    expect(out.map((m) => m.platform)).toEqual(["threads", "linkedin"]);
  });

  it("deduplicates video by bytes too", () => {
    const root = dir();
    const a = file(root, "a.mp4", "clip"), b = file(root, "b.mp4", "clip");
    const out = dedupePreparedMedia([{ type: "video", localPath: a, thirdParty: false }, { type: "video", localPath: b, thirdParty: false }], log());
    expect(out).toHaveLength(1);
    expect(out[0]!.localPath).toBe(a);
  });

  it("keeps an unreadable file, logs it and does not throw", () => {
    const root = dir();
    const good = file(root, "a.jpg", "ok");
    const logger = log();
    const out = dedupePreparedMedia([media(good), media(join(root, "missing.jpg"))], logger);
    expect(out).toHaveLength(2);
    expect(logger.warns[0]).toMatch(/não consegui ler/);
  });

  it("real case fixture: two identical attachments become one image for Threads and LinkedIn", async () => {
    const t = setup({ media: "none", profile: { destinations: [{ platform: "threads", publisher: "buffer" }, { platform: "linkedin", publisher: "buffer" }] } as never });
    const a = (await t.app.addManual("texto do post com duas imagens iguais na origem"))!.item!;
    await t.app.tick();
    expect(t.store.get(a.id)!.status).toBe("pending_approval");

    const root = dir();
    const src = join(import.meta.dirname, "fixtures", "dedupe-case.jpg");
    const p1 = join(root, "dl-4cfee85eb3e0.jpg"), p2 = join(root, "dl-5420013c33a3.jpg");
    copyFileSync(src, p1);
    copyFileSync(src, p2);
    t.preparer.prepare = async () => [media(p1), media(p2)];
    await t.app.reprepare(a.id);

    const item = t.store.get(a.id)!;
    expect(item.prepared).toHaveLength(1);
    expect(mediaForDestination(item, { platform: "threads", publisher: "buffer", only: "any" } as never)).toHaveLength(1);
    expect(mediaForDestination(item, { platform: "linkedin", publisher: "buffer", only: "any" } as never)).toHaveLength(1);
  });
});
