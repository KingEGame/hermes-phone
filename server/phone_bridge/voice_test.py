"""Unit tests for voice attachments → text (``voice.py``). Run: python3 voice_test.py

Stdlib only. STT is a fake; the corpus is a throw-away directory whose ``scripts/ingest.py`` is a stand-in
that honours the real CLI contract (``--kind K --copy --note N <file>``), so nothing touches the
owner's real VoiceCorpus.
"""
import json
import os
import struct
import sys
import tempfile
import unittest
import wave
from pathlib import Path

import voice

STAND_IN_INGEST = '''\
import argparse, json, shutil, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent
ap = argparse.ArgumentParser()
ap.add_argument("paths", nargs="*"); ap.add_argument("--kind", required=True)
ap.add_argument("--copy", action="store_true"); ap.add_argument("--note", default="")
a = ap.parse_args()
if a.kind != "phone-upload":
    sys.exit("bad kind " + a.kind)
for p in a.paths:
    dest = ROOT / "data" / a.kind; dest.mkdir(parents=True, exist_ok=True)
    shutil.copy2(p, dest / Path(p).name)
    with (ROOT / "MANIFEST.jsonl").open("a") as fh:
        fh.write(json.dumps({"kind": a.kind, "file": Path(p).name, "note": a.note}) + "\\n")
'''


def make_corpus(tmp: Path, script: str = STAND_IN_INGEST) -> Path:
    root = tmp / "corpus"
    (root / "scripts").mkdir(parents=True)
    (root / "scripts" / "ingest.py").write_text(script, encoding="utf-8")
    return root


def make_wav(path: Path, seconds: float = 1.0) -> Path:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000)
        w.writeframes(struct.pack("<h", 0) * int(8000 * seconds))
    return path


def ok_stt(text):
    return lambda path: {"success": True, "transcript": text}


class FormatTests(unittest.TestCase):
    def test_duration_labels(self):
        self.assertEqual(voice.format_duration(42), "0:42")
        self.assertEqual(voice.format_duration(62.4), "1:02")
        self.assertEqual(voice.format_duration(3723), "1:02:03")
        self.assertEqual(voice.format_duration(None), "")

    def test_caption_skips_unknown_duration(self):
        self.assertEqual(voice.caption("a.m4a", 42), "(голосовое, 0:42, a.m4a)")
        self.assertEqual(voice.caption("a.m4a", None), "(голосовое, a.m4a)")

    def test_wav_duration_from_header(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertAlmostEqual(voice.audio_duration(str(make_wav(Path(d) / "a.wav", 2.0))), 2.0, places=2)

    def test_unreadable_audio_has_no_duration(self):
        with tempfile.TemporaryDirectory() as d:
            junk = Path(d) / "x.m4a"; junk.write_bytes(b"not audio")
            self.assertIsNone(voice.audio_duration(str(junk)))


class TranscribeTests(unittest.TestCase):
    def test_success_text_has_mark_transcript_and_caption(self):
        with tempfile.TemporaryDirectory() as d:
            wav = make_wav(Path(d) / "memo.wav", 3)
            note = voice.Voice(stt=ok_stt("  привет мир  ")).process(str(wav), "memo.wav")
        self.assertTrue(note.ok)
        self.assertEqual(note.transcript, "привет мир")
        self.assertEqual(note.text, "🎙 привет мир\n(голосовое, 0:03, memo.wav)")

    def test_engine_error_gives_stub_not_exception(self):
        def boom(path):
            raise RuntimeError("model not loaded")
        with tempfile.TemporaryDirectory() as d:
            wav = make_wav(Path(d) / "a.wav")
            note = voice.Voice(stt=boom).process(str(wav), "a.wav")
        self.assertFalse(note.ok)
        self.assertTrue(note.text.startswith(voice.STUB_FAILED))
        self.assertIn("model not loaded", note.error)

    def test_reported_failure_gives_stub(self):
        with tempfile.TemporaryDirectory() as d:
            wav = make_wav(Path(d) / "a.wav")
            note = voice.Voice(stt=lambda p: {"success": False, "error": "no provider"}).process(str(wav), "a.wav")
        self.assertTrue(note.text.startswith(voice.STUB_FAILED))
        self.assertEqual(note.error, "no provider")

    def test_silence_gets_its_own_stub(self):
        with tempfile.TemporaryDirectory() as d:
            wav = make_wav(Path(d) / "a.wav")
            note = voice.Voice(stt=ok_stt("   ")).process(str(wav), "a.wav")
        self.assertFalse(note.ok)
        self.assertTrue(note.text.startswith(voice.STUB_EMPTY))

    def test_no_engine_in_this_environment_is_a_stub(self):
        # Outside the gateway venv ``tools.transcription_tools`` cannot be imported: fail-soft.
        orig = voice.default_stt
        voice.default_stt = lambda: None
        try:
            with tempfile.TemporaryDirectory() as d:
                note = voice.Voice().process(str(make_wav(Path(d) / "a.wav")), "a.wav")
        finally:
            voice.default_stt = orig
        self.assertFalse(note.ok)
        self.assertIn("no STT engine", note.error)


class CorpusTests(unittest.TestCase):
    def test_audio_is_copied_with_the_contract_args(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            corpus = make_corpus(tmp)
            wav = make_wav(tmp / "memo.wav")
            note = voice.Voice(corpus_root=corpus, stt=ok_stt("раз")).process(str(wav), "memo.wav")
            self.assertTrue(note.archived)
            self.assertTrue((corpus / "data" / "phone-upload" / "memo.wav").is_file())
            self.assertTrue(wav.is_file(), "copy, never move: the transcript links to the original")
            manifest = [json.loads(l) for l in (corpus / "MANIFEST.jsonl").read_text().splitlines()]
            self.assertEqual(manifest[0]["kind"], "phone-upload")
            self.assertIn("memo.wav", manifest[0]["note"])

    def test_audio_is_archived_even_when_stt_fails(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            corpus = make_corpus(tmp)
            wav = make_wav(tmp / "m.wav")
            note = voice.Voice(corpus_root=corpus, stt=lambda p: {"success": False}).process(str(wav), "m.wav")
            self.assertFalse(note.ok)
            self.assertTrue(note.archived)
            self.assertTrue((corpus / "data" / "phone-upload" / "m.wav").is_file())

    def test_no_corpus_configured_still_transcribes(self):
        with tempfile.TemporaryDirectory() as d:
            note = voice.Voice(stt=ok_stt("текст")).process(str(make_wav(Path(d) / "a.wav")), "a.wav")
        self.assertTrue(note.ok)
        self.assertFalse(note.archived)

    def test_missing_corpus_dir_is_not_an_error(self):
        with tempfile.TemporaryDirectory() as d:
            v = voice.Voice(corpus_root=Path(d) / "nope", stt=ok_stt("текст"))
            self.assertTrue(v.process(str(make_wav(Path(d) / "a.wav")), "a.wav").ok)

    def test_failing_ingest_does_not_lose_the_transcript(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            corpus = make_corpus(tmp, "import sys\nsys.exit('corpus is read-only')\n")
            note = voice.Voice(corpus_root=corpus, stt=ok_stt("текст")).process(str(make_wav(tmp / "a.wav")), "a.wav")
        self.assertTrue(note.ok)
        self.assertFalse(note.archived)

    def test_corpus_root_expands_home(self):
        v = voice.Voice(corpus_root="~/somewhere")
        self.assertEqual(v.corpus_root, Path(os.path.expanduser("~/somewhere")))


if __name__ == "__main__":
    unittest.main(verbosity=2)
