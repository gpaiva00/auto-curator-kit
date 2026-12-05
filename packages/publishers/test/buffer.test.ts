import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublishError } from "@auto-curator/contracts";
import { describe, expect, it, vi } from "vitest";
import { BufferPublisher, normalizeBufferStatus } from "../src/buffer.js";
import { bufferRoute, clip, dest, documentMedia, fakeFetch, imageHost, json, photo, req } from "./fake-fetch.js";

const twoChannels = { o1: [{ id: "tw1", service: "twitter" }, { id: "li1", service: "linkedin" }] };

describe("BufferPublisher: modes", () => {
  it("draft: addToQueue + saveToDraft, returns the post id and the mode", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const pub = new BufferPublisher({ apiKey: "K", channels: { instagram: "ig1" }, fetch });
    const r = await pub.publish(req({ destination: dest({ mode: "draft" }) }));
    expect(r).toEqual({ externalId: "p1", mode: "draft" });
    const post = calls.at(-1)!;
    expect(post.headers.authorization).toBe("Bearer K");
    expect(post.body.variables.input).toMatchObject({
      channelId: "ig1",
      text: "texto do post",
      schedulingType: "automatic",
      mode: "addToQueue",
      saveToDraft: true,
      needsApproval: false,
      assets: [],
    });
  });

  it("queue: addToQueue without saveToDraft", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const pub = new BufferPublisher({ apiKey: "K", channels: { instagram: "ig1" }, fetch });
    expect(await pub.publish(req({ destination: dest({ mode: "queue" }) }))).toEqual({ externalId: "p1", mode: "queue" });
    expect(calls.at(-1)!.body.variables.input.mode).toBe("addToQueue");
    expect(calls.at(-1)!.body.variables.input).not.toHaveProperty("saveToDraft");
  });

  it("now: shareNow", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const pub = new BufferPublisher({ apiKey: "K", channels: { instagram: "ig1" }, fetch });
    expect(await pub.publish(req({ destination: dest({ mode: "now" }) }))).toEqual({ externalId: "p1", mode: "now" });
    expect(calls.at(-1)!.body.variables.input).toMatchObject({ mode: "shareNow" });
    expect(calls.at(-1)!.body.variables.input).not.toHaveProperty("saveToDraft");
  });

  it("sends the first comment only to LinkedIn, as metadata.linkedin.firstComment", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1", instagram: "ig1" }, fetch });
    await pub.publish(req({ destination: dest({ platform: "linkedin" }), firstComment: "link aqui" }));
    expect(calls.at(-1)!.body.variables.input).toMatchObject({ channelId: "li1", metadata: { linkedin: { firstComment: "link aqui" } } });
    await pub.publish(req({ firstComment: "ignorado" }));
    expect(calls.at(-1)!.body.variables.input).toMatchObject({ metadata: { instagram: { type: "post", shouldShareToFeed: true } } });
    expect(JSON.stringify(calls.at(-1)!.body)).not.toContain("ignorado");
  });
});

