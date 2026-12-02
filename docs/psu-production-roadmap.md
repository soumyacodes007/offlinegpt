# Roadmap: from here to production at a PSU

**Status:** draft, 2026-12-03. Durations assume one developer working with
coding agents. They are estimates to plan against, not commitments.

**Where we start:**
- The platform (`platform/`: control, console, model gateway, GPU manager) is
  built.
- It ran end to end once on a single Docker host: sign-in → own workspace →
  answer from vLLM.
- Knowledge search uses pgvector.
- The inference lab is written but has not run on GPUs.
- The desktop app is still built around the deleted hosted service (Den).
- Nothing is on `main` beyond the clean-room rewrite. `feat/inference-lab`
  holds the lab and the shortcut fixes.

**Where we end:** a signed v1.0 that a PSU installs from offline media and
that passes a government security audit. One department (20–50 people) uses it
daily for at least a month, with numbers to show for it.

Each step below is its own branch and its own proof (a journey spec, per
`AGENTS.md`). The order matters: later phases assume the earlier ones.

---

## Phase 0: urgent fixes (week 1)

| # | Step | Done when |
|---|---|---|
| 0.1 | **Close the domain hole.**<br>- `offlinegptlabs.com`, `offlinegpt.org` and `offlinegpt.dev` don't exist in DNS.<br>- The desktop app still fetches its model catalogue from `models.offlinegptlabs.com` on every launch.<br>- Cloud sign-in points at `app`/`api.offlinegptlabs.com`.<br>- Whoever registers the domain controls the catalogue, which can list provider API addresses.<br>Fix: register the domain, or default to a bundled catalogue and remove the hosted defaults. | No production build contacts a domain we don't own. A spec checks the default URLs. |
| 0.2 | **Fix auto-update.** `apps/desktop/electron-builder*.yml` publish to the old `Offline-GPT` repo. Point them at `offlinegpt`. | A test build finds the latest release on the new repo |
| 0.3 | **Confirm the seven audit decisions:**<br>- per-email lockout;<br>- `/health` and `/metrics` open;<br>- per-member prompt cache;<br>- soft daily limit;<br>- in-memory leases;<br>- one-time `REINDEX`;<br>- console loads full lists. | Written down in the platform specs |
| 0.4 | **Get `main` green.** Merge `feat/inference-lab` once `platform-stack.e2e` passes on a tiny model. | `main` has the lab and the fixes; CI is green |
| 0.5 | **Book the legal review.** It's the release gate. Scope:<br>- the clean-room rewrite, including the `cloud-provider-sync.ts` "ported from" comment;<br>- the MIT licence;<br>- OpenCode's licence;<br>- the licence of every model we ship. | A date is booked; questions sent |

## Phase 1: one product, not two (weeks 2–4)

| # | Step | Done when |
|---|---|---|
| 1.1 | **"Connect to your organization" in the desktop app.** Single sign-on to the platform. After that, the desktop automatically:<br>- uses the model gateway as its provider;<br>- adds the knowledge MCP tool;<br>- pulls skills from the library;<br>- applies workspace rules. | A journey spec: desktop signs in → asks a question → the answer cites a knowledge section → the audit row exists |
| 1.2 | **Remove Den from the desktop app.**<br>- `apps/app/src/app/lib/den.ts` (3,422 lines, used by 68 files);<br>- about 156 files that mention it;<br>- the cloud sign-in, sync and billing screens;<br>- third-party quick-connects (Sentry, PostHog, Stripe and others) in the air-gapped build. | No Den code in the build; the bundle is smaller; no network call to a hosted service at start-up |
| 1.3 | **Rebuild the eval suite on the platform.**<br>- Delete or rewrite the 107 Den-based specs.<br>- CI runs the platform journeys on every PR with a tiny CPU model. | Every remaining spec runs in CI; no "Incomplete" verdicts from missing services |
| 1.4 | **Split the largest files.**<br>- `apps/server/src/server.ts` (6,178 lines);<br>- the session and settings routes. | Each route group in its own module; no behaviour change (specs unchanged) |

## Phase 2: installs and runs without the internet (weeks 4–7)

| # | Step | Done when |
|---|---|---|
| 2.1 | **Offline install bundle.** One signed archive with:<br>- every container image;<br>- the model weights;<br>- checksums;<br>- an SBOM;<br>- an install script with a pre-flight check (GPU, driver, disk, ports, DNS, time sync). | Fresh VM with no network: install from the bundle, sign in, get an answer |
| 2.2 | **Upgrade and rollback from the bundle.** Database migrations run forward; the previous version can be restored. | Upgrade v1 → v2 and roll back on the test VM; data intact |
| 2.3 | **Backup and restore.** Scheduled `pg_dump`, workspace volumes, settings, encryption key escrow, and a restore command. | Restore test runs in CI; a restored install passes the journey spec |
| 2.4 | **Monitoring bundle.** Prometheus and Grafana dashboards for the gateway, GPU manager, vLLM, control and Postgres, plus alert rules. | Dashboards ship in the bundle; an alert fires when vLLM stops |
| 2.5 | **Logs for CERT-In.**<br>- Keep logs for at least 180 days.<br>- Clock synced to an internal NTP server; the install checks it.<br>- Exporting logs to the PSU's SIEM. | Log retention is configurable; a spec reads back an event older than the cutoff period |
| 2.6 | **Sizing guide.** Employees per GPU and per host, from the lab's numbers (Phase 5). | A table in the install docs |
| 2.7 | **Secrets.** Key rotation for `SECRETS_KEY`; a proper key derivation (not a single SHA-256). | Rotate without losing stored connections |

