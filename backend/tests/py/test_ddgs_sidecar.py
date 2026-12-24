"""SIDECAR-EMPTY-01: the sidecar tries the library's other backends, shortens a long query once, and says blocked when every backend was blocked."""
import contextlib
import http.client
import importlib
import io
import json
import os
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "src", "search"))
import fake_ddgs_setup  # noqa: E402

Fake, DDGSException, RatelimitException = fake_ddgs_setup.install()
sidecar = importlib.import_module("ddgs_sidecar")
ROW = {"title": "t", "href": "https://example.com/a", "body": "b"}
LONG = "find a quiet robot vacuum under three hundred dollars for a small apartment"


PAUSES = []
sidecar.time.sleep = PAUSES.append  # no real waiting in tests; the pauses are recorded
FIXTURE = json.load(open(os.path.join(os.path.dirname(__file__), "shopping_hits.json")))


def run(script, query, limit=8):
    Fake.calls = []
    Fake.sizes = []
    del PAUSES[:]
    Fake.script = script
    return sidecar.search(query, limit)


class Tests(unittest.TestCase):
    def test_empty_auto_falls_through_to_next_backend(self):
        def script(q, backend, region):
            if backend == "brave":
                return [ROW]
            raise DDGSException("No results found.")
        out = run(script, "robot vacuum")
        self.assertEqual(len(out["rows"]), 1)
        self.assertGreater(len(Fake.calls), 1)
        self.assertEqual(Fake.calls[0][1], "auto")
        names = {c[1] for c in Fake.calls}
        self.assertTrue(names <= {"auto", "brave", "duckduckgo", "google", "grokipedia", "mojeek", "startpage", "wikipedia", "yahoo"})

    def test_challenge_on_one_backend_tries_the_rest(self):
        def script(q, backend, region):
            if backend == "mojeek":
                return [ROW]
            raise DDGSException("https://lite.duckduckgo.com/lite/ 202 Ratelimit")
        self.assertEqual(len(run(script, "robot vacuum")["rows"]), 1)

    def test_long_query_with_zero_rows_retries_shortened(self):
        def script(q, backend, region):
            if len(q.split()) <= 6:
                return [ROW]
            raise DDGSException("No results found.")
        out = run(script, LONG)
        self.assertEqual(len(out["rows"]), 1)
        self.assertTrue(out["shortened"])
        short = [c[0] for c in Fake.calls if len(c[0].split()) <= 6][0]
        self.assertEqual(short, "find quiet robot vacuum three hundred")
        for w in short.split():
            self.assertIn(w, LONG.split())

    def test_short_query_is_never_shortened(self):
        out = run(lambda q, b, r: (_ for _ in ()).throw(DDGSException("No results found.")), "robot vacuum cleaner")
        self.assertEqual(out["rows"], [])
        self.assertFalse(out.get("shortened", False))
        self.assertEqual({c[0] for c in Fake.calls}, {"robot vacuum cleaner"})

    def test_every_backend_blocked_raises_ratelimit(self):
        def script(q, backend, region):
            raise DDGSException("202 Ratelimit")
        with self.assertRaises(RatelimitException):
            run(script, LONG)

    def test_genuine_no_results_is_empty_not_blocked(self):
        def script(q, backend, region):
            raise DDGSException("No results found.")
        self.assertEqual(run(script, LONG)["rows"], [])

    def test_no_log_line_holds_the_query(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            run(lambda q, b, r: (_ for _ in ()).throw(DDGSException("No results found.")), LONG)
            sidecar.Handler.log_message(object.__new__(sidecar.Handler), "%s", LONG)
        self.assertNotIn("quiet robot", out.getvalue() + err.getvalue())

    def test_relative_url_row_is_dropped(self):
        bad = {"title": "t", "href": "/go/v1/AYwgXYZ", "body": "b"}
        out = run(lambda q, b, r: [bad, ROW], "robot vacuum")
        self.assertEqual([r["url"] for r in out["rows"]], ["https://example.com/a"])

    def test_relative_href_resolved_from_real_url_field(self):
        both = {"title": "t", "href": "/go/v1/AYwgXYZ", "url": "https://example.org/real", "body": "b"}
        out = run(lambda q, b, r: [both], "robot vacuum")
        self.assertEqual(out["rows"][0]["url"], "https://example.org/real")

    def test_non_http_schemes_are_dropped(self):
        odd = {"title": "t", "href": "javascript:alert(1)", "body": "b"}
        self.assertEqual(run(lambda q, b, r: [odd], "robot vacuum")["rows"], [])

    def test_all_relative_from_one_engine_falls_through_to_next(self):
        bad = {"title": "t", "href": "/go/v1/AYwgXYZ", "body": "b"}
        out = run(lambda q, b, r: [bad] if b in ("auto", "brave") else [ROW], "robot vacuum")
        self.assertEqual([r["url"] for r in out["rows"]], ["https://example.com/a"])
        self.assertGreater(len(Fake.calls), 2)

    def test_all_relative_everywhere_is_empty_not_blocked(self):
        bad = {"title": "t", "href": "/go/v1/AYwgXYZ", "body": "b"}
        self.assertEqual(run(lambda q, b, r: [bad], "robot vacuum")["rows"], [])

    def test_ad_and_click_redirect_rows_are_dropped(self):
        ads = [
            "https://www.bing.com/aclick?ld=abc",
            "https://duckduckgo.com/y.js?ad_provider=x",
            "https://www.googleadservices.com/pagead/aclk?sa=L",
            "https://ad.doubleclick.net/ddm/clk/1",
            "https://pagead2.googlesyndication.com/pagead/x",
            "https://shop.example.com/adclick/123",
            "https://shop.example.com/click?id=9",
        ]
        hits = [{"title": "t", "href": u, "body": "b"} for u in ads] + [ROW]
        out = run(lambda q, b, r: hits, "robot vacuum")
        self.assertEqual([r["url"] for r in out["rows"]], ["https://example.com/a"])

    def test_real_bing_pages_are_kept(self):
        keep = ["https://www.bing.com/news/search?q=x", "https://www.bing.com/news/articles/1", "https://example.com/click-here-guide"]
        hits = [{"title": "t", "href": u, "body": "b"} for u in keep]
        out = run(lambda q, b, r: hits, "robot vacuum")
        self.assertEqual([r["url"] for r in out["rows"]], keep)

    def test_duplicate_addresses_dropped_keeping_first(self):
        hits = [
            {"title": "first", "href": "https://Example.com/a/", "body": "b"},
            {"title": "second", "href": "https://example.com/a", "body": "b"},
            {"title": "other", "href": "https://example.com/b", "body": "b"},
        ]
        out = run(lambda q, b, r: hits, "robot vacuum")
        self.assertEqual([r["title"] for r in out["rows"]], ["first", "other"])

    def test_all_ad_rows_from_one_engine_fall_through(self):
        ad = {"title": "t", "href": "https://www.bing.com/aclick?ld=abc", "body": "b"}
        out = run(lambda q, b, r: [ad] if b in ("auto", "brave") else [ROW], "robot vacuum")
        self.assertEqual([r["url"] for r in out["rows"]], ["https://example.com/a"])

    def test_real_shaped_shopping_hits_keep_the_real_pages(self):
        out = run(lambda q, b, r: FIXTURE, "quiet robot vacuum")
        self.assertEqual(len(out["rows"]), 5)
        self.assertTrue(all("bing.com" not in r["url"] for r in out["rows"]))
        d = out["diag"]["engines"]["auto"]
        self.assertEqual((d["hits"], d["kept"], d["ad"], d["duplicate"], d["not_absolute"]), (8, 5, 3, 0, 0))

    def test_ads_do_not_crowd_out_real_rows_the_engine_is_asked_for_more(self):
        run(lambda q, b, r: FIXTURE, "quiet robot vacuum", 8)
        self.assertEqual(Fake.sizes[0], 16)

    def test_tries_per_query_are_capped_with_a_pause_between(self):
        def script(q, backend, region):
            raise DDGSException("202 Ratelimit")
        with self.assertRaises(RatelimitException):
            run(script, "robot vacuum")
        self.assertEqual(len(Fake.calls), sidecar.MAX_TRIES)
        self.assertEqual(len(PAUSES), sidecar.MAX_TRIES - 1)

    def test_long_empty_query_uses_at_most_two_capped_forms(self):
        run(lambda q, b, r: (_ for _ in ()).throw(DDGSException("No results found.")), LONG)
        self.assertEqual(len(Fake.calls), 2 * sidecar.MAX_TRIES)

    def test_diag_holds_counts_only_never_the_query(self):
        out = run(lambda q, b, r: FIXTURE, LONG)
        text = json.dumps(out["diag"])
        for word in ("quiet", "robot", "vacuum", "apartment"):
            self.assertNotIn(word, text)

    def test_one_engine_crashing_does_not_fail_the_search(self):
        def script(q, backend, region):
            if backend == "auto":
                raise ValueError("boom with the words " + q)
            return [ROW]
        out = run(script, "robot vacuum")
        self.assertEqual(len(out["rows"]), 1)
        self.assertEqual(out["diag"]["errors"], {"other": 1})

    def test_http_every_try_crashed_is_a_counted_502_not_a_silent_one(self):
        status, body = self._get(lambda q, b, r: (_ for _ in ()).throw(ValueError("boom")), "robot vacuum")
        self.assertEqual(status, 502)
        self.assertEqual(body["error"], "failed")
        self.assertEqual(body["class"], "other")
        self.assertEqual(body["diag"]["errors"], {"other": sidecar.MAX_TRIES})
        self.assertNotIn("robot", json.dumps(body))

    def test_error_classes_come_from_a_fixed_set(self):
        self.assertEqual(sidecar.error_class(TimeoutError()), "timeout")
        self.assertEqual(sidecar.error_class(ConnectionError()), "network")
        self.assertEqual(sidecar.error_class(DDGSException("Timeout")), "timeout")
        self.assertEqual(sidecar.error_class(DDGSException("odd")), "engine")
        self.assertEqual(sidecar.error_class(KeyError("x")), "other")

    def _get(self, script, query):
        Fake.script = script
        server = ThreadingHTTPServer(("127.0.0.1", 0), sidecar.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1])
            conn.request("GET", "/search?q=" + query.replace(" ", "+"))
            resp = conn.getresponse()
            return resp.status, json.loads(resp.read())
        finally:
            server.shutdown()

    def test_http_blocked_is_429(self):
        status, body = self._get(lambda q, b, r: (_ for _ in ()).throw(DDGSException("403 challenge")), "robot vacuum")
        self.assertEqual((status, body["error"]), (429, "blocked"))
        self.assertEqual(set(body), {"error", "diag"})

    def test_http_empty_is_200_rows_and_shortened_flag_is_additive(self):
        status, body = self._get(lambda q, b, r: (_ for _ in ()).throw(DDGSException("No results found.")), "robot vacuum")
        self.assertEqual((status, body["rows"]), (200, []))
        self.assertEqual(set(body), {"rows", "diag"})
        status, body = self._get(lambda q, b, r: [ROW] if len(q.split()) <= 6 else (_ for _ in ()).throw(DDGSException("No results found.")), LONG)
        self.assertEqual(status, 200)
        self.assertEqual(set(body), {"rows", "shortened", "diag"})
        self.assertEqual(set(body["rows"][0]), {"title", "url", "snippet"})


if __name__ == "__main__":
    unittest.main()
