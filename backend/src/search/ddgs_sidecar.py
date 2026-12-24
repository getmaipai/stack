"""SEARCH-DDGS-01 / STACK-DDGS-01: the ddgs search sidecar, owned and supervised by the Stack.

A tiny local HTTP service around the maintained `ddgs` library. Home (lib/retrieval/ddgsSource.ts)
is its only caller. The library owns the browser-like client: this file passes it no proxy, builds
ONE client for the life of the process and reuses it, and never rotates or picks an identity.
Requests that carry an Origin header (a web page) or a Host other than loopback are refused, so only
a local program such as Home can use it.

    GET /health                    ->  200 {"ok":true}   the Stack's readiness check; searches nothing
    GET /search?q=<words>&max=<n>  ->  200 {"rows":[{"title","url","snippet"}]}
                                       plus "shortened":true when a long query was shortened (first 6 content words) to find them
                                       429 {"error":"blocked"}   every try pushed back; Home goes quiet
                                       (no results from engines that answered stays 200 {"rows":[]})
                                       502 {"error":"failed"}    anything else

Binds 127.0.0.1 only. Logs nothing about the words searched.
Run by the Stack (STACK-DDGS-01) from its managed Python environment; port from DDGS_SIDECAR_PORT.
"""
from __future__ import annotations

import json
import os
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from ddgs import DDGS
from ddgs.exceptions import DDGSException, RatelimitException

MAX_ROWS = 10
CLIENT = DDGS()  # one client for the process: one identity, no per-request rotation
BLOCK_WORDS = ("ratelimit", "rate limit", "challenge", "429", "403", "202", "captcha", "blocked", "bot")

# SIDECAR-EMPTY-01. Only engines the library already searches in its own `auto` mode are ever tried: when
# `auto` answers nothing, each engine is asked on its own (a block on one must not hide the rest), in this
# order; engines the installed ddgs does not list are skipped. A second region is tried for `auto` last.
FALLBACK_BACKENDS = ("brave", "mojeek", "startpage", "yahoo", "google", "duckduckgo", "wikipedia", "grokipedia")
# A burst of engine requests is itself what gets an address blocked, so one form of a query makes at most
# MAX_TRIES tries (auto plus the first fallbacks) with TRY_PAUSE seconds between them.
MAX_TRIES = 4
TRY_PAUSE = 0.3
# Ads fill the top of a shopping result page, so each engine is asked for more rows than the caller wants.
ASK_FACTOR = 2
LONG_QUERY_WORDS = 8  # a query of more than this many words may be shortened once
SHORT_QUERY_WORDS = 6
STOP_WORDS = frozenset(
    "a an and are as at be by can do for from has have how i in is it its me my of on or our so than that the their "
    "them then there these this to under up was we what when where which who why will with you your".split()
)


def installed_backends() -> set[str]:
    try:
        from ddgs.engines import ENGINES

        return set(ENGINES["text"])
    except Exception:
        return set(FALLBACK_BACKENDS)


def is_block(err: Exception) -> bool:
    return isinstance(err, RatelimitException) or any(w in str(err).lower() for w in BLOCK_WORDS)


def shorten(query: str) -> str:
    """The first SHORT_QUERY_WORDS words of the query that are not stop words, in their order. Plain code:
    no model, no topic list, no rewriting, and never a word the caller did not send."""
    words = [w for w in query.split() if w.lower().strip(".,;:!?\"'()") not in STOP_WORDS]
    return " ".join(words[:SHORT_QUERY_WORDS])


def real_address(hit: dict) -> str:
    """The result's own absolute http(s) address, or "". `href` first, then `url`; a relative path (an engine's
    redirector such as /go/v1/...) is never followed, resolved or kept."""
    for field in ("href", "url"):
        value = str(hit.get(field) or "").strip()
        if urlparse(value).scheme in ("http", "https") and urlparse(value).netloc:
            return value
    return ""


# Ad and click-tracker redirects are not pages anyone can read: a result whose address matches is dropped. Each
# entry is (host suffix, path prefix); an empty prefix means the whole host. Matching is on the parsed host and
# path only, never a regex over the whole address. Keep this list SHORT: a real page on a search company's own
# site (for example bing.com/news/...) must stay.
AD_REDIRECT_PATTERNS = (
    ("bing.com", "/aclick"),
    ("duckduckgo.com", "/y.js"),
    ("googleadservices.com", ""),
    ("doubleclick.net", ""),
    ("googlesyndication.com", ""),
)


def is_ad_redirect(url: str) -> bool:
    parts = urlparse(url)
    host = (parts.hostname or "").lower()
    path = parts.path.lower()
    for suffix, prefix in AD_REDIRECT_PATTERNS:
        if (host == suffix or host.endswith("." + suffix)) and path.startswith(prefix):
            return True
    if path.startswith("/aclick") or "aclick/" in path or "adclick" in path:
        return True
    return bool(parts.query) and path.rstrip("/").rsplit("/", 1)[-1] == "click"


def address_key(url: str) -> str:
    parts = urlparse(url)
    return f"{parts.scheme.lower()}://{(parts.netloc).lower()}{parts.path.rstrip('/')}?{parts.query}"


