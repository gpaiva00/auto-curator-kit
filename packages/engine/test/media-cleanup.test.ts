import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Draft, Item, PreparedMedia, PrepareContext, Preparer } from "@auto-curator/contracts";
import { StaticPromptProvider, Store, prepareOne } from "../src/index.js";
import { FakeLlm, fixedClock, makeBundle, okDraft } from "../src/testing.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };

class FixedPreparer implements Preparer {
  readonly strategy = "none" as const;
  constructor(private readonly out: { name: string; type: PreparedMedia["type"] }[] | Error) {}
  async prepare(_item: Item, _draft: Draft, ctx: PrepareContext): Promise<PreparedMedia[]> {
    if (this.out instanceof Error) throw this.out;
    return this.out.map(({ name, type }) => {
      const localPath = join(ctx.outDir, name);
      writeFileSync(localPath, "novo");
      return { type, localPath, thirdParty: false } as PreparedMedia;
    });
  }
}

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "media-clean-"));
  const store = new Store({ path: ":memory:", clock: fixedClock() });
  return { dataDir, store };
}

/** Cria o item, a pasta data/media/<id> e os arquivos antigos indicados. */
function addItem(store: Store, dataDir: string, nomes: string[], key: string): { item: Item; dir: string } {
  const item = store.insertRaw({ dedupeKey: key, origin: "manual", source: "teste", text: "item" }, { status: "curated" })!;
  store.setDraft(item.id, okDraft() as unknown as Draft);
  const dir = join(dataDir, "media", item.id);
  mkdirSync(dir, { recursive: true });
  const prepared = nomes.map((nome) => {
    const localPath = join(dir, nome);
    writeFileSync(localPath, "antigo");
    return { type: "image" as const, localPath, thirdParty: false };
  });
  store.setPrepared(item.id, prepared);
  return { item: store.get(item.id)!, dir };
}

function deps(dataDir: string, store: Store, preparer: Preparer) {
  return {
    bundle: makeBundle(dataDir),
    store,
    llm: new FakeLlm(),
    prompts: new StaticPromptProvider(),
    preparer,
    clock: fixedClock(),
    logger: silent,
    env: {},
    isPaused: () => false,
  };
}

describe("limpeza de mídia antiga do item", () => {
  it("remove o resto antigo depois que o item aponta para a mídia nova", async () => {
    const { dataDir, store } = setup();
    const { item, dir } = addItem(store, dataDir, ["old.png"], "t:1");
    const d = deps(dataDir, store, new FixedPreparer([{ name: "novo.png", type: "image" }]));
    const out = await prepareOne(d, item);
    expect(existsSync(join(dir, "old.png"))).toBe(false);
    expect(existsSync(join(dir, "novo.png"))).toBe(true);
    expect(out.prepared[0]!.localPath).toBe(join(dir, "novo.png"));
  });

  it("falha do download mantém a mídia antiga", async () => {
    const { dataDir, store } = setup();
    const { item, dir } = addItem(store, dataDir, ["old.png"], "t:2");
    const d = deps(dataDir, store, new FixedPreparer(new Error("download falhou")));
    await expect(prepareOne(d, item)).rejects.toThrow("download falhou");
    expect(existsSync(join(dir, "old.png"))).toBe(true);
  });

  it("arquivo referenciado por outro item nunca sai", async () => {
    const { dataDir, store } = setup();
    const a = addItem(store, dataDir, ["old.png"], "t:3");
    const b = addItem(store, dataDir, ["outro.png"], "t:4");
    store.setPrepared(b.item.id, [{ type: "image", localPath: join(a.dir, "old.png"), thirdParty: false }]);

    const d = deps(dataDir, store, new FixedPreparer([{ name: "novo.png", type: "image" }]));
    await prepareOne(d, a.item);
    expect(existsSync(join(a.dir, "old.png"))).toBe(true);
  });

  it("caminho fora de data/media/<item> não sai, nem por symlink", async () => {
    const { dataDir, store } = setup();
    const { item, dir } = addItem(store, dataDir, ["old.png"], "t:5");
    const fora = join(dataDir, "fora.txt");
    writeFileSync(fora, "externo");
    const link = join(dir, "link.png");
    symlinkSync(fora, link);

    const d = deps(dataDir, store, new FixedPreparer([{ name: "novo.png", type: "image" }]));
    await prepareOne(d, item);
    expect(existsSync(fora)).toBe(true);
    expect(existsSync(link)).toBe(true);
    expect(existsSync(join(dir, "old.png"))).toBe(false);
  });

  it("arquivo que não é mídia fica intacto na pasta do item", async () => {
    const { dataDir, store } = setup();
    const { item, dir } = addItem(store, dataDir, ["old.png"], "t:7");
    const json = join(dir, "meta.json");
    writeFileSync(json, "{}");
    const d = deps(dataDir, store, new FixedPreparer([{ name: "novo.png", type: "image" }]));
    await prepareOne(d, item);
    expect(existsSync(json)).toBe(true);
    expect(existsSync(join(dir, "old.png"))).toBe(false);
  });

  it("preparo vazio sem erro não apaga a mídia antiga", async () => {
    const { dataDir, store } = setup();
    const { item, dir } = addItem(store, dataDir, ["old.png"], "t:8");
    const d = deps(dataDir, store, new FixedPreparer([]));
    const out = await prepareOne(d, item);
    expect(out.prepared).toEqual([]);
    expect(existsSync(join(dir, "old.png"))).toBe(true);
  });

  it("item que troca imagem por vídeo limpa os PNGs antigos", async () => {
    const { dataDir, store } = setup();
    const { item, dir } = addItem(store, dataDir, ["a.png", "b.png"], "t:6");
    const d = deps(dataDir, store, new FixedPreparer([{ name: "clip.mp4", type: "video" }]));
    await prepareOne(d, item);
    expect(existsSync(join(dir, "a.png"))).toBe(false);
    expect(existsSync(join(dir, "b.png"))).toBe(false);
    expect(existsSync(join(dir, "clip.mp4"))).toBe(true);
  });
});
