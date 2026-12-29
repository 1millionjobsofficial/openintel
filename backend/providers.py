"""Source connectors. Each one calls an official public API and returns normalised items."""
import asyncio
import html
import os
import re
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import quote, urlparse

import httpx

USER_AGENT = "OPENINTEL/1.1 (public research workspace)"
NAMES = {"web": "Web search (Brave)", "news": "News (GDELT)", "wikipedia": "Wikipedia", "youtube": "YouTube",
         "academic": "Academic (Crossref)", "hackernews": "Hacker News",
         "bluesky": "Bluesky", "mastodon": "Mastodon",
         "openalex": "OpenAlex", "factchecks": "Fact checks", "courts": "US court opinions",
         "filings": "SEC filings"}
NEEDS = {"youtube": "YOUTUBE_API_KEY", "web": "BRAVE_API_KEY", "openalex": "OPENALEX_API_KEY",
         "factchecks": "FACTCHECK_API_KEY", "filings": "SEC_CONTACT"}
CACHE_SECONDS = 600
_cache = {}


class ProviderError(Exception):
    pass


def clean_text(value, limit=3000):
    return " ".join(str(value or "").split())[:limit]


def strip_markup(value):
    return clean_text(html.unescape(re.sub(r"<[^>]+>", "", value or "")))


def allowed_public_url(url):
    if not isinstance(url, str):
        return False
    try:
        parsed = urlparse(url)
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)
    except ValueError:
        return False


def item(source, kind, title, excerpt, url, published="", note=""):
    return {
        "source": source, "type": kind, "title": clean_text(title, 500),
        "excerpt": clean_text(excerpt), "url": url, "published": clean_text(published, 80),
        "retrieved": datetime.now(timezone.utc).isoformat(timespec="seconds"), "note": note,
    }


def is_configured(name):
    if name == "bluesky":
        return bool(os.getenv("BLUESKY_HANDLE") and os.getenv("BLUESKY_APP_PASSWORD"))
    if name == "web" and os.getenv("SEARXNG_URL"):
        return True
    return name not in NEEDS or bool(os.getenv(NEEDS[name]))


def plain_query(person, topic):
    person = clean_text(person).replace('"', "")
    return f'{chr(34) + person + chr(34) if person else ""} {clean_text(topic)}'.strip()


async def searxng(client, query, date_filter, limit):
    """Keyless web search through a SearXNG server that the owner runs (JSON format enabled)."""
    params = {"q": query[:400], "format": "json"}
    if date_filter != "any":
        params["time_range"] = date_filter
    r = await client.get(os.environ["SEARXNG_URL"].rstrip("/") + "/search", params=params)
    r.raise_for_status()
    try:
        rows = r.json().get("results", [])
    except ValueError:
        raise ProviderError("SearXNG did not return JSON. Enable the json format in its settings.")
    return [item(urlparse(x["url"]).netloc, "Web", strip_markup(x.get("title")), strip_markup(x.get("content")),
                 x["url"], x.get("publishedDate") or "", "Search-engine result; verify at the original source.")
            for x in rows if allowed_public_url(x.get("url"))][:limit]


async def web(client, query, date_filter, limit):
    if not os.getenv("BRAVE_API_KEY") and os.getenv("SEARXNG_URL"):
        return await searxng(client, query, date_filter, limit)
    params = {"q": query[:400], "count": min(limit, 20), "text_decorations": "false", "safesearch": "moderate"}
    if date_filter != "any":
        params["freshness"] = {"month": "pm", "year": "py"}[date_filter]
    r = await client.get("https://api.search.brave.com/res/v1/web/search", params=params,
                         headers={"X-Subscription-Token": os.environ["BRAVE_API_KEY"]})
    r.raise_for_status()
    rows = (r.json().get("web") or {}).get("results", [])
    return [item(urlparse(x["url"]).netloc, "Web", strip_markup(x.get("title")), strip_markup(x.get("description")),
                 x["url"], x.get("page_age", ""), "Search-engine result; verify at the original source.")
            for x in rows if allowed_public_url(x.get("url"))]


_gdelt_lock = asyncio.Lock()
_gdelt_last = 0.0


