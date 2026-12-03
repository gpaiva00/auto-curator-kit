import { PublishError, type Item, type MediaHost, type MediaUpload, type Publication } from "@auto-curator/contracts";
import type { RetentionConfig } from "@auto-curator/contracts";

export type BufferState = "pending" | "published" | "error" | "deleted" | "unknown";

export interface RetentionInput {
  item: Item;
  publications: Publication[];
  uploads: MediaUpload[];
  /** Status atual no Buffer e quando foi consultado. Ausente = não consultado/indisponível. */
  buffer?: { state: BufferState; checkedAt?: string };
  config: RetentionConfig;
  now: Date;
  /** Desde quando o status do Buffer está indisponível (para o aviso de 72h). */
  unknownSince?: string;
  /** unknownSince já avisado (mesma string = não avisa de novo). */
  unknownNotifiedAt?: string;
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
    return { action: "keep", deleteLocal: [], ...keepHost, reason: `item em ${item.status}` };
  }

  const bufferPubs = publications.filter((p) => p.publisher !== "manual");
  const unknownSinceMs = input.unknownSince ? Date.parse(input.unknownSince) : NaN;
  const unknown72h = Number.isFinite(unknownSinceMs) && now.getTime() - unknownSinceMs > 72 * HOUR;
  const notify = unknown72h && input.unknownNotifiedAt !== input.unknownSince ? "⚠️ Retenção: o Buffer não informou o status deste post há mais de 72h; a mídia fica guardada até a próxima consulta." : undefined;

  if (bufferPubs.length) {
    const state = input.buffer?.state ?? "unknown";
    if (state === "pending" || state === "unknown") {
      return { action: "keep", deleteLocal: [], ...keepHost, reason: `Buffer: status ${state}`, ...(notify ? { notify } : {}) };
    }
    // Saiu do Buffer: 24h a partir da detecção (checkedAt) ou de agora.
    const exitAt = Date.parse(input.buffer?.checkedAt ?? "") || now.getTime();
    const deleteAt = new Date(exitAt + DAY);
    if (now.getTime() < deleteAt.getTime()) {
      return { action: "wait", deleteLocal: [], ...keepHost, deleteAt: deleteAt.toISOString(), reason: `Buffer: ${state}; apaga 24h depois` };
    }
    return { action: "delete", deleteLocal: local, deleteHost: hostAll, reason: `Buffer: ${state} + 24h` };
  }

  // Aprovado sem Buffer (destino manual): 24h depois do último uso, se nada está pendente.
  const pending = publications.some((p) => p.status === "queued" || p.status === "failed");
  if (pending) return { action: "keep", deleteLocal: [], ...keepHost, reason: "publicação queued/failed pendente" };

  const lastUse = newest([item.updatedAt, ...publications.map((p) => p.createdAt), ...uploads.map((u) => u.createdAt)]) || now.getTime();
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
  results: { itemId: string; externalId: string; status: string }[];
  skipped: number;
  pausedUntil?: string;
}

/**
 * Consulta o status dos posts já vencidos, respeitando o teto diário. A API usada não tem consulta
 * por vários ids nesta integração, então é uma chamada por post. Em 429, para e devolve pausedUntil.
 */
export async function pollBufferStatuses(args: {
  status: (externalId: string) => Promise<{ status: string } | undefined>;
  queries: BufferStatusQuery[];
  dailyCap: number;
  usedToday?: number;
  now: Date;
}): Promise<BufferStatusPollResult> {
  const used = args.usedToday ?? 0;
  const room = Math.max(0, args.dailyCap - used);
  const results: BufferStatusPollResult["results"] = [];
  let skipped = args.queries.length;
  for (const q of args.queries) {
    if (results.length >= room) break;
    try {
      const r = await args.status(q.externalId);
      results.push({ itemId: q.itemId, externalId: q.externalId, status: r?.status ?? "unknown" });
      skipped--;
    } catch (e) {
      if (e instanceof PublishError && e.opts.retryAfterSec !== undefined && e.opts.retryAfterSec !== null) {
        return {
          results,
          skipped,
          pausedUntil: new Date(args.now.getTime() + e.opts.retryAfterSec * 1000).toISOString(),
        };
      }
      results.push({ itemId: q.itemId, externalId: q.externalId, status: "unknown" });
      skipped--;
    }
  }
  return { results, skipped };
}

/** Estimativa de chamadas/dia. Sem lote na API usada: uma consulta de status por post por checagem. */
export function estimateBufferStatusCalls(postsPerDay: number, checksPerPostPerDay = 24): { publish: number; status: number; perDay: number; per30Days: number; note: string } {
  const status = Math.max(0, postsPerDay) * Math.max(0, checksPerPostPerDay);
  const publish = Math.max(0, postsPerDay);
  const perDay = status + publish;
  return { publish, status, perDay, per30Days: perDay * 30, note: "a API usada não tem consulta por vários ids: uma chamada de status por post" };
}
