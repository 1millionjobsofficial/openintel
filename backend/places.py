"""Place lookup with OpenStreetMap's Nominatim.

Policy: https://operations.osmfoundation.org/policies/nominatim/
At most 1 request per second for the whole app, identify the app, cache results,
show attribution, no bulk or autocomplete use.
"""
import asyncio
import os
import time

import httpx

from providers import USER_AGENT

_lock = asyncio.Lock()
_last = 0.0
_cache = {}
HOMES = {"house", "apartments", "detached", "residential", "semidetached_house", "terrace", "bungalow"}


def is_home(row):
    """Leave out individual dwellings: this finds towns, businesses and landmarks."""
    return row.get("addresstype") == "house" or (
        row.get("category", row.get("class")) in ("building", "place") and row.get("type") in HOMES)


async def find(query):
    global _last
    key = " ".join(query.lower().split())
    if key in _cache:
        return _cache[key]
    async with _lock:
        wait = 1.1 - (time.monotonic() - _last)
        if wait > 0:
            await asyncio.sleep(wait)
        contact = os.getenv("NOMINATIM_CONTACT", "")
        try:
            async with httpx.AsyncClient(timeout=15, headers={"User-Agent": f"{USER_AGENT} {contact}".strip()}) as c:
                r = await c.get("https://nominatim.openstreetmap.org/search",
                                params={"q": key, "format": "jsonv2", "limit": 8})
        finally:
            _last = time.monotonic()
    r.raise_for_status()
    out = [{"name": str(x.get("display_name", ""))[:300], "kind": str(x.get("type", ""))[:40],
            "lat": float(x["lat"]), "lon": float(x["lon"])} for x in r.json() if not is_home(x)][:5]
    if len(_cache) >= 500:
        _cache.pop(next(iter(_cache)))
    _cache[key] = out
    return out
