"""Re-runs saved searches and records links not seen before."""
import asyncio
import logging
import os
import threading
from datetime import timedelta

import httpx
from sqlalchemy import select

import db
import providers

log = logging.getLogger("openintel")
lock = threading.Lock()  # guards read-then-write changes to a case


async def notify(chat, message):
    token = os.getenv("TELEGRAM_BOT_TOKEN")
    if not token or not chat:
        return
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            r = await client.post(f"https://api.telegram.org/bot{token}/sendMessage",
                                  json={"chat_id": chat, "text": message})
            r.raise_for_status()
    except httpx.HTTPError as e:
        log.warning("Telegram alert failed (%s)", type(e).__name__)  # never log the URL: it holds the token


async def check(case_id):
    case = db.one(select(db.cases).where(db.cases.c.id == case_id))
    q = case["query"]
    found, warnings = await providers.search_all(
        q["sources"], q["person"], q["topic"], q["date_filter"], q["limit"], fresh=True)
    with lock:
        case = db.one(select(db.cases).where(db.cases.c.id == case_id))
        if not case:
            return [], warnings
        seen = set(case["seen"])
        new = [x for x in found if x["url"] not in seen]
        new = new[:max(0, 100 - len(case["pending"]))]
        db.run(db.cases.update().where(db.cases.c.id == case_id).values(
            pending=new + case["pending"], seen=case["seen"] + [x["url"] for x in new]))
    return new, warnings


async def run_due():
    due = db.many(select(db.cases.c.id, db.cases.c.title, db.cases.c.owner, db.cases.c.every_hours)
                  .where(db.cases.c.every_hours > 0, db.cases.c.next_run <= db.stamp()).limit(10))
    for case in due:
        # Schedule the next run first, so a failing case cannot loop.
        db.run(db.cases.update().where(db.cases.c.id == case["id"])
               .values(next_run=db.stamp(timedelta(hours=case["every_hours"]))))
        try:
            new, _ = await check(case["id"])
            if new:
                user = db.one(select(db.users).where(db.users.c.id == case["owner"]))
                await notify(user["telegram_chat"], f"OPENINTEL: {len(new)} new result(s) in \"{case['title']}\".")
        except Exception:
            log.exception("Scheduled check failed for case %s", case["id"])


async def loop():
    while True:
        try:
            await run_due()
        except Exception:
            log.exception("Monitor cycle failed")
        await asyncio.sleep(60)
