import { describe, expect, it } from "vitest";
import { App, StaticPromptProvider, type PautaSourceEvidence } from "../src/index.js";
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

  it("assunto vazio é recusado", async () => {
    const t = setup();
    const r = await appWith(t, new FakeLlm(), async () => sources(3)).addPauta("   ");
    expect(r.error).toContain("/pauta <assunto>");
  });
});
