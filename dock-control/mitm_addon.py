"""mitmproxy addon：按域名白名单记录请求摘要（不落请求体/响应体）。

环境变量：
  DOCK_FLOW_FILE      输出 JSONL 路径
  DOCK_ALLOW_DOMAINS  逗号分隔的域名白名单（如 xiaohongshu.com,xhscdn.com）
"""

import json
import os
import time

FLOW_FILE = os.environ.get("DOCK_FLOW_FILE", "")
ALLOW = [d.strip().lower() for d in os.environ.get("DOCK_ALLOW_DOMAINS", "").split(",") if d.strip()]


def _allowed(host):
    h = (host or "").lower().rstrip(".")
    if not ALLOW:
        return True
    for d in ALLOW:
        if h == d or h.endswith("." + d):
            return True
    return False


def _write(record):
    if not FLOW_FILE:
        return
    try:
        with open(FLOW_FILE, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
    except Exception:
        pass


def _now_ms():
    return int(time.time() * 1000)


def _headers(message):
    out = {}
    try:
        for k, v in message.headers.items():
            out[str(k)] = str(v)
    except Exception:
        pass
    return out


class DockRecorder:
    def response(self, flow):
        try:
            host = flow.request.host
            if not _allowed(host):
                return
            req = flow.request
            resp = flow.response
            started = getattr(req, "timestamp_start", None)
            duration_ms = 0
            if started:
                duration_ms = max(0, int((time.time() - started) * 1000))
            size = 0
            if resp is not None:
                raw = resp.raw_content
                if raw is not None:
                    size = len(raw)
                else:
                    try:
                        size = int(resp.headers.get("content-length", 0) or 0)
                    except Exception:
                        size = 0
            req_bytes = 0
            try:
                if req.raw_content is not None:
                    req_bytes = len(req.raw_content)
            except Exception:
                req_bytes = 0
            _write(
                {
                    "type": "http",
                    "ts": _now_ms(),
                    "method": req.method,
                    "scheme": req.scheme or "https",
                    "host": host,
                    "port": req.port or 443,
                    "path": (req.path or "/")[:1000],
                    "url": req.pretty_url[:2000],
                    "httpVersion": getattr(req, "http_version", "HTTP/1.1"),
                    "status": resp.status_code if resp is not None else 0,
                    "size": size,
                    "reqBytes": req_bytes,
                    "durationMs": duration_ms,
                    "contentType": (resp.headers.get("content-type", "") if resp is not None else "")[:200],
                    "reqHeaders": _headers(req),
                    "resHeaders": _headers(resp) if resp is not None else {},
                }
            )
        except Exception:
            pass

    def error(self, flow):
        try:
            host = flow.request.host if flow.request else ""
            if not _allowed(host):
                return
            _write(
                {
                    "type": "error",
                    "ts": _now_ms(),
                    "host": host,
                    "port": flow.request.port if flow.request else 443,
                    "method": flow.request.method if flow.request else "CONNECT",
                    "message": str(flow.error)[:300],
                }
            )
        except Exception:
            pass

    def tls_failed_client(self, data):
        try:
            conn = getattr(data, "conn", None)
            host = getattr(conn, "sni", None) or ""
            if not host:
                peer = getattr(conn, "peername", None)
                if peer:
                    host = peer[0]
            if not _allowed(host):
                return
            _write(
                {
                    "type": "error",
                    "ts": _now_ms(),
                    "host": host,
                    "port": 443,
                    "method": "CONNECT",
                    "message": "TLS 握手失败（客户端不信任该 CA 或做了证书固定）",
                }
            )
        except Exception:
            pass


addons = [DockRecorder()]
