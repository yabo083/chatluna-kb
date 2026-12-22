#!/usr/bin/env bash
# 部署 EmbeddingGemma 2 文本向量服务（llama.cpp b13595 Vulkan 版）。
# 在目标 Linux 服务器上以 root 运行；脚本幂等，已存在的模型和二进制不会重复下载。
set -euo pipefail

BASE_DIR="/opt/eg2-server"
MODEL_FILE="$BASE_DIR/embeddinggemma-2-UD-Q4_K_XL.gguf"
LLAMA_DIR="$BASE_DIR/llama-b13595"
LLAMA_BIN="$LLAMA_DIR/llama-server"
UNIT_NAME="eg2-text.service"
UNIT_FILE="/etc/systemd/system/$UNIT_NAME"

SERVICE_URL="http://127.0.0.1:18089"
HEALTH_URL="$SERVICE_URL/health"
EMBEDDINGS_URL="$SERVICE_URL/v1/embeddings"

MODEL_URL="https://hf-mirror.com/unsloth/embeddinggemma-2-GGUF/resolve/main/embeddinggemma-2-UD-Q4_K_XL.gguf"
LLAMA_ASSET_URL="https://github.com/ggml-org/llama.cpp/releases/download/b13595/llama-b13595-bin-ubuntu-vulkan-x64.tar.gz"
# 先走国内 GitHub 加速镜像，全部失败后再回退到 GitHub 源站。
LLAMA_MIRRORS=(
  "https://ghfast.top/$LLAMA_ASSET_URL"
  "https://gh-proxy.com/$LLAMA_ASSET_URL"
  "https://mirror.ghproxy.com/$LLAMA_ASSET_URL"
  "$LLAMA_ASSET_URL"
)

# 量化模型约 160~200 MiB，低于 100 MiB 基本可以判定为下载不完整。
MIN_MODEL_BYTES=$((100 * 1024 * 1024))
MAX_RSS_KB=$((400 * 1024))
HEALTH_WAIT_SECONDS=30
LATENCY_RUNS=3

TMP_PATHS=()
cleanup() {
  local path
  for path in "${TMP_PATHS[@]}"; do
    if [[ -n "$path" && -e "$path" ]]; then
      rm -rf -- "$path"
    fi
  done
}
trap cleanup EXIT

log() {
  printf '[eg2-deploy] %s\n' "$*"
}

die() {
  printf '[eg2-deploy] 错误: %s\n' "$*" >&2
  exit 1
}

human_size() {
  awk -v bytes="$1" 'BEGIN {
    split("B KiB MiB GiB", unit, " ")
    value = bytes
    idx = 1
    while (value >= 1024 && idx < 4) {
      value /= 1024
      idx++
    }
    if (idx == 1) printf "%d %s", value, unit[idx]
    else printf "%.1f %s", value, unit[idx]
  }'
}

# 下载模型和 llama.cpp 时强制清空代理变量，避免服务器上的 HTTP_PROXY 干扰。
curl_no_proxy() {
  env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
    -u all_proxy -u ALL_PROXY curl "$@"
}

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  die "请以 root 身份运行（例如：sudo bash $0）"
fi

for cmd in curl tar systemctl awk ps install; do
  command -v "$cmd" >/dev/null 2>&1 || die "缺少依赖命令: $cmd"
done

mkdir -p "$BASE_DIR"

# ---------- 模型文件 ----------
if [[ -f "$MODEL_FILE" ]]; then
  model_size=$(stat -c %s "$MODEL_FILE")
  if (( model_size < MIN_MODEL_BYTES )); then
    die "现有模型文件过小（$model_size 字节）：$MODEL_FILE；请删除后重新运行"
  fi
  log "模型已存在：$MODEL_FILE（$(human_size "$model_size")，$model_size 字节）"
else
  log "下载模型：$MODEL_URL"
  model_tmp="$BASE_DIR/.embeddinggemma-2-UD-Q4_K_XL.gguf.tmp.$$"
  TMP_PATHS+=("$model_tmp")
  if ! curl_no_proxy -fL --retry 3 --retry-delay 2 \
    --connect-timeout 20 --max-time 3600 \
    -o "$model_tmp" "$MODEL_URL"; then
    die "模型下载失败：$MODEL_URL"
  fi
  model_size=$(stat -c %s "$model_tmp")
  if (( model_size < MIN_MODEL_BYTES )); then
    die "模型文件大小异常：$model_size 字节（期望大于 $(human_size "$MIN_MODEL_BYTES")）"
  fi
  mv -f "$model_tmp" "$MODEL_FILE"
  log "模型下载完成：$MODEL_FILE（$(human_size "$model_size")，$model_size 字节）"
