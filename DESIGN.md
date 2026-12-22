# chatluna-kb-v3 — Architecture & Faithful UI Migration Spec (M3)

> **Role**: WHAT（纯 v2 基建私人知识库；零打扰、窄召回、彩票式增益；彻底消灭 Go sidecar / Docker / iframe 套壳）。
> **Verified M0 Baseline**: On the reference dataset (`8,732 × 768` unit vectors, `@chatluna/vector-luna` v1.0): `exact: true` achieves **p50 = 2.36ms, p95 = 2.63ms, max = 5.27ms, Recall = 1.000** (vs `exact: false` max spike `165.93ms`). **Lock `exact: true` as default.**
> **Live `weknora.db` Verified Counts** (2026-12-21): `knowledge_bases: 8`, `knowledges: 1,006`, `chunks: 11,252`, `lite_embeddings: 8,732`, `chunk_images: 17`, `resources: 1,033`.

## 1. Backend Contract (Unified 2 Tables)

### 1.1 Database Tables (`ctx.model.extend`)
1. **`kb_documents`** (documents + inline image assets + ingestion queue in one table):
   - `id` (PK), `kb_id`, `title`, `file_name`, `source_path`, `content_sha256`, `storage_id`
   - `kind`: `'text' | 'image' | 'pdf'`
   - `parent_doc_id`, `anchor_chunk_index` (cover = `-1`)
   - `mime`, `byte_size`, `width`, `height`
   - `status`: `'pending' | 'processing' | 'completed' | 'failed' | 'pending_transcribe'`
   - `error_message`, `chunk_count`, `char_count`, `toc_json`, `meta_json`
   - `doc_date` (`YYYY-MM-DD`, calendar layer), `effective_from`, `effective_until`, `created_at`, `updated_at`
2. **`kb_chunks`**:
   - `id` (PK), `kb_id`, `doc_id`, `chunk_index`, `section_title`, `heading_path`, `heading_level`, `page_no`
   - `context_prefix` (zero-LLM `[title | heading_path | doc_date]`)
   - `char_count`, `content`

Original files stored content-addressed at `blobs/<sha256>.<ext>` (safe MIME magic-byte check; reject drive paths, UNC, `..` traversal).

### 1.2 Lazy Indexing Threshold (Single Canonical Rule)
- Tables are created immediately on startup (zero idle cost).
- Chunking + BM25 inverted index + vectorization run ONLY when **`docs > 50 || totalChars > 200_000`** (or explicit `rebuild_index`). Below threshold, only persist `kb_documents` + `blobs/`.

### 1.3 Cross-Platform Worker Parser (`src/parser-worker.ts`)
- Runs in `node:worker_threads` (default `concurrency = 2`), hard timeout **30s normal / 180s OCR**, terminating wedged workers via `worker.terminate()`.
- **Tier 1 (pure JS)**: `.md`, `.txt`, `.csv`, `.json`, `.yaml`, `.html`, source code.
- **Tier 2 (pure JS ZIP + XML with Zip-Bomb guard ≤ 50MB / ≤ 2000 entries)**: `.docx`, `.xlsx`, `.pptx`, `.xmind`.
- **Tier 3 (PDF / Images)**: Basic text PDF extraction in worker; scanned PDFs/images mark `pending_transcribe`. **All `ctx.chatluna.embed` / VLM calls happen strictly on main thread via `postMessage` bridge.**
- Inline images replaced with `[[kb-img:<assetId>]]` (excluded from vectors & default BM25). Shared token parser (`src/obsidian.ts`) extends the placeholder with optional `|<width 1-4096>` / `|<width>x<height>` / `|<alt ≤200>`; ingest rewrites resolvable Obsidian embeds (`![[target]]`, relative `![alt](附件/foo.png)`) to this token while keeping the original blob unchanged.
- **Obsidian compatibility**: top-level YAML frontmatter (≤16 KB) extracts `tags` / `date` (→ `doc_date`) / `aliases` / props into `meta_json.obsidianFrontmatter`; `%%comments%%` are stripped from indexed chunk text only; asset resolution follows doc child `obsidianRef`/`file_name` → same folder + `附件`/`attachments`/`assets` → KB-wide unique basename (case-insensitive, URL-decoded), ambiguous/missing stay unresolved. Export via `GET /api/kb/:kbId/documents/:docId/export?format=obsidian` (optional `download=1`, `manifest=1`) re-emits `![[附件/<fileName>|<spec>]]` plus frontmatter and an attachments manifest; ACL failures return `404 NOT_FOUND`.

### 1.4 Retrieval, Reuse & Contracts
- Reuse verbatim from `.refs/kb-src/`: `rerank.mjs` (3.5s timeout + circuit breaker + fail-open), `policy/acl.mjs`, `policy/scope.mjs`.
- **Vector ID contract**: namespace `kb:<kbId>`, id `kb:<kbId>:<chunkId>`, payload includes `{ docId, effectiveFrom, effectiveUntil }`.
- **Safe deletion**: Query exact existing `chunkId` list from `kb_chunks` before calling `ctx.vector.remove(...)`; delete DB rows + refcount-0 blobs afterward.
- **Date validity**: `as_of_date` strictly checks `effective_from <= as_of < effective_until` (half-open interval).
- **Hybrid retrieval**: Cached `@chatluna/search-text` `tokenize()` inverted BM25 + `ctx.vector` cosine ascending → RRF (`1/(60+rank)`), query capped at 512 chars / 64 terms. Embed failure degrades transparently (`degraded: true, reason: 'embed_unavailable'`).
- **Tools** (supports `toolPrefix`, default `kb_`):
  - `kb_read`: `probe` (fast lexical/BM25 gate, ≤ 10ms, zero-hit exits quietly), `search` (`k = 5..8`), `toc`, `read`, `links` (`[[Target#Heading|Alias]]` regex at runtime), `assets`, `list_docs`, `list_kbs`.
  - `kb_write`: `ingest_file`, `ingest_text`, `ingest_url`.
  - `kb_manage`: `delete_doc`, `reparse`, `rebuild_index` (`requireActionLevel(4)`).
