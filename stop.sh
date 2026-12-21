#!/usr/bin/env bash
# DeviceDock 停止脚本
# 用法：./stop.sh   优先按 logs/device-dock.pid 停止；兼容停止旧的 npm start 进程
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

LOG_DIR="${DOCK_LOG_DIR:-$ROOT_DIR/logs}"
LOG_FILE="${DOCK_LOG_FILE:-$LOG_DIR/device-dock.log}"
PID_FILE="${DOCK_PID_FILE:-$LOG_DIR/device-dock.pid}"
PORT="${DOCK_PORT:-8787}"

pid_alive() {
  local pid="$1"
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null
}

PID=""
if [[ -s "$PID_FILE" ]]; then
  PID="$(cat "$PID_FILE" 2>/dev/null || true)"
fi

# PID 文件缺失或过期时，尝试通过端口找到正在运行的 DeviceDock（例如此前用 npm start 启动）
if ! pid_alive "$PID"; then
  PID=""
  if curl -fsS --max-time 1 "http://127.0.0.1:${PORT}/api/health" 2>/dev/null | grep -q '"name":"DeviceDock"'; then
    FOUND="$(lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true)"
    if pid_alive "$FOUND"; then
      PID="$FOUND"
    fi
  fi
fi

if ! pid_alive "$PID"; then
  echo "DeviceDock 未运行（端口 ${PORT} 无服务）"
  [[ -f "$PID_FILE" ]] && : > "$PID_FILE"
  exit 0
fi

printf '=== DeviceDock 停止 %s · PID %s ===\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$PID" >> "$LOG_FILE"

kill -TERM "$PID" 2>/dev/null || true
for _ in $(seq 1 20); do
  if ! pid_alive "$PID"; then
    : > "$PID_FILE"
    echo "DeviceDock 已停止（PID ${PID}）"
    exit 0
  fi
  sleep 0.5
done

kill -KILL "$PID" 2>/dev/null || true
sleep 0.5
if pid_alive "$PID"; then
  echo "停止失败（PID ${PID} 仍存在），请手动检查" >&2
  exit 1
fi

: > "$PID_FILE"
echo "DeviceDock 已强制停止（PID ${PID}）"
