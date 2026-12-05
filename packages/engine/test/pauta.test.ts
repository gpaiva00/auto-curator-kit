import { describe, expect, it } from "vitest";
import { App, LlmOutputError, StaticPromptProvider, extractiveFacts, type PautaSourceEvidence } from "../src/index.js";
import { FakeLlm, fixedClock } from "../src/testing.js";
import { setup } from "./helpers.js";

const quote = "Trecho literal confirmado na fonte com mais de vinte caracteres.";
const sources = (n: number): PautaSourceEvidence[] =>
  Array.from({ length: n }, (_, i) => ({
    title: `Notícia ${i + 1}`,
    url: `https://site${i + 1}.com.br/noticia`,
    site: `site${i + 1}.com.br`,
    publishedAt: "2026-12-04T10:00:00.000Z",
    excerpt: quote,
    text: `Abertura da matéria. ${quote} Mais detalhes no corpo da reportagem para dar contexto suficiente.`,
  }));

function appWith(t: ReturnType<typeof setup>, llm: FakeLlm, pautaSources: (topic: string, now: Date) => Promise<PautaSourceEvidence[]>, research = true) {
  return new App({
    bundle: { ...t.bundle, profile: { ...t.bundle.profile, research: { ...t.bundle.profile.research, enabled: research } } },
    store: t.store,
    llm,
    prompts: new StaticPromptProvider(),
    sources: [],
    preparer: t.preparer,
    publishers: {},
    notifier: t.notifier,
    clock: t.clock,
    pautaSources,
  });
}

const dossier = (facts: { fact: string; quote: string; sourceUrl: string }[]) => ({ facts });