- **Soft Services**:
  - `ctx.provide('kb_service', { getDocBrief(docId, scope) })` (ACL-filtered, returns `undefined` if unauthorized).
  - Soft-register `kb` layer (`slate`, `scope: 'global'`) into `ctx.get('calendar')`.
- **Asset Route**: `GET /api/kb/:kbId/assets/:assetId` — ACL enforced, **unauthorized returns 404** (never 403 leak).
- **Obsidian Ingest/Export**: `/api/kb/ingest/file` and `/ingest/text` accept `folderPath` / `sourcePath` / `onDuplicate=skip|update` (`/ingest/text` also `tags`); `/ingest/zip` imports attachments first and supports `onDuplicate=update` with `status: 'updated'`. Standards and generic external sync workflow: [`skills/kb-obsidian-sync/SKILL.md`](../../skills/kb-obsidian-sync/SKILL.md).
- **0-Recompute Migration**: `scripts/migrate-from-weknora-lite.mjs --src <weknora.db> [--kb <id>] [--apply]` (dry-run default; reads `knowledge_bases`, `knowledges`, `chunks`, `lite_embeddings`, `chunk_images`; zero Embedding API calls!).

## 2. Frontend Strategy (Faithful Stack Migration to v2)

User explicitly requested: **keep existing `chatluna-plugin-kb` visual layout and workflows essentially identical, completely migrated from legacy 181KB vanilla `web/client.js` to ChatLuna v2 React 19 TSX + `@chatluna/ui-kit` + `locales/{zh,en}.yml`.**
- Migrate page views faithfully into clean TSX modules using `@chatluna/ui-kit` (`Button`, `Input`, `Dialog`, `Tabs`, `Badge`, `Card`, `Select`, `Table`, `ScrollArea`, `Progress`, `Tooltip`, `Empty`, `Alert`):
  - Knowledge Base selector/sidebar + stats header (doc count, chunk count, vector count, index status badge).
  - Document list + status pills (`completed`, `pending`, `processing`, `failed`, `pending_transcribe`), upload/ingest text/URL actions, delete/reparse/rebuild triggers.
  - Document reader drawer/pane with TOC outline, chunk inspector, inline `[[kb-img:<assetId>]]` rendering, wiki-link navigation.
  - Retrieval test panel (`probe` + `search` with BM25/vector/RRF scores & `degraded` badge).
  - Settings / Engine status panel (threshold, `exact: true`, `toolPrefix`, migration readiness).
- Route registered via `ctx.slots.route` (`/kb`), `locales/zh.yml` + `locales/en.yml`.

## 3. File Structure
```text
packages/chatluna-kb-v3/
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts          # Entry: Config, inject, apply
│   ├── types.ts          # 2-table & wire contract types
│   ├── policy/           # Ported/typed from .refs/kb-src/policy/{acl,scope}.mjs
│   ├── rerank.ts         # Ported/typed from .refs/kb-src/rerank.mjs
│   ├── security.ts       # Path traversal / magic-byte MIME / Zip-Bomb guards
│   ├── bm25.ts           # Cached inverted BM25 using @chatluna/search-text tokenize
│   ├── chunker.ts        # Heading-aware Markdown/text chunker + context_prefix
│   ├── parser-worker.ts  # worker_threads 3-tier parser
│   ├── store.ts          # kb_documents + kb_chunks + blobs/<sha256>.<ext>
│   ├── service.ts        # KbService (lazy threshold, hybrid search, probe, safe delete, calendar layer)
│   ├── tools.ts          # kb_read, kb_write, kb_manage
│   └── routes.ts         # /api/kb/* + ACL-404 asset route
├── client/
│   ├── index.ts          # ctx.locale.register + ctx.slots.route
│   ├── types.ts          # Wire contracts
│   ├── api.ts            # Typed fetch client
│   ├── page.tsx          # Faithful v2 migration of KB overview + doc workspace
│   ├── doc-viewer.tsx    # TOC, chunks, inline images, wiki-links
│   ├── search-panel.tsx  # Probe & hybrid search tester
│   ├── ingest-dialog.tsx # File / text / URL ingestion modal
│   ├── kb.css            # Token-driven styles aligned to @chatluna/ui-kit
│   └── locales/{zh,en}.yml
├── scripts/
│   └── migrate-from-weknora-lite.mjs
└── test/
    ├── kb-core.test.mjs  # 2-table CRUD, lazy threshold, safe delete, validity interval, security guards, probe/RRF
    └── worker.test.mjs   # Tier-1 parsing, Zip-Bomb guard, timeout termination
```
