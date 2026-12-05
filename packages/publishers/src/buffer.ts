import { statSync } from "node:fs";
import {
  errMsg,
  PublishError,
  charCount,
  destinationMaxChars,
  type BatchStatusResult,
  type Destination,
  type MediaHost,
  type MediaUpload,
  type PreparedMedia,
  type PublishRequest,
  type PublishResult,
  type Publisher,
} from "@auto-curator/contracts";

/** Buffer GraphQL API. Same endpoint and mutation as the perfil-noticias and linkedin-curador clients. */
const ENDPOINT = "https://api.buffer.com";
const TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_AFTER_SEC = 900;

/**
 * Teto de páginas por ciclo da retenção. A listagem vem por createdAt desc, então 3 páginas de 100
 * cobrem os posts recentes, que são o acervo consultado. Sem teto, uma conta grande poderia gastar
 * dezenas de requisições num único ciclo e estourar a cota de 3.000/30 dias, mesmo com o teto diário.
 * O que sobrar continua no ciclo seguinte, a partir do cursor salvo.
 */
const MAX_STATUS_PAGES_PER_CYCLE = 3;
/** Plano Free: 10 posts agendados por canal (lido antes do createPost). */
export const MAX_SCHEDULED_PER_CHANNEL = 10;
/** O kit deixa 1 vaga livre para a esteira, que usa o mesmo canal do LinkedIn. */
const KIT_SCHEDULED_LIMIT = MAX_SCHEDULED_PER_CHANNEL - 1;

const CREATE_POST = `
mutation CreatePost($input: CreatePostInput!) {
  createPost(input: $input) {
    ... on PostActionSuccess { __typename post { id } }
    ... on MutationError { __typename message }
  }
}`;

const ORGANIZATIONS = "query { account { organizations { id name } } }";
/** Estado de um post para a retenção de mídia (mesma consulta do perfil-noticias). */
const POST_STATUS = "query PostStatus($id: PostId!) { post(input: { id: $id }) { id status sentAt } }";
const CHANNELS = "query($organizationId: OrganizationId!) { channels(input: { organizationId: $organizationId }) { id name service isDisconnected } }";

/** Platform name -> Buffer service name, where they differ. */
const SERVICE_ALIAS: Record<string, string> = { x: "twitter" };

export interface BufferPublisherOptions {
  apiKey: string;
  /** Buffer channel id per platform (e.g. { linkedin: "abc" }). Missing platforms are discovered from the account. */
  channels: Record<string, string>;
  mediaHost?: MediaHost;
  fetch?: typeof fetch;
  endpoint?: string;
  /** Grava cada arquivo enviado ao host (para a retenção de mídia apagar a cópia certa). */
  recordUpload?: (upload: MediaUpload) => void;
}

interface BufferChannel {
  id: string;
  name?: string;
  service?: string;
  isDisconnected?: boolean;
}

interface GqlEnvelope<T> {
  data?: T;
  errors?: { message: string }[];
}

type BufferAsset =
  | { image: { url: string } }
  | { video: { url: string } }
  | { document: { url: string; thumbnailUrl: string; title: string } };

