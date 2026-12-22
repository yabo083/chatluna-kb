# chatluna-plugin-kb

ChatLuna v2 的**纯 v2 私人知识库**插件：不再依赖 Go sidecar / WeKnora / Docker / iframe，使用两表模型、Worker 解析、懒索引与混合召回，直接运行在 ChatLuna v2 宿主内。

> 当前 `v3` 分支为 `3.0.0-alpha.0`，完全替代旧版 WeKnora Lite 接入实现；旧版 `master` 分支保留为历史版本。

## 特性

- **两表存储**：`kb_documents` + `kb_chunks`，原文件按内容哈希存放于 `blobs/`，支持零重算迁移。
- **多格式解析**：Markdown / 纯文本 / 代码 / JSON / YAML / HTML / DOCX / XLSX / PPTX / XMind / PDF，解析在 `worker_threads` 中执行并带超时保护。
- **混合检索**：缓存倒排 BM25（`@chatluna/search-text` tokenize）+ `ctx.vector` 余弦召回，RRF 融合；`probe` 作为零命中快速词法闸门。
- **多模态**：PDF 页面视觉解析、内联图片 `[[kb-img:<assetId>]]` 资产引用、图片描述/OCR/标签、图片与音频原生向量检索；支持 EG2（EmbeddingGemma 2）文本与多模态双节点路由。
- **权限隔离**：会话分流规则（场景/平台/群/用户/等级）、私有知识库 ACL、主人默认放行与可管理的知识库范围。
- **WebUI**：知识库工作台、文档列表与详情、图片/PDF 查看、分块检查、混合检索测试、引擎与 EG2 设置、权限规则面板。
- **隐私**：解析与入库路径内置敏感信息脱敏、错误信息友好化与越权 404 隔离。

## 工具

| 工具 | 作用 | 常用 action |
| --- | --- | --- |
| `kb_read` | 只读检索与文档阅读 | `probe` / `search` / `toc` / `read` / `links` / `backlinks` / `assets` / `list_docs` / `list_kbs` / `view_media` |
| `kb_write` | 内容入库与编辑 | `ingest_file` / `ingest_text` / `ingest_url` / `append_doc` / `update_doc` |
| `kb_manage` | 文档维护 | `delete_doc` / `reparse` / `rebuild_index` / `manage_assets` 等 |

默认工具前缀为 `kb_`，可通过配置调整。

## 安装

1. 在 ChatLuna v2 环境中安装插件包：

```bash
npm install chatluna-plugin-kb
```

插件依赖 ChatLuna v2 宿主提供的 `@chatluna/*`、`cordis`、`react` 等 peer 依赖。
开发时如宿主工作区未提供这些包，使用 `--legacy-peer-deps` 安装本包构建/测试依赖。

2. 在 ChatLuna 配置中启用插件，按需配置知识库规则、EG2 引擎地址与向量策略。

## 开发

环境要求：Node.js >= 24。

```bash
npm install --legacy-peer-deps
npm run build       # src/*.ts -> lib/*.js（发布前的 prepack 也会执行）
npm test            # node --test test/*.test.mjs
npm run typecheck   # 需要已安装 ChatLuna v2 工作区的 @chatluna/* peer 类型
```

架构与数据契约详见 [DESIGN.md](DESIGN.md)。

## 发布

`publish.yml` 使用 npm Trusted Publisher（OIDC）自动发布：

- 包名保持 `chatluna-plugin-kb`，沿用 `yabo083/chatluna-kb` 仓库和 `publish.yml` workflow 的 trusted publisher 绑定
- 推送 `v*` tag 或手动触发 `workflow_dispatch` 时运行
- workflow 具备 `id-token: write`，执行 `npm publish --provenance --access public`；预发布版本（版本号含 `-`）发布到 `next` dist-tag，正式版本发布到 `latest`
- 发布前会运行 `npm run build` 与 `npm test`

CI 工作流 `ci.yml` 在推送到 `v3` / `master` 分支及 PR 时执行构建与测试。

## License

AGPL-3.0-only
