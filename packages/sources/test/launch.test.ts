// Chrome dedicado sempre oculto: unidade com CDP/exec fakes e integração com Chrome real em perfil e porta temporários.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import {
  ensureHiddenChrome, minimizeViaCdp, windowStates, killDedicatedProfile, connectCdp,
} from "../src/browser/minimize.js";
import { cleanProfileSessions, launchDedicatedChrome } from "../src/browser/launch.js";

const CHROME = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const freePort = () => new Promise<number>((resolve, reject) => {
  const srv = net.createServer();
  srv.once("error", reject);
  srv.listen(0, "127.0.0.1", () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => resolve(p)); });
});
const cleanupProfile = async (profile: string) => {
  await killDedicatedProfile(profile);
  for (let i = 0; i < 40; i++) {
    try { execFileSync("pgrep", ["-f", "--", `--user-data-dir=${profile}`], { stdio: "ignore" }); await new Promise((r) => setTimeout(r, 100)); }
    catch { break; }
  }
  for (let i = 0; i < 30; i++) {
    try { fs.rmSync(profile, { recursive: true, force: true }); break; }
    catch { await new Promise((r) => setTimeout(r, 100)); }
  }
};
const chromeVersion = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };



type Call = { method: string; params: any };
const fakeCdp = (opts: {
  targets?: { type: string; targetId: string }[];
  created?: string;
  state?: string;
  lateTargetAfter?: number;
  lateState?: string;
  ignoreMinimize?: boolean;
  createError?: string;
  windowError?: string;
} = {}) => {
  const calls: Call[] = [];
  const targets = [...(opts.targets ?? [])];
  const states = new Map<number, string>();
  const winOf = new Map<string, number>();
  let nextWindow = 7;
  let gets = 0;
  const initial = opts.state ?? "minimized";
  const windowFor = (targetId: string) => {
    let id = winOf.get(targetId);
    if (id === undefined) { id = nextWindow++; winOf.set(targetId, id); states.set(id, initial); }
    return id;
  };
  const connectCdp = async () => ({
    send: async (method: string, params: any = {}) => {
      calls.push({ method, params });
      if (method === "Target.getTargets") {
        gets++;
        if (opts.lateTargetAfter && gets === opts.lateTargetAfter) {
          const id = "late";
          targets.push({ type: "page", targetId: id });
          winOf.set(id, nextWindow); states.set(nextWindow, opts.lateState ?? "maximized"); nextWindow++;
        }
        return { targetInfos: targets };
      }
      if (method === "Target.createTarget") {
        if (opts.createError) throw new Error(opts.createError);
        const id = opts.created ?? "t1";
        targets.push({ type: "page", targetId: id });
        const windowId = windowFor(id);
        states.set(windowId, params.windowState ?? "normal");
        return { targetId: id };
      }
      if (method === "Browser.getWindowForTarget") {
        if (opts.windowError) throw new Error(opts.windowError);
        return { windowId: windowFor(params.targetId) };
      }
      if (method === "Browser.getWindowBounds") return { bounds: { windowState: states.get(params.windowId) } };
      if (method === "Browser.setWindowBounds") {
        const want = params.bounds?.windowState;
        if (want === "minimized") { if (!opts.ignoreMinimize) states.set(params.windowId, "minimized"); }
        else if (want) states.set(params.windowId, want);
        return {};
      }
      return {};
    },
    close: () => {},
  });
  return { calls, connectCdp };
};

