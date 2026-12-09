import { describe, expect, it } from "vitest";
import { validatePluginCommands, type PluginCommand } from "../src/index.js";

const cmd = (over: Partial<PluginCommand> = {}): PluginCommand => ({
  description: "comando do projeto",
  handler: async () => undefined,
  ...over,
});

describe("validatePluginCommands", () => {
  it("aceita ausência de plugins e nome livre", () => {
    expect(validatePluginCommands()).toEqual([]);
    expect(validatePluginCommands({ projeto: cmd({ aliases: ["proj"] }) })).toEqual([]);
  });

  it("mantém o override explícito de um comando do kit pelo nome", () => {
    expect(validatePluginCommands({ fila: cmd() })).toEqual([]);
  });

  it("barra nome de plugin que colide com um alias do kit", () => {
    const errors = validatePluginCommands({ scan: cmd() });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('o nome "scan" colide com o alias /scan do comando /ler');
  });

  it("barra alias de plugin que colide com um comando do kit", () => {
    const errors = validatePluginCommands({ projeto: cmd({ aliases: ["status"] }) });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('o alias "status" do comando "projeto" colide com o comando /status');
  });

  it("barra alias que colide com um alias do kit, sem capturar o dispatch", () => {
    const errors = validatePluginCommands({ projeto: cmd({ aliases: ["pendentes", "help"] }) });
    expect(errors.some((e) => e.includes('o alias "help" do comando "projeto" colide com o alias /help do comando /ajuda'))).toBe(true);
  });

  it("barra colisão entre plugins: alias contra nome e alias contra alias", () => {
    const errors = validatePluginCommands({
      alfa: cmd(),
      beta: cmd({ aliases: ["alfa"] }),
      gama: cmd({ aliases: ["b", "x"] }),
      delta: cmd({ aliases: ["x"] }),
    });
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('o alias "alfa" do comando "beta" colide com o nome "alfa"');
    expect(errors[1]).toContain('o alias "x" do comando "delta" colide com o alias "x" do comando "gama"');
  });

  it("barra nome e alias fora do formato do Telegram (maiúscula, hífen, vazio, 33 chars)", () => {
    const errors = validatePluginCommands({ "Meu-Comando": cmd(), ok: cmd({ aliases: ["com espaço", "a".repeat(33)] }) });
    expect(errors.filter((e) => e.includes("é inválido"))).toHaveLength(3);
  });

  it("aceita nome com dígito, que o Telegram aceita", () => {
    expect(validatePluginCommands({ v2: cmd({ aliases: ["v2_piloto"] }) })).toEqual([]);
  });

  it("barra callbackPrefix sem dois pontos e prefixo curto", () => {
    const semDoisPontos = validatePluginCommands({ projeto: cmd({ callbackPrefix: "marca" }) });
    expect(semDoisPontos).toHaveLength(1);
    expect(semDoisPontos[0]).toContain('o callbackPrefix "marca" do comando "projeto" é inválido');
    expect(semDoisPontos[0]).toContain("terminar em dois pontos");

    const curto = validatePluginCommands({ projeto: cmd({ callbackPrefix: "a" }) });
    expect(curto).toHaveLength(1);
    expect(curto[0]).toContain('o callbackPrefix "a" do comando "projeto" é inválido');
  });

  it("barra callbackPrefix com maiúscula ou caractere fora da regra", () => {
    const erros = validatePluginCommands({
      alfa: cmd({ callbackPrefix: "Marca:" }),
      beta: cmd({ callbackPrefix: "proj/:" }),
      gama: cmd({ callbackPrefix: ":" }),
    });
    expect(erros).toHaveLength(3);
    for (const e of erros) expect(e).toContain("é inválido");
  });

  it("barra callbackPrefix repetido entre plugins", () => {
    const errors = validatePluginCommands({
      alfa: cmd({ callbackPrefix: "proj:" }),
      beta: cmd({ callbackPrefix: "proj:" }),
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('o callbackPrefix "proj:" do comando "beta" colide com o callbackPrefix do comando "alfa"');
  });

  it("aceita callbackPrefix válido, inclusive com hífen e no limite de 32 caracteres", () => {
    expect(validatePluginCommands({ alfa: cmd({ callbackPrefix: "marca:" }), beta: cmd({ callbackPrefix: "proj-2:" }) })).toEqual([]);
    const limite = `${"a".repeat(31)}:`;
    expect(validatePluginCommands({ alfa: cmd({ callbackPrefix: limite }) })).toEqual([]);
    expect(validatePluginCommands({ alfa: cmd({ callbackPrefix: `${"a".repeat(32)}:` }) })[0]).toContain("é inválido");
  });
});
