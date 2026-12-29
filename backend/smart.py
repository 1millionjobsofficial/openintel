"""Smart search: AI-planned follow-up searches across every configured source."""
import brief
import investigate
import providers


async def search(subject, focus):
    sources = [n for n in providers.NAMES if n != "mastodon" and providers.is_configured(n)]
    first, warnings = await providers.search_all(sources, subject, focus, "any", 8)
    if not first:
        return {"results": [], "queries": [], "warnings": warnings}
    # The planner refuses private individuals and requests for private matters.
    plan = investigate.parse(await brief.ask(
        investigate.PLAN, f"Subject: {subject}\nFocus: {focus or 'general'}\n\n{brief.listing(first[:15])}", 800))
    queries = [str(q)[:150] for q in plan.get("queries") or []][:3]
    found = {r["url"]: r for r in first}
    for query in queries:
        # The subject stays in every follow-up so the results remain about it.
        rows, warn = await providers.search_all(sources, subject, query, "any", 8)
        warnings += warn
        for row in rows:
            found.setdefault(row["url"], row)
    return {"results": list(found.values()), "queries": queries, "warnings": list(dict.fromkeys(warnings))}
