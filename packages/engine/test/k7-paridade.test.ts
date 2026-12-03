import { describe, expect, it } from "vitest";
import type { RawItem, SourceContext } from "@auto-curator/contracts";
import { FakeSource } from "../src/testing.js";
import { setup } from "./helpers.js";

const feed = (id: string, over: Partial<RawItem> = {}): RawItem => ({
  dedupeKey: `feed:${id}`,
  origin: "feed",
  source: "fake",
  author: `Fonte ${id}`,
  title: `Assunto ${id}`,
  text: "Texto da fonte com detalhes suficientes para a triagem.",
  sourceUrl: `https://example.com/${id}`,
  engagement: { likes: 10 },
  media: [],
  extra: {},
  ...over,
});

const itens = (prefix: string, n: number): RawItem[] => Array.from({ length: n }, (_, i) => feed(`${prefix}${i}`));

/** Fonte que falha sob demanda e troca de itens entre varreduras. */
class FlakySource extends FakeSource {
  fail = false;
  constructor(name = "flaky") {
    super(name, []);
  }
  override async fetch(_ctx: SourceContext): Promise<RawItem[]> {
    this.fetchCount++;
    if (this.fail) throw new Error("fonte fora do ar");
    return this.items;
  }
}

describe("K7/L3 — firstScanTake", () => {
  it("a primeira varredura usa 15 e a segunda usa maxNewPerSource (5)", async () => {
    const src = new FakeSource("fake", itens("a", 20));
    const t = setup({ profile: { pipeline: { maxNewPerSource: 5, firstScanTake: 15 } }, sources: [src] });
    const r1 = await t.app.ingest();
    expect(r1.reports[0]).toMatchObject({ fetched: 20, inserted: 15, filtered: 5, duplicates: 0 });
    expect(t.store.count("new")).toBe(15);

    src.items = itens("b", 20);
    const r2 = await t.app.ingest();
    expect(r2.reports[0]).toMatchObject({ fetched: 20, inserted: 5, filtered: 15 });
    expect(t.store.count("new")).toBe(20);
    expect(t.store.kvGet("src:fake:scanned")).toBe("1");
  });

  it("falha de fonte não marca scanned: a próxima tentativa ainda é primeira varredura", async () => {
    const src = new FlakySource();
    src.fail = true;
    const t = setup({ profile: { pipeline: { maxNewPerSource: 5, firstScanTake: 15 } }, sources: [src] });
    await t.app.ingest();
    expect(src.fetchCount).toBe(1);
    expect(t.store.kvGet("src:flaky:scanned")).toBeUndefined();

    src.fail = false;
    src.items = itens("c", 10);
    const r = await t.app.ingest();
    expect(r.reports[0]).toMatchObject({ inserted: 10 });
    expect(t.store.kvGet("src:flaky:scanned")).toBe("1");
  });

  it("sucesso com 0 itens marca scanned", async () => {
    const src = new FlakySource();
    const t = setup({ profile: { pipeline: { maxNewPerSource: 5, firstScanTake: 15 } }, sources: [src] });
    const r1 = await t.app.ingest();
    expect(r1.reports[0]).toMatchObject({ fetched: 0, inserted: 0 });
    expect(t.store.kvGet("src:flaky:scanned")).toBe("1");

    src.items = itens("d", 10);
    const r2 = await t.app.ingest();
    expect(r2.reports[0]).toMatchObject({ inserted: 5, filtered: 5 });
  });

  it("sem firstScanTake usa maxNewPerSource na primeira varredura", async () => {
    const src = new FakeSource("fake", itens("e", 10));
    const t = setup({ profile: { pipeline: { maxNewPerSource: 3 } }, sources: [src] });
    const r = await t.app.ingest();
    expect(r.reports[0]).toMatchObject({ inserted: 3, filtered: 7 });
  });
});

describe("K7/L4 — skipReason do prefiltro", () => {
  it("item com skipReason vira skipped, conta em filtered e não entra em new", async () => {
    const normal = feed("ok");
    const ad = feed("ad", { skipReason: "x: anúncio" });
    const t = setup({ sources: [new FakeSource("x-feed", [normal, ad])] });

    const r = await t.app.ingest();
    expect(r.reports[0]).toMatchObject({ fetched: 2, inserted: 1, filtered: 1, duplicates: 0 });
    const skipped = t.store.list("skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.reason).toBe("prefiltro: x: anúncio");
    const fresh = t.store.list("new");
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!).toMatchObject({ title: "Assunto ok", text: normal.text, status: "new" });
  });

  it("segunda varredura não duplica o descartado", async () => {
    const normal = feed("ok");
    const ad = feed("ad", { skipReason: "x: anúncio" });
    const t = setup({ sources: [new FakeSource("x-feed", [normal, ad])] });
    await t.app.ingest();
    const r2 = await t.app.ingest();
    expect(r2.reports[0]).toMatchObject({ fetched: 2, inserted: 0, duplicates: 2 });
    expect(t.store.list("skipped")).toHaveLength(1);
    expect(t.store.list("new")).toHaveLength(1);
  });

  it("sem skipReason nada muda", async () => {
    const t = setup({ sources: [new FakeSource("fake", [feed("um"), feed("dois")])] });
    const r = await t.app.ingest();
    expect(r.reports[0]).toMatchObject({ fetched: 2, inserted: 2, filtered: 0 });
    expect(t.store.list("skipped")).toHaveLength(0);
    expect(t.store.list("new")).toHaveLength(2);
  });
});
