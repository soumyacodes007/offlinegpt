import JSZip from "jszip";
import mammoth from "mammoth";
import PostalMime, { type Address } from "postal-mime";
import { extractText, getDocumentProxy } from "unpdf";
import type { Ocr } from "./ocr";

export type UploadFormat = "text" | "pdf" | "docx" | "xlsx" | "pptx" | "eml";

/** Text of one page (PDF), slide (PowerPoint) or sheet (Excel); `page` is null when the format has no pages. */
export type ExtractedPage = { page: number | null; text: string };

export type Extracted = { pages: ExtractedPage[]; ocrPages: number };

/** A PDF page with fewer readable characters than this is treated as a scan. */
const SCANNED_PAGE_CHARS = 20;

/** Turn an uploaded file into text the section splitter understands. Runs inside the network; nothing is sent out. */
export async function extractUpload(format: UploadFormat, data: Uint8Array, ocr: Ocr | null): Promise<Extracted> {
  switch (format) {
    case "text":
      return { pages: [{ page: null, text: new TextDecoder().decode(data) }], ocrPages: 0 };
    case "pdf":
      return extractPdf(data, ocr);
    case "docx": {
      const result = await mammoth.convertToHtml({ buffer: Buffer.from(data) });
      return { pages: [{ page: null, text: htmlToText(result.value) }], ocrPages: 0 };
    }
    case "xlsx":
      return { pages: await extractSheets(data), ocrPages: 0 };
    case "pptx":
      return { pages: await extractSlides(data), ocrPages: 0 };
    case "eml":
      return { pages: [{ page: null, text: await extractEmail(data) }], ocrPages: 0 };
  }
}

async function extractPdf(data: Uint8Array, ocr: Ocr | null): Promise<Extracted> {
  // unpdf takes ownership of the buffer it is given; keep the original for OCR.
  const pdf = await getDocumentProxy(data.slice());
  const { text } = await extractText(pdf, { mergePages: false });
  const pages = text.map((pageText, index) => ({ page: index + 1, text: pageText.trim() }));
  const scanned = pages.filter((page) => page.text.replace(/\s/g, "").length < SCANNED_PAGE_CHARS).map((page) => page.page);
  if (!scanned.length || !ocr) return { pages: pages.filter((page) => page.text), ocrPages: 0 };
  const read = await ocr(data, scanned);
  return {
    pages: pages.map((page) => ({ page: page.page, text: (read.get(page.page) ?? page.text).trim() })).filter((page) => page.text),
    ocrPages: read.size,
  };
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_match, name: string) => {
    if (name.startsWith("#x")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number.parseInt(name.slice(1), 10));
    return XML_ENTITIES[name] ?? "";
  });
}

/** All text nodes of one element type, e.g. `<t>…</t>` or `<a:t>…</a:t>`. */
function textNodes(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g"))].map((match) => decodeXml(match[1] ?? ""));
}

async function readZipText(zip: JSZip, path: string): Promise<string> {
  const file = zip.file(path);
  return file ? file.async("string") : "";
}

/** Each worksheet becomes one page: a heading with its name, then one line per row, cells separated by " | ". */
async function extractSheets(data: Uint8Array): Promise<ExtractedPage[]> {
  const zip = await JSZip.loadAsync(data);
  const shared = [...(await readZipText(zip, "xl/sharedStrings.xml")).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((match) => textNodes(match[1] ?? "", "t").join(""));
  const workbook = await readZipText(zip, "xl/workbook.xml");
  const relations = await readZipText(zip, "xl/_rels/workbook.xml.rels");
  const targets = new Map([...relations.matchAll(/<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"/g)].map((match) => [match[1] ?? "", match[2] ?? ""]));
  const sheets = [...workbook.matchAll(/<sheet\b[^>]*\bname="([^"]*)"[^>]*\br:id="([^"]+)"/g)].map((match) => ({ name: decodeXml(match[1] ?? ""), target: targets.get(match[2] ?? "") ?? "" }));
  const pages: ExtractedPage[] = [];
  for (const [index, sheet] of sheets.entries()) {
    const path = sheet.target.startsWith("/") ? sheet.target.slice(1) : `xl/${sheet.target}`;
    const xml = await readZipText(zip, path);
    const rows = [...xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((row) =>
      [...(row[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((cell) => {
        const attributes = cell[1] ?? "";
        const inner = cell[2] ?? "";
        const value = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "";
        if (/\bt="s"/.test(attributes)) return shared[Number(value)] ?? "";
        if (/\bt="inlineStr"/.test(attributes)) return textNodes(inner, "t").join("");
        return decodeXml(value);
      }).join(" | ").replace(/(?:\s\|\s)+$/, ""),
    ).filter((line) => line.replace(/[|\s]/g, ""));
    if (rows.length) pages.push({ page: index + 1, text: `# ${sheet.name}\n\n${rows.join("\n\n")}` });
  }
  return pages;
}

/** Each slide becomes one page, one paragraph per text paragraph on the slide. */
async function extractSlides(data: Uint8Array): Promise<ExtractedPage[]> {
  const zip = await JSZip.loadAsync(data);
  const numbers = Object.keys(zip.files)
    .flatMap((name) => {
      const match = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name);
      return match ? [Number(match[1])] : [];
    })
    .sort((a, b) => a - b);
  const pages: ExtractedPage[] = [];
  for (const number of numbers) {
    const xml = await readZipText(zip, `ppt/slides/slide${number}.xml`);
    const paragraphs = [...xml.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)].map((match) => textNodes(match[1] ?? "", "a:t").join("").trim()).filter(Boolean);
    if (paragraphs.length) pages.push({ page: number, text: paragraphs.join("\n\n") });
  }
  return pages;
}

/** The message's headers and its text (or its HTML as text). Attachments are not read. */
async function extractEmail(data: Uint8Array): Promise<string> {
  const email = await PostalMime.parse(data);
  // A group ("Finance: a, b") lists its members; a mailbox is one person.
  const people = (list: Address[] | undefined): string =>
    (list ?? []).flatMap((entry) => ("group" in entry && entry.group ? entry.group : [entry]))
      .map((person) => (person.name && person.address ? `${person.name} <${person.address}>` : person.address ?? person.name))
      .filter(Boolean).join(", ");
  const from = email.from ? people([email.from]) : "";
  const headers = [
    from && `From: ${from}`,
    email.to?.length ? `To: ${people(email.to)}` : "",
    email.date ? `Date: ${email.date}` : "",
    email.subject ? `Subject: ${email.subject}` : "",
  ].filter(Boolean).join("\n");
  const body = email.text?.trim() || (email.html ? htmlToText(email.html) : "");
  return `${headers}\n\n${body}`.trim();
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

/** Word headings become Markdown headings, so sections split where the author split them. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<h([1-6])[^>]*>(.*?)<\/h\1>/gis, (_match, level: string, inner: string) => `\n\n${"#".repeat(Number(level))} ${inner}\n\n`)
    .replace(/<\/(p|li|tr)>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_match, name: string) => ENTITIES[name] ?? "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
