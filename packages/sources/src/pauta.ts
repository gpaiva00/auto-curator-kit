import type { Logger, ProfileConfig } from "@auto-curator/contracts";
import { errMsg } from "@auto-curator/contracts";
import { resolveGoogleNewsUrl } from "./feed-media.js";
import { articleText } from "./html.js";
import { readHtml } from "./page.js";
import { buildGoogleNewsUrl } from "./google-news.js";
import { parseFeed } from "./rss.js";
import { BOT_UA, hostOf } from "./util.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PautaSourceEvidence {
  title: string;
  url: string;
  site: string;
  publishedAt: string;
  excerpt: string;
  /** Texto completo usado para validar a citação literal; não é gravado no item. */
  text: string;
}

const normalizeTitle = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Lê até 8 resultados do Google News para o assunto e devolve até `maxSources` domínios distintos
 * com trecho útil. Falha em uma fonte (timeout, 429, rede, paywall/JS) não derruba as outras.
 */
export async function collectPautaSources(
  topic: string,
  cfg: ProfileConfig["research"],
  deps: { fetch?: typeof fetch; logger?: Pick<Logger, "warn" | "debug">; timeoutSeconds?: number },
  now: Date,
): Promise<PautaSourceEvidence[]> {
  const f = deps.fetch ?? fetch;
  const timeoutMs = (deps.timeoutSeconds ?? 15) * 1000;
  const url = buildGoogleNewsUrl({ query: `${topic.trim()} when:${cfg.windowDays}d`, hl: cfg.hl, gl: cfg.gl });
  let xml: string;
  try {
    const res = await f(url, {
      headers: { "user-agent": BOT_UA, accept: "application/rss+xml, application/xml, text/xml, */*" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      deps.logger?.warn(`pauta: Google News respondeu HTTP ${res.status}`);
      return [];
    }
    xml = await res.text();
  } catch (e) {
    deps.logger?.warn(`pauta: não consegui ler o Google News (${errMsg(e)})`);
    return [];
  }

  const cutoff = now.getTime() - cfg.windowDays * DAY_MS;
  const candidates = parseFeed(xml)
    .filter((it) => {
      const t = it.publishedAt ? Date.parse(it.publishedAt) : NaN;
      return Number.isFinite(t) && t >= cutoff && t <= now.getTime() + DAY_MS;
    })
    .slice(0, 8);

  const out: PautaSourceEvidence[] = [];
  const sites = new Set<string>();
  const titles = new Set<string>();
  for (const it of candidates) {
    if (out.length >= cfg.maxSources) break;
    let resolved: string | undefined;
    try {
      resolved = await resolveGoogleNewsUrl(it.link, f, timeoutMs);
    } catch (e) {
      deps.logger?.debug(`pauta: não resolvi o link de "${it.title}": ${errMsg(e)}`);
    }
    if (!resolved) continue;
    const site = hostOf(resolved);
    const titleKey = normalizeTitle(it.title);
    if (!site || sites.has(site) || titles.has(titleKey)) continue;

    try {
      const page = await readHtml(resolved, f, { timeoutMs });
      if (!page) continue;
      const text = articleText(page.html, 4000);
      if (text.length < 200) continue; // paywall/JS sem corpo útil
      sites.add(site);
      titles.add(titleKey);
      out.push({
        title: it.title,
        url: page.finalUrl || resolved,
        site,
        publishedAt: it.publishedAt!,
        excerpt: text.slice(0, 1200),
        text,
      });
    } catch (e) {
      deps.logger?.debug(`pauta: não li "${it.title}": ${errMsg(e)}`);
    }
  }
  return out;
}