async def news(client, query, date_filter, limit):
    global _gdelt_last
    params = {"query": query, "mode": "ArtList", "format": "json", "maxrecords": limit, "sort": "HybridRel",
              "timespan": {"any": "3months", "month": "1month", "year": "12months"}[date_filter]}
    async with _gdelt_lock:  # GDELT asks for about one request every 5 seconds
        wait = 5 - (time.monotonic() - _gdelt_last)
        if wait > 0:
            await asyncio.sleep(wait)
        try:
            r = await client.get("https://api.gdeltproject.org/api/v2/doc/doc", params=params)
        finally:
            _gdelt_last = time.monotonic()
    r.raise_for_status()
    try:
        rows = r.json().get("articles", [])
    except ValueError:
        # GDELT reports query problems as plain text with status 200.
        raise ProviderError(clean_text(r.text, 160) or "unreadable response")
    out = []
    for x in rows:
        if not allowed_public_url(x.get("url")):
            continue
        d = x.get("seendate", "")
        published = f"{d[:4]}-{d[4:6]}-{d[6:8]}" if len(d) >= 8 else ""
        out.append(item(x.get("domain") or urlparse(x["url"]).netloc, "News", x.get("title"), "", x["url"],
                        published, "News index result; date is when GDELT first saw the article."))
    return out


async def wikipedia(client, query, date_filter, limit):
    r = await client.get("https://en.wikipedia.org/w/api.php", params={
        "action": "query", "list": "search", "srsearch": query[:300], "srlimit": limit, "format": "json"})
    r.raise_for_status()
    return [item("Wikipedia", "Reference", x.get("title"), strip_markup(x.get("snippet")),
                 "https://en.wikipedia.org/wiki/" + quote(x.get("title", "").replace(" ", "_")), "",
                 "Background reference; check the article's citations.")
            for x in r.json().get("query", {}).get("search", [])]


async def youtube(client, query, date_filter, limit):
    params = {"part": "snippet", "type": "video", "q": query, "maxResults": min(limit, 50), "safeSearch": "moderate"}
    if date_filter != "any":
        cutoff = datetime.now(timezone.utc) - timedelta(days=30 if date_filter == "month" else 365)
        params["publishedAfter"] = cutoff.strftime("%Y-%m-%dT%H:%M:%SZ")
    # Key goes in a header so it never appears in request URLs or logs.
    r = await client.get("https://www.googleapis.com/youtube/v3/search", params=params,
                         headers={"X-Goog-Api-Key": os.environ["YOUTUBE_API_KEY"]})
    r.raise_for_status()
    out = []
    for x in r.json().get("items", []):
        video_id = x.get("id", {}).get("videoId")
        if video_id:
            s = x.get("snippet", {})
            out.append(item("YouTube", "Video", html.unescape(s.get("title", "")), html.unescape(s.get("description", "")),
                            f"https://www.youtube.com/watch?v={video_id}", s.get("publishedAt", ""),
                            "Video discovery only; no transcript retrieved."))
    return out


def cutoff_date(date_filter):
    return datetime.now(timezone.utc) - timedelta(days=30 if date_filter == "month" else 365)


async def academic(client, query, date_filter, limit):
    params = {"query": query[:300], "rows": limit}
    if date_filter != "any":
        params["filter"] = f"from-pub-date:{cutoff_date(date_filter):%Y-%m-%d}"
    r = await client.get("https://api.crossref.org/works", params=params)
    r.raise_for_status()
    out = []
    for x in r.json().get("message", {}).get("items", []):
        if not allowed_public_url(x.get("URL")):
            continue
        parts = (x.get("issued", {}).get("date-parts") or [[None]])[0]
        published = "-".join(f"{p:02d}" for p in parts if isinstance(p, int))
        journal = (x.get("container-title") or [""])[0]
        out.append(item(journal or "Crossref", "Paper", strip_markup((x.get("title") or [""])[0]),
                        strip_markup(x.get("abstract")) or journal, x["URL"], published,
                        "Publication record; inclusion does not mean the findings are sound."))
    return out


async def hackernews(client, query, date_filter, limit):
    params = {"query": query[:300], "tags": "story", "hitsPerPage": limit}
    if date_filter != "any":
        params["numericFilters"] = f"created_at_i>{int(cutoff_date(date_filter).timestamp())}"
    r = await client.get("https://hn.algolia.com/api/v1/search", params=params)
    r.raise_for_status()
    out = []
    for x in r.json().get("hits", []):
        url = x.get("url") or f"https://news.ycombinator.com/item?id={x.get('objectID')}"
        if allowed_public_url(url):
            out.append(item("Hacker News", "Discussion", x.get("title"), strip_markup(x.get("story_text")), url,
                            x.get("created_at", ""), "User-submitted link; check the original."))
    return out


