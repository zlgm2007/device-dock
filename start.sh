#!/usr/bin/env bash
# DeviceDock 后台启动脚本
# 用法：./start.sh          日志：logs/device-dock.log   PID：logs/device-dock.pid
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

# 兼容从 Finder / 非登录 Shell 启动时 PATH 不含 Homebrew
PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export PATH

LOG_DIR="${DOCK_LOG_DIR:-$ROOT_DIR/logs}"
LOG_FILE="${DOCK_LOG_FILE:-$LOG_DIR/device-dock.log}"
PID_FILE="${DOCK_PID_FILE:-$LOG_DIR/device-dock.pid}"
PORT="${DOCK_PORT:-8787}"
MAX_LOG_BYTES=10485760

mkdir -p "$LOG_DIR"

NODE_BIN="${NODE_BIN:-}"
if [[ -z "$NODE_BIN" ]]; then
  for candidate in "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "找不到 node，请安装 Node.js >= 20 或设置 NODE_BIN" >&2
  exit 1
fi

pid_alive() {
  local pid="$1"
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null
}

if [[ -s "$PID_FILE" ]]; then
  EXISTING_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if pid_alive "$EXISTING_PID"; then
    echo "DeviceDock 已在运行（PID ${EXISTING_PID}）"
    echo "控制台: http://127.0.0.1:${PORT}/"
    echo "日志:   $LOG_FILE"
    exit 0
  fi
fi

if curl -fsS --max-time 1 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  echo "端口 ${PORT} 已有服务在监听（可能是之前 npm start 启动的 DeviceDock）" >&2
  echo "请先执行 ./stop.sh，再运行 ./start.sh" >&2
  exit 1
fi

# 日志超过 10MB 时轮转保留一份历史
if [[ -f "$LOG_FILE" ]]; then
  LOG_SIZE="$(wc -c < "$LOG_FILE" | tr -d '[:space:]')"
  if [[ "${LOG_SIZE:-0}" -gt "$MAX_LOG_BYTES" ]]; then
    mv -f "$LOG_FILE" "${LOG_FILE}.1"
  fi
fi

printf '=== DeviceDock 启动 %s · node %s · 端口 %s ===\n' \
  "$(date '+%Y-%m-%d %H:%M:%S')" "$("$NODE_BIN" -v)" "$PORT" >> "$LOG_FILE"

nohup "$NODE_BIN" dock-control/server.js >> "$LOG_FILE" 2>&1 &
START_PID=$!
printf '%s\n' "$START_PID" > "$PID_FILE"

# 最多等待 8 秒，确认端口已响应
for _ in $(seq 1 16); do
  if ! pid_alive "$START_PID"; then
    echo "DeviceDock 启动失败，请查看日志: $LOG_FILE" >&2
    tail -n 20 "$LOG_FILE" >&2 || true
    : > "$PID_FILE"
    exit 1
  fi
  if curl -fsS --max-time 1 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 && pid_alive "$START_PID"; then
    echo "DeviceDock 已启动（PID ${START_PID}）"
    echo "控制台: http://127.0.0.1:${PORT}/"
    echo "日志:   $LOG_FILE"
    exit 0
  fi
  sleep 0.5
done

echo "DeviceDock 进程已启动（PID ${START_PID}），但健康检查暂未就绪，请查看日志: $LOG_FILE" >&2
