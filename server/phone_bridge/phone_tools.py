"""Phone tools for the Hermes agent: ``phone_notify`` / ``phone_ask`` / ``phone_speak`` / ``phone_timer`` /
``phone_open_url`` / ``phone_location`` (MATE-A3).

The agent (any platform's turn, any thread) calls a tool; the phone app, connected to the bridge WebSocket,
does the thing and answers. Three layers, each testable alone:

* **Wire + hub** (``PhoneToolHub``, stdlib only). One command = one ``phone.cmd`` frame to the newest phone that
  advertised the tool in its ``client.hello`` (``phoneTools``); the phone answers ``phone.ack`` (got it) and
  ``phone.result``. No phone that can do it → an immediate ``offline`` result; a phone that never acks → a 4 s
  ``unreachable``; never a hang. A result is accepted only from the device the command went to.
* **Loopback** (``call_local``). Tool handlers must be stateless (Hermes imports a directory plugin several times, so
  a module global set by the live adapter is ``None`` in the copy that registered the handler). The adapter therefore
  writes ``<phone_bridge>/tools.json`` (port, pid, a random secret, mode 0600) and serves
  ``POST /internal/phone-tools/call`` for the local machine only; the handler reads the file and posts there.
* **Registration** (``register_tools``): ``ctx.register_tool`` with async handlers, so a blocked phone never blocks
  an event loop (the call runs in a worker thread), and a ``check_fn`` that hides the tools when no bridge is running.

Privacy: arguments (message text, URL, the location) are never logged — only the tool name and the status.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
import ssl
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Iterable, Optional
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)

TOOLSET = "phone"
RUNTIME_FILE = "tools.json"          # under <HERMES_HOME>/phone_bridge/
CALL_PATH = "/internal/phone-tools/call"
SECRET_HEADER = "X-Phone-Tools-Secret"
ACK_TIMEOUT_S = 4.0                  # how long a phone may take to say «got it»

# What a phone may answer (anything else is read as ``failed``).
STATUSES = ("done", "denied", "dismissed", "unavailable", "needs_foreground", "failed")

MAX_TEXT = 1000
MAX_URL = 2000
MAX_OPTIONS = 6


class ToolArgError(ValueError):
    """The agent passed arguments the tool cannot take; the message goes back to the agent."""


# ── arguments ───────────────────────────────────────────────────────────────

def _text(args: dict[str, Any], key: str, *, required: bool, limit: int, default: str = "") -> str:
    raw = args.get(key)
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        if required:
            raise ToolArgError(f"{key} is required")
        return default
    if not isinstance(raw, str):
        raise ToolArgError(f"{key} must be a string")
    value = raw.strip()
    if len(value) > limit:
        raise ToolArgError(f"{key} is too long (max {limit} characters)")
    return value


def _number(args: dict[str, Any], key: str) -> Optional[float]:
    raw = args.get(key)
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ToolArgError(f"{key} must be a number")
    if raw != raw or raw in (float("inf"), float("-inf")):
        raise ToolArgError(f"{key} must be a finite number")
    return float(raw)


def _notify(args: dict[str, Any]) -> dict[str, Any]:
    return {"title": _text(args, "title", required=False, limit=80, default="Hermes"),
            "text": _text(args, "text", required=True, limit=MAX_TEXT),
            "urgent": bool(args.get("urgent", False))}


def _ask(args: dict[str, Any]) -> dict[str, Any]:
    options = args.get("options")
    clean: list[str] = []
    if options is not None:
        if not isinstance(options, list):
            raise ToolArgError("options must be a list of short strings")
        for o in options:
            if not isinstance(o, str) or not o.strip():
                raise ToolArgError("options must be non-empty strings")
            if len(o.strip()) > 40:
                raise ToolArgError("an option is too long (max 40 characters)")
            if o.strip() not in clean:
                clean.append(o.strip())
        if len(clean) > MAX_OPTIONS:
            raise ToolArgError(f"at most {MAX_OPTIONS} options")
    wait = _number(args, "timeout_s")
    wait = 120.0 if wait is None else wait
    if not 10 <= wait <= 600:
        raise ToolArgError("timeout_s must be between 10 and 600")
    return {"question": _text(args, "question", required=True, limit=400),
            "options": clean, "freeText": not clean, "timeoutS": int(wait)}


def _speak(args: dict[str, Any]) -> dict[str, Any]:
    lang = _text(args, "language", required=False, limit=16)
    if lang and not all(ch.isalnum() or ch in "-_" for ch in lang):
        raise ToolArgError("language must be a BCP-47 tag such as ru-RU or en-US")
    return {"text": _text(args, "text", required=True, limit=MAX_TEXT), "language": lang}


def _timer(args: dict[str, Any]) -> dict[str, Any]:
    seconds, minutes = _number(args, "seconds"), _number(args, "minutes")
    if seconds is None and minutes is None:
        raise ToolArgError("give seconds or minutes")
    total = seconds if seconds is not None else 0.0
    if minutes is not None:
        total += minutes * 60
    total = int(round(total))
    if not 1 <= total <= 24 * 3600:
        raise ToolArgError("a timer is 1 second to 24 hours")
    return {"seconds": total, "label": _text(args, "label", required=False, limit=60)}


def _open_url(args: dict[str, Any]) -> dict[str, Any]:
    url = _text(args, "url", required=True, limit=MAX_URL)
    parts = urlsplit(url)
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        raise ToolArgError("only http(s) links can be opened on the phone")
    return {"url": url}


def _location(args: dict[str, Any]) -> dict[str, Any]:
    return {"reason": _text(args, "reason", required=False, limit=120)}


def _alarm(args: dict[str, Any]) -> dict[str, Any]:
    """``time`` as «HH:MM» (24 h) or ``hour`` + ``minute`` numbers → ``{hour, minute, label}``."""
    raw = args.get("time")
    if raw is not None:
        if not isinstance(raw, str) or len(raw.strip()) not in (4, 5) or raw.strip().count(":") != 1:
            raise ToolArgError("time must look like 07:30 (24-hour clock)")
        h_text, m_text = raw.strip().split(":")
        if not (h_text.isdigit() and m_text.isdigit() and len(m_text) == 2):
            raise ToolArgError("time must look like 07:30 (24-hour clock)")
        hour, minute = int(h_text), int(m_text)
    else:
        h, m = _number(args, "hour"), _number(args, "minute")
        if h is None:
            raise ToolArgError("give time as HH:MM, or hour and minute")
        if h != int(h) or (m is not None and m != int(m)):
            raise ToolArgError("hour and minute must be whole numbers")
        hour, minute = int(h), int(m or 0)
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        raise ToolArgError("an alarm time is 00:00 to 23:59")
    return {"hour": hour, "minute": minute, "label": _text(args, "label", required=False, limit=60)}


def _when(args: dict[str, Any], key: str) -> Optional[int]:
    """An ISO-8601 time → epoch milliseconds. A time without a zone is read in this PC's local time."""
    raw = args.get(key)
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None
    if not isinstance(raw, str):
        raise ToolArgError(f"{key} must be an ISO-8601 time such as 2026-12-01T15:30")
    try:
        moment = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError:
        raise ToolArgError(f"{key} must be an ISO-8601 time such as 2026-12-01T15:30") from None
    try:
        ms = int(moment.timestamp() * 1000)
    except (OverflowError, OSError, ValueError):
        raise ToolArgError(f"{key} is out of range") from None
    if ms < 946_684_800_000:      # before 2000-01-01: not a calendar date anyone means
        raise ToolArgError(f"{key} is out of range")
    return ms


