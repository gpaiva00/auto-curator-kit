import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { parseArticles, X_SNAPSHOT_SCRIPT } from "../src/x-feed.js";

/**
 * Carrega o X_SNAPSHOT_SCRIPT REAL e executa sobre HTML de amostra (dados fictícios).
 * Cobre o layout novo (2026-11, sem data-testid) e o antigo.
 * Este teste FALHA na main atual (script só lê o layout antigo) e PASSA com a correção.
 *
 * Não usa jsdom: um DOM mínimo (Element/querySelector/querySelectorAll) basta para o script.
 */

interface FakeEl {
  tagName: string;
  attrs: Record<string, string>;
  text: string;
  children: FakeEl[];
  parent: FakeEl | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  querySelector(sel: string): FakeEl | null;
  querySelectorAll(sel: string): FakeEl[];
  closest(sel: string): FakeEl | null;
  cloneNode(deep?: boolean): FakeEl;
  remove(): void;
  replaceWith(node: FakeEl): void;
  get innerText(): string;
  get textContent(): string;
}

const parseHtml = (html: string): FakeEl => {
  // Parser mínimo: só o necessário para os fixtures (tags, atributos, texto).
  const root: FakeEl = makeEl("body", {}, "", null);
  const stack: FakeEl[] = [root];
  const re = /<(\/?)([a-zA-Z][\w-]*)([^>]*)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[4] !== undefined) {
      const t = m[4].trim();
      if (t && stack.length) stack[stack.length - 1]!.text += t.replace(/&amp;/g, "&");
      continue;
    }
    const closing = m[1] === "/";
    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const tag = m[2]!.toLowerCase();
    if (tag === "!doctype" || tag === "html" || tag === "head" || tag === "body") continue;
    const attrs: Record<string, string> = {};
    const ar = /([:\w-]+)(?:\s*=\s*"([^"]*)")?/g;
    let am: RegExpExecArray | null;
    while ((am = ar.exec(m[3]!))) attrs[am[1]!] = am[2] ?? "";
    const selfClosing = /\/\s*$/.test(m[3]!) || ["img", "video", "br", "input"].includes(tag);
    const el = makeEl(tag, attrs, "", stack[stack.length - 1]!);
    stack[stack.length - 1]!.children.push(el);
    if (!selfClosing) stack.push(el);
  }
  return root;
};

