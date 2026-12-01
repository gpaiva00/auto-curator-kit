import { writeFile } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";

/**
 * One page per slide, in order. Isolated here on purpose: swapping pdf-lib for another writer
 * only touches this file. The cover PNG stays available for the later PDF thumbnail.
 */
export async function writePdf(pngPages: Buffer[], outFile: string): Promise<void> {
  if (pngPages.length === 0) throw new Error("writePdf needs at least one page");
  const doc = await PDFDocument.create();
  for (const png of pngPages) {
    const image = await doc.embedPng(png);
    const page = doc.addPage([image.width, image.height]);
    page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  }
  await writeFile(outFile, await doc.save());
}