def _event(args: dict[str, Any]) -> dict[str, Any]:
    """A calendar draft: ``title`` + ``start`` (+ ``end`` or ``duration_minutes``, default 60) → epoch milliseconds."""
    title = _text(args, "title", required=True, limit=120)
    start = _when(args, "start")
    if start is None:
        raise ToolArgError("start is required (ISO-8601, e.g. 2026-12-01T15:30)")
    end = _when(args, "end")
    minutes = _number(args, "duration_minutes")
    if end is not None and minutes is not None:
        raise ToolArgError("give end or duration_minutes, not both")
    if end is None:
        minutes = 60.0 if minutes is None else minutes
        if not 1 <= minutes <= 24 * 60:
            raise ToolArgError("duration_minutes is 1 to 1440")
        end = start + int(round(minutes * 60_000))
    if end <= start:
        raise ToolArgError("the event must end after it starts")
    return {"title": title, "startMs": start, "endMs": end,
            "location": _text(args, "location", required=False, limit=200),
            "description": _text(args, "description", required=False, limit=500)}


# name → (normalizer, seconds the phone may take to answer; ``ask`` adds its own wait)
_SPECS: dict[str, tuple[Callable[[dict[str, Any]], dict[str, Any]], float]] = {
    "notify": (_notify, 10.0),
    "ask": (_ask, 0.0),
    "speak": (_speak, 90.0),
    "timer": (_timer, 10.0),
    "open_url": (_open_url, 90.0),       # the owner confirms on the phone
    "location": (_location, 90.0),       # the owner confirms on the phone, then a fix
    "alarm": (_alarm, 10.0),
    "event": (_event, 10.0),             # opens the calendar editor; the owner saves it themselves
}
TOOLS = tuple(_SPECS)