describe("/pauta: dossiê e item", () => {
  it("4 fontes boas criam item origin pauta com fatos citados, sem publicar", async () => {
    const t = setup();
    const srcs = sources(4);
    const llm = new FakeLlm({ curator: dossier([{ fact: "A banda anunciou a turnê", quote, sourceUrl: srcs[0]!.url }]) });
    const app = appWith(t, llm, async () => srcs);
    const r = await app.addPauta("Muse");
    expect(r.item).toBeDefined();
    expect(r.sources).toBe(4);
    const item = t.store.get(r.item!.id)!;
    expect(item.origin).toBe("pauta");
    expect(item.score).toBe(100);
    expect(item.extra).toMatchObject({ kind: "pauta", topic: "Muse", windowDays: 7, insufficient: false });
    expect((item.extra as { sources: unknown[] }).sources).toHaveLength(4);
    expect((item.extra as { facts: unknown[] }).facts).toHaveLength(1);
    expect((item.extra as { sources: { text?: string }[] }).sources[0]!.text).toBeUndefined();
    expect(t.store.publicationsOf(item.id)).toHaveLength(0);
  });

  it("fato sem citação literal ou com link desconhecido é descartado", async () => {
    const t = setup();
    const srcs = sources(2);
    const llm = new FakeLlm({
      curator: dossier([
        { fact: "Fato válido", quote, sourceUrl: srcs[0]!.url },
        { fact: "Sem citação", quote: "", sourceUrl: srcs[1]!.url },
        { fact: "Link desconhecido", quote, sourceUrl: "https://inventado.com/x" },
        { fact: "Citação inventada", quote: "Esta frase não existe em nenhuma fonte lida.", sourceUrl: srcs[1]!.url },
      ]),
    });
    const app = appWith(t, llm, async () => srcs);
    const r = await app.addPauta("Muse");
    const facts = (t.store.get(r.item!.id)!.extra as { facts: { fact: string }[] }).facts;
    expect(facts).toEqual([{ fact: "Fato válido", quote, sourceUrl: srcs[0]!.url }]);
  });

  it("retry estrito recupera JSON inválido na primeira tentativa", async () => {
    const t = setup();
    const srcs = sources(2);
    const llm = new FakeLlm({ curator: [new LlmOutputError("JSON quebrado", "{"), dossier([{ fact: "Fato do retry", quote, sourceUrl: srcs[0]!.url }])] });
    const r = await appWith(t, llm, async () => srcs).addPauta("Muse");
    expect(r.item).toBeDefined();
    expect(r.degraded).toBeUndefined();
    expect(llm.calls).toHaveLength(2);
    expect((t.store.get(r.item!.id)!.extra as { degraded: boolean }).degraded).toBe(false);
  });

  it("plano B extrativo com 2 fontes marca degraded e usa frases literais", async () => {
    const t = setup();
    const srcs = sources(2);
    const llm = new FakeLlm({ curator: [new LlmOutputError("truncado", "{"), new LlmOutputError("truncado de novo", "{")] });
    const r = await appWith(t, llm, async () => srcs).addPauta("Muse");
    expect(r.item).toBeDefined();
    expect(r.degraded).toBe(true);
    const extra = t.store.get(r.item!.id)!.extra as { degraded: boolean; facts: { quote: string; sourceUrl: string }[] };
    expect(extra.degraded).toBe(true);
    expect(extra.facts.length).toBeGreaterThanOrEqual(2);
    for (const f of extra.facts) expect(srcs.some((s) => s.text.includes(f.quote))).toBe(true);
  });

  it("plano B com 1 fonte produz 1 fato, mas o comando ainda recusa criar item", async () => {
    expect(extractiveFacts(sources(1))).toHaveLength(2);
    const t = setup();
    const r = await appWith(t, new FakeLlm({ curator: [new LlmOutputError("x", "{"), new LlmOutputError("y", "{")] }), async () => sources(1)).addPauta("Muse");
    expect(r.code).toBe("few_sources");
    expect(t.store.count("new")).toBe(0);
  });

  it("citação com aspas internas e quebra de linha continua válida quando literal", async () => {
    const t = setup();
    const citacao = 'Ele disse: "vamos!"\nAgora é oficial e todos confirmaram.';
    const srcs = [{ ...sources(2)[0]!, text: `Abertura. ${citacao} Fim da matéria.` }, sources(2)[1]!];
    const llm = new FakeLlm({ curator: dossier([{ fact: "A declaração", quote: citacao, sourceUrl: srcs[0]!.url }]) });
    const r = await appWith(t, llm, async () => srcs).addPauta("Muse");
    const facts = (t.store.get(r.item!.id)!.extra as { facts: { quote: string }[] }).facts;
    expect(facts).toHaveLength(1);
    expect(facts[0]!.quote).toBe(citacao);
  });

  it("menos de 2 fontes com trecho útil não cria item", async () => {
    const t = setup();
    const llm = new FakeLlm({ curator: dossier([]) });
    const r = await appWith(t, llm, async () => sources(1)).addPauta("Muse");
    expect(r.item).toBeUndefined();
    expect(r.code).toBe("few_sources");
    expect(r.sources).toBe(1);
    expect(t.store.count("new")).toBe(0);
  });

  it("zero fontes também não cria item e pede link ou assunto melhor", async () => {
    const t = setup();
    const r = await appWith(t, new FakeLlm({ curator: dossier([]) }), async () => []).addPauta("Muse");
    expect(r.code).toBe("few_sources");
    expect(r.error).toContain("link de referência");
    expect(t.store.count("new")).toBe(0);
  });

  it("dossiê vazio cria item insufficient", async () => {
    const t = setup();
    const r = await appWith(t, new FakeLlm({ curator: dossier([]) }), async () => sources(3)).addPauta("Muse");
    expect(r.item).toBeDefined();
    expect((t.store.get(r.item!.id)!.extra as { insufficient: boolean }).insufficient).toBe(true);
  });

  it("research desligado não chama a coleta", async () => {
    const t = setup();
    let called = false;
    const app = appWith(t, new FakeLlm(), async () => {
      called = true;
      return sources(3);
    }, false);
    const r = await app.addPauta("Muse");
    expect(r.code).toBe("disabled");
    expect(called).toBe(false);
  });

  it("falha da coleta não expõe detalhe técnico cru", async () => {
    const t = setup();
    const app = appWith(t, new FakeLlm(), async () => {
      throw new Error("ECONNRESET stack trace secreto");
    });
    const r = await app.addPauta("Muse");
    expect(r.code).toBe("other");
    expect(r.error).toBe("Não consegui ler as fontes agora.");
    expect(r.error).not.toContain("ECONNRESET");
  });

  it("assunto vazio é recusado", async () => {
    const t = setup();
    const r = await appWith(t, new FakeLlm(), async () => sources(3)).addPauta("   ");
    expect(r.error).toContain("/pauta <assunto>");
  });
});
