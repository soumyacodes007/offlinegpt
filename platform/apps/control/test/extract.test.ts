import { afterEach, beforeEach, expect, test } from "bun:test";
import JSZip from "jszip";
import { htmlToText } from "../src/knowledge/extract";
import { createOcr, type Ocr } from "../src/knowledge/ocr";
import { createHarness, json, type Harness } from "./harness";

/** A PDF with one page per entry, built by hand so the test needs no fixtures; a null entry is a page with no text layer, like a scan. */
function pagesPdf(pages: Array<string | null>): Uint8Array {
  const font = 3 + pages.length * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_page, index) => `${3 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    ...pages.flatMap((text, index) => {
      const stream = text === null ? "" : `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + index * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      ];
    }),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

const base64Of = (data: Uint8Array | string) => Buffer.from(data).toString("base64");

async function zipOf(files: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: "uint8array" });
}

type Hit = { text: string; page: number | null; path: string; heading: string; supersededBy: string | null };

let h: Harness;
let owner: string;
let ocrCalls: number[][];

async function start(ocr?: Ocr) {
  h = await createHarness(ocr ? { ocr } : {});
  owner = await h.setupOwner();
}

const upload = (body: Record<string, unknown>) =>
  h.call("POST", "/v1/knowledge/documents", { token: owner, body: { audience: [{ type: "role", id: "owner" }], ...body } });

async function search(query: string): Promise<Hit[]> {
  const results = (await json(await h.call("POST", "/v1/knowledge/search", { token: owner, body: { query } }))).results;
  return Array.isArray(results) ? results : [];
}

beforeEach(() => {
  ocrCalls = [];
});
afterEach(async () => {
  await h.close();
});

test("a PDF upload becomes searchable text, cited by page", async () => {
  await start();
  const pdf = pagesPdf(["Remote work allowance is 40 euros a month", "Travel is booked through the travel desk"]);
  expect((await upload({ path: "policies/remote", title: "Remote work", file: { format: "pdf", base64: base64Of(pdf) } })).status).toBe(201);
  expect((await search("allowance"))[0]).toMatchObject({ page: 1, supersededBy: null });
  expect((await search("travel desk"))[0]).toMatchObject({ page: 2, text: expect.stringContaining("travel desk") });
});

test("scanned pages are read by OCR, and without OCR the admin is told to turn it on", async () => {
  const pdf = base64Of(pagesPdf(["Circular 12 of 2026 on leave encashment", null]));
  await start(async (_pdf, pages) => {
    ocrCalls.push(pages);
    return new Map(pages.map((page) => [page, "अर्जित अवकाश नकदीकरण की सीमा 300 दिन है"]));
  });
  const uploaded = await upload({ path: "circulars/12", title: "Circular 12", file: { format: "pdf", base64: pdf } });
  expect(uploaded.status).toBe(201);
  expect(((await json(uploaded)).document as { ocrPages: number }).ocrPages).toBe(1);
  // Only the page without a text layer goes to OCR.
  expect(ocrCalls).toEqual([[2]]);
  expect((await search("नकदीकरण"))[0]).toMatchObject({ page: 2, text: expect.stringContaining("300 दिन") });
  await h.close();

  await start();
  const scanOnly = await upload({ path: "circulars/13", title: "Circular 13", file: { format: "pdf", base64: base64Of(pagesPdf([null])) } });
  expect(scanOnly.status).toBe(400);
  expect(String((await json(scanOnly)).message)).toContain("OCR_ENGINE");
});

test("a scan with more pages than the OCR limit is refused before any page is read", async () => {
  await start(createOcr({ engine: "tesseract", languages: "eng+hin", maxPages: 1 }, fetch));
  const response = await upload({ path: "scans/big", title: "Big scan", file: { format: "pdf", base64: base64Of(pagesPdf([null, null])) } });
  expect(response.status).toBe(413);
  expect(String((await json(response)).message)).toContain("at most 1");
});