const fetchOk = () => (async () => new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://fake" }), { status: 200 })) as typeof fetch;

describe("minimizeViaCdp", () => {
  it("sem page: cria a aba já minimizada, em segundo plano, e confere", async () => {
    const { calls, connectCdp } = fakeCdp({ created: "t1" });
    const n = await minimizeViaCdp({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp });
    expect(n).toBe(1);
    expect(calls.find((c) => c.method === "Target.createTarget")!.params).toEqual({ url: "about:blank", newWindow: true, windowState: "minimized", background: true });
    expect(calls.map((c) => c.method)).not.toContain("Page.bringToFront");
  });

  it("page existente visível: seta minimized e confere de novo", async () => {
    const { calls, connectCdp } = fakeCdp({ targets: [{ type: "page", targetId: "p1" }], state: "normal" });
    expect(await minimizeViaCdp({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp, stabilityMs: 1 })).toBe(1);
    expect(calls.filter((c) => c.method === "Browser.setWindowBounds").map((c) => c.params.bounds.windowState)).toEqual(["minimized"]);
  });

  it("createTarget recusado propaga erro (o launch falha fechado)", async () => {
    const { connectCdp } = fakeCdp({ createError: "Invalid parameters" });
    await expect(minimizeViaCdp({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp })).rejects.toThrow(/Invalid parameters/);
  });

  it("janela maximizada passa por normal antes de minimized (macOS ignora minimized direto)", async () => {
    const { calls, connectCdp } = fakeCdp({ targets: [{ type: "page", targetId: "p1" }], state: "maximized" });
    expect(await minimizeViaCdp({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp })).toBe(1);
    const sets = calls.filter((c) => c.method === "Browser.setWindowBounds").map((c) => c.params.bounds.windowState);
    expect(sets).toEqual(["normal", "minimized"]);
  });

  it("janela que não fica minimized reprova em vez de aceitar", async () => {
    const { connectCdp } = fakeCdp({ targets: [{ type: "page", targetId: "p1" }], state: "maximized", ignoreMinimize: true });
    await expect(minimizeViaCdp({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp, timeoutMs: 100, sleepImpl: async () => {} })).rejects.toThrow(/ficou em normal|não ficaram minimizadas/);
  });

  it("janela maximizada tardia é minimizada e reinicia a estabilidade", async () => {
    const { calls, connectCdp } = fakeCdp({ targets: [{ type: "page", targetId: "p1" }], lateTargetAfter: 2, lateState: "maximized" });
    const n = await minimizeViaCdp({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp, stabilityMs: 1, timeoutMs: 2000 });
    expect(n).toBe(2);
    expect(calls.some((c) => c.method === "Browser.setWindowBounds" && c.params.windowId === 8 && c.params.bounds.windowState === "minimized")).toBe(true);
  });

  it("windowStates devolve o estado real de cada janela", async () => {
    const { connectCdp } = fakeCdp({ targets: [{ type: "page", targetId: "p1" }], state: "minimized" });
    expect(await windowStates({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp })).toEqual([{ windowId: 7, state: "minimized" }]);
  });
});

describe("ensureHiddenChrome", () => {
  it("CDP garante minimized: devolve via cdp", async () => {
    const { connectCdp } = fakeCdp({ created: "t1" });
    const r = await ensureHiddenChrome({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp });
    expect(r).toEqual({ via: "cdp", windows: 1 });
  });

  it("CDP falha: NOT_AVAILABLE com o motivo, sem depender de osascript", async () => {
    const err = await ensureHiddenChrome({
      cdpUrl: "http://127.0.0.1:9999",
      fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
    }).catch((e) => e);
    expect(err).toMatchObject({ kind: "NOT_AVAILABLE" });
    expect(err.message).toMatch(/via CDP: ECONNREFUSED/);
    expect(err.message).not.toMatch(/osascript|Automação|Acessibilidade/);
  });
});

describe("cleanProfileSessions", () => {
  it("apaga só os dados de sessão e preserva cookies, login, histórico e preferências", () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ahr-clean-"));
    try {
      const write = (rel: string) => { const p = path.join(profile, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "x"); };
      for (const rel of ["Default/Sessions/Session_1", "Default/Sessions/Tabs_1", "Default/Current Session", "Default/Last Tabs",
        "Default/Cookies", "Default/Network/Cookies", "Default/Login Data", "Default/History", "Default/Preferences", "Local State"]) write(rel);
      const removed = cleanProfileSessions(profile).map((p) => path.relative(profile, p)).sort();
      expect(removed).toEqual(["Default/Current Session", "Default/Last Tabs", "Default/Sessions"]);
      for (const keep of ["Default/Cookies", "Default/Network/Cookies", "Default/Login Data", "Default/History", "Default/Preferences", "Local State"]) {
        expect(fs.existsSync(path.join(profile, keep)), keep).toBe(true);
      }
      expect(fs.existsSync(path.join(profile, "Default/Sessions"))).toBe(false);
    } finally { fs.rmSync(profile, { recursive: true, force: true }); }
  });
});

