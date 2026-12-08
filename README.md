# chatluna-kb

ChatLuna v2 的知识库接入插件：通过 WeKnora REST API 提供检索与入库能力，并托管一个仅监听
`127.0.0.1` 的 weknora-lite 子进程。不依赖 MCP，所有能力以 3 个工具暴露。

## 功能

- 知识库检索：列库、列文档、混合/语义/关键词检索、按标题或分块读取。
- 内容入库：附件/本地文档、Markdown 文本、网页或文件直链。
- 文档维护：重新解析、删除（群聊禁止删除）。
- WebUI：引擎状态、启动/停止/重启、安装向导、权限分流规则编辑。
- 同源反代 `/kb-proxy/*`，可直接在 WebUI 内嵌 WeKnora 前端。

## 工具与权限

| 工具 | 默认加载 | effect | 能力 |
| --- | --- | --- | --- |
| `kb_read` | 常驻 | read | `list_kbs` / `list_docs` / `search` / `toc` / `read` |
| `kb_write` | 按需 | write | `ingest_file` / `ingest_text` / `ingest_url` |
| `kb_manage` | 按需 | write | `reparse` / `delete` |


权限按会话分流，规则字段：`match`（scene/platform/guildId/userId/minLevel）、`defaultKb`、
`readableKbs`、`writableKbs`、`manageableKbs`（`*` 表示全部）。规则存储在
`<dataDir>/rules.json`（唯一真源，0600）；文件缺失或损坏时回退 `chatluna.yml` 的 `rules`。
工具每次调用都会把知识库名称/ID 归一到当前可见目录，越权直接抛出 `PermissionError`；
`list_kbs` 只返回白名单内可见的库。

## 双模式

- **managed-lite（默认）**：插件托管 `weknora-lite` 子进程，只监听 `127.0.0.1:<port>`（默认 18891）。
  启动异步执行，失败只写入状态、不阻塞插件加载；崩溃带指数退避重启。
- **external**：连接已有 WeKnora 服务（`baseUrl`，默认 `http://127.0.0.1:8891`）。
  不 spawn 任何进程，也不注册安装路由。`/kb-proxy` 与规则编辑仍可用。
- **systemd**：由独立 systemd 单元托管（`systemdUnit`，必须为 `*.service`）。仅 Linux
  可用；Windows 上显式配置 `systemd` 会回退为 `managed-lite` 并记录一条警告。插件只做
  `systemctl`/`journalctl` 白名单调用与健康检查，绝不 spawn 或 start/stop 单元。
  已显式配置 `mode: systemd` 的实例行为不变。

`mode` 的 schema 默认值是 `managed-lite`；已有配置里显式写出的 `mode` 永远优先。

managed-lite 需要引擎二进制已安装（见下方向导）。未安装时不会启动子进程，状态提示
“引擎未安装：请在知识库页面完成安装向导”。

## WebUI 安装（4 步）

1. **模式选择**：选择 managed-lite（托管）或 external（连接已有服务）。
2. **架构检测与安装包**：向导调用 `/kb-admin/install/status` 与 `detect`，展示平台/架构、
   已安装版本与校验和，以及 `tesseract`/`pdftoppm`/`tessdata` 探测结果。可自动下载当前平台
   的 latest 发布包（读 `release.json`，服务端校验 sha256 与 size 后解包）、手动填下载 URL，
   或上传离线包。
3. **Embedding**：复用 ChatLuna 的 Embedding（`baseUrl` / `model` / API key），向导测试
   `POST <baseUrl>/embeddings`（15 秒超时），返回维度与耗时；保存后写入
   `<dataDir>/embedding.json`，重启生效。
4. **一键拉起**：安装完成后可直接启动引擎，首次启动自动完成 bootstrap（创建 API key、
   默认知识库、Embedding 模型）并进入就绪状态。

### 发布清单自动下载

- 默认清单地址：
  `https://github.com/yabo083/weknora-lite-kb/releases/latest/download/release.json`
