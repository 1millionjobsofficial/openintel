import asyncio

import pytest

import smart


def setup(monkeypatch, reply):
    calls = []

    async def search_all(names, person, topic, *a):
        calls.append(topic)
        return [{"url": f"https://example.com/{len(calls)}", "title": "t", "source": "s",
                 "published": "", "excerpt": ""}], []

    async def ask(*a):
        return reply

    monkeypatch.setattr(smart.providers, "search_all", search_all)
    monkeypatch.setattr(smart.brief, "ask", ask)
    return calls


def test_follow_up_queries_are_run_and_merged(monkeypatch):
    setup(monkeypatch, '{"queries": ["record", "funding"]}')
    assert len(asyncio.run(smart.search("Harbourline", ""))["results"]) == 3


def test_refusal_stops_further_searching(monkeypatch):
    calls = setup(monkeypatch, '{"refuse": "private individual"}')
    with pytest.raises(smart.investigate.Refused):
        asyncio.run(smart.search("Jane Doe", ""))
    assert len(calls) == 1
