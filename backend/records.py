"""Official and structured records: Wikidata and the GLEIF company register.

Only organisational and public-role facts are shown. Birth details, homes and family
are never requested.
"""
import asyncio
import re

import httpx

from providers import USER_AGENT, clean_text

WD = "https://www.wikidata.org/w/api.php"
GLEIF = "https://api.gleif.org/api/v1/lei-records"
ORG_LINKS = {
    "P169": "chief executive", "P488": "chairperson", "P112": "founder", "P1037": "director or manager",
    "P3320": "board member", "P749": "parent organisation", "P355": "subsidiary", "P127": "owned by",
    "P159": "headquarters", "P17": "country", "P31": "type", "P452": "industry"}
PERSON_LINKS = {"P39": "position held", "P106": "occupation", "P108": "employer"}
ID = re.compile(r"^(wd:Q\d{1,12}|lei:[A-Z0-9]{20})$")


class NotFound(Exception):
    pass


def client():
    return httpx.AsyncClient(timeout=18, headers={"User-Agent": USER_AGENT})


async def get_json(c, url, **params):
    r = await c.get(url, params=params)
    if r.status_code == 404:
        raise NotFound
    r.raise_for_status()
    return r.json()


def company(record):
    """A register entry, or None for sole traders, whose records describe a person."""
    a = record["attributes"]
    e = a["entity"]
    if e.get("category") == "SOLE_PROPRIETOR":
        return None
    address = e.get("legalAddress") or {}
    return {"id": "lei:" + a["lei"], "name": clean_text(e["legalName"]["name"], 200),
            "place": ", ".join(x for x in (address.get("city"), address.get("country")) if x),  # never the street
            "status": clean_text(e.get("status"), 30), "url": f"https://search.gleif.org/#/record/{a['lei']}"}


async def search(query):
    async def wikidata(c):
        j = await get_json(c, WD, action="wbsearchentities", search=query, language="en", type="item",
                           limit=5, format="json")
        return [{"id": "wd:" + x["id"], "name": clean_text(x.get("label"), 200),
                 "description": clean_text(x.get("description"), 200),
                 "url": "https://www.wikidata.org/wiki/" + x["id"]} for x in j.get("search", [])]

    async def gleif(c):
        j = await get_json(c, GLEIF, **{"filter[fulltext]": query, "page[size]": 6})
        return [x for x in map(company, j.get("data", [])) if x]

    async with client() as c:
        outcomes = await asyncio.gather(wikidata(c), gleif(c), return_exceptions=True)
    out, warnings = {}, []
    for key, name, result in zip(("entries", "companies"), ("Wikidata", "GLEIF"), outcomes):
        failed = isinstance(result, Exception)
        out[key] = [] if failed else result
        if failed:
            warnings.append(f"{name} could not be reached.")
    return {**out, "warnings": warnings}


def label_of(entity, fallback):
    return clean_text(entity.get("labels", {}).get("en", {}).get("value"), 200) or fallback


async def entities(c, ids, props):
    j = await get_json(c, WD, action="wbgetentities", ids="|".join(ids), props=props, languages="en", format="json")
    return j.get("entities", {})


async def wikidata_graph(c, qid):
    entity = (await entities(c, [qid], "labels|descriptions|claims")).get(qid, {})
    if "missing" in entity or "claims" not in entity:
        raise NotFound
    claims = entity["claims"]

    def item_id(statement):
        value = statement.get("mainsnak", {}).get("datavalue", {}).get("value")
        return value.get("id") if isinstance(value, dict) else None

    human = any(item_id(s) == "Q5" for s in claims.get("P31", []))
    links = []
    for prop, label in (PERSON_LINKS if human else ORG_LINKS).items():
        statements = [s for s in claims.get(prop, []) if s.get("rank") != "deprecated" and item_id(s)]
        statements.sort(key=lambda s: "P582" in s.get("qualifiers", {}))  # current before former
        for s in statements[:8]:
            links.append((item_id(s), label + (" (former)" if "P582" in s.get("qualifiers", {}) else "")))
    links = links[:30]
    names = await entities(c, list(dict.fromkeys(i for i, _ in links))[:50], "labels") if links else {}
    url = "https://www.wikidata.org/wiki/" + qid
    centre = {"id": "wd:" + qid, "name": label_of(entity, qid), "url": url,
              "description": clean_text(entity.get("descriptions", {}).get("en", {}).get("value"), 200)}
    edges = [{"id": "wd:" + i, "name": label_of(names.get(i, {}), i), "relation": rel, "source": "Wikidata", "url": url}
             for i, rel in links]
    return centre, edges


async def gleif_graph(c, lei):
    centre = company((await get_json(c, f"{GLEIF}/{lei}"))["data"])
    if not centre:
        raise NotFound
    centre["description"] = f"{centre['place']} · {centre['status']}"

    async def related(path):
        try:
            data = (await get_json(c, f"{GLEIF}/{lei}/{path}", **({"page[size]": 15} if "children" in path else {})))["data"]
        except NotFound:
            return []  # no parent or children reported
        rows = data if isinstance(data, list) else [data]
        return [x for x in map(company, rows) if x]

    parents, children = await asyncio.gather(related("direct-parent"), related("direct-children"))
    edges = [{"id": x["id"], "name": x["name"], "relation": relation, "source": "GLEIF", "url": x["url"]}
             for relation, rows in (("parent company", parents), ("subsidiary", children)) for x in rows]
    return centre, edges


async def graph(node_id):
    if not ID.match(node_id):
        raise NotFound
    kind, key = node_id.split(":")
    async with client() as c:
        centre, edges = await (wikidata_graph if kind == "wd" else gleif_graph)(c, key)
    return {"centre": centre, "edges": edges}
