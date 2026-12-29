import asyncio
import base64
import binascii
import logging
import os
import secrets
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from datetime import timedelta
from typing import Literal
from urllib.parse import urlparse

from dotenv import load_dotenv
import httpx
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

import analysis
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
import smart
import statements
import verify
from providers import allowed_public_url, clean_text

BASE = os.path.dirname(os.path.abspath(__file__))
FRONTEND = os.path.join(BASE, "..", "frontend")
load_dotenv(os.path.join(BASE, ".env"))
log = logging.getLogger("openintel")
RATE_LIMIT = 90  # requests per minute per client address
_hits = defaultdict(deque)


def login_required():
    """Sign-in is off unless OPENINTEL_LOGIN=1: every visitor then shares the first administrator account."""
    return os.getenv("OPENINTEL_LOGIN") == "1"


@asynccontextmanager
async def lifespan(_):
    db.init()
    if not db.one(select(db.users.c.id).limit(1)):
        password = os.getenv("ADMIN_PASSWORD", "")
        if not login_required() and len(password) < 10:
            password = secrets.token_urlsafe(24)
        if len(password) >= 10:
            admin = auth.create_user(os.getenv("ADMIN_USER") or "admin", password, "admin")
            db.import_old_cases(admin)
        else:
            log.warning("No accounts exist. Set ADMIN_PASSWORD (10+ characters) and restart.")
    task = asyncio.create_task(monitor.loop()) if os.getenv("MONITOR", "1") == "1" else None
    yield
    if task:
        task.cancel()


app = FastAPI(title="OPENINTEL API", version="1.1.0", docs_url=None, redoc_url=None, openapi_url=None,
              lifespan=lifespan)

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src https://www.openstreetmap.org; frame-ancestors 'none'",
}


def client_address(request):
    """Behind a trusted proxy, use the address the proxy appended, which the caller cannot forge."""
    if os.getenv("TRUST_PROXY") == "1":
        forwarded = request.headers.get("x-forwarded-for", "").split(",")[-1].strip()
        if forwarded:
            return forwarded
    return request.client.host if request.client else "?"


@app.middleware("http")
async def guard(request: Request, call_next):
    response = None
    if request.url.path != "/api/health":
        now = time.monotonic()
        hits = _hits[client_address(request)]
        while hits and now - hits[0] > 60:
            hits.popleft()
        origin = request.headers.get("origin")
        if len(hits) >= RATE_LIMIT:
            response = Response("Too many requests. Wait a minute.", 429)
        elif request.method not in ("GET", "HEAD") and origin and urlparse(origin).netloc != request.headers.get("host"):
            response = Response("Cross-site request refused", 403)
        hits.append(now)
    if response is None:
        response = await call_next(request)
    response.headers.update(SECURITY_HEADERS)
    return response


def current_user(request: Request):
    if login_required():
        user = auth.user_for(request.cookies.get(auth.COOKIE))
    else:
        user = db.one(select(db.users).where(db.users.c.role == "admin").order_by(db.users.c.id).limit(1))
    if not user:
        raise HTTPException(401, "Sign in first.")
    return user


def admin_user(user=Depends(current_user)):
    if not login_required():
        raise HTTPException(403, "Account management is off while sign-in is off.")
    if user["role"] != "admin":
        raise HTTPException(403, "Administrators only.")
    return user


def clean_items(rows):
    """Keep only known fields and safe links from client-supplied results."""
    limits = {"source": 120, "type": 40, "title": 500, "excerpt": 3000, "published": 80, "retrieved": 80, "note": 200}
    out = []
    for r in rows:
        if allowed_public_url(r.get("url")):
            x = {**{k: clean_text(r.get(k), n) for k, n in limits.items()}, "url": r["url"][:2000]}
            if isinstance(r.get("content"), str) and r["content"]:
                x["content"] = r["content"][:reader.MAX_CHARS]
            out.append(x)
    return out


class Login(BaseModel):
    username: str = Field(max_length=40)
    password: str = Field(max_length=200)


class NewUser(BaseModel):
    username: str = Field(pattern=r"^[A-Za-z0-9._-]{3,40}$")
    password: str = Field(min_length=10, max_length=200)


class PasswordChange(BaseModel):
    current: str = Field(max_length=200)
    new: str = Field(min_length=10, max_length=200)


class Profile(BaseModel):
    telegram_chat: str = Field(pattern=r"^(-?\d{1,20})?$")


def public(user):
    return {"id": user["id"], "username": user["username"], "role": user["role"],
            "telegram_chat": user["telegram_chat"]}


@app.get("/api/health")
def health():
    return {"status": "ok"}


