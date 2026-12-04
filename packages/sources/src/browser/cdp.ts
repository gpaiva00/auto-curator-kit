import type { SourceContext } from "@auto-curator/contracts";
import { RateLimiter, type LimiterOptions } from "./limiter.js";
import { BrowserError } from "./errors.js";
import { launchDedicatedChrome } from "./launch.js";

export { BrowserError, isStopError } from "./errors.js";
export { RateLimiter } from "./limiter.js";

export const DEFAULT_CDP_URL = "http://127.0.0.1:9222";
/** Um comando CDP sem resposta não pode travar a leitura para sempre. */
export const CDP_SEND_TIMEOUT_MS = 10_000;
const BROWSER_HINT = "O Chrome dedicado não está aberto. Rode scripts/chrome-reader.sh e entre com a conta secundária.";

/** Minimal DevTools client used to create a tab when Chrome answers but has no page target. */
export interface CdpClient {
  send(method: string, params?: object): Promise<unknown>;
  close(): void;
}

/** Opens the browser DevTools websocket with a handshake timeout, so a hung Chrome cannot block the reader forever. */
export function openCdpClient(url: string, opts: { timeoutMs?: number; sendTimeoutMs?: number; WebSocketImpl?: typeof WebSocket } = {}): Promise<CdpClient> {
  const WS = opts.WebSocketImpl ?? WebSocket;
  const timeoutMs = opts.timeoutMs ?? 2500;
  const sendTimeoutMs = opts.sendTimeoutMs ?? CDP_SEND_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const ws = new WS(url);
    const pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
    let seq = 0;
    let settled = false;
    let closed = false;
    /** Fecha a porta na hora para todos os comandos pendentes, sem cada um esperar o timeout inteiro. */
    const rejectPending = (message: string) => {
      closed = true;
      for (const [id, p] of [...pending]) {
        pending.delete(id);
        p.fail(new Error(message));
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch {}
      reject(new Error(`DevTools websocket não abriu em ${timeoutMs}ms`));
    }, timeoutMs);
    const unref = (timer as { unref?: () => void }).unref;
    if (unref) unref.call(timer);
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      reject(new Error(message));
    };
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
      const p = m.id !== undefined ? pending.get(m.id) : undefined;
      if (!p) return;
      pending.delete(m.id!);
      if (m.error) p.fail(new Error(m.error.message));
      else p.ok(m.result);
    };
    ws.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        send: (method, params = {}) => new Promise((ok, failSend) => {
          if (closed || ws.readyState !== 1) {
            failSend(new Error("DevTools socket fechado"));
            return;
          }
          const id = ++seq;
          let done = false;
          const timer = setTimeout(() => {
            if (done) return;
            done = true;
            pending.delete(id);
            rejectPending("DevTools socket fechado");
            try { ws.close(); } catch {}
            failSend(new Error(`DevTools não respondeu a ${method} em ${sendTimeoutMs}ms`));
          }, sendTimeoutMs);
          const unrefSend = (timer as { unref?: () => void }).unref;
          if (unrefSend) unrefSend.call(timer);
          pending.set(id, {
            ok: (v) => { if (done) return; done = true; clearTimeout(timer); ok(v); },
            fail: (e) => { if (done) return; done = true; clearTimeout(timer); failSend(e); },
          });
          try {
            ws.send(JSON.stringify({ id, method, params }));
          } catch (e) {
            pending.delete(id);
            if (!done) {
              done = true;
              clearTimeout(timer);
              failSend(e instanceof Error ? e : new Error(String(e)));
            }
          }
        }),
        close: () => ws.close(),
      });
    };
    ws.onerror = () => {
      const wasSettled = settled;
      fail("DevTools websocket failed");
      if (wasSettled) rejectPending("DevTools socket fechado");
    };
    ws.onclose = () => rejectPending("DevTools socket fechado");
  });
}

function defaultCdpClient(url: string): Promise<CdpClient> {
  return openCdpClient(url);
}

export interface EnsurePageOptions {
  cdpUrl: string;
  fetch?: typeof fetch;
  connectCdp?: (url: string) => Promise<CdpClient>;
}

/**
 * Chrome can stay up with zero page targets (all tabs closed), which breaks Playwright's contexts.
 * When /json/list has no page, creates one through the browser CDP, already minimized, in the background,
 * without focus or bringToFront. Reuses the page afterwards: it only creates when there is none.
 */
export async function ensurePageTarget(o: EnsurePageOptions): Promise<void> {
  const f = o.fetch ?? fetch;
  const listRes = await f(new URL("/json/list", o.cdpUrl), { signal: AbortSignal.timeout(2500) });
  const list = (await listRes.json()) as { type?: string }[];
  if (Array.isArray(list) && list.some((t) => t.type === "page")) return;
  const version = (await (await f(new URL("/json/version", o.cdpUrl), { signal: AbortSignal.timeout(2500) })).json()) as { webSocketDebuggerUrl: string };
  const cdp = await (o.connectCdp ?? defaultCdpClient)(version.webSocketDebuggerUrl);
  try {
    // Sem fallback: toda alternativa sem windowState pode abrir janela visível, e o Chrome do bot nunca aparece nem vem para a frente.
    await cdp.send("Target.createTarget", { url: "about:blank", newWindow: true, windowState: "minimized", background: true });
  } finally {
    cdp.close();
  }
}

