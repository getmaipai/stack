"""The real music_worker.run() path for the sung-word check on an instrumental (MUSIC-GEN-15, child safety).

Faked, and only these: the ACE-Step model (acestep.inference.generate_music returns a stub file), the MLX
runtime (mlx.core), the speech model (mlx_whisper.transcribe returns what a test sets), and the checkpoint
loader, audio reader and AAC encoder. Everything else is music_worker's own code: run(), generate(), the
transcribe branch, _transcribe() and its empty-text and failure rules.
"""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
from stubs import load_worker as _load_worker  # noqa: E402


def _request(tmp, whisper_dir, **over):
    out = os.path.join(tmp, "song.m4a")
    base = {"id": "j1", "task": "text2music", "caption": "gentle piano", "instrumental": True, "transcribe": True,
            "duration_s": 30, "output": out, "ckpt_dir": tmp, "ffmpeg": "/bin/ffmpeg", "whisper_dir": whisper_dir, "workdir": tmp}
    base.update(over)
    return base


class InstrumentalTranscript(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.whisper = os.path.join(self.tmp, "whisper")
        os.makedirs(self.whisper)
        open(os.path.join(self.whisper, "weights.npz"), "wb").write(b"x")

    def test_a_checked_instrumental_is_really_transcribed_and_the_words_come_back(self):
        module, calls = _load_worker("sing a bad word")
        result = module.run(_request(self.tmp, self.whisper, transcribe_instrumental=True))
        self.assertEqual(len(calls), 1)
        self.assertEqual(result["transcript"], "sing a bad word")

    def test_a_checked_instrumental_with_no_words_answers_an_empty_transcript(self):
        module, calls = _load_worker("   ")
        result = module.run(_request(self.tmp, self.whisper, transcribe_instrumental=True))
        self.assertEqual(len(calls), 1)
        self.assertEqual(result["transcript"], "")

    def test_a_checked_instrumental_whose_check_cannot_run_is_unavailable_never_empty(self):
        module, calls = _load_worker(RuntimeError("boom"))
        with self.assertRaises(module.TranscriptUnavailable):
            module.run(_request(self.tmp, self.whisper, transcribe_instrumental=True))
        module, calls = _load_worker("x")
        with self.assertRaises(module.TranscriptUnavailable):
            module.run(_request(self.tmp, os.path.join(self.tmp, "missing"), transcribe_instrumental=True))

    def test_an_instrumental_without_the_new_field_keeps_the_old_empty_answer(self):
        module, calls = _load_worker("sing a bad word")
        result = module.run(_request(self.tmp, self.whisper))
        self.assertEqual(calls, [])
        self.assertEqual(result["transcript"], "")

    def test_a_sung_song_with_an_empty_transcript_is_still_unavailable(self):
        module, calls = _load_worker("")
        with self.assertRaises(module.TranscriptUnavailable):
            module.run(_request(self.tmp, self.whisper, instrumental=False, lyrics="[Verse]\nla la"))


if __name__ == "__main__":
    unittest.main()