describe("BufferPublisher: fila do canal", () => {
  function queueNet(scheduled: number) {
    const { fetch, calls } = fakeFetch((rec) => {
      const q: string = rec.body.query;
      if (q.includes("account {")) return json({ data: { account: { organizations: [{ id: "o1" }] } } });
      if (q.includes("channelIds")) {
        return json({ data: { posts: { edges: Array.from({ length: scheduled }, (_, i) => ({ node: { id: `s${i}` } })) } } });
      }
      if (q.includes("createPost")) return json({ data: { createPost: { post: { id: "p1" } } } });
      return json({ data: {} });
    });
    return { fetch, calls };
  }

  it("fila cheia: recusa antes do createPost", async () => {
    const { fetch, calls } = queueNet(10);
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    const err = await pub.publish(req({ destination: dest({ platform: "linkedin" }) })).catch((e) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(err.opts.limitReached).toBe(true);
    expect(err.message).toContain("10 de 10");
    expect(err.message).toContain("1 vaga livre");
    expect(calls.some((c) => c.body.query.includes("createPost"))).toBe(false);
  });

  it("9 de 10 também recusa: a vaga fica para a esteira", async () => {
    const { fetch, calls } = queueNet(9);
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    const err = await pub.publish(req({ destination: dest({ platform: "linkedin" }) })).catch((e) => e);
    expect(err.opts.limitReached).toBe(true);
    expect(calls.some((c) => c.body.query.includes("createPost"))).toBe(false);
  });

  it("500 ao ler organizações cai para 0, avisa e publica", async () => {
    const { fetch, calls } = fakeFetch((rec) => {
      const q: string = rec.body.query;
      if (q.includes("account {")) return json({}, 500);
      if (q.includes("channelIds")) return json({ data: { posts: { edges: [] } } });
      if (q.includes("createPost")) return json({ data: { createPost: { post: { id: "p1" } } } });
      return json({ data: {} });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
      expect(await pub.publish(req({ destination: dest({ platform: "linkedin" }) }))).toEqual({ externalId: "p1", mode: "draft" });
      expect(calls.some((c) => c.body.query.includes("createPost"))).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("não consegui contar a fila"));
    } finally {
      warn.mockRestore();
    }
  });

  it("GraphQL malformado no count também cai para 0 e publica", async () => {
    const { fetch, calls } = fakeFetch((rec) => {
      const q: string = rec.body.query;
      if (q.includes("account {")) return json({ errors: [{ message: "boom" }] });
      if (q.includes("channelIds")) return json({ data: { posts: { edges: [] } } });
      if (q.includes("createPost")) return json({ data: { createPost: { post: { id: "p1" } } } });
      return json({ data: {} });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
      expect(await pub.publish(req({ destination: dest({ platform: "linkedin" }) }))).toEqual({ externalId: "p1", mode: "draft" });
      expect(calls.some((c) => c.body.query.includes("createPost"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("conta vazia segue para o createPost", async () => {
    const { fetch, calls } = fakeFetch((rec) => {
      const q: string = rec.body.query;
      if (q.includes("account {")) return json({ data: { account: { organizations: [] } } });
      if (q.includes("createPost")) return json({ data: { createPost: { post: { id: "p1" } } } });
      return json({ data: {} });
    });
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    expect(await pub.publish(req({ destination: dest({ platform: "linkedin" }) }))).toEqual({ externalId: "p1", mode: "draft" });
    expect(calls.some((c) => c.body.query.includes("createPost"))).toBe(true);
  });

  it("429 no count da fila não publica e respeita o retry-after", async () => {
    const { fetch, calls } = fakeFetch((rec) => {
      const q: string = rec.body.query;
      if (q.includes("account {")) return json({ data: { account: { organizations: [{ id: "o1" }] } } });
      if (q.includes("channelIds")) return json({}, 429, { "retry-after": "120" });
      if (q.includes("createPost")) return json({ data: { createPost: { post: { id: "p1" } } } });
      return json({ data: {} });
    });
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    await expect(pub.publish(req({ destination: dest({ platform: "linkedin" }) }))).rejects.toMatchObject({ opts: { retryAfterSec: 120 } });
    expect(calls.some((c) => c.body.query.includes("createPost"))).toBe(false);
  });

  it("fila livre: publica normalmente", async () => {
    const { fetch, calls } = queueNet(0);
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    expect(await pub.publish(req({ destination: dest({ platform: "linkedin" }) }))).toEqual({ externalId: "p1", mode: "draft" });
    expect(calls.some((c) => c.body.query.includes("createPost"))).toBe(true);
  });
});

describe("BufferPublisher: channel discovery", () => {
  it("uses the configured channel without discovering it", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({ channels: twoChannels }));
    await new BufferPublisher({ apiKey: "K", channels: { linkedin: "cfg" }, fetch }).publish(req({ destination: dest({ platform: "linkedin" }) }));
    expect(calls.map((c) => c.body.query).some((q: string) => q.includes("channels("))).toBe(false);
    expect(calls.at(-1)!.body.variables.input.channelId).toBe("cfg");
  });

  it("discovers the single channel of the platform (service matches, aliases x -> twitter) and caches it", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({ channels: twoChannels }));
    const pub = new BufferPublisher({ apiKey: "K", channels: {}, fetch });
    await pub.publish(req({ destination: dest({ platform: "linkedin" }) }));
    expect(calls.at(-1)!.body.variables.input.channelId).toBe("li1");
    await pub.publish(req({ destination: dest({ platform: "linkedin" }) }));
    const accountQueries = calls.filter((c) => c.body.query.includes("account {")).length;
    expect(accountQueries).toBe(1);

    const x = fakeFetch(bufferRoute({ channels: twoChannels }));
    await new BufferPublisher({ apiKey: "K", channels: {}, fetch: x.fetch }).publish(req({ destination: dest({ platform: "x" }) }));
    expect(x.calls.at(-1)!.body.variables.input.channelId).toBe("tw1");
  });

  it("ignores disconnected channels and searches every organization", async () => {
    const { fetch, calls } = fakeFetch(
      bufferRoute({
        orgs: [{ id: "o1" }, { id: "o2" }],
        channels: { o1: [{ id: "old", service: "linkedin", isDisconnected: true }], o2: [{ id: "li2", service: "linkedin" }] },
      }),
    );
    await new BufferPublisher({ apiKey: "K", channels: {}, fetch }).publish(req({ destination: dest({ platform: "linkedin" }) }));
    expect(calls.at(-1)!.body.variables.input.channelId).toBe("li2");
  });

  it("no channel of the platform -> fatal PublishError in pt-BR", async () => {
    const { fetch } = fakeFetch(bufferRoute({ channels: { o1: [{ id: "tw1", service: "twitter" }] } }));
    const err = await new BufferPublisher({ apiKey: "K", channels: {}, fetch }).publish(req({ destination: dest({ platform: "linkedin" }) })).catch((e) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(err.opts.fatal).toBe(true);
    expect(err.message).toContain("nenhum canal de linkedin conectado");
    expect(err.message).toContain("BUFFER_CHANNEL_LINKEDIN");
  });

  it("several channels of the platform -> fatal PublishError asking for the env var", async () => {
    const { fetch } = fakeFetch(bufferRoute({ channels: { o1: [{ id: "a", service: "linkedin" }, { id: "b", service: "linkedin" }] } }));
    const err = await new BufferPublisher({ apiKey: "K", channels: {}, fetch }).publish(req({ destination: dest({ platform: "linkedin" }) })).catch((e) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(err.opts.fatal).toBe(true);
    expect(err.message).toContain("2 canais de linkedin");
  });
});

describe("BufferPublisher: media", () => {
  it("uploads each image through the host and attaches the URLs", async () => {
    const host = imageHost();
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const pub = new BufferPublisher({ apiKey: "K", channels: { instagram: "ig1" }, fetch, mediaHost: host });
    const r = await pub.publish(req({ media: [photo("a.jpg"), photo("b.png")] }));
    expect(host.uploads).toEqual(["/tmp/a.jpg", "/tmp/b.png"]);
    expect(calls.at(-1)!.body.variables.input.assets).toEqual([{ image: { url: "https://cdn.test/a.jpg" } }, { image: { url: "https://cdn.test/b.png" } }]);
    expect(r).not.toHaveProperty("droppedMedia");
  });

  it("instagram video becomes a reel asset", async () => {
    const host: ReturnType<typeof imageHost> = { ...imageHost(), supports: () => true };
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    await new BufferPublisher({ apiKey: "K", channels: { instagram: "ig1" }, fetch, mediaHost: host }).publish(req({ media: [clip("v.mp4")] }));
    expect(calls.at(-1)!.body.variables.input).toMatchObject({ assets: [{ video: { url: "https://cdn.test/v.mp4" } }], metadata: { instagram: { type: "reel" } } });
  });

  it("tiktok takes a video and sends tiktok metadata", async () => {
    const host: ReturnType<typeof imageHost> = { ...imageHost(), supports: () => true };
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    await new BufferPublisher({ apiKey: "K", channels: { tiktok: "tt1" }, fetch, mediaHost: host }).publish(req({ destination: dest({ platform: "tiktok" }), media: [clip()] }));
    expect(calls.at(-1)!.body.variables.input).toMatchObject({ channelId: "tt1", metadata: { tiktok: { isAiGenerated: false } } });
  });

  it("document on linkedin: uploads the PDF and cover, sends document with title and thumbnailUrl", async () => {
    const host: ReturnType<typeof imageHost> = { ...imageHost(), supports: () => true };
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const r = await new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch, mediaHost: host }).publish(
      req({ destination: dest({ platform: "linkedin" }), media: [documentMedia()] }),
    );
    expect(host.uploads).toEqual(["/tmp/carrossel.pdf", "/tmp/cover.png"]);
    expect(calls.at(-1)!.body.variables.input.assets).toEqual([
      { document: { url: "https://cdn.test/carrossel.pdf", thumbnailUrl: "https://cdn.test/cover.png", title: "Carrossel" } },
    ]);
    expect(r).not.toHaveProperty("droppedMedia");
  });

  it("document without a cover or a title is dropped and counted", async () => {
    const host: ReturnType<typeof imageHost> = { ...imageHost(), supports: () => true };
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const r = await new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch, mediaHost: host }).publish(
      req({ destination: dest({ platform: "linkedin" }), media: [documentMedia({ thumbnailPath: undefined }), documentMedia({ title: "  " })] }),
    );
    expect(r.droppedMedia).toBe(2);
    expect(calls.at(-1)!.body.variables.input.assets).toEqual([]);
    expect(host.uploads).toEqual([]);
  });

  it("document outside linkedin is dropped and counted", async () => {
    const host: ReturnType<typeof imageHost> = { ...imageHost(), supports: () => true };
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const r = await new BufferPublisher({ apiKey: "K", channels: { threads: "th1" }, fetch, mediaHost: host }).publish(
      req({ destination: dest({ platform: "threads" }), media: [documentMedia()] }),
    );
    expect(r.droppedMedia).toBe(1);
    expect(calls.at(-1)!.body.variables.input.assets).toEqual([]);
    expect(host.uploads).toEqual([]);
  });

  it("tiktok without a video is refused before any call to Buffer", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const pub = new BufferPublisher({ apiKey: "K", channels: { tiktok: "tt1" }, fetch });
    const err = await pub.publish(req({ destination: dest({ platform: "tiktok" }), media: [photo()] })).catch((e) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(err.opts.fatal).toBeUndefined();
    expect(err.message).toContain("TikTok exige um vídeo");
    expect(calls).toHaveLength(0);
  });

  it("without a media host the post goes text only and reports droppedMedia", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const r = await new BufferPublisher({ apiKey: "K", channels: { instagram: "ig1" }, fetch }).publish(req({ media: [photo(), photo("b.jpg")] }));
    expect(r).toEqual({ externalId: "p1", mode: "draft", droppedMedia: 2 });
    expect(calls.at(-1)!.body.variables.input.assets).toEqual([]);
  });

  it("media the host cannot take is dropped and counted; req.media is trusted as already selected", async () => {
    const host = imageHost(); // images only
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const pub = new BufferPublisher({ apiKey: "K", channels: { instagram: "ig1" }, fetch, mediaHost: host });
    const r = await pub.publish(req({ media: [photo("a.jpg"), clip("v.mp4")] }));
    expect(r.droppedMedia).toBe(1);
    expect(calls.at(-1)!.body.variables.input.assets).toEqual([{ image: { url: "https://cdn.test/a.jpg" } }]);
  });

  it("an upload failure is a retryable PublishError, not a silent text-only post", async () => {
    const host = { ...imageHost(), upload: async () => { throw new Error("rede caiu"); } };
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const err = await new BufferPublisher({ apiKey: "K", channels: { instagram: "ig1" }, fetch, mediaHost: host }).publish(req({ media: [photo()] })).catch((e) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(err.message).toContain("rede caiu");
    expect(calls.some((c) => c.body.query?.includes("createPost"))).toBe(false);
  });
});

describe("BufferPublisher: errors", () => {
  const pubWith = (fetch: typeof globalThis.fetch) => new BufferPublisher({ apiKey: "K", channels: { instagram: "ig1" }, fetch });

  it.each([401, 403])("HTTP %i is fatal (auth)", async (status) => {
    const { fetch } = fakeFetch(() => json({}, status));
    const err = await pubWith(fetch).publish(req()).catch((e) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(err.opts.fatal).toBe(true);
    expect(err.message).toContain("BUFFER_API_KEY");
  });

  it("HTTP 429 is fatal with retryAfterSec from the header", async () => {
    const { fetch } = fakeFetch(() => json({}, 429, { "retry-after": "60" }));
    await expect(pubWith(fetch).publish(req())).rejects.toMatchObject({ opts: { fatal: true, retryAfterSec: 60 } });
  });

  it("HTTP 429 without the header defaults to 900 seconds", async () => {
    const { fetch } = fakeFetch(() => json({}, 429));
    await expect(pubWith(fetch).publish(req())).rejects.toMatchObject({ opts: { fatal: true, retryAfterSec: 900 } });
  });

  it("other HTTP errors are plain (retryable) PublishErrors", async () => {
    const { fetch } = fakeFetch(() => json({}, 500));
    const err = await pubWith(fetch).publish(req()).catch((e) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(err.opts.fatal).toBeUndefined();
    expect(err.message).toContain("HTTP 500");
  });

  it("a MutationError surfaces its message", async () => {
    const { fetch } = fakeFetch(bufferRoute({ createPost: () => ({ message: "Failed to fetch image" }) }));
    await expect(pubWith(fetch).publish(req())).rejects.toThrow("Failed to fetch image");
  });

  it("GraphQL errors surface their messages", async () => {
    const { fetch } = fakeFetch(() => json({ errors: [{ message: "Channel not found" }] }));
    await expect(pubWith(fetch).publish(req())).rejects.toThrow("Channel not found");
  });

  it("network failure becomes a PublishError", async () => {
    const { fetch } = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    await expect(pubWith(fetch).publish(req())).rejects.toThrow(/falha de rede/);
  });
});

describe("BufferPublisher: interface", () => {
  it("has no listScheduled (the existing clients do not read the queue)", () => {
    expect(new BufferPublisher({ apiKey: "K", channels: {} })).not.toHaveProperty("listScheduled");
    expect(new BufferPublisher({ apiKey: "K", channels: {} }).name).toBe("buffer");
  });
});

describe("BufferPublisher: recusa explícita (rejected)", () => {
  const createPostCalls = (calls: { body: any }[]) => calls.filter((c) => String(c.body?.query ?? "").includes("createPost")).length;
  const capture = async (p: Promise<unknown>): Promise<PublishError> => {
    try {
      await p;
    } catch (e) {
      return e as PublishError;
    }
    throw new Error("a publicação não falhou");
  };
  const li = (media: ReturnType<typeof photo>[] = []) => req({ destination: dest({ platform: "linkedin" }), media });

  it("InvalidInputError de validação da mídia marca rejected e faz uma única chamada", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({ createPost: () => ({ __typename: "InvalidInputError", message: "Invalid media: unsupported image format" }) }));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    const err = await capture(pub.publish(li([photo()])));
    expect(err).toBeInstanceOf(PublishError);
    expect(err.opts.rejected).toBe(true);
    expect(createPostCalls(calls)).toBe(1);
  });

  it("UnexpectedError interno não marca rejected", async () => {
    const { fetch } = fakeFetch(bufferRoute({ createPost: () => ({ __typename: "UnexpectedError", message: "Internal error, please try again" }) }));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    const err = await capture(pub.publish(li()));
    expect(err.opts.rejected).not.toBe(true);
  });

  it("RestProxyError sem indício de validação não marca rejected", async () => {
    const { fetch } = fakeFetch(bufferRoute({ createPost: () => ({ __typename: "RestProxyError", message: "Algo deu errado" }) }));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    const err = await capture(pub.publish(li()));
    expect(err.opts.rejected).not.toBe(true);
  });

  it.each(["LimitReachedError", "UnauthorizedError", "NotFoundError"])("%s não marca rejected nem com mensagem de validação", async (typename) => {
    const { fetch } = fakeFetch(bufferRoute({ createPost: () => ({ __typename: typename, message: "Invalid image format" }) }));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    const err = await capture(pub.publish(li()));
    expect(err.opts.rejected).not.toBe(true);
  });

  it("HTTP 5xx no createPost: uma chamada, não rejected", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({ createPost: () => json({}, 503) }));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    const err = await capture(pub.publish(li()));
    expect(err.opts.rejected).not.toBe(true);
    expect(createPostCalls(calls)).toBe(1);
  });

  it("HTTP 400 comum: uma chamada, não rejected", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({ createPost: () => json({}, 400) }));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    const err = await capture(pub.publish(li()));
    expect(err.opts.rejected).not.toBe(true);
    expect(createPostCalls(calls)).toBe(1);
  });

  it("body.errors do GraphQL: não rejected", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({ createPost: () => json({ errors: [{ message: "campo inválido" }] }) }));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    const err = await capture(pub.publish(li()));
    expect(err.opts.rejected).not.toBe(true);
    expect(createPostCalls(calls)).toBe(1);
  });

  it("createPost sem post e sem message: não rejected", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({ createPost: () => ({}) }));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    const err = await capture(pub.publish(li()));
    expect(err.opts.rejected).not.toBe(true);
    expect(createPostCalls(calls)).toBe(1);
  });

  it("falha de rede: não rejected", async () => {
    const f = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: f });
    const err = await capture(pub.publish(li()));
    expect(err.opts.rejected).not.toBe(true);
  });

  it("falha ao enviar a mídia ao host marca rejected e não chega ao createPost", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const host = { name: "x", supports: () => true, upload: async () => { throw new Error("R2 fora"); } };
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch, mediaHost: host });
    const err = await capture(pub.publish(li([documentMedia()])));
    expect(err.opts.rejected).toBe(true);
    expect(createPostCalls(calls)).toBe(0);
  });
});