const isContextError = (e: unknown): boolean => /Browser context management is not supported|sem contexto de navegação|context management/i.test(e instanceof Error ? e.message : String(e));

/** The debug port gives full control of the browser: only loopback is accepted. */
export function resolveCdpUrl(env: NodeJS.ProcessEnv): string {
  const raw = env.BROWSER_CDP_URL?.trim() || DEFAULT_CDP_URL;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new BrowserError(`BROWSER_CDP_URL inválida: "${raw}".`, "FAILED");
  }
  if (!/^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname)) {
    throw new BrowserError(`BROWSER_CDP_URL precisa apontar para esta máquina (127.0.0.1); recebi "${u.hostname}". A porta de depuração dá controle total do navegador.`, "FAILED");
  }
  return raw;
}

/** What a read does in a fresh background tab. */
export interface PageRequest {
  url: string;
  /** Plain JS expression evaluated in the page; its (JSON) value is returned. A string on purpose: see x-feed.ts. */
  script: string;
  /** Wait (up to readyTimeoutMs) for this selector before reading. */
  readySelector?: string;
  readyTimeoutMs?: number;
  /** Click a tab by accessible name (e.g. X "Following"). */
  clickTab?: RegExp;
  /** How many times to scroll down (human-like wheel moves). */
  scrolls?: number;
  scrollPx?: number;
  /** Min/max dwell before reading, in ms. */
  dwellMs?: [number, number];
}

/** The seam between sources and the browser. Tests inject a fake; production uses CdpPageReader. */
export interface PageReader {
  isAvailable(): Promise<boolean>;
  read<T>(req: PageRequest): Promise<T>;
}

/** The little a read needs from a tab (a Playwright Page adapts to it, tests fake it). */
export interface TabPage {
  goto(url: string, o: { timeoutMs: number }): Promise<void>;
  clickTab(name: RegExp, timeoutMs: number): Promise<void>;
  waitForSelector(selector: string, timeoutMs: number): Promise<void>;
  moveMouse(x: number, y: number): Promise<void>;
  wheel(dy: number): Promise<void>;
  evaluate(script: string): Promise<unknown>;
  close(): Promise<void>;
}
export interface Connection {
  newTab(): Promise<TabPage>;
  close(): Promise<void>;
}

export interface CdpReaderOptions {
  cdpUrl: string;
  navTimeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Test seam: replaces playwright's connectOverCDP. */
  connect?: (cdpUrl: string) => Promise<Connection>;
  /** Opens the dedicated Chrome when its port is down (see launch.ts). Throws NOT_AVAILABLE when it cannot stay hidden. */
  launch?: () => Promise<void>;
  /** Test seam: makes sure a page target exists. Defaults to ensurePageTarget. */
  ensurePage?: () => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Reads pages the way a person would: in a REAL Chrome (dedicated profile, logged in with a SECONDARY account) over the
 * DevTools protocol. Opens a background tab, waits, scrolls a little, evaluates a script. No private API, no cookies
 * handed to third parties. Still automated access to a third-party site: keep the volume low.
 */
export class CdpPageReader implements PageReader {
  private readonly f: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly rnd: () => number;

  constructor(private readonly o: CdpReaderOptions) {
    this.f = o.fetch ?? fetch;
    this.sleep = o.sleep ?? defaultSleep;
    this.rnd = o.random ?? Math.random;
    resolveCdpUrl({ BROWSER_CDP_URL: o.cdpUrl });
  }

  async isAvailable(): Promise<boolean> {
    if (this.o.connect) return true;
    if (await this.probe()) return true;
    if (!this.o.launch) return false;
    // one launch at a time, however many reads ask at once
    this.launching ??= this.o.launch().finally(() => (this.launching = undefined));
    try { await this.launching; } catch (e) {
      // A launch that cannot guarantee a hidden window must say why; do not hide it behind the generic hint.
      if (e instanceof BrowserError) throw e;
      throw new BrowserError(BROWSER_HINT, "NOT_AVAILABLE");
    }
    return this.probe();
  }

  private launching?: Promise<void>;

  private async probe(): Promise<boolean> {
    try {
      const r = await this.f(new URL("/json/version", this.o.cdpUrl), { signal: AbortSignal.timeout(2500) });
      return r.ok;
    } catch {
      return false;
    }
  }

  private ensurePage(): Promise<void> {
    return (this.o.ensurePage ?? (() => ensurePageTarget({ cdpUrl: this.o.cdpUrl, fetch: this.f })))();
  }

