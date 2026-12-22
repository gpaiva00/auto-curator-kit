/**
 * Checagem do gancho e da manchete de um Reel, antes da prévia. Regras do piloto (reels-ideias-de-fluxo-v2, seção 4).
 * Puro: sem IA e sem rede. Confere o que dá para conferir de forma determinística:
 * lista de ganchos, verbo de julgamento sem fonte, repetição entre gancho e manchete, tamanho, voz e trecho da fonte.
 */

/** Ganchos da lista permitida (1 a 3 palavras, caixa alta). */
export const GANCHOS_PERMITIDOS = [
  "NOVO", "SAIU", "LIBERADO", "EM TESTE", "CONFIRMADO", "NÃO CONFIRMADO", "FAKE",
  "GRÁTIS", "MAIS RÁPIDO", "3X MAIS RÁPIDO", "QUALQUER VÍDEO", "CUIDADO", "ATENÇÃO",
];

/** Ganchos que o tom equilibrado proíbe, mesmo quando cabem no tamanho. */
export const GANCHOS_EVITADOS = [
  "ESTAMOS TODOS FERRADOS", "PREOCUPANTE", "ASSUSTADOR", "CHOCANTE", "ABSURDO", "VAI ACABAR COM TUDO", "FIM DE",
  "INSANO", "REVOLUCIONÁRIO", "IMPRESSIONANTE", "GAME CHANGER", "ISSO MUDA TUDO", "NINGUÉM ESPERAVA",
  "NOTÍCIA", "IA", "NOVIDADE", "VEJA", "ATUALIZAÇÃO",
];

/** Ganchos de veredito ou risco: a fonte precisa dizer isso. Regex sobre o texto da fonte normalizado. */
const PROVA_NA_FONTE: Record<string, RegExp> = {
  FAKE: /\b(falsa|falso|fake|hoax|falsificad)/,
  CONFIRMADO: /\b(confirm|verified|officially)/,
  "NÃO CONFIRMADO": /\b(nao confirm|nao foi confirm|unconfirmed|not confirmed|nao ha confirm)/,
  CUIDADO: /\b(golpe|falha|vazament|apag|risco|incidente|bug|vulnerab|leak|delet|scam|risk|incident|breach)/,
  ATENÇÃO: /\b(golpe|falha|vazament|apag|risco|incidente|bug|vulnerab|leak|delet|scam|risk|incident|breach)/,
};

/** Frases e palavras que a checagem de voz barra (sem acento e em minúsculas). */
const VOZ_PROIBIDA = ["revolucionario", "insano", "game changer", "isso muda tudo", "na pratica"];

const STOPWORDS = new Set([
  "a", "o", "as", "os", "um", "uma", "de", "do", "da", "dos", "das", "e", "em", "no", "na", "nos", "nas",
  "para", "pra", "com", "por", "que", "se", "ao", "aos", "pelo", "pela", "seu", "sua", "é", "eh", "ha",
]);

export const MANCHETE_MAX_CHARS = 55;

export interface ChecagemGanchoInput {
  /** Gancho em caixa alta, 1 a 3 palavras. */
  gancho: string;
  /** Manchete final, em uma ou mais linhas. */
  manchete: string;
  /** Texto da fonte, como veio da publicação. */
  fonte: string;
  /** Trechos literais da fonte que sustentam a manchete (um ou mais). */
  trechos: string[];
}

export interface ResultadoChecagem {
  ok: boolean;
  problemas: string[];
}