def error_class(err: BaseException) -> str:
    """A name from a fixed set for a failed try: counted, never the message (it may hold the query)."""
    text = str(err).lower()
    if isinstance(err, TimeoutError) or "timeout" in text or "timed out" in text:
        return "timeout"
    if isinstance(err, (ConnectionError, OSError)) or "connect" in text or "network" in text:
        return "network"
    if isinstance(err, DDGSException):
        return "engine"
    return "other"


def new_stats() -> dict:
    return {"tries": 0, "blocked": 0, "empty": 0, "errors": {}, "engines": {}}


def engine_stats(stats: dict, backend: str) -> dict:
    return stats["engines"].setdefault(
        backend, {"hits": 0, "kept": 0, "not_absolute": 0, "ad": 0, "duplicate": 0}
    )


def rows_of(hits: list[dict], counts: dict | None = None) -> list[dict]:
    counts = counts if counts is not None else {"hits": 0, "kept": 0, "not_absolute": 0, "ad": 0, "duplicate": 0}
    rows, seen = [], set()
    for h in hits:
        counts["hits"] += 1
        url = real_address(h)
        if not url:
            counts["not_absolute"] += 1
            continue
        if is_ad_redirect(url):
            counts["ad"] += 1
            continue
        key = address_key(url)
        if key in seen:
            counts["duplicate"] += 1
            continue
        seen.add(key)
        counts["kept"] += 1
        rows.append({"title": h.get("title", ""), "url": url, "snippet": h.get("body", "")})
    return rows


class SearchFailed(Exception):
    """Every try crashed with something other than a block or an empty answer; carries the error class."""

    def __init__(self, cls: str, stats: dict):
        super().__init__(cls)
        self.cls = cls
        self.stats = stats


def attempt(query: str, limit: int, stats: dict) -> tuple[list[dict], bool, bool]:
    """Ask `auto`, then the first fallback engines alone (at most MAX_TRIES tries, a short pause between).
    Returns (rows, all_blocked, all_failed): all_blocked when every try was a block or challenge; all_failed
    when every try crashed (neither blocked nor a clean empty answer). Counts go into `stats`."""
    available = installed_backends()
    tries = ["auto"] + [b for b in FALLBACK_BACKENDS if b in available]
    tries = tries[:MAX_TRIES]
    blocked = errored = 0
    for i, backend in enumerate(tries):
        if i:
            time.sleep(TRY_PAUSE)
        stats["tries"] += 1
        try:
            hits = CLIENT.text(query, max_results=min(30, limit * ASK_FACTOR), backend=backend)
        except Exception as err:  # one engine crashing must not fail the search
            if isinstance(err, DDGSException) and is_block(err):
                blocked += 1
                stats["blocked"] += 1
            elif isinstance(err, DDGSException) and "no results" in str(err).lower():
                stats["empty"] += 1
            else:
                errored += 1
                cls = error_class(err)
                stats["errors"][cls] = stats["errors"].get(cls, 0) + 1
            continue
        rows = rows_of(hits, engine_stats(stats, backend))
        if rows:
            return rows[:limit], False, False
        stats["empty"] += 1
    return [], blocked == len(tries), errored == len(tries)


def search(query: str, limit: int) -> dict:
    """{"rows": [...], "diag": counts} (plus "shortened": true when the shortened query found the rows).
    Raises RatelimitException when every engine was blocked and SearchFailed when every try crashed.
    The diag holds counts only, never the words searched."""
    stats = new_stats()

    def fail(all_blocked: bool, all_failed: bool) -> None:
        if all_blocked:
            exc = RatelimitException("every search backend was blocked")
            exc.stats = stats  # type: ignore[attr-defined]
            raise exc
        if all_failed:
            cls = max(stats["errors"], key=stats["errors"].get)
            raise SearchFailed(cls, stats)

    rows, all_blocked, all_failed = attempt(query, limit, stats)
    if rows:
        return {"rows": rows, "diag": stats}
    fail(all_blocked, all_failed)
    if len(query.split()) > LONG_QUERY_WORDS:
        short = shorten(query)
        if short and short != query:
            rows, all_blocked, all_failed = attempt(short, limit, stats)
            if rows:
                return {"rows": rows, "shortened": True, "diag": stats}
            fail(all_blocked, all_failed)
    return {"rows": [], "diag": stats}


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        if self.headers.get("Origin") or host not in ("127.0.0.1", "localhost", "[::1]"):
            return self._send(403, {"error": "local callers only"})
        url = urlparse(self.path)
        if url.path == "/health":
            return self._send(200, {"ok": True})
        if url.path != "/search":
            return self._send(404, {"error": "not found"})
        params = parse_qs(url.query)
        query = (params.get("q") or [""])[0].strip()
        if not query:
            return self._send(400, {"error": "q is required"})
        try:
            limit = max(1, min(MAX_ROWS, int((params.get("max") or ["8"])[0])))
        except ValueError:
            limit = 8
        try:
            self._send(200, search(query, limit))
        except RatelimitException as err:
            self._send(429, {"error": "blocked", "diag": getattr(err, "stats", None)})
        except SearchFailed as err:
            self._send(502, {"error": "failed", "class": err.cls, "diag": err.stats})
        except Exception as err:
            self._send(502, {"error": "failed", "class": error_class(err)})

    def log_message(self, *args) -> None:  # never log requests: they hold the words searched
        pass


if __name__ == "__main__":
    port = int(os.environ.get("DDGS_SIDECAR_PORT", "8793"))
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