/** Envvar that holds the channel of a platform: BUFFER_CHANNEL_<PLATFORM>. */
export const channelEnvName = (platform: string): string => `BUFFER_CHANNEL_${platform.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;

/**
 * Schedules posts through Buffer. `destination.mode` maps to Buffer's API as the existing clients do:
 * draft = addToQueue + saveToDraft, queue = addToQueue, now = shareNow.
 */
export class BufferPublisher implements Publisher {
  readonly name = "buffer";
  private readonly discovered = new Map<string, string>();
  /** URLs já enviadas nesta instância, por caminho local + tamanho + mtime (evita subir a mesma mídia de novo). */
  private readonly uploads = new Map<string, string>();
  /** Valores crus de status já logados (uma vez por valor). */
  private readonly rawStatuses = new Set<string>();
  /** Organizações da conta, para o lote de status. */
  private orgsCache?: string[];
  /** Lote recente (mesmo ciclo): evita repetir a listagem. */
  private batchCache?: { at: number; statuses: Map<string, string>; publishedAt: Map<string, string> };
  /** Cursor por organização para retomar a paginação no próximo ciclo (o que sobrou do teto de páginas). */
  private batchCursors = new Map<string, string>();
  /** Aviso de fallback do count da fila já dado nesta instância (sem stack trace). */
  private queueFallbackWarned = false;
  private readonly f: typeof fetch;

  constructor(private readonly o: BufferPublisherOptions) {
    this.f = o.fetch ?? fetch;
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    const platform = req.destination.platform;
    const mode = req.destination.mode ?? "draft";
    const max = destinationMaxChars(req.destination);
    if (max !== undefined && charCount(req.text) > max) {
      const name = platform.charAt(0).toUpperCase() + platform.slice(1);
      throw new PublishError(`Buffer: ${name} aceita até ${max} caracteres (o post tem ${charCount(req.text)}). Encurte o texto ou tire o destino do ${name}.`);
    }
    const plan = this.planMedia(req);
    if (platform === "tiktok" && !plan.attach.some((m) => m.type === "video")) {
      throw new PublishError("Buffer: TikTok exige um vídeo anexado, e nenhum vídeo compatível foi enviado.");
    }
    const channelId = await this.channelFor(platform);
    // Confere a fila do canal antes de criar (e de subir mídia): a esteira usa o mesmo canal.
    const scheduled = await this.scheduledCount(channelId);
    if (scheduled >= KIT_SCHEDULED_LIMIT) {
      throw new PublishError(`Buffer: fila do canal cheia (${scheduled} de ${MAX_SCHEDULED_PER_CHANNEL} agendados; o kit deixa 1 vaga livre). Nada foi criado.`, { limitReached: true });
    }

    const assets: BufferAsset[] = [];
    for (const m of plan.attach) {
      if (m.type === "document") {
        const url = await this.uploadPath(m.localPath);
        this.recordUpload(req.item.id, m.localPath, url);
        const thumbnailUrl = await this.uploadPath(m.thumbnailPath!);
        this.recordUpload(req.item.id, m.thumbnailPath!, thumbnailUrl);
        assets.push({ document: { url, thumbnailUrl, title: m.title! } });
      } else {
        const url = await this.uploadPath(m.localPath);
        this.recordUpload(req.item.id, m.localPath, url);
        assets.push(m.type === "video" ? { video: { url } } : { image: { url } });
      }
    }

    const input: Record<string, unknown> = {
      channelId,
      text: req.text,
      schedulingType: "automatic",
      mode: mode === "now" ? "shareNow" : "addToQueue",
      needsApproval: false,
      assets,
      ...(mode === "draft" ? { saveToDraft: true } : {}),
    };
    const metadata = metadataFor(platform, plan.attach[0]?.type, req.firstComment);
    if (metadata) input.metadata = metadata;

    const data = await this.gql<{ createPost?: { __typename?: string; post?: { id?: string }; message?: string } }>(CREATE_POST, { input });
    const out = data.createPost;
    const id = out?.post?.id;
    if (!id) {
      const msg = out?.message ?? "createPost não devolveu o post";
      // LimitReachedError: a fila do canal encheu; nada foi criado e o wait é do canal.
      if (out?.__typename === "LimitReachedError") throw new PublishError(`Buffer: ${msg}`, { limitReached: true });
      // Só uma recusa explícita de validação garante que nada foi criado; o resto pode ter criado o post.
      const rejected = out?.__typename === "InvalidInputError" && Boolean(out.message) && looksLikeInputRejection(out.message!);
      throw new PublishError(`Buffer: ${msg}`, rejected ? { rejected: true } : {});
    }

    return { externalId: id, mode, ...(plan.dropped > 0 ? { droppedMedia: plan.dropped } : {}) };
  }

  /** req.media is already selected for this destination by the engine; items the host cannot take are dropped. */
  private planMedia(req: PublishRequest): { attach: PreparedMedia[]; dropped: number } {
    const eligible = req.media;
    const host = this.o.mediaHost;
    if (!host) return { attach: [], dropped: eligible.length };
    const platform = req.destination.platform;
    const attach = eligible.filter((m) => {
      if (!host.supports(m.type)) return false;
      // Buffer needs document + cover + title; this phase attaches documents to LinkedIn only.
      if (m.type === "document") return platform === "linkedin" && Boolean(m.title?.trim()) && Boolean(m.thumbnailPath);
      return true;
    });
    return { attach, dropped: eligible.length - attach.length };
  }

  private recordUpload(itemId: string, localPath: string, url: string): void {
    try {
      this.o.recordUpload?.({ itemId, localPath, url, host: this.o.mediaHost?.name ?? "none", createdAt: new Date().toISOString() });
    } catch { /* registro é observabilidade: nunca derruba a publicação */ }
  }

  private logRawStatus(raw: string): void {
    if (!raw || this.rawStatuses.has(raw)) return;
    this.rawStatuses.add(raw);
    console.warn(`[buffer] status bruto: ${raw}`);
  }

  /**
   * Status em lote para a retenção: uma listagem por organização (paginada só se hasNextPage),
   * com cache curto para o mesmo ciclo. Devolve só os ids encontrados e conta cada requisição
   * HTTP real (consulta de organizações e cada página contam 1). Com `maxCalls`, para antes de
   * estourar o orçamento. Com `maxPages` (padrão 3), para ao fim do teto do ciclo e guarda o cursor
   * para retomar no próximo; devolve páginas gastas e ids pendentes.
   */
  async statuses(ids: string[], opts: { maxCalls?: number; maxPages?: number } = {}): Promise<BatchStatusResult> {
    const maxCalls = opts.maxCalls ?? Number.POSITIVE_INFINITY;
    const maxPages = Math.max(1, Math.floor(opts.maxPages ?? MAX_STATUS_PAGES_PER_CYCLE));
    const wanted = new Set(ids);
    const out = new Map<string, string>();
    const missingCount = () => [...wanted].filter((id) => !out.has(id)).length;
    if (!wanted.size) return { statuses: out, calls: 0, pages: 0, pending: 0 };
    if (maxCalls < 1) return { statuses: out, calls: 0, pages: 0, pending: wanted.size, capped: true };
    if (this.batchCache && Date.now() - this.batchCache.at < 60_000) {
      const dates = new Map<string, string>();
      for (const id of wanted) {
        const st = this.batchCache.statuses.get(id);
        if (st) out.set(id, st);
        const at = this.batchCache.publishedAt.get(id);
        if (at) dates.set(id, at);
      }
      return { statuses: out, publishedAt: dates, calls: 0, pages: 0, pending: missingCount() };
    }
    let calls = 0;
    let pages = 0;
    let capped = false;
    let pagesCapped = false;
    try {
      const orgs: string[] = [];
      if (this.orgsCache) {
        orgs.push(...this.orgsCache);
      } else {
        if (calls >= maxCalls) return { statuses: out, calls, pages, pending: wanted.size, capped: true };
        calls++;
        orgs.push(...(await this.organizations()));
      }
      const found = new Map<string, string>();
      const foundAt = new Map<string, string>();
      outer: for (const orgId of orgs) {
        // Retoma do cursor salvo quando o ciclo anterior parou no teto de páginas.
        let after = this.batchCursors.get(orgId);
        for (;;) {
          // Parada antecipada: já temos o status de todos os ids que este ciclo precisa.
          if ([...wanted].every((id) => found.has(id))) break outer;
          if (pages >= maxPages) {
            pagesCapped = true;
            break outer;
          }
          if (calls >= maxCalls) {
            capped = true;
            break outer;
          }
          pages++;
          calls++;
          const q = `query { posts(input: { organizationId: ${JSON.stringify(orgId)}, filter: { status: [scheduled, sent, error] }, sort: [{ field: createdAt, direction: desc }] }, first: 100${after ? `, after: ${JSON.stringify(after)}` : ""}) { edges { node { id status sentAt } } pageInfo { hasNextPage endCursor } } }`;
          const data = await this.gql<{ posts?: { edges?: { node?: { id?: string; status?: string; sentAt?: string } }[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string } } }>(q);
          for (const e of data.posts?.edges ?? []) {
            const id = e.node?.id;
            if (!id) continue;
            const raw = String(e.node?.status ?? "");
            this.logRawStatus(raw);
            found.set(id, normalizeBufferStatus(raw));
            if (e.node?.sentAt) foundAt.set(id, e.node.sentAt);
          }
          if (!data.posts?.pageInfo?.hasNextPage) {
            this.batchCursors.delete(orgId);
            break;
          }
          after = data.posts.pageInfo.endCursor;
          if (!after) {
            this.batchCursors.delete(orgId);
            break;
          }
          this.batchCursors.set(orgId, after);
        }
      }
      const allFound = [...wanted].every((id) => found.has(id));
      // Achou tudo: a próxima varredura recomeça do topo para pegar posts novos.
      if (allFound) this.batchCursors.clear();
      if (!capped && !pagesCapped) this.batchCache = { at: Date.now(), statuses: found, publishedAt: foundAt };
      const dates = new Map<string, string>();
      for (const id of wanted) {
        const st = found.get(id);
        if (st) out.set(id, st);
        const at = foundAt.get(id);
        if (at) dates.set(id, at);
      }
      return {
        statuses: out,
        publishedAt: dates,
        calls,
        pages,
        pending: [...wanted].filter((id) => !found.has(id)).length,
        capped: capped || undefined,
        pagesCapped: pagesCapped || undefined,
      };
    } catch (e) {
      if (e instanceof PublishError) e.opts.calls = calls;
      throw e;
    }
  }

  /** Posts agendados no canal, somando as organizações da conta. Custa uma leitura por organização (1 típica). */
  private async scheduledCount(channelId: string): Promise<number> {
    try {
      let total = 0;
      const orgs = await this.organizations();
      // Conta vazia é válida: não há onde contar, e o próprio Buffer ainda recusa acima de 10.
      if (!orgs.length) return 0;
      for (const orgId of orgs) {
        const q = `query { posts(input: { organizationId: ${JSON.stringify(orgId)}, filter: { channelIds: [${JSON.stringify(channelId)}], status: [scheduled] } }, first: ${MAX_SCHEDULED_PER_CHANNEL}) { edges { node { id } } } }`;
        const data = await this.gql<{ posts?: { edges?: { node?: { id?: string } }[] } }>(q);
        total += data.posts?.edges?.length ?? 0;
      }
      return total;
    } catch (e) {
      // 429 é da conta: não engole, para o app respeitar o retry-after e não publicar agora.
      if (e instanceof PublishError && e.opts.retryAfterSec !== undefined) throw e;
      if (!this.queueFallbackWarned) {
        this.queueFallbackWarned = true;
        console.warn("[buffer] não consegui contar a fila do canal; seguindo e deixando o limite do Buffer como proteção");
      }
      return 0;
    }
  }

  private async organizations(): Promise<string[]> {
    if (this.orgsCache) return this.orgsCache;
    const data = await this.gql<{ account?: { organizations?: { id: string }[] } }>(ORGANIZATIONS);
    this.orgsCache = data.account?.organizations?.map((o) => o.id) ?? [];
    return this.orgsCache;
  }

  /** Estado do post no Buffer, para a retenção. Devolve undefined quando a API não conhece o id. */
  async status(externalId: string): Promise<{ status: string; publishedAt?: string } | undefined> {
    const data = await this.gql<{ post?: { id?: string; status?: string; sentAt?: string } }>(POST_STATUS, { id: externalId });
    if (!data.post) return undefined;
    const raw = String(data.post.status ?? "");
    this.logRawStatus(raw);
    return { status: normalizeBufferStatus(raw), ...(data.post.sentAt ? { publishedAt: data.post.sentAt } : {}) };
  }

  private async uploadPath(localPath: string): Promise<string> {
    let key = localPath;
    try {
      const st = statSync(localPath);
      key = `${localPath}:${st.size}:${st.mtimeMs}`;
    } catch { /* arquivo sumiu: tenta sem cache */ }
    const cached = this.uploads.get(key);
    if (cached) return cached;
    try {
      const url = await this.o.mediaHost!.upload(localPath);
      this.uploads.set(key, url);
      return url;
    } catch (e) {
      // Antes do createPost: nada foi criado, então a recusa é segura.
      throw new PublishError(`Buffer: falha ao enviar a mídia para o host (${errMsg(e)})`, { rejected: true });
    }
  }

  /** Channel id used for a platform: the configured one, else discovered in the account (throws PublishError when ambiguous or missing). */
  resolveChannel(platform: string): Promise<string> {
    return this.channelFor(platform);
  }

  private async channelFor(platform: string): Promise<string> {
    const configured = Object.hasOwn(this.o.channels, platform) ? this.o.channels[platform]?.trim() : undefined;
    if (configured) return configured;
    const known = this.discovered.get(platform);
    if (known) return known;
    const found = await this.discover(platform);
    this.discovered.set(platform, found);
    return found;
  }

  /** Looks for the single connected channel of this platform across every organization of the account. */
  private async discover(platform: string): Promise<string> {
    const service = SERVICE_ALIAS[platform] ?? platform;
    const env = channelEnvName(platform);
    const orgs = await this.organizations();
    const matches: BufferChannel[] = [];
    for (const orgId of orgs) {
      const r = await this.gql<{ channels: BufferChannel[] }>(CHANNELS, { organizationId: orgId });
      for (const c of r.channels) {
        if ((c.service ?? "").toLowerCase() === service && !c.isDisconnected) matches.push(c);
      }
    }
    if (matches.length === 0) {
      throw new PublishError(`Buffer: nenhum canal de ${platform} conectado na conta. Conecte o canal no Buffer ou defina ${env}.`, { fatal: true });
    }
    if (matches.length > 1) {
      throw new PublishError(`Buffer: há ${matches.length} canais de ${platform} conectados. Defina ${env} para escolher um.`, { fatal: true });
    }
    return matches[0]!.id;
  }

  private async gql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await this.f(this.o.endpoint ?? ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.o.apiKey}` },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new PublishError(`Buffer: falha de rede (${errMsg(e)})`);
    }
    if (res.status === 429) {
      throw new PublishError("Buffer: limite de requisições atingido. A publicação será tentada depois.", {
        retryAfterSec: retryAfterSec(res),
        fatal: true,
      });
    }
    if (res.status === 401 || res.status === 403) {
      throw new PublishError(`Buffer recusou a chave de API (HTTP ${res.status}). Verifique BUFFER_API_KEY.`, { fatal: true });
    }
    const body = (await res.json().catch(() => undefined)) as GqlEnvelope<T> | undefined;
    if (!res.ok) throw new PublishError(`Buffer respondeu HTTP ${res.status}`);
    if (body?.errors?.length) throw new PublishError(`Buffer: ${body.errors.map((e) => e.message).join("; ")}`);
    if (!body?.data) throw new PublishError("Buffer: resposta vazia");
    return body.data;
  }
}

