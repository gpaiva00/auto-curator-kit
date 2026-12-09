import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_REJECT_REASONS,
  type ApprovalUiConfig,
  type LlmPort,
  type Logger,
  type MediaUpload,
  type Notifier,
  type Preparer,
  type Publisher,
  type Source,
} from "@auto-curator/contracts";
import { App, ConfigError, FilePromptProvider, LlmClient, Store, createLogger, describeChain, loadProfile, loadVeto, resolveRoleChain, type ProfileBundle, type VetoRules } from "@auto-curator/engine";
import { createDownloaderFromEnv, createPreparer } from "@auto-curator/media";
import { collectPautaSources, createSource, orderForInput, type SourceEntry } from "@auto-curator/sources";
import { TelegramApi, TelegramBot } from "@auto-curator/telegram";
import { resolveParts } from "./checks.js";
import type { KitPlugins } from "./plugins.js";

export interface Runtime {
  bundle: ProfileBundle;
  store: Store;
  llm: LlmPort;
  prompts: FilePromptProvider;
  veto: VetoRules | undefined;
  sources: Source[];
  preparer: Preparer;
  publishers: Record<string, Publisher>;
  app: App;
  bot?: TelegramBot;
  logger: Logger;
  env: NodeJS.ProcessEnv;
  /** Closes the SQLite database. */
  close(): void;
}

export interface BuildOptions {
  withTelegram?: boolean;
  logger?: Logger;
  /** Test seam for the Telegram API. */
  telegramFetch?: typeof fetch;
  /** Extension points of the project (seção 3): sources, publishers, mediaHost. */
  plugins?: KitPlugins;
  /** Test seam: LLM substituto, sem rede (o padrão é o cliente real). */
  llm?: LlmPort;
}

/** TELEGRAM_ALLOWED_CHAT_IDS (comma/space separated); falls back to the legacy singular TELEGRAM_ALLOWED_CHAT_ID. */
export function parseChatIds(env: NodeJS.ProcessEnv): string[] {
  const raw = env.TELEGRAM_ALLOWED_CHAT_IDS?.trim() || env.TELEGRAM_ALLOWED_CHAT_ID?.trim() || "";
  return [...new Set(raw.split(/[,\s;]+/).map((s) => s.trim()).filter(Boolean))];
}

/** TELEGRAM_ALLOWED_USER_IDS (optional, same format): when set, the sender must be listed too. */
export function parseUserIds(env: NodeJS.ProcessEnv): string[] {
  return [...new Set((env.TELEGRAM_ALLOWED_USER_IDS?.trim() ?? "").split(/[,\s;]+/).map((x) => x.trim()).filter(Boolean))];
}

export function uiConfig(bundle: ProfileBundle, noMediaHost: string[] = []): ApprovalUiConfig {
  const p = bundle.profile;
  return {
    profileName: p.name,
    credit: p.editorial.credit,
    destinations: p.destinations,
    rejectReasons: p.telegram.rejectReasons === "default" ? DEFAULT_REJECT_REASONS : p.telegram.rejectReasons,
    timezone: p.timezone,
    noMediaHost,
    carouselEnabled: p.media.carousel.enabled,
    researchWindowDays: p.research.windowDays,
  };
}

/** Sources of the profile (enabled entries only), "manual" last so /add tries the specific ones first. */
export function buildSources(bundle: ProfileBundle, env: NodeJS.ProcessEnv, logger: Logger, table?: Map<string, SourceEntry>): Source[] {
  const sources = bundle.profile.sources.filter((s) => s.enabled !== false).map((cfg) => createSource(cfg, { env, logger }, table));
  return orderForInput(sources);
}

/** Loads the profile and wires the whole application. Nothing here touches the network. */
export function buildRuntime(profileDir: string, env: NodeJS.ProcessEnv, opts: BuildOptions = {}): Runtime {
  const bundle = loadProfile(profileDir, env);
  const logger = opts.logger ?? createLogger();
  const { profile } = bundle;

  // O store nasce depois das partes; o registro de uploads usa esta referência tardia.
  let storeRef: { recordMediaUpload(u: MediaUpload): void } | undefined;
  // Antes de qualquer banco ou rede: fontes, publicadores, host e variáveis das partes ligadas.
  const parts = resolveParts(bundle, env, { plugins: opts.plugins, withTelegram: opts.withTelegram, recordUpload: (u) => storeRef?.recordMediaUpload(u) });
  for (const w of parts.issues.filter((i) => i.level === "warning")) logger.warn(w.text);
  for (const chain of Object.values(resolveRoleChain(bundle.models, env))) logger.info(describeChain(chain));
  const errors = parts.issues.filter((i) => i.level === "error");
  if (errors.length) throw new ConfigError(`Configuração inválida:\n${errors.map((e) => `  - ${e.text}`).join("\n")}`);

  mkdirSync(bundle.dataDir, { recursive: true });
  const store = new Store({ path: join(bundle.dataDir, "curator.db"), timezone: profile.timezone });
  storeRef = store;
  try {
    const llm: LlmPort = opts.llm ?? new LlmClient({ models: bundle.models, store, env, logger });
    const prompts = new FilePromptProvider({ profileDir: bundle.profileDir, templateDir: bundle.templateDir, profile, draftExtraRequired: bundle.template.draftExtraRequired });
    const veto = loadVeto(bundle.profileDir, profile.editorial, logger);
    const sources = buildSources(bundle, env, logger, parts.table);
    const preparer = createPreparer(profile, { logger, downloader: createDownloaderFromEnv(env) });

    const publishers: Record<string, Publisher> = parts.publishers;

    // The bot needs the App (actions) and the App needs the bot (notifier): break the cycle with a late-bound proxy.
    let bot: TelegramBot | undefined;
    const notifier: Notifier | undefined = opts.withTelegram
      ? {
          sendApproval: (item) => {
            if (!bot) throw new Error("bot do Telegram ainda não iniciado");
            return bot.sendApproval(item);
          },
          notify: (text) => (bot ? bot.notify(text) : Promise.resolve()),
          sendManual: (item, platforms) => (bot ? bot.sendManual(item, platforms) : Promise.resolve()),
        }
      : undefined;

    const hosts = parts.mediaHost ? { [parts.mediaHost.name]: parts.mediaHost } : undefined;
    const pautaSources = (topic: string, now: Date) => collectPautaSources(topic, profile.research, { logger }, now);
    const app = new App({ bundle, store, llm, prompts, sources, preparer, publishers, notifier, logger, env, veto, ...(hosts ? { hosts } : {}), pautaSources });

    if (opts.withTelegram) {
      // as variáveis do Telegram já foram conferidas em resolveParts
      const token = env.TELEGRAM_BOT_TOKEN?.trim() as string;
      bot = new TelegramBot({ api: new TelegramApi(token, opts.telegramFetch), allowedChatIds: parseChatIds(env), allowedUserIds: parseUserIds(env), store, actions: app, ui: uiConfig(bundle, parts.noMediaHost), logger, commands: opts.plugins?.commands, plainText: opts.plugins?.plainText, mediaOnly: opts.plugins?.mediaOnly, env, dataDir: bundle.dataDir });
    }

    return { bundle, store, llm, prompts, veto, sources, preparer, publishers, app, bot, logger, env, close: () => store.close() };
  } catch (e) {
    store.close();
    throw e;
  }
}
