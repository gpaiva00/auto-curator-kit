import { describe, expect, it } from "vitest";
import { CdpPageReader, RateLimiter, ensurePageTarget, openCdpClient, resolveCdpUrl, type TabPage } from "../src/browser/cdp.js";

describe("resolveCdpUrl", () => {
  it("defaults to 127.0.0.1:9222 and refuses non-loopback hosts", () => {
    expect(resolveCdpUrl({})).toBe("http://127.0.0.1:9222");
    expect(resolveCdpUrl({ BROWSER_CDP_URL: "http://localhost:9333" })).toBe("http://localhost:9333");
    expect(() => resolveCdpUrl({ BROWSER_CDP_URL: "http://example.com:9222" })).toThrow(/127\.0\.0\.1/);
    expect(() => resolveCdpUrl({ BROWSER_CDP_URL: "lixo" })).toThrow(/inválida/);
  });
});

describe("RateLimiter", () => {
  const mk = (o: Partial<ConstructorParameters<typeof RateLimiter>[0]> & { t: { now: number } }) => {
    const sleeps: number[] = [];
    const store = new Map<string, string>();
    const lim = () => new RateLimiter({ minDelaySeconds: 10, maxPerHour: 3, cooldownMinutes: 30, store: { get: (k) => store.get(k), set: (k, v) => void store.set(k, v) }, now: () => o.t.now, sleep: async (ms) => void (sleeps.push(ms), (o.t.now += ms)), random: () => 0, ...o });
    return { lim, sleeps, store };
  };

  it("waits the minimum gap after the previous read, even across instances (persisted state)", async () => {
    const t = { now: 1_000_000 };
    const { lim, sleeps } = mk({ t });
    await lim().schedule(async () => (t.now += 2000));
    await lim().schedule(async () => 1); // new instance, same store
    expect(sleeps).toEqual([10_000]);
  });

  it("caps reads per rolling hour and recovers after it", async () => {
    const t = { now: 0 };
    const { lim } = mk({ t, minDelaySeconds: 0 });
    for (let i = 0; i < 3; i++) await lim().schedule(async () => i);
    await expect(lim().schedule(async () => 0)).rejects.toMatchObject({ kind: "RATE_LIMITED" });
    t.now += 3_600_001;
    await expect(lim().schedule(async () => "ok")).resolves.toBe("ok");
  });

  it("trip() opens a cooldown that outlives the instance, then clears", async () => {
    const t = { now: 0 };
    const { lim } = mk({ t, minDelaySeconds: 0 });
    lim().trip();
    await expect(lim().schedule(async () => 1)).rejects.toThrow(/30 min/);
    t.now += 30 * 60_000 + 1;
    await expect(lim().schedule(async () => 1)).resolves.toBe(1);
  });

  it("serialises concurrent calls", async () => {
    const t = { now: 0 };
    const { lim } = mk({ t, minDelaySeconds: 0, maxPerHour: 10 });
    const l = lim();
    const order: string[] = [];
    await Promise.all([
      l.schedule(async () => { order.push("a1"); await Promise.resolve(); order.push("a2"); }),
      l.schedule(async () => { order.push("b1"); }),
    ]);
    expect(order).toEqual(["a1", "a2", "b1"]);
  });
});

describe("CdpPageReader", () => {
  const fakeTab = () => {
    const log: string[] = [];
    const tab: TabPage = {
      goto: async (u) => void log.push(`goto ${u}`),
      clickTab: async () => void log.push("clickTab"),
      waitForSelector: async (s) => void log.push(`wait ${s}`),
      moveMouse: async () => void log.push("mouse"),
      wheel: async () => void log.push("wheel"),
      evaluate: async (s) => (log.push("evaluate"), { script: s }),
      close: async () => void log.push("closeTab"),
    };
    return { log, connect: async () => ({ newTab: async () => tab, close: async () => void log.push("disconnect") }) };
  };

  it("opens a tab, navigates, clicks, waits, scrolls, evaluates and always cleans up", async () => {
    const { log, connect } = fakeTab();
    const r = new CdpPageReader({ cdpUrl: "http://127.0.0.1:9222", connect, ensurePage: async () => {}, sleep: async () => {}, random: () => 0 });
    const out = await r.read<{ script: string }>({ url: "https://x.com/home", script: "1+1", readySelector: "article", clickTab: /a/, scrolls: 2 });
    expect(out).toEqual({ script: "1+1" });
    expect(log).toEqual(["goto https://x.com/home", "clickTab", "wait article", "mouse", "wheel", "wheel", "evaluate", "closeTab", "disconnect"]);
  });

  it("reports NOT_AVAILABLE when the debug port does not answer", async () => {
    const r = new CdpPageReader({ cdpUrl: "http://127.0.0.1:9222", fetch: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch });
    await expect(r.read({ url: "https://x.com", script: "1" })).rejects.toMatchObject({ kind: "NOT_AVAILABLE" });
  });

  it("opens the dedicated Chrome once when the port is down, then reads", async () => {
    let up = false;
    let launches = 0;
    const r = new CdpPageReader({
      cdpUrl: "http://127.0.0.1:9222",
      fetch: (async () => { if (!up) throw new Error("ECONNREFUSED"); return new Response("{}", { status: 200 }); }) as typeof fetch,
      launch: async () => { launches++; await new Promise((res) => setTimeout(res, 10)); up = true; },
    });
    expect(await Promise.all([r.isAvailable(), r.isAvailable(), r.isAvailable()])).toEqual([true, true, true]);
    expect(launches).toBe(1);
  });

  it("rejects a non-loopback debugger URL", () => {
    expect(() => new CdpPageReader({ cdpUrl: "http://example.com:9222" })).toThrow();
  });
});

