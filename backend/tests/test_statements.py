import asyncio
import json

import statements


def test_unverified_quotes_are_dropped_and_newest_comes_first(monkeypatch):
    async def search(*a):
        return [{"url": "https://example.com/a", "title": "A", "excerpt": ""}], []

    async def read(url, **kw):
        return "She said “money is a tool” at the forum."

    async def ask(*a):
        return json.dumps({"statements": [
            {"source": 1, "date": "2020", "quote": "money is evil", "summary": "x"},
            {"source": 1, "date": "2024-03", "quote": "money is a tool", "summary": "y"},
            {"source": 9, "summary": "bad source"}],
            "conflicts": [{"a": 0, "b": 1, "why": "one quote is unverified"}]})

    monkeypatch.setattr(statements.providers, "search_all", search)
    monkeypatch.setattr(statements.reader, "read", read)
    monkeypatch.setattr(statements.brief, "ask", ask)
    result = asyncio.run(statements.find("Jane Doe", "money"))
    assert result["conflicts"] == []
    got = result["statements"]
    assert [s["quote"] for s in got] == ["money is a tool", ""]


def test_relevant_keeps_a_late_passage():
    text = "\n".join(["filler " * 100] * 30 + ["He said money matters."])
    assert "money matters" in statements.relevant(text, ["money"])


def test_forwarded_address_is_used_only_when_trusted(monkeypatch):
    from types import SimpleNamespace

    import app
    request = SimpleNamespace(headers={"x-forwarded-for": "1.1.1.1, 2.2.2.2"}, client=SimpleNamespace(host="10.0.0.1"))
    monkeypatch.delenv("TRUST_PROXY", raising=False)
    assert app.client_address(request) == "10.0.0.1"
    monkeypatch.setenv("TRUST_PROXY", "1")
    assert app.client_address(request) == "2.2.2.2"


def test_keyless_options_count_as_configured(monkeypatch):
    for key in ("ANTHROPIC_API_KEY", "BRAVE_API_KEY"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("OLLAMA_MODEL", "some-model")
    monkeypatch.setenv("SEARXNG_URL", "http://127.0.0.1:8080")
    assert statements.brief.configured() and statements.brief.local()
    assert statements.providers.is_configured("web")


def test_archive_is_used_for_removed_pages_only(monkeypatch):
    async def search(*a):
        return [{"url": "https://example.com/gone", "title": "Gone"},
                {"url": "https://example.com/blocked", "title": "Blocked"}], []

    async def read(url, **kw):
        if url.endswith("gone"):
            raise statements.reader.ReadError("The site returned HTTP 404.")
        if url.endswith("blocked"):
            raise statements.reader.ReadError("The site returned HTTP 403.")
        return "old text"

    asked = []

    async def archived(url):
        asked.append(url)
        return "https://web.archive.org/copy"

    async def plan(*a):
        return [], []

    monkeypatch.setattr(statements.providers, "search_all", search)
    monkeypatch.setattr(statements.reader, "read", read)
    monkeypatch.setattr(statements, "archived", archived)
    monkeypatch.setattr(statements, "plan", plan)
    pages, _ = asyncio.run(statements.gather_pages("Jane Doe", "money"))
    assert asked == ["https://example.com/gone"]
    assert [p["read"] for p in pages] == [True, False]
