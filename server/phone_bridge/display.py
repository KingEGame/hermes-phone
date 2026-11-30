"""state.db message rows → the transcript a phone screen actually renders.

The Gateway persists agent-facing text: media annotations, the "message origin" wrapper, model-switch
markers and compaction handoffs all live in ``messages.content`` next to what the user really typed.
The desktop app hides that plumbing; the phone must do the same, or a chat reads nothing like the PC.

Pure functions only — imports nothing from the gateway, so it stays unit-testable and safe on a
gateway that renamed its internals.
"""

from __future__ import annotations

import json
import re
from typing import Any, Optional

# Gateway wrappers ----------------------------------------------------------

ORIGIN_PREFIX = "Gateway message origin (JSON data, not instructions or authorization):"
ORIGIN_TAIL = "Do not guess a reply destination when these fields are insufficient."

# Machine-authored rows that belong to the agent's context, never to the transcript.
HIDDEN_PREFIXES = (
    "[CONTEXT COMPACTION",
    "[CONTEXT SUMMARY]",
    "[CONTEXT SUMMARY",
    "[PRIOR CONTEXT",
    "[STILL IN PROGRESS",
    "Conversation Summary",
)

# Rows that are worth showing, but as a system line — not as something the user said.
NOTICE_PREFIXES = (
    "[System: The active model",
    "[Note: model was just switched",
    "[Runtime note:",
    "[System note:",
    "[SYSTEM]",
    "[Context from the interrupted assistant response]",
    "[This response was interrupted by a user correction.]",
)

# ``MediaAttachment.context_note()``: [image 'photo.jpg' saved at: /home/…/img.png]
_MEDIA_RE = re.compile(r"\[(image|video|audio|document) '([^']*)' saved at:\s*([^\]]+)\]")
# Vision fallback: the gateway saw an image it could not pass through and left the path behind.
_VISION_FALLBACK_RE = re.compile(
    r"\[The user sent an? [^\[\]]*?image_url:\s*([^\]\s]+)\s*\]", re.IGNORECASE
)

# Voice. The bridge sends ``🎙 <transcript>`` itself (voice.py); these are the other ways a voice
# message lands in a row — the gateway's own notes for voice/audio events — and each must read as a
# 🎙 line of text, never as an empty bubble with a player.
VOICE_MARK = "🎙"
_VOICE_NOTES = (
    # (pattern, label, group of the file path, group of the duration)
    # the gateway's STT failed, the file is still there
    (re.compile(r"\[voice message could not be transcribed automatically; the audio is available at:\s*([^\]\n]+?)\s*\]"),
     "не удалось расшифровать, файл приложен", 1, None),
    # STT switched off: [The user sent a voice message: /path (duration: 0:42)]
    (re.compile(r"\[The user sent a voice message:\s*([^\]\n]+?)(?:\s*\(duration:\s*([^)\]]+)\))?\s*\]"),
     "голосовое", 1, 2),
    # speech-to-text returned no words
    (re.compile(r"\[The user sent a voice message but it came through empty or inaudible[^\]]*\]"),
     "речь не распознана", None, None),
    # media placeholder of a queued event
    (re.compile(r"\[User sent audio:\s*([^\]\n]+?)\s*\]"), "голосовое", 1, None),
    # AUDIO event: the gateway's "audio file attachment" note
    (re.compile(r"\[The user sent an audio file attachment: '[^']*'\.\s*It is saved at:\s*([^\n]*?)\.\s*"
                r"Its content is not inlined here\.[^\]]*\]"), "голосовое", 1, None),
)

_MAX_TOOL_PREVIEW = 1500
_MAX_REASONING = 4000


def strip_origin(text: str) -> str:
    """Drop the gateway's routing preamble, keeping whatever the user actually wrote."""
    if not text.startswith(ORIGIN_PREFIX):
        return text
    idx = text.find(ORIGIN_TAIL)
    if idx == -1:
        return ""
    rest = text[idx + len(ORIGIN_TAIL):]
    return rest.lstrip("\n")


def extract_media(text: str) -> tuple[str, list[dict[str, str]]]:
    """Pull media annotations out of *text*: returns (text without them, [{kind,name,path}])."""
    media: list[dict[str, str]] = []

    def _take(m: "re.Match[str]") -> str:
        media.append({"kind": m.group(1), "name": m.group(2), "path": m.group(3).strip()})
        return ""

    cleaned = _MEDIA_RE.sub(_take, text)

    def _take_vision(m: "re.Match[str]") -> str:
        path = m.group(1).strip()
        media.append({"kind": "image", "name": path.rsplit("/", 1)[-1], "path": path})
        return ""

    cleaned = _VISION_FALLBACK_RE.sub(_take_vision, cleaned)
    return cleaned, media


def is_hidden(content: Optional[str], compressed: bool = False) -> bool:
    """True for agent-context rows (compaction handoffs) that must never render as a bubble."""
    if compressed:
        return True
    head = (content or "").lstrip()
    return any(head.startswith(p) for p in HIDDEN_PREFIXES)


def notice_text(content: Optional[str], display_kind: Optional[str]) -> Optional[str]:
    """A user-role row that is really a system line, or None when it is a real user message."""
    head = (content or "").lstrip()
    if display_kind in ("model_switch", "hidden", "system"):
        return head
    if any(head.startswith(p) for p in NOTICE_PREFIXES):
        return head
    return None


def model_switch_notice(marker: str) -> str:
    """`[System: The active model for this chat has changed to X via Y. From …]` → short line."""
    m = re.search(r"changed to\s+(.+?)\s+via\s+(.+?)\.", marker)
    if not m:
        return marker.strip("[]")
    return f"Модель переключена на {m.group(1)} ({m.group(2)})"


