import { describe, expect, it } from "vitest";
import type { ProfileConfig } from "@auto-curator/contracts";
import { collectPautaSources } from "../src/pauta.js";

const cfg: ProfileConfig["research"] = { enabled: true, maxSources: 4, windowDays: 7, hl: "pt-BR", gl: "BR" };
const now = new Date("2026-12-05T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function rss(items: { title: string; link: string; date: string }[]): string {
  return `<?xml version="1.0"?><rss><channel>${items
    .map((i) => `<item><title>${i.title}</title><link>${i.link}</link><pubDate>${i.date}</pubDate></item>`)
    .join("")}</channel></rss>`;
}

const body = (word: string) => `<html><body><article>${Array.from({ length: 6 }, () => `<p>${word} reportagem com detalhes suficientes para ter corpo util e passar do limite minimo de duzentos caracteres no texto lido.</p>`).join("")}</article></body></html>`;

/** Fake do Google News: feed, página de redirect, batchexecute e páginas dos publishers. */
function fakeNet(opts: {
  items: { title: string; id: string; site: string; date: string }[];
  pages?: Record<string, string | number>;
  feedStatus?: number;
}) {
  const calls: string[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("news.google.com/rss/search")) {
      if (opts.feedStatus) return new Response("", { status: opts.feedStatus });
      return new Response(rss(opts.items.map((i) => ({ title: i.title, link: `https://news.google.com/rss/articles/${i.id}`, date: i.date }))), { status: 200, headers: { "content-type": "application/rss+xml" } });
    }
    if (u.includes("batchexecute")) {
      const id = new URLSearchParams(String(init?.body)).get("f.req") ?? "";
      const item = opts.items.find((i) => id.includes(`\\"${i.id}\\"`) || id.includes(`"${i.id}"`));
      return new Response(`)]}'\\n[["wrb.fr","Fbv4je","[[\\"garturlres\\",\\"https://${item?.site}/${item?.id}\\"]]"]]`, { status: 200 });
    }
    if (u.includes("/rss/articles/")) {
      const rid = /\/rss\/articles\/([^/?]+)/.exec(u)?.[1];
      const item = opts.items.find((i) => i.id === rid);
      return new Response(`<html><body><div data-n-a-id="${item?.id}" data-n-a-ts="1700000000" data-n-a-sg="sig"></div></body></html>`, { status: 200, headers: { "content-type": "text/html" } });
    }
    const page = opts.pages?.[u];
    if (page === 429) return new Response("", { status: 429 });
    if (typeof page === "string") return new Response(page, { status: 200, headers: { "content-type": "text/html" } });
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const recent = new Date(now.getTime() - 2 * DAY).toISOString();

describe("coleta de fontes da pauta", () => {
  it("4 domínios bons viram 4 fontes com trecho", async () => {
    const items = ["a", "b", "c", "d"].map((id) => ({ title: `Notícia ${id}`, id, site: `site-${id}.com.br`, date: recent }));
    const net = fakeNet({ items, pages: Object.fromEntries(items.map((i) => [`https://${i.site}/${i.id}`, body(i.id)])) });
    const sources = await collectPautaSources("Muse", cfg, { fetch: net.f }, now);
    expect(sources).toHaveLength(4);
    expect(sources.map((s) => s.site)).toEqual(["site-a.com.br", "site-b.com.br", "site-c.com.br", "site-d.com.br"]);
    expect(sources[0]!.excerpt.length).toBeGreaterThan(100);
    expect(sources[0]!.publishedAt).toBe(recent);
  });

  it("uma fonte útil só devolve uma", async () => {
    const items = [
      { title: "Boa", id: "a", site: "bom.com.br", date: recent },
      { title: "Curta", id: "b", site: "curto.com.br", date: recent },
    ];
    const net = fakeNet({
      items,
      pages: { "https://bom.com.br/a": body("boa"), "https://curto.com.br/b": "<html><body><article><p>curta</p></article></body></html>" },
    });
    expect(await collectPautaSources("Muse", cfg, { fetch: net.f }, now)).toHaveLength(1);
  });

  it("zero fonte quando o feed falha ou tudo é antigo", async () => {
    const velho = new Date(now.getTime() - 30 * DAY).toISOString();
    const net = fakeNet({ items: [{ title: "Velha", id: "a", site: "velho.com.br", date: velho }], pages: { "https://velho.com.br/a": body("velha") } });
    expect(await collectPautaSources("Muse", cfg, { fetch: net.f }, now)).toHaveLength(0);
    const fail = fakeNet({ items: [], feedStatus: 500 });
    expect(await collectPautaSources("Muse", cfg, { fetch: fail.f }, now)).toHaveLength(0);
  });

  it("página de paywall/JS sem texto é descartada", async () => {
    const items = [
      { title: "Paga", id: "a", site: "paywall.com.br", date: recent },
      { title: "Boa", id: "b", site: "bom.com.br", date: recent },
    ];
    const net = fakeNet({
      items,
      pages: { "https://paywall.com.br/a": "<html><body><div>Assine para ler</div></body></html>", "https://bom.com.br/b": body("boa") },
    });
    const sources = await collectPautaSources("Muse", cfg, { fetch: net.f }, now);
    expect(sources).toHaveLength(1);
    expect(sources[0]!.site).toBe("bom.com.br");
  });

  it("deduplica por domínio e por título normalizado", async () => {
    const items = [
      { title: "Mesma notícia", id: "a1", site: "repetido.com.br", date: recent },
      { title: "Mesma notícia!", id: "a2", site: "repetido.com.br", date: recent },
      { title: "MESMA NOTICIA", id: "a3", site: "outro.com.br", date: recent },
      { title: "Outra", id: "b", site: "bom.com.br", date: recent },
    ];
    const pages: Record<string, string> = {};
    for (const i of items) pages[`https://${i.site}/${i.id}`] = body(i.id);
    const net = fakeNet({ items, pages });
    const sources = await collectPautaSources("Muse", cfg, { fetch: net.f }, now);
    expect(sources).toHaveLength(2);
  });

  it("429 em uma fonte não derruba as outras", async () => {
    const items = [
      { title: "Bloqueada", id: "a", site: "bloqueada.com.br", date: recent },
      { title: "Boa", id: "b", site: "bom.com.br", date: recent },
    ];
    const net = fakeNet({ items, pages: { "https://bloqueada.com.br/a": 429, "https://bom.com.br/b": body("boa") } });
    const sources = await collectPautaSources("Muse", cfg, { fetch: net.f }, now);
    expect(sources).toHaveLength(1);
    expect(sources[0]!.site).toBe("bom.com.br");
  });
});
