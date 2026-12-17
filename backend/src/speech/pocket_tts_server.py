"""Pocket TTS behind the Stack's engine guard (ISOLATION-04b).

`pocket-tts serve` has no key option, so the Stack starts it through this file: the same server (pocket_tts.main.serve, same model
loading, same app) with engine_guard's checks placed in front of every route, HTTP and websocket. Started as
`python pocket_tts_server.py --port <n>`; the key comes from STACK_ENGINE_KEY.

PERCEPT-14 adds the languages beyond English. The engine serves one language, the one `serve` loaded, so its own POST /tts route is
replaced by one that answers `<code>/<voice>` (`es/alba`, `pt/alba`) from that language's model, loaded on the first ask and kept, and
hands every other request to the original route untouched.
"""
import io
import json
import sys
import threading
from queue import Queue
from typing import BinaryIO, cast

import engine_guard
from fastapi import File, Form, HTTPException, UploadFile
from fastapi.responses import StreamingResponse
from pocket_tts import main as pocket
from pocket_tts.data.audio import stream_audio_chunks
from pocket_tts.models.tts_model import TTSModel
from pocket_tts.modules.stateful_module import ModelState

# The language each voice code asks for, and the caches behind one lock: a language model is heavy, so it is loaded once.
LANGUAGE_OF_CODE = {"es": "spanish", "pt": "portuguese"}
_cache_lock = threading.RLock()
_language_models: dict[str, TTSModel] = {}
_voice_states: dict[str, ModelState] = {}


class EngineGuard:
    """ASGI middleware: refuses a caller engine_guard refuses before any route (or the CORS layer) sees it."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
            method = scope.get("method", "GET") if scope["type"] == "http" else "GET"
            bad = engine_guard.refusal(method, scope.get("path", ""), headers.get("host"), headers.get("origin"), headers.get("authorization"))
            if bad:
                if scope["type"] == "websocket":
                    return await send({"type": "websocket.close", "code": 1008})
                status, code, message = bad
                body = json.dumps({"error": message, "code": code}).encode()
                extra = [(b"www-authenticate", b"Bearer")] if status == 401 else []
                await send({"type": "http.response.start", "status": status, "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()), *extra]})
                return await send({"type": "http.response.body", "body": body})
        await self.app(scope, receive, send)


def language_model(language: str) -> TTSModel:
    """The model of one language, loaded on the first ask and kept for every later one."""
    with _cache_lock:
        model = _language_models.get(language)
        if model is None:
            model = TTSModel.load_model(language=language)
            _language_models[language] = model
        return model


def voice_state(code: str, voice: str) -> ModelState:
    """The state of one named voice of one language, resolved once."""
    key = f"{code}/{voice}"
    with _cache_lock:
        state = _voice_states.get(key)
        if state is None:
            state = language_model(LANGUAGE_OF_CODE[code]).get_state_for_audio_prompt(voice)
            _voice_states[key] = state
        return state


def write_to_queue(queue: Queue, text_to_generate: str, model: TTSModel, model_state: ModelState):
    """Writes the audio into the streaming response as if it were a file, the way the package does it."""

    class FileLikeToQueue(io.IOBase):
        def __init__(self, queue: Queue):
            self.queue = queue

        def write(self, data: bytes):
            self.queue.put(data)

        def flush(self):
            pass

        def close(self):
            self.queue.put(None)

    audio_chunks = model.generate_audio_stream(model_state=model_state, text_to_generate=text_to_generate)
    stream_audio_chunks(cast(BinaryIO, FileLikeToQueue(queue)), audio_chunks, model.config.mimi.sample_rate)


def generate_data(text_to_generate: str, model: TTSModel, model_state: ModelState):
    queue: Queue = Queue()
    thread = threading.Thread(target=write_to_queue, args=(queue, text_to_generate, model, model_state))
    thread.start()
    while True:
        data = queue.get()
        if data is None:
            break
        yield data
    thread.join()


# The package's own route, kept for every request a language voice does not cover.
original_text_to_speech = pocket.text_to_speech
# Its POST /tts goes first in the router, so it would win the match; out it comes before the replacement is registered.
pocket.web_app.router.routes = [
    route for route in pocket.web_app.router.routes
    if not (getattr(route, "path", None) == "/tts" and "POST" in (getattr(route, "methods", None) or ()))
]


@pocket.web_app.post("/tts")
def text_to_speech(
    text: str = Form(...),
    voice_url: str | None = Form(None),
    voice_wav: UploadFile | None = File(None),
) -> StreamingResponse:
    """Speech from text: a `<code>/<voice>` pair from its language's model, everything else as the package serves it."""
    code, _, voice = (voice_url or "").partition("/")
    if code not in LANGUAGE_OF_CODE or not voice:
        return original_text_to_speech(text, voice_url, voice_wav)
    if not text.strip():
        raise HTTPException(status_code=400, detail="Text cannot be empty")
    model = language_model(LANGUAGE_OF_CODE[code])
    model_state = voice_state(code, voice)
    return StreamingResponse(
        generate_data(text, model, model_state),
        media_type="audio/wav",
        headers={
            "Content-Disposition": "attachment; filename=generated_speech.wav",
            "Transfer-Encoding": "chunked",
        },
    )


def main():
    port = int(sys.argv[sys.argv.index("--port") + 1])
    pocket.web_app.add_middleware(EngineGuard)  # added last, so it is outermost: it runs before the CORS layer
    pocket.serve(host="127.0.0.1", port=port, reload=False)  # the other options keep their own defaults, as `pocket-tts serve --host --port` did


if __name__ == "__main__":
    main()