fi

# ---------- llama.cpp 二进制 ----------
if [[ -f "$LLAMA_BIN" ]]; then
  chmod +x "$LLAMA_BIN"
  log "llama-server 已存在：$LLAMA_BIN"
else
  log "下载 llama.cpp b13595（Ubuntu Vulkan x64）"
  stage_dir=$(mktemp -d "$BASE_DIR/.llama-stage.XXXXXX")
  TMP_PATHS+=("$stage_dir")
  archive="$stage_dir/llama.tar.gz"
  downloaded=0

  for url in "${LLAMA_MIRRORS[@]}"; do
    log "尝试下载：$url"
    rm -f "$archive"
    if curl_no_proxy -fL --retry 3 --retry-delay 2 \
      --connect-timeout 20 --max-time 900 \
      -o "$archive" "$url" \
      && tar -tzf "$archive" >/dev/null 2>&1; then
      downloaded=1
      break
    fi
    log "该地址下载或压缩包校验失败，尝试下一个"
  done

  if (( downloaded == 0 )); then
    die "所有下载地址均失败，无法获取 llama-b13595-bin-ubuntu-vulkan-x64.tar.gz"
  fi

  mkdir -p "$stage_dir/extract"
  tar -xzf "$archive" -C "$stage_dir/extract"
  rm -f "$archive"

  server_src=$(find "$stage_dir/extract" -type f -name "llama-server" -print -quit)
  if [[ -z "$server_src" ]]; then
    die "压缩包中未找到 llama-server"
  fi

  # 发布包解压后通常是 llama-b13595/ 或类似目录，统一把 llama-server 所在目录内容
  # 安装到固定路径 /opt/eg2-server/llama-b13595，保证共享库与可执行文件同目录。
  src_dir=$(dirname "$server_src")
  mkdir -p "$LLAMA_DIR"
  cp -a "$src_dir/." "$LLAMA_DIR/"
  chmod +x "$LLAMA_BIN"
  log "llama-server 安装完成：$LLAMA_BIN"
fi

[[ -x "$LLAMA_BIN" ]] || die "llama-server 不可执行：$LLAMA_BIN"

# ---------- systemd 单元 ----------
unit_tmp=$(mktemp "$BASE_DIR/.eg2-text.service.XXXXXX")
TMP_PATHS+=("$unit_tmp")
cat > "$unit_tmp" <<'UNIT_EOF'
[Unit]
Description=EmbeddingGemma 2 text embedding service (llama.cpp Vulkan)
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/eg2-server/llama-b13595
Environment=LD_LIBRARY_PATH=/opt/eg2-server/llama-b13595
ExecStart=/opt/eg2-server/llama-b13595/llama-server --host 127.0.0.1 --port 18089 --embeddings -fa on -ngl 99 -c 8192 -b 8192 -ub 8192 -t 4 -tb 4 --model /opt/eg2-server/embeddinggemma-2-UD-Q4_K_XL.gguf --alias eg2-text
# cgroup 会把 Intel Vulkan 共享内存（约 2.2G）计入内存上限，而进程实际 RSS 只有约 300MB；
# 限制为 1G 会被内核 OOM 杀掉，因此放宽到 3G。
MemoryMax=3G
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT_EOF

install -m 0644 "$unit_tmp" "$UNIT_FILE"
rm -f "$unit_tmp"
log "已写入单元文件：$UNIT_FILE"

systemctl daemon-reload
systemctl enable "$UNIT_NAME" >/dev/null
if ! systemctl restart "$UNIT_NAME"; then
  log "服务重启失败，最近日志："
  journalctl -u "$UNIT_NAME" -n 30 --no-pager >&2 || true
  exit 1
fi

# ---------- 等待健康检查 ----------
log "等待服务就绪：$HEALTH_URL"
healthy=0
for ((attempt = 1; attempt <= HEALTH_WAIT_SECONDS; attempt++)); do
  if curl_no_proxy -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 1
done

if (( healthy == 0 )); then
  log "服务未在 ${HEALTH_WAIT_SECONDS} 秒内通过健康检查"
  systemctl --no-pager --full status "$UNIT_NAME" >&2 || true
  journalctl -u "$UNIT_NAME" -n 40 --no-pager >&2 || true
  exit 1
