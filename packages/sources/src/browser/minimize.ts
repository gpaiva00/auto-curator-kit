// Launch behavior of the dedicated Chrome: it must never appear in front of the owner.
// With --no-startup-window there is no window to flash; the engine creates the first tab already
// minimized through CDP and verifies the window state. There is no Automation/Accessibility
// fallback: if CDP cannot guarantee a minimized window, the caller kills the instance it started
// and fails closed with NOT_AVAILABLE.
import { execFile } from "node:child_process";
import { BrowserError } from "./errors.js";


/** Minimal DevTools client; the launch path must not depend on the reader's stateful client. */
interface Cdp {
  send(method: string, params?: object): Promise<any>;
  close(): void;
}

export interface MinimizeDeps {
  cdpUrl: string;
  fetchImpl?: typeof fetch;
  connectCdp?: (url: string) => Promise<Cdp>;
}

export interface HiddenResult {
  via: "cdp";
  windows: number;
}

export type ExecFileImpl = (file: string, args: string[]) => Promise<{ stdout: string }>;

const defaultExec: ExecFileImpl = (file, args) => new Promise((resolve, reject) => execFile(file, args, { encoding: "utf8" }, (e, stdout) => (e ? reject(e) : resolve({ stdout: String(stdout) }))));

/** Opens the DevTools websocket with a handshake timeout, like the reader's client. */
export function connectCdp(url: string, timeoutMs = 2500): Promise<Cdp> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
    let seq = 0;
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; try { ws.close(); } catch {} reject(new Error(`DevTools websocket não abriu em ${timeoutMs}ms`)); } }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    ws.onopen = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(client); } };
    ws.onerror = () => { if (!settled) { settled = true; clearTimeout(timer); try { ws.close(); } catch {} reject(new Error("DevTools websocket falhou")); } };
    ws.onclose = () => {
      for (const [id, p] of [...pending]) { pending.delete(id); p.fail(new Error("DevTools socket fechado")); }
    };
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data)) as { id?: number; result?: any; error?: { message: string } };
      const p = m.id !== undefined ? pending.get(m.id) : undefined;
      if (!p) return;
      pending.delete(m.id!);
      if (m.error) p.fail(new Error(m.error.message));
      else p.ok(m.result);
    };
    const client: Cdp = {
      send: (method, params = {}) => new Promise((ok, fail) => {
        const id = ++seq;
        pending.set(id, { ok, fail });
        ws.send(JSON.stringify({ id, method, params }));
      }),
      close: () => { try { ws.close(); } catch {} },
    };
  });
}

const getJson = async (fetchImpl: typeof fetch, url: URL) => {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(2500) });
  if (!r.ok) throw new Error(`${url.pathname}: HTTP ${r.status}`);
  return r.json() as Promise<any>;
};

/** Window states of the dedicated instance, for verification and tests. */
export async function windowStates(deps: Pick<MinimizeDeps, "cdpUrl" | "fetchImpl" | "connectCdp">): Promise<{ windowId: number; state: string }[]> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const version = await getJson(fetchImpl, new URL("/json/version", deps.cdpUrl));
  const cdp = await (deps.connectCdp ?? connectCdp)(version.webSocketDebuggerUrl);
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const seen = new Set<number>();
    const out: { windowId: number; state: string }[] = [];
    for (const t of targetInfos as { type: string; targetId: string }[]) {
      if (t.type !== "page") continue;
      const { windowId } = await cdp.send("Browser.getWindowForTarget", { targetId: t.targetId });
      if (seen.has(windowId)) continue;
      seen.add(windowId);
      const { bounds } = await cdp.send("Browser.getWindowBounds", { windowId });
      out.push({ windowId, state: bounds?.windowState ?? "unknown" });
    }
    return out;
  } finally { cdp.close(); }
}

/**
 * Creates the first tab (only when there is no page) already minimized and verifies every window.
 * Never activates or focuses a window: there is no bringToFront here.
 */
export async function minimizeViaCdp(deps: MinimizeDeps): Promise<number> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const version = await getJson(fetchImpl, new URL("/json/version", deps.cdpUrl));
  const cdp = await (deps.connectCdp ?? connectCdp)(version.webSocketDebuggerUrl);
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const pages = (targetInfos as { type: string; targetId: string }[]).filter((t) => t.type === "page");
    let createdId: string | null = null;
    if (!pages.length) {
      const created = await cdp.send("Target.createTarget", { url: "about:blank", newWindow: true, windowState: "minimized", background: true });
      createdId = created?.targetId ?? null;
      if (!createdId) throw new Error("Target.createTarget não devolveu targetId");
    }
    const targets = createdId ? [{ targetId: createdId }] : pages;
    const windows = new Set<number>();
    for (const t of targets) {
      const { windowId } = await cdp.send("Browser.getWindowForTarget", { targetId: t.targetId });
      windows.add(windowId);
      const { bounds } = await cdp.send("Browser.getWindowBounds", { windowId });
      if (bounds?.windowState !== "minimized") {
        await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
        const after = (await cdp.send("Browser.getWindowBounds", { windowId })).bounds;
        if (after?.windowState !== "minimized") throw new Error(`janela ${windowId} ficou em ${after?.windowState ?? "estado desconhecido"}`);
      }
    }
    if (!windows.size) throw new Error("nenhuma janela para minimizar");
    return windows.size;
  } finally { cdp.close(); }
}

/** CDP only: throws NOT_AVAILABLE with the CDP reason when the window cannot be guaranteed minimized. */
export async function ensureHiddenChrome(deps: MinimizeDeps): Promise<HiddenResult> {
  try {
    return { via: "cdp", windows: await minimizeViaCdp(deps) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new BrowserError(`não consegui garantir a janela minimizada do Chrome dedicado via CDP: ${msg}.`, "NOT_AVAILABLE");
  }
}

/** Stops a dedicated instance this process just started, so a failure never leaves a visible window.
 * Only matches the exact profile path passed in; the owner's other Chrome profiles are untouched.
 */
export async function killDedicatedProfile(profile: string | undefined, execFileImpl?: ExecFileImpl): Promise<void> {
  if (!profile) return;
  const exec = execFileImpl ?? defaultExec;
  try { await exec("pkill", ["-f", "--", `--user-data-dir=${profile}`]); } catch { /* already gone */ }
}