test("Excel sheets, PowerPoint slides and emails become searchable, cited by sheet and slide", async () => {
  await start();
  const xlsx = await zipOf({
    "xl/workbook.xml": '<workbook xmlns:r="r"><sheets><sheet name="Rates" sheetId="1" r:id="rId1"/><sheet name="Empty" sheetId="2" r:id="rId2"/><sheet name="Vendors" sheetId="3" r:id="rId3"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Target="worksheets/sheet3.xml"/></Relationships>',
    "xl/sharedStrings.xml": "<sst><si><t>Item</t></si><si><t>Daily allowance &amp; lodging</t></si><si><r><t>Approved </t></r><r><t>vendor</t></r></si></sst>",
    "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Rupees</t></is></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>4500</v></c></row></sheetData></worksheet>',
    "xl/worksheets/sheet2.xml": "<worksheet><sheetData/></worksheet>",
    "xl/worksheets/sheet3.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>2</v></c><c r="B1" t="inlineStr"><is><t>Bharat Cables</t></is></c></row></sheetData></worksheet>',
  });
  expect((await upload({ path: "rates", title: "Rates", file: { format: "xlsx", base64: base64Of(xlsx) } })).status).toBe(201);
  expect((await search("lodging"))[0]).toMatchObject({ page: 1, heading: "Rates", text: expect.stringContaining("Daily allowance & lodging | 4500") });
  expect((await search("Cables"))[0]).toMatchObject({ page: 3, heading: "Vendors", text: "Approved vendor | Bharat Cables" });

  const pptx = await zipOf({
    "ppt/slides/slide2.xml": "<p:sld><a:p><a:r><a:t>Tender timeline</a:t></a:r></a:p><a:p><a:r><a:t>Bids close on 15 </a:t></a:r><a:r><a:t>March</a:t></a:r></a:p></p:sld>",
    "ppt/slides/slide1.xml": "<p:sld><a:p><a:r><a:t>Procurement review</a:t></a:r></a:p></p:sld>",
  });
  expect((await upload({ path: "deck", title: "Deck", file: { format: "pptx", base64: base64Of(pptx) } })).status).toBe(201);
  expect((await search("bids close"))[0]).toMatchObject({ page: 2, text: "Tender timeline\n\nBids close on 15 March" });

  const eml = [
    "From: Stores Officer <stores@example.test>",
    "To: Finance <finance@example.test>",
    "Subject: Indent 4471 approved",
    "Date: Mon, 30 Nov 2026 10:00:00 +0530",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<html><head><style>p { color: red }</style></head><body><p>Indent 4471 for transformer oil is approved.</p></body></html>",
  ].join("\r\n");
  expect((await upload({ path: "mail/4471", title: "Indent 4471", file: { format: "eml", base64: base64Of(eml) } })).status).toBe(201);
  const mail = (await search("transformer oil"))[0];
  expect(mail).toMatchObject({ page: null });
  expect(mail?.text).toContain("Subject: Indent 4471 approved");
  expect(mail?.text).toContain("From: Stores Officer <stores@example.test>");
  expect(mail?.text).not.toContain("color: red");
});

test("a newer circular supersedes the old one: search shows the current one first and labels the old", async () => {
  await start();
  await upload({ path: "circulars/ta-2024", title: "TA rates 2024", content: "Daily allowance for officers is 3000 rupees." });
  const newer = await upload({ path: "circulars/ta-2026", title: "TA rates 2026", content: "Daily allowance for officers is 4500 rupees.", supersedes: ["circulars/ta-2024"] });
  expect(newer.status).toBe(201);
  const hits = await search("daily allowance officers");
  expect(hits.map((hit) => [hit.path, hit.supersededBy])).toEqual([["circulars/ta-2026", null], ["circulars/ta-2024", "circulars/ta-2026"]]);
});

test("a damaged file is refused with a clear message", async () => {
  await start();
  const response = await upload({ path: "x", title: "x", file: { format: "pdf", base64: base64Of("not a pdf") } });
  expect(response.status).toBe(400);
  expect(String((await json(response)).message)).toContain("couldn't be read");
});

test("Word headings become section headings", async () => {
  await start();
  const text = htmlToText("<h1>Expenses</h1><p>Keep receipts &amp; claim monthly.</p><h2>Travel</h2><p>Book trains first.</p>");
  expect(text).toBe("# Expenses\n\nKeep receipts & claim monthly.\n\n## Travel\n\nBook trains first.");
});
