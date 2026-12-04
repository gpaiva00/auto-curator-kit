import { existsSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { MediaHost, Notifier, Publication, Publisher } from "@auto-curator/contracts";
import type { RetentionConfig } from "@auto-curator/contracts";
import { applyRetention, planRetention, pollBufferStatuses, type BufferState, type RetentionPlan } from "./retention.js";
import type { Store } from "./store.js";
import type { Clock } from "@auto-curator/contracts";
import { dayKey } from "./util.js";

type Logger = { info(msg: string, ...a: unknown[]): void; warn(msg: string, ...a: unknown[]): void };

export interface RetentionJobDeps {
  store: Store;
  config: RetentionConfig;
  now: Date;
  logger: Logger;
  /** Fuso do perfil, para a chave do teto diário. */
  timezone?: string;
  /** Raiz dos dados: a remoção local só apaga dentro de dataDir/media/<item.id>. */
  dataDir: string;
  /** Publicador do Buffer; sem ele, nenhuma consulta de status roda. */
  buffer?: Pick<Publisher, "statuses" | "status">;
  /** Hosts de mídia por nome (`r2`, `imgbb`). Só remove onde `remove` existe. */
  hosts?: Record<string, MediaHost | undefined>;
  /** Injetável nos testes; o padrão apaga do disco. */
  removeLocal?: (path: string) => void;
  /** Injetável nos testes. */
  clock?: Clock;
  notifier?: Pick<Notifier, "notify">;
  /** Teto de páginas por ciclo repassado ao lote (padrão 3). */
  maxPagesPerCycle?: number;
}

export interface RetentionJobResult {
  mode: "off" | "dry-run" | "apply";
  items: number;
  delete: number;
  wait: number;
  keep: number;
  localFiles: number;
  hostFiles: number;
  bufferCalls: number;
  bufferPages: number;
  bufferPending: number;
  pausedUntil?: string;
  localDeleted: number;
  /** Arquivos do plano que já não existiam no disco (não contam como apagados). */
  localAbsent: number;
  /** Arquivos do plano fora de dataDir/media/<item.id>: não foram apagados. */
  localBlocked: number;
  hostDeleted: number;
  /** Cópias de host mantidas porque o plano local do item tinha caminho bloqueado. */
  hostBlocked: number;
  hostSkipped: number;
  summary: string;
}

const STATUSES_FOR_RETENTION = ["rejected", "skipped", "approved", "published"] as const;
const CALLS_KEY = "retention:buffer:calls";
const PAUSED_KEY = "retention:buffer:paused-until";
const stateKey = (externalId: string) => `retention:buffer:state:${externalId}`;
const sinceKey = (externalId: string) => `retention:buffer:unknown-since:${externalId}`;
const notifiedKey = (externalId: string) => `retention:buffer:unknown-notified:${externalId}`;

const localFilesOf = (item: { prepared: { localPath: string }[]; media: { localPath?: string }[] }): string[] =>
  [...new Set([...item.prepared.map((m) => m.localPath), ...item.media.map((m) => m.localPath ?? "")].filter(Boolean))];

const bufferPubs = (pubs: Publication[]): Publication[] => pubs.filter((p) => p.publisher !== "manual" && p.externalId);

const terminal = (state: BufferState | undefined): boolean => state === "published" || state === "error" || state === "deleted";

/**
 * Caminho real para comparar raiz e arquivo. Resolve symlinks nos dois lados; para caminho que
 * ainda não existe, canonicaliza o ancestral mais próximo e recompõe o restante, sem inventar.
 */
export function canonicalPath(p: string): string {
  const full = resolve(p);
  try {
    return realpathSync(full);
  } catch {
    const parent = dirname(full);
    if (parent === full) return full;
    return join(canonicalPath(parent), basename(full));
  }
}

interface StoredState { state: BufferState; checkedAt?: string; publishedAt?: string }

function readState(store: Store, externalId: string): StoredState | undefined {
  const raw = store.kvGet(stateKey(externalId));
  if (!raw) return undefined;
  try {
    const o = JSON.parse(raw) as Partial<StoredState>;
    if (!o.state) return undefined;
    return { state: o.state, ...(o.checkedAt ? { checkedAt: o.checkedAt } : {}), ...(o.publishedAt ? { publishedAt: o.publishedAt } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * Estado do item: o pior entre as publicações com Buffer. Publicação sem estado conhecido (nunca
 * consultada, teto atingido ou fallback por id sem resposta) vale unknown e segura o plano. Sem
 * pendência, o prazo de 24h conta da saída mais recente (maior checkedAt).
 */
function itemBufferState(pubs: Publication[], stateOf: (externalId: string) => StoredState | undefined): StoredState | undefined {
  const ids = bufferPubs(pubs).map((p) => p.externalId!);
  if (!ids.length) return undefined;
  const states = ids.map((id) => stateOf(id) ?? { state: "unknown" as const });
  const pending = states.find((s) => s.state === "pending" || s.state === "unknown");
  if (pending) return pending;
  const exitOf = (s: StoredState) => Date.parse(s.publishedAt ?? s.checkedAt ?? "") || 0;
  return states.sort((a, b) => exitOf(b) - exitOf(a))[0];
}

/** Uma linha por execução: contagens, modo e custo no Buffer. Sem ids, caminhos, chaves ou conteúdo. */
function summarize(r: Omit<RetentionJobResult, "summary">): string {
  const mode = r.mode === "off" ? "desligada" : r.mode === "dry-run" ? "modo dry run (nada apagado)" : "modo real";
  if (r.mode === "off") return `retenção: ${mode} (retention.enabled=false); nada planejado, nada apagado`;
  const files = `arquivos ${r.localFiles + r.hostFiles} (local ${r.localFiles}, host ${r.hostFiles})`;
  const blocked = r.localBlocked ? `, ${r.localBlocked} fora da pasta` : "";
  const hostBlocked = r.hostBlocked ? `, ${r.hostBlocked} host mantidos por segurança` : "";
  const applied = r.mode === "apply" ? ` | apagados ${r.localDeleted} local, ${r.localAbsent} já ausentes${blocked}, ${r.hostDeleted} host, ${r.hostSkipped} host sem remove${hostBlocked}` : "";
  const paused = r.pausedUntil ? ` | Buffer em espera até ${r.pausedUntil}` : "";
  return `retenção: ${mode} | itens ${r.items}: ${r.delete} delete, ${r.wait} wait, ${r.keep} keep | ${files} | Buffer: ${r.bufferPages} página(s), ${r.bufferPending} pendente(s)${applied}${paused}`;
}

/**
 * Job periódico da retenção (K10c). Desligado por padrão: sem `enabled`, só registra e não planeja
 * nem apaga. Em dry run calcula o plano e registra o que faria. Só apaga arquivos locais e cópias de
 * host, nunca registro do banco (item, publicação, kv ou media_uploads). Falha do Buffer mantém tudo.
 */
export async function runRetentionJob(d: RetentionJobDeps): Promise<RetentionJobResult> {
  const { store, config, now } = d;
  const base = {
    mode: config.enabled ? (config.dryRun ? "dry-run" : "apply") : "off",
    items: 0,
    delete: 0,
    wait: 0,
    keep: 0,
    localFiles: 0,
    hostFiles: 0,
    bufferCalls: 0,
    bufferPages: 0,
    bufferPending: 0,
    localDeleted: 0,
    localAbsent: 0,
    localBlocked: 0,
    hostDeleted: 0,
    hostBlocked: 0,
    hostSkipped: 0,
  } as Omit<RetentionJobResult, "summary">;

  if (!config.enabled) {
    const summary = summarize(base);
    d.logger.info(summary);
    return { ...base, summary };
  }

  // 429 anterior: respeita o retry-after e não apaga nada neste ciclo.
  const pausedUntil = store.kvGet(PAUSED_KEY);
  if (pausedUntil && Date.parse(pausedUntil) > now.getTime()) {
    const summary = summarize({ ...base, pausedUntil });
    d.logger.info(summary);
    return { ...base, pausedUntil, summary };
  }
  if (pausedUntil && !config.dryRun) store.kvDel(PAUSED_KEY);

  const items = store.listAll([...STATUSES_FOR_RETENTION]);
  const plans: { plan: RetentionPlan; itemId: string }[] = [];

  // Só consulta o Buffer para publicações ainda sem estado terminal e de itens com arquivo local/cópia.
  const queries = new Map<string, string>();
  for (const item of items) {
    const pubs = store.publicationsOf(item.id);
    const hasFiles = localFilesOf(item).length > 0 || store.mediaUploads(item.id).length > 0;
    if (!hasFiles) continue;
    for (const p of bufferPubs(pubs)) {
      const st = readState(store, p.externalId!);
      if (!terminal(st?.state)) queries.set(p.externalId!, item.id);
    }
  }

  let calls = 0;
  let pages = 0;
  let pending = 0;
  let paused: string | undefined;
  // Dry run não grava estado: o que o Buffer respondeu vale só para este plano.
  const persist = !config.dryRun;
  const polled = new Map<string, StoredState>();
  if (queries.size && d.buffer) {
    const tz = d.timezone ?? "UTC";
    const day = dayKey(now, tz);
    const usedToday = Number(store.kvGet(`${CALLS_KEY}:${day}`) ?? 0);
    const ids = [...queries.keys()];
    const r = await pollBufferStatuses({
      ...(d.buffer.statuses ? { statuses: d.buffer.statuses.bind(d.buffer) } : {}),
      ...(d.buffer.status ? { status: d.buffer.status.bind(d.buffer) } : {}),
      queries: ids.map((externalId) => ({ itemId: queries.get(externalId)!, externalId })),
      dailyCap: config.bufferStatusDailyCap,
      usedToday,
      now,
      maxPagesPerCycle: d.maxPagesPerCycle ?? 3,
      log: (message) => d.logger.info(message),
    });
    calls = r.calls;
    pages = r.pages ?? 0;
    pending = r.pending ?? r.skipped;
    const checkedAt = now.toISOString();
    if (r.pausedUntil) {
      paused = r.pausedUntil;
      if (persist) store.kvSet(PAUSED_KEY, r.pausedUntil);
    }
    for (const row of r.results) {
      const state = (row.status as BufferState) ?? "unknown";
      const stored: StoredState = { state, checkedAt, ...(row.publishedAt ? { publishedAt: row.publishedAt } : {}) };
      polled.set(row.externalId, stored);
      if (!persist) continue;
      store.kvSet(stateKey(row.externalId), JSON.stringify(stored));
      if (state === "unknown") {
        if (!store.kvGet(sinceKey(row.externalId))) store.kvSet(sinceKey(row.externalId), checkedAt);
      } else {
        store.kvDel(sinceKey(row.externalId));
        store.kvDel(notifiedKey(row.externalId));
      }
    }
    // A cota é consumo real, também no dry run: grava sempre para o próximo ciclo respeitar o teto.
    if (calls) store.kvSet(`${CALLS_KEY}:${day}`, String(usedToday + calls));
  }

  // Buffer em 429: mantém os arquivos e não aplica nada neste ciclo.
  if ((paused && Date.parse(paused) > now.getTime()) || pausedUntilNow(store, now)) {
    const until = paused ?? store.kvGet(PAUSED_KEY);
    const summary = summarize({ ...base, bufferCalls: calls, bufferPages: pages, bufferPending: pending, ...(until ? { pausedUntil: until } : {}) });
    d.logger.info(summary);
    return { ...base, bufferCalls: calls, bufferPages: pages, bufferPending: pending, ...(until ? { pausedUntil: until } : {}), summary };
  }

  const stateNow = (externalId: string): StoredState | undefined => polled.get(externalId) ?? readState(store, externalId);

  for (const item of items) {
    const pubs = store.publicationsOf(item.id);
    const uploads = store.mediaUploads(item.id);
    const state = itemBufferState(pubs, stateNow);
    const externalId = bufferPubs(pubs)[0]?.externalId;
    const manualSent: Record<string, string> = {};
    for (const p of pubs) {
      const sent = store.kvGet(`manual-sent:${p.id}`);
      if (sent) manualSent[p.id] = sent;
    }
    const plan = planRetention({
      item,
      publications: pubs,
      uploads,
      config,
      now,
      ...(state ? { buffer: state } : {}),
      ...(externalId && store.kvGet(sinceKey(externalId)) ? { unknownSince: store.kvGet(sinceKey(externalId)) } : {}),
      ...(externalId && store.kvGet(notifiedKey(externalId)) ? { unknownNotifiedAt: store.kvGet(notifiedKey(externalId)) } : {}),
      manualSent,
    });
    plans.push({ plan, itemId: item.id });

    // Aviso de 72h sem status: uma vez por episódio. Dry run não notifica.
    if (!config.dryRun && plan.notify && d.notifier && externalId) {
      try {
        await d.notifier.notify(plan.notify);
        store.kvSet(notifiedKey(externalId), store.kvGet(sinceKey(externalId)) ?? now.toISOString());
      } catch (e) {
        d.logger.warn(`retenção: aviso ao dono falhou (${e instanceof Error ? e.message : String(e)})`);
      }
    }
  }

  for (const { plan } of plans) {
    base.items++;
    if (plan.action === "delete") base.delete++;
    else if (plan.action === "wait") base.wait++;
    else base.keep++;
    base.localFiles += plan.deleteLocal.length;
    base.hostFiles += plan.deleteHost.length;
  }

  if (config.dryRun) {
    const summary = summarize({ ...base, bufferCalls: calls, bufferPages: pages, bufferPending: pending });
    d.logger.info(summary);
    return { ...base, bufferCalls: calls, bufferPages: pages, bufferPending: pending, summary };
  }

  let absent = 0;
  let blocked = 0;
  let hostBlocked = 0;
  const insideRoot = (itemId: string, p: string): boolean => {
    const root = canonicalPath(resolve(d.dataDir, "media", itemId));
    const full = canonicalPath(p);
    return full === root || full.startsWith(root + sep);
  };
  const guard = (itemId: string, p: string): string | undefined => {
    if (!insideRoot(itemId, p)) {
      blocked++;
      d.logger.warn("retenção: arquivo fora de data/media; não apago");
      return undefined;
    }
    return resolve(p);
  };
  const removeLocalFor = (itemId: string) =>
    d.removeLocal ??
    ((p: string) => {
      const full = guard(itemId, p);
      if (!full) return;
      // Já sumiu em um ciclo anterior: não é erro, só registra uma vez por arquivo planejado.
      if (!existsSync(full)) {
        absent++;
        d.logger.info("retenção: arquivo local já ausente; nada a apagar");
        return;
      }
      unlinkSync(full);
    });
  for (const { plan, itemId } of plans) {
    const before = absent;
    const beforeBlocked = blocked;
    // Plano local inconsistente não apaga nada no host: mantém a cópia por segurança.
    const localBlocked = plan.deleteLocal.some((p) => !insideRoot(itemId, p));
    if (localBlocked && plan.deleteHost.length) {
      hostBlocked += plan.deleteHost.length;
      d.logger.info("retenção: cópia do host mantida; caminho local fora de data/media");
    }
    const r = await applyRetention({ ...plan, deleteHost: localBlocked ? [] : plan.deleteHost }, { hosts: d.hosts ?? {}, removeLocal: removeLocalFor(itemId) });
    // applyRetention conta toda chamada que não lança; ausente e bloqueado não foram apagados.
    const notDeleted = absent - before + (blocked - beforeBlocked);
    base.localDeleted += r.localDeleted - notDeleted;
    base.localAbsent += absent - before;
    base.localBlocked += blocked - beforeBlocked;
    base.hostDeleted += r.hostDeleted;
    base.hostSkipped += r.hostSkipped;
  }
  base.hostBlocked = hostBlocked;
  const summary = summarize({ ...base, bufferCalls: calls, bufferPages: pages, bufferPending: pending });
  d.logger.info(summary);
  return { ...base, bufferCalls: calls, bufferPages: pages, bufferPending: pending, summary };
}

function pausedUntilNow(store: Store, now: Date): boolean {
  const until = store.kvGet(PAUSED_KEY);
  return Boolean(until && Date.parse(until) > now.getTime());
}
