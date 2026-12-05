import {
  KitError,
  charCount,
  composeText,
  destinationMaxChars,
  errMsg,
  silentLogger,
  systemClock,
  STATUSES,
  type BotActions,
  type Clock,
  type Destination,
  type DestinationOutcome,
  type Item,
  type LlmPort,
  type Logger,
  type MediaHost,
  type Notifier,
  type PreparedMedia,
  type Preparer,
  type PromptProvider,
  type Publication,
  PublishError,
  type PublishRequest,
  type PublishResult,
  type Publisher,
  type RawItem,
  type Source,
  type SettingView,
  type StatusSnapshot,
} from "@auto-curator/contracts";
import { join } from "node:path";
import type { ProfileBundle } from "./config.js";
import * as jobs from "./jobs.js";
import { runRetentionJob } from "./retention-job.js";
import { z } from "zod";
import { loadVeto, queueGate, type VetoRules } from "./policy.js";
import { addDay, localInstant, nextSlot } from "./slots.js";
import { saveProfileSetting, settingViews } from "./settings.js";
import type { Store } from "./store.js";
import { dayKey } from "./util.js";

export interface AppDeps {
  bundle: ProfileBundle;
  store: Store;
  llm: LlmPort;
  prompts: PromptProvider;
  sources: Source[];
  preparer: Preparer;
  /** Keyed by publisher name: "buffer" (and any other automatic publisher). "manual" needs no entry. */
  publishers: Record<string, Publisher>;
  notifier?: Notifier;
  clock?: Clock;
  logger?: Logger;
  env?: NodeJS.ProcessEnv;
  /** Preloaded veto rules; default: loaded from editorial.vetoFile. */
  veto?: VetoRules;
  /** Hosts de mídia por nome, usados pela retenção para apagar a cópia remota. */
  hosts?: Record<string, MediaHost | undefined>;
  /** /pauta: coleta as fontes do Google News e lê as páginas (injetável nos testes). */
  pautaSources?: (topic: string, now: Date) => Promise<PautaSourceEvidence[]>;
}

export interface PautaSourceEvidence {
  title: string;
  url: string;
  site: string;
  publishedAt: string;
  excerpt: string;
  /** Texto completo usado para validar a citação literal; não é gravado no item. */
  text: string;
}

export interface PautaFact {
  fact: string;
  quote: string;
  sourceUrl: string;
}

const PAUTA_DOSSIER_PROMPT = [
  "Você monta um dossiê factual para uma pauta a partir de páginas de imprensa já lidas.",
  "Regras de saída: no máximo 5 fatos. Cada fato tem fact (uma frase curta e objetiva), quote e sourceUrl.",
  "quote deve ser um trecho LITERAL copiado do texto da fonte, em UMA linha, com no máximo 200 caracteres e sem aspas duplas internas (use aspas simples se precisar).",
  "sourceUrl deve ser exatamente uma das URLs fornecidas.",
  "Nunca invente fato, número, pessoa, data ou citação; não parafraseie dentro de quote.",
  "Se as fontes não sustentarem nenhum fato, devolva exatamente {\"facts\": []} e nada mais.",
].join("\n");

/** Plano B sem LLM: frases literais dos textos lidos, 1 a 2 por fonte, tamanho 20–200. */
export function extractiveFacts(sources: PautaSourceEvidence[], max = 5): PautaFact[] {
  const facts: PautaFact[] = [];
  const seen = new Set<string>();
  for (const src of sources) {
    let daFonte = 0;
    for (const raw of src.text.split(/(?<=[.!?])\s+/)) {
      if (facts.length >= max) return facts;
      const frase = raw.replace(/\s+/g, " ").trim();
      if (frase.length < 20 || frase.length > 200) continue;
      const key = frase.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      facts.push({ fact: frase, quote: frase, sourceUrl: src.url });
      if (++daFonte >= 2) break;
    }
  }
  return facts;
}

export interface TickResult {
  triage: jobs.TriageResult;
  curate: jobs.CurateResult;
  prepare: jobs.PrepareResult;
  present: jobs.PresentResult;
  expired: number;
}

const PAUSE_KEY = "paused";
const DEFAULT_MAX_DEFER_DAYS = 7;
const BUFFER_HOLD = "buffer:hold-until";
const BUFFER_HOLD_CHANNEL = "buffer:hold-until:";
const BUFFER_NOTIFIED = "buffer:hold-notified";
const BUFFER_NOTIFIED_CHANNEL = "buffer:hold-notified:";
/** LimitReachedError: fila do canal cheia; 2h evita gastar createPost a cada 30 min. */
const BUFFER_LIMIT_HOLD_MS = 2 * 60 * 60 * 1000;

const itemLabel = (item: Item): string => {
  const t = (item.draft?.headline ?? item.title ?? item.id).replace(/\s+/g, " ").trim();
  const chars = Array.from(t); // por code point: não parte par surrogate no corte
  return chars.length > 60 ? `${chars.slice(0, 59).join("")}…` : t;
};