def normalize(tool: str, args: Any) -> dict[str, Any]:
    """Validated, trimmed arguments for ``tool`` (raises ``ToolArgError``)."""
    if tool not in _SPECS:
        raise ToolArgError(f"unknown phone tool {tool!r}")
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise ToolArgError("arguments must be an object")
    return _SPECS[tool][0](args)


def timeout_for(tool: str, norm: dict[str, Any]) -> float:
    """Total seconds to wait for the phone's result."""
    if tool == "ask":
        return float(norm["timeoutS"]) + 5.0
    return _SPECS[tool][1]


def result(ok: bool, status: str, *, data: Optional[dict[str, Any]] = None, error: str = "") -> dict[str, Any]:
    out: dict[str, Any] = {"ok": ok, "status": status}
    if data:
        out.update(data)
    if error:
        out["error"] = error
    return out


OFFLINE = result(False, "offline", error="Телефон офлайн: приложение Hermes Phone не подключено к ПК.")


# ── the hub ────────────────────────────────────────────────────────────────

class _Call:
    __slots__ = ("id", "tool", "device_id", "client", "future", "acked")

    def __init__(self, id: str, tool: str, client: Any, future: "asyncio.Future[dict[str, Any]]") -> None:
        self.id, self.tool, self.client, self.future = id, tool, client, future
        self.device_id = getattr(client, "device_id", "")
        self.acked = asyncio.Event()