describe("recuperação quando o Chrome fica sem aba", () => {
  const listFetch = (pages: unknown[], onVersion?: () => void) => (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith("/json/list")) return new Response(JSON.stringify(pages), { status: 200 });
    onVersion?.();
    return new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://fake/browser" }), { status: 200 });
  }) as typeof fetch;

  it("sem page: cria uma aba minimizada, em segundo plano, sem foco", async () => {
    const calls: { method: string; params: any }[] = [];
    await ensurePageTarget({
      cdpUrl: "http://127.0.0.1:9222",
      fetch: listFetch([]),
      connectCdp: async () => ({ send: async (method, params) => { calls.push({ method, params }); return {}; }, close: () => {} }),
    });
    expect(calls.map((c) => c.method)).toEqual(["Target.createTarget"]);
    expect(calls[0]!.params).toMatchObject({ newWindow: true, windowState: "minimized", background: true });
    expect(calls[0]!.params).not.toHaveProperty("focus");
  });

  it("createTarget com parâmetro recusado: não tenta de novo e propaga a falha", async () => {
    const calls: { method: string; params: any }[] = [];
    const closes: number[] = [];
    const err = await ensurePageTarget({
      cdpUrl: "http://127.0.0.1:9222",
      fetch: listFetch([]),
      connectCdp: async () => ({
        send: async (method, params) => {
          calls.push({ method, params });
          throw new Error("Invalid parameters");
        },
        close: () => closes.push(1),
      }),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.params).toMatchObject({ url: "about:blank", newWindow: true, windowState: "minimized", background: true });
    expect(closes).toEqual([1]);
  });

  it("parâmetro recusado vira NOT_AVAILABLE na leitura, sem segunda tentativa", async () => {
    const calls: { method: string; params: any }[] = [];
    const r = new CdpPageReader({
      cdpUrl: "http://127.0.0.1:9222",
      fetch: listFetch([]),
      ensurePage: () => ensurePageTarget({
        cdpUrl: "http://127.0.0.1:9222",
        fetch: listFetch([]),
        connectCdp: async () => ({ send: async (method, params) => { calls.push({ method, params }); throw new Error("Invalid parameters"); }, close: () => {} }),
      }),
      connect: async () => ({ newTab: async () => { throw new Error("unreachable"); }, close: async () => {} }),
    });
    const err = (await r.read({ url: "https://x.com", script: "1" }).catch((e) => e)) as { kind?: string; message: string };
    expect(calls).toHaveLength(1);
    expect(err).toMatchObject({ kind: "NOT_AVAILABLE" });
    expect(err.message).toMatch(/chrome-reader\.sh/);
  });

  it("com page existente: não cria nada", async () => {
    let connected = 0;
    await ensurePageTarget({
      cdpUrl: "http://127.0.0.1:9222",
      fetch: listFetch([{ type: "page", url: "https://x.com/" }]),
      connectCdp: async () => { connected++; return { send: async () => ({}), close: () => {} }; },
    });
    expect(connected).toBe(0);
  });

  it("erro de contexto na primeira leitura: cria a página e passa na segunda", async () => {
    const log: string[] = [];
    let attempts = 0;
    const tab: TabPage = {
      goto: async () => {}, clickTab: async () => {}, waitForSelector: async () => {}, moveMouse: async () => {},
      wheel: async () => {}, evaluate: async () => ({ ok: true }), close: async () => {},
    };
    const r = new CdpPageReader({
      cdpUrl: "http://127.0.0.1:9222",
      fetch: listFetch([{ type: "page" }]),
      sleep: async () => {}, random: () => 0,
      ensurePage: async () => void log.push("ensure"),
      connect: async () => ({
        newTab: async () => { attempts++; if (attempts === 1) throw new Error("Browser context management is not supported"); return tab; },
        close: async () => {},
      }),
    });
    expect(await r.read({ url: "https://x.com", script: "1" })).toEqual({ ok: true });
    expect(attempts).toBe(2);
    expect(log.filter((x) => x === "ensure").length).toBeGreaterThanOrEqual(1);
  });

  it("falha ao criar a página vira NOT_AVAILABLE com a dica", async () => {
    const r = new CdpPageReader({
      cdpUrl: "http://127.0.0.1:9222",
      fetch: listFetch([]),
      ensurePage: async () => { throw new Error("createTarget failed"); },
      connect: async () => ({ newTab: async () => { throw new Error("Browser context management is not supported"); }, close: async () => {} }),
    });
    const err = (await r.read({ url: "https://x.com", script: "1" }).catch((e) => e)) as { kind?: string; message: string };
    expect(err).toMatchObject({ kind: "NOT_AVAILABLE" });
    expect(err.message).toMatch(/chrome-reader\.sh/);
  });
});