async def bluesky(client, query, date_filter, limit):
    login = await client.post("https://bsky.social/xrpc/com.atproto.server.createSession", json={
        "identifier": os.environ["BLUESKY_HANDLE"], "password": os.environ["BLUESKY_APP_PASSWORD"]})
    login.raise_for_status()
    params = {"q": query[:300], "limit": limit}
    if date_filter != "any":
        params["since"] = cutoff_date(date_filter).strftime("%Y-%m-%dT%H:%M:%SZ")
    r = await client.get("https://bsky.social/xrpc/app.bsky.feed.searchPosts", params=params,
                         headers={"Authorization": "Bearer " + login.json()["accessJwt"]})
    r.raise_for_status()
    out = []
    for x in r.json().get("posts", []):
        handle = x.get("author", {}).get("handle", "")
        key = x.get("uri", "").rsplit("/", 1)[-1]
        if handle and key:
            record = x.get("record", {})
            out.append(item("Bluesky", "Social post", f"Post by @{handle}", record.get("text"),
                            f"https://bsky.app/profile/{quote(handle)}/post/{quote(key)}", record.get("createdAt", ""),
                            "Public social post; unverified."))
    return out


async def mastodon(client, query, date_filter, limit):
    """Mastodon has no open text search, so this reads a public hashtag."""
    tag = re.sub(r"\W", "", query)[:60]
    if not tag:
        return []
    r = await client.get(f"https://mastodon.social/api/v1/timelines/tag/{quote(tag)}", params={"limit": min(limit, 40)})
    r.raise_for_status()
    since = "" if date_filter == "any" else f"{cutoff_date(date_filter):%Y-%m-%d}"
    return [item("Mastodon", "Social post", f"#{tag} post by @{x.get('account', {}).get('acct', '')}",
                 strip_markup(x.get("content")), x["url"], x.get("created_at", ""), "Public social post; unverified.")
            for x in r.json() if allowed_public_url(x.get("url")) and x.get("created_at", "") >= since]


def abstract(index):
    """OpenAlex stores abstracts as word -> positions."""
    words = {p: w for w, places in (index or {}).items() for p in places}
    return " ".join(words[p] for p in sorted(words))


async def openalex(client, query, date_filter, limit):
    params = {"search": query[:300], "per_page": limit}
    if date_filter != "any":
        params["filter"] = f"from_publication_date:{cutoff_date(date_filter):%Y-%m-%d}"
    r = await client.get("https://api.openalex.org/works", params=params,
                         headers={"Authorization": "Bearer " + os.environ["OPENALEX_API_KEY"]})
    r.raise_for_status()
    out = []
    for x in r.json().get("results", []):
        url = x.get("doi") or x.get("id")
        if allowed_public_url(url):
            out.append(item("OpenAlex", "Paper", strip_markup(x.get("title")), abstract(x.get("abstract_inverted_index")),
                            url, x.get("publication_date", ""), "Publication record; check the study itself."))
    return out


async def factchecks(client, query, date_filter, limit):
    params = {"query": query.replace('"', "")[:300], "pageSize": limit}
    if date_filter != "any":
        params["maxAgeDays"] = 30 if date_filter == "month" else 365
    r = await client.get("https://factchecktools.googleapis.com/v1alpha1/claims:search", params=params,
                         headers={"X-Goog-Api-Key": os.environ["FACTCHECK_API_KEY"]})
    r.raise_for_status()
    out = []
    for claim in r.json().get("claims", []):
        for review in claim.get("claimReview", [])[:1]:
            if allowed_public_url(review.get("url")):
                out.append(item(review.get("publisher", {}).get("name") or "Fact check", "Fact check",
                                review.get("title") or claim.get("text"),
                                f"Claim: {claim.get('text', '')} | Rating: {review.get('textualRating', 'not given')}",
                                review["url"], review.get("reviewDate", ""), "Rating is the publisher's own."))
    return out