describe("BufferPublisher: heurística estreita de recusa", () => {
  const capture = async (p: Promise<unknown>): Promise<PublishError> => {
    try {
      await p;
    } catch (e) {
      return e as PublishError;
    }
    throw new Error("a publicação não falhou");
  };
  const rejectsWith = async (message: string) => {
    const { fetch } = fakeFetch(bufferRoute({ createPost: () => ({ __typename: "InvalidInputError", message }) }));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    return (await capture(pub.publish(req({ destination: dest({ platform: "linkedin" }) })))).opts.rejected === true;
  };

  it.each(["Invalid document: PDF is not supported", "Unsupported video format", "Document too large", "Invalid thumbnail image"])(
    "marca rejected: %s",
    async (message) => {
      expect(await rejectsWith(message)).toBe(true);
    },
  );

  it.each([
    "Media service unavailable",
    "Temporary failure processing video",
    "Video upload failed",
    "Unable to process image right now",
    "Rate limit exceeded",
    "Internal error",
    "Something went wrong",
  ])("não marca rejected: %s", async (message) => {
    expect(await rejectsWith(message)).toBe(false);
  });
});

describe("BufferPublisher: fila cheia (LimitReachedError)", () => {
  const createPostCalls = (calls: { body: any }[]) => calls.filter((c) => String(c.body?.query ?? "").includes("createPost")).length;

  it("vira PublishError com limitReached e uma única chamada", async () => {
    const { fetch, calls } = fakeFetch(bufferRoute({ createPost: () => ({ __typename: "LimitReachedError", message: "Channel queue is full" }) }));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch });
    let err: unknown;
    try {
      await pub.publish(req({ destination: dest({ platform: "linkedin" }) }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PublishError);
    const pe = err as PublishError;
    expect(pe.opts.limitReached).toBe(true);
    expect(pe.opts.rejected).not.toBe(true);
    expect(pe.message).toContain("Channel queue is full");
    expect(createPostCalls(calls)).toBe(1);
  });

  it("reaproveita a URL do host no mesmo processo (caminho + tamanho + mtime)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "buffer-cache-"));
    const file = join(dir, "a.png");
    writeFileSync(file, "bytes");
    let uploads = 0;
    const host = { name: "h", supports: () => true, upload: async () => { uploads++; return "https://cdn.test/a.png"; } };
    const { fetch, calls } = fakeFetch(bufferRoute({}));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch, mediaHost: host });
    const media = [{ type: "image" as const, localPath: file, thirdParty: false }];
    await pub.publish(req({ destination: dest({ platform: "linkedin" }), media }));
    await pub.publish(req({ destination: dest({ platform: "linkedin" }), media }));
    expect(uploads).toBe(1);
    const assets = calls.filter((c) => String(c.body?.query ?? "").includes("createPost")).map((c) => c.body.variables.input.assets);
    expect(assets).toHaveLength(2);
    expect(assets[1]).toEqual(assets[0]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("BufferPublisher: status e uploads para a retenção", () => {
  it("normaliza os status do Buffer", () => {
    expect(normalizeBufferStatus("sent")).toBe("published");
    expect(normalizeBufferStatus("PUBLISHED")).toBe("published");
    expect(normalizeBufferStatus("error")).toBe("error");
    expect(normalizeBufferStatus("failed")).toBe("error");
    expect(normalizeBufferStatus("deleted")).toBe("deleted");
    expect(normalizeBufferStatus("not_found")).toBe("deleted");
    expect(normalizeBufferStatus("scheduled")).toBe("pending");
    expect(normalizeBufferStatus("qualquer_coisa")).toBe("pending");
  });

  it("consulta o post por id e devolve o status normalizado", async () => {
    const calls: any[] = [];
    const f = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push(body);
      return json({ data: { post: { id: body.variables.id, status: "sent" } } });
    }) as unknown as typeof fetch;
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: f });
    expect(await pub.status!("ext_1")).toEqual({ status: "published" });
    expect(calls[0].variables).toEqual({ id: "ext_1" });
    expect(String(calls[0].query)).toContain("post(input");
  });

  it("post inexistente devolve undefined", async () => {
    const f = (async () => json({ data: {} })) as unknown as typeof fetch;
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: f });
    expect(await pub.status!("nao_existe")).toBeUndefined();
  });

  it("grava cada upload no hook com item, caminho, url e host", async () => {
    const uploaded: { itemId: string; localPath: string; url: string; host: string }[] = [];
    const { fetch } = fakeFetch(bufferRoute({}));
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch, mediaHost: imageHost(), recordUpload: (u) => void uploaded.push(u) });
    await pub.publish(req({ destination: dest({ platform: "linkedin" }), media: [photo()] }));
    expect(uploaded).toEqual([{ itemId: "i1", localPath: "/tmp/a.jpg", url: "https://cdn.test/a.jpg", host: "fake", createdAt: expect.any(String) }]);
  });
});

