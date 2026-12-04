"""Localhost-only atomic control hub bridging external AI agents / scripts to the live Mashi UI."""

from __future__ import annotations

import asyncio
import os
import secrets
from typing import Any

from fastapi import HTTPException, Request, WebSocket

LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost", "testclient"}


def require_local_control_auth(request: Request) -> None:
    """Restrict /api/control/* strictly to loopback clients and optional bearer token."""
    client_host = request.client.host if request.client else ""
    if client_host not in LOOPBACK_HOSTS:
        raise HTTPException(status_code=403, detail="Control API is restricted to localhost (127.0.0.1).")

    expected_token = os.getenv("MASHI_CONTROL_TOKEN", "").strip()
    if expected_token:
        auth_header = request.headers.get("authorization", "")
        bearer = auth_header[7:].strip() if auth_header.lower().startswith("bearer ") else ""
        x_token = request.headers.get("x-mashi-token", "").strip()
        provided = bearer or x_token
        if not provided or not secrets.compare_digest(provided, expected_token):
            raise HTTPException(status_code=401, detail="Invalid or missing MASHI_CONTROL_TOKEN.")


class ControlHub:
    """Manages active frontend WebSocket control connections and request/response RPCs."""

    def __init__(self) -> None:
        self._clients: list[WebSocket] = []
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}

    @property
    def connected_count(self) -> int:
        return len(self._clients)

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self._clients.append(ws)

    def disconnect(self, ws: WebSocket) -> None:
        if ws in self._clients:
            self._clients.remove(ws)

    def resolve(self, payload: dict[str, Any]) -> None:
        req_id = str(payload.get("id", ""))
        fut = self._pending.pop(req_id, None)
        if fut is not None and not fut.done():
            fut.set_result(payload)

    async def request(
        self,
        action: str,
        params: dict[str, Any] | None = None,
        timeout: float = 8.0,
    ) -> dict[str, Any]:
        if not self._clients:
            raise HTTPException(
                status_code=503,
                detail="Mashi UI client is not connected. Open Mashi.app or http://127.0.0.1:18920 first.",
            )

        # Prefer the most recently connected main window client
        target = self._clients[-1]
        req_id = secrets.token_hex(8)
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending[req_id] = fut

        try:
            await target.send_json(
                {
                    "type": "control.request",
                    "id": req_id,
                    "action": action,
                    "params": params or {},
                }
            )
            resp = await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError:
            self._pending.pop(req_id, None)
            raise HTTPException(status_code=504, detail=f"Control action '{action}' timed out.")
        except Exception as exc:
            self._pending.pop(req_id, None)
            self.disconnect(target)
            raise HTTPException(status_code=502, detail=f"Failed to reach Mashi UI client: {exc}")

        if not resp.get("ok", False):
            raise HTTPException(
                status_code=int(resp.get("status", 400)),
                detail=str(resp.get("error") or f"Control action '{action}' failed."),
            )
        return resp.get("data", {})


control_hub = ControlHub()


def control_capabilities() -> dict[str, Any]:
    """Self-describing atomic API schema for AI agents & automation tools."""
    return {
        "name": "Mashi Local Control API",
        "version": "1.0",
        "baseUrl": "http://127.0.0.1:18920",
        "security": {
            "localhostOnly": True,
            "optionalTokenEnv": "MASHI_CONTROL_TOKEN",
            "headers": ["Authorization: Bearer <token>", "X-Mashi-Token: <token>"],
        },
        "uiConnected": control_hub.connected_count > 0,
        "endpoints": [
            {"method": "GET", "path": "/api/control/capabilities", "desc": "Discover all atomic control endpoints"},
            {"method": "GET", "path": "/api/control/state", "desc": "Read current meeting status, counts, and UI panel states"},
            {"method": "GET", "path": "/api/control/transcript", "query": ["limit", "since_ms", "search"], "desc": "Read structured transcript segments and speakers"},
            {"method": "GET", "path": "/api/control/board", "desc": "Read full whiteboard tree nodes, edges, and stickers"},
            {"method": "POST", "path": "/api/control/board/node", "body": {"text": "string", "parentId": "string|null", "sticker": "string|null"}, "desc": "Create a whiteboard node"},
            {"method": "PATCH", "path": "/api/control/board/node/{node_id}", "body": {"text": "string?", "parentId": "string|null?", "order": "number?", "sticker": "string|null?"}, "desc": "Update, reparent, reorder, or sticker a whiteboard node"},
            {"method": "DELETE", "path": "/api/control/board/node/{node_id}", "desc": "Delete a whiteboard node and its subtree"},
            {"method": "POST", "path": "/api/control/board/edge", "body": {"from": "string", "to": "string", "label": "string?"}, "desc": "Create a directional dashed link from node A to node B"},
            {"method": "DELETE", "path": "/api/control/board/edge/{edge_id}", "desc": "Delete a custom whiteboard link"},
            {"method": "POST", "path": "/api/control/board/focus", "body": {"nodeId": "string?", "segmentId": "string?"}, "desc": "Focus a whiteboard node or scroll/highlight a transcript segment"},
            {"method": "POST", "path": "/api/control/session/action", "body": {"action": "string", "params": "object?"}, "actions": ["set_title", "open_prompt", "close_prompt", "open_settings", "close_settings", "add_hotword", "add_reference_doc", "rename_speaker", "locate_segment", "clear_highlight", "undo", "redo"], "desc": "Execute an atomic UI or session action"},
            {"method": "POST", "path": "/api/control/export", "body": {"format": "markdown|json"}, "desc": "Export current meeting transcript and whiteboard"},
        ],
    }
