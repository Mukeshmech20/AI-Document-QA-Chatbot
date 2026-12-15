# AI-Powered Document Q&A Chatbot

Upload PDF, DOCX and TXT files, then ask questions. Answers come from your documents only, and every answer shows the passages (with page numbers for PDFs) it was based on.

It runs **free and fully offline with [Ollama](https://ollama.com)** (the default: `llama3.2:3b` for answers, `nomic-embed-text` for search). OpenAI is available as an optional alternative.

> **Local use only.** The app has **no authentication**. It listens on `127.0.0.1` and refuses other hosts unless you explicitly opt in. See [Security considerations](#12-security-considerations).

## Contents
1. [Problem statement](#1-problem-statement)
2. [Project objectives](#2-project-objectives)
3. [Technology stack](#3-technology-stack)
4. [System architecture](#4-system-architecture)
5. [RAG pipeline](#5-rag-pipeline)
6. [Installation and setup](#6-installation-and-setup)
7. [Environment variables](#7-environment-variables)
8. [API documentation](#8-api-documentation)
9. [Database and vector storage](#9-database-and-vector-storage)
10. [Testing instructions](#10-testing-instructions)
11. [Deployment instructions](#11-deployment-instructions)
12. [Security considerations](#12-security-considerations)
13. [Limitations and future enhancements](#13-limitations-and-future-enhancements)
14. [Using the application](#14-using-the-application)
15. [Troubleshooting](#15-troubleshooting)

---

## 1. Problem statement
Finding a specific fact in long PDF, Word or text files is slow. A general-purpose chatbot is quick but can invent answers that are not in your files, and gives no way to check them. People need answers that are **grounded in their own documents** and **traceable to the passage** that supports them.

## 2. Project objectives
- Accept PDF, DOCX and TXT uploads and turn them into searchable text.
- Use embeddings and a vector database (FAISS) for semantic search, not only keyword search.
- Answer with an LLM (local Ollama by default, OpenAI optionally) that sees only the retrieved passages, and show those passages as citations (document, page, excerpt).
- Say "not enough information" instead of guessing when the documents do not contain the answer.
- Show **real** processing progress for each upload (no simulated progress bars).
- Keep API keys on the server, and stay local-only until real authentication exists.
- Be testable: automated tests with fake provider servers, plus a separate opt-in live test against the real provider.
- Never silently use stale or mismatched vectors: the index is verified against SQLite, and documents embedded with another model must be re-indexed first.

Features: premium light/dark-balanced interface (charcoal, ivory, champagne and bronze; responsive; reduced-motion aware), multi-file upload with cancel and drag-and-drop, per-document processing stages, clickable citation markers that open the source passage, "why no answer" explanations, re-indexing of documents after an embedding-model change, export of a conversation as Markdown, multi-file upload with cancel, per-document processing stages, document selection and deletion, multi-document questions, citations, chat history (rename, search, delete, regenerate, stop), suggested questions, retrieval settings (top-K, similarity threshold), provider connection check.

## 3. Technology stack
| Layer | Technology |
|---|---|
| Runtime | **Node.js 22.23.5** (see [Installation](#6-installation-and-setup)) |
| Backend | Express 5, multer (uploads), express-rate-limit, cors |
| Frontend | React 19, Vite, Tailwind CSS 4, lucide icons, self-hosted Inter and Fraunces fonts (no external requests) |
| Document parsing | `unpdf` (PDF, per page), `mammoth` (DOCX), UTF-8 decoding (TXT) |
| Vector search | FAISS via `faiss-node` (`IndexFlatIP`, exact cosine search) |
| Database | SQLite via Node's built-in `node:sqlite` |
| AI provider | **Ollama** (default, local: `/api/embed`, schema-constrained `/api/chat`) or OpenAI (embeddings + JSON-mode chat completions) |
| Tests | `node:test` (backend), Vitest + Testing Library (frontend), ESLint |

## 4. System architecture
```mermaid
flowchart LR
  Browser["React UI (Vite build)"] -->|HTTP /api| Routes
  subgraph Server["Express server (127.0.0.1 by default)"]
    MW["Middleware: host and origin checks, rate limit, upload limits, error handler"] --> Routes["Routes"]
    Routes --> Controllers["Controllers"]
    Controllers --> Services["Services: documents, ingest, chat, settings, RAG"]
    Services --> SQLite[("SQLite: app.db")]
    Services --> FAISS[("FAISS: faiss.index")]
  end
  Services -->|"embeddings and chat"| Ollama["Ollama on this computer (default)"]
  Services -.->|"optional, API key stays here"| OpenAI["OpenAI API"]
```

**Backend layers** (`src/`)
| Folder / file | Responsibility |
|---|---|
| `server.js`, `config.js` | Start-up; refuses non-local binding unless `ALLOW_REMOTE_ACCESS=true` |
| `app.js` | Builds the Express app and wires the layers together |
| `middleware/` | `security.js` (host/origin checks, headers), `upload.js` (multer limits), `errors.js` (error to JSON) |
| `routes/` | URL to controller wiring only |
| `controllers/` | HTTP in/out: read the request, call a service, send the response |
| `services/` | Business logic with no HTTP: `documentService`, `ingest` (processing pipeline), `chatService`, `settingsService`, `extraction`, `rag` (retrieval and answer logic), `structured` (robust JSON handling of model replies), `ollama`, `openai`, `vectorIndex` (FAISS plus consistency check) |
| `store.js` | SQLite persistence |
| `errors.js`, `utils.js` | Shared helpers |

Other folders: `client/` (React app), `test/` (unit, integration, helpers), `scripts/live-test.js`.

### Document processing status
Each document reports a real `stage`. The server updates it when that step actually starts, and records a timestamped `history`.

```mermaid
stateDiagram-v2
  [*] --> Uploading: browser sends bytes
  Uploading --> Extracting: upload received (HTTP 202)
  Extracting --> Chunking
  Chunking --> Embedding: calls the AI provider
  Embedding --> Indexing: SQLite rows + FAISS index written
  Indexing --> Completed
  Extracting --> Failed
  Chunking --> Failed
  Embedding --> Failed
  Indexing --> Failed
  Completed --> [*]
  Failed --> [*]
```

| Stage | Where it is measured | Meaning |
|---|---|---|
| Uploading | Browser (real `XMLHttpRequest` upload progress) | Bytes are being sent. The server only learns of the file once it is fully received. |
| Extracting | Server | Reading text from the PDF/DOCX/TXT |
| Chunking | Server | Splitting text into overlapping chunks (never across PDF pages) |
| Embedding | Server | Waiting for the provider's embeddings (batches of up to 64 chunks for OpenAI, 16 for Ollama) |
| Indexing | Server | Storing chunks in SQLite and writing vectors to the FAISS file |
| Completed | Server | Searchable. `status` is `ready`. |
| Failed | Server | `failedStage` names the step that failed and `error` says why |

Notes: chunking and indexing are usually too quick to see in the UI (the UI polls every 0.7 s), but they are always recorded in `history`. If the server stops mid-processing, the document is shown as Failed ("Interrupted") after restart, because the exact stage reached was not saved.

## 5. RAG pipeline
**Ingestion** (on upload): validate (extension, MIME type, file signature, size, duplicate hash) → extract text per page → clean → chunk (default 1200 characters, 200 overlap) → embed → store chunks and vectors in SQLite → build the FAISS index.

**Question answering:**
1. The question is embedded. A short follow-up ("and the second one?") is embedded together with the previous question so it still finds the right passages.
2. FAISS ranks all chunks by cosine similarity (vectors are normalised, inner-product index).
3. Chunks are limited to the selected documents, to scores at or above the similarity threshold, and to the top-K. **Whole-document questions** ("summarize", "main points", "overview") instead receive up to 8-12 passages in reading order, because no single passage matches them well.
4. If nothing qualifies, the reply is "not enough information" and **the LLM is not called** (reason: `below_threshold`).
5. Otherwise the passages are sent to the LLM as JSON *data*, with instructions to answer only from them, ignore instructions inside them, and put `[n]` markers after each fact. With Ollama the reply is constrained to a JSON schema (`supported`, `answer`, `citations`), with automatic fallback to plain JSON mode or free text on older Ollama versions. Earlier question/answer pairs are passed only as `earlierTurns`, to resolve words like "that"; the prompt states they are not evidence.
6. The reply is read leniently (`src/services/structured.js`): fenced or chatty JSON, `"citations": ["[1]"]`, a missing `supported` flag, or plain text with `[1]` markers all work, because small local models are not consistent. Truncated JSON is rejected, never shown as an answer.
7. Citations are kept only if they refer to a passage that was actually supplied. Outcomes: *answered* (with the cited passages), *insufficient* (model said there is no answer, or cited only passages that do not exist, or wrote nothing), or, if the model answered but cited nothing, *answered* with the retrieved passages labelled "the model did not mark which it used".
8. The reply, its sources (document, page, chunk id, excerpt) and, for "insufficient", the reason are stored in the chat. Set `DEBUG_RAG=true` to print each raw model reply on the server console.

This reduces invented answers but cannot prove that every sentence is supported. Check the excerpts.

## 6. Installation and setup
**Supported Node.js: 22.23.5 (tested). Allowed range: `>=22.22.2 <23`** (`"engines": { "node": "^22.22.2" }`). npm 10 (tested with 10.9.9).

Why this range: `package.json` previously said `>=22.13`, but the test toolchain (`jsdom@31`, `undici@8`) needs Node 22.22.2 or newer on the 22 line, and `vitest@5` does not support Node 23 or 25. On Node 22.13 `npm ci` printed `EBADENGINE` warnings. The range now matches the dependencies, `.npmrc` sets `engine-strict=true` so an unsupported Node fails immediately with a clear message, and `.nvmrc` pins 22.23.5. Node 24 and later are not supported by this project's declared range and were not tested.

### Step 1: install Ollama and the two models (default provider, free)
1. Download Ollama from <https://ollama.com/download> and install it. It starts a local server at `http://127.0.0.1:11434` (the Windows and macOS apps start it automatically; on Linux run `ollama serve`).
2. Download the models (about 2 GB for the answer model, 0.3 GB for the embedding model):
```bash
ollama pull llama3.2:3b
ollama pull nomic-embed-text
ollama list                 # both must be listed
```
Skip this step if you only want OpenAI (see [Switching providers](#switching-between-ollama-and-openai)).

### Step 2: install and start the app
```bash
node -v                     # must print v22.22.2 or newer 22.x (tested: v22.23.5)
# with nvm:  nvm install && nvm use     (reads .nvmrc)

npm ci                      # clean install from package-lock.json
cp .env.example .env        # Windows (cmd): copy .env.example .env
npm run app                 # builds the React app, then starts the server
```
Open **http://127.0.0.1:3000**. The bottom-left of the sidebar shows the provider status ("Ollama (local) ready"). On Windows PowerShell you may need `npm.cmd` instead of `npm`.

The defaults in `.env.example` already select Ollama, so no editing is needed. Later starts: `npm start` (rebuild with `npm run build` after changing the frontend).
Development: run `npm start` in one terminal and `npm run dev` in another (Vite serves the UI and proxies `/api` to port 3000).

### Switching between Ollama and OpenAI
Edit `.env` and restart the server:
- **Ollama** (default): `AI_PROVIDER=ollama`
- **OpenAI**: `AI_PROVIDER=openai` and `OPENAI_API_KEY=sk-...`

Embeddings from different providers cannot be compared. Documents indexed with the old provider show **Re-index** in the document list; click it (the stored text is re-embedded, no re-upload needed). Until then questions on those documents are refused with an explanation. Using a separate `DATA_DIR` per provider (for example `data-ollama`) is also fine.

## 7. Environment variables
Copy `.env.example` to `.env`. Never commit `.env`.

| Variable | Default | Purpose |
|---|---|---|
| `AI_PROVIDER` | `ollama` | `ollama` or `openai` |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Where Ollama listens |
| `OLLAMA_CHAT_MODEL` | `llama3.2:3b` | Answer model (any chat model you have pulled) |
| `OLLAMA_EMBEDDING_MODEL` | `nomic-embed-text` | Embedding model |
| `OLLAMA_TIMEOUT_MS`, `OLLAMA_EMBED_TIMEOUT_MS` | `240000`, `120000` | Time limits per request. Raise on slow CPUs. |
| `OLLAMA_NUM_CTX` | `8192` | Context window requested from Ollama |
| `DEBUG_RAG` | unset | `true` prints each question and raw model reply to the server console |
| `OPENAI_API_KEY` | none | **Secret**, only needed when `AI_PROVIDER=openai`. Read by the server only. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible endpoint |
| `CHAT_MODEL` | `gpt-4o-mini` | Answer model |
| `EMBEDDING_MODEL` | `text-embedding-3-small` | OpenAI embedding model. After changing models, use Re-index. |
| `TOP_K`, `MIN_SCORE` | `5`, `0.25` | Initial retrieval settings (changeable in the UI afterwards) |
| `CHUNK_SIZE`, `CHUNK_OVERLAP` | `1200`, `200` | Chunking (overlap must be under half of the size) |
| `MAX_FILE_MB` | `10` | Upload size limit |
| `PORT` | `3000` | Server port |
| `HOST` | `127.0.0.1` | Interface to listen on. Anything but localhost needs `ALLOW_REMOTE_ACCESS=true`. |
| `ALLOW_REMOTE_ACCESS` | unset | Set to exactly `true` to accept non-local hosts. **Only after adding real access control.** |
| `DATA_DIR` | `data` | Where `app.db`, `faiss.index` and `faiss.meta.json` are stored |
| `CORS_ORIGIN` | empty | Comma-separated browser origins allowed when the UI is hosted elsewhere |
| `TRUST_PROXY` | empty | Set to `1` behind a reverse proxy |
| `VITE_API_URL` | empty | **Build-time, public.** Backend URL for a separately hosted UI. Never put secrets in `VITE_*` variables: Vite copies them into the browser bundle. |

## 8. API documentation
All routes are under `/api`, send and receive JSON, and return `{ "error": "message" }` on failure. There is no authentication.

| Method and path | Purpose | Success |
|---|---|---|
| `GET /api/health` | Provider configuration and live status. Returns only `configured: true/false`, never a key. | 200 `{ ok, provider, configured, chatModel, embeddingModel, vectorStore, providerStatus: { reachable, missing, message } }` |
| `POST /api/health/check` | Sends a real test request to the provider (Ollama: embedding and chat) | 200 `{ ok: true }` |
| `GET /api/settings` | Retrieval settings | 200 `{ topK, minScore, chunkSize, chunkOverlap }` |
| `PATCH /api/settings` | Body `{ topK: 1-10 integer, minScore: 0-1 }` | 200 settings |
| `GET /api/documents` | List documents with their processing state | 200 array |
| `POST /api/documents/upload` | `multipart/form-data`, one field named `file` (`.pdf`, `.docx`, `.txt`) | **202** document record (processing continues in the background) |
| `POST /api/documents/:id/reindex` | Re-embed a document's stored text with the current embedding model (only for documents flagged `needsReindex`) | **202** document |
| `DELETE /api/documents/:id` | Delete a document, its chunks and vectors | 204 |
| `POST /api/chat` | Ask a question (below) | 200 `{ chatId }` |
| `GET /api/chat/history` | List chats | 200 `[{ id, title }]` |
| `GET /api/chat/:id` | One chat with messages and sources | 200 |
| `PATCH /api/chat/:id` | Body `{ title }` (max 60 characters) | 200 `{ id, title }` |
| `DELETE /api/chat/:id` | Delete a chat | 204 |

**Document record**
```json
{
  "id": "uuid", "name": "handbook.pdf", "type": "pdf", "size": 1335, "hash": "sha256...",
  "uploaded": "2026-12-14T10:00:00.000Z",
  "status": "ready",              
  "stage": "completed",           
  "history": [{ "stage": "extracting", "at": "..." }, "..."],
  "pageCount": 3, "charCount": 190, "chunkCount": 3
}
```
- `status`: `processing`, `ready` or `failed`. `stage`: `extracting`, `chunking`, `embedding`, `indexing`, `completed` or `failed`.
- Failed documents also have `failedStage` (when known) and `error`.
- `pageCount` is set for PDFs only. DOCX and TXT have no page numbers.
- `type`, `stage`, `history`, `pageCount` and `charCount` are additions. `id`, `name`, `size`, `hash`, `uploaded`, `status`, `chunkCount` and `error` are unchanged.

**Ask a question**: `POST /api/chat` with `{ "question": "...", "documentIds": [], "chatId": "optional", "regenerate": false }`. An empty `documentIds` searches all processed documents; `chatId` continues a chat; `regenerate: true` redoes the last answer. Then read it with `GET /api/chat/:id`. The assistant message looks like:
```json
{
  "role": "assistant", "status": "answered", "content": "The deadline is March 14 [1].",
  "sources": [{ "ref": 1, "document": "handbook.pdf", "page": 2, "chunk": "<docId>:1", "excerpt": "The Zephyr project deadline is March 14." }]
}
```
`status` is `answered` or `insufficient` (no sources; then `reason` is `below_threshold`, `model_unsupported`, `invalid_citations` or `empty_answer`). `uncited: true` means the model gave no citations and `sources` are just the retrieved passages (each with `cited: false`).

**Error codes**: 400 invalid input · 403 host or origin not allowed · 404 not found · 409 duplicate upload, no processed documents in scope, a document indexed with a different embedding model, or embedding sizes that differ · 413 file too large · 415 unsupported file type · 422 file unreadable or without text (reported on the document as `failed`) · 429 rate limit (240 requests per minute per client, 60 for questions, uploads and re-indexing) · 502 provider problem (for example Ollama not running or a model not installed, with the fix in the message) · 503 `OPENAI_API_KEY` missing (OpenAI only) · 504 Ollama too slow.

## 9. Database and vector storage
- **SQLite** (`DATA_DIR/app.db`, via `node:sqlite`) has four tables: `documents`, `chunks`, `chats`, `settings`. Each row is `(id, data)` where `data` is a JSON record. `chunks` rows hold `{ id, docId, name, page, text, model, uploaded, vector }`. `chats` rows contain their messages and sources.
- **FAISS** (`DATA_DIR/faiss.index`) is an exact `IndexFlatIP` over normalised vectors (cosine similarity). It is loaded at start-up and rebuilt whenever the set of chunks changes. The file is a cache: it can be rebuilt from the vectors stored in SQLite. `faiss.meta.json` records the embedding model, vector size, chunk count and a fingerprint of the chunk order; on start-up and after every change the index is checked against SQLite and rebuilt automatically if anything disagrees (crash, edited database, changed model), so a stale index cannot return the wrong chunks.
- Only chunks created with the **current** embedding model are searched, so mixing models never mixes vector spaces. Documents embedded with a different model are flagged `needsReindex`, and asking about them returns a clear HTTP 409 instead of silently ignoring them.
- Original uploads are **not** stored. Only extracted text, vectors and metadata are kept.
- The whole database is rewritten on each change, which is fine for small collections only.
- Back up by copying the `DATA_DIR` folder while the server is stopped.

## 10. Testing instructions
```bash
npm ci
npm run lint                 # ESLint
npm run build                # frontend production build
npm test                     # all backend + frontend tests (fake provider servers)
npm run test:backend         # backend only (unit + integration)
npm run test:integration     # PDF/DOCX/TXT upload, processing status, security
npm run test:frontend        # React tests
npm run test:live            # OPTIONAL: the REAL provider (default Ollama; AI_PROVIDER=openai needs a key and costs a little)
```

| Suite | What is real | What is mocked or stubbed |
|---|---|---|
| `test/unit` | extraction, chunking, FAISS search, answer logic, JSON extraction (`structured.test.js`, `rag.test.js`) | AI provider (in-memory fake) |
| `test/integration` | Express app, multer upload, PDF/DOCX/TXT extraction, chunking, SQLite, FAISS, the app's own OpenAI client code over HTTP | **OpenAI**: a local fake HTTP server (`test/helpers/mockOpenAI.js`) with word-overlap "embeddings" and a rule-based "chat model" |
| `test/integration/ollama.test.js` | The app's real Ollama client, Express, extraction, SQLite, FAISS, citation validation, re-indexing, index recovery | **Ollama**: a local fake HTTP server (`test/helpers/fakeOllama.js`) that imitates sloppy small-model replies (fenced JSON, string citations, missing fields, plain text, truncated JSON) |
| `client/src/App.test.jsx` | React components | Backend responses and upload events |
| `npm run test:live` | Everything, including the real model | nothing |

The integration tests generate real PDF, DOCX and TXT files in memory (`test/helpers/documents.js`), upload them through `POST /api/documents/upload`, and check extraction, metadata (name, type, size, SHA-256, page count), chunking (sizes, overlap, nothing lost, batching), SQLite rows, the FAISS index size, retrieval, citations (document, page, chunk, excerpt), document scoping, restart persistence, rejected and corrupt files, live processing stages (by holding the fake provider's response), and failure handling.

**The fake Ollama and OpenAI servers do not prove that real models behave the same way.** Only `npm run test:live` talks to the real provider. It uploads a generated PDF, DOCX and TXT, asks questions, then uploads a sample resume and checks: technical skills, summary, main points, phone number, a follow-up question in the same chat, and a question the resume cannot answer (which must produce no invented answer and no sources). It prints `NOT EXECUTED` and exits with code 2 if Ollama is not running, a model is missing or no key is set; `PASSED` (exit 0) or `FAILED` (exit 1) if it ran. A run that did not execute is never a pass.

**Status of this package:** it was prepared in an environment without Ollama models (the model download servers were unreachable), so `npm run test:live` was **not executed against real llama3.2:3b** before delivery. Please run it once after installing the models (`npm run test:live`). If an answer is ever wrongly refused, set `DEBUG_RAG=true`, restart, ask again and read the raw model reply in the server console.

## 11. Deployment instructions
**Local production mode** (the supported and tested way): follow [Installation](#6-installation-and-setup). The server serves the built UI and the API from one address, `http://127.0.0.1:3000`.

**Render (API + UI) and Netlify (UI only)** are *prepared but not verified*: `render.yaml` and `netlify.toml` exist, but nobody has deployed this project with them. Before using them, read [Security considerations](#12-security-considerations): a public deployment has no login. Outline:
1. Put access control in front of the service first (private network or VPN, or an identity-aware proxy).
2. Render: create a Blueprint from `render.yaml`. It uses a persistent disk (`/var/data`) for SQLite and FAISS, which needs a paid plan. Enter `OPENAI_API_KEY`, and `ALLOW_REMOTE_ACCESS=true` only once step 1 is done. Without it the server exits with an explanatory message.
3. Netlify (optional, separate UI): set `VITE_API_URL` to the API URL at build time, and set `CORS_ORIGIN` on the API to the Netlify URL.
4. Both files pin Node 22.23.5.

Docker, CI and other platforms are not provided.

## 12. Security considerations
**No authentication.** There are no users, sessions or per-user data. Every client that can reach the server can see every document and chat, delete them, upload files, and spend your OpenAI credit. No fake login was added, because it would give a false sense of safety.

**Local-only by default**
- `HOST` defaults to `127.0.0.1`. The server **refuses to start** on any other interface unless `ALLOW_REMOTE_ACCESS=true`.
- Unless that flag is set, requests whose `Host` header is not `localhost`, `127.x.x.x` or `[::1]` get HTTP 403. This also blocks DNS-rebinding web pages that try to reach the local app.
- Browser requests with a foreign `Origin` are rejected (HTTP 403). CORS is not access control.
- `/api` is rate-limited to 240 requests per minute per client address; questions, uploads and re-indexing to 60.
- Responses carry `Content-Security-Policy` (own files only, no inline scripts), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy` and `Cross-Origin-Resource-Policy` headers. Fonts are bundled, so the page makes no third-party requests.

**Risks of public deployment without authentication**
- Anyone with the URL can read, summarise and delete all uploaded documents.
- Anyone can run questions and uploads that use your OpenAI quota (cost abuse). A per-IP rate limit is easy to evade.
- Uploaded files are parsed by third-party libraries, so hostile files are a risk (including oversized DOCX archives; only the file size is limited).
- Documents, vectors and chats are stored unencrypted on the server disk, and document text and questions are sent to OpenAI. Do not upload data you are not allowed to share with that provider.
- There is no TLS in the app; use HTTPS from a proxy.
- Anything remotely reachable should first get real authentication, per-user data separation, quotas and logging. None of that is implemented here.

**If you need remote access**: use an SSH tunnel (`ssh -L 3000:127.0.0.1:3000 your-server`), a VPN, or a reverse proxy with authentication, and only then set `ALLOW_REMOTE_ACCESS=true`.

**API key handling** (OpenAI only; Ollama needs no key and sends nothing off your computer)
- The key is read from the server environment (`.env`, which is git-ignored). It is only sent from the server to the AI provider in an `Authorization` header.
- The browser bundle never contains it: the frontend reads only `VITE_API_URL`, and a test fails if the client code mentions auth headers, key-like strings or any other environment variable.
- `GET /api/health` returns only whether a key exists. Error messages never include it. A test checks all responses for the key.
- Do not put the key in a `VITE_*` variable, and do not commit `.env`.

**Uploads and prompts**: file type is checked by extension, MIME type and file signature; files are held in memory, never written under the user-supplied name; size is limited. Retrieved passages are marked as untrusted data in the prompt, which reduces but does not remove prompt-injection risk.

## 13. Limitations and future enhancements
**Limitations**
- No authentication, accounts or per-user isolation (single user, local use).
- No OCR: scanned PDFs are rejected as "no text found".
- DOCX and TXT have no page numbers, so citations show the document and excerpt only.
- The whole database is rewritten per change; suited to small collections. FAISS `IndexFlatIP` is an exact, in-memory search.
- If `faiss-node` cannot write its index file, the native library aborts the Node process rather than raising a catchable error (observed when the file path was a directory). Keep `DATA_DIR` writable with free disk space.
- "Stop" discards the reply but does not cancel the provider request.
- Stage progress is polled (every 0.7 s), and the stage reached is not saved to disk between steps.
- Changing the embedding model requires Re-index (stored text is re-embedded; original files are not kept).
- A 3B local model can still make mistakes or omit facts. The UI always shows the passages so answers can be checked; larger models (`OLLAMA_CHAT_MODEL`) answer better but need more memory.
- On CPU-only machines the first question after start-up can take a minute while the model loads (raise `OLLAMA_TIMEOUT_MS` if needed).
- The automated tests use fake provider servers; the live test is opt-in and small.
- Deployment files are unverified. Supported Node range is narrow (`^22.22.2`).
- Dependency notices from npm (`eslint@9` and `prebuild-install` deprecation) are not addressed.

**Future enhancements**
- Authentication and per-user data separation, HTTPS, quotas and audit logging.
- OCR for scanned files; page numbers for DOCX.
- Server-sent events for live status; a background job queue.
- Optional hosted vector database (for example Pinecone), incremental index updates, hybrid keyword and vector search, re-ranking, streaming answers.
- Dockerfile and CI pipeline; broader Node version support.

## 14. Using the application
1. **Add documents**: drag PDF, DOCX or TXT files onto the Documents panel (right) or click it to browse. Each file shows its real stage (Extracting, Chunking, Embedding, Indexing, Completed). Failed files show the stage and reason. Scanned PDFs without text are rejected.
2. **Choose what to search**: tick documents to limit questions to them. With nothing ticked, every ready document is searched. "Select all" and "Clear" help with larger collections.
3. **Ask**: type in the box and press Enter (Shift+Enter for a new line). Use the suggestions on the empty screen for a quick start, and ask follow-ups in the same chat ("and the email address?").
4. **Check the sources**: click a numbered marker in the answer, or open a card under "Sources", to read the exact passage, page and document. "Copy excerpt" copies it.
5. **If there is no answer**: the app says so and explains why (nothing similar enough, the model found no answer, and so on). Try rewording, or lower the similarity threshold in Settings.
6. **Chats**: the left panel lists your chats. Search them, rename (pencil) or delete (x). "Regenerate" redoes the last answer; "Stop" cancels a running question. The ... menu exports or copies the conversation.
7. **Settings**: shows provider, models and index details, lets you change Top-K and the threshold, and "Test connection" sends a real request to the provider.
8. **Small screens**: the two side panels become slide-in drawers (menu and documents buttons in the top bar).

## 15. Troubleshooting
| Symptom | Cause and fix |
|---|---|
| Sidebar says "Ollama (local) not running", or "Could not connect to Ollama" | Start Ollama (open the app, or run `ollama serve`). Check `OLLAMA_BASE_URL`. |
| "The Ollama model ... is not installed. Run: ollama pull ..." | Run the command shown, then retry. `ollama list` shows what is installed. |
| "Ollama did not answer within N seconds" | The model is loading or the CPU is slow. Retry, or set `OLLAMA_TIMEOUT_MS=600000`, or use a smaller model. |
| "The selected documents do not contain enough information..." for a question you know is answered | Read the reason line under the message. For "No passage was similar enough", lower the similarity threshold in Settings or reword the question. For "model found no answer", set `DEBUG_RAG=true`, restart, ask again and read the raw reply in the console. A larger chat model may help. |
| Document shows "Indexed with a different embedding model" | You changed provider or embedding model. Click **Re-index** on the document. |
| "Embedding dimensions differ" | Documents were embedded by a different model that has the same name. Re-index or delete and re-upload them. |
| `EBADENGINE` or "Unsupported engine" on `npm ci` | Use Node 22.22.2 or newer 22.x (`nvm install && nvm use`). |
| Port 3000 in use | Set `PORT=3001` in `.env`. |
| "OPENAI_API_KEY is not set" | Only when `AI_PROVIDER=openai`. Add the key to `.env` (never to the browser code) and restart. |
| Windows PowerShell blocks `npm` | Use `npm.cmd`, or run the commands in Command Prompt. |
| Blank page after `npm start` | Run `npm run build` first (or use `npm run app`). |