/** Minúsculas, sem acento, espaço único. Usado em toda comparação. */
export function normalizar(texto: string): string {
  return texto
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function palavrasDeConteudo(texto: string): string[] {
  return normalizar(texto)
    .split(/[^a-z0-9]+/)
    .filter((p) => p.length >= 3 && !STOPWORDS.has(p));
}

export function checarGancho(input: ChecagemGanchoInput): ResultadoChecagem {
  const problemas: string[] = [];
  const gancho = input.gancho.trim();
  const manchete = input.manchete.trim();
  const fonte = normalizar(input.fonte);

  // 1. Gancho: 1 a 3 palavras, na lista permitida, sem ser um dos evitados.
  const palavrasGancho = gancho.split(/\s+/).length;
  if (palavrasGancho < 1 || palavrasGancho > 3) problemas.push(`gancho "${gancho}" tem ${palavrasGancho} palavras; o máximo é 3`);
  if (GANCHOS_EVITADOS.includes(gancho)) problemas.push(`gancho "${gancho}" está na lista de evitados`);
  else if (!GANCHOS_PERMITIDOS.includes(gancho)) problemas.push(`gancho "${gancho}" não está na lista permitida`);

  // 2. Veredito ou risco no gancho: a fonte precisa dizer isso.
  const prova = PROVA_NA_FONTE[gancho];
  if (prova && !prova.test(fonte)) problemas.push(`gancho "${gancho}" pede veredito ou risco que a fonte não traz`);

  // 3. Gancho e manchete não repetem: nenhuma palavra de conteúdo do gancho aparece na manchete.
  const repetidas = palavrasDeConteudo(gancho).filter((p) => palavrasDeConteudo(manchete).includes(p));
  if (repetidas.length > 0) problemas.push(`gancho e manchete repetem: ${repetidas.join(", ")}`);

  // 4. Manchete: até 55 caracteres e não é só pergunta.
  if (manchete.length > MANCHETE_MAX_CHARS) problemas.push(`manchete tem ${manchete.length} caracteres; o máximo é ${MANCHETE_MAX_CHARS}`);
  if (manchete.endsWith("?")) problemas.push("manchete é pergunta");

  // 5. Voz: travessão, expressões proibidas e o padrão "não é X, é Y".
  if (/[—–]/.test(manchete) || /[—–]/.test(gancho)) problemas.push("travessão no texto");
  const mancheteNorm = normalizar(manchete);
  for (const termo of VOZ_PROIBIDA) if (mancheteNorm.includes(termo)) problemas.push(`voz: "${termo}" é proibido`);
  if (/\bnao e\b[^,.;]{1,60},\s*e\b/.test(mancheteNorm)) problemas.push('voz: padrão "não é X, é Y"');

  // 6. Trecho da fonte: cada trecho precisa existir literalmente na fonte, e deve haver ao menos um.
  if (input.trechos.length === 0) problemas.push("manchete sem trecho da fonte");
  for (const trecho of input.trechos) {
    if (!fonte.includes(normalizar(trecho))) problemas.push(`trecho não encontrado na fonte: "${trecho}"`);
  }

  return { ok: problemas.length === 0, problemas };
}

/** Frases que tornam a linha "O que este Reel acrescenta" genérica (resumo da fonte, chamada vazia). */
const ACRESCENTA_GENERICA = [/resumo/, /noticia/, /confira/, /\bveja\b/, /saiba mais/, /novidade/, /^nao ha/];

export interface ChecagemAcrescentaInput {
  /** Linha "O que este Reel acrescenta", escrita pela pauta. */
  acrescenta: string;
  /** Texto da fonte, como veio da publicação. */
  fonte: string;
}

/**
 * Checa a contribuição própria do Reel (política de originalidade, reels-ideias-de-fluxo-v2 seção D).
 * Heurística: exige texto com substância e palavras que a fonte não traz. Não prova que o Instagram aceita.
 */
export function checarAcrescenta(input: ChecagemAcrescentaInput): ResultadoChecagem {
  const problemas: string[] = [];
  const texto = input.acrescenta.trim();
  const fonte = normalizar(input.fonte);
  const norm = normalizar(texto);

  if (texto.length === 0) return { ok: false, problemas: ["linha 'O que este Reel acrescenta' está vazia"] };
  if (texto.length < 60) problemas.push(`linha 'O que este Reel acrescenta' tem ${texto.length} caracteres; o mínimo é 60`);
  if (/[—–]/.test(texto)) problemas.push("travessão na linha 'O que este Reel acrescenta'");
  for (const padrao of ACRESCENTA_GENERICA) {
    if (padrao.test(norm)) problemas.push(`linha 'O que este Reel acrescenta' é genérica (${padrao.source})`);
  }
  if (fonte.includes(norm)) problemas.push("linha 'O que este Reel acrescenta' copia a fonte");

  const novas = [...new Set(palavrasDeConteudo(texto).filter((p) => !fonte.includes(p)))];
  if (novas.length < 4) problemas.push(`linha 'O que este Reel acrescenta' traz só ${novas.length} palavra(s) fora da fonte; o mínimo é 4`);

  return { ok: problemas.length === 0, problemas };
}
