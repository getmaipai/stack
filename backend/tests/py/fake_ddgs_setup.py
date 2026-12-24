"""Stub of the ddgs library so the sidecar tests never touch the network."""
import sys
import types


class DDGSException(Exception):
    pass


class RatelimitException(DDGSException):
    pass


class FakeDDGS:
    """script: callable(query, backend, region) -> list of rows, or raises. Records every call."""

    script = None
    calls: list = []
    sizes: list = []

    def __init__(self, *a, **k):
        pass

    def text(self, query, region="us-en", max_results=10, backend="auto", **k):
        FakeDDGS.calls.append((query, backend, region))
        FakeDDGS.sizes.append(max_results)
        return FakeDDGS.script(query, backend, region)


def install():
    pkg = types.ModuleType("ddgs")
    pkg.DDGS = FakeDDGS
    exc = types.ModuleType("ddgs.exceptions")
    exc.DDGSException = DDGSException
    exc.RatelimitException = RatelimitException
    eng = types.ModuleType("ddgs.engines")
    eng.ENGINES = {"text": {k: object for k in ("brave", "duckduckgo", "google", "grokipedia", "mojeek", "startpage", "wikipedia", "yahoo")}}
    sys.modules.update({"ddgs": pkg, "ddgs.exceptions": exc, "ddgs.engines": eng})
    return FakeDDGS, DDGSException, RatelimitException
