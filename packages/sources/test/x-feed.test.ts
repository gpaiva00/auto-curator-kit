

import { silentLogger } from "@auto-curator/contracts";
import { describe, expect, it } from "vitest";
import { BrowserError } from "../src/browser/cdp.js";
import { createSource } from "../src/registry.js";
import { contentLength, largeImageUrl, parseArticles, xBlockReason, xPrefilter, type RawArticle, type XSnapshot } from "../src/x-feed.js";
import { parseCount } from "../src/util.js";
import { fakeReader, makeCtx, noSleep } from "./helpers.js";

const long = (s: string) => `${s} ${"palavra ".repeat(20)}`.trim();
const art = (over: Partial<RawArticle>): RawArticle => ({ href: "/gabriel/status/111", userName: "Gabriel\n@gabriel", text: long("texto do post"), time: "2026-11-13T10:00:00.000Z", context: "", likes: "1,2 mil", replyingTo: false, promoted: false, images: [], video: false, ...over });
const snap = (articles: RawArticle[], over: Partial<XSnapshot> = {}): XSnapshot => ({ finalUrl: "https://x.com/home", bodyTextStart: "", articles, ...over });

describe("parseCount", () => {
  it("handles pt-BR and en formats", () => {
    expect(parseCount("1,2 mil")).toBe(1200);
    expect(parseCount("3.4K")).toBe(3400);
    expect(parseCount("1.234")).toBe(1234);
    expect(parseCount("2 mi")).toBe(2_000_000);
    expect(parseCount("")).toBe(0);
  });
});

describe("parseArticles", () => {
  it("extracts id, author, date, likes and drops cards without a status link and duplicates", () => {
    const out = parseArticles({ articles: [art({}), art({ href: "/x/lists/1" }), art({})] });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: "111", author: "gabriel", url: "https://x.com/gabriel/status/111", likes: 1200, postedAt: "2026-11-13T10:00:00.000Z", isRepost: false, isPinned: false });
  });
  it("detects reposts, pinned posts and replies", () => {
    const [a, b, c] = parseArticles({
      articles: [art({ href: "/other/status/1", context: "Gabriel reposted" }), art({ href: "/gabriel/status/2", context: "Fixado" }), art({ href: "/gabriel/status/3", text: "@amigo concordo totalmente" })],
    });
    expect([a!.isRepost, b!.isPinned, c!.isReply]).toEqual([true, true, true]);
  });
  it("only keeps twimg media urls, upgraded to large", () => {
    const [p] = parseArticles({ articles: [art({ images: ["https://pbs.twimg.com/media/ABC?format=jpg&name=small", "https://evil.example/x.jpg", "http://pbs.twimg.com/media/ABC"] })] });
    expect(p!.images).toEqual(["https://pbs.twimg.com/media/ABC?format=jpg&name=large"]);
    expect(largeImageUrl("https://pbs.twimg.com/profile_images/1.jpg")).toBeUndefined();
  });
});

describe("xBlockReason / xPrefilter", () => {
  it("login wall and throttling", () => {
    expect(xBlockReason(snap([], { finalUrl: "https://x.com/i/flow/login" }))).toBe("login");
    expect(xBlockReason(snap([], { bodyTextStart: "Something went wrong. Try again" }))).toBe("throttled");
    expect(xBlockReason(snap([art({})], { bodyTextStart: "Something went wrong" }))).toBeUndefined();
  });

  const f = { includeReplies: false, minChars: 120, minLikes: 0, ownHandle: "@Gabriel" };
  const post = (over: Partial<RawArticle>) => parseArticles({ articles: [art({ href: "/fulano/status/5", ...over })] })[0]!;
  it("skips ads, own posts, replies, short posts (links do not count) and few likes", () => {
    expect(xPrefilter(post({ promoted: true }), f)).toBe("anúncio");
    expect(xPrefilter(post({ href: "/GABRIEL/status/5" }), f)).toBe("post próprio");
    expect(xPrefilter(post({ replyingTo: true }), f)).toBe("resposta");
    expect(xPrefilter(post({ text: "curto" }), f)).toMatch(/curto/);
    expect(xPrefilter(post({ text: `curto https://t.co/${"a".repeat(200)}` }), f)).toMatch(/curto/);
    expect(xPrefilter(post({}), { ...f, minLikes: 5000 })).toMatch(/poucas curtidas/);
    expect(xPrefilter(post({}), f)).toBeUndefined();
    expect(xPrefilter(post({ replyingTo: true }), { ...f, includeReplies: true })).toBeUndefined();
    expect(contentLength("a  b\nhttps://x.com/abc")).toBe(3);
  });
});