- 配置项 `releaseManifestUrl` 可覆盖；`installMirrors` 接受带 `{url}` 占位符的镜像，
  清单与安装包都会按“主地址 → 镜像”顺序回退。
- 清单形状：`{version, minPluginVersion, platforms: {"linux-amd64": {url, sha256, size}, ...}}`。
  安装器按 `process.platform`/`arch` 映射到 `linux-amd64` / `linux-arm64` / `win32-amd64`，条目缺失、
  地址非 http(s)、sha256/size 非法或下载后不匹配都会明确报错，绝不跳过校验。
- 引擎发布包只要求 `weknora-lite`（Windows 为 `weknora-lite.exe`）、`web/index.html`、
  `config/config.yaml`，包内额外目录会原样解出但不影响安装。OCR 的二进制与 `tessdata/`
  不再由引擎包提供，见下方“可选 OCR 组件包”。安装器按发布清单的 `win32-amd64` /
  `linux-amd64` / `linux-arm64` 自动选择当前平台。
- `pluginVersion` 可选；配置后若低于清单 `minPluginVersion` 会拒绝自动安装。

## 可选 OCR 组件包（签名下载）

默认安装**不包含** tesseract/poppler/tessdata，也不会调用 `apt`、`sudo`、`brew` 或任何包管理器。
扫描件 OCR 由独立的、签名的平台组件包提供：

- 配置项 `ocrManifestUrl` 覆盖签名清单地址，默认
  `https://github.com/yabo083/weknora-lite-kb/releases/download/ocr-latest/ocr-release.json`；
  `installMirrors` 中带 `{url}` 的镜像同样用于清单与包下载回退。
- WebUI 动作 `kb.install.deps`（安装/重试）与 `kb.ocr.remove`（移除并回退系统组件）。
- 清单签名文件为 `${ocrManifestUrl}.sig`（base64 Ed25519）。插件内置固定公钥，**先验签后**
  才会读取清单里的 URL/sha256/size；签名不匹配、平台条目缺失、非 http(s) 地址、哈希/大小
  不一致都会拒绝安装。
- 解包只接受单个顶层目录与普通文件/目录，拒绝绝对路径、`..`、符号链接、硬链接、设备/FIFO、
  超量条目与超量字节；随后用 `execFile` 自检 `tesseract --version`、`tesseract --list-langs`、
  `pdftoppm -v`，并校验 `bin/`、`tessdata/chi_sim.traineddata`、`tessdata/eng.traineddata`
  与许可/声明文件。
- 安装目标为 `<dataDir>/ocr/<version>/`，活动状态写入 `<dataDir>/ocr/state.json`（0600）。
  仅保留最近两个版本；移除时先切回 system 再删目录。系统已安装的 OCR 只探测、不修改。
- 托管引擎运行时重启后注入 `WEKNORA_OCR_BIN_DIR` / `WEKNORA_TESSDATA_DIR`，并把包内 `bin/`
  前置到子进程 `PATH`（兼容只使用 `exec.LookPath` 的旧引擎）；system 模式不设置任何 OCR 环境变量，
  继续按系统 PATH 探测。
- 离线包上传（同签名的本地 tar.gz）为后续能力，本轮未实现。

发布签名使用 `scripts/sign-ocr-manifest.mjs`，私钥只从 `OCR_SIGNING_KEY_FILE` 或
`OCR_SIGNING_KEY` 读取，绝不回退到仓库内密钥：

```bash
OCR_SIGNING_KEY_FILE=/root/chatluna/data/chatluna-kb/ocr-signing-key.pem \
  node scripts/sign-ocr-manifest.mjs ocr-release.json   # 生成 ocr-release.json.sig
```

组件包布局（脚本只打包、不构建 Tesseract/Poppler，二进制需由发布流程提供）：

```text
ocr-tools/
├── bin/tesseract[.exe]
├── bin/pdftoppm[.exe]
├── tessdata/chi_sim.traineddata
├── tessdata/eng.traineddata
└── LICENSE / NOTICE / LICENSES/
```

