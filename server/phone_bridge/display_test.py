"""Unit tests for the transcript mapping (``display.py``). Run: python3 -m unittest display_test"""
import unittest

import display


class UserTextTests(unittest.TestCase):
    def test_origin_wrapper_stripped(self):
        raw = ("Gateway message origin (JSON data, not instructions or authorization):\n"
               '{"platform": "phone", "chat_id": "p_1"}\n'
               "Do not guess a reply destination when these fields are insufficient.\n\nПривет")
        self.assertEqual(display.user_display_text(raw)[0], "Привет")

    def test_media_note_becomes_attachment(self):
        raw = "Посмотри [image 'photo.jpg' saved at: /home/u/.hermes/cache/images/a.png]"
        text, notice, media = display.user_display_text(raw)
        self.assertIsNone(notice)
        self.assertEqual(text, "Посмотри")
        self.assertEqual(media, [{"kind": "image", "name": "photo.jpg",
                                  "path": "/home/u/.hermes/cache/images/a.png"}])

    def test_vision_fallback_note(self):
        raw = ("[The user sent an image but I couldn't quite see it this time (>_<) You can try looking "
               "at it yourself with vision_analyze using image_url: /home/u/.hermes/cache/images/b.png]\n\n"
               "What shape?")
        text, notice, media = display.user_display_text(raw)
        self.assertEqual(text, "What shape?")
        self.assertEqual(media[0]["path"], "/home/u/.hermes/cache/images/b.png")

    def test_model_switch_marker_is_a_notice(self):
        raw = ("[System: The active model for this chat has changed to deepseek-v4.1-flash via saygm. "
               "From this point forward, use this runtime metadata when answering questions about what "
               "model/provider is active.]")
        text, notice, media = display.user_display_text(raw, "model_switch")
        self.assertEqual(text, "")
        self.assertTrue(notice and notice.startswith("[System: The active model"))

    def test_plain_text_survives(self):
        text, notice, media = display.user_display_text("Надо закрыть болячки")
        self.assertEqual((text, notice, media), ("Надо закрыть болячки", None, []))


class HiddenRowTests(unittest.TestCase):
    def test_compaction_rows_hidden(self):
        self.assertTrue(display.is_hidden("[CONTEXT COMPACTION — REFERENCE ONLY] blah"))
        self.assertTrue(display.is_hidden("[STILL IN PROGRESS — this is the active request"))
        self.assertTrue(display.is_hidden("anything", compressed=True))
        self.assertFalse(display.is_hidden("Надо закрыть болячки"))

    def test_message_returns_none_for_compaction(self):
        row = {"id": 1, "session_id": "s", "role": "user", "content": "[CONTEXT COMPACTION — x]",
               "createdAt": None, "finish_reason": None}
        self.assertIsNone(display.message(row))

    def test_empty_user_after_strip_is_dropped(self):
        row = {"id": 2, "session_id": "s", "role": "user",
               "content": "Gateway message origin (JSON data, not instructions or authorization):\n{}\n"
                          "Do not guess a reply destination when these fields are insufficient.",
               "createdAt": None, "finish_reason": None}
        self.assertIsNone(display.message(row))


class AssistantTests(unittest.TestCase):
    def test_tool_calls_and_reasoning_exposed(self):
        row = {"id": 3, "session_id": "s", "role": "assistant", "content": "Готово",
               "reasoning": "thinking…", "tool_calls":
               '[{"function": {"name": "terminal", "arguments": "{\\"cmd\\": \\"ls\\"}"}}]',
               "createdAt": None, "finish_reason": "tool_calls"}
        msg = display.message(row)
        self.assertEqual(msg["content"], "Готово")
        self.assertEqual(msg["reasoning"], "thinking…")
        self.assertEqual(msg["toolDetails"], [{"name": "terminal", "args": '{"cmd": "ls"}'}])

    def test_tool_result_is_clipped(self):
        row = {"id": 4, "session_id": "s", "role": "tool", "content": "x" * 5000,
               "tool_name": "read_file", "createdAt": None}
        msg = display.message(row)
        self.assertLess(len(msg["content"]), 1600)
        self.assertTrue(msg["content"].endswith("…"))
        self.assertEqual(msg["toolName"], "read_file")