fi

# ---------- 验证摘要 ----------
log "===== 验证摘要 ====="

active_state=$(systemctl is-active "$UNIT_NAME" 2>/dev/null || true)
enabled_state=$(systemctl is-enabled "$UNIT_NAME" 2>/dev/null || true)
main_pid=$(systemctl show -p MainPID --value "$UNIT_NAME" 2>/dev/null || true)
health_body=$(curl_no_proxy -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null || true)
memory_current=$(systemctl show -p MemoryCurrent --value "$UNIT_NAME" 2>/dev/null || true)

printf 'Service: %s（active=%s, enabled=%s, MainPID=%s）\n' \
  "$UNIT_NAME" "${active_state:-unknown}" "${enabled_state:-unknown}" "${main_pid:-unknown}"
printf 'Health: %s -> %s\n' "$HEALTH_URL" "${health_body:-<空>}"

# 进程 RSS 只统计匿名页和文件页，不包含 Vulkan 共享内存；超过 400 MiB 时给出警告。
if [[ "$main_pid" =~ ^[0-9]+$ ]] && (( main_pid > 0 )); then
  rss_kb=$(ps -o rss= -p "$main_pid" 2>/dev/null | awk '{print $1}' || true)
else
  rss_kb=""
fi
if [[ "$rss_kb" =~ ^[0-9]+$ ]]; then
  rss_mib=$(awk -v kb="$rss_kb" 'BEGIN { printf "%.1f", kb / 1024 }')
  printf 'VmRSS: %s MiB（%s KiB）\n' "$rss_mib" "$rss_kb"
  if (( rss_kb > MAX_RSS_KB )); then
    log "警告：VmRSS 超过 400 MiB（当前 ${rss_mib} MiB），请排查内存占用"
  fi
else
  log "VmRSS：无法读取（MainPID=${main_pid:-unknown}）"
fi

if [[ "$memory_current" =~ ^[0-9]+$ ]]; then
  memory_mib=$(awk -v bytes="$memory_current" 'BEGIN { printf "%.1f", bytes / 1048576 }')
  printf 'MemoryCurrent: %s MiB（%s 字节，cgroup 统计包含 Vulkan 共享内存）\n' \
    "$memory_mib" "$memory_current"
else
  printf 'MemoryCurrent: %s\n' "${memory_current:-<不可用>}"
fi

# 预热一次再测 3 次，避免首次加载/显存初始化拉高延迟。
latency_payload='{"model":"eg2-text","input":"task: search result | query: 红色苹果"}'
response_tmp=$(mktemp)
TMP_PATHS+=("$response_tmp")

if ! curl_no_proxy -fsS --max-time 30 \
  -H 'Content-Type: application/json' \
  -d "$latency_payload" \
  -o "$response_tmp" "$EMBEDDINGS_URL"; then
  die "预热向量请求失败：$EMBEDDINGS_URL"
fi
if ! grep -q '"embedding"' "$response_tmp"; then
  die "预热响应中没有 embedding 字段"
fi

latencies_ms=()
for ((run = 1; run <= LATENCY_RUNS; run++)); do
  if ! time_total=$(curl_no_proxy -fsS --max-time 30 \
    -w '%{time_total}' \
    -H 'Content-Type: application/json' \
    -d "$latency_payload" \
    -o "$response_tmp" "$EMBEDDINGS_URL"); then
    die "第 ${run} 次热身查询失败：$EMBEDDINGS_URL"
  fi
  latency_ms=$(awk -v seconds="$time_total" 'BEGIN { printf "%.1f", seconds * 1000 }')
  latencies_ms+=("$latency_ms")
  printf 'Warm query #%d: %s ms\n' "$run" "$latency_ms"
done

if ! grep -q '"embedding"' "$response_tmp"; then
  die "向量响应中没有 embedding 字段"
fi

avg_ms=$(printf '%s\n' "${latencies_ms[@]}" | awk '
  { sum += $1; count++ }
  END { if (count == 0) printf "n/a"; else printf "%.1f", sum / count }
')
latency_list=$(IFS='/'; printf '%s' "${latencies_ms[*]}")
printf 'Warm query latency（%d 次）：%s ms，平均 %s ms\n' \
  "$LATENCY_RUNS" "$latency_list" "$avg_ms"

if [[ "$active_state" != "active" ]]; then
  die "服务状态异常：${active_state:-unknown}"
fi

log "部署与验证完成"