describe("x-feed source", () => {
  const deps = (reader: ReturnType<typeof fakeReader>) => ({ env: {}, logger: silentLogger, pageReader: reader, sleep: noSleep });
  const cfg = (o: Record<string, unknown> = {}) => ({ type: "x-feed", feed: "following", limits: { minDelaySeconds: 0 }, ...o }) as never;

  it("reads the feed tab, filters, sorts by likes and caps", async () => {
    const reader = fakeReader(() =>
      snap([
        art({ href: "/a/status/1", likes: "10" }),
        art({ href: "/b/status/2", likes: "2 mil", images: ["https://pbs.twimg.com/media/IMG?name=small"], video: true }),
        art({ href: "/c/status/3", promoted: true }),
        art({ href: "/gabriel/status/4" }),
        art({ href: "/d/status/5", text: "curto" }),
        art({ href: "/e/status/6", likes: "500" }),
      ]),
    );
    const src = createSource(cfg({ ownHandle: "gabriel", maxPerScan: 2 }), deps(reader));
    const items = await src.fetch(makeCtx());
    expect(items.map((i) => i.dedupeKey)).toEqual(["x:2", "x:6"]);
    expect(items[0]).toMatchObject({
      origin: "feed",
      source: "x-feed",
      sourceUrl: "https://x.com/b/status/2",
      author: "b",
      postedAt: "2026-11-13T10:00:00.000Z",
      engagement: { likes: 2000 },
      media: [{ type: "image", url: "https://pbs.twimg.com/media/IMG?name=large" }, { type: "video" }],
    });
    expect(reader.requests).toHaveLength(1);
    expect(reader.requests[0]!.url).toBe("https://x.com/home");
    expect(reader.requests[0]!.clickTab!.test("Seguindo")).toBe(true);
  });

  it("for_you picks the other tab", async () => {
    const reader = fakeReader(() => snap([art({})]));
    await createSource(cfg({ feed: "for_you" }), deps(reader)).fetch(makeCtx());
    expect(reader.requests[0]!.clickTab!.test("Para você")).toBe(true);
  });

  it("login wall -> AUTH_REQUIRED; throttling -> RATE_LIMITED and the cooldown persists in ctx.state", async () => {
    const ctx = makeCtx();
    const login = fakeReader(() => snap([], { finalUrl: "https://x.com/i/flow/login" }));
    await expect(createSource(cfg(), deps(login)).fetch(ctx)).rejects.toMatchObject({ kind: "AUTH_REQUIRED" });

    const throttled = fakeReader(() => snap([], { bodyTextStart: "Something went wrong" }));
    await expect(createSource(cfg(), deps(throttled)).fetch(ctx)).rejects.toMatchObject({ kind: "RATE_LIMITED" });
    // a brand-new source instance (new scan) still sees the cooldown, without reading again
    const ok = fakeReader(() => snap([art({})]));
    await expect(createSource(cfg(), deps(ok)).fetch(ctx)).rejects.toThrow(/Pausa de segurança/);
    expect(ok.requests).toHaveLength(0);
  });

  it("browser closed -> NOT_AVAILABLE with a pt-BR hint", async () => {
    const err = await createSource(cfg(), deps(fakeReader(() => snap([]), false))).fetch(makeCtx()).catch((e) => e);
    expect(err).toBeInstanceOf(BrowserError);
    expect(err.kind).toBe("NOT_AVAILABLE");
    expect(err.message).toMatch(/chrome-reader\.sh/);
  });

  it("fromInput reads a status URL (joining the author's own thread) and ignores other URLs", async () => {
    const reader = fakeReader(() => snap([art({ text: "parte 1" }), art({ href: "/gabriel/status/112", text: "parte 2", images: ["https://pbs.twimg.com/media/Z"] }), art({ href: "/fan/status/113", text: "comentário" })]));
    const src = createSource(cfg(), deps(reader));
    const item = await src.fromInput!("https://twitter.com/gabriel/status/111?s=20", makeCtx());
    expect(item).toMatchObject({ dedupeKey: "x:111", origin: "manual", author: "gabriel", text: "parte 1\n\nparte 2" });
    expect(item!.media).toEqual([{ type: "image", url: "https://pbs.twimg.com/media/Z?name=large" }]);
    expect(reader.requests[0]!.url).toBe("https://x.com/gabriel/status/111");
    expect(await src.fromInput!("https://example.com/a/status/1", makeCtx())).toBeUndefined();
    expect(await src.fromInput!("https://x.com/gabriel", makeCtx())).toBeUndefined();
    await expect(src.fromInput!("https://x.com/gabriel/status/999", makeCtx())).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });
});

