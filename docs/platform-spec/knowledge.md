# Platform spec: knowledge base

## Documents and sections

- An admin uploads a document with a **path** (its resource id, e.g.
  `policies/hr/leave`), a title and its text: Markdown, plain text, PDF, Word
  (.docx), Excel (.xlsx), PowerPoint (.pptx) or an email (.eml). Files are
  converted to text inside the network:
  - Word headings become section headings.
  - Each Excel sheet becomes a heading (its name) and one line per row, cells
    separated by ` | `.
  - Each PowerPoint slide's text paragraphs are kept in order.
  - An email keeps its From, To, Date and Subject lines and its text (or its
    HTML as text). Attachments are not read.
- **Scanned PDF pages** (fewer than 20 readable characters) are read by OCR when
  `OCR_ENGINE` is on: `tesseract` on the control host (English and Hindi by
  default, `OCR_LANGUAGES`), or `vision`, a vision model behind an
  OpenAI-compatible endpoint inside the network. Pages with a text layer are
  never sent to OCR. An upload with more scanned pages than `OCR_MAX_PAGES`
  (default 300) is refused with 413; without OCR, a scan-only PDF is refused
  with a message saying to turn it on. The response says how many pages OCR
  read (`ocrPages`).
- The text is split into **sections** at headings. A section longer than about
  1,200 characters is split again at paragraph breaks. Each section remembers
  its **page** (PDF page, slide or sheet number; none for other formats), and a
  heading carries over to the next page until a new one starts.
- An upload can name the documents it **supersedes** (`supersedes: [paths]`),
  e.g. the circular a new one replaces. Those are marked as superseded by the
  new path.
- Uploading the same path again replaces the document and its sections.
- A section's resource id is `<path>#<number>` (1-based).

## Who can read

- Documents use the policy kind `knowledge-document`, which is **closed**:
  nobody reads a document until an allow rule names it (directly or with a
  `prefix*`). The upload can name its audience, which becomes allow rules.
- Sections use the kind `knowledge-section`, which is **open** within a
  readable document. A deny rule hides a section; an allow rule restricts it.
- Each section has a **sensitivity**: `ordinary`, `sensitive` or `restricted`.
  A restricted section is readable only through an allow rule on that section
  itself, not through the document's audience.
- Decisions are made at search time for the member who asks; nothing is
  cached.

## Search

- `POST /v1/knowledge/search` with a query returns the best matching sections
  the member may read (Postgres full-text ranking), at most 20, each with its
  document path, title, heading, text, sensitivity, page and `supersededBy`.
- Sections of superseded documents come after every current one, labelled with
  the document that replaced them, so an answer prefers the current circular
  but an old one can still be found.
- The member's rules are applied **inside** the search query, before any
  limit, so sections they can't read never push readable ones out of the
  results. The same decision is made again on the results as a second check.
- Every search that returns a sensitive or restricted section writes a
  `knowledge.sensitive_read` audit event naming the sections.

## For the agent

- The control service exposes an MCP endpoint at `/mcp` for workspaces,
  authenticated with the member's inference key. Its `search_knowledge` tool
  runs the search above as that member, shows each result's page for citing,
  and marks superseded results (the library adds skill and
  connection tools; see library.md and connections.md).

## Meaning-based search (optional)

- With `EMBEDDINGS_URL`, `EMBEDDINGS_MODEL` and `EMBEDDINGS_DIMENSIONS` set
  (any OpenAI-compatible embeddings endpoint inside the network, and its
  vector size), every section also gets a vector, and search merges keyword
  and meaning-based rankings (reciprocal rank fusion). Sections below 0.2
  cosine similarity don't count as matches. Without them, search is
  keyword-only.
- Vectors are stored with `pgvector` (the deployment's Postgres image includes
  it) and searched through an HNSW index for the configured size (inner
  product on unit vectors), created when the control service starts. A model
  that returns vectors of another size is refused, not stored.
- Permission and sensitivity filtering apply to every result exactly as for
  keyword search, inside the index scan: pgvector's iterative index scan keeps
  reading the index until enough readable sections are found, so a member who
  may read little still gets complete results.
- If the embeddings model is down, uploads still succeed (`embedded: false`)
  and search falls back to keywords; both are logged for the admin (never the
  query or text). `POST /v1/knowledge/reindex` embeds missing sections a page
  at a time; `{ "all": true }` redoes all of them after a model change.
