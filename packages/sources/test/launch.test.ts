// Chrome dedicado sempre oculto: unidade com CDP/exec fakes e integração com Chrome real em perfil e porta temporários.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import {
  ensureHiddenChrome, minimizeViaCdp, minimizeViaOsascript, windowStates, killDedicatedProfile,
} from "../src/browser/minimize.js";
import { launchDedicatedChrome } from "../src/browser/launch.js";

const CHROME = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

type Call = { method: string; params: any };
const fakeCdp = (opts: {
  targets?: { type: string; targetId: string }[];
  created?: string;
  state?: string;
  stateAfterSet?: string;
  createError?: string;
  windowError?: string;
} = {}) => {
  const calls: Call[] = [];
  let state = opts.state ?? "minimized";
  const connectCdp = async () => ({
    send: async (method: string, params: any = {}) => {
      calls.push({ method, params });
      if (method === "Target.getTargets") return { targetInfos: opts.targets ?? [] };
      if (method === "Target.createTarget") {
        if (opts.createError) throw new Error(opts.createError);
        return { targetId: opts.created ?? "t1" };
      }
      if (method === "Browser.getWindowForTarget") {
        if (opts.windowError) throw new Error(opts.windowError);
        return { windowId: 7 };
      }
      if (method === "Browser.getWindowBounds") return { bounds: { windowState: state } };
      if (method === "Browser.setWindowBounds") { state = opts.stateAfterSet ?? "minimized"; return {}; }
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
    expect(calls.map((c) => c.method)).toEqual([
      "Target.getTargets", "Target.createTarget", "Browser.getWindowForTarget", "Browser.getWindowBounds",
    ]);
    expect(calls[1]!.params).toEqual({ url: "about:blank", newWindow: true, windowState: "minimized", background: true });
    expect(calls.map((c) => c.method)).not.toContain("Page.bringToFront");
  });

  it("page existente visível: seta minimized e confere de novo", async () => {
    const { calls, connectCdp } = fakeCdp({ targets: [{ type: "page", targetId: "p1" }], state: "normal", stateAfterSet: "minimized" });
    expect(await minimizeViaCdp({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp })).toBe(1);
    expect(calls.map((c) => c.method)).toEqual([
      "Target.getTargets", "Browser.getWindowForTarget", "Browser.getWindowBounds", "Browser.setWindowBounds", "Browser.getWindowBounds",
    ]);
  });

  it("createTarget recusado propaga erro (o fluxo cai no osascript)", async () => {
    const { connectCdp } = fakeCdp({ createError: "Invalid parameters" });
    await expect(minimizeViaCdp({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp })).rejects.toThrow(/Invalid parameters/);
  });

  it("janela que não fica minimized reprova em vez de aceitar", async () => {
    const { connectCdp } = fakeCdp({ targets: [{ type: "page", targetId: "p1" }], state: "normal", stateAfterSet: "normal" });
    await expect(minimizeViaCdp({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp })).rejects.toThrow(/ficou em normal/);
  });

  it("windowStates devolve o estado real de cada janela", async () => {
    const { connectCdp } = fakeCdp({ targets: [{ type: "page", targetId: "p1" }], state: "minimized" });
    expect(await windowStates({ cdpUrl: "http://127.0.0.1:9999", fetchImpl: fetchOk(), connectCdp })).toEqual([{ windowId: 7, state: "minimized" }]);
  });
});

describe("minimizeViaOsascript", () => {
  const exec = (answers: { pgrep?: string; osascript?: string }) => async (file: string) => {
    if (file === "pgrep") return { stdout: answers.pgrep ?? "123\n" };
    if (file === "osascript") return { stdout: answers.osascript ?? "1\n" };
    throw new Error("comando inesperado: " + file);
  };

  it("minimiza e lê AXMinimized de volta", async () => {
    const calls: string[] = [];
    const execImpl = async (file: string, args: string[]) => {
      calls.push(`${file} ${args.join(" ")}`);
      return { stdout: file === "pgrep" ? "123\n" : "1\n" };
    };
    expect(await minimizeViaOsascript({ profile: "/tmp/profile", execFileImpl: execImpl })).toBe(1);
    expect(calls[0]).toContain("user-data-dir=/tmp/profile");
    expect(calls[1]).toContain("AXMinimized");
  });

  it("sem processo do perfil: falha", async () => {
    await expect(minimizeViaOsascript({ profile: "/tmp/profile", execFileImpl: exec({ pgrep: "" }) })).rejects.toThrow(/nenhum processo/);
  });

  it("osascript sem janela minimizada: falha", async () => {
    await expect(minimizeViaOsascript({ profile: "/tmp/profile", execFileImpl: exec({ osascript: "0\n" }) })).rejects.toThrow(/não encontrou janela minimizada/);
  });
});

describe("ensureHiddenChrome", () => {
  it("CDP falhou: usa osascript e informa o caminho", async () => {
    const r = await ensureHiddenChrome({
      cdpUrl: "http://127.0.0.1:9999",
      profile: "/tmp/profile",
      fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
      execFileImpl: async (file) => ({ stdout: file === "pgrep" ? "123\n" : "1\n" }),
    });
    expect(r).toEqual({ via: "osascript", windows: 1 });
  });

  it("CDP e osascript falham: NOT_AVAILABLE com os dois motivos", async () => {
    const err = await ensureHiddenChrome({
      cdpUrl: "http://127.0.0.1:9999",
      profile: "/tmp/profile",
      fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
      execFileImpl: async () => { throw new Error("sem permissão"); },
    }).catch((e) => e);
    expect(err).toMatchObject({ kind: "NOT_AVAILABLE" });
    expect(err.message).toMatch(/CDP:.*osascript:/);
  });
});

describe("launchDedicatedChrome", () => {
  const launch = ({ hiddenFails = false } = {}) => {
    let up = false;
    const calls = { script: [] as string[][], env: null as NodeJS.ProcessEnv | null, killed: false, hidden: 0 };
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
});
