import asyncio
import json

import verify


def test_invented_quote_cannot_decide_the_verdict(monkeypatch):
    async def search(*a):
        return [{"url": "https://example.com/a", "title": "A", "excerpt": ""}], []

    async def read(url, **kw):
        return "The bridge opened in 1990."

    async def ask(*a):
        return json.dumps({"explanation": "x", "evidence": [
            {"source": 1, "stance": "contradicts", "quote": "it opened in 2001"}]})

    monkeypatch.setattr(verify.providers, "search_all", search)
    monkeypatch.setattr(verify.reader, "read", read)
    monkeypatch.setattr(verify.brief, "ask", ask)
    assert asyncio.run(verify.check("The bridge opened in 2001"))["verdict"] == "Not enough evidence"
