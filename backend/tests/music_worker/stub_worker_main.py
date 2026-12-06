"""Runs the real music_worker.py main loop on stdin and stdout with the stubs from stubs.py. STUB_WHISPER_TEXT is what the fake speech model hears."""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from stubs import load_worker  # noqa: E402

module, _calls = load_worker(os.environ.get("STUB_WHISPER_TEXT", ""), quiet=False)
module.main()
