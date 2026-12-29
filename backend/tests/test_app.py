import asyncio
import base64
import io
import json
import os
import sqlite3
import time

import httpx
import pytest
from fastapi.testclient import TestClient

import app as application
import auth
import brief
import db
import deep
import investigate
import monitor
import places
import providers
import reader
import records

RealClient = httpx.AsyncClient
PASSWORD = "correct-horse-1"
HITS = {"n": 1}


def handler(request):
    if request.url.host == "api.crossref.org":
        return httpx.Response(200, json={"message": {"items": [
            {"URL": f"https://doi.org/10.1/{i}", "title": [f"Ports {i}"]} for i in range(HITS["n"])]}})
    return httpx.Response(403)


@pytest.fixture
def client(monkeypatch, tmp_path):
    url = os.getenv("TEST_DATABASE_URL")
    if url:
        db.init(url)
        db.meta.drop_all(db.engine)
        monkeypatch.setenv("DATABASE_URL", url)
    else:
        monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setenv("OPENINTEL_DB", str(tmp_path / "t.db"))
    monkeypatch.setenv("ADMIN_PASSWORD", PASSWORD)
    monkeypatch.setenv("MONITOR", "0")
    monkeypatch.setattr(providers.httpx, "AsyncClient",
                        lambda **kw: RealClient(**{"transport": httpx.MockTransport(handler), **kw}))
    application._hits.clear()
    auth._failures.clear()
    providers._cache.clear()
    HITS["n"] = 1
    with TestClient(application.app) as c:
        yield c


def sign_in(c, name="admin", password=PASSWORD):
    return c.post("/api/login", json={"username": name, "password": password})


QUERY = {"topic": "port", "sources": ["academic"]}


def make_case(c, **extra):
    rows = c.post("/api/search", json=QUERY).json()["results"]
    return c.post("/api/cases", json={"title": "T", "results": rows, "query": QUERY, **extra}).json()["id"]


def test_everything_needs_sign_in(client):
    for method, path in [("get", "/api/me"), ("get", "/api/cases"), ("get", "/api/users")]:
        assert getattr(client, method)(path).status_code == 401
    assert client.post("/api/search", json=QUERY).status_code == 401
    assert client.post("/api/read", json={"url": "https://a.example"}).status_code == 401


def test_lockout_and_cross_site(client):
    for _ in range(5):
        assert sign_in(client, password="wrong").status_code == 401
    assert sign_in(client).status_code == 429
    assert client.post("/api/logout", headers={"Origin": "https://evil.example"}).status_code == 403


def test_users_cannot_see_each_others_cases(client):
    sign_in(client)
    cid = make_case(client)
    assert client.post("/api/users", json={"username": "ama", "password": PASSWORD}).status_code == 201
    assert sign_in(client, "ama").status_code == 200
    assert client.get("/api/cases").json() == []
    assert client.get(f"/api/cases/{cid}").status_code == 404
    assert client.delete(f"/api/cases/{cid}").status_code == 404
    assert client.get("/api/users").status_code == 403


def test_scheduled_check_finds_new_once(client):
    sign_in(client)
    cid = make_case(client, every_hours=24)
    HITS["n"] = 3
    db.run(db.cases.update().values(next_run=db.stamp()))
    asyncio.run(monitor.run_due())
    case = client.get(f"/api/cases/{cid}").json()
    assert len(case["pending"]) == 2
    body = {"title": "T", "results": case["results"], "every_hours": 24, "reviewed": [x["url"] for x in case["pending"]]}
    client.put(f"/api/cases/{cid}", json=body)
    assert client.post(f"/api/cases/{cid}/check").json()["pending"] == []


@pytest.mark.parametrize("url", [
    "http://127.0.0.1/", "http://localhost/", "http://169.254.169.254/latest/meta-data", "http://10.0.0.1/",
    "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://2130706433/", "file:///etc/passwd",
    "http://example.com:5432/", "http://user@example.com/"])
def test_reader_blocks_private_addresses(url):
    with pytest.raises(reader.ReadError):
        asyncio.run(reader.read(url, transport=httpx.MockTransport(lambda r: pytest.fail("request sent"))))


