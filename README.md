# chatluna-plugin-kb

[![npm (next)](https://img.shields.io/npm/v/chatluna-plugin-kb/next?label=npm%20%40next)](https://www.npmjs.com/package/chatluna-plugin-kb)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org)

**ChatLuna v2 原生私人知识库插件（v3）** —— 零外部后端、零 Docker、零 Go sidecar，直接运行在 ChatLuna v2 宿主内，开箱即享多格式解析、混合召回、多模态图文音检索与完整 WebUI 工作台。

> **版本说明**：当前 `v3` 分支发布在 npm `@next` 频道（`3.0.0-alpha.*`），是面向 ChatLuna v2 的纯原生重构版本，完全替代旧版 `0.5.x`（`master` 分支，依赖 WeKnora Lite 子进程）。完整版本变更见 [CHANGELOG.md](CHANGELOG.md)。

---

## 核心亮点

- **零外部依赖，轻量即装即用**
  - 全部数据直接复用 ChatLuna v2 宿主数据库（`ctx.database`）与向量服务（`ctx.vector`），原始文件按内容哈希安全落盘，彻底告别 Go 二进制下载失败、端口冲突和容器维护成本。
- **开箱支持数十种日常与工程格式**
  - **文本与笔记**：Markdown（原生兼容 Obsidian `![[...]]` / Callouts / Frontmatter / `==高亮==` / 双向链接）、TXT、CSV/TSV、JSON、YAML、TOML、HTML、40+ 编程语言源码（带类/函数大纲切块）与 `.ipynb`，自动兼容国内常见的 **GBK / GB18030 / UTF-16** 中文编码。
  - **办公与归档**：现代 Office（`.docx` / `.xlsx` / `.pptx`）、传统 Office 97–2003（`.doc` / `.xls` / `.ppt`，兼容 HTML 伪装件）、PDF（内置 Rust/WASM 引擎支持中文 CJK 与扫描件自动识别）、`.epub` / `.rtf` / `.odt` / `.ods` / `.odp`、`.xmind` / `.mm` / `.opml` 思维导图、`.srt` / `.vtt` / `.ass` / `.lrc` 字幕、`.eml` 邮件、`.ics` 日程与 `.zip` 资料包按目录批量导入。
  - **图片与音频**：支持独立图片、文档内联配图与 `.mp3` / `.m4a` / `.wav` / `.ogg` / `.flac` / `.opus` / `.aac` / `.webm` 音频（支持网页原生拖动播放）。
- **快而准的混合检索**
  - **即存即搜**：文档入库后零等待建立词法索引（`BM25`），小库无需消耗任何 Embedding API 额度即可秒搜；超过可调阈值后自动异步补全向量。
  - **窄召回 + 零打扰**：`probe` 毫秒级词法探针过滤无关提问，避免误触发检索浪费 Token；正式检索融合 `BM25 + 向量余弦 + RRF + 可选 Rerank`，支持按文件夹、文件类型、标签与生效时间窗精准过滤。
  - **高速批处理与并发**：多文件上传并发解析、热缓存增量更新（不受库内既有文档量拖慢）、大文档自动分批向量化、跨文档合批流水线加速。
- **多模态与 EG2 双节点加速**
  - **主动零额外 Token 路径**：对话模型已看过的图片或听过的音频可直接附带描述/转写稿入库并立即可搜；留空时按开关异步排队调用宿主 `@vision` / `@listen`。
  - **EmbeddingGemma 2（EG2）全模态底座**：可选接入本地/内网 EG2 双节点（常驻低功耗文本节点 + 独显全模态加速节点），实现以文搜图、以文搜音、以图搜图与离线自动回退。
- **完备的 WebUI 工作台与可观测性**
  - 内置知识库总览、目录树、列表/卡片视图、Markdown/PDF/图片/音频查看器、Obsidian 格式导出、多模态搜索、权限分流规则面板；
  - 内置 **「检索调试」面板**（支持 `probe` 探针测试、混合/词法切换、分项得分与分阶段耗时分布）与 **「实时指标」诊断面板**（后台队列、BM25 缓存、重排熔断与 EG2 节点健康度，严格脱敏、零凭据泄露）。
- **默认安全与隐私隔离**
  - 会话级 ACL 分流规则（平台 / 群聊 / 私聊 / 用户 / 权限等级）、越权资产统一返回 `404` 防探测、Zip-Bomb 与 PDF 膨胀炸弹拦截、URL 抓取私网 SSRF 防护、入库内容敏感信息自动脱敏。

---

## Bot 工具一览

插件默认以 `kb_` 前缀注册 3 个精简聚合工具（前缀可在插件设置中自定义）：

| 工具名 | 定位 | 常用 `action` |
|---|---|---|
| `kb_read` | 只读探索、检索与精读 | `probe`、`search`（支持图文查询与目录/标签/类型过滤）、`toc`、`read`（支持 `around_chunk` 上下文窗口）、`links`、`backlinks`、`assets`、`list_docs`、`list_folders`、`list_kbs`、`view_media` |
| `kb_write` | 文档入库、增量迭代与组织 | `ingest_file`、`ingest_text`、`ingest_url`、`ingest_image`、`ingest_audio`、`update_doc`、`append_doc`、`update_meta` |
| `kb_manage` | 维护与后台任务（需高权限） | `delete_doc`、`reparse`、`rebuild_index`、`rebuild_vectors`、`transcribe`、`job_status`、`create_kb`、`update_kb`、`manage_assets` |

---

## 安装与上手

### 方式一：ChatLuna v2 插件市场（推荐）
1. 打开 ChatLuna v2 WebUI → **插件市场**，搜索 `chatluna-plugin-kb`；
2. 版本选择 **`3.0.0-alpha.4`**（`@next` 频道）并安装启用；
3. 前往侧边栏 **知识库** 页面创建知识库、拖拽上传文档，并在 **权限** 标签页配置群聊/私聊可见范围。

### 方式二：命令行安装
```bash
# 在 ChatLuna v2 运行目录下安装最新 v3 预览版
yarn add chatluna-plugin-kb@next
# 或 npm
npm install chatluna-plugin-kb@next
```

> **环境要求**：Node.js `>= 24.0.0`，宿主需提供 ChatLuna v2 核心服务（`database`、`vector`、`chatluna`）。

---

## 开发与验证

```bash
npm install --legacy-peer-deps
npm run build       # 编译 src/*.ts -> lib/*.js 并打包 WebUI dist/（含 .vite/manifest.json）
npm test            # 运行全部单元测试（node --test test/*.test.mjs，当前 511 项全绿）
npm run typecheck   # 需在含 @chatluna/* peer 类型的 ChatLuna v2 工作区运行
```

架构与数据契约详见 [DESIGN.md](DESIGN.md)，版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 自动发布说明

本仓库通过 `.github/workflows/publish.yml` 使用 **npm Trusted Publisher（OIDC + Sigstore Provenance）** 全自动发布：
- 推送 `v*` 标签或手动触发 `workflow_dispatch` 时运行；
- 自动执行 `npm run build` 与 `npm test`，通过后发布至 npm（含 `-` 的预发布版本发至 `next` 频道，正式版本发至 `latest` 频道）并自动创建对应 GitHub Release。

## License

[AGPL-3.0-only](LICENSE)