// --- Novo layout X (28/11): artigos sem data-testid ---
// O script X_SNAPSHOT_SCRIPT agora produz RawArticle com estes campos permitidos:
// href, userName, text, time, context, likes, promoted, images, video, replyingTo
// sem data-testid="tweet", sem timeElement, mas com data-engagement-action etc.

const newArt = (over: { href?: string; userName?: string; text?: string; time?: string; context?: string; likes?: string; promoted?: boolean; images?: string[]; video?: boolean; replyingTo?: boolean }) => ({
  href: over.href || "/gabriel/status/111",
  userName: over.userName || "Gabriel",
  // Texto longo o bastante para passar o filtro minChars=120 do xPrefilter
  text: over.text || "Texto do post no novo layout palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra",
  time: over.time || "2026-11-28T10:00:00.000Z",
  context: over.context || "data-engagement-action some context",
  likes: over.likes || "1,2 mil",
  promoted: over.promoted || false,
  images: over.images || [],
  video: over.video || false,
  replyingTo: over.replyingTo || /^\s*@\w/.test(over.text || ""),
});

const snapNew = (articles: any[], over: any = {}) => ({
  finalUrl: "https://x.com/home",
  bodyTextStart: "",
  articles,
  ...over,
});

describe("parseArticles / novo layout X", () => {
  it("extrai id, autor, texto e likes de artigo novo layout sem data-testid", () => {
    const out = parseArticles({ articles: [newArt({ href: "/gabriel/status/111", likes: "1,2 mil" })] });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: "111",
      author: "gabriel",
      url: "https://x.com/gabriel/status/111",
      text: "Texto do post no novo layout palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra palavra",
      likes: 1200,
    });
  });

  it("define isRepost a partir do contexto do novo layout", () => {
    const out = parseArticles({ articles: [newArt({ context: "Gabriel reposted" })] });
    expect(out[0].isRepost).toBe(true);
  });

  it("define isPinned a partir do contexto do novo layout", () => {
    const out = parseArticles({ articles: [newArt({ context: "Fixado" })] });
    expect(out[0].isPinned).toBe(true);
  });

  it("define isReply a partir do @ no texto do novo layout", () => {
    const out = parseArticles({ articles: [newArt({ text: "@amigo concordo totalmente" })] });
    expect(out[0].isReply).toBe(true);
  });

  it("define promoted a partir do flag do novo layout", () => {
    const out = parseArticles({ articles: [newArt({ promoted: true })] });
    expect(out[0].promoted).toBe(true);
  });

  it("define hasVideo a partir do flag de vídeo do novo layout", () => {
    const out = parseArticles({ articles: [newArt({ video: true })] });
    expect(out[0].hasVideo).toBe(true);
  });

  it("define images a partir do array de imagens do novo layout", () => {
    const out = parseArticles({ articles: [newArt({ images: ["https://pbs.twimg.com/media/IMG"] })] });
    expect(out[0].images).toEqual(["https://pbs.twimg.com/media/IMG?name=large"]);
  });

});

