import { describe, expect, it } from "vitest";
import { TelegramApi, TelegramError, clip, toWellFormedText } from "../src/index.js";
import { fakeFetch, tmpFile } from "./helpers.js";

describe("TelegramApi: texto sempre well-formed", () => {
  const bad = `ok ${"\uD835"}`;
  const wf = (s: string) => toWellFormedText(s) === s;

  it("sendMessage e answerCallbackQuery trocam surrogate solto", async () => {
    const n = fakeFetch();
    const api = new TelegramApi("T", n.f);
    await api.sendMessage("1", bad);
    expect(wf(n.of("sendMessage")[0]!.body.text)).toBe(true);
    expect(n.of("sendMessage")[0]!.body.text).toContain("\uFFFD");
    await api.answerCallbackQuery("cq", bad);
    expect(wf(n.of("answerCallbackQuery")[0]!.body.text)).toBe(true);
  });

  it("emojis compostos respeitam os limites em unidades UTF-16", async () => {
    const family = "👨‍👩‍👧‍👦";
    const n = fakeFetch();
    const api = new TelegramApi("T", n.f);
    await api.sendMessage("1", family.repeat(3000));
    const text = n.of("sendMessage")[0]!.body.text as string;
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(wf(text)).toBe(true);
    await api.sendPhoto("1", tmpFile("a.png"), family.repeat(3000));
    const caption = n.of("sendPhoto")[0]!.form!.get("caption") as string;
    expect(caption.length).toBeLessThanOrEqual(1024);
    expect(wf(caption)).toBe(true);
  });

  it("caption de foto, documento e álbum JSON ficam well-formed", async () => {
    const n = fakeFetch();
    const api = new TelegramApi("T", n.f);
    await api.sendPhoto("1", tmpFile("a.png"), bad);
    expect(wf(n.of("sendPhoto")[0]!.form!.get("caption") as string)).toBe(true);
    await api.sendMedia("1", { type: "document", localPath: tmpFile("c.pdf") }, bad);
    expect(wf(n.of("sendDocument")[0]!.form!.get("caption") as string)).toBe(true);
    await api.sendMediaGroup("1", [{ type: "image", localPath: tmpFile("a.png") }], bad);
    const media = n.of("sendMediaGroup")[0]!.form!.get("media") as string;
    expect(wf(media)).toBe(true);
    expect(wf(JSON.parse(media)[0].caption)).toBe(true);
  });
});

describe("TelegramApi", () => {
  it("clips text to 4096 and captions to 1024", async () => {
    const n = fakeFetch();
    const api = new TelegramApi("T", n.f);
    await api.sendMessage("1", "x".repeat(5000));
    expect(n.of("sendMessage")[0]!.body.text).toHaveLength(4096);
    expect(n.of("sendMessage")[0]!.body.parse_mode).toBeUndefined();
    await api.sendPhoto("1", tmpFile("a.png"), "c".repeat(2000));
    expect((n.of("sendPhoto")[0]!.form!.get("caption") as string).length).toBe(1024);
    expect(clip("abc", 10)).toBe("abc");
  });

  it("sendMedia: video with size, photo fallback to document", async () => {
    const n = fakeFetch();
    const api = new TelegramApi("T", n.f);
    await api.sendMedia("1", { type: "video", localPath: tmpFile("v.mp4"), width: 1080, height: 1920 }, "cap");
    const v = n.of("sendVideo")[0]!.form!;
    expect(v.get("width")).toBe("1080");
    expect(v.get("video")).toBeInstanceOf(Blob);

    let first = true;
    const flaky = (async (u: any, i: any) => {
      if (String(u).endsWith("sendPhoto") && first) {
        first = false;
        return new Response(JSON.stringify({ ok: false, description: "too big" }), { status: 400 });
      }
      return n.f(u, i);
    }) as typeof fetch;
    await new TelegramApi("T", flaky).sendMedia("1", { type: "image", localPath: tmpFile("a.png") });
    expect(n.of("sendDocument")).toHaveLength(1);
  });

  it("sendMedia: document goes straight to sendDocument, never sendPhoto", async () => {
    const n = fakeFetch();
    const api = new TelegramApi("T", n.f);
    await api.sendMedia("1", { type: "document", localPath: tmpFile("carrossel.pdf") }, "cap");
    expect(n.of("sendDocument")).toHaveLength(1);
    expect(n.of("sendDocument")[0]!.form!.get("document")).toBeInstanceOf(Blob);
    expect(n.of("sendPhoto")).toHaveLength(0);
  });

  it("sendMediaGroup: document keeps type document next to a photo", async () => {
    const n = fakeFetch();
    const api = new TelegramApi("T", n.f);
    await api.sendMediaGroup("1", [{ type: "image", localPath: tmpFile("a.png") }, { type: "document", localPath: tmpFile("c.pdf") }], "cap");
    const media = JSON.parse(n.of("sendMediaGroup")[0]!.form!.get("media") as string);
    expect(media.map((m: any) => m.type)).toEqual(["photo", "document"]);
    expect(media[1].media).toBe("attach://file1");
  });

  it("sendMediaGroup, deleteMessages chunking, errors", async () => {
    const n = fakeFetch();
    const api = new TelegramApi("T", n.f);
    await api.sendMediaGroup("1", [{ type: "image", localPath: tmpFile("a.png") }, { type: "video", localPath: tmpFile("b.mp4") }], "cap");
    const media = JSON.parse(n.of("sendMediaGroup")[0]!.form!.get("media") as string);
    expect(media.map((m: any) => m.type)).toEqual(["photo", "video"]);
    await api.deleteMessages("1", Array.from({ length: 150 }, (_, i) => i));
    expect(n.of("deleteMessages").map((c) => c.body.message_ids.length)).toEqual([100, 50]);
    const bad = new TelegramApi("T", (async () => new Response(JSON.stringify({ ok: false, description: "nope" }), { status: 403 })) as typeof fetch);
    await expect(bad.sendMessage("1", "x")).rejects.toBeInstanceOf(TelegramError);
  });
});
