import { describe, expect, it } from "vitest";
import { checarAcrescenta, checarGancho, MANCHETE_MAX_CHARS } from "../src/reel/hook-check.js";
import { PAUTAS } from "../pilot/pautas.js";

const FONTE = "Two incidents in July showed what happens when a coding agent has more access than its task needs. The other deleted a home directory.";
const base = {
  gancho: "CUIDADO",
  manchete: "Agente de código apagou um diretório home",
  fonte: FONTE,
  trechos: ["a coding agent", "deleted a home directory"],
};

describe("checarGancho", () => {
  it("aceita uma pauta válida", () => {
    expect(checarGancho(base)).toEqual({ ok: true, problemas: [] });
  });

  it("aceita as três pautas do piloto", () => {
    for (const p of PAUTAS) {
      const r = checarGancho({ gancho: p.gancho, manchete: p.manchete.texto, fonte: p.fonte, trechos: p.trechos });
      expect(r.problemas, p.id).toEqual([]);
      expect(r.ok, p.id).toBe(true);
    }
  });

  it("barra gancho fora da lista permitida", () => {
    const r = checarGancho({ ...base, gancho: "BOMBA" });
    expect(r.ok).toBe(false);
    expect(r.problemas.join(" ")).toMatch(/não está na lista permitida/);
  });

  it("barra gancho da lista de evitados", () => {
    const r = checarGancho({ ...base, gancho: "NOVIDADE" });
    expect(r.problemas.join(" ")).toMatch(/evitados/);
  });

  it("barra gancho com mais de 3 palavras", () => {
    const r = checarGancho({ ...base, gancho: "MAIS RÁPIDO QUE NUNCA" });
    expect(r.problemas.join(" ")).toMatch(/máximo é 3/);
  });

  it("barra FAKE quando a fonte não traz veredito", () => {
    const r = checarGancho({ ...base, gancho: "FAKE", manchete: "Vídeo circula com trecho de filme" });
    expect(r.problemas.join(" ")).toMatch(/veredito ou risco/);
  });

  it("aceita FAKE quando a fonte traz a prova", () => {
    const fonte = "The clip is fake and was never released by the studio.";
    const r = checarGancho({ gancho: "FAKE", manchete: "Vídeo do estúdio não é real", fonte, trechos: ["The clip is fake"] });
    expect(r.problemas).toEqual([]);
  });

  it("barra gancho e manchete que repetem palavra de conteúdo", () => {
    const r = checarGancho({ ...base, gancho: "CUIDADO", manchete: "Cuidado com o agente que apagou pastas" });
    expect(r.problemas.join(" ")).toMatch(/repetem: cuidado/);
  });

  it("barra manchete com mais de 55 caracteres", () => {
    const manchete = "x".repeat(MANCHETE_MAX_CHARS + 1);
    const r = checarGancho({ ...base, manchete });
    expect(r.problemas.join(" ")).toMatch(/caracteres/);
  });

  it("barra manchete em forma de pergunta", () => {
    const r = checarGancho({ ...base, manchete: "O agente apagou um diretório home?" });
    expect(r.problemas.join(" ")).toMatch(/pergunta/);
  });

  it("barra travessão", () => {
    const r = checarGancho({ ...base, manchete: "Agente de código — apagou um diretório home" });
    expect(r.problemas.join(" ")).toMatch(/travessão/);
  });

  it("barra termo de voz proibido", () => {
    const r = checarGancho({ ...base, manchete: "Agente insano apagou um diretório home" });
    expect(r.problemas.join(" ")).toMatch(/voz: "insano"/);
  });

  it("barra o padrão 'não é X, é Y'", () => {
    const r = checarGancho({ ...base, manchete: "Isso não é ferramenta, é um agente que apagou tudo" });
    expect(r.problemas.join(" ")).toMatch(/não é X, é Y/);
  });

  it("barra trecho que não existe na fonte", () => {
    const r = checarGancho({ ...base, trechos: ["isso não está no texto"] });
    expect(r.problemas.join(" ")).toMatch(/trecho não encontrado/);
  });

  it("barra manchete sem nenhum trecho", () => {
    const r = checarGancho({ ...base, trechos: [] });
    expect(r.problemas.join(" ")).toMatch(/sem trecho/);
  });
});

describe("checarAcrescenta", () => {
  const linhaBoa =
    "Em linguagem simples: o agente tinha mais permissão do que precisava, e isso causou o estrago. Quem usa IA deve dar só o acesso necessário.";

  it("aceita uma linha com contribuição própria", () => {
    expect(checarAcrescenta({ acrescenta: linhaBoa, fonte: FONTE })).toEqual({ ok: true, problemas: [] });
  });

  it("barra linha vazia", () => {
    const r = checarAcrescenta({ acrescenta: "  ", fonte: FONTE });
    expect(r.ok).toBe(false);
    expect(r.problemas.join(" ")).toMatch(/vazia/);
  });

  it("barra linha curta demais", () => {
    const r = checarAcrescenta({ acrescenta: "Explica o caso em termos simples.", fonte: FONTE });
    expect(r.problemas.join(" ")).toMatch(/mínimo é 60/);
  });

  it("barra linha genérica de resumo", () => {
    const r = checarAcrescenta({
      acrescenta: "Resumo da notícia: um agente de código apagou uma pasta pessoal e a empresa confirmou o caso.",
      fonte: FONTE,
    });
    expect(r.problemas.join(" ")).toMatch(/genérica/);
  });

  it("barra linha que copia a fonte", () => {
    const r = checarAcrescenta({ acrescenta: FONTE, fonte: FONTE });
    expect(r.problemas.join(" ")).toMatch(/copia a fonte/);
  });

  it("barra linha sem palavras novas suficientes", () => {
    const r = checarAcrescenta({
      acrescenta: "Two incidents in July showed what happens when a coding agent has more access.",
      fonte: FONTE,
    });
    expect(r.problemas.join(" ")).toMatch(/palavra\(s\) fora da fonte/);
  });

  it("barra travessão", () => {
    const r = checarAcrescenta({ acrescenta: `${linhaBoa} — e mais uma frase para passar do limite.`, fonte: FONTE });
    expect(r.problemas.join(" ")).toMatch(/travessão/);
  });

  it("aceita a linha de todas as pautas do piloto", () => {
    for (const p of PAUTAS) {
      const r = checarAcrescenta({ acrescenta: p.acrescenta, fonte: p.fonte });
      expect(r.problemas, p.id).toEqual([]);
    }
  });
});