ARTICLE = "<html><body><article><h1>Port news</h1>" + "<p>The port handled more cargo this year.</p>" * 8 + "</article></body></html>"


async def stream(body):
    yield body.encode()


def site(robots="", location=None):
    def respond(request):
        assert request.url.host == "93.184.216.34"  # connects to the checked address
        if request.url.path == "/robots.txt":
            return httpx.Response(200, content=stream(robots))
        if location:
            return httpx.Response(302, headers={"location": location}, content=stream(""))
        return httpx.Response(200, headers={"content-type": "text/html"}, content=stream(ARTICLE))
    return httpx.MockTransport(respond)


@pytest.fixture
def fake_dns(monkeypatch):
    real = reader.public_ip

    async def lookup(host, port):
        return "93.184.216.34" if host == "news.example" else await real(host, port)
    monkeypatch.setattr(reader, "public_ip", lookup)


def test_reader(fake_dns):
    assert "more cargo" in asyncio.run(reader.read("https://news.example/a", transport=site()))
    for transport in (site(robots="User-agent: *\nDisallow: /"), site(location="http://127.0.0.1/admin")):
        with pytest.raises(reader.ReadError):
            asyncio.run(reader.read("https://news.example/a", transport=transport))


def test_old_cases_are_imported(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE cases(id INTEGER PRIMARY KEY, title TEXT, notes TEXT, results TEXT, updated TEXT)")
    con.execute("INSERT INTO cases VALUES(1,'old','',?,'2026-12-28')", (json.dumps([{"url": "https://a.example"}]),))
    con.commit()
    con.close()
    db.init(f"sqlite:///{path}")
    admin = auth.create_user("admin", PASSWORD, "admin")
    assert db.import_old_cases(admin) == 1
    assert db.import_old_cases(admin) == 0


JPEG = base64.b64encode(b"\xff\xd8\xff" + b"0" * 200).decode()


@pytest.fixture
def ai(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "x")
    application._ai_use.clear()
    replies = {"plan": '{"queries": ["port history"]}', "look": '{"description": "A red bicycle", "query": "red road bicycle"}'}

    async def ask(system, content, max_tokens=4000):
        return replies["plan"] if system == investigate.PLAN else replies["look"] if system == investigate.LOOK else "Report [1]"

    async def read(url):
        return "Full article text"
    monkeypatch.setattr(brief, "ask", ask)
    monkeypatch.setattr(reader, "read", read)
    monkeypatch.setattr(providers, "search_all", fake_search)
    return replies


async def fake_search(names, person, topic, date_filter, limit, fresh=False):
    return [providers.item("s", "Web", topic or person, "x", f"https://a.example/{topic or person}".replace(" ", "-"))], []


def test_identify_and_ai_limit(client, ai):
    sign_in(client)
    assert client.post("/api/identify", json={"image": JPEG}).json()["query"] == "red road bicycle"
    assert client.post("/api/identify", json={"image": "A" * 200}).status_code == 400
    ai["look"] = '{"refuse": "photo of a person"}'
    assert client.post("/api/identify", json={"image": JPEG}).status_code == 422
    for _ in range(18):
        client.post("/api/identify", json={"image": JPEG})
    assert client.post("/api/identify", json={"image": JPEG}).status_code == 429


def test_places_hides_homes(client, monkeypatch):
    rows = [{"display_name": "A house", "addresstype": "house", "lat": "1", "lon": "2"},
            {"display_name": "Kumasi", "category": "place", "type": "city", "lat": "6.7", "lon": "-1.6"}]
    monkeypatch.setattr(places.httpx, "AsyncClient", lambda **kw: RealClient(
        **{**kw, "transport": httpx.MockTransport(lambda r: httpx.Response(200, json=rows))}))
    places._cache.clear()
    sign_in(client)
    assert [p["name"] for p in client.post("/api/places", json={"query": "Kumasi"}).json()["places"]] == ["Kumasi"]


def test_social_sources(client, monkeypatch):
    def social(request):
        if request.url.path.endswith("createSession"):
            return httpx.Response(200, json={"accessJwt": "t"})
        if request.url.host == "bsky.social":
            return httpx.Response(200, json={"posts": [{"uri": "at://d/app.bsky.feed.post/abc",
                                  "author": {"handle": "a.bsky.social"}, "record": {"text": "hello"}}]})
        return httpx.Response(200, json=[{"url": "https://mastodon.social/@a/1", "content": "<p>hi</p>",
                                          "account": {"acct": "a"}, "created_at": "2026-12-01T00:00:00Z"}])
    monkeypatch.setenv("BLUESKY_HANDLE", "h")
    monkeypatch.setenv("BLUESKY_APP_PASSWORD", "p")
    monkeypatch.setattr(providers.httpx, "AsyncClient", lambda **kw: RealClient(**{**kw, "transport": httpx.MockTransport(social)}))
    sign_in(client)
    j = client.post("/api/search", json={"topic": "port", "sources": ["bluesky", "mastodon"]}).json()
    assert sorted(x["source"] for x in j["results"]) == ["Bluesky", "Mastodon"]


def lei(code, name, category="GENERAL"):
    return {"attributes": {"lei": code, "entity": {"legalName": {"name": name}, "status": "ACTIVE", "category": category,
            "legalAddress": {"addressLines": ["1 Secret Street"], "city": "Accra", "country": "GH"}}}}


A, B = "A" * 20, "B" * 20


def registry(request):
    path, q = request.url.path, request.url.params
    if request.url.host == "api.gleif.org":
        if path.endswith("direct-parent"):
            return httpx.Response(404)
        if path.endswith("direct-children"):
            return httpx.Response(200, json={"data": [lei(B, "Sub Ltd")]})
        if path.endswith(A):
            return httpx.Response(200, json={"data": lei(A, "Acme Plc")})
        return httpx.Response(200, json={"data": [lei(A, "Acme Plc"), lei(B, "A Person", "SOLE_PROPRIETOR")]})

    def claim(i, **extra):
        return {"mainsnak": {"datavalue": {"value": {"id": i}}}, **extra}
    if q["action"] == "wbsearchentities":
        return httpx.Response(200, json={"search": [{"id": "Q1", "label": "Acme", "description": "company"}]})
    if q["ids"] == "Q1":
        return httpx.Response(200, json={"entities": {"Q1": {"labels": {"en": {"value": "Acme"}}, "claims": {
            "P169": [claim("Q3", qualifiers={"P582": []}), claim("Q2")], "P551": [claim("Q9")]}}}})
    if q["ids"] == "Q5000":
        return httpx.Response(200, json={"entities": {"Q5000": {"claims": {
            "P31": [claim("Q5")], "P39": [claim("Q2")], "P26": [claim("Q9")], "P551": [claim("Q9")]}}}})
    return httpx.Response(200, json={"entities": {i: {"labels": {"en": {"value": "Name " + i}}} for i in q["ids"].split("|")}})


@pytest.fixture
def register(client, monkeypatch):
    monkeypatch.setattr(records.httpx, "AsyncClient",
                        lambda **kw: RealClient(**{**kw, "transport": httpx.MockTransport(registry)}))
    sign_in(client)
    return client


def test_records_hide_sole_traders_and_streets(register):
    j = register.post("/api/records", json={"query": "acme"}).json()
    assert [x["name"] for x in j["companies"]] == ["Acme Plc"] and j["companies"][0]["place"] == "Accra, GH"
    assert "Secret Street" not in json.dumps(j)


def test_graph(register):
    edges = register.post("/api/graph", json={"id": "wd:Q1"}).json()["edges"]
    assert [(e["id"], e["relation"]) for e in edges] == [("wd:Q2", "chief executive"), ("wd:Q3", "chief executive (former)")]
    person = register.post("/api/graph", json={"id": "wd:Q5000"}).json()["edges"]
    assert [e["relation"] for e in person] == ["position held"]  # no spouse or residence
    company = register.post("/api/graph", json={"id": "lei:" + A}).json()["edges"]
    assert [(e["name"], e["relation"]) for e in company] == [("Sub Ltd", "subsidiary")]
    for bad in ("wd:Q1|Q2", "lei:../x", "http://x"):
        assert register.post("/api/graph", json={"id": bad}).status_code == 404


def finish(c, body):
    r = c.post("/api/deep", json=body)
    assert r.status_code == 202, r.text
    for _ in range(200):
        job = c.get("/api/deep/" + r.json()["id"]).json()
        if job["done"]:
            return job
        time.sleep(0.02)
    raise AssertionError("job did not finish")


BODY = {"subject": "Tema Port", "kind": "organisation", "rounds": 2}


@pytest.fixture
def research(client, ai, monkeypatch):
    calls = []

    async def search(names, person, topic, date_filter, limit, fresh=False):
        calls.append(tuple(names))
        return await fake_search(names, person, topic, date_filter, limit)

    async def no_records(query):
        return {"entries": [], "companies": [], "warnings": []}
    monkeypatch.setattr(providers, "search_all", search)
    monkeypatch.setattr(records, "search", no_records)
    deep.jobs.clear()
    sign_in(client)
    return calls


def test_deep_research(client, ai, research):
    job = finish(client, BODY)
    assert job["error"] == "" and job["result"]["brief"] == "Report [1]"
    assert job["result"]["queries"] == ["port history"] and any("courts" in c for c in research)
    assert all(x["content"] == "Full article text" for x in job["result"]["results"] if x["type"] == "Web")


def test_private_person_stops_before_records(client, ai, research):
    ai["plan"] = '{"refuse": "private individual"}'
    job = finish(client, {**BODY, "kind": "public_figure"})
    assert job["result"] is None and "private individual" in job["error"]
    assert research == [("web", "news", "wikipedia")]  # no courts, filings or records


def test_deep_jobs_are_private(client, ai, research):
    client.post("/api/users", json={"username": "ama", "password": PASSWORD})
    job_id = client.post("/api/deep", json=BODY).json()["id"]
    sign_in(client, "ama")
    assert client.get("/api/deep/" + job_id).status_code == 404


def test_ask_case(client, ai, research):
    rows = [{"url": "https://a.example", "title": "A"}]
    cid = client.post("/api/cases", json={"title": "T", "results": rows}).json()["id"]
    j = client.post(f"/api/cases/{cid}/ask", json={"question": "What happened?"}).json()
    assert j["answer"] == "Report [1]" and j["sources"][0]["url"] == "https://a.example"


def test_pdf_and_new_sources(client, fake_dns, monkeypatch):
    from pypdf import PdfWriter
    blank = io.BytesIO()
    writer = PdfWriter()
    writer.add_blank_page(72, 72)
    writer.write(blank)
    assert reader.pdf_text(blank.getvalue()) == "" and reader.pdf_text(b"broken") == ""

    def library(request):
        host = request.url.host
        if host == "api.openalex.org":
            return httpx.Response(200, json={"results": [{"id": "https://openalex.org/W1", "title": "Ports",
                                  "abstract_inverted_index": {"trade": [1], "Port": [0]}}]})
        if host == "factchecktools.googleapis.com":
            return httpx.Response(200, json={"claims": [{"text": "c", "claimReview": [{"url": "https://f.example/1"}]}]})
        if host == "www.courtlistener.com":
            return httpx.Response(200, json={"results": [{"caseName": "A v B", "absolute_url": "/opinion/1/a/"}]})
        return httpx.Response(200, json={"hits": {"hits": [{"_id": "0001-26-1:a.htm", "_source": {"ciks": ["0000123"]}}]}})
    for name in ("OPENALEX_API_KEY", "FACTCHECK_API_KEY", "SEC_CONTACT"):
        monkeypatch.setenv(name, "x@example.com")

    async def go():
        async with RealClient(transport=httpx.MockTransport(library)) as c:
            return [(await providers.FETCHERS[n](c, "port", "any", 5))[0] for n in ("openalex", "factchecks", "courts", "filings")]
    paper, check, case, filing = asyncio.run(go())
    assert paper["excerpt"] == "Port trade" and check["type"] == "Fact check"
    assert case["url"].endswith("/opinion/1/a/") and filing["url"].endswith("/data/123/0001261/a.htm")
    sign_in(client)
    assert client.post("/api/search", json={"topic": "x", "sources": ["courts"]}).status_code == 422