describe("BufferPublisher: lote de status", () => {
  function batchNet(pages: { edges: { id: string; status: string; sentAt?: string }[]; hasNextPage: boolean; endCursor?: string }[]) {
    let postsCalls = 0;
    const f = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const q = String(body.query ?? "");
      if (q.includes("account {")) return json({ data: { account: { organizations: [{ id: "o1" }] } } });
      const page = pages[Math.min(postsCalls++, pages.length - 1)]!;
      return json({ data: { posts: { edges: page.edges.map((e) => ({ node: e })), pageInfo: { hasNextPage: page.hasNextPage, endCursor: page.endCursor ?? null } } } });
    }) as unknown as typeof fetch;
    return { f, get postsCalls() { return postsCalls; } };
  }

  it("mapeia sent, error e scheduled; id ausente não entra no Map", async () => {
    const net = batchNet([{ edges: [{ id: "a", status: "sent" }, { id: "b", status: "error" }, { id: "c", status: "scheduled" }], hasNextPage: false }]);
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: net.f });
    const r = await pub.statuses(["a", "b", "c", "z"]);
    expect([...r.statuses.entries()].sort()).toEqual([["a", "published"], ["b", "error"], ["c", "pending"]]);
    expect(r.statuses.has("z")).toBe(false);
    expect(r.calls).toBe(2); // 1 organizações + 1 página
  });

  it("traz o sentAt do post como publishedAt", async () => {
    const net = batchNet([{ edges: [{ id: "a", status: "sent", sentAt: "2026-11-12T10:00:00.000Z" }], hasNextPage: false }]);
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: net.f });
    const r = await pub.statuses(["a"]);
    expect(r.publishedAt?.get("a")).toBe("2026-11-12T10:00:00.000Z");
  });

  it("pagina quando hasNextPage", async () => {
    const net = batchNet([
      { edges: [{ id: "a", status: "sent" }], hasNextPage: true, endCursor: "c1" },
      { edges: [{ id: "b", status: "draft" }], hasNextPage: false },
    ]);
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: net.f });
    const r = await pub.statuses(["a", "b"]);
    expect(r.statuses.get("a")).toBe("published");
    expect(r.statuses.get("b")).toBe("pending");
    expect(net.postsCalls).toBe(2);
    expect(r.calls).toBe(3); // 1 organizações + 2 páginas
  });

  it("reaproveita a listagem no mesmo ciclo", async () => {
    const net = batchNet([{ edges: [{ id: "a", status: "sent" }, { id: "b", status: "sent" }], hasNextPage: false }]);
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: net.f });
    const first = await pub.statuses(["a"]);
    const second = await pub.statuses(["b"]);
    expect(net.postsCalls).toBe(1);
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(0); // cache do ciclo: nenhuma requisição
  });

  it("o teto é orçamento real: para antes da página que estouraria", async () => {
    const net = batchNet([
      { edges: [{ id: "a", status: "sent" }], hasNextPage: true, endCursor: "c1" },
      { edges: [{ id: "b", status: "sent" }], hasNextPage: false },
    ]);
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: net.f });
    const r = await pub.statuses(["a", "b"], { maxCalls: 2 });
    expect(r.calls).toBe(2); // 1 organizações + 1 página
    expect(r.capped).toBe(true);
    expect(r.statuses.get("a")).toBe("published");
    expect(r.statuses.has("b")).toBe(false);
    expect(net.postsCalls).toBe(1);
  });

  it("orçamento 1 gasta só na consulta de organizações e não pagina", async () => {
    const net = batchNet([{ edges: [{ id: "a", status: "sent" }], hasNextPage: false }]);
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: net.f });
    const r = await pub.statuses(["a"], { maxCalls: 1 });
    expect(r.calls).toBe(1);
    expect(r.capped).toBe(true);
    expect(r.statuses.size).toBe(0);
    expect(net.postsCalls).toBe(0);
    expect(r.pages).toBe(0);
  });

  it("teto de 3 páginas por ciclo: para, guarda o cursor e retoma no próximo", async () => {
    const afters: (string | null)[] = [];
    const f = (async (_url: string | URL | Request, init?: RequestInit) => {
      const q = String(JSON.parse(String(init?.body ?? "{}")).query ?? "");
      if (q.includes("account {")) return json({ data: { account: { organizations: [{ id: "o1" }] } } });
      const m = /after: "([^"]+)"/.exec(q);
      afters.push(m ? m[1] : null);
      const n = afters.length;
      return json({ data: { posts: { edges: [{ node: { id: `p${n}`, status: "sent" } }], pageInfo: { hasNextPage: true, endCursor: `c${n}` } } } });
    }) as unknown as typeof fetch;
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: f });

    const first = await pub.statuses(["z"]);
    expect(first.pages).toBe(3);
    expect(first.calls).toBe(4); // 1 organizações + 3 páginas
    expect(first.pending).toBe(1);
    expect(first.pagesCapped).toBe(true);
    expect(afters).toEqual([null, "c1", "c2"]);

    const second = await pub.statuses(["z"]);
    expect(second.pages).toBe(3);
    expect(afters.slice(3)).toEqual(["c3", "c4", "c5"]);
  });

  it("para na primeira página quando já tem todos os ids pedidos", async () => {
    const net = batchNet([{ edges: [{ id: "a", status: "sent" }], hasNextPage: true, endCursor: "c1" }]);
    const pub = new BufferPublisher({ apiKey: "K", channels: { linkedin: "li1" }, fetch: net.f });
    const r = await pub.statuses(["a"]);
    expect(r.pages).toBe(1);
    expect(r.pending).toBe(0);
    expect(net.postsCalls).toBe(1);
    expect(r.pagesCapped).toBeUndefined();
  });
});