const REJECT_TERM = /\b(?:invalid|unsupported|not supported|n[aã]o suportad[oa]|too large|exceeds? the (?:size|limit))\b/i;
const MEDIA_TERM = /\b(?:document|pdf|image|imagem|v[ií]deo|video|thumbnail|attachment|anexo)\b/i;
const TRANSIENT_TERM = /\b(?:unavailable|temporary|temporar\w*|try again|retry|tente novamente|rate limit|internal|unexpected|unknown|timeout|timed out|failed|error|processing|unable)\b/i;

/**
 * Recusa explícita de formato/conteúdo, na mesma frase curta: termo de recusa, mídia a até 40
 * caracteres dele e nenhum termo transitório ou interno. Na dúvida, falso: o post pode ter sido criado.
 */
function looksLikeInputRejection(message: string): boolean {
  if (TRANSIENT_TERM.test(message)) return false;
  const m = REJECT_TERM.exec(message);
  if (!m) return false;
  const from = Math.max(0, m.index - 40);
  const to = Math.min(message.length, m.index + m[0].length + 40);
  return MEDIA_TERM.test(message.slice(from, to));
}

function retryAfterSec(res: Response): number {
  const raw = Number(res.headers.get("retry-after"));
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RETRY_AFTER_SEC;
}

/** Per-platform metadata, as in perfil-noticias (instagram, tiktok) and linkedin-curador (first comment). */
function metadataFor(platform: string, kind: PreparedMedia["type"] | undefined, firstComment?: string): Record<string, unknown> | undefined {
  if (platform === "linkedin") return firstComment ? { linkedin: { firstComment } } : undefined;
  if (platform === "instagram") return { instagram: { type: kind === "video" ? "reel" : "post", shouldShareToFeed: true } };
  if (platform === "tiktok") return { tiktok: { isAiGenerated: false } };
  return undefined;
}