const shortReason = (s: string, max = 80): string => {
  const t = s.replace(/^Buffer:\s*/i, "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const platformLabel = (p: string): string =>
  ({ linkedin: "LinkedIn", threads: "Threads", x: "X", instagram: "Instagram", tiktok: "TikTok" } as Record<string, string>)[p] ?? (p ? p.charAt(0).toUpperCase() + p.slice(1) : p);
/** Carrossel enviado: documento (PDF) ou mais de um slide de Threads. */
const isCarouselMedia = (media: PreparedMedia[]): boolean =>
  media.some((m) => m.type === "document") || media.filter((m) => m.type === "image" && m.platform === "threads").length > 1;

/** Media shown/published on a destination, or undefined when the destination does not apply to this item. */
export function mediaForDestination(item: Item, dest: Destination): PreparedMedia[] | undefined {
  const eligible = item.prepared.filter((m) => (!m.platform || m.platform === dest.platform) && (dest.only === "any" || m.type === dest.only));
  // A platform-specific variant (e.g. the 9:16 TikTok video) replaces the generic media instead of adding to it.
  const variants = eligible.filter((m) => m.platform === dest.platform);
  const mine = variants.length ? variants : eligible.filter((m) => !m.platform);
  if (dest.only === "any") return mine;
  return mine.length ? mine : undefined;
}

export class App implements BotActions {
  readonly bundle: ProfileBundle;
  readonly store: Store;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly jobDeps: jobs.JobDeps;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: AppDeps) {
    this.bundle = d.bundle;
    this.store = d.store;
    this.clock = d.clock ?? systemClock;
    this.log = d.logger ?? silentLogger;
    this.jobDeps = {
      bundle: d.bundle,
      store: d.store,
      llm: d.llm,
      prompts: d.prompts,
      preparer: d.preparer,
      notifier: d.notifier,
      veto: d.veto ?? loadVeto(d.bundle.profileDir, d.bundle.profile.editorial, this.log),
      clock: this.clock,
      logger: this.log,
      env: d.env ?? process.env,
      isPaused: () => this.isPaused(),
    };
  }

  /** Resolves once every queued pipeline step has finished (use before closing the store). */
  async idle(): Promise<void> {
    let c: Promise<unknown>;
    do {
      c = this.chain;
      await c;
    } while (c !== this.chain);
  }

  /** Pipeline steps never overlap (SQLite single writer, predictable LLM spend). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  // ------------------------------------------------------------ pipeline

  ingest(): Promise<jobs.IngestResult> {
    return this.exclusive(() => jobs.ingest(this.jobDeps, this.d.sources));
  }

  async ingestNow(): Promise<string> {
    return jobs.summarizeIngest(await this.ingest());
  }

  /** Job periódico da retenção: consulta o Buffer e planeja/aplica, conforme a config. */
  runRetention(): Promise<string> {
    return this.exclusive(async () => {
      const r = await runRetentionJob({
        store: this.store,
        config: this.bundle.profile.retention,
        now: this.clock.now(),
        logger: this.log,
        timezone: this.bundle.profile.timezone,
        dataDir: this.bundle.dataDir,
        ...(this.d.publishers.buffer ? { buffer: this.d.publishers.buffer } : {}),
        ...(this.d.hosts ? { hosts: this.d.hosts } : {}),
        ...(this.d.notifier ? { notifier: this.d.notifier } : {}),
      });
      return r.summary;
    });
  }

  /** triage -> curate -> prepare -> present (plus expiry of old items). */
  tick(): Promise<TickResult> {
    return this.exclusive(async () => {
      const j = this.jobDeps;
      const expired = jobs.expire(j);
      if (this.isPaused()) {
        this.log.info("tick: pausado");
        const z = { scored: 0, skipped: 0, llmCalls: 0 };
        return { triage: z, curate: { curated: 0, skipped: 0, failed: 0, held: 0 }, prepare: { prepared: 0, failed: 0 }, present: { presented: 0, held: 0 }, expired };
      }
      const triage = await jobs.triage(j);
      const curate = await jobs.curate(j);
      const prepare = await jobs.prepare(j);
      const present = await jobs.present(j);
      return { triage, curate, prepare, present, expired };
    });
  }

  async runPipeline(): Promise<void> {
    await this.tick();
  }

  // ------------------------------------------------------------ manual input

  async addManual(input: string): Promise<{ item?: Item; error?: string }> {
    const text = input.trim();
    if (!text) return { error: "Nada para adicionar: envie um link ou um texto." };
    let raw: RawItem | undefined;
    let lastError: string | undefined;
    for (const s of this.d.sources) {
      if (!s.fromInput) continue;
      try {
        raw = await s.fromInput(text, jobs.sourceContext(this.jobDeps, s));
      } catch (e) {
        lastError = errMsg(e);
        this.log.warn(`addManual: ${s.name} falhou: ${lastError}`);
      }
      if (raw) break;
    }
    if (!raw) {
      if (/^https?:\/\/\S+$/i.test(text)) return { error: lastError ?? "Nenhuma fonte configurada sabe ler esse link. Cole o texto do conteúdo." };
      raw = { dedupeKey: `text:${text.replace(/\s+/g, " ").toLowerCase()}`, origin: "manual", source: "manual", author: "", text };
    }
    const item = this.store.insertRaw({ ...raw, origin: "manual" }, { score: 100, reason: "manual" });
    return item ? { item } : { error: "Esse item já foi adicionado." };
  }

  // ------------------------------------------------------------ pauta

  /** /pauta <assunto>: fontes datadas + dossiê com citação literal; item segue o pipeline normal. */
  async addPauta(topic: string): Promise<{ item?: Item; error?: string; code?: "disabled" | "few_sources" | "duplicate" | "other"; sources?: number; degraded?: boolean }> {
    const assunto = topic.trim();
    if (!assunto) return { error: "Envie o assunto: /pauta <assunto>.", code: "other" };
    const research = this.bundle.profile.research;
    if (!research.enabled) {
      return { error: "A pauta por assunto está desligada neste perfil (research.enabled=false).", code: "disabled" };
    }
    if (!this.d.pautaSources) return { error: "Coleta de pauta não configurada.", code: "other" };
    const now = this.clock.now();
    let sources: PautaSourceEvidence[];
    try {
      sources = await this.d.pautaSources(assunto, now);
    } catch (e) {
      this.log.warn(`pauta: coleta falhou (${errMsg(e)})`);
      return { error: "Não consegui ler as fontes agora.", code: "other" };
    }
    if (sources.length < 2) {
      return {
        error: "Achei menos de 2 fontes com trecho útil. Mande um link de referência ou um assunto mais específico.",
        code: "few_sources",
        sources: sources.length,
      };
    }

    let dossier: { facts: PautaFact[] };
    let degraded = false;
    try {
      dossier = await this.buildPautaDossier(assunto, sources, false);
    } catch (e) {
      this.log.warn(`pauta: dossiê falhou (${errMsg(e)}); tentando de novo com instrução estrita`);
      try {
        dossier = await this.buildPautaDossier(assunto, sources, true);
      } catch (e2) {
        // Plano B: nada de LLM; frases literais das fontes já lidas.
        this.log.warn(`pauta: dossiê falhou de novo (${errMsg(e2)}); usando trechos literais das fontes`);
        dossier = { facts: extractiveFacts(sources) };
        degraded = true;
      }
    }
    const extra = {
      kind: "pauta",
      topic: assunto,
      windowDays: research.windowDays,
      sources: sources.map(({ text: _text, ...rest }) => rest),
      facts: dossier.facts,
      insufficient: dossier.facts.length === 0,
      degraded,
      generatedAt: now.toISOString(),
    };
    const text = dossier.facts.length
      ? dossier.facts.map((f) => `- ${f.fact}`).join("\n")
      : `Sem fatos com citação literal suficientes sobre ${assunto}.`;
    const day = dayKey(now, this.bundle.profile.timezone);
    const item = this.store.insertRaw(
      {
        dedupeKey: `pauta:${assunto.toLowerCase()}:${day}`,
        origin: "pauta",
        source: `pauta: ${assunto}`,
        author: "",
        title: assunto,
        text,
        postedAt: now.toISOString(),
        media: [],
        engagement: {},
        extra,
      },
      { score: 100, reason: `pauta: ${assunto}` },
    );
    if (!item) return { error: "Essa pauta já foi criada hoje; mude o assunto ou tente amanhã.", code: "duplicate" };
    return { item, sources: sources.length, ...(degraded ? { degraded: true } : {}) };
  }

  private async buildPautaDossier(topic: string, sources: PautaSourceEvidence[], strict: boolean): Promise<{ facts: PautaFact[] }> {
    const Dossier = z.object({
      facts: z
        .array(z.object({ fact: z.string(), quote: z.string(), sourceUrl: z.string() }))
        .default([]),
    });
    const out = await this.d.llm.json({
      role: "curator",
      system: strict
        ? `${PAUTA_DOSSIER_PROMPT}\nA resposta anterior falhou. Responda só o JSON, com no máximo 5 fatos, quote em uma linha SEM aspas duplas internas e com no máximo 200 caracteres.`
        : PAUTA_DOSSIER_PROMPT,
      user: JSON.stringify({
        topic,
        sources: sources.map((s) => ({ title: s.title, url: s.url, site: s.site, publishedAt: s.publishedAt, text: s.text.slice(0, 2500) })),
      }),
      schema: Dossier,
      label: `pauta:${topic}`,
    });
    const byUrl = new Map(sources.map((s) => [s.url, s]));
    const norm = (v: string) => v.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
    const facts: PautaFact[] = [];
    for (const f of out.value.facts) {
      const src = byUrl.get(f.sourceUrl.trim());
      const fact = f.fact.trim();
      const quote = f.quote.trim();
      // Sem citação literal encontrada no texto da fonte, o fato não entra.
      if (!src || !fact || quote.length < 20 || !norm(src.text).includes(norm(quote))) continue;
      if (!facts.some((x) => x.sourceUrl === src.url && norm(x.quote) === norm(quote))) facts.push({ fact, quote, sourceUrl: src.url });
    }
    return { facts };
  }

  // ------------------------------------------------------------ approval flow

  /** 🔁 Refazer: re-runs the curator with feedback, prepares and re-sends right away (gate ignored). */
  regenerate(id: string, feedback?: string): Promise<void> {
    return this.exclusive(async () => {
      const item = this.mustGet(id, "pending_approval");
      const wantedCarousel = isCarouselMedia(item.prepared);
      const draft = await jobs.curateOne(this.jobDeps, item, feedback);
      this.store.recordApproval(id, "regenerate", feedback);
      const r = await jobs.applyDraft(this.jobDeps, item, draft);
      if (r === "skipped") return;
      await this.prepareForPresentation(id, wantedCarousel);
    });
  }

  /** /refazer: pendente ou aprovado sem publicação na fila volta à curadoria com a instrução. Fila e publicado são recusados. */
  async refazer(id: string, feedback?: string): Promise<void> {
    const item = this.store.get(id);
    if (!item) throw new KitError("Item não encontrado.", "NOT_FOUND");
    // Fila primeiro: um item agendado no Buffer já está "published" e precisa da mensagem de fila.
    if (this.store.publicationsOf(id).some((p) => p.status === "queued" || p.status === "scheduled")) {
      throw new KitError("Este item já está na fila de envio; não dá para refazer sem cancelar antes.", "IN_QUEUE");
    }
    if (item.status === "published") throw new KitError("Este item já foi publicado; não dá para refazer.", "ALREADY_PUBLISHED");
    if (item.status === "approved") this.store.transition(id, "pending_approval", "refazer: voltou à aprovação");
    return this.regenerate(id, feedback);
  }

  /**
   * After edits: re-prepare media and re-send the card (old cards are left to the bot).
   * An item that had a carousel keeps it: the carousel is rendered again from the edited draft.
   */
  reprepare(id: string): Promise<void> {
    return this.exclusive(async () => {
      const item = this.mustGet(id, "pending_approval");
      const wantedCarousel = isCarouselMedia(item.prepared);
      this.store.transition(id, "ready", "reprocessar mídia");
      await this.prepareForPresentation(id, wantedCarousel);
    });
  }

  /**
   * Renders media for an item that is curated/ready and sends it for approval. When the item had a carousel,
   * tries the carousel first; any failure falls back to the normal prepare with a notice, and the item always
   * ends at pending_approval with fresh media (never ready with the old prepared list).
   */
  private async prepareForPresentation(id: string, wantedCarousel: boolean): Promise<void> {
    const item = this.store.get(id)!;
    if (item.status === "curated") this.store.transition(id, "ready", "mídia: pronto para preparar");
    const current = this.store.get(id)!;
    const prepareCarousel = this.d.preparer.prepareCarousel?.bind(this.d.preparer);
    if (wantedCarousel && prepareCarousel && current.draft) {
      const outDir = join(this.bundle.dataDir, "media", id);
      try {
        const prepared = await prepareCarousel(current, current.draft, { profile: this.bundle.profile, profileDir: this.bundle.profileDir, outDir, logger: this.log });
        this.store.setPrepared(id, prepared);
        await jobs.presentOne(this.jobDeps, this.store.get(id)!);
        return;
      } catch (e) {
        if (e instanceof KitError && e.code === "CAROUSEL_TOO_SHORT") {
          const total = /(\d+)\s+slides/.exec(errMsg(e))?.[1] ?? "poucos";
          await this.notice(`⚠️ Texto curto para carrossel depois da edição (${total} slides, mínimo 5). O post voltou para a mídia original.`);
        } else {
          await this.notice(`⚠️ Não consegui refazer o carrossel (${shortReason(errMsg(e))}). O post voltou para a mídia original.`);
        }
      }
    }
    const ready = await jobs.prepareOne(this.jobDeps, this.store.get(id)!);
    await jobs.presentOne(this.jobDeps, ready);
  }

  /** 🧩 Carrossel: slides (Threads) + PDF (LinkedIn) from the draft replace the prepared media; nothing is published. */
  generateCarousel(id: string): Promise<void> {
    return this.exclusive(async () => {
      const item = this.mustGet(id, "pending_approval");
      const draft = item.draft;
      if (!draft) throw new KitError(`Item ${id} sem rascunho`, "NO_DRAFT");
      const prepare = this.d.preparer.prepareCarousel?.bind(this.d.preparer);
      if (!prepare) {
        await this.notice("⚠️ Carrossel indisponível neste perfil.");
        return;
      }
      const outDir = join(this.bundle.dataDir, "media", id);
      let prepared: PreparedMedia[];
      try {
        prepared = await prepare(item, draft, { profile: this.bundle.profile, profileDir: this.bundle.profileDir, outDir, logger: this.log });
      } catch (e) {
        if (e instanceof KitError && e.code === "CAROUSEL_TOO_SHORT") {
          await this.notice(`⚠️ ${errMsg(e)}. O post segue como está.`);
          return;
        }
        await this.notice(`⚠️ Carrossel não gerado (${shortReason(errMsg(e))}). O post continua como está.`);
        return;
      }
      this.store.setPrepared(id, prepared);
      this.store.transition(id, "ready", "carrossel gerado");
      await jobs.presentOne(this.jobDeps, this.store.get(id)!);
    });
  }

  private async notice(text: string): Promise<void> {
    try {
      await this.d.notifier?.notify(text);
    } catch (e) {
      this.log.warn(`aviso falhou: ${errMsg(e)}`);
    }
  }

  async reject(id: string, reasonCode: string): Promise<void> {
    this.mustGet(id, "pending_approval");
    this.store.recordApproval(id, "reject", reasonCode);
    this.store.transition(id, "rejected", `rejeitado: ${reasonCode}`);
  }

  /** Primeiro horário com vaga no teto diário do destino (janela e intervalo respeitados); undefined sem vaga em maxDeferDays. */
  private findSlot(dest: Destination, now: Date): Date | undefined {
    const tz = this.bundle.profile.timezone;
    const days = dest.maxDeferDays ?? DEFAULT_MAX_DEFER_DAYS;
    let slot = nextSlot(now, dest, this.store.lastSlotAt(dest.platform), tz);
    for (let i = 0; i <= days; i++) {
      const day = dayKey(slot, tz);
      if (this.store.publicationsOnDay(dest.platform, day) < dest.dailyCap) return slot;
      // Dia cheio: recomeça no horário de abertura do destino (janela ou 09:00) do dia seguinte.
      slot = nextSlot(localInstant(addDay(day), dest.window?.start ?? "09:00", tz), dest, this.store.lastSlotAt(dest.platform), tz);
    }
    return undefined;
  }

  /**
   * Publica uma vez; só quando a recusa é explícita (PublishError rejected, nada foi criado) tenta de novo no
   * mesmo destino sem mídia. Timeout, rede, 5xx e resposta ambígua seguem failed numa única chamada.
   */
  /** Hold vigente da conta (429) ou do canal (LimitReached), o mais distante. */
  private bufferHoldUntil(platform: string): Date | undefined {
    const now = this.clock.now().getTime();
    const at = (raw: string | undefined): number => {
      const t = raw ? Date.parse(raw) : NaN;
      return Number.isFinite(t) && t > now ? t : 0;
    };
    const until = Math.max(at(this.store.kvGet(BUFFER_HOLD)), at(this.store.kvGet(BUFFER_HOLD_CHANNEL + platform)));
    return until ? new Date(until) : undefined;
  }

  /** PublishError de espera: 429 (conta) ou LimitReachedError (canal, 2h). */
  private bufferWait(e: unknown): { until: Date; kind: "rate" | "limit"; message: string } | undefined {
    if (!(e instanceof PublishError)) return undefined;
    if (e.opts.limitReached) return { until: new Date(this.clock.now().getTime() + BUFFER_LIMIT_HOLD_MS), kind: "limit", message: e.message };
    if (e.opts.retryAfterSec !== undefined) return { until: new Date(this.clock.now().getTime() + e.opts.retryAfterSec * 1000), kind: "rate", message: e.message };
    return undefined;
  }

  /** Grava o hold e avisa uma única vez por espera (mesma chave e mesmo instante). */
  private async setBufferHold(wait: { until: Date; kind: "rate" | "limit"; message: string }, platform: string, label: string): Promise<void> {
    const iso = wait.until.toISOString();
    const when = this.hhmm(wait.until);
    if (wait.kind === "limit") {
      this.store.kvSet(BUFFER_HOLD_CHANNEL + platform, iso);
      if (this.store.kvGet(BUFFER_NOTIFIED_CHANNEL + platform) === iso) return;
      this.store.kvSet(BUFFER_NOTIFIED_CHANNEL + platform, iso);
      await this.notice(`⚠️ Buffer: limite no ${platformLabel(platform)}. O post ${label} fica na fila e volta às ${when}. Resposta do Buffer: ${shortReason(wait.message, 140)}`);
      return;
    }
    this.store.kvSet(BUFFER_HOLD, iso);
    if (this.store.kvGet(BUFFER_NOTIFIED) === iso) return;
    this.store.kvSet(BUFFER_NOTIFIED, iso);
    await this.notice(`⚠️ Buffer: limite de requisições. O post ${label} fica na fila e volta às ${when}.`);
  }

  private clearBufferHold(platform: string): void {
    for (const k of [BUFFER_HOLD, BUFFER_NOTIFIED, BUFFER_HOLD_CHANNEL + platform, BUFFER_NOTIFIED_CHANNEL + platform]) this.store.kvDel(k);
  }

  private hhmm(d: Date): string {
    return new Intl.DateTimeFormat("pt-BR", { timeZone: this.bundle.profile.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
  }

  private async publishWithFallback(pub: Publisher, req: PublishRequest): Promise<{ res: PublishResult; note?: string; rejected?: string }> {
    try {
      return { res: await pub.publish(req) };
    } catch (e) {
      const pe = e instanceof PublishError ? e : undefined;
      if (!pe || pe.opts.rejected !== true || pe.opts.fatal || pe.opts.retryAfterSec !== undefined || !isCarouselMedia(req.media)) throw e;
      const res = await pub.publish({ ...req, media: [] });
      return { res, note: "carrossel recusado; saiu como texto", rejected: pe.message };
    }
  }

  async approve(id: string): Promise<DestinationOutcome[]> {
    const item = this.mustGet(id, "pending_approval");
    if (!item.draft) throw new KitError(`Item ${id} sem rascunho`, "NO_DRAFT");
    this.store.recordApproval(id, "approve");
    this.store.transition(id, "approved", "aprovado");
    const text = composeText(item.draft, { credit: this.bundle.profile.editorial.credit });
    const outcomes: DestinationOutcome[] = [];
    let attempted = 0;
    let buffered = 0;
    const dests = this.bundle.profile.destinations;

    for (const dest of dests) {
      const media = mediaForDestination(item, dest);
      if (!media) continue; // destination does not take this kind of media
      attempted++;
      const max = destinationMaxChars(dest);
      if (dest.publisher !== "manual" && max !== undefined && charCount(text) > max) {
        const note = `texto de ${charCount(text)} caracteres passa do limite de ${max}`;
        this.store.addPublication({ itemId: id, platform: dest.platform, publisher: "manual", status: "manual", error: note });
        outcomes.push({ platform: dest.platform, kind: "manual", error: note });
        continue;
      }
      if (dest.publisher !== "manual") {
        const pub = this.d.publishers[dest.publisher];
        const now = this.clock.now();
        // Teto diário, janela e intervalo juntos: o primeiro horário com vaga; sem vaga em maxDeferDays, vai para manual.
        const slot = this.findSlot(dest, now);
        if (!slot) {
          const note = `sem vaga nos próximos ${dest.maxDeferDays ?? DEFAULT_MAX_DEFER_DAYS} dias (teto diário de ${dest.dailyCap})`;
          this.store.addPublication({ itemId: id, platform: dest.platform, publisher: "manual", status: "manual", error: note });
          outcomes.push({ platform: dest.platform, kind: "manual", error: note });
          continue;
        }
        // Espera do Buffer não fura o teto nem a janela: agenda no mais tarde entre o slot e o hold.
        const hold = dest.publisher === "buffer" ? this.bufferHoldUntil(dest.platform) : undefined;
        const at = hold && hold.getTime() > slot.getTime() ? hold : slot;
        if (at.getTime() > now.getTime()) {
          // Channel interval, window or Buffer hold says "not yet": keep it locally until releaseDue() sends it.
          this.store.addPublication({ itemId: id, platform: dest.platform, publisher: dest.publisher, status: "queued", mode: dest.mode, scheduledAt: at.toISOString() });
          outcomes.push({ platform: dest.platform, kind: "queued", scheduledAt: at.toISOString() });
          buffered++;
          continue;
        }
        try {
          if (!pub) throw new KitError(`publicador ${dest.publisher} não configurado`, "NO_PUBLISHER");
          const r = await this.publishWithFallback(pub, { item, destination: dest, text, firstComment: item.draft.firstComment, media });
          if (dest.publisher === "buffer") this.clearBufferHold(dest.platform);
          this.store.addPublication({ itemId: id, platform: dest.platform, publisher: dest.publisher, status: "scheduled", externalId: r.res.externalId, mode: r.res.mode, scheduledAt: r.res.scheduledAt, note: r.note });
          outcomes.push({ platform: dest.platform, kind: "buffer", mode: r.res.mode, scheduledAt: r.res.scheduledAt, droppedMedia: r.res.droppedMedia });
          if (r.rejected) await this.notice(`⚠️ ${platformLabel(dest.platform)}: o carrossel foi recusado (${shortReason(r.rejected)}). O post saiu como texto.`);
          buffered++;
          continue;
        } catch (e) {
          const wait = dest.publisher === "buffer" ? this.bufferWait(e) : undefined;
          if (wait) {
            await this.setBufferHold(wait, dest.platform, itemLabel(item));
            this.store.addPublication({ itemId: id, platform: dest.platform, publisher: dest.publisher, status: "queued", mode: dest.mode, scheduledAt: wait.until.toISOString() });
            outcomes.push({ platform: dest.platform, kind: "queued", scheduledAt: wait.until.toISOString() });
            buffered++;
            continue;
          }
          this.log.warn(`buffer falhou (${dest.platform}): ${errMsg(e)}`);
          const failedPub = this.store.addPublication({ itemId: id, platform: dest.platform, publisher: dest.publisher, status: "failed", error: errMsg(e) });
          await this.notifyPublishFailure(item, dest.platform, failedPub.id, errMsg(e), e instanceof PublishError && Boolean(e.opts.fatal || e.opts.rejected));
          outcomes.push({ platform: dest.platform, kind: "failed", error: errMsg(e) });
          continue;
        }
      }
      this.store.addPublication({ itemId: id, platform: dest.platform, publisher: "manual", status: "manual" });
      outcomes.push({ platform: dest.platform, kind: "manual" });
    }
    if (attempted === 0) {
      // No destination takes this media: keep it approved and let the human post by hand on the first destination.
      const first = dests[0]!;
      const note = "nenhum destino aceita a mídia deste item; poste manualmente";
      this.store.addPublication({ itemId: id, platform: first.platform, publisher: "manual", status: "manual", error: note });
      outcomes.push({ platform: first.platform, kind: "manual", error: note });
    } else if (buffered === attempted) {
      this.store.transition(id, "published", "agendado no Buffer");
    }
    return outcomes;
  }

  /** Sends queued posts whose slot has come. Runs on the "publish" interval; respeita o hold do Buffer. */
  releaseDue(): Promise<string> {
    return this.exclusive(async () => {
      const now = this.clock.now();
      const due = this.store.dueQueued(now);
      let sent = 0;
      let failed = 0;
      let waitUntil: Date | undefined;
      for (let i = 0; i < due.length; i++) {
        const p = due[i]!;
        const item = this.store.get(p.itemId);
        const dest = this.bundle.profile.destinations.find((d) => d.platform === p.platform && d.publisher === p.publisher);
        if (!item?.draft || !dest) {
          this.log.warn(`envio da fila falhou (${p.platform}): item ou destino não existe mais`);
          this.store.updatePublication(p.id, { status: "failed", error: "item ou destino não existe mais" });
          failed++;
          continue;
        }
        if (p.publisher === "buffer") {
          const hold = this.bufferHoldUntil(p.platform);
          if (hold) {
            this.store.updatePublication(p.id, { status: "queued", scheduledAt: hold.toISOString() });
            waitUntil = hold;
            continue;
          }
        }
        try {
          const pub = this.d.publishers[p.publisher];
          if (!pub) throw new KitError(`publicador ${p.publisher} não configurado`, "NO_PUBLISHER");
          const media = mediaForDestination(item, dest) ?? [];
          const text = composeText(item.draft, { credit: this.bundle.profile.editorial.credit });
          const r = await this.publishWithFallback(pub, { item, destination: dest, text, firstComment: item.draft.firstComment, media });
          if (p.publisher === "buffer") this.clearBufferHold(p.platform);
          this.store.updatePublication(p.id, { status: "scheduled", externalId: r.res.externalId, mode: r.res.mode, scheduledAt: r.res.scheduledAt ?? null, error: null, note: r.note ?? null });
          if (r.rejected) await this.notice(`⚠️ ${platformLabel(dest.platform)}: o carrossel foi recusado (${shortReason(r.rejected)}). O post saiu como texto.`);
          sent++;
        } catch (e) {
          const wait = p.publisher === "buffer" ? this.bufferWait(e) : undefined;
          if (wait) {
            await this.setBufferHold(wait, p.platform, itemLabel(item));
            this.store.updatePublication(p.id, { status: "queued", scheduledAt: wait.until.toISOString() });
            waitUntil = wait.until;
            // 429 é da conta: para aqui e reagenda todos os seguintes. LimitReached é do canal: só os do mesmo canal.
            for (let j = i + 1; j < due.length; j++) {
              const q = due[j]!;
              if (wait.kind === "rate" || q.platform === p.platform) this.store.updatePublication(q.id, { status: "queued", scheduledAt: wait.until.toISOString() });
            }
            if (wait.kind === "rate") break;
            continue;
          }
          this.log.warn(`envio da fila falhou (${p.platform}): ${errMsg(e)}`);
          this.store.updatePublication(p.id, { status: "failed", error: errMsg(e) });
          await this.notifyPublishFailure(item, p.platform, p.id, errMsg(e), e instanceof PublishError && Boolean(e.opts.fatal || e.opts.rejected));
          failed++;
          // Mesmo pacote manual do ✅: mídia + texto + "Publiquei" para o dono postar à mão.
          await this.sendManualPackage(item, p.platform, p.id);
        }
      }
      if (waitUntil) return `fila: em espera até ${this.hhmm(waitUntil)}`;
      return `fila: ${sent} enviado(s), ${failed} com falha`;
    });
  }

  /** Aviso curto de falha definitiva, uma vez por publicação (não repete a cada ciclo). */
  private async notifyPublishFailure(item: Item, platform: string, publicationId: string, error: string, definitive: boolean): Promise<void> {
    if (!definitive) return;
    const key = `buffer:failed-notified:${publicationId}`;
    if (this.store.kvGet(key)) return;
    this.store.kvSet(key, this.clock.now().toISOString());
    await this.notice(`⚠️ Buffer: falha definitiva no ${platformLabel(platform)}. O post "${itemLabel(item)}" não foi agendado: ${shortReason(error, 140)}.`);
  }

  private async sendManualPackage(item: Item, platform: string, publicationId: string): Promise<void> {
    if (!this.d.notifier?.sendManual) return;
    try {
      await this.d.notifier.sendManual(item, [platform]);
      // Histórico de que o pacote saiu: a retenção conta as 24h a partir daqui.
      this.store.kvSet(`manual-sent:${publicationId}`, this.clock.now().toISOString());
    } catch (e) {
      this.log.warn(`pacote manual falhou (${platform}): ${errMsg(e)}`);
    }
  }

  async markPublished(id: string, platform: string): Promise<void> {
    const item = this.store.get(id);
    if (!item) throw new KitError(`Item ${id} não encontrado`, "NOT_FOUND");
    if (item.status === "published") return;
    if (item.status !== "approved") throw new KitError(`Item ${id} está em ${item.status}, não em approved`, "ILLEGAL_STATE");
    const pubs = this.store.publicationsOf(id);
    const open = pubs.find((p) => p.platform === platform && (p.status === "manual" || p.status === "failed"));
    if (!open) throw new KitError(`Nenhuma publicação manual pendente em ${platform}`, "NOT_FOUND");
    this.store.updatePublication(open.id, { status: "published" });
    this.store.recordApproval(id, "published_manual", platform);
    const left = this.store.publicationsOf(id).some((p) => p.status === "manual" || p.status === "failed");
    if (!left) this.store.transition(id, "published", "publicado manualmente");
  }

  // ------------------------------------------------------------ status

  async agenda(): Promise<{ platform: string; label: string; scheduledAt?: string }[]> {
    const rows = new Map<string, { platform: string; label: string; scheduledAt?: string }>();
    const local = this.store.listPublications({ status: ["scheduled", "queued"], limit: 50 });
    for (const p of local) {
      const label = this.store.get(p.itemId)?.draft?.headline ?? p.itemId;
      rows.set(p.externalId ?? p.id, { platform: p.platform, label, scheduledAt: p.scheduledAt ?? undefined });
    }
    for (const pub of Object.values(this.d.publishers)) {
      if (!pub.listScheduled) continue;
      try {
        for (const s of await pub.listScheduled()) rows.set(s.externalId, { platform: s.platform, label: s.text.replace(/\s+/g, " ").slice(0, 70), scheduledAt: s.scheduledAt });
      } catch (e) {
        this.log.warn(`agenda: ${pub.name} falhou: ${errMsg(e)}`);
      }
    }
    return [...rows.values()].sort((a, b) => (a.scheduledAt ?? "9").localeCompare(b.scheduledAt ?? "9"));
  }

  isPaused(): boolean {
    return this.store.kvGet(PAUSE_KEY) === "1";
  }
  setPaused(p: boolean): void {
    if (p) this.store.kvSet(PAUSE_KEY, "1");
    else this.store.kvDel(PAUSE_KEY);
  }

  settings(): SettingView[] {
    return settingViews(this.bundle.profile);
  }

  async setSetting(key: string, raw: string): Promise<SettingView> {
    return saveProfileSetting(this.bundle.profileDir, key, raw);
  }

  status(): StatusSnapshot {
    const profile = this.bundle.profile;
    const counts = this.store.countsByStatus();
    return {
      profileName: profile.name,
      paused: this.isPaused(),
      counts: Object.fromEntries(STATUSES.flatMap((s) => (counts[s] ? [[s, counts[s]]] : []))),
      spendBRL: this.store.monthSpendBRL(),
      budgetBRL: this.bundle.models.monthlyBudgetBRL,
      presentedToday: this.store.presentedToday(),
      dailyApprovalCap: profile.pipeline.dailyApprovalCap,
      gate: queueGate({ store: this.store, profile, models: this.bundle.models, paused: false, stage: "curate" }),
    };
  }

  private mustGet(id: string, expected: Item["status"]): Item {
    const item = this.store.get(id);
    if (!item) throw new KitError(`Item ${id} não encontrado`, "NOT_FOUND");
    if (item.status !== expected) throw new KitError(`Item ${id} já está em ${item.status}`, "ILLEGAL_TRANSITION");
    return item;
  }
}

