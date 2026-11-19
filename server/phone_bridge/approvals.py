"""Pending decisions the phone can answer with a tap.

The gateway asks its platform adapter for three kinds of interactive prompt — an exec approval
("run `rm -rf build`?"), a destructive slash confirm ("/new wipes this context") and a clarify
question with choices. A button-capable adapter renders them itself and resolves through the
gateway's own resolvers; everything here is just the bookkeeping between "prompt shown" and
"answer pressed", kept pure so it can be unit-tested without aiohttp or the gateway.
"""

from __future__ import annotations

import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Optional

#: How long a card stays answerable when the gateway did not tell us its own deadline.
DEFAULT_TTL_S = 900.0

EXEC_CHOICES = ("once", "session", "always", "deny")
SLASH_CHOICES = ("once", "always", "cancel")
OTHER = "__other__"          # clarify: the user wants to type a free-form answer


@dataclass
class Pending:
    """One card waiting for a tap."""

    id: str
    kind: str                       # "exec" | "slash" | "clarify"
    session_key: str
    chat_id: str
    title: str
    text: str
    actions: list[dict[str, str]] = field(default_factory=list)
    command: Optional[str] = None
    confirm_id: Optional[str] = None    # slash confirm id / clarify id
    request_id: Optional[str] = None    # exec approval id inside tools.approval
    created_at: float = field(default_factory=time.time)
    expires_at: float = 0.0

    def expired(self, now: Optional[float] = None) -> bool:
        return bool(self.expires_at) and (now or time.time()) > self.expires_at

    def event(self) -> dict[str, Any]:
        """Wire shape — the same object the REST list returns and the WS pushes."""
        return {
            "id": self.id, "kind": self.kind, "sessionKey": self.session_key, "chatId": self.chat_id,
            "title": self.title, "text": self.text, "command": self.command, "actions": self.actions,
            "createdAt": self.created_at, "expiresAt": self.expires_at or None,
        }


class ApprovalQueue:
    """In-memory pending decisions; a restart drops them (the gateway's own waiter times out)."""

    def __init__(self, ttl_s: float = DEFAULT_TTL_S, max_items: int = 20) -> None:
        self._items: dict[str, Pending] = {}
        self._ttl = float(ttl_s)
        self._max = max_items

    def add(self, *, kind: str, session_key: str, chat_id: str, title: str, text: str,
            actions: list[dict[str, str]], command: Optional[str] = None,
            confirm_id: Optional[str] = None, request_id: Optional[str] = None,
            ttl_s: Optional[float] = None) -> Pending:
        self.sweep()
        ttl = float(ttl_s if ttl_s is not None else self._ttl) or DEFAULT_TTL_S
        p = Pending(id=uuid.uuid4().hex[:16], kind=kind, session_key=session_key or "",
                    chat_id=chat_id or "", title=title, text=text, actions=actions,
                    command=command, confirm_id=confirm_id, request_id=request_id,
                    expires_at=time.time() + ttl)
        self._items[p.id] = p
        # Oldest cards go first when a runaway agent piles prompts up.
        while len(self._items) > self._max:
            oldest = min(self._items.values(), key=lambda x: x.created_at)
            self._items.pop(oldest.id, None)
        return p

    def get(self, approval_id: str) -> Optional[Pending]:
        return self._items.get(approval_id)

    def take(self, approval_id: str) -> Optional[Pending]:
        """Pop one card; None when unknown or expired (the caller answers 404/410)."""
        p = self._items.pop(approval_id, None)
        if p is None:
            return None
        return None if p.expired() else p

    def drop(self, approval_id: str) -> None:
        self._items.pop(approval_id, None)

    def list(self, session_key: Optional[str] = None) -> list[Pending]:
        self.sweep()
        items = [p for p in self._items.values() if not session_key or p.session_key == session_key]
        return sorted(items, key=lambda p: p.created_at)

    def sweep(self) -> None:
        now = time.time()
        for pid in [p.id for p in self._items.values() if p.expired(now)]:
            self._items.pop(pid, None)

    def __len__(self) -> int:
        return len(self._items)


def exec_actions(rows: list[tuple[str, str, str]]) -> list[dict[str, str]]:
    """(label, choice, style) tuples from the gateway prompt → wire actions."""
    return [{"label": str(label), "choice": str(choice), "style": str(style or "")}
            for label, choice, style in rows]


def slash_actions() -> list[dict[str, str]]:
    return [
        {"label": "Approve once", "choice": "once", "style": "primary"},
        {"label": "Always approve", "choice": "always", "style": ""},
        {"label": "Cancel", "choice": "cancel", "style": "danger"},
    ]


def clarify_actions(choices: list[Any]) -> list[dict[str, str]]:
    rows = [{"label": str(c), "choice": str(c), "style": ""} for c in choices[:6]]
    rows.append({"label": "Other — type it", "choice": OTHER, "style": ""})
    return rows


def valid_choice(pending: Pending, choice: str) -> bool:
    """Never forward a choice the gateway's resolver would not understand."""
    if pending.kind == "exec":
        return choice in EXEC_CHOICES
    if pending.kind == "slash":
        return choice in SLASH_CHOICES
    # clarify: any of the offered options, the free-form marker, or the raw text the user typed.
    offered = {a.get("choice") for a in pending.actions}
    return bool(choice) and (choice in offered or len(choice) <= 500)