class PhoneToolHub:
    """Sends ``phone.cmd`` to a connected phone and waits for its ``phone.result``.

    ``clients`` returns the live bridge clients (objects with ``ws.send_str``, ``device_id``, ``phone_tools`` — a set of
    tool names the phone advertised — and ``phone_tools_at``). The hub keeps no sockets of its own.
    """

    def __init__(self, clients: Callable[[], Iterable[Any]], *, ack_timeout: float = ACK_TIMEOUT_S) -> None:
        self._clients = clients
        self._ack_timeout = ack_timeout
        self._calls: dict[str, _Call] = {}

    # who can do it
    def capable(self, tool: str) -> list[Any]:
        found = [c for c in self._clients() if tool in (getattr(c, "phone_tools", None) or ())]
        return sorted(found, key=lambda c: getattr(c, "phone_tools_at", 0.0), reverse=True)

    def advertised(self) -> list[str]:
        return sorted({t for c in self._clients() for t in (getattr(c, "phone_tools", None) or ())})

    def pending(self) -> int:
        return len(self._calls)

    async def call(self, tool: str, args: Any) -> dict[str, Any]:
        """Run one tool on the phone. Always returns a result dict; never raises for a phone problem."""
        try:
            norm = normalize(tool, args)
        except ToolArgError as e:
            return result(False, "invalid", error=str(e))
        targets = self.capable(tool)
        if not targets:
            return dict(OFFLINE)
        client = targets[0]
        total = timeout_for(tool, norm)
        call = _Call(uuid.uuid4().hex[:12], tool, client, asyncio.get_running_loop().create_future())
        self._calls[call.id] = call
        frame = {"type": "phone.cmd", "id": call.id, "tool": tool, "args": norm, "ttlMs": int(total * 1000)}
        try:
            try:
                await client.ws.send_str(json.dumps(frame, ensure_ascii=False))
            except Exception:
                return dict(OFFLINE)
            deadline = time.monotonic() + total
            ack = asyncio.ensure_future(call.acked.wait())
            try:
                done, _ = await asyncio.wait({ack, call.future}, timeout=self._ack_timeout,
                                             return_when=asyncio.FIRST_COMPLETED)
            finally:
                ack.cancel()
            if not done:
                return result(False, "unreachable", error="Телефон не отвечает: приложение не подтвердило получение команды.")
            try:
                return await asyncio.wait_for(asyncio.shield(call.future), max(0.1, deadline - time.monotonic()))
            except asyncio.TimeoutError:
                return result(False, "timeout", error="Телефон не ответил вовремя.")
        finally:
            self._calls.pop(call.id, None)
            if not call.future.done():
                call.future.cancel()

    # frames from the phone
    def on_frame(self, client: Any, frame: dict[str, Any]) -> bool:
        """Handle ``phone.ack`` / ``phone.result`` from an authenticated client; True when the frame was one of them."""
        kind = frame.get("type")
        if kind not in ("phone.ack", "phone.result"):
            return False
        call = self._calls.get(str(frame.get("id") or ""))
        # Only the phone the command went to may answer it (another paired device cannot forge a result).
        if call is None or call.client is not client:
            return True
        if kind == "phone.ack":
            call.acked.set()
            return True
        call.acked.set()
        if not call.future.done():
            call.future.set_result(self._read_result(frame))
        return True

    @staticmethod
    def _read_result(frame: dict[str, Any]) -> dict[str, Any]:
        status = frame.get("status")
        ok = frame.get("ok") is True
        if status not in STATUSES:
            status = "done" if ok else "failed"
        data = frame.get("result")
        error = frame.get("error")
        return result(ok and status == "done", status,
                      data=data if isinstance(data, dict) else None,
                      error=str(error)[:300] if error else "")

    def drop_client(self, client: Any) -> None:
        """The socket closed: its unanswered calls end now instead of waiting for their timeout."""
        for call in list(self._calls.values()):
            if call.client is client and not call.future.done():
                call.future.set_result(dict(OFFLINE))


# ── runtime file + loopback ────────────────────────────────────────────────

def runtime_path(bridge_home: Path) -> Path:
    return Path(bridge_home) / RUNTIME_FILE


def write_runtime(bridge_home: Path, *, port: int, host: str) -> Optional[str]:
    """Publish where the local tool endpoint is (0600, atomic). Returns the secret the endpoint expects, or None when
    ANOTHER live process already owns the file (a test server started next to the real gateway must not take over its
    tools; a stale file of a dead process, or our own, is replaced)."""
    current = _read_runtime(bridge_home)
    if current and current.get("pid") != os.getpid() and _pid_alive(current.get("pid")):
        return None
    secret = secrets.token_urlsafe(32)
    path = runtime_path(bridge_home)
    tmp = path.with_suffix(".tmp")
    connect_host = host if host not in ("", "0.0.0.0", "::") else "127.0.0.1"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        json.dump({"host": connect_host, "port": int(port), "pid": os.getpid(), "secret": secret,
                   "startedAt": int(time.time())}, fh)
    os.replace(tmp, path)
    return secret


def remove_runtime(bridge_home: Path, secret: str) -> None:
    """Remove our own runtime file (a newer gateway may already have replaced it — leave that one alone)."""
    path = runtime_path(bridge_home)
    try:
        if json.loads(path.read_text()).get("secret") == secret:
            path.unlink()
    except (OSError, ValueError):
        pass