function makeEl(tagName: string, attrs: Record<string, string>, text: string, parent: FakeEl | null): FakeEl {
  const el: FakeEl = {
    tagName,
    attrs,
    text,
    children: [],
    parent,
    getAttribute: (n) => attrs[n] ?? null,
    setAttribute: (n, v) => void (attrs[n] = v),
    closest: (sel) => {
      let cur: FakeEl | null = el;
      while (cur) {
        if (matches(cur, sel)) return cur;
        cur = cur.parent;
      }
      return null;
    },
    get innerText() {
      return (el.text + el.children.map((c) => c.innerText).join("")).trim();
    },
    get textContent() {
      return el.innerText;
    },
    querySelector: (sel) => el.querySelectorAll(sel)[0] ?? null,
    querySelectorAll: (sel) => {
      const out: FakeEl[] = [];
      const walk = (n: FakeEl) => {
        for (const c of n.children) {
          if (matches(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    cloneNode: (deep = false) => {
      const copy = makeEl(el.tagName, { ...el.attrs }, el.text, el.parent);
      if (deep) for (const c of el.children) {
        const child = c.cloneNode(true);
        child.parent = copy;
        copy.children.push(child);
      }
      return copy;
    },
    remove: () => {
      if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el);
    },
    replaceWith: (node) => {
      if (!el.parent) return;
      const i = el.parent.children.indexOf(el);
      if (i >= 0) el.parent.children[i] = node;
      node.parent = el.parent;
    },
  };
  return el;
}

/** Seletores usados pelo script: tag, [attr], [attr="v"], a[href*="..."], a[href^="..."], time, video, svg. */
function matches(el: FakeEl, sel: string): boolean {
  if (sel.includes(",")) return sel.split(",").some((s) => matches(el, s.trim()));
  if (sel === "time" || sel === "video") return el.tagName === sel;
  const m = /^([a-z]*)((?:\[[^\]]+\])*)$/.exec(sel);
  if (!m) return false;
  const [, tag, conditions] = m;
  if (tag && el.tagName !== tag) return false;
  const conds = conditions!.match(/\[([^\]]+)\]/g) ?? [];
  for (const c of conds) {
    const cond = c.slice(1, -1);
    const cm = /^([\w:-]+)(?:([\*^$]?)=(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?$/.exec(cond);
    if (!cm) return false;
    const [, attr, op, v1, v2, v3] = cm;
    const val = v1 ?? v2 ?? v3 ?? "";
    const actual = el.getAttribute(attr!);
    if (actual === null) return false;
    if (op === "*") { if (!actual.includes(val!)) return false; continue; }
    if (op === "^") { if (!actual.startsWith(val!)) return false; continue; }
    if (op === "$") { if (!actual.endsWith(val!)) return false; continue; }
    // Sem operador mas com valor = igualdade exata; sem valor = só presença do atributo
    if (val !== "" && actual !== val) return false;
  }
  return true;
}

const runScript = (html: string) => {
  const body = parseHtml(html);
  const context = vm.createContext({
    document: {
      querySelectorAll: (sel: string) => body.querySelectorAll(sel),
      body: { innerText: body.innerText },
      createTextNode: (t: string) => makeEl("#text", {}, t, null),
    },
    location: { href: "https://x.com/home" },
    BigInt, Date, Number, String, RegExp, Array,
  });
  return vm.runInContext(X_SNAPSHOT_SCRIPT, context) as {
    finalUrl: string;
    bodyTextStart: string;
    articles: Array<{
      href: string;
      userName: string;
      text: string;
      time: string;
      context: string;
      likes: string;
      replyingTo: boolean;
      promoted: boolean;
      images: string[];
      video: boolean;
    }>;
  };
};

/** Layout novo: article sem data-testid, autor em [data-post-avatar], link com tempo relativo, likes por aria-label. */
const NEW_LAYOUT = `<!DOCTYPE html><html><body>
  <article>
    <div data-post-avatar>
      <div dir="auto">Ana Fictícia</div>
      <a href="/anaficticia">@anaficticia</a>
    </div>
    <div dir="auto" lang="pt">
      <span>Post ficticio com mais de cento e vinte caracteres para passar no filtro de minChars do curador e chegar ao feed</span>
      <button>Mostrar mais</button>
    </div>
    <a href="/anaficticia/status/1898765432101234567">16h</a>
    <div data-engagement-action="like"><button aria-label="454 Likes. Like">454</button></div>
    <div data-engagement-action="reply"><button aria-label="12 Replies. Reply">12</button></div>
    <div data-engagement-action="retweet"><button aria-label="30 Reposts. Repost">30</button></div>
    <img src="https://pbs.twimg.com/media/FOTOCAPA?format=jpg&amp;name=small">
    <a href="/anaficticia/status/1898765432101234567/photo/1">foto</a>
  </article>
  <article>
    <div data-post-avatar>
      <div dir="auto">Bruno Fictício</div>
      <a href="/brunoficticio">@brunoficticio</a>
    </div>
    <div dir="auto" lang="pt">
      <span>Segundo post ficticio com texto suficientemente longo para ser considerado util pelo filtro do curador de noticias</span>
    </div>
    <a href="/brunoficticio/status/1898765432101234568">Nov 26</a>
    <div data-engagement-action="like"><span>4K</span></div>
    <video src="https://pbs.twimg.com/amplify_video_thumb/vid.mp4"></video>
    <a href="/brunoficticio/status/1898765432101234568/analytics">analytics</a>
  </article>
</body></html>`;

/** Layout antigo: article[data-testid="tweet"], time, data-testid. */
const OLD_LAYOUT = `<!DOCTYPE html><html><body>
  <article data-testid="tweet">
    <div data-testid="User-Name">Carla Fictícia @carlaficticia</div>
    <div data-testid="tweetText">Post antigo ficticio com texto bem longo para passar no filtro e ser considerado util pelo curador</div>
    <a href="/carlaficticia/status/111"><time datetime="2026-11-13T10:00:00.000Z">13 de nov</time></a>
    <div data-testid="socialContext"></div>
    <div data-testid="like">1,2 mil</div>
    <img data-testid="tweetPhoto" src="https://pbs.twimg.com/media/ANTIGO?format=jpg&amp;name=small">
  </article>
</body></html>`;

/** Texto rico: vários spans, link, menção, hashtag e emoji como img[alt], mais botão "mostrar mais". */
const RICH_TEXT_LAYOUT = `<!DOCTYPE html><html><body>
  <article>
    <div data-post-avatar>
      <div dir="auto">Diana Fictícia</div>
      <a href="/dianaficticia">@dianaficticia</a>
    </div>
    <div dir="auto" lang="pt">
      <span>Abertura da notícia fictícia que continua </span>
      <a href="https://t.co/exemplo">https://t.co/exemplo</a>
      <span> com menção </span>
      <a href="/amigo">@amigo</a>
      <span> e hashtag </span>
      <a href="/hashtag/noticias">#Noticias</a>
      <span> mais um pedaço longo que o leitor precisa ver inteiro </span>
      <img alt="🎉" src="https://pbs.twimg.com/media/emoji.png">
      <span> e o fim do texto </span>
      <button>Mostrar mais</button>
    </div>
    <a href="/dianaficticia/status/1898765432101234569">2h</a>
    <div data-engagement-action="like"><button aria-label="99 Likes. Like">99</button></div>
  </article>
</body></html>`;

describe("X_SNAPSHOT_SCRIPT sobre HTML de amostra (script real)", () => {
  it("texto completo: lê todos os spans, link, menção, hashtag e emoji; exclui 'mostrar mais'", () => {
    const snap = runScript(RICH_TEXT_LAYOUT);
    expect(snap.articles).toHaveLength(1);
    const text = snap.articles[0]!.text;
    expect(text).toMatch(/Abertura da notícia fictícia/);
    expect(text).toMatch(/https:\/\/t\.co\/exemplo/);
    expect(text).toMatch(/@amigo/);
    expect(text).toMatch(/#Noticias/);
    expect(text).toMatch(/🎉/);
    expect(text).toMatch(/e o fim do texto/);
    expect(text).not.toMatch(/Mostrar mais/i);
  });

  it("layout novo: lê article sem data-testid, autor, link, texto, curtidas e mídia", () => {
    const snap = runScript(NEW_LAYOUT);
    expect(snap.articles).toHaveLength(2);
    expect(snap.articles[0]!.userName).toContain("@anaficticia");
    expect(snap.articles[0]!.text).toMatch(/Post ficticio/);
    expect(snap.articles[0]!.href).toBe("/anaficticia/status/1898765432101234567");
    expect(snap.articles[0]!.likes).toBe("454 Likes. Like");
    expect(snap.articles[0]!.images[0]).toMatch(/pbs\.twimg\.com\/media\/FOTOCAPA/);
    expect(snap.articles[1]!.likes).toBe("4K");
    expect(snap.articles[1]!.video).toBe(true);
    // data derivada do snowflake, não de <time>
    expect(snap.articles[0]!.time).toMatch(/^20\d\d-/);
  });

  it("layout novo: ignora links /photo/N e /analytics na escolha do link do post", () => {
    const snap = runScript(NEW_LAYOUT);
    for (const a of snap.articles) expect(a.href).toMatch(/\/status\/\d+$/);
  });

  it("layout antigo continua compatível", () => {
    const snap = runScript(OLD_LAYOUT);
    expect(snap.articles).toHaveLength(1);
    expect(snap.articles[0]!.href).toBe("/carlaficticia/status/111");
    expect(snap.articles[0]!.time).toBe("2026-11-13T10:00:00.000Z");
    expect(snap.articles[0]!.likes).toBe("1,2 mil");
    expect(snap.articles[0]!.images[0]).toMatch(/pbs\.twimg\.com\/media\/ANTIGO/);
  });

  it("parseArticles transforma o snapshot novo em posts (id, autor, data do snowflake, likes)", () => {
    const posts = parseArticles(runScript(NEW_LAYOUT));
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({
      id: "1898765432101234567",
      author: "anaficticia",
      url: "https://x.com/anaficticia/status/1898765432101234567",
      likes: 454,
    });
    expect(posts[0]!.postedAt).toMatch(/^20\d\d-/);
    expect(posts[1]!.likes).toBe(4000);
  });
});