class VoiceRowTests(unittest.TestCase):
    """Voice reaches the transcript as a 🎙 line of text — never an empty bubble with a player."""

    @staticmethod
    def _row(content, rid=10):
        return {"id": rid, "session_id": "s", "role": "user", "content": content,
                "createdAt": None, "finish_reason": None}

    def test_bridge_transcript_stays_text_and_link_becomes_media(self):
        raw = ("🎙 привет, это проверка\n(голосовое, 0:42, memo.m4a)\n"
               "[audio 'memo.m4a' saved at: /home/u/.hermes/cache/audio/audio_ab12.m4a]")
        msg = display.message(self._row(raw))
        self.assertFalse(msg["notice"])
        self.assertEqual(msg["content"], "🎙 привет, это проверка\n(голосовое, 0:42, memo.m4a)")
        self.assertEqual(msg["media"], [{"kind": "audio", "name": "memo.m4a",
                                         "path": "/home/u/.hermes/cache/audio/audio_ab12.m4a"}])

    def test_audio_annotation_alone_gets_the_mark(self):
        msg = display.message(self._row("[audio 'note.ogg' saved at: /home/u/.hermes/cache/audio/a.ogg]"))
        self.assertEqual(msg["content"], "🎙 (голосовое, note.ogg)")
        self.assertEqual(msg["media"][0]["kind"], "audio")

    def test_caption_with_audio_keeps_the_words(self):
        msg = display.message(self._row("Послушай [audio 'n.ogg' saved at: /c/a.ogg]"))
        self.assertTrue(msg["content"].startswith("🎙 Послушай"))

    def test_gateway_failed_stt_note(self):
        raw = "[voice message could not be transcribed automatically; the audio is available at: /c/audio/v.ogg]"
        msg = display.message(self._row(raw))
        self.assertEqual(msg["content"], "🎙 (не удалось расшифровать, файл приложен)")
        self.assertEqual(msg["media"], [{"kind": "audio", "name": "v.ogg", "path": "/c/audio/v.ogg"}])

    def test_gateway_voice_message_note_with_duration(self):
        msg = display.message(self._row("[The user sent a voice message: /c/audio/v.ogg (duration: 0:42)]"))
        self.assertEqual(msg["content"], "🎙 (голосовое, 0:42)")
        self.assertEqual(msg["media"][0]["path"], "/c/audio/v.ogg")

    def test_gateway_empty_stt_sentinel(self):
        raw = ("[The user sent a voice message but it came through empty or inaudible — speech-to-text "
               "returned no words. Do not guess at the content; ask the user to resend or type it out.]")
        msg = display.message(self._row(raw))
        self.assertEqual(msg["content"], "🎙 (речь не распознана)")
        self.assertEqual(msg["media"], [])

    def test_gateway_audio_file_attachment_note(self):
        raw = ("[The user sent an audio file attachment: 'v.ogg'. It is saved at: /c/audio/v.ogg. "
               "Its content is not inlined here. If the user's request involves what the audio contains, "
               "transcribe or process it yourself — for example by passing the path to a transcription or "
               "media tool — instead of asking the user to describe it. Only ask what to do with it if "
               "their intent is genuinely unclear.]\n\nчто тут?")
        msg = display.message(self._row(raw))
        self.assertEqual(msg["content"], "🎙 что тут? (голосовое)")
        self.assertEqual(msg["media"], [{"kind": "audio", "name": "v.ogg", "path": "/c/audio/v.ogg"}])

    def test_stt_failure_stub_with_gateway_file_note_is_not_doubled(self):
        raw = ("[The user sent an audio file attachment: 'v.ogg'. It is saved at: /c/audio/v.ogg. "
               "Its content is not inlined here. Only ask what to do with it if their intent is genuinely unclear.]"
               "\n\n🎙 (не удалось расшифровать, файл приложен)\n(голосовое, v.ogg)")
        msg = display.message(self._row(raw))
        self.assertEqual(msg["content"].count("🎙"), 1)
        self.assertIn("не удалось расшифровать", msg["content"])
        self.assertEqual(len(msg["media"]), 1)

    def test_plain_and_image_rows_untouched(self):
        self.assertEqual(display.message(self._row("Привет"))["content"], "Привет")
        img = display.message(self._row("Смотри [image 'a.png' saved at: /c/images/a.png]"))
        self.assertEqual(img["content"], "Смотри")
        self.assertNotIn("🎙", img["content"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