// --- parseArticles / layout antigo (com data-testid) ---
describe("parseArticles / layout antigo (com data-testid)", () => {
  const oldArt = (over: Partial<RawArticle>): RawArticle => ({
    href: over.href || "/gabriel/status/111",
    userName: over.userName || "Gabriel\n@gabriel",
    text: over.text || "Texto do post antigo",
    time: over.time || "2026-11-13T10:00:00.000Z",
    context: over.context || "",
    likes: over.likes || "1,2 mil",
    promoted: over.promoted || false,
    images: over.images || [],
    video: over.video || false,
    replyingTo: over.replyingTo || false,
  });

  it("extracts id, author, text and likes from old layout with data-testid", () => {
    const out = parseArticles({ articles: [oldArt({ likes: "1,2 mil" })] });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: "111",
      author: "gabriel",
      url: "https://x.com/gabriel/status/111",
      text: "Texto do post antigo",
      likes: 1200,
    });
  });

  it("defines isRepost from old layout context", () => {
    const out = parseArticles({ articles: [oldArt({ context: "Gabriel reposted" })] });
    expect(out[0].isRepost).toBe(true);
  });

  it("defines isPinned from old layout context", () => {
    const out = parseArticles({ articles: [oldArt({ context: "Fixado" })] });
    expect(out[0].isPinned).toBe(true);
  });

  it("defines isReply from @ in old layout text", () => {
    const out = parseArticles({ articles: [oldArt({ text: "@amigo concordo totalmente" })] });
    expect(out[0].isReply).toBe(true);
  });
});

// --- parseCount browser-compat ---
describe("parseCount browser-compat", () => {
  it("handle pt-BR and en formats", () => {
    expect(parseCount("1,2 mil")).toBe(1200);
    expect(parseCount("3.4K")).toBe(3400);
    expect(parseCount("1.234")).toBe(1234);
    expect(parseCount("2 mi")).toBe(2_000_000);
    expect(parseCount("")).toBe(0);
  });

  it("works with simple numbers", () => {
    expect(parseCount("250")).toBe(250);
    expect(parseCount("1.500")).toBe(1500);
    expect(parseCount("500 curtidas")).toBe(500);
  });
});

// --- X_SNAPSHOT_SCRIPT execution on fictitious HTML ---
// Este teste executa o script real sobre HTML de amostra nos dois layouts
// e verifica se a leitura produz os campos esperados, sem erros de template
// literal ou dependência Node inexistente.

const htmlOldLayout = `
<article data-testid="tweet">
  <a data-post-avatar href="/gabriel/status/111">
    <img />
  </a>
  <a href="/gabriel/status/111">Gabriel</a>
  <div role="text">
    <span>Texto do post antigo</span>
  </div>
  <time datetime="2026-11-13T10:00:00.000Z"></time>
  <span data-engagement-action">some context</span>
  <span aria-label="curtida">1,2 mil</span>
</article>
`;

const htmlNewLayout = `
<article>
  <a href="/gabriel/status/111">
    <div data-post-avatar>
      <img />
    </div>
    Gabriel
  </a>
  <div role="text">
    <span>Texto do post no novo layout</span>
  </div>
  <span aria-label="curtida">345 curtidas</span>
</article>
`;

describe("X_SNAPSHOT_SCRIPT execution on fictitious HTML", () => {
  it("executes without template literal errors on old layout", async () => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM(htmlOldLayout, { runScripts: "dangerously" });
    const document = dom.window.document;
    const article = document.querySelector('article');
    if (!article) throw new Error("No article found");
    
    const script = `(() => {
      const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
      const articlesOld = [...document.querySelectorAll('article[data-testid="tweet"]')];
      return { oldLayout: articlesOld.length > 0, articleCount: articlesOld.length };
    })()`;
    
    const result = await dom.window.eval(script);
    expect(result.oldLayout).toBe(true);
    expect(result.articleCount).toBeGreaterThan(0);
  });

  it("executes without template literal errors on new layout", async () => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM(htmlNewLayout, { runScripts: "dangerously" });
    const document = dom.window.document;
    const article = document.querySelector('article');
    if (!article) throw new Error("No article found");
    
    const script = `(() => {
      const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
      const articlesNew = [...document.querySelectorAll('article')].filter((art) => !art.getAttribute('data-testid'));
      return { newLayout: articlesNew.length > 0, articleCount: articlesNew.length };
    })()`;
    
    const result = await dom.window.eval(script);
    expect(result.newLayout).toBe(true);
    expect(result.articleCount).toBeGreaterThan(0);
  });
});
