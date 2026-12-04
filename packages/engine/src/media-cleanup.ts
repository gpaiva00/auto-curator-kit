import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { extname, join, sep } from "node:path";
import { STATUSES, errMsg, type Logger } from "@auto-curator/contracts";
import type { Store } from "./store.js";
import { canonicalPath } from "./retention-job.js";

export interface CleanupResult {
  removed: string[];
  kept: number;
}

const inside = (root: string, full: string): boolean => full === root || full.startsWith(root + sep);

/** Extensões de mídia que o kit prepara ou copia (imagem e vídeo). Outros arquivos ficam intactos. */
const MEDIA_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".mov", ".webm", ".m4v"]);
const isMediaFile = (name: string): boolean => MEDIA_EXT.has(extname(name).toLowerCase());

function filesUnder(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) filesUnder(full, out);
    else out.push(full);
  }
  return out;
}

/**
 * Remove restos de download antigo do MESMO item depois que o item já aponta para a mídia nova.
 * Só apaga arquivo dentro de data/media/<item.id> (caminho real) e que nenhum item referencia.
 * Qualquer falha mantém o arquivo; nunca derruba o preparo.
 */
export function cleanupOldMedia(opts: { store: Store; itemId: string; dataDir: string; logger: Pick<Logger, "warn" | "debug"> }): CleanupResult {
  const removed: string[] = [];
  let kept = 0;
  try {
    const root = canonicalPath(join(opts.dataDir, "media", opts.itemId));
    const mediaRoot = canonicalPath(join(opts.dataDir, "media"));
    // A própria pasta do item tem de resolver para dentro de data/media; symlink para fora não vale.
    if (!inside(mediaRoot, root) || root === mediaRoot) {
      opts.logger.warn("limpeza de mídia: mantive os arquivos (pasta do item fora de data/media)");
      return { removed, kept };
    }
    if (!existsSync(root)) return { removed, kept };
    const arquivos = filesUnder(root);

    const referenciados = new Set<string>();
    for (const item of opts.store.listAll([...STATUSES])) {
      for (const m of item.prepared) referenciados.add(canonicalPath(m.localPath));
      for (const m of item.media) if (m.localPath) referenciados.add(canonicalPath(m.localPath));
    }

    for (const arquivo of arquivos) {
      if (!isMediaFile(arquivo)) {
        kept++;
        continue;
      }
      const real = canonicalPath(arquivo);
      if (!inside(root, real)) {
        kept++;
        opts.logger.warn("limpeza de mídia: mantive um arquivo fora da pasta do item");
        continue;
      }
      if (referenciados.has(real)) {
        kept++;
        continue;
      }
      try {
        unlinkSync(real);
        removed.push(real);
      } catch (e) {
        kept++;
        opts.logger.warn(`limpeza de mídia: não consegui remover um arquivo antigo (${errMsg(e)})`);
      }
    }
    if (removed.length) opts.logger.debug(`limpeza de mídia: ${removed.length} arquivo(s) antigo(s) removido(s)`);
  } catch (e) {
    opts.logger.warn(`limpeza de mídia: mantive os arquivos (${errMsg(e)})`);
  }
  return { removed, kept };
}
