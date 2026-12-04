import { execFile } from "node:child_process";
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { kitRoot } from "@auto-curator/contracts/kit-root";
import { BrowserError } from "./errors.js";
import { ensureHiddenChrome, killDedicatedProfile, type HiddenResult, type MinimizeDeps } from "./minimize.js";

/** The kit's scripts/chrome-reader.sh. */
export const DEFAULT_READER_SCRIPT = join(kitRoot(), "scripts", "chrome-reader.sh");

/**
 * Chrome's session-restore data inside the dedicated profile. Removing it prevents old windows
 * (including fullscreen ones) from reopening. Cookies, Login Data, History, Preferences and
 * Local State are never touched, so the X login survives.
 */
export const SESSION_PATHS = [
  "Default/Sessions",
  "Default/Current Session",
  "Default/Current Tabs",
  "Default/Last Session",
  "Default/Last Tabs",
];

/** Deletes only the session-restore files; returns what was removed, for the log/report. */
export function cleanProfileSessions(profile: string): string[] {
  const removed: string[] = [];
  for (const rel of SESSION_PATHS) {
    const target = join(profile, rel);
    if (!fs.existsSync(target)) continue;
    try { fs.rmSync(target, { recursive: true, force: true }); removed.push(target); } catch { /* in use/permission: launch still verifies the windows */ }
  }
  return removed;
}

export interface LaunchOptions {
  cdpUrl: string;
  /** Profile name passed to chrome-reader.sh (its default is "default"). */
  name?: string;
  /** Path to chrome-reader.sh. Defaults to DEFAULT_READER_SCRIPT. */
  script?: string;
  timeoutMs?: number;
  /** Dedicated profile path. Defaults to CHROME_READER_PROFILE or ~/.auto-curator/chrome-<name>. */
  profile?: string;
  /** Test seams. */
  runScript?: (script: string, args: string[], env: NodeJS.ProcessEnv) => Promise<void>;
  hidden?: (deps: MinimizeDeps) => Promise<HiddenResult>;
  killProfile?: (profile: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Delete the profile's session-restore data before opening Chrome (default true). Login and cookies stay. */
  cleanSession?: boolean;
  cleanSessions?: (profile: string) => string[];
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const runChromeReader = (script: string, args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<void>((done) => { execFile("bash", [script, ...args], { env, timeout: 30_000 }, () => done()); });

export function readerProfile(o: Pick<LaunchOptions, "name" | "profile">, env: NodeJS.ProcessEnv = process.env): string {
  return o.profile ?? env.CHROME_READER_PROFILE ?? join(homedir(), ".auto-curator", `chrome-${o.name ?? "default"}`);
}

async function cdpUp(cdpUrl: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const r = await fetchImpl(new URL("/json/version", cdpUrl), { signal: AbortSignal.timeout(1000) });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * Opens the dedicated Chrome when its debug port is down, hidden and minimized. The script starts it
 * with --no-startup-window (no window to flash); the engine creates the first tab already minimized
 * through CDP and verifies it. There is no Automation/Accessibility fallback: if CDP cannot
 * guarantee a minimized window, this process kills the instance it started and throws
 * NOT_AVAILABLE instead of leaving a visible Chrome.
 *
 * A port that already answers is never relaunched: the owner may be using that window.
 */
export async function launchDedicatedChrome(o: LaunchOptions): Promise<void> {
  const port = new URL(o.cdpUrl).port || "9222";
  const fetchImpl = o.fetchImpl ?? fetch;
  if (await cdpUp(o.cdpUrl, fetchImpl)) return;

  const script = o.script ?? DEFAULT_READER_SCRIPT;
  const profile = readerProfile(o);
  // No restored window can flash or come to front if the session data is gone. Cookies/login stay.
  if (o.cleanSession !== false) (o.cleanSessions ?? cleanProfileSessions)(profile);
  const deadline = Date.now() + (o.timeoutMs ?? 60_000);
  const env = { ...process.env, BROWSER_CDP_URL: o.cdpUrl, CHROME_READER_PORT: port, CHROME_READER_PROFILE: profile };

  await (o.runScript ?? runChromeReader)(script, [o.name ?? "default", "window"], env);
  while (Date.now() < deadline && !(await cdpUp(o.cdpUrl, fetchImpl))) await (o.sleep ?? sleep)(500);
  if (!(await cdpUp(o.cdpUrl, fetchImpl))) {
    await (o.killProfile ?? killDedicatedProfile)(profile);
    throw new BrowserError(
      `o Chrome dedicado não abriu a porta ${port}. Rode scripts/chrome-reader.sh ${o.name ?? "default"} e confira o log.`,
      "NOT_AVAILABLE",
    );
  }

  const deps: MinimizeDeps = { cdpUrl: o.cdpUrl, fetchImpl };
  try {
    try {
      await (o.hidden ?? ensureHiddenChrome)(deps);
    } catch {
      // one retry: the window may still be settling right after the port answers
      await (o.sleep ?? sleep)(500);
      await (o.hidden ?? ensureHiddenChrome)(deps);
    }
  } catch (e) {
    await (o.killProfile ?? killDedicatedProfile)(profile);
    throw new BrowserError(
      `o Chrome dedicado subiu, mas não consegui garantir a janela minimizada; encerrei essa instância para não deixar janela visível. ${e instanceof Error ? e.message : String(e)}`,
      "NOT_AVAILABLE",
    );
  }
}
