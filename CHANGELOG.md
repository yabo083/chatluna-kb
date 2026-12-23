# Changelog

All notable changes to `chatluna-plugin-kb` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Waiting on upstream ChatLuna v2 infrastructure:
  - Persistent full-text search service (`ctx.fulltext`, [v2-mirror#1134](https://github.com/ChatLunaLab/v2-mirror/issues/1134)) to replace in-memory BM25 cache for 10k–50k+ document scale.
  - Structured pushdown `filter` & `stats(ns)` on `@chatluna/vector` ([v2-mirror#1135](https://github.com/ChatLunaLab/v2-mirror/issues/1135)).

## [3.0.0-alpha.4] - 2026-12-24 - Documentation & Marketplace Metadata

### Added
- Added standardized `CHANGELOG.md` (Keep a Changelog 1.1.0) and rewritten `README.md` covering v3 capabilities, supported formats, Bot tools, EG2 multimodal setup, and installation.
- Added ChatLuna v2 Plugin Marketplace manifest (`chatluna.category`, bilingual `chatluna.description`, `chatluna.service` dependencies, and structured bilingual `chatluna.changelog`) in `package.json`.
- Automated GitHub Release creation in `.github/workflows/publish.yml` alongside OIDC npm provenance publishing.

## [3.0.0-alpha.3] - 2026-12-24 - Performance, Robustness & Observability

### Performance
- **O(1) multi-file ingestion**: Eliminated per-file full-KB BM25 rebuilds on `ingestFile` / `reparseDoc` by keeping hot caches incrementally updated (600-doc KB hot ingest improved from `140.6 ms/file` to `4.1 ms/file`, **34× faster**).
- **Concurrent upload & parsing**: Moved SHA-256 hashing and worker parsing outside the per-KB serial lock, added bounded 3-lane concurrency for ZIP imports and WebUI batch uploads, enabled zero-copy `Transferable` buffers for parser workers, skipped unnecessary worker hops for raw images, and indexed `findDuplicateDocument` by `content_sha256`.
- **High-throughput vectorization**: Added cross-document vector batching (64–128 chunks/batch) and 2–3 lane pipelined concurrency for `rebuildVectors`, increased EG2 direct multimodal concurrency, and added jittered backoff retries with dynamic batch timeouts before tripping Node B cooldown.
- **Cross-KB cache & native vector filtering**: Raised `MAX_CACHED_KB_INDEXES` from `6` to `10` (≥ `MAX_CROSS_KB_SEARCH`) with a 120k total chunk memory budget, and wired framework-native `ctx.vector.search(..., { filter })` with backward compatibility for legacy `docId`-only vectors.

### Fixed
- Fixed `VectorSyncManager` crashing on >512-chunk documents in EG2 mode and timing out on >70-chunk documents on Node A by enforcing bounded per-batch splitting while preserving per-document generation fencing.
- Fixed silent task drops in `scheduleAutoVectorBackfill` when pending queue hit 200 by adding reservation backpressure.
- Fixed cross-KB concurrent `deleteDoc` / duplicate-upload blob unlink race via in-flight `KbStore.pinBlob` / `unpinBlob` refcounting.
- Fixed non-429 client 4xx errors unnecessarily tripping 30s Node B cooldown in `Eg2EmbedRouter`.
- Removed redundant `reparseDocument` calls on `pending_transcribe` files (e.g. scanned PDFs) in WebUI batch upload.

### Added
- **Backend observability (`GET /api/kb/metrics`)**: Admin-only endpoint exposing BM25 cache residency, 5 background queues (`parserPool`, `vectorSync`, `transcribe`, `multimodalDirect`, `enrich`), `Reranker.snapshot()`, and cached EG2 node health with zero secret leakage.
- **Search & ingest diagnostics**: Preserved `rerankDegraded` / `rerankReason`, added per-stage latency timings to search & ingest results, and added `throughput` (`chunksPerSec`), `etaMs`, and bounded `failedItems` to background job views.
- **WebUI Retrieval Debug Panel (`client/search-panel.tsx`)**: Interactive `probe` & `hybrid`/`keyword` tester with filters, per-hit `BM25`/`Vector`/`RRF`/`Rerank` score breakdown, degraded badges, and stage latency bars.
- **Inline error & live metrics UI**: Surfaced friendly failure messages with one-click retry in document list/cards, and added live Runtime Metrics cards in Developer Mode settings.

## [3.0.0-alpha.2] - 2026-12-23 - WebUI Bundle, Obsidian Compat & Multimodal Polish

### Added
- Built and shipped standalone WebUI bundle (`dist/client.js`, `dist/client.css`, `dist/.vite/manifest.json`) externalizing only ChatLuna platform modules so the npm marketplace package renders WebUI out of the box.
- Added native Obsidian compatibility (`![[...]]`, Callouts, YAML Frontmatter, `==highlights==`, wiki-links, export API) and readable inline image markers in `kb_read`.
- Added automatic image dimension extraction on ingest and `probe` fallback for all-high-DF content queries.

## [3.0.0-alpha.1] - 2026-12-23 - Marketplace Prerelease Channel

### Changed
- Configured OIDC `publish.yml` to publish prerelease versions under the npm `next` dist-tag under `AGPL-3.0-only`.

## [3.0.0-alpha.0] - 2026-12-23 - Pure ChatLuna v2 Rewrite (v3)

### Added
- Complete pure ChatLuna v2 rewrite removing Go sidecar / WeKnora Lite / Docker / iframe dependencies.
- Unified 2-table storage (`kb_documents` + `kb_chunks`) with content-addressed `blobs/` and zero-recompute migration script from `weknora.db`.
- Multi-format `worker_threads` parser (Markdown, code, Office `.docx`/`.xlsx`/`.pptx`/`.doc`/`.xls`/`.ppt`, Rust/WASM PDF, `.epub`, `.rtf`, `.xmind`/`.mm`/`.opml`, subtitles, `.eml`/`.ics`, `.zip`, GBK/GB18030 auto-detection).
- Hybrid BM25 + `ctx.vector` + RRF + circuit-breaker Reranker retrieval, `kb_read` / `kb_write` / `kb_manage` tools, ACL scope routing, EG2 multimodal dual-node routing, and React 19 `@chatluna/ui-kit` WebUI.

## [0.5.0] - 2026-12-08 - Legacy Managed WeKnora Lite

- Final release of the legacy `0.5.x` series (`master` branch) wrapping a local `weknora-lite` Go sidecar process.
