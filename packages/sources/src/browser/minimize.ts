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
  /** Total budget to settle every window minimized (default 5s). */
  timeoutMs?: number;
  /** How long to wait between stability passes (default 150ms). */
  stabilityMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const windowState = async (cdp: Cdp, windowId: number): Promise<string> => {
  const { bounds } = await cdp.send("Browser.getWindowBounds", { windowId });
  return bounds?.windowState ?? "unknown";
};

/**
 * Minimizes one window and waits for the state to settle. On macOS a maximized (or fullscreen)
 * window ignores `windowState: minimized`; it must go through `normal` first. No focus/activate.
 */
async function minimizeWindow(cdp: Cdp, windowId: number, deadline: number, sleep: (ms: number) => Promise<void>): Promise<void> {
  let state = await windowState(cdp, windowId);
  if (state === "maximized" || state === "fullscreen") {
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    while (Date.now() < deadline) {
      state = await windowState(cdp, windowId);
      if (state === "normal" || state === "minimized") break;
      await sleep(50);
    }
    await sleep(200); // the window server may still be settling after leaving maximized/fullscreen
  }
  // Retry the minimize: on macOS a single call right after `normal` can be dropped.
  for (let attempt = 0; attempt < 3 && state !== "minimized" && Date.now() < deadline; attempt++) {
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    for (let i = 0; i < 10 && Date.now() < deadline; i++) {
      state = await windowState(cdp, windowId);
      if (state === "minimized") return;
      await sleep(50);
    }
  }
  if (state !== "minimized") throw new Error(`janela ${windowId} ficou em ${state}`);
}

/**
 * Minimizes every window of the dedicated instance and waits until all of them are settled.
 * Creates the first tab (only when there is no page) already minimized. Windows that appear while
 * settling (session restore) are picked up on the next pass. Never activates or focuses a window:
 * there is no bringToFront here.
 */
export async function minimizeViaCdp(deps: MinimizeDeps): Promise<number> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleepImpl ?? defaultSleep;
  const deadline = Date.now() + (deps.timeoutMs ?? 5000);
  const stabilityMs = deps.stabilityMs ?? 150;
  const version = await getJson(fetchImpl, new URL("/json/version", deps.cdpUrl));
  const cdp = await (deps.connectCdp ?? connectCdp)(version.webSocketDebuggerUrl);
  try {
    let created = false;
    let last = "sem janela";
    let previous = "";
    let stable = 0;
    while (Date.now() < deadline) {
      const { targetInfos } = await cdp.send("Target.getTargets");
      const pages = (targetInfos as { type: string; targetId: string }[]).filter((t) => t.type === "page");
      if (!pages.length) {
        if (!created) {
          const target = await cdp.send("Target.createTarget", { url: "about:blank", newWindow: true, windowState: "minimized", background: true });
          if (!target?.targetId) throw new Error("Target.createTarget não devolveu targetId");
          created = true;
          continue; // the window may still be settling: enumerate again
        }
        last = "nenhuma janela para minimizar";
        await sleep(100);
        continue;
      }
      const windows = new Set<number>();
      for (const t of pages) {
        let windowId: number;
        try { ({ windowId } = await cdp.send("Browser.getWindowForTarget", { targetId: t.targetId })); }
        catch { continue; } // target created but window not attached yet: next pass
        windows.add(windowId);
      }
      if (!windows.size) { last = "nenhuma janela para minimizar"; await sleep(100); continue; }
      let pending = false;
      for (const windowId of windows) {
        try { await minimizeWindow(cdp, windowId, deadline, sleep); }
        catch (e) { pending = true; last = e instanceof Error ? e.message : String(e); }
      }
      // Stability window: only return after two consecutive passes with the same set of windows,
      // all minimized. A window that appears while settling (restore) resets the count.
      const key = [...windows].sort((a, b) => a - b).join(",");
      if (pending) stable = 0;
      else if (key === previous) stable++;
      else stable = 1;
      previous = key;
      if (stable >= 2) return windows.size;
      await sleep(stabilityMs);
    }
    throw new Error(`as janelas não ficaram minimizadas a tempo (${last})`);
  } finally { cdp.close(); }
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