/**
 * Channel ids from env: BUFFER_CHANNEL_<PLATFORM>, or the envvar named by destination.channelEnv.
 * Unset or empty variables are left out, so those platforms fall back to discovery.
 */
export function channelsFromEnv(
  env: NodeJS.ProcessEnv,
  platforms: readonly (string | Pick<Destination, "platform" | "channelEnv">)[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of platforms) {
    const platform = typeof p === "string" ? p : p.platform;
    const name = (typeof p === "string" ? undefined : p.channelEnv) || channelEnvName(platform);
    const value = env[name]?.trim();
    if (value) out[platform] = value;
  }
  return out;
}

/** Normaliza o status do Buffer: só sai da fila em published/error/deleted; o resto segue pending. */
export function normalizeBufferStatus(raw: string): "published" | "error" | "deleted" | "pending" {
  const s = raw.trim().toLowerCase();
  if (["sent", "published", "posted", "shared", "complete", "completed", "succeeded"].includes(s)) return "published";
  if (["error", "failed", "failure", "bounced"].includes(s)) return "error";
  if (["deleted", "removed", "not_found", "notfound"].includes(s)) return "deleted";
  return "pending";
}

export interface BufferFromEnvOptions {
  fetch?: typeof fetch;
  endpoint?: string;
  recordUpload?: (upload: MediaUpload) => void;
}

/** Returns undefined when BUFFER_API_KEY is empty (the manual flow stays in charge). Only buffer destinations are considered. */
export function createBufferFromEnv(
  env: NodeJS.ProcessEnv,
  destinations: readonly Destination[],
  mediaHost?: MediaHost,
  opts: BufferFromEnvOptions = {},
): BufferPublisher | undefined {
  const apiKey = env.BUFFER_API_KEY?.trim();
  if (!apiKey) return undefined;
  const buffered = destinations.filter((d) => d.publisher === "buffer");
  return new BufferPublisher({ apiKey, channels: channelsFromEnv(env, buffered), mediaHost, fetch: opts.fetch, endpoint: opts.endpoint, recordUpload: opts.recordUpload });
}
