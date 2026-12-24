"""SEARCH-DDGS-01 / STACK-DDGS-01: the ddgs search sidecar, owned and supervised by the Stack.

A tiny local HTTP service around the maintained `ddgs` library. Home (lib/retrieval/ddgsSource.ts)
is its only caller. The library owns the browser-like client: this file passes it no proxy, builds
ONE client for the life of the process and reuses it, and never rotates or picks an identity.
Requests that carry an Origin header (a web page) or a Host other than loopback are refused, so only
a local program such as Home can use it.

    GET /health                    ->  200 {"ok":true}   the Stack's readiness check; searches nothing
    GET /search?q=<words>&max=<n>  ->  200 {"rows":[{"title","url","snippet"}]}
                                       plus "shortened":true when a long query was shortened (first 6 content words) to find them
                                       429 {"error":"blocked"}   every engine pushed back; Home goes quiet
                                       (no results from engines that answered stays 200 {"rows":[]})
                                       502 {"error":"failed"}    anything else

Binds 127.0.0.1 only. Logs nothing about the words searched.
Run by the Stack (STACK-DDGS-01) from its managed Python environment; port from DDGS_SIDECAR_PORT.
"""
import json
import os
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
FALLBACK_BACKENDS = ("brave", "wikipedia", "grokipedia", "mojeek", "startpage", "yahoo", "google", "duckduckgo")
FALLBACK_REGION = "wt-wt"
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


def rows_of(hits: list[dict]) -> list[dict]:
    rows, seen = [], set()
    for h in hits:
        url = real_address(h)
        if not url or is_ad_redirect(url):
            continue
        key = address_key(url)
        if key in seen:
            continue
        seen.add(key)
        rows.append({"title": h.get("title", ""), "url": url, "snippet": h.get("body", "")})
    return rows


def attempt(query: str, limit: int) -> tuple[list[dict], bool]:
    """Ask `auto`, then each remaining engine alone, then `auto` in a second region. Returns (rows,
    all_blocked): all_blocked is true only when every try failed with a block or challenge."""
    available = installed_backends()
    tries = [("auto", None)] + [(b, None) for b in FALLBACK_BACKENDS if b in available] + [("auto", FALLBACK_REGION)]
    blocked = 0
    for backend, region in tries:
        kwargs = {"max_results": limit, "backend": backend}
        if region:
            kwargs["region"] = region
        try:
            hits = CLIENT.text(query, **kwargs)
        except DDGSException as err:  # RatelimitException is a DDGSException
            if is_block(err):
                blocked += 1
            elif "no results" not in str(err).lower():
                raise
            continue
        rows = rows_of(hits)  # rows without a real address are dropped; none left means the next engine
        if rows:
            return rows, False
    return [], blocked == len(tries)


def search(query: str, limit: int) -> dict:
    """{"rows": [...]} (plus "shortened": true when the shortened query found the rows).
    Raises RatelimitException when every engine was blocked."""
    rows, all_blocked = attempt(query, limit)
    if rows:
        return {"rows": rows}
    if all_blocked:
        raise RatelimitException("every search backend was blocked")
    if len(query.split()) > LONG_QUERY_WORDS:
        short = shorten(query)
        if short and short != query:
            rows, all_blocked = attempt(short, limit)
            if rows:
                return {"rows": rows, "shortened": True}
            if all_blocked:
                raise RatelimitException("every search backend was blocked")
    return {"rows": []}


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
        except RatelimitException:
            self._send(429, {"error": "blocked"})
        except Exception:
            self._send(502, {"error": "failed"})

    def log_message(self, *args) -> None:  # never log requests: they hold the words searched
        pass


if __name__ == "__main__":
    port = int(os.environ.get("DDGS_SIDECAR_PORT", "8793"))
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