@app.post("/api/login")
def login(body: Login, request: Request, response: Response):
    name = body.username.strip()
    if auth.locked(name):
        raise HTTPException(429, "Too many wrong passwords. Try again in 15 minutes.")
    token = auth.login(name, body.password)
    if not token:
        raise HTTPException(401, "Wrong username or password.")
    secure = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    response.set_cookie(auth.COOKIE, token, max_age=auth.DAYS * 86400, httponly=True, samesite="strict", secure=secure)
    return {"ok": True}


@app.post("/api/logout")
def logout(request: Request, response: Response):
    auth.logout(request.cookies.get(auth.COOKIE))
    response.delete_cookie(auth.COOKIE)
    return {"ok": True}


@app.get("/api/me")
def me(user=Depends(current_user)):
    return {**public(user), "login": login_required(), "sources": {n: providers.is_configured(n) for n in providers.NAMES},
            "ai_brief": brief.configured(), "telegram": bool(os.getenv("TELEGRAM_BOT_TOKEN"))}


@app.put("/api/me")
def update_me(body: Profile, user=Depends(current_user)):
    db.run(db.users.update().where(db.users.c.id == user["id"]).values(telegram_chat=body.telegram_chat))
    return {"ok": True}


@app.post("/api/me/password")
def change_password(body: PasswordChange, user=Depends(current_user)):
    if not login_required():
        raise HTTPException(403, "Account management is off while sign-in is off.")
    if not auth.verify_password(body.current, user["password"]):
        raise HTTPException(400, "Current password is wrong.")
    db.run(db.users.update().where(db.users.c.id == user["id"]).values(password=auth.hash_password(body.new)))
    db.run(db.sessions.delete().where(db.sessions.c.user_id == user["id"]))
    return {"ok": True}


@app.get("/api/users")
def list_users(_=Depends(admin_user)):
    return [public(u) for u in db.many(select(db.users).order_by(db.users.c.id))]


@app.post("/api/users", status_code=201)
def add_user(body: NewUser, _=Depends(admin_user)):
    try:
        return {"id": auth.create_user(body.username, body.password)}
    except IntegrityError:
        raise HTTPException(409, "That username is taken.")


@app.delete("/api/users/{user_id}")
def remove_user(user_id: int, admin=Depends(admin_user)):
    if user_id == admin["id"]:
        raise HTTPException(400, "You cannot delete your own account.")
    db.run(db.users.delete().where(db.users.c.id == user_id))
    return {"ok": True}


class SearchRequest(BaseModel):
    person: str = Field(default="", max_length=120)
    topic: str = Field(default="", max_length=160)
    date_filter: Literal["any", "month", "year"] = "any"
    limit: int = Field(default=10, ge=1, le=20)
    sources: list[Literal["web", "news", "wikipedia", "youtube", "academic", "hackernews", "bluesky", "mastodon", "openalex", "factchecks"]] = Field(
        default=["web", "news", "wikipedia", "youtube"], min_length=1, max_length=10)


@app.post("/api/search")
async def search(req: SearchRequest, _=Depends(current_user)):
    if not clean_text(req.person) and not clean_text(req.topic):
        raise HTTPException(400, "Enter a person, organisation or topic to search.")
    results, warnings = await providers.search_all(
        list(dict.fromkeys(req.sources)), req.person, req.topic, req.date_filter, req.limit)
    return {"count": len(results), "results": results, "warnings": warnings,
            "identity_notice": "Name matches are leads, not proof that a result refers to the intended person."}


class ReadRequest(BaseModel):
    url: str = Field(max_length=2000)


@app.post("/api/read")
async def read_page(req: ReadRequest, _=Depends(current_user)):
    try:
        return {"content": await reader.read(req.url)}
    except reader.ReadError as e:
        raise HTTPException(422, str(e))


class ResultsBody(BaseModel):
    results: list[dict] = Field(default_factory=list, max_length=100)


@app.post("/api/analyze")
def analyze(req: ResultsBody, _=Depends(current_user)):
    return analysis.analyze(clean_items(req.results))


@app.post("/api/compare")
def compare(req: ResultsBody, _=Depends(current_user)):
    return analysis.compare(clean_items(req.results))


class BriefRequest(BaseModel):
    results: list[dict] = Field(min_length=1, max_length=40)


@app.post("/api/brief")
async def make_brief(req: BriefRequest, _=Depends(current_user)):
    items = clean_items(req.results)
    if not items:
        raise HTTPException(400, "No usable results to summarise.")
    spend(_)
    try:
        return {"brief": await brief.write(items)}
    except brief.BriefError as e:
        raise HTTPException(502, str(e))


_ai_use = defaultdict(deque)