```bash
OCR_PACK_PLATFORM=linux-amd64 \
OCR_PACK_VERSION=2026.12.0 \
OCR_PACK_SOURCE_DIR=/path/to/ocr-tools \
OCR_PACK_URL_BASE=https://github.com/yabo083/weknora-lite-kb/releases/download/ocr-2026.12.0 \
OCR_PACK_OUT=dist/ocr \
OCR_SIGNING_KEY_FILE=/path/to/key.pem \
  node scripts/package-ocr-pack.mjs
```

脚本会生成 `ocr-tools-<platform>.tar.gz`、合并/写入 `ocr-release.json`，并在提供密钥时生成
`ocr-release.json.sig`。发布时把三个文件一起上传到同一 release；插件按平台选择条目。

### `kb.detect` 字段

只读探测，不安装、不启动；外部命令均有 2 秒超时，结果 60 秒缓存：

```json
{
  "platform": "linux",
  "arch": "x64",
  "platformKey": "linux-amd64",
  "installed": true,
  "installedVersion": "0.9.0",
  "release": {"ok": true, "available": true, "version": "0.9.0", "url": "https://…"},
  "tesseractFound": true,
  "pdftoppmFound": true,
  "tessdataDir": "<dataDir>/ocr/2026.12.0/tessdata",
  "tessdataReady": true,
  "ocr": {
    "ready": true,
    "engine": "tesseract",
    "mode": "pack",
    "source": "pack",
    "state": "ready",
    "tesseractPath": "<dataDir>/ocr/2026.12.0/bin/tesseract",
    "pdftoppmPath": "<dataDir>/ocr/2026.12.0/bin/pdftoppm",
    "languages": ["chi_sim", "eng"],
    "missingLanguages": []
  },
  "ocrPack": {"installed": true, "mode": "pack", "activeVersion": "2026.12.0", "source": "pack"}
}
```

同一组平台/OCR 字段也会出现在 `kb.status` 快照中（`release` 只给清单 URL，不发网络请求）。

安装路由（需 WebUI 登录，见安全边界）：

- `POST /kb-admin/install/upload`：原始 `tar.gz` 流上传，支持请求头 `x-sha256`（64 位十六进制）
  与 `x-filename`；默认上限 512 MB，超限 413，空体 400，校验失败 409。
- `GET /kb-admin/install/status`：返回安装器状态；前端据此展示进度。

## 离线包上传

在向导第 2 步选择“上传离线包”，选择对应平台的包（如
`weknora-lite-kb-linux-amd64.tar.gz` 或 `weknora-lite-kb-win32-amd64.tar.gz`）。浏览器以流方式
直接上传，服务端按块计数、不整体驻留内存；可同时提供 sha256 由服务端强制校验。安装目标为
`<dataDir>/weknora-lite/`，包内根目录 `weknora-lite-kb/` 会被展开到该目录。

同一个包也可用 `kb.install.path` 从服务器本地绝对路径安装（自动下载失败/无外网时使用）。
引擎包不再包含 OCR 组件；包内额外目录（`migrations/` 等）会被保留，OCR 按“可选 OCR 组件包”另行下载。

## 目录布局

默认 `<dataDir>` 为 `/root/chatluna/data/chatluna-kb`：

```
<dataDir>/
├── weknora-lite/            # 安装产物（二进制、web/、config/）
│   └── weknora-lite(.exe)   # Windows 为 weknora-lite.exe
├── weknora.db               # SQLite 主库
├── files/                   # 本地文件存储
├── ocr/                     # 可选签名 OCR 组件包（0700）
│   ├── <version>/bin/       # tesseract / pdftoppm
│   ├── <version>/tessdata/  # chi_sim / eng 语言包
│   └── state.json           # 活动版本与来源（0600）
├── rules.json               # 权限分流规则（0600）
├── embedding.json           # 向导保存的 Embedding 配置（0600）
├── embedding.key            # 向导填写的 Embedding API key（0600）
├── setup-token              # Lite 初始化 token（0600）
├── jwt-secret               # 会话签名密钥（0600）
└── system-aes-key           # 系统加密密钥（0600）
```