def _read_runtime(bridge_home: Path) -> Optional[dict[str, Any]]:
    try:
        data = json.loads(runtime_path(bridge_home).read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not data.get("port") or not data.get("secret"):
        return None
    return data


def _pid_alive(pid: Any) -> bool:
    try:
        os.kill(int(pid), 0)
    except (OSError, ValueError, TypeError):
        return False
    return True


def bridge_running(bridge_home: Path) -> bool:
    """Is a bridge process there to talk to? (the tools' ``check_fn``: no bridge → the agent never sees them)"""
    rt = _read_runtime(bridge_home)
    return bool(rt) and _pid_alive(rt.get("pid"))


def call_local(bridge_home: Path, tool: str, args: Any) -> dict[str, Any]:
    """Blocking: ask the local bridge to run ``tool`` on the phone. Always returns a result dict."""
    try:
        norm = normalize(tool, args)         # a bad argument is answered without a round trip; the bridge re-checks
                                             # the RAW arguments (a normalized dict is not valid input again)
    except ToolArgError as e:
        return result(False, "invalid", error=str(e))
    rt = _read_runtime(bridge_home)
    if not rt or not _pid_alive(rt.get("pid")):
        return result(False, "offline", error="Мост телефона не запущен на этом ПК.")
    # The bridge's own root CA is the only trust anchor (the leaf is re-issued whenever the PC's addresses change, and
    # its SANs follow the phone-facing addresses, so the name is not checked — the chain and the secret are).
    try:
        ctx = ssl.create_default_context(cafile=str(Path(bridge_home) / "tls" / "root-ca.pem"))
    except (OSError, ssl.SSLError):
        return result(False, "offline", error="Мост телефона не запущен на этом ПК (нет сертификата).")
    ctx.check_hostname = False
    host = str(rt.get("host") or "127.0.0.1")
    url = f"https://{host if ':' not in host else '[' + host + ']'}:{int(rt['port'])}{CALL_PATH}"
    req = urllib.request.Request(
        url, data=json.dumps({"tool": tool, "args": args if isinstance(args, dict) else {}}).encode(), method="POST",
        headers={"Content-Type": "application/json", SECRET_HEADER: str(rt["secret"])})
    try:
        with urllib.request.urlopen(req, timeout=timeout_for(tool, norm) + 10, context=ctx) as resp:
            body = json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        return result(False, "failed", error=f"мост ответил {e.code}")
    except (OSError, ValueError):
        return result(False, "offline", error="Мост телефона не отвечает.")
    return body if isinstance(body, dict) and "ok" in body else result(False, "failed", error="непонятный ответ моста")


# ── Hermes registration ─────────────────────────────────────────────────────

def _schema(name: str, description: str, properties: dict[str, Any], required: Optional[list[str]] = None) -> dict[str, Any]:
    params: dict[str, Any] = {"type": "object", "properties": properties, "additionalProperties": False}
    if required:
        params["required"] = required
    return {"name": name, "description": description, "parameters": params}


_S = lambda d: {"type": "string", "description": d}   # noqa: E731
_RESULT_NOTE = (" Returns JSON {ok, status, ...}; status is one of done, denied (the owner said no), dismissed, "
                "offline (phone not connected), unreachable, timeout, needs_foreground, failed.")

SCHEMAS: dict[str, dict[str, Any]] = {
    "phone_notify": _schema(
        "phone_notify",
        "Show a notification on the owner's phone (the Hermes Phone app must be connected to this PC). Use it to tell "
        "the owner something short when they are away from the screen. Does not wait for a reply." + _RESULT_NOTE,
        {"text": _S("Message body, up to 1000 characters."), "title": _S("Short title (default «Hermes»)."),
         "urgent": {"type": "boolean", "description": "Heads-up (loud) notification. Use rarely."}}, ["text"]),
    "phone_ask": _schema(
        "phone_ask",
        "Ask the owner a question ON THEIR PHONE and wait for the answer: with `options` they tap one button, without "
        "them they type. Returns {status: done, choice|text} or dismissed/timeout when they did not answer." + _RESULT_NOTE,
        {"question": _S("The question, up to 400 characters."),
         "options": {"type": "array", "items": {"type": "string"}, "description": "Up to 6 short answers (buttons)."},
         "timeout_s": {"type": "integer", "description": "How long to wait, 10–600 seconds (default 120)."}}, ["question"]),
    "phone_speak": _schema(
        "phone_speak",
        "Say text aloud on the owner's phone through its speaker (Android text-to-speech). Returns when it finished "
        "speaking." + _RESULT_NOTE,
        {"text": _S("What to say, up to 1000 characters."),
         "language": _S("Optional BCP-47 tag, e.g. ru-RU or en-US (default: the phone's language).")}, ["text"]),
    "phone_timer": _schema(
        "phone_timer",
        "Set a countdown timer on the owner's phone (the system clock app). Needs the owner's «Календарь и будильники» "
        "switch; works only while the Hermes Phone app is "
        "on screen; otherwise returns needs_foreground and the owner gets a notice." + _RESULT_NOTE,
        {"minutes": {"type": "number", "description": "Length in minutes (may be fractional)."},
         "seconds": {"type": "integer", "description": "Length in seconds (added to minutes)."},
         "label": _S("What the timer is for, up to 60 characters.")}),
    "phone_open_url": _schema(
        "phone_open_url",
        "Open a web link in the browser on the owner's phone. The phone asks the owner to confirm first; only "
        "http(s) links." + _RESULT_NOTE,
        {"url": _S("The http(s) link.")}, ["url"]),
    "phone_location": _schema(
        "phone_location",
        "Get the phone's approximate (coarse) location. The owner must have switched «Геолокация» on in the Mate panel, "
        "and the phone asks them to confirm EVERY time; on denial returns status denied — do not retry. "
        "Returns {latitude, longitude, accuracy_m, at}." + _RESULT_NOTE,
        {"reason": _S("Why you need it — shown to the owner in the confirmation (up to 120 characters).")}),
    "phone_alarm": _schema(
        "phone_alarm",
        "Set an alarm on the owner's phone (the system clock app) for a time of day. Needs the owner's «Календарь и "
        "будильники» switch; works only while the Hermes Phone app is on screen, otherwise returns needs_foreground."
        + _RESULT_NOTE,
        {"time": _S("Time of day, 24-hour «HH:MM», e.g. 07:30."),
         "label": _S("What the alarm is for, up to 60 characters.")}, ["time"]),
    "phone_event": _schema(
        "phone_event",
        "Open a calendar event DRAFT on the owner's phone (title, start, end already filled in); the owner reviews and "
        "saves it themselves — you cannot read or change their calendar. Needs the owner's «Календарь и будильники» "
        "switch and the app on screen (otherwise needs_foreground)." + _RESULT_NOTE,
        {"title": _S("Event title, up to 120 characters."),
         "start": _S("Start, ISO-8601, e.g. 2026-12-01T15:30 (no zone = this PC's local time)."),
         "end": _S("End, ISO-8601. Give this OR duration_minutes."),
         "duration_minutes": {"type": "number", "description": "Length in minutes, 1–1440 (default 60)."},
         "location": _S("Place, up to 200 characters."),
         "description": _S("Notes, up to 500 characters.")}, ["title", "start"]),
}
_EMOJI = {"notify": "📲", "ask": "❓", "speak": "🔊", "timer": "⏱️", "open_url": "🔗", "location": "📍",
          "alarm": "⏰", "event": "📅"}


def _make_handler(tool: str, bridge_home: Callable[[], Path]):
    async def handler(args: dict[str, Any], **_: Any) -> str:
        res = await asyncio.to_thread(call_local, bridge_home(), tool, args)
        logger.info("[phone] tool phone_%s -> %s", tool, res.get("status"))
        return json.dumps(res, ensure_ascii=False)
    return handler


def register_tools(ctx: Any, bridge_home: Callable[[], Path]) -> list[str]:
    """Register the six tools on a Hermes plugin context. ``bridge_home`` returns ``<HERMES_HOME>/phone_bridge``
    (a callable: the profile is resolved when the tool runs, not when the plugin loaded)."""
    registered: list[str] = []
    for tool in TOOLS:
        name = f"phone_{tool}"
        ctx.register_tool(
            name=name, toolset=TOOLSET, schema=SCHEMAS[name], handler=_make_handler(tool, bridge_home),
            check_fn=lambda: bridge_running(bridge_home()), is_async=True, emoji=_EMOJI[tool],
            description=SCHEMAS[name]["description"].split(".")[0])
        registered.append(name)
    return registered
