import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const run = promisify(execFile);

/** Read the text of these 1-based pages of a PDF. Pages it couldn't read are left out of the map. */
export type Ocr = (pdf: Uint8Array, pages: number[]) => Promise<Map<number, string>>;

export type OcrConfig =
  | { engine: "tesseract"; languages: string; maxPages: number }
  | { engine: "vision"; url: string; model: string; apiKey: string | null; maxPages: number };

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Each page rendered to a PNG with poppler, the way both engines read it. */
async function withPageImages<T>(pdf: Uint8Array, pages: number[], read: (image: string, page: number) => Promise<T>): Promise<Map<number, T>> {
  const dir = await mkdtemp(join(tmpdir(), "ogp-ocr-"));
  try {
    const file = join(dir, "doc.pdf");
    await writeFile(file, pdf);
    const results = new Map<number, T>();
    for (const page of pages) {
      const prefix = join(dir, `page-${page}`);
      // 200 dpi is enough for printed text and keeps a page image small.
      await run("pdftoppm", ["-f", String(page), "-l", String(page), "-r", "200", "-png", "-singlefile", file, prefix], { timeout: 60_000 });
      results.set(page, await read(`${prefix}.png`, page));
    }
    return results;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const visionReply = z.object({ choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1) });

const VISION_PROMPT = "Transcribe all text on this page exactly as written, in its original language or languages (for example Hindi and English). Keep headings, list items and table rows on their own lines. Output only the text.";

/**
 * Reads scanned pages: Tesseract on the control host (no GPU; English and Hindi
 * by default), or a vision model behind an OpenAI-compatible endpoint inside the
 * network. Both refuse documents with more scanned pages than `maxPages`.
 */
export function createOcr(config: OcrConfig, fetchImpl: Fetch): Ocr {
  return async (pdf, pages) => {
    if (pages.length > config.maxPages) throw new OcrTooLargeError(pages.length, config.maxPages);
    if (config.engine === "tesseract") {
      return withPageImages(pdf, pages, async (image) => (await run("tesseract", [image, "stdout", "-l", config.languages], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })).stdout);
    }
    return withPageImages(pdf, pages, async (image) => {
      const base64 = (await readFile(image)).toString("base64");
      const response = await fetchImpl(`${config.url.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
        body: JSON.stringify({
          model: config.model,
          temperature: 0,
          messages: [{ role: "user", content: [{ type: "text", text: VISION_PROMPT }, { type: "image_url", image_url: { url: `data:image/png;base64,${base64}` } }] }],
        }),
        signal: AbortSignal.timeout(180_000),
      });
      if (!response.ok) throw new Error(`The vision model answered HTTP ${response.status}.`);
      return visionReply.parse(await response.json()).choices[0]?.message.content ?? "";
    });
  };
}

export class OcrTooLargeError extends Error {
  constructor(readonly pages: number, readonly maxPages: number) {
    super(`The document has ${pages} scanned pages; this deployment reads at most ${maxPages} per upload (OCR_MAX_PAGES).`);
  }
}
