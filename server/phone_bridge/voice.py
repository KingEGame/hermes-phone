"""Voice attachments → text for the session, audio → VoiceCorpus.

The session record (state.db, the transcript on phone and desktop) is TEXT. An audio file shared from
the phone is transcribed here, before the gateway sees the message; the audio itself is a side
artifact: it stays where ``cache_media_bytes`` put it (the text carries a link) and a copy goes into
``VoiceCorpus`` (append-only, never deleted).

Only public Hermes surfaces are used, all fail-soft: ``tools.transcription_tools.transcribe_audio`` for
STT and the corpus's own ``scripts/ingest.py`` for the archive. If either is missing or breaks, the
message still goes through — with a stub line instead of the transcript.

Blocking by design (call it through ``asyncio.to_thread``); stdlib only so the pure parts are testable
without a gateway.
"""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import sys
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

MARK = "🎙"
STUB_FAILED = f"{MARK} (не удалось расшифровать, файл приложен)"
STUB_EMPTY = f"{MARK} (речь не распознана, файл приложен)"
CORPUS_KIND = "phone-upload"
INGEST_TIMEOUT_S = 60

SttFn = Callable[[str], dict]


def format_duration(seconds: Optional[float]) -> str:
    """0:42 / 1:02:03; empty when the length is unknown."""
    if seconds is None or seconds < 0:
        return ""
    total = round(seconds)
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes}:{secs:02d}"


def audio_duration(path: str) -> Optional[float]:
    """Seconds of audio in *path*, or None. WAV through the stdlib, everything else through ffprobe."""
    try:
        if Path(path).suffix.lower() == ".wav":
            with wave.open(path, "rb") as w:
                rate = w.getframerate()
                if rate:
                    return w.getnframes() / rate
    except (wave.Error, EOFError, OSError):
        pass
    probe = shutil.which("ffprobe")
    if not probe:
        return None
    try:
        out = subprocess.run(
            [probe, "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
            capture_output=True, text=True, timeout=15, check=False)
        return float(out.stdout.strip()) if out.returncode == 0 and out.stdout.strip() else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def caption(name: str, duration_s: Optional[float]) -> str:
    """The `(голосовое, 0:42, name.m4a)` line under the transcript."""
    parts = ["голосовое", format_duration(duration_s), name]
    return "(" + ", ".join(p for p in parts if p) + ")"


def default_stt() -> Optional[SttFn]:
    """Hermes' own STT (the one the gateway uses for voice messages), or None when it cannot be reached.

    Same engine and config as the gateway: ``transcribe_audio`` with the configured provider, the local
    backend as a second try. ``stt.enabled: false`` in config is honoured — the owner switched STT off.
    An aiohttp request is not a turn: on a multiplexed gateway no secret scope is installed, so the call
    runs inside the launch profile's scope exactly like ``catalog._build_scoped``.
    """
    try:
        from tools import transcription_tools as tt
        transcribe = tt.transcribe_audio
    except Exception as e:  # Hermes renamed/moved it, or we are not inside the gateway venv
        logger.info("[phone] STT unavailable: %s", e)
        return None
    fallback = getattr(tt, "transcribe_audio_local_fallback", None)
    enabled = getattr(tt, "is_stt_enabled", None)

    def _run(path: str) -> dict:
        if callable(enabled) and not enabled():
            return {"success": False, "error": "stt disabled in config"}
        try:
            res = transcribe(path, None, "gateway")
        except TypeError:        # an older signature without ``source``
            res = transcribe(path)
        if not (isinstance(res, dict) and res.get("success")) and callable(fallback):
            try:
                alt = fallback(path)
                if isinstance(alt, dict) and alt.get("success"):
                    res = alt
            except Exception as e:
                logger.debug("[phone] local STT fallback failed: %s", e)
        return res if isinstance(res, dict) else {"success": False, "error": "unexpected STT result"}

    def _scoped(path: str) -> dict:
        try:
            from gateway.run import _profile_runtime_scope
            scope = _profile_runtime_scope(Path(os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")))
        except Exception:        # gateway internals moved: a plain call still works off-multiplex
            return _run(path)
        with scope:
            return _run(path)

    return _scoped


@dataclass
class VoiceNote:
    """What one audio attachment became."""
    ok: bool                     # a non-empty transcript exists
    text: str                    # ``🎙 …`` block (stub when not ok), without the file link
    transcript: str = ""
    duration_s: Optional[float] = None
    error: str = ""
    archived: bool = False


class Voice:
    """STT + corpus archive for audio parts of phone messages. ``stt`` is injectable (tests, other engines)."""

    def __init__(self, corpus_root: Optional[str | Path] = None, stt: Optional[SttFn] = None,
                 python: Optional[str] = None) -> None:
        self.corpus_root = Path(os.path.expanduser(str(corpus_root))) if corpus_root else None
        self.stt = stt
        self._python = python or sys.executable or "python3"

    # STT ---------------------------------------------------------------------
    def transcribe(self, path: str) -> tuple[str, str]:
        """(transcript, error). Never raises."""
        fn = self.stt or default_stt()
        if fn is None:
            return "", "no STT engine"
        try:
            res = fn(path)
        except Exception as e:
            logger.warning("[phone] STT failed for %s: %s", path, e)
            return "", f"{type(e).__name__}: {e}"
        if not (isinstance(res, dict) and res.get("success")):
            return "", str((res or {}).get("error") or "STT reported failure") if isinstance(res, dict) else "bad STT result"
        return str(res.get("transcript") or "").strip(), ""

    # corpus ------------------------------------------------------------------
    def ingest_script(self) -> Optional[Path]:
        script = self.corpus_root / "scripts" / "ingest.py" if self.corpus_root else None
        return script if script and script.is_file() else None

    def archive(self, path: str, note: str = "") -> bool:
        """Copy the audio into VoiceCorpus (``--copy``: the link in the transcript must keep working).

        Idempotent on the corpus side (sha256), so a retry is harmless. False when no corpus is
        configured or the ingest failed — the caller logs and moves on.
        """
        script = self.ingest_script()
        if script is None:
            logger.info("[phone] voice corpus not configured (set platforms.phone.extra.voice_corpus "
                        "or VOICE_CORPUS_DIR) — audio not archived")
            return False
        try:
            res = subprocess.run(
                [self._python, str(script), "--kind", CORPUS_KIND, "--copy", "--note", note or "phone upload", path],
                capture_output=True, text=True, timeout=INGEST_TIMEOUT_S, check=False)
        except (OSError, subprocess.SubprocessError) as e:
            logger.warning("[phone] voice corpus ingest failed: %s", e)
            return False
        if res.returncode != 0:
            logger.warning("[phone] voice corpus ingest exit %s: %s", res.returncode, (res.stderr or res.stdout)[-300:])
            return False
        return True

    # one attachment ----------------------------------------------------------
    def process(self, path: str, name: str) -> VoiceNote:
        """Transcribe + archive one cached audio file → the text that goes into the session."""
        duration = audio_duration(path)
        transcript, error = self.transcribe(path)
        archived = False
        try:
            archived = self.archive(path, note=f"phone upload: {name}")
        except Exception as e:  # the archive is a side artifact, never a reason to lose the message
            logger.warning("[phone] voice archive crashed: %s", e)
        line = caption(name, duration)
        if transcript:
            return VoiceNote(True, f"{MARK} {transcript}\n{line}", transcript, duration, "", archived)
        stub = STUB_FAILED if error else STUB_EMPTY
        return VoiceNote(False, f"{stub}\n{line}", "", duration, error or "empty transcript", archived)