## Phase 3: security a government auditor expects (weeks 5–8)

| # | Step | Done when |
|---|---|---|
| 3.1 | **LDAP / Active Directory sign-in** and group sync (many PSUs have AD but no SAML or OIDC server). | Spec with a test LDAP server: sign-in, groups become teams, leaver loses access |
| 3.2 | **MFA for local accounts** (TOTP). The break-glass owner needs it. | Owner can't sign in without the second factor |
| 3.3 | **Database-level permissions** (row-level security) and per-section clearance labels, as a second line of defence behind the app's checks. | A bug in the app's filter still can't return a section the member can't read (test deliberately bypasses the app filter) |
| 3.4 | **Per-team workspace rules and "ask before" approvals.**<br>- The member approves before files are deleted, commands are run or anything is sent.<br>- Admins choose which actions need approval.<br>- The main model's own card warns it may take destructive actions without asking. | Spec: agent tries to delete a file → waits for approval → audit shows who approved |
| 3.5 | **Harden workspace containers.**<br>- Process-count limit.<br>- All kernel capabilities dropped.<br>- Read-only root filesystem.<br>- Optional gVisor sandbox. | Escape checks in the spec fail as expected |
| 3.6 | **Personal data masking in the gateway.** Presidio with the Aadhaar (checksum), PAN and GSTIN recognisers from lab #24; policy per team. | Spec: a prompt containing an Aadhaar number reaches the model masked |
| 3.7 | **Prompt-injection screening** on documents and tool output (lab #25), at least flagging it. | Known injection samples are flagged in the audit log |
| 3.8 | **Threat model and internal pentest.** Fix what's found before the outside audit. | Written threat model; no open high or critical findings |

## Phase 4: does the work PSUs need (weeks 6–12)

| # | Step | Done when |
|---|---|---|
| 4.1 | **OCR for scanned PDFs, including Hindi.**<br>- Page without a text layer → image → vision model through the gateway.<br>- Small OCR model if deployed, otherwise the main model.<br>- Page numbers kept for citations. | Lab #21 on real (anonymised) scans; scanned circular answers "page 4" correctly |
| 4.2 | **More file types:** Excel, PowerPoint, email (`.eml`, `.msg`), images, tables. | Each format has a fixture and a search spec |
| 4.3 | **Superseded and expired documents.** Search prefers the current circular and says "superseded by X". | Spec with two versions of a rule returns the newer one with the note |
| 4.4 | **Bring documents in from where they live.** File-share (SMB) connector with incremental re-indexing and permission sync. Then SharePoint on-prem and e-Office/DMS on request. | A share's folder permissions show up as section rules |
| 4.5 | **Workspace image fit for real work.**<br>- Python 3, poppler, tesseract (Hindi), LibreOffice in headless mode, ripgrep, jq.<br>- A pinned stable engine instead of the v2 preview. | Agent converts a DOCX to PDF and edits an Excel file offline |
| 4.6 | **Package mirrors for coding.** npm, PyPI, Maven and apt through a bundled caching proxy that the PSU can fill offline. | `pip install` and `npm install` work inside an air-gapped workspace |
| 4.7 | **Self-hosted Git.** Agents open and review merge requests on GitLab or Gitea, with approval. | Spec: agent opens a merge request; a human approves it |
| 4.8 | **Skill packs for PSU work:**<br>- file notings and office memos (Hindi and English);<br>- tender and bid evaluation (eligibility check, comparison sheet);<br>- RTI, CAG audit-paragraph and parliament-question replies with mandatory citations. | Each pack passes its tasks in the agent suite (5.3) |
| 4.9 | **Maker-checker.** Drafts that leave the workspace (letters, replies, submissions) need a second person's approval in the console. | Spec: draft → reviewer approves → audit trail |
| 4.10 | **Hindi interface** for the desktop app and the console, and an admin console with usage by department, workspace health, search and paging. | Hindi locale complete; usage report by team |
| 4.11 | **Quotas per team and per model** in the gateway, for chargeback. | Team over quota gets a clear refusal; usage exported per department |

## Phase 5: prove it with numbers (weeks 8–12, alongside Phase 4)

| # | Step | Done when |
|---|---|---|
| 5.1 | **Inference lab dry run, then the paid run** on Modal (`bench/modal/README.md`). Pin versions from the manifest. | Charts for all lanes; sizing table for 2.6 |
| 5.2 | **PSU RAG dataset.** About 200 questions from public government documents, each with its correct sections, plus about 40 the documents can't answer. Measure:<br>- recall through the real `search_knowledge`;<br>- answer correctness;<br>- claims supported by their citations;<br>- correct "not found" answers. | Baseline numbers published; a regression test on a subset runs in CI |
| 5.3 | **Agent task suite (lane I).**<br>- About 20 PSU tasks scored by code, each tried at least 3 times.<br>- Runs through the real stack (workspace → gateway → vLLM), joined on session id.<br>- Reports pass rate, cost per solved task and latency. | Pass rate per task and model; runs before every release |
| 5.4 | **Permission red-team (#26) and revocation timing (#30).** Matrix of employees × departments × labels. Leaks must be zero across answers, citations, snippets, counts and tools. | Zero leaks; revocation time measured and documented |
| 5.5 | **Load test the whole stack** at the target size (e.g. 200 employees on one GPU host). | Time to first token and error rate within the targets set in 5.1 |

## Phase 6: compliance and procurement (weeks 4–16, alongside everything else)

Check each item against the primary documents and with the PSU's IT and
security team. The rules differ by organisation and sector.

| # | Step | Notes |
|---|---|---|
| 6.1 | **Legal review passed** (from 0.5). | Release gate |
| 6.2 | **SBOM, and an AI bill of materials** for each model (source, licence, weights hash, known limits), in the formats CERT-In's BOM guidelines describe (v2.0, July 2025). | Ship with every bundle; generated in CI |
| 6.3 | **Security audit by a CERT-In-empanelled or STQC auditor**, and the audit clearance certificate the PSU needs before go-live. | Budget for it; repeat after major changes and at least yearly |
| 6.4 | **DPDP readiness.** Most duties under the DPDP Rules 2025 apply about 18 months after notification (around May 2027). Provide:<br>- data-subject export and erase per employee;<br>- breach-notice support;<br>- a data-processing addendum. | The PSU is the data fiduciary; we must make their duties possible |
| 6.5 | **Incident reporting support.** CERT-In directions require reporting within 6 hours. Ship an incident runbook and a one-click evidence export (audit log plus system logs for a time window). | Runbook in the docs |
| 6.6 | **Accessibility** of the console and web workspace (GIGW and WCAG checks). | Automated accessibility checks in CI |
| 6.7 | **Commercial readiness.**<br>- Company registered (startup recognition helps).<br>- GeM listing for the support or service offering.<br>- Support SLA and escalation path.<br>- Pricing for support and installation (the software is MIT). | Ready before the pilot ends |
| 6.8 | **Admin and user documentation**, including in Hindi. Covers install, upgrade, backup, sizing, security settings and day-to-day use. | Docs ship in the offline bundle |

## Phase 7: pilot, then v1.0 (weeks 12–20)

| # | Step | Done when |
|---|---|---|
| 7.1 | **Pick one department** (20–50 people) and agree on 3–5 measurable goals. Examples: time to draft a reply, questions answered from circulars, tender sheets prepared. | Written pilot agreement with success criteria |
| 7.2 | **Hardware.** Size from 5.1. Get the GPU server ordered early: lead times are long. | Server on site, driver and OS validated with the pre-flight check |
| 7.3 | **Install on site** from the offline bundle, connect AD or SSO, load a first set of documents with their permissions. | Department signs in and uses it |
| 7.4 | **Run for at least 4 weeks.** Weekly review of:<br>- usage, feedback and failures;<br>- agent suite and RAG numbers on their own (anonymised) questions. | Weekly report; fixes ship as signed bundle updates |
| 7.5 | **Exercise operations for real:**<br>- one upgrade;<br>- one restore test;<br>- one incident drill;<br>- one leaver revocation checked end to end. | Each done and recorded |
| 7.6 | **v1.0.**<br>- Tag the release.<br>- Signed bundle with SBOM and AI bill of materials.<br>- Audit certificate.<br>- Pilot results write-up for the next PSU. | Released |

---

## What only you can provide

- **Money:**
  - the domain (0.1);
  - the Modal run (5.1);
  - the security audit (6.3);
  - the legal review (0.5);
  - a GPU server, or the PSU's own, for the pilot.
- **A pilot department and a sponsor** inside a PSU, ideally from Phase 3
  onwards, so their IT team shapes the install and security work early.
- **Real, anonymised sample documents** (scans, tenders, circulars) for OCR and
  RAG testing. Public government documents are the fallback.
- **The decisions in 0.3.**

## Biggest risks

- **Main model availability.** Inkling 2 Mini isn't confirmed on vLLM for H100
  yet. Keep a Qwen fallback in every test.
- **Hindi and poor-quality scans.** Unmeasured until 4.1 and 5.2. They decide
  whether the knowledge base is useful at all.
- **Audit findings late in the plan.** Doing 3.8 (internal pentest) before 6.3
  avoids a second paid audit.
- **Scope.** Phases 4.4 (connectors) and 4.7 (Git) can grow without limit. Do
  only what the pilot department needs.