describe("handshake do CDP com timeout", () => {
  it("ws que nunca abre rejeita no prazo e fecha o socket", async () => {
    const state = { closed: 0 };
    const Fake = class {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      close() { state.closed++; }
      send() {}
    } as unknown as typeof WebSocket;
    const started = Date.now();
    const err = (await openCdpClient("ws://fake", { timeoutMs: 50, WebSocketImpl: Fake }).catch((e) => e)) as Error;
    expect(err.message).toMatch(/não abriu em 50ms/);
    expect(state.closed).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
  });

  it("ws que abre normal resolve e continua funcionando", async () => {
    const Fake = class {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      constructor() { setTimeout(() => this.onopen?.(), 0); }
      close() {}
      send() {}
    } as unknown as typeof WebSocket;
    const client = await openCdpClient("ws://fake", { timeoutMs: 500, WebSocketImpl: Fake });
    client.close();
    expect(client).toHaveProperty("send");
  });

  it("send sem resposta rejeita no prazo e fecha o socket", async () => {
    const state = { closed: 0 };
    const Fake = class {
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      constructor() { setTimeout(() => this.onopen?.(), 0); }
      close() { state.closed++; this.readyState = 3; }
      send() {}
    } as unknown as typeof WebSocket;
    const client = await openCdpClient("ws://fake", { timeoutMs: 500, sendTimeoutMs: 50, WebSocketImpl: Fake });
    const started = Date.now();
    const err = (await client.send("Runtime.evaluate", {}).catch((e) => e)) as Error;
    expect(err.message).toMatch(/Runtime\.evaluate em 50ms/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(state.closed).toBeGreaterThanOrEqual(1);
  });

  it("send após timeout rejeita na hora, sem esperar outro timeout", async () => {
    const Fake = class {
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      constructor() { setTimeout(() => this.onopen?.(), 0); }
      close() { this.readyState = 3; }
      send() {}
    } as unknown as typeof WebSocket;
    const client = await openCdpClient("ws://fake", { timeoutMs: 500, sendTimeoutMs: 5000, WebSocketImpl: Fake });
    await client.send("Runtime.evaluate", {}).catch(() => {});
    const started = Date.now();
    const err = (await client.send("Runtime.evaluate", {}).catch((e) => e)) as Error;
    expect(err.message).toMatch(/socket fechado/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("dois sends pendentes com socket fechado rejeitam os dois na hora", async () => {
    let instance: any;
    const Fake = class {
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      constructor() { instance = this; setTimeout(() => this.onopen?.(), 0); }
      close() { this.readyState = 3; }
      send() {}
    } as unknown as typeof WebSocket;
    const client = await openCdpClient("ws://fake", { timeoutMs: 500, sendTimeoutMs: 5000, WebSocketImpl: Fake });
    const started = Date.now();
    const a = client.send("Page.enable", {}).catch((e) => e);
    const b = client.send("Page.getFrameTree", {}).catch((e) => e);
    instance.readyState = 3;
    instance.onclose?.();
    const [ea, eb] = (await Promise.all([a, b])) as Error[];
    expect(ea.message).toMatch(/socket fechado/);
    expect(eb.message).toMatch(/socket fechado/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("send com resposta normal resolve e não deixa timer pendente", async () => {
    const Fake = class {
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      constructor() { setTimeout(() => this.onopen?.(), 0); }
      close() {}
      send(data: string) {
        const m = JSON.parse(data) as { id: number };
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result: { ok: 1 } }) }), 0);
      }
    } as unknown as typeof WebSocket;
    const client = await openCdpClient("ws://fake", { timeoutMs: 500, sendTimeoutMs: 500, WebSocketImpl: Fake });
    expect(await client.send("Runtime.evaluate", {})).toEqual({ ok: 1 });
    client.close();
  });

  it("timeout no handshake vira NOT_AVAILABLE na leitura", async () => {
    const r = new CdpPageReader({
      cdpUrl: "http://127.0.0.1:9222",
      fetch: (async (url: string | URL | Request) => {
        const u = String(url);
        return u.endsWith("/json/list") ? new Response("[]", { status: 200 }) : new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://fake" }), { status: 200 });
      }) as typeof fetch,
      ensurePage: async () => { throw new Error("DevTools websocket não abriu em 2500ms"); },
      connect: async () => ({ newTab: async () => { throw new Error("unreachable"); }, close: async () => {} }),
    });
    const err = (await r.read({ url: "https://x.com", script: "1" }).catch((e) => e)) as { kind?: string; message: string };
    expect(err).toMatchObject({ kind: "NOT_AVAILABLE" });
    expect(err.message).toMatch(/chrome-reader\.sh/);
  });
});