async def courts(client, query, date_filter, limit):
    params = {"q": query[:300], "type": "o"}
    if date_filter != "any":
        params["filed_after"] = f"{cutoff_date(date_filter):%Y-%m-%d}"
    token = os.getenv("COURTLISTENER_TOKEN")
    r = await client.get("https://www.courtlistener.com/api/rest/v4/search/", params=params,
                         headers={"Authorization": "Token " + token} if token else {})
    r.raise_for_status()
    return [item(x.get("court") or "US court", "Court opinion", x.get("caseName"),
                 strip_markup((x.get("opinions") or [{}])[0].get("snippet")),
                 "https://www.courtlistener.com" + x["absolute_url"], x.get("dateFiled", ""),
                 "A case naming a party is not a finding against them; read the opinion.")
            for x in r.json().get("results", [])[:limit] if str(x.get("absolute_url", "")).startswith("/")]


async def filings(client, query, date_filter, limit):
    params = {"q": query[:200]}
    if date_filter != "any":
        params.update(dateRange="custom", startdt=f"{cutoff_date(date_filter):%Y-%m-%d}",
                      enddt=f"{datetime.now(timezone.utc):%Y-%m-%d}")
    r = await client.get("https://efts.sec.gov/LATEST/search-index", params=params,
                         headers={"User-Agent": f"{USER_AGENT} {os.environ['SEC_CONTACT']}"})
    r.raise_for_status()
    out = []
    for hit in r.json().get("hits", {}).get("hits", [])[:limit]:
        source = hit.get("_source", {})
        accession, _, name = hit.get("_id", "").partition(":")
        cik = (source.get("ciks") or [""])[0]
        if cik.isdigit() and re.fullmatch(r"[\d-]+", accession) and re.fullmatch(r"[\w.-]+", name):
            who = ", ".join(source.get("display_names", []))
            out.append(item("SEC EDGAR", "Filing", f"{source.get('form', 'Filing')} — {who}", who,
                            f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace('-', '')}/{name}",
                            source.get("file_date", ""), "A filing that mentions the search words."))
    return out


FETCHERS = {"openalex": openalex, "factchecks": factchecks, "courts": courts, "filings": filings, "bluesky": bluesky, "mastodon": mastodon, "web": web, "news": news, "wikipedia": wikipedia, "youtube": youtube,
            "academic": academic, "hackernews": hackernews}


async def fetch(client, name, query, date_filter, limit, fresh):
    """Cache successful answers for 10 minutes to save quota."""
    key = (name, query, date_filter, limit)
    hit = _cache.get(key)
    if hit and not fresh and time.monotonic() - hit[0] < CACHE_SECONDS:
        return hit[1]
    for attempt in (1, 2):
        try:
            rows = await FETCHERS[name](client, query, date_filter, limit)
            break
        except (httpx.TransportError, httpx.HTTPStatusError) as e:
            # Retry once, only for faults that are likely to be temporary.
            temporary = isinstance(e, httpx.TransportError) or e.response.status_code >= 500
            if attempt == 2 or not temporary:
                raise
            await asyncio.sleep(1)
    if len(_cache) >= 200:
        _cache.pop(next(iter(_cache)))
    _cache[key] = (time.monotonic(), rows)
    return rows


def merge(groups, limit):
    """Take one from each source in turn so no source crowds out the others; drop duplicate URLs."""
    seen, out = set(), []
    for rank in range(max((len(g) for g in groups), default=0)):
        for group in groups:
            if rank < len(group) and group[rank]["url"] not in seen and len(out) < limit:
                seen.add(group[rank]["url"])
                out.append(group[rank])
    return out


async def search_all(names, person, topic, date_filter, limit, fresh=False):
    query = plain_query(person, topic)
    warnings, active = [], []
    for name in names:
        if not is_configured(name):
            warnings.append(f"{NAMES[name]} is not configured (add its API key to .env).")
        elif name == "wikipedia" and date_filter != "any":
            warnings.append("Wikipedia was skipped: it cannot be filtered by publication date.")
        else:
            active.append(name)

    async with httpx.AsyncClient(timeout=18, headers={"User-Agent": USER_AGENT}) as client:
        outcomes = await asyncio.gather(
            *(fetch(client, n, query, date_filter, limit, fresh) for n in active), return_exceptions=True)

    groups = []
    for name, outcome in zip(active, outcomes):
        if isinstance(outcome, httpx.HTTPStatusError):
            warnings.append(f"{NAMES[name]} returned HTTP {outcome.response.status_code}. Check the key and quota, or retry shortly.")
        elif isinstance(outcome, ProviderError):
            warnings.append(f"{NAMES[name]}: {outcome}")
        elif isinstance(outcome, Exception):
            warnings.append(f"{NAMES[name]} could not be reached.")
        else:
            groups.append(outcome)
    return merge(groups, limit), warnings