  async read<T>(req: PageRequest): Promise<T> {
    if (!(await this.isAvailable())) throw new BrowserError(BROWSER_HINT, "NOT_AVAILABLE");
    try {
      return await this.readOnce(req);
    } catch (e) {
      if (!isContextError(e)) throw e;
    }
    // Chrome answered but had no page for Playwright (context error): create one and try once more.
    try {
      await this.ensurePage();
    } catch {
      throw new BrowserError(BROWSER_HINT, "NOT_AVAILABLE");
    }
    try {
      return await this.readOnce(req);
    } catch (e) {
      if (isContextError(e)) throw new BrowserError(BROWSER_HINT, "NOT_AVAILABLE");
      throw e;
    }
  }

  private async readOnce<T>(req: PageRequest): Promise<T> {
    try {
      await this.ensurePage();
    } catch {
      throw new BrowserError(BROWSER_HINT, "NOT_AVAILABLE");
    }
    const conn = await (this.o.connect ?? connectPlaywright)(this.o.cdpUrl);
    try {
      const page = await conn.newTab();
      try {
        await page.goto(req.url, { timeoutMs: this.o.navTimeoutMs ?? 45_000 });
        if (req.clickTab) await page.clickTab(req.clickTab, 8000).catch(() => {});
        if (req.readySelector) await page.waitForSelector(req.readySelector, req.readyTimeoutMs ?? 15_000).catch(() => {});
        const [lo, hi] = req.dwellMs ?? [2500, 5500];
        await this.sleep(lo + this.rnd() * (hi - lo));
        await page.moveMouse(300 + this.rnd() * 400, 300 + this.rnd() * 300);
        for (let i = 0; i < (req.scrolls ?? 0); i++) {
          await page.wheel((req.scrollPx ?? 700) + this.rnd() * 400);
          await this.sleep(1200 + this.rnd() * 1500);
        }
        return (await page.evaluate(req.script)) as T;
      } finally {
        await page.close().catch(() => {});
      }
    } finally {
      await conn.close().catch(() => {}); // for connectOverCDP this only disconnects; Chrome stays open
    }
  }
}

/** Default connection: playwright-core over CDP, opening tabs in the background so the dedicated window never jumps to front. */
async function connectPlaywright(cdpUrl: string): Promise<Connection> {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.connectOverCDP(cdpUrl);
  return {
    async newTab() {
      const ctx = browser.contexts()[0];
      if (!ctx) throw new BrowserError("O Chrome dedicado está sem contexto de navegação.", "FAILED");
      const cdp = await browser.newBrowserCDPSession();
      let page;
      try {
        [page] = await Promise.all([ctx.waitForEvent("page", { timeout: 15_000 }), cdp.send("Target.createTarget", { url: "about:blank", background: true })]);
      } finally {
        await cdp.detach().catch(() => {});
      }
      const p = page;
      return {
        goto: async (url, o) => void (await p.goto(url, { waitUntil: "domcontentloaded", timeout: o.timeoutMs })),
        clickTab: async (name, timeoutMs) => void (await p.getByRole("tab", { name }).first().click({ timeout: timeoutMs })),
        waitForSelector: async (sel, timeoutMs) => void (await p.waitForSelector(sel, { timeout: timeoutMs })),
        moveMouse: async (x, y) => void (await p.mouse.move(x, y, { steps: 8 })),
        wheel: async (dy) => void (await p.mouse.wheel(0, dy)),
        evaluate: (script) => p.evaluate(script),
        close: () => p.close(),
      };
    },
    close: () => browser.close(),
  };
}

export interface BrowserLimits {
  minDelaySeconds: number;
  maxPerHour: number;
  cooldownMinutes: number;
}

/** A page reader behind the persistent limiter: this is what x-feed and instagram-profile talk to. */
export class BrowserSession {
  constructor(readonly reader: PageReader, readonly limiter: RateLimiter) {}

  isAvailable(): Promise<boolean> {
    return this.reader.isAvailable();
  }

  /** One rate-limited read. A block page (login/challenge) must be reported by the caller with `limiter.trip()`. */
  read<T>(req: PageRequest): Promise<T> {
    return this.limiter.schedule(() => this.reader.read<T>(req));
  }
}

export interface OpenBrowserOptions {
  limits: BrowserLimits & { jitterSeconds?: number };
  /** Key prefix of the limiter state inside SourceContext.state. */
  stateKey?: string;
  reader?: PageReader;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  limiterOverrides?: Partial<LimiterOptions>;
}

/** Shared entry point: connects to the dedicated Chrome (BROWSER_CDP_URL, default http://127.0.0.1:9222) with limits persisted in `ctx.state`. */
export function openBrowser(ctx: Pick<SourceContext, "env" | "state">, o: OpenBrowserOptions): BrowserSession {
  const cdpUrl = resolveCdpUrl(ctx.env);
  const reader =
    o.reader ??
    new CdpPageReader({
      cdpUrl,
      fetch: o.fetch,
      sleep: o.sleep,
      launch: () => launchDedicatedChrome({ cdpUrl, name: ctx.env.CHROME_READER_NAME, script: ctx.env.CHROME_READER_SCRIPT }),
    });
  const limiter = new RateLimiter({ ...o.limits, store: ctx.state, key: o.stateKey ?? "browser.limiter", sleep: o.sleep, ...o.limiterOverrides });
  return new BrowserSession(reader, limiter);
}
