import { PublishError, type BatchStatusResult, type Item, type MediaHost, type MediaUpload, type Publication } from "@auto-curator/contracts";
import type { RetentionConfig } from "@auto-curator/contracts";

export type BufferState = "pending" | "published" | "error" | "deleted" | "unknown";

export interface RetentionInput {
  item: Item;
  publications: Publication[];
  uploads: MediaUpload[];
  /** Status atual no Buffer e quando foi consultado. Ausente = não consultado/indisponível. */
  buffer?: { state: BufferState; checkedAt?: string; publishedAt?: string };
  config: RetentionConfig;
  now: Date;
  /** Desde quando o status do Buffer está indisponível (para o aviso de 72h). */
  unknownSince?: string;
  /** unknownSince já avisado (mesma string = não avisa de novo). */
  unknownNotifiedAt?: string;
  /** publicationId -> ISO em que o pacote manual saiu no Telegram. */
  manualSent?: Record<string, string>;
}

export interface RetentionPlan {
  action: "delete" | "wait" | "keep";
  /** Arquivos locais que podem sair agora. */
  deleteLocal: string[];
  /** Cópias no host que podem sair agora. */
  deleteHost: { url: string; host: string }[];
  /** Quando reavaliar (ISO), nos casos "wait". */
  deleteAt?: string;
  reason: string;
  /** Aviso ao dono (ex.: 72h sem status do Buffer), com dedupe pelo chamador. */
  notify?: string;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** Ciclo normal da checagem de status no Buffer (2h); depois de falha, tenta em 1h. */
export const BUFFER_STATUS_INTERVAL_MS = 2 * HOUR;
export const BUFFER_STATUS_RETRY_MS = HOUR;

const unique = (xs: string[]): string[] => [...new Set(xs.filter(Boolean))];

const localFilesOf = (item: Item): string[] =>
  unique([...item.prepared.map((m) => m.localPath), ...item.media.map((m) => m.localPath ?? "")]);

const hostFilesOf = (uploads: MediaUpload[]): { url: string; host: string }[] =>
  unique(uploads.map((u) => `${u.host}\u0000${u.url}`)).map((k) => {
    const [host, url] = k.split("\u0000");
    return { host: host!, url: url! };
  });

const newest = (dates: string[]): number => Math.max(0, ...dates.map((d) => Date.parse(d)).filter((n) => Number.isFinite(n)));

/** Cópias no host vencidas pelo teto opcional hostMaxDays. */
const hostPastCap = (uploads: MediaUpload[], config: RetentionConfig, now: Date): { url: string; host: string }[] => {
  if (config.hostMaxDays == null) return [];
  const cutoff = now.getTime() - config.hostMaxDays * DAY;
  return hostFilesOf(uploads.filter((u) => Date.parse(u.createdAt) <= cutoff));
};

/**
 * Retenção de mídia (SPEC-KIT 7a), pura. Só planeja; quem aplica é o job (K10b).
 * Regras: descartado apaga local já; aprovado manual apaga 24h depois do último uso, se não há
 * queued/failed; aprovado com Buffer só apaga depois que o post sai (published/error/deleted) + 24h;
 * status desconhecido mantém e avisa após 72h. enabled=false não apaga nada.
 */
export function planRetention(input: RetentionInput): RetentionPlan {
  const { item, publications, uploads, config, now } = input;
  const local = localFilesOf(item);
  const hostAll = hostFilesOf(uploads);
  const hostNow = hostPastCap(uploads, config, now);
  const keepHost = { deleteHost: hostNow };

  if (!config.enabled) return { action: "keep", deleteLocal: [], deleteHost: [], reason: "retenção desligada" };

  if (item.status === "rejected" || item.status === "skipped") {
    return { action: "delete", deleteLocal: local, deleteHost: hostAll, reason: `item ${item.status === "rejected" ? "rejeitado" : "descartado"}` };
  }

  if (item.status !== "approved" && item.status !== "published") {
    return { action: "keep", deleteLocal: [], deleteHost: [], reason: `item em ${item.status}` };
  }

  // Qualquer publicação pendente segura o item, mesmo quando outra já saiu. A cópia no host
  // também fica: hostMaxDays só vale depois que o post saiu.
  if (publications.some((p) => p.status === "queued")) {
    return { action: "keep", deleteLocal: [], deleteHost: [], reason: "publicação queued na fila" };
  }
  if (publications.some((p) => p.status === "failed" && !input.manualSent?.[p.id])) {
    return { action: "keep", deleteLocal: [], deleteHost: [], reason: "publicação failed sem pacote manual" };
  }

  const bufferPubs = publications.filter((p) => p.publisher !== "manual");
  const unknownSinceMs = input.unknownSince ? Date.parse(input.unknownSince) : NaN;
  const unknown72h = Number.isFinite(unknownSinceMs) && now.getTime() - unknownSinceMs > 72 * HOUR;
  const notify = unknown72h && input.unknownNotifiedAt !== input.unknownSince ? "⚠️ Retenção: o Buffer não informou o status deste post há mais de 72h; a mídia fica guardada até a próxima consulta." : undefined;

  if (bufferPubs.length) {
    const state = input.buffer?.state ?? "unknown";
    if (state === "pending" || state === "unknown") {
      return { action: "keep", deleteLocal: [], deleteHost: [], reason: `Buffer: status ${state}`, ...(notify ? { notify } : {}) };
    }
    // Saiu do Buffer: 24h a partir da data de publicação informada pelo Buffer (`sentAt`);
    // checkedAt (quando vimos a saída) é só fallback, para o dry run calcular a idade certa.
    const exitAt = Date.parse(input.buffer?.publishedAt ?? "") || Date.parse(input.buffer?.checkedAt ?? "") || now.getTime();
    const deleteAt = new Date(exitAt + DAY);
    if (now.getTime() < deleteAt.getTime()) {
      return { action: "wait", deleteLocal: [], ...keepHost, deleteAt: deleteAt.toISOString(), reason: `Buffer: ${state}; apaga 24h depois` };
    }
    return { action: "delete", deleteLocal: local, deleteHost: hostAll, reason: `Buffer: ${state} + 24h` };
  }

  // Aprovado sem Buffer (destino manual): 24h depois do último uso.
  // queued segura enquanto está na fila; failed só segura sem o pacote manual enviado.
  if (publications.some((p) => p.status === "queued")) {
    return { action: "keep", deleteLocal: [], deleteHost: [], reason: "publicação queued na fila" };
  }
  const failed = publications.filter((p) => p.status === "failed");
  if (failed.some((p) => !input.manualSent?.[p.id])) {
    return { action: "keep", deleteLocal: [], deleteHost: [], reason: "publicação failed sem pacote manual" };
  }
  const sentAt = failed.map((p) => input.manualSent?.[p.id] ?? "").filter(Boolean);

  // Com pacote manual enviado, o último uso é o instante do envio (as 24h começam ali).
  const lastUse = sentAt.length
    ? newest(sentAt)
    : newest([item.updatedAt, ...publications.map((p) => p.createdAt), ...uploads.map((u) => u.createdAt)]) || now.getTime();
  const deleteAt = new Date(lastUse + DAY);
  if (now.getTime() < deleteAt.getTime()) {
    return { action: "wait", deleteLocal: [], ...keepHost, deleteAt: deleteAt.toISOString(), reason: "aprovado sem Buffer; 24h depois do último uso" };
  }
  return { action: "delete", deleteLocal: local, deleteHost: hostAll, reason: "aprovado sem Buffer + 24h" };
}

export interface ApplyRetentionResult {
  localDeleted: number;
  hostDeleted: number;
  hostSkipped: number;
}

/**
 * Aplica o plano. No host, só remove onde `remove` existe (R2 sim, imgBB não); o resto fica.
 * `removeLocal` é injetado (o job decide o que apagar do disco); `onHostDeleted` limpa o registro.
 */
export async function applyRetention(
  plan: RetentionPlan,
  deps: {
    hosts: Record<string, MediaHost | undefined>;
    removeLocal: (path: string) => void;
    onHostDeleted?: (host: string, url: string) => void;
  },
): Promise<ApplyRetentionResult> {
  let localDeleted = 0;
  for (const p of plan.deleteLocal) {
    try {
      deps.removeLocal(p);
      localDeleted++;
    } catch { /* arquivo já sumiu */ }
  }
  let hostDeleted = 0;
  let hostSkipped = 0;
  for (const { host, url } of plan.deleteHost) {
    const h = deps.hosts[host];
    if (!h?.remove) {
      hostSkipped++;
      continue;
    }
    try {
      await h.remove(url);
      deps.onHostDeleted?.(host, url);
      hostDeleted++;
    } catch { /* host fora do ar: tenta de novo na próxima */ }
  }
  return { localDeleted, hostDeleted, hostSkipped };
}

export interface BufferStatusQuery {
  itemId: string;
  externalId: string;
}

export interface BufferStatusPollResult {
  results: { itemId: string; externalId: string; status: string; publishedAt?: string }[];
  skipped: number;
  pausedUntil?: string;
  /** Páginas de posts buscadas neste ciclo (lote). */
  pages?: number;
  /** Ids que ficaram sem status e voltam no próximo ciclo. */
  pending?: number;
}

/**
 * Consulta o status dos posts já vencidos, respeitando o teto diário. No lote, o teto é o orçamento
 * de requisições repassado ao publisher, que conta cada página. Em 429, para e devolve pausedUntil.
 */
export async function pollBufferStatuses(args: {
  /** Lote: uma listagem por organização no ciclo (preferido). `maxCalls` limita as requisições. */
  statuses?: (ids: string[], opts?: { maxCalls?: number; maxPages?: number }) => Promise<BatchStatusResult | Map<string, string>>;
  /** Fallback por id (compatibilidade). */
  status?: (externalId: string) => Promise<{ status: string; publishedAt?: string } | undefined>;
  queries: BufferStatusQuery[];
  dailyCap: number;
  usedToday?: number;
  now: Date;
  /** Teto de páginas por ciclo (padrão 3); o que sobrar volta no próximo. */
  maxPagesPerCycle?: number;
  /** Log do ciclo: páginas gastas e ids pendentes. */
  log?: (message: string) => void;
}): Promise<BufferStatusPollResult & { calls: number }> {
  const used = args.usedToday ?? 0;
  const room = Math.max(0, args.dailyCap - used);
  const results: BufferStatusPollResult["results"] = [];
  let skipped = args.queries.length;
  if (room < 1 || !args.queries.length) return { results, skipped, calls: 0 };

  if (args.statuses) {
    try {
      const r = await args.statuses(args.queries.map((q) => q.externalId), {
        maxCalls: room,
        maxPages: args.maxPagesPerCycle ?? 3,
      });
      const map = r instanceof Map ? r : r.statuses;
      const dates = r instanceof Map ? undefined : r.publishedAt;
      const calls = r instanceof Map ? 1 : r.calls;
      const pages = r instanceof Map ? 1 : (r.pages ?? 1);
      const pending = r instanceof Map
        ? args.queries.filter((q) => !map.has(q.externalId)).length
        : (r.pending ?? args.queries.filter((q) => !map.has(q.externalId)).length);
      args.log?.(`retenção: status em ${pages} página(s), ${pending} pendente(s) para o próximo ciclo`);
      for (const q of args.queries) {
        const publishedAt = dates?.get(q.externalId);
        results.push({ ...q, status: map.get(q.externalId) ?? "unknown", ...(publishedAt ? { publishedAt } : {}) });
      }
      return { results, skipped: 0, calls, pages, pending };
    } catch (e) {
      const calls = e instanceof PublishError ? (e.opts.calls ?? 1) : 1;
      if (e instanceof PublishError && e.opts.retryAfterSec !== undefined && e.opts.retryAfterSec !== null) {
        return { results, skipped, pausedUntil: new Date(args.now.getTime() + e.opts.retryAfterSec * 1000).toISOString(), calls };
      }
      for (const q of args.queries) results.push({ ...q, status: "unknown" });
      return { results, skipped: 0, calls };
    }
  }

  if (!args.status) return { results, skipped, calls: 0 };
  for (const q of args.queries) {
    if (results.length >= room) break;
    try {
      const r = await args.status(q.externalId);
      results.push({ itemId: q.itemId, externalId: q.externalId, status: r?.status ?? "unknown", ...(r?.publishedAt ? { publishedAt: r.publishedAt } : {}) });
      skipped--;
    } catch (e) {
      if (e instanceof PublishError && e.opts.retryAfterSec !== undefined && e.opts.retryAfterSec !== null) {
        return { results, skipped, pausedUntil: new Date(args.now.getTime() + e.opts.retryAfterSec * 1000).toISOString(), calls: results.length };
      }
      results.push({ itemId: q.itemId, externalId: q.externalId, status: "unknown" });
      skipped--;
    }
  }
  return { results, skipped, calls: results.length };
}

/**
 * Estimativa de pior caso com o lote: cada página de 100 posts conta 1 requisição, e
 * `batchCallsPerOrg` é o número de páginas por organização por ciclo (2h = 12 ciclos). O padrão é
 * o teto de 3 páginas por ciclo. A publicação continua uma chamada por post. A consulta de
 * organizações é cacheada por processo. `spent30Days` abate o que a conta já gastou na janela.
 */
export function estimateBufferStatusCalls(
  postsPerDay: number,
  opts: { cyclesPerDay?: number; organizations?: number; batchCallsPerOrg?: number; spent30Days?: number } = {},
): {
  publish: number;
  statusBatch: number;
  perDay: number;
  per30Days: number;
  spent30Days: number;
  headroom30Days: number;
  headroomAfterSpent30Days: number;
  note: string;
} {
  const cycles = opts.cyclesPerDay ?? 12;
  const orgs = opts.organizations ?? 1;
  const calls = opts.batchCallsPerOrg ?? 3;
  const spent = Math.max(0, opts.spent30Days ?? 0);
  const publish = Math.max(0, postsPerDay);
  const statusBatch = Math.max(0, cycles) * Math.max(0, orgs) * Math.max(0, calls);
  const perDay = statusBatch + publish;
  const per30Days = perDay * 30;
  return {
    publish,
    statusBatch,
    perDay,
    per30Days,
    spent30Days: spent,
    headroom30Days: 3000 - per30Days,
    headroomAfterSpent30Days: 3000 - per30Days - spent,
    note: "pior caso: 3 páginas de 100 posts por ciclo (2h), cada página conta 1; o que sobra fica para o próximo ciclo; o teto diário interrompe antes de estourar",
  };
}