describe("launchDedicatedChrome", () => {
  const launch = ({ hiddenFails = false } = {}) => {
    let up = false;
    const calls = { script: [] as string[][], env: null as NodeJS.ProcessEnv | null, killed: false, hidden: 0, cleaned: "" };
    const fetchImpl = (async () => {
      if (!up) throw new Error("ECONNREFUSED");
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const run = () => launchDedicatedChrome({
      cdpUrl: "http://127.0.0.1:9999",
      name: "test-profile",
      timeoutMs: 200,
      fetchImpl,
      sleep: async () => {},
      runScript: async (script, args, env) => { calls.script.push([script, ...args]); calls.env = env; up = true; },
      cleanSessions: (profile) => { calls.cleaned = profile; return []; },
      hidden: async () => { calls.hidden++; if (hiddenFails) throw new Error("janela ficou normal"); return { via: "cdp", windows: 1 }; },
      killProfile: async () => { calls.killed = true; },
    });
    return { calls, run };
  };

  it("porta já aberta: não relança nem mexe em janela", async () => {
    const { calls, run } = launch();
    let scriptRuns = 0;
    // port already up from the start
    await launchDedicatedChrome({
      cdpUrl: "http://127.0.0.1:9999",
      fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch,
      runScript: async () => { scriptRuns++; },
      hidden: async () => { throw new Error("não devia minimizar"); },
    });
    expect(scriptRuns).toBe(0);
    expect(calls.hidden).toBe(0);
    await run();
    expect(calls.script[0]!.slice(1)).toEqual(["test-profile", "window"]);
  });

  it("passa perfil e porta no ambiente, sem URL de argumento", async () => {
    const { calls, run } = launch();
    await run();
    expect(calls.env?.CHROME_READER_PROFILE).toMatch(/auto-curator.*chrome-test-profile/);
    expect(calls.env?.CHROME_READER_PORT).toBe("9999");
    expect(calls.cleaned).toBe(calls.env?.CHROME_READER_PROFILE);
    expect(calls.script[0]!.some((a) => /https?:/.test(a))).toBe(false);
    expect(calls.hidden).toBe(1);
    expect(calls.killed).toBe(false);
  });

  it("não conseguiu minimizar: mata a instância e devolve NOT_AVAILABLE", async () => {
    const { calls, run } = launch({ hiddenFails: true });
    // hidden é chamado duas vezes (uma retentativa)
    const err = await run().catch((e) => e);
    expect(err).toMatchObject({ kind: "NOT_AVAILABLE" });
    expect(err.message).toMatch(/encerrei essa instância/);
    expect(calls.hidden).toBe(2);
    expect(calls.killed).toBe(true);
  });
});

describe("killDedicatedProfile", () => {
  it("mata só o perfil exato, com -- antes do padrão que começa com hífen", async () => {
    const calls: string[][] = [];
    await killDedicatedProfile("/tmp/profile", async (file, args) => { calls.push([file, ...args]); return { stdout: "" }; });
    expect(calls[0]).toEqual(["pkill", "-f", "--", "--user-data-dir=/tmp/profile"]);
  });

  it("pkill sem processo não propaga erro", async () => {
    await expect(killDedicatedProfile("/tmp/profile", async () => { throw new Error("nenhum processo"); })).resolves.toBeUndefined();
  });
});

describe("scripts/chrome-reader.sh no modo window", () => {
  const script = path.join(process.cwd(), "scripts", "chrome-reader.sh");
  const text = fs.readFileSync(script, "utf8");
  const windowBranch = text.slice(text.indexOf('if [[ "$MODE" == "headless" ]]'), text.lastIndexOf("fi"));

  it("sobe com --no-startup-window e open -j -n -g, sem URL", () => {
    expect(windowBranch).toMatch(/--no-startup-window/);
    expect(windowBranch).toMatch(/open -j -n -g/);
    expect(windowBranch).not.toMatch(/x\.com|instagram\.com/);
    expect(windowBranch).not.toMatch(/https?:\/\//);
  });

  it("headless continua com about:blank", () => {
    expect(windowBranch).toMatch(/--headless=new/);
    expect(windowBranch).toMatch(/about:blank/);
  });
});

describe.skipIf(process.platform !== "darwin" || !existsSync(CHROME))("Chrome real (perfil e porta temporários)", () => {
  it("sobe oculto, cria a primeira aba minimizada e não abre x.com/instagram", async () => {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => resolve(p)); });
    });
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ahr-chrome-"));
    const name = `test-${process.pid}-${port}`;
    try {
      await launchDedicatedChrome({ cdpUrl: `http://127.0.0.1:${port}`, name, profile, timeoutMs: 20_000 });
      const states = await windowStates({ cdpUrl: `http://127.0.0.1:${port}` });
      expect(states.length).toBeGreaterThan(0);
      expect(states.map((s) => s.state)).toEqual(states.map(() => "minimized"));
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; url: string }[];
      const urls = targets.filter((t) => t.type === "page").map((t) => t.url);
      expect(urls).toContain("about:blank");
      expect(urls.some((u) => /x\.com|instagram\.com/.test(u))).toBe(false);
    } finally {
      await killDedicatedProfile(profile);
      // Chrome may still be flushing the profile right after SIGTERM: retry instead of failing cleanup.
      for (let i = 0; i < 30; i++) {
        try { fs.rmSync(profile, { recursive: true, force: true }); break; }
        catch { await new Promise((r) => setTimeout(r, 100)); }
      }
    }
  }, 40_000);

  it("CDP não garante minimized: mata a instância, fecha a porta e devolve NOT_AVAILABLE", async () => {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => resolve(p)); });
    });
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ahr-chrome-fail-"));
    const name = `test-fail-${process.pid}-${port}`;
    try {
      const err = await launchDedicatedChrome({
        cdpUrl: `http://127.0.0.1:${port}`, name, profile, timeoutMs: 20_000,
        hidden: async () => { throw new Error("CDP recusou setWindowBounds"); },
      }).catch((e) => e);
      expect(err).toMatchObject({ kind: "NOT_AVAILABLE" });
      expect(err.message).toMatch(/encerrei essa instância/);
      expect(err.message).not.toMatch(/osascript|Automação|Acessibilidade/);

      let alive = true;
      for (let i = 0; i < 30; i++) {
        try { execFileSync("pgrep", ["-f", "--", `--user-data-dir=${profile}`], { stdio: "ignore" }); await new Promise((r) => setTimeout(r, 100)); }
        catch { alive = false; break; }
      }
      expect(alive, "nenhum Chrome órfão do perfil").toBe(false);
      await expect(fetch(`http://127.0.0.1:${port}/json/version`)).rejects.toThrow();
    } finally {
      await killDedicatedProfile(profile);
      for (let i = 0; i < 30; i++) {
        try { fs.rmSync(profile, { recursive: true, force: true }); break; }
        catch { await new Promise((r) => setTimeout(r, 100)); }
      }
    }
  }, 40_000);

  it("janela maximizada é normalizada e minimizada (caso do perfil real)", async () => {
    const port = await freePort();
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ahr-chrome-max-"));
    const name = `test-max-${process.pid}-${port}`;
    try {
      await launchDedicatedChrome({ cdpUrl: `http://127.0.0.1:${port}`, name, profile, timeoutMs: 20_000 });
      const v = await chromeVersion(port);
      const cdp = await connectCdp(v.webSocketDebuggerUrl);
      await cdp.send("Target.createTarget", { url: "about:blank", newWindow: true, windowState: "maximized", background: true });
      cdp.close();
      const before = await windowStates({ cdpUrl: `http://127.0.0.1:${port}` });
      expect(before.some((s) => s.state === "maximized")).toBe(true);
      await ensureHiddenChrome({ cdpUrl: `http://127.0.0.1:${port}`, timeoutMs: 10_000 });
      const after = await windowStates({ cdpUrl: `http://127.0.0.1:${port}` });
      expect(after.length).toBeGreaterThan(1);
      expect(after.every((s) => s.state === "minimized")).toBe(true);
    } finally { await cleanupProfile(profile); }
  }, 40_000);

  it("janela maximizada criada durante a checagem é minimizada antes de retornar", async () => {
    const port = await freePort();
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ahr-chrome-late-"));
    const name = `test-late-${process.pid}-${port}`;
    try {
      await launchDedicatedChrome({ cdpUrl: `http://127.0.0.1:${port}`, name, profile, timeoutMs: 20_000 });
      const v = await chromeVersion(port);
      const cdp = await connectCdp(v.webSocketDebuggerUrl);
      const checking = ensureHiddenChrome({ cdpUrl: `http://127.0.0.1:${port}`, timeoutMs: 10_000 });
      await new Promise((r) => setTimeout(r, 120));
      await cdp.send("Target.createTarget", { url: "about:blank#late", newWindow: true, windowState: "maximized", background: true });
      cdp.close();
      await checking;
      const states = await windowStates({ cdpUrl: `http://127.0.0.1:${port}` });
      expect(states.length).toBeGreaterThan(1);
      expect(states.every((s) => s.state === "minimized")).toBe(true);
    } finally { await cleanupProfile(profile); }
  }, 40_000);

  for (const mode of ["clean", "crash"] as const) {
    it(`perfil com sessão anterior (${mode}) tem a sessão limpa e nenhuma janela restaurada`, async () => {
      const port1 = await freePort();
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), `ahr-chrome-session-${mode}-`));
      const name = `test-session-${mode}-${process.pid}-${port1}`;
      try {
        await launchDedicatedChrome({ cdpUrl: `http://127.0.0.1:${port1}`, name, profile, timeoutMs: 20_000 });
        const v = await chromeVersion(port1);
        const cdp = await connectCdp(v.webSocketDebuggerUrl);
        await cdp.send("Target.createTarget", { url: "data:text/html,<title>ANTIGA</title>", newWindow: true, windowState: "maximized", background: true });
        await cdp.send("Target.createTarget", { url: "about:blank#2", background: true });
        await new Promise((r) => setTimeout(r, 1200));
        if (mode === "clean") await cdp.send("Browser.close").catch(() => {});
        cdp.close();
        if (mode === "crash") execFileSync("pkill", ["-9", "-f", "--", `--user-data-dir=${profile}`]);
        for (let i = 0; i < 60; i++) {
          try { execFileSync("pgrep", ["-f", "--", `--user-data-dir=${profile}`], { stdio: "ignore" }); await new Promise((r) => setTimeout(r, 100)); }
          catch { break; }
        }
        const prefFile = path.join(profile, "Default", "Preferences");
        const pref = fs.existsSync(prefFile) ? JSON.parse(fs.readFileSync(prefFile, "utf8")) : {};
        pref.session = { ...(pref.session || {}), restore_on_startup: 1 }; // 1 = restore the last session
        fs.mkdirSync(path.dirname(prefFile), { recursive: true });
        fs.writeFileSync(prefFile, JSON.stringify(pref));
        const sessions = path.join(profile, "Default", "Sessions");
        expect(fs.existsSync(sessions), `${mode}: sessão anterior presente`).toBe(true);
        const oldSessions = fs.readdirSync(sessions);

        const port2 = await freePort();
        await launchDedicatedChrome({ cdpUrl: `http://127.0.0.1:${port2}`, name, profile, timeoutMs: 20_000 });
        const remaining = fs.existsSync(sessions) ? fs.readdirSync(sessions) : [];
        expect(remaining.filter((f) => oldSessions.includes(f)), `${mode}: arquivos de sessão antigos removidos`).toEqual([]);
        const states = await windowStates({ cdpUrl: `http://127.0.0.1:${port2}` });
        expect(states.length).toBeGreaterThan(0);
        expect(states.every((s) => s.state === "minimized")).toBe(true);
        const targets = (await (await fetch(`http://127.0.0.1:${port2}/json`)).json()) as { type: string; title: string }[];
        expect(targets.filter((t) => t.type === "page").some((t) => t.title === "ANTIGA"), "janela antiga não reabriu").toBe(false);
        // login preserved: cookies and login data are never session-restore files
        expect(fs.existsSync(path.join(profile, "Default", "Cookies")) || fs.existsSync(path.join(profile, "Default", "Network", "Cookies"))).toBe(true);
      } finally { await cleanupProfile(profile); }
    }, 90_000);
  }
});
