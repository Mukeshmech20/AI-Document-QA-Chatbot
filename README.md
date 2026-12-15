# AI Document Q&A Chatbot

Upload PDF, Word (DOCX) or text files, then ask questions in plain language. Every answer is written **only from your documents** and shows the passages (document, page or passage number, excerpt) it was based on. If the answer is not in the documents, the app says so instead of inventing one.

**Zero-cost architecture (total budget: ₹0)**

| Where | Chat model | Embeddings | Vector search | Storage |
|---|---|---|---|---|
| Local testing | Ollama (`llama3.2:3b`) | Ollama (`nomic-embed-text`) | FAISS | SQLite |
| Hosted demo (GUVI) | Cloudflare Workers AI **Free**: `@cf/ibm-granite/granite-4.0-h-micro` | Cloudflare Workers AI **Free**: `@cf/baai/bge-small-en-v1.5` (384 dimensions) | FAISS | SQLite in temporary storage on **Render Free** |

There are exactly two providers and **no automatic fallback** between them. No Gemini, OpenAI, Groq, paid database, paid disk or paid plan is used anywhere.

## Contents
1. [Features](#1-features)
2. [Architecture](#2-architecture)
3. [A. Local testing with Ollama](#3-a-local-testing-with-ollama)
4. [B, C, D. Cloudflare Workers AI setup](#4-b-c-d-cloudflare-workers-ai-setup)
5. [E, F. Deploy on Render Free](#5-e-f-deploy-on-render-free)
6. [G. Test upload and question answering](#6-g-test-upload-and-question-answering)
7. [H. Free quota limitations](#7-h-free-quota-limitations)
8. [I. Temporary storage limitations](#8-i-temporary-storage-limitations)
9. [J. Safe zero-cost configuration checklist](#9-j-safe-zero-cost-configuration-checklist)
10. [Environment variables](#10-environment-variables)
11. [Security](#11-security)
12. [API](#12-api)
13. [Automated tests](#13-automated-tests)
14. [Project structure](#14-project-structure)
15. [Troubleshooting](#15-troubleshooting)

## 1. Features
- PDF (page-accurate), DOCX and TXT upload with validation of extension, MIME type, file signature, size, page count and duplicates.
- Real processing stages shown live: extracting, chunking, embedding, indexing, completed (or failed, with the failing stage and reason).
- Retrieval-augmented answers: text chunking → embeddings → FAISS cosine search → answer written from the retrieved passages only, with `[1]`, `[2]` citation markers that open the source excerpt.
- Whole-document questions ("summarize", "main points") are supported, follow-up questions work, answers can be regenerated, conversations can be renamed, exported and deleted.
- Clear "not found in the documents" replies, loading states, error states, empty states, document deletion.
- Per-visitor private sessions, a visible "temporary storage" notice, and a **Delete my data** button.
- Responsive (desktop and mobile), keyboard accessible, reduced-motion aware.

## 2. Architecture
```mermaid
flowchart LR
  Browser["React UI (Vite build)"] -->|"HTTPS /api, session cookie"| Express
  subgraph Render["One Render Free web service"]
    Express["Express: security headers, rate limits, sessions, static frontend + SPA fallback"] --> S["Visitor session (private folder)"]
    S --> SQLite[("SQLite")]
    S --> FAISS[("FAISS index")]
  end
  S -->|"hosted: embeddings + chat"| CF["Cloudflare Workers AI (Free)"]
  S -.->|"local testing only"| Ollama["Ollama on your computer"]
```

- **One service.** Express serves the API under `/api` and the built React app from `dist/`, with single-page-app fallback. `GET /healthz` is the health check.
- **Sessions.** Each browser gets a random, signed, HttpOnly cookie and its own folder `DATA_DIR/sessions/<id>/` holding its own SQLite database and FAISS index. A request can only reach the folder named by its own verified cookie.
- **Provider switch.** `AI_PROVIDER=ollama` or `AI_PROVIDER=cloudflare`. Embeddings are tagged with the model that made them (for example `cloudflare:@cf/baai/bge-small-en-v1.5`); only vectors of the current model and the right size (384 for BGE Small) are ever searched, so embeddings from different models are never mixed. A document embedded with another model is flagged "Re-index".
- **Index safety.** The FAISS file records model, vector size, count and a fingerprint of its chunks. If anything disagrees (different model, wrong dimension, crash, missing or damaged file) it is rebuilt from SQLite automatically.

## 3. A. Local testing with Ollama
Needs Node.js 22.22+ (`.nvmrc` says 22.23.5) and [Ollama](https://ollama.com).

```bash
ollama pull llama3.2:3b
ollama pull nomic-embed-text

git clone https://github.com/Mukeshmech20/AI-Document-QA-Chatbot.git
cd AI-Document-QA-Chatbot
npm ci --include=dev
cp .env.example .env        # Windows: copy .env.example .env   (defaults already use Ollama)
npm run app                 # builds the frontend, then starts the server
```
Open <http://127.0.0.1:3000>. The status pill in the sidebar should read "Ollama (local) ready". No Cloudflare credentials are needed. For frontend hot reload run `npm start` in one terminal and `npm run dev` in another (<http://localhost:5173>, proxied to the API).

Local data lives in `data/` (git-ignored). Use a different `DATA_DIR` per provider if you switch back and forth.

## 4. B, C, D. Cloudflare Workers AI setup
**B. Use the Free plan only.** A Cloudflare account on the **Workers Free** plan includes 10,000 Workers AI "neurons" per day at no charge and then simply refuses further requests (error 3036, HTTP 429). Overage billing exists only on the paid *Workers Paid* plan. **Do not subscribe to Workers Paid, do not add prepaid AI Gateway credits, and do not add a payment method.** Both models used here are available on the Free plan.

**C. Account ID and API token**
1. Sign up at <https://dash.cloudflare.com/sign-up> (no card needed for the Free plan).
2. **Account ID:** in the dashboard open *Workers & Pages* (or *AI → Workers AI*); the 32-character **Account ID** is shown on the right-hand side. Copy it.
3. **API token:** open *AI → Workers AI* and choose **Use REST API → Create a Workers AI API Token** (or *My Profile → API Tokens → Create Token → "Workers AI" template*). Copy the token when it is shown; Cloudflare shows it only once.

**D. Required permissions.** The token needs only **Account → Workers AI → Read** and **Edit** (the "Workers AI" template sets this). Do not grant anything else. Scope it to your single account.

Put the two values in `.env` (local) or in the Render dashboard (hosted), never in the repository:
```
AI_PROVIDER=cloudflare
CLOUDFLARE_ACCOUNT_ID=<32-character account id>
CLOUDFLARE_API_TOKEN=<token>
CHAT_MODEL=@cf/ibm-granite/granite-4.0-h-micro
EMBEDDING_MODEL=@cf/baai/bge-small-en-v1.5
```
The app calls `https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1` (`/chat/completions` and `/embeddings`). To try Cloudflare locally use a separate data folder: `DATA_DIR=data-cloudflare npm start`.

Verify the connection live (uses a few neurons of the free allocation; exits 2 and says "NOT EXECUTED" if credentials are missing):
```bash
npm run test:live          # with AI_PROVIDER=cloudflare and the two credentials set
```

## 5. E, F. Deploy on Render Free
The repository contains `render.yaml` (a Blueprint for **one free web service**, no disk, no database).

1. Push the repository to GitHub (it contains no secrets; `.env` is git-ignored).
2. In Render: **New → Blueprint**, pick `Mukeshmech20/AI-Document-QA-Chatbot`. Confirm the plan shows **Free**. (Manual alternative: New → Web Service, Runtime *Node*, Instance type **Free**, Build `npm ci --include=dev && npm run build`, Start `npm start`, Health check path `/healthz`.)
3. When prompted, enter the two secrets: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`. Optionally set `ADMIN_TOKEN` (see below). Everything else is preconfigured.
4. Deploy. When the log shows `Provider check: Cloudflare credentials are set`, open the `https://<name>.onrender.com` URL.

**F. Render environment variables**

| Variable | Value | Purpose |
|---|---|---|
| `AI_PROVIDER` | `cloudflare` | hosted provider |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | *you enter them* (secret) | Workers AI access |
| `CHAT_MODEL`, `EMBEDDING_MODEL` | `@cf/ibm-granite/granite-4.0-h-micro`, `@cf/baai/bge-small-en-v1.5` | fixed models |
| `HOST` / `ALLOW_REMOTE_ACCESS` / `TRUST_PROXY` | `0.0.0.0` / `true` / `1` | listen publicly behind Render's HTTPS proxy (`PORT` is set by Render) |
| `DATA_DIR` | `/tmp/docqa-data` | temporary session storage |
| `SESSION_SECRET` | generated by Render | signs session cookies |
| `SESSION_TTL_HOURS`, `MAX_SESSIONS`, `MAX_DOCS_PER_SESSION`, `MAX_FILE_MB` | `12`, `100`, `5`, `5` | demo limits |
| `RATE_LIMIT_HEAVY_PER_MIN` | `20` | per-IP limit for questions and uploads |
| `DAILY_CHAT_LIMIT`, `DAILY_EMBED_LIMIT` | `400`, `4000` | application ceilings per UTC day, below Cloudflare's free allocation |
| `ADMIN_TOKEN` | optional secret | enables the protected admin endpoints |

Render Free services sleep after about 15 minutes without traffic; the first request afterwards takes about a minute to wake the service, and all temporary documents are gone (see section 8).

## 6. G. Test upload and question answering
1. Open the app. The Documents panel shows the temporary-storage notice.
2. Drop a PDF, DOCX or TXT file on the upload area. Watch the stages reach **Completed**.
3. Ask something the file states, for example "What is the deadline?". The answer carries `[1]` markers; click one to open the source (document, page for PDFs or passage number, excerpt).
4. Ask something the file does not contain. The reply says the documents do not contain enough information and shows no sources.
5. Tick specific documents to limit a question to them. Delete a document with the bin icon. Settings → **Delete my data** removes everything stored for your browser.
6. Open the app in a private window: it is a different visitor and sees none of your documents.

## 7. H. Free quota limitations
- Cloudflare Workers AI Free: **10,000 neurons per day**, shared by chat and embeddings, reset at **00:00 UTC**. When it is used up Cloudflare answers HTTP 429 (code 3036) and the app shows: *"The free Cloudflare Workers AI daily allocation is used up. Nothing was charged…"* The app **never retries** and does nothing else about it. Rate limits (requests per minute) are reported separately.
- Before that can happen, the app's own ceilings (`DAILY_CHAT_LIMIT`, `DAILY_EMBED_LIMIT`, per UTC day, in memory) refuse requests with a clear message. Lower them if several people will test at once.
- Per-IP rate limits, 5 documents per visitor, 5 MB per file, 200 PDF pages, 400 passages per document keep a single visitor from using the allocation.
- Render Free: 512 MB RAM, sleeps when idle, limited monthly instance hours.
- Cloudflare can change its free allocation or model availability. Before a demo, check <https://developers.cloudflare.com/workers-ai/platform/pricing/> and run `npm run test:live`.

## 8. I. Temporary storage limitations
Render Free has an **ephemeral filesystem**: files are erased on every restart, redeploy and wake-up from sleep. The app is built for that and never claims permanent storage:
- Documents, indexes and chats are kept per browser session in `DATA_DIR` and are deleted after `SESSION_TTL_HOURS` of inactivity.
- After a restart a returning visitor gets a fresh empty session and a message: *"Your earlier documents and chats are no longer available because the service restarted or the session expired."* Missing or damaged index files are rebuilt; an unreadable database is reset instead of crashing.
- The original uploaded files are never stored, only extracted text, vectors and metadata.
- No database, disk or storage service is used, because they would cost money.

## 9. J. Safe zero-cost configuration checklist
- [ ] Cloudflare account is on **Workers Free**; no payment method, no Workers Paid, no prepaid AI Gateway credits.
- [ ] Render service instance type is **Free**; no persistent disk; no add-on database.
- [ ] `AI_PROVIDER=cloudflare` and the two exact model IDs above on Render.
- [ ] Secrets only in the Render dashboard; `.env` is never committed (`.gitignore` covers it; `.env.example` is empty of secrets).
- [ ] Cloudflare API token limited to the Workers AI permission.
- [ ] Optional: Cloudflare dashboard → *Notifications*, add a usage notification for Workers AI.
- [ ] Do not change the models to ones that Cloudflare marks as requiring a paid plan (the app reports HTTP 403 / code 5035 clearly if you do).

## 10. Environment variables
See `.env.example` for the full annotated list. Highlights:

| Variable | Default | Meaning |
|---|---|---|
| `AI_PROVIDER` | `ollama` | `ollama` or `cloudflare` |
| `OLLAMA_BASE_URL`, `OLLAMA_CHAT_MODEL`, `OLLAMA_EMBEDDING_MODEL` | `http://127.0.0.1:11434`, `llama3.2:3b`, `nomic-embed-text` | local models |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | – | hosted provider credentials (server side only) |
| `CHAT_MODEL`, `EMBEDDING_MODEL` | Granite 4.0 H Micro, BGE Small EN v1.5 | Cloudflare models |
| `TOP_K`, `MIN_SCORE`, `CHUNK_SIZE`, `CHUNK_OVERLAP` | `5`, `0.25`, `1200`, `200` | retrieval |
| `MAX_FILE_MB`, `MAX_DOCS_PER_SESSION`, `MAX_PDF_PAGES`, `MAX_DOC_CHARS`, `MAX_CHUNKS_PER_DOC` | `10`, `5`, `200`, `500000`, `400` | upload limits |
| `HOST`, `PORT`, `ALLOW_REMOTE_ACCESS`, `TRUST_PROXY`, `ALLOWED_HOSTS`, `CORS_ORIGIN` | `127.0.0.1`, `3000`, off | network exposure |
| `DATA_DIR`, `SESSION_SECRET`, `SESSION_TTL_HOURS`, `MAX_SESSIONS` | `data`, auto, `168`, `100` | storage and sessions |
| `ADMIN_TOKEN` | empty (admin endpoints disabled when hosted) | protects `/api/health/check` and `/api/admin/purge` |
| `RATE_LIMIT_PER_MIN`, `RATE_LIMIT_HEAVY_PER_MIN` | `240`, `60` | per-IP limits |
| `DAILY_CHAT_LIMIT`, `DAILY_EMBED_LIMIT` | `400`, `4000` | Cloudflare per-day ceilings |

## 11. Security
- **No secrets in the browser or repository.** Credentials are read from the server environment only, sent only in the `Authorization` header to Cloudflare, removed from error messages, never logged. The frontend bundle contains no key; a test scans the source for that.
- **Session isolation.** 192-bit random ids, HMAC-signed HttpOnly `SameSite=Lax` cookies (`Secure` over HTTPS), strict hex id format (no path traversal possible), one private folder per session, capped number of sessions, idle sessions closed and expired ones deleted. Tests prove one visitor cannot list, ask about, re-index or delete another's documents or chats, even with forged, unsigned or traversal cookies.
- **Headers and CORS.** CSP (own files only), `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, COOP/CORP, HSTS over HTTPS, `Cache-Control: no-store` on API responses. Same-origin only unless `CORS_ORIGIN` is set; foreign `Origin` headers are refused (which also protects against cross-site requests). Host header checks block DNS rebinding; `ALLOWED_HOSTS` can restrict host names.
- **Rate limiting.** Per-IP limits on all API calls and a stricter limit on questions, uploads and re-indexing.
- **Uploads.** In-memory only (never written to disk), size and file-count limits, extension + MIME + magic-byte checks, page/character/passage limits, safe display names, text extracted with parsers (no execution).
- **Administrative operations** (`POST /api/health/check`, which spends free quota, and `POST /api/admin/purge`, which deletes all sessions) require `Authorization: Bearer <ADMIN_TOKEN>` and are **disabled** when `ADMIN_TOKEN` is unset. Visitor-level deletion is limited to the visitor's own data.
- **Safe errors.** Internal details are never returned; provider errors are mapped to short readable messages.
- The app has no user accounts. Anyone with the link can use the demo, in their own isolated session. Do not upload confidential documents to a public demo.

## 12. API
All routes are under `/api` and return JSON (`{ "error": "..." }` on failure). Visitor routes use the session cookie that `GET /api/session` sets.

| Method and path | Purpose |
|---|---|
| `GET /healthz` | Render health check (never calls the AI provider) |
| `GET /api/health` | Provider, models, configured yes/no, status (no secrets) |
| `POST /api/health/check` | Live provider test. Local Ollama: open. Hosted: needs `ADMIN_TOKEN` |
| `POST /api/admin/purge` | Delete all sessions. Needs `ADMIN_TOKEN` |
| `GET /api/session` | `{ lost, ephemeral, ttlHours, limits }`; sets or refreshes the cookie |
| `DELETE /api/session` | Delete this visitor's data |
| `GET` / `PATCH /api/settings` | Retrieval settings (Top-K 1–10, threshold 0–1) |
| `GET /api/documents` | List documents with processing stage |
| `POST /api/documents/upload` | `multipart/form-data`, field `file` (`.pdf`, `.docx`, `.txt`) → **202** |
| `POST /api/documents/:id/reindex` | Re-embed a document flagged `needsReindex` |
| `DELETE /api/documents/:id` | Delete a document and its vectors |
| `POST /api/chat` | `{ question, documentIds?, chatId?, regenerate? }` → `{ chatId }` |
| `GET /api/chat/history`, `GET`/`PATCH`/`DELETE /api/chat/:id` | Conversations |

An answered message looks like `{ status: "answered", content: "... [1]", sources: [{ ref, document, page, passage, chunk, excerpt }] }`. `status: "insufficient"` means the documents do not contain the answer (no sources). Error codes: 400 input · 403 host, origin or admin · 404 not found · 409 duplicate, limit reached, nothing indexed, or model mismatch · 413 too large · 415 unsupported type · 422 unreadable · 429 rate limit or free quota · 502/503/504 provider problem.

## 13. Automated tests
```bash
npm ci --include=dev
npm run lint
npm test                 # backend (node:test) + frontend (vitest)
npm run build
npm run test:live        # OPTIONAL live check against real Ollama or Cloudflare; "NOT EXECUTED" (exit 2) without credentials
```
`npm test` never contacts Cloudflare or Ollama: a local fake HTTP server imitates their APIs, while Express, sessions, multer, extraction (unpdf/mammoth), chunking, SQLite and FAISS are real. It covers PDF/DOCX/TXT upload, 384-dimension vectors, FAISS retrieval and citations, absent answers, session isolation, restart/missing-file handling, quota errors without retry, daily ceilings, admin protection, production routing and a real `node src/server.js` process started Render-style. What it cannot prove is that Cloudflare accepts the requests; that is exactly what `npm run test:live` checks.

## 14. Project structure
```
src/            server.js, app.js (routes, security, SPA), config.js, store.js
  middleware/   security, upload, errors
  routes/ controllers/   thin HTTP layer
  services/     cloudflare, ollama, budget, sessions, documentService, ingest, extraction, rag, vectorIndex, chatService, settingsService, structured
client/         React + Vite + Tailwind app
test/           unit, integration, helpers (fake Cloudflare, fake Ollama, document generators)
scripts/        live-test.js
render.yaml     Render Free blueprint
```

## 15. Troubleshooting
| Symptom | Fix |
|---|---|
| "Cloudflare not configured" pill / "Configuration required" | Set `CLOUDFLARE_ACCOUNT_ID` (32 characters) and `CLOUDFLARE_API_TOKEN`, redeploy. |
| "Cloudflare rejected the API token (HTTP 401)" | Token wrong or revoked: create a new Workers AI token. |
| "Cloudflare denied the request (HTTP 403)" | Token lacks the Workers AI permission for this account. |
| "daily allocation is used up" (429) | Wait for 00:00 UTC. Nothing was charged. |
| "daily free-usage limit" | The app's own ceiling; raise `DAILY_*_LIMIT` only if you are sure of your allocation. |
| Documents vanished | Temporary storage: the service restarted or slept. Upload again. |
| First request very slow on Render | The free service was asleep; wait about a minute. |
| Ollama not running / model missing | Start Ollama; `ollama pull llama3.2:3b` and `ollama pull nomic-embed-text`. |
| "Indexed with a different embedding model" | Click **Re-index** on the document (happens after switching provider on the same `DATA_DIR`). |
| `Refusing to listen on "0.0.0.0"` | Set `ALLOW_REMOTE_ACCESS=true` (Render blueprint already does). |
