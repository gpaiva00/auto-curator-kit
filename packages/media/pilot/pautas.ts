/**
 * Três pautas do piloto de Reels. Origem: itens com status approved no banco do curador (linkedin-curador),
 * lidos em somente leitura. O texto da fonte é o que o curador guardou; a captura do post não foi feita
 * (exigiria navegador logado no X), então a mídia é um cartão em HTML com o dado da fonte.
 */
export interface PautaPiloto {
  id: string;
  autor: string;
  url: string;
  /** Texto da fonte como guardado no banco. Os trechos da checagem têm de existir aqui. */
  fonte: string;
  gancho: string;
  manchete: { texto: string; grifo: string };
  trechos: string[];
  rotuloMidia: string;
  midia: { itens: { rotulo?: string; texto: string; marca?: boolean }[] };
  legenda: string;
  /** Contribuição própria do Reel (política de originalidade). Vai na legenda como "O que este Reel acrescenta". */
  acrescenta: string;
}

export const PAUTAS: PautaPiloto[] = [
  {
    id: "reel-1-screen-relay",
    autor: "lahfir",
    url: "https://x.com/lahfir/status/2123260406424838357",
    fonte:
      "Introducing screen-relay Stream and control any desktop from your browser ➔ Up to 120 fps ➔ 1080p and higher ➔ Sends only what changed ➔ Adapts to your connection ➔ Agents drive it from a CLI, SDK or API ➔ Works on macOS, Windows & Linux npm i -g screen-relay",
    gancho: "NOVO",
    manchete: { texto: "Agente pode dirigir seu desktop pelo navegador", grifo: "dirigir seu desktop" },
    trechos: ["Stream and control any desktop from your browser", "Agents drive it from a CLI, SDK or API"],
    rotuloMidia: "Dado da fonte",
    midia: {
      itens: [
        { texto: "Até 120 fps", marca: true },
        { texto: "1080p ou mais", marca: true },
        { texto: "Envia só o que mudou na tela", marca: true },
        { texto: "Roda em macOS, Windows e Linux", marca: true },
        { texto: "Agentes dirigem por CLI, SDK ou API", marca: true },
      ],
    },
    legenda:
      "NOVO: o screen-relay transmite e controla um desktop pelo navegador, e um agente pode dirigir essa máquina por CLI, SDK ou API.\n\nO que segura a qualidade é enviar só o que mudou na tela.\n\nCrédito: publicação de @lahfir no X: https://x.com/lahfir/status/2123260406424838357",
    acrescenta:
      "Em linguagem simples: um programa de IA pode mexer no seu computador à distância, pelo navegador, como se alguém estivesse sentado na sua frente. A fonte lista recursos e não explica que risco existe em dar esse controle a um agente.",
  },
  {
    id: "reel-2-docker-agente",
    autor: "Docker",
    url: "https://x.com/Docker/status/2128882223390622121",
    fonte:
      "Two incidents in July showed what happens when a coding agent has more access than its task needs. One uploaded 5 GiB of a repository in the background. The other deleted a home directory. Docker Captains @hrittikhere and Saloni Narang on how to prove your guardrails actually",
    gancho: "CUIDADO",
    manchete: { texto: "Agente de código apagou um diretório home em julho", grifo: "apagou um diretório home" },
    trechos: ["a coding agent", "deleted a home directory", "Two incidents in July"],
    rotuloMidia: "Dado da fonte",
    midia: {
      itens: [
        { rotulo: "Caso 1 · julho", texto: "Subiu 5 GiB de um repositório em background" },
        { rotulo: "Caso 2 · julho", texto: "Apagou um diretório home" },
      ],
    },
    legenda:
      "CUIDADO: em julho, dois incidentes mostraram o que acontece quando um agente de código tem mais acesso do que a tarefa precisa.\n\nUm subiu 5 GiB de um repositório em background. O outro apagou um diretório home.\n\nRisco citado na fonte: \"The other deleted a home directory.\"\n\nCrédito: publicação da Docker no X: https://x.com/Docker/status/2128882223390622121",
    acrescenta:
      "Em linguagem simples: o agente tinha mais permissão do que precisava, e isso causou o estrago. Quem usa IA no computador deve dar só o acesso necessário para cada tarefa.",
  },
  {
    id: "reel-3-deepseek-chat",
    autor: "huangyun_122",
    url: "https://x.com/huangyun_122/status/2121894829596815502",
    fonte:
      "Something huge just happened, everyone!! DeepSeek has once again given the whole world an incredible gift. Just now, DeepSeek released an open-source library, deepseek-ai/chat-demo. 1/ No need to write a single line of code 2/ Built-in think-and-search: directly calls the official built-in deepseek_web_search. In deep thinking mode, it combines multi-step reasoning + web-wide search + source citations 3/ An all-purpose document/web grinder: drag in PDFs, Word docs, PPTs, and images for instant parsing 4/ Built-in voice interaction: includes real-time audio input on mobile + spoken answers 5/ Ultimate privacy protection and data freedom: all data is stored locally in IndexedDB",
    gancho: "SAIU",
    manchete: { texto: "DeepSeek libera chat open-source com busca na web", grifo: "busca na web" },
    trechos: ["DeepSeek released an open-source library", "web-wide search", "drag in PDFs, Word docs, PPTs, and images"],
    rotuloMidia: "Dado da fonte",
    midia: {
      itens: [
        { texto: "Busca na web com fontes citadas", marca: true },
        { texto: "Lê PDF, Word, PPT e imagens", marca: true },
        { texto: "Entrada e resposta por voz no celular", marca: true },
        { texto: "Dados guardados no navegador (IndexedDB)", marca: true },
      ],
    },
    legenda:
      "SAIU: a DeepSeek liberou uma biblioteca open-source de chat com busca na web, leitura de arquivos e voz.\n\nOs dados ficam guardados no próprio navegador.\n\nCrédito: publicação de @huangyun_122 no X: https://x.com/huangyun_122/status/2121894829596815502",
    acrescenta:
      "Em linguagem simples: código aberto quer dizer que qualquer pessoa pode ver, copiar e alterar o programa. O post fala em privacidade, mas não mostra como verificar isso.",
  },
];
