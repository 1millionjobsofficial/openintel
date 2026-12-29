"""Storage: PostgreSQL when DATABASE_URL is set, otherwise a local SQLite file."""
import json
import os
from datetime import datetime, timedelta, timezone

from sqlalchemy import (JSON, Column, ForeignKey, Integer, MetaData, String, Table, Text, create_engine, event,
                        inspect, select, text)

meta = MetaData()
users = Table(
    "users", meta, Column("id", Integer, primary_key=True), Column("username", String(40), unique=True, nullable=False),
    Column("password", String(200), nullable=False), Column("role", String(10), nullable=False),
    Column("telegram_chat", String(40), nullable=False, default=""))
sessions = Table(
    "sessions", meta, Column("token", String(64), primary_key=True),
    Column("user_id", Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("expires", String(32), nullable=False))
cases = Table(
    "investigations", meta, Column("id", Integer, primary_key=True),
    Column("owner", Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("title", String(160), nullable=False), Column("notes", Text, nullable=False),
    Column("results", JSON, nullable=False), Column("pending", JSON, nullable=False),
    Column("seen", JSON, nullable=False), Column("query", JSON(none_as_null=True)),
    Column("every_hours", Integer, nullable=False, default=0), Column("next_run", String(32)),
    Column("updated", String(32), nullable=False))

engine = None


def stamp(delta=timedelta()):
    return (datetime.now(timezone.utc) + delta).isoformat(timespec="seconds")


def init(url=None):
    global engine
    url = url or os.getenv("DATABASE_URL") or "sqlite:///" + os.getenv(
        "OPENINTEL_DB", os.path.join(os.path.dirname(os.path.abspath(__file__)), "openintel.db"))
    for prefix in ("postgres://", "postgresql://"):
        if url.startswith(prefix):
            url = "postgresql+psycopg://" + url[len(prefix):]
    engine = create_engine(url, pool_pre_ping=True)
    if engine.dialect.name == "sqlite":
        event.listen(engine, "connect", lambda conn, _: conn.execute("PRAGMA foreign_keys=ON"))
    meta.create_all(engine)


def one(statement):
    with engine.connect() as c:
        row = c.execute(statement).mappings().first()
    return dict(row) if row else None


def many(statement):
    with engine.connect() as c:
        return [dict(r) for r in c.execute(statement).mappings()]


def run(statement):
    with engine.begin() as c:
        return c.execute(statement)


def import_old_cases(owner):
    """Copy cases saved by v0.6/v0.7 (SQLite table 'cases') to the first administrator, once."""
    if not inspect(engine).has_table("cases") or one(select(cases.c.id).limit(1)):
        return 0
    with engine.connect() as c:
        rows = [dict(r) for r in c.execute(text("SELECT * FROM cases ORDER BY id")).mappings()]
    for r in rows:
        results = json.loads(r["results"])
        run(cases.insert().values(owner=owner, title=r["title"], notes=r["notes"], results=results, pending=[],
                                  seen=[x["url"] for x in results], query=json.loads(r.get("query") or "null"),
                                  every_hours=0, updated=r["updated"]))
    return len(rows)