def spend(user, cost=1):
    """Cap paid AI actions per user per hour (AI_HOURLY_LIMIT, default 20)."""
    if not brief.configured():
        raise HTTPException(400, "Add ANTHROPIC_API_KEY or OLLAMA_MODEL to use AI features.")
    used, now = _ai_use[user["id"]], time.monotonic()
    while used and now - used[0] > 3600:
        used.popleft()
    if len(used) + cost > int(os.getenv("AI_HOURLY_LIMIT") or 20):
        raise HTTPException(429, "Hourly AI limit reached. Try later.")
    used.extend([now] * cost)


class DeepRequest(BaseModel):
    subject: str = Field(min_length=2, max_length=120)
    focus: str = Field(default="", max_length=160)
    kind: Literal["organisation", "public_figure", "place", "product", "event"]
    rounds: int = Field(default=2, ge=1, le=3)
    languages: list[Literal["fr", "ar", "zh", "es", "pt", "de"]] = Field(default=[], max_length=2)


@app.post("/api/deep", status_code=202)
async def deep_start(req: DeepRequest, user=Depends(current_user)):
    cost = 2 + 2 * req.rounds
    spend(user, cost)
    job = deep.start(user["id"], subject=clean_text(req.subject), kind=req.kind, focus=clean_text(req.focus),
                     rounds=req.rounds, languages=list(dict.fromkeys(req.languages)))
    if not job:
        for _ in range(cost):
            _ai_use[user["id"]].pop()
        raise HTTPException(429, "Research is already running. Wait for it to finish.")
    return {"id": job}


@app.get("/api/deep/{job_id}")
async def deep_status(job_id: str, user=Depends(current_user)):
    job = deep.jobs.get(job_id)
    if not job or job["user"] != user["id"]:
        raise HTTPException(404, "Research not found. It may have been lost in a restart.")
    return {k: job[k] for k in ("stage", "done", "error", "result")}


