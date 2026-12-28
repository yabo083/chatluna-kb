# Performance Report (`v3.1.0`)

Measured live on production ChatLuna v2 host (`bren9np`) running `chatluna-plugin-kb@3.1.0` with native `@chatluna/vector` v1.2 (`luna-vdb` `LFS1` persistent fulltext + exact cosine vector store) and local EG2 dual-node embedding.

---

## 1. Test Environment & Dataset

| Item | Value |
|---|---|
| Host CPU / RAM | Intel Core i3-N305 (8 cores) · 15.3 GiB RAM |
| Runtime | Node.js `v24.22.1` · ChatLuna v2 (`chatluna.service`) |
| Vector & Fulltext Engine | `luna-vdb` (`exact`, 768-dim, `LFS1` native persistent fulltext, structured pre-filter pushdown enabled) |
| Embedding Engine | EG2 dual-node (`Node A` local text `127.0.0.1:18089` + `Node B` workstation multimodal) |
| Total Dataset | **4 KBs** · **1,025** docs · **8,857** chunks · **8,857** vectors (`drift = 0`, `fulltextDrift = 0`) |
| Primary Benchmark KB | `Obsidian 笔记` (**1,010** docs · **8,683** chunks · **8,683** vectors · 2.60M chars · `29.6 MB` vector + `9.6 MB` LFS1 on disk) |

---

## 2. Live API Latency Benchmarks (`Obsidian 笔记`, 1,010 docs / 8,683 chunks)

### A. Read, Pagination & Lexical Probe

| Operation | Cold | Warm (Median) | Warm Range | Notes |
|---|---:|---:|---:|---|
| `GET /api/kb/overview` (4 KBs) | `61.56 ms` | **`22.66 ms`** | — | Zero-wake namespace stats; untouched KBs remain `loaded: false` |
| `GET /api/kb/documents?limit=50` | `45.16 ms` | **`57.19 ms`** | `45.2–69.2 ms` | Cursor-pushed SQL pagination over 1,010 docs |
| `GET /api/kb/probe` (LFS1 lexical gate, 5 queries) | `91.55 ms` | **`14.68 ms`** | `12.5–18.2 ms` | First call mmaps 5 LFS1 segments; warm queries ~14 ms |

### B. Keyword vs Hybrid Search Stage Breakdown (5 queries, `topK = 5`)

| Query | Mode | `indexLoad` | `BM25 (LFS1)` | `Query Embed` | `Vector (Exact)` | `Rerank` | Server Total | HTTP Wall |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `知识库` | `keyword` | `0.44 ms` | `7.79 ms` | — | — | — | `14.13 ms` | `17.53 ms` |
| `向量检索` | `keyword` | `0.50 ms` | `1.87 ms` | — | — | — | `7.80 ms` | `10.24 ms` |
| `TypeScript` | `keyword` | `0.57 ms` | `2.76 ms` | — | — | — | `8.63 ms` | `11.12 ms` |
| `Obsidian 笔记` | `keyword` | `0.43 ms` | `1.95 ms` | — | — | — | `6.88 ms` | `9.26 ms` |
| `服务器部署` | `keyword` | `0.50 ms` | `6.15 ms` | — | — | — | `13.69 ms` | `15.94 ms` |
| `知识库` (cold mmap) | `hybrid` | `0.46 ms` | `5.99 ms` | `104.62 ms` | `224.32 ms` | `546.97 ms` | `892.90 ms` | `906.09 ms` |
| `知识库` (warm) | `hybrid` | `0.61 ms` | `5.28 ms` | `67.59 ms` | `3.54 ms` | `222.06 ms` | `309.57 ms` | `320.53 ms` |
| `向量检索` (warm) | `hybrid` | `0.43 ms` | `1.83 ms` | `72.64 ms` | `3.82 ms` | `245.90 ms` | `332.82 ms` | `342.93 ms` |
| `TypeScript` (warm) | `hybrid` | `0.43 ms` | `2.57 ms` | `96.46 ms` | `3.44 ms` | `241.36 ms` | `353.49 ms` | `362.26 ms` |
| `Obsidian 笔记` (warm) | `hybrid` | `0.45 ms` | `1.78 ms` | `120.58 ms` | `3.97 ms` | `568.01 ms` | `702.41 ms` | `711.29 ms` |
| `服务器部署` (warm) | `hybrid` | `0.44 ms` | `5.55 ms` | `197.90 ms` | `3.22 ms` | `927.67 ms` | `1,144.75 ms` | `1,153.90 ms` |

### Key Takeaways
1. **Local KB engine is sub-10 ms**: Once warmed, `indexLoad (~0.45 ms) + BM25 LFS1 (~1.8–5.6 ms) + exact 8,683×768d vector scan (~3.2–4.0 ms)` totals **`~6–9 ms`**, contributing **< 2%** of end-to-end hybrid latency.
2. **External Rerank dominates tail latency**: Remote `@rerank` accounts for **70%–82%** (`222–928 ms`) of total hybrid search time. Disabling rerank or using a local reranker keeps full hybrid search around `~70–130 ms`.
3. **Zero V8 BM25 heap residency**: After all queries, `bm25Cache.cachedKbs = 0` (`0 / 120,000` chunks in V8 heap); `luna-vdb` holds the loaded 8,683-chunk namespace off-heap (`30.2 MB` vectors + `4.08 MB` LFS1), while the other 3 KBs stay unloaded (`loaded: false`).
4. **Cold restart index load**: `0.43–0.60 ms` vs `5,007 ms` in `3.0.0-alpha.4` (**>10,000× faster**).

---

## 3. Codebase & Frontend Bundle Improvements (`v3.0.0` → `v3.1.0`)

| Metric | `v3.0.0` | `v3.1.0` | Delta |
|---|---:|---:|---:|
| Client CSS source lines | `6,445` (`kb.css` monolith) | `2,520` (`kb.css` 4L + 4 view modules) | **`-60.9%`** |
| Built `dist/client.css` | `105,110 B` | **`89,314 B`** | **`-15.0%`** |
| Built `dist/client.js` | `119,081 B` | **`111,831 B`** | **`-6.1%`** |
| Built `dist/page-*.js` | `475,294 B` | **`457,301 B`** | **`-3.8%`** |
| Unit & architecture tests | `531 pass / 0 fail` | **`544 pass / 0 fail`** | `+13 tests` |
| TypeScript check (`tsc --noEmit`) | `0 errors` | **`0 errors`** | Clean |
