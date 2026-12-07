"""Durable de-duplication of phone requests: an id seen before is a repeat, also after a gateway restart.

The bridge used to keep ``clientMessageId`` in memory for 10 minutes. The phone's outbox keeps an item for up to
three days (``OUTBOX_LIMITS.maxAgeMs`` in ``apps/mobile/src/mate/outbox.ts``), so a repeat can arrive long after
that, and every restart empties the memory. Here each id is kept in sqlite for ``DEFAULT_TTL_S`` (3 days) from
the moment it was first seen, which covers the whole life of an outbox item.

Scopes keep unrelated id spaces apart: ``msg`` for chat messages, ``kanban:<board>`` for card creates. A value can
be stored with a key (the card id a create made), so a repeat can answer with the same card.
"""
from __future__ import annotations

import sqlite3
import time
from contextlib import closing
from pathlib import Path
from typing import Callable, Optional

DEFAULT_TTL_S = 3 * 24 * 3600


class DurableDeduplicator:
    def __init__(self, path: Path | str, ttl_seconds: float = DEFAULT_TTL_S,
                 clock: Callable[[], float] = time.time) -> None:
        self._path = Path(path)
        self._ttl = float(ttl_seconds)
        self._clock = clock
        self._path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as conn, conn:
            conn.execute("CREATE TABLE IF NOT EXISTS seen ("
                         " scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT, ts REAL NOT NULL,"
                         " PRIMARY KEY (scope, key))")

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self._path, timeout=10)

    def get(self, scope: str, key: str) -> tuple[bool, Optional[str]]:
        """``(live, value)``: live means seen within the TTL; the value is what :meth:`put` stored with it."""
        with closing(self._connect()) as conn:
            row = conn.execute("SELECT value, ts FROM seen WHERE scope = ? AND key = ?", (scope, key)).fetchone()
        if row is None or self._clock() - row[1] >= self._ttl:
            return False, None
        return True, row[0]

    def is_duplicate(self, scope: str, key: str) -> bool:
        """True when ``key`` was seen within the TTL. Otherwise it is recorded now and False is returned."""
        if not key:
            return False
        live, _ = self.get(scope, key)
        if live:
            return True
        self.put(scope, key, None)
        return False

    def put(self, scope: str, key: str, value: Optional[str] = None) -> None:
        """Record ``key`` as seen now (a repeat of it restarts the window) with an optional value."""
        now = self._clock()
        with closing(self._connect()) as conn, conn:
            conn.execute("DELETE FROM seen WHERE ts < ?", (now - self._ttl,))
            conn.execute("INSERT INTO seen (scope, key, value, ts) VALUES (?, ?, ?, ?) "
                         "ON CONFLICT (scope, key) DO UPDATE SET value = excluded.value, ts = excluded.ts",
                         (scope, key, value, now))