class StatementQuery(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    topic: str = Field(min_length=2, max_length=160)


@app.post("/api/statements")
async def find_statements(req: StatementQuery, user=Depends(current_user)):
    spend(user, 4)
    try:
        return await statements.find(clean_text(req.name), clean_text(req.topic))
    except investigate.Refused as e:
        raise HTTPException(422, f"Not searched: {e}")
    except brief.BriefError as e:
        raise HTTPException(502, str(e))


class SmartQuery(BaseModel):
    subject: str = Field(min_length=2, max_length=120)
    focus: str = Field(default="", max_length=160)


@app.post("/api/smart")
async def smart_search(req: SmartQuery, user=Depends(current_user)):
    spend(user, 2)
    try:
        return await smart.search(clean_text(req.subject), clean_text(req.focus))
    except investigate.Refused as e:
        raise HTTPException(422, f"Not searched: {e}")
    except brief.BriefError as e:
        raise HTTPException(502, str(e))


class Claim(BaseModel):
    claim: str = Field(min_length=10, max_length=500)


@app.post("/api/verify")
async def verify_claim(req: Claim, user=Depends(current_user)):
    spend(user, 2)
    try:
        return await verify.check(clean_text(req.claim))
    except investigate.Refused as e:
        raise HTTPException(422, f"Not checked: {e}")
    except brief.BriefError as e:
        raise HTTPException(502, str(e))


class Photo(BaseModel):
    image: str = Field(min_length=100, max_length=2_000_000)


@app.post("/api/identify")
async def identify(req: Photo, user=Depends(current_user)):
    try:
        if not base64.b64decode(req.image, validate=True).startswith(b"\xff\xd8\xff"):
            raise ValueError
    except (binascii.Error, ValueError):
        raise HTTPException(400, "Send a JPEG photo.")
    spend(user)
    try:
        return await investigate.identify(req.image)
    except investigate.Refused as e:
        raise HTTPException(422, f"Not identified: {e}")
    except brief.BriefError as e:
        raise HTTPException(502, str(e))


class PlaceRequest(BaseModel):
    query: str = Field(min_length=2, max_length=160)


@app.post("/api/places")
async def find_places(req: PlaceRequest, _=Depends(current_user)):
    try:
        return {"places": await places.find(req.query)}
    except (httpx.HTTPError, ValueError, KeyError):
        raise HTTPException(502, "The map service could not be reached. Try again shortly.")


class RecordQuery(BaseModel):
    query: str = Field(min_length=2, max_length=120)


@app.post("/api/records")
async def find_records(req: RecordQuery, _=Depends(current_user)):
    return await records.search(clean_text(req.query))


class NodeQuery(BaseModel):
    id: str = Field(max_length=30)


@app.post("/api/graph")
async def connections(req: NodeQuery, _=Depends(current_user)):
    try:
        return await records.graph(req.id)
    except records.NotFound:
        raise HTTPException(404, "No record found.")
    except (httpx.HTTPError, ValueError, KeyError):
        raise HTTPException(502, "The records service could not be reached. Try again shortly.")


class CaseBody(BaseModel):
    title: str = Field(min_length=1, max_length=160)
    notes: str = Field(default="", max_length=20000)
    results: list[dict] = Field(default_factory=list, max_length=100)
    query: SearchRequest | None = None
    every_hours: Literal[0, 6, 24, 168] = 0
    reviewed: list[str] = Field(default_factory=list, max_length=200)


def case_title(body):
    title = clean_text(body.title, 160)
    if not title:
        raise HTTPException(400, "Give the case a title.")
    return title


def owned(case_id, user):
    case = db.one(select(db.cases).where(db.cases.c.id == case_id, db.cases.c.owner == user["id"]))
    if not case:
        raise HTTPException(404, "Case not found")
    return case


def schedule(hours, query):
    if hours and not query:
        raise HTTPException(400, "This case has no saved search to monitor.")
    return db.stamp(timedelta(hours=hours)) if hours else None


@app.get("/api/cases")
def list_cases(user=Depends(current_user)):
    rows = db.many(select(db.cases).where(db.cases.c.owner == user["id"])
                   .order_by(db.cases.c.updated.desc(), db.cases.c.id.desc()))
    return [{"id": r["id"], "title": r["title"], "updated": r["updated"], "count": len(r["results"]),
             "new": len(r["pending"]), "every_hours": r["every_hours"]} for r in rows]


@app.post("/api/cases", status_code=201)
def create_case(body: CaseBody, user=Depends(current_user)):
    results = clean_items(body.results)
    query = body.query.model_dump() if body.query else None
    created = db.run(db.cases.insert().values(
        owner=user["id"], title=case_title(body), notes=body.notes, results=results, pending=[],
        seen=[x["url"] for x in results], query=query, every_hours=body.every_hours,
        next_run=schedule(body.every_hours, query), updated=db.stamp()))
    return {"id": created.inserted_primary_key[0]}


@app.get("/api/cases/{case_id}")
def read_case(case_id: int, user=Depends(current_user)):
    case = owned(case_id, user)
    return {k: case[k] for k in ("id", "title", "notes", "results", "pending", "query", "every_hours", "updated")}


@app.put("/api/cases/{case_id}")
def save_case(case_id: int, body: CaseBody, user=Depends(current_user)):
    results = clean_items(body.results)
    with monitor.lock:
        case = owned(case_id, user)
        kept = {x["url"] for x in results}
        done = kept | set(body.reviewed)
        values = dict(title=case_title(body), notes=body.notes, results=results, updated=db.stamp(),
                      pending=[x for x in case["pending"] if x["url"] not in done],
                      seen=list(dict.fromkeys(case["seen"] + list(kept))))
        if body.every_hours != case["every_hours"]:
            values.update(every_hours=body.every_hours, next_run=schedule(body.every_hours, case["query"]))
        db.run(db.cases.update().where(db.cases.c.id == case_id).values(**values))
    return {"id": case_id}


@app.post("/api/cases/{case_id}/check")
async def check_case(case_id: int, user=Depends(current_user)):
    if not owned(case_id, user)["query"]:
        raise HTTPException(400, "This case has no saved search.")
    _, warnings = await monitor.check(case_id)
    return {"pending": owned(case_id, user)["pending"], "warnings": warnings}


class Question(BaseModel):
    question: str = Field(min_length=3, max_length=500)


@app.post("/api/cases/{case_id}/ask")
async def ask_case(case_id: int, req: Question, user=Depends(current_user)):
    items = owned(case_id, user)["results"]
    if not items:
        raise HTTPException(400, "This case has no saved results.")
    spend(user)
    items = sorted(items, key=lambda x: not x.get("content"))[:40]
    try:
        answer = await brief.answer(clean_text(req.question), items)
    except brief.BriefError as e:
        raise HTTPException(502, str(e))
    return {"answer": answer, "sources": [{"title": x["title"], "url": x["url"]} for x in items]}


@app.delete("/api/cases/{case_id}")
def remove_case(case_id: int, user=Depends(current_user)):
    owned(case_id, user)
    db.run(db.cases.delete().where(db.cases.c.id == case_id))
    return {"deleted": case_id}


app.mount("/static", StaticFiles(directory=FRONTEND), name="static")


@app.get("/")
async def home():
    return FileResponse(os.path.join(FRONTEND, "console.html"))


@app.get("/classic")
async def classic():
    return FileResponse(os.path.join(FRONTEND, "index.html"))
