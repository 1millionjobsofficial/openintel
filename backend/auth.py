"""Accounts, password hashing and login sessions."""
import hashlib
import hmac
import secrets
import time
from collections import defaultdict, deque
from datetime import timedelta

from sqlalchemy import select

import db

COOKIE = "oi_session"
DAYS = 7
_failures = defaultdict(deque)


def hash_password(password, salt=None):
    salt = salt or secrets.token_bytes(16)
    key = hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)
    return f"{salt.hex()}${key.hex()}"


def verify_password(password, stored):
    salt = bytes.fromhex(stored.split("$")[0])
    return hmac.compare_digest(hash_password(password, salt), stored)


DUMMY = hash_password("not-a-real-password")


def locked(username):
    """Five wrong passwords lock that name for 15 minutes, whatever address they come from."""
    q = _failures[username]
    while q and time.monotonic() - q[0] > 900:
        q.popleft()
    return len(q) >= 5


def login(username, password):
    user = db.one(select(db.users).where(db.users.c.username == username))
    ok = verify_password(password, user["password"] if user else DUMMY)
    if not (user and ok):
        _failures[username].append(time.monotonic())
        return None
    _failures.pop(username, None)
    token = secrets.token_urlsafe(32)
    db.run(db.sessions.delete().where(db.sessions.c.expires < db.stamp()))
    db.run(db.sessions.insert().values(token=digest(token), user_id=user["id"], expires=db.stamp(timedelta(days=DAYS))))
    return token


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def user_for(token):
    if not token:
        return None
    return db.one(select(db.users).join(db.sessions, db.sessions.c.user_id == db.users.c.id)
                  .where(db.sessions.c.token == digest(token), db.sessions.c.expires > db.stamp()))


def logout(token):
    db.run(db.sessions.delete().where(db.sessions.c.token == digest(token or "")))


def create_user(username, password, role="user"):
    return db.run(db.users.insert().values(username=username, password=hash_password(password), role=role,
                                           telegram_chat="")).inserted_primary_key[0]