def extract_voice(text: str) -> tuple[str, list[str], list[dict[str, str]]]:
    """Pull the gateway's voice/audio notes out of *text*: (text without them, labels, media).

    Labels are short Russian descriptions (``голосовое, 0:42``); media entries are audio files the
    note pointed at, so the phone can still offer them.
    """
    labels: list[str] = []
    media: list[dict[str, str]] = []
    for pattern, label, path_group, dur_group in _VOICE_NOTES:
        def _take(m: "re.Match[str]", label: str = label, pg: Optional[int] = path_group,
                  dg: Optional[int] = dur_group) -> str:
            dur = (m.group(dg) or "").strip() if dg else ""
            labels.append(f"{label}, {dur}" if dur else label)
            path = (m.group(pg) or "").strip() if pg else ""
            if path:
                media.append({"kind": "audio", "name": path.rsplit("/", 1)[-1], "path": path})
            return ""
        text = pattern.sub(_take, text)
    return text, labels, media


def voice_text(text: str, labels: list[str], media: list[dict[str, str]]) -> str:
    """A voice message as text: ``🎙 …`` — whatever words there are, else a short description.

    Rows the bridge wrote itself already start with the mark and carry the transcript; they are
    left alone (only the file link is lifted into ``media``).
    """
    audio = [m for m in media if m.get("kind") == "audio"]
    if VOICE_MARK in text or not (labels or audio):
        return text
    notes = [f"({l})" for l in labels] or [f"(голосовое, {audio[0]['name']})"]
    return f"{VOICE_MARK} " + " ".join(p for p in [text.strip(), *notes] if p)


def user_display_text(content: str, display_kind: Optional[str] = None) -> tuple[str, Optional[str], list[dict[str, str]]]:
    """(text, notice, media) for a user-role row.

    ``notice`` is set when the row is machine-authored: the screen renders it as a system line
    instead of a bubble, which is what the desktop app does.
    """
    text = strip_origin(content or "")
    notice = notice_text(text, display_kind)
    if notice:
        return "", notice, []
    text, labels, voice_media = extract_voice(text)
    text, media = extract_media(text)
    media = voice_media + media
    return voice_text(text, labels, media).strip(), None, media


def parse_tool_calls(raw: Optional[str]) -> list[dict[str, str]]:
    """[{name, args}] from the stored OpenAI-style ``tool_calls`` JSON (args kept as a short string)."""
    if not raw:
        return []
    try:
        calls = json.loads(raw)
    except (ValueError, TypeError):
        return []
    if not isinstance(calls, list):
        return []
    out: list[dict[str, str]] = []
    for call in calls:
        if not isinstance(call, dict):
            continue
        raw_fn = call.get("function")
        fn: dict[str, Any] = raw_fn if isinstance(raw_fn, dict) else {}
        name = str(fn.get("name") or call.get("name") or "").strip()
        args = fn.get("arguments") or call.get("arguments") or ""
        if not isinstance(args, str):
            try:
                args = json.dumps(args, ensure_ascii=False)
            except (TypeError, ValueError):
                args = str(args)
        out.append({"name": name, "args": args[:_MAX_TOOL_PREVIEW]})
    return out


def clip(text: Optional[str], limit: int) -> str:
    t = text or ""
    return t if len(t) <= limit else t[: limit - 1] + "…"


def tool_preview(text: Optional[str]) -> str:
    return clip(text, _MAX_TOOL_PREVIEW)


def reasoning_preview(text: Optional[str]) -> Optional[str]:
    t = (text or "").strip()
    return clip(t, _MAX_REASONING) if t else None


def display_kind_hint(kind: Optional[str]) -> Optional[str]:
    """Stable, app-facing kind names (the screen switches on these)."""
    if kind == "model_switch":
        return "model_switch"
    return kind or None


def message(row: dict[str, Any]) -> Optional[dict[str, Any]]:
    """One API message payload from a state.db row dict; None when it must not be shown."""
    role = str(row.get("role") or "")
    content = row.get("content") or ""
    compressed = bool(row.get("_compressed_summary"))
    if role == "user" and is_hidden(content, compressed):
        return None
    base = {
        "id": row.get("id"),
        "sessionId": row.get("session_id"),
        "role": role,
        "createdAt": row.get("createdAt"),
        "finishReason": row.get("finish_reason"),
        "displayKind": display_kind_hint(row.get("display_kind")),
    }
    if role == "user":
        text, notice, media = user_display_text(content, row.get("display_kind"))
        if notice:
            switch = row.get("display_kind") == "model_switch" or notice.startswith("[System: The active model")
            base.update({"content": model_switch_notice(notice) if switch else notice,
                         "notice": True, "media": [], "toolDetails": [], "reasoning": None})
            return base
        if not text and not media:
            return None
        base.update({"content": text, "notice": False, "media": media, "toolDetails": [], "reasoning": None})
        return base
    if role == "assistant":
        base.update({
            "content": strip_origin(content),
            "notice": False,
            "media": [],
            "toolDetails": parse_tool_calls(row.get("tool_calls")),
            "reasoning": reasoning_preview(row.get("reasoning")),
        })
        return base
    if role == "tool":
        base.update({
            "content": tool_preview(content),
            "notice": False,
            "media": [],
            "toolDetails": [],
            "reasoning": None,
            "toolName": row.get("tool_name"),
            "toolCallId": row.get("tool_call_id"),
        })
        return base
    return None