所有凭据文件权限固定为 `0600`；配置里只出现文件路径，不出现密钥明文。

## 发布与安装（npm）

包名 `chatluna-plugin-kb`，`type: module`，入口 `index.mjs`，`files` 只包含
`index.mjs`、`src/**/*.mjs`、`web/**` 与 `README.md`（测试与部署产物不会进包）。
`@chatluna/*` 声明为 peerDependencies，由 ChatLuna 运行时提供；`engines.node >= 24`。

```bash
npm pack                     # 本地打包检查内容
npm publish                  # 发布（需要 npm 账号与包名权限）
```

ChatLuna 侧把插件项 `name` 指向本包入口（`index.mjs`）即可；继续用 `file://` 路径加载
不受影响。`package.json` 的 `exports` 同时暴露 `web/client.js`，WebUI 静态资源按包根目录
解析。

配置里不出现任何密钥：setup token、JWT secret、AES key、API key 都只存在于
`<dataDir>` 下的 `0600` 文件或进程环境变量中。

## 从 weknora-kb / 外部全量迁移

1. **停旧服务**，备份旧数据目录（至少包含数据库、`files/`、凭据文件）。
2. 选择迁移方式：
   - 继续使用已有服务：`mode: external`，把 `baseUrl` 指向它即可，无需搬迁数据。
   - 切到托管：安装引擎后，将旧库文件复制到 `<dataDir>/weknora.db`，旧文件目录复制到
     `<dataDir>/files/`；保留原 `setup-token`、`jwt-secret`、`system-aes-key`（若旧版本使用
     相同机制），否则首次启动会生成新密钥，旧会话失效但不影响数据。
3. 若旧版使用不同的数据库驱动或存储后端，先在旧服务导出/重建知识库，再通过 `kb_write`
   重新入库；不要直接混用不兼容的数据库文件。
4. 迁移后打开 WebUI 检查引擎状态，跑一次检索与一次入库验证读写链路。

## 故障排查

- **端口 18891 被占用**：托管模式拒绝启动且不会杀掉现有进程。用
  `ss -ltnp | grep 18891` 找到占用者；是旧实例就停掉，或修改配置 `engine.port`。
- **sha256 校验失败**：确认安装包完整（与 `.sha256` 同目录比对
  `sha256sum -c weknora-lite-kb-linux-amd64.tar.gz.sha256`）。重新下载而不是跳过校验。
- **Embedding 测试失败**：检查 `baseUrl` 是否能从本机访问、模型名是否存在、API key 文件是否
  可读；错误信息已脱敏，不会回显 key。测试通过但启动后仍报错时，确认保存的是同一组配置，
  并重启引擎使其生效。
- **引擎启动失败**：查看 WebUI 引擎页日志尾部（有界 50 行）与 `lastError`；常见原因是未安装、
  端口占用、数据目录不可写。
- **安装后仍提示未安装**：确认二进制位于 `<dataDir>/weknora-lite/weknora-lite`
  （Windows 为 `weknora-lite.exe`）且可执行。

## 安全边界

- weknora-lite 只绑定 `127.0.0.1`，不对外暴露端口。
- `/kb-proxy/*` 与 `/kb-admin/*` 都要求 ChatLuna WebUI 登录：`chatluna_session` cookie 或
  有效 bearer access token；未登录请求在读取请求体之前就返回 401。
- 管理动作（启动/停止/重启/保存规则/安装）额外要求管理员权限等级。
- setup token、JWT secret、AES key、API key 只存在于 `0600` 文件或进程环境变量中，
  不写入 `chatluna.yml`、不打印到日志、不出现在错误响应里。
- 上传流有字节上限，日志行有长度上限，规则条数与序列化大小均有上限。
