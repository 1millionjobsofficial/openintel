"""Transparent text-pattern analysis. It does not verify identity or truth."""
import re
from collections import Counter
from urllib.parse import urlparse

STOPWORDS = set("the a an and or but if then than of to in on at by for from with about into over after before is are was were be been being this that these those it its as we they them their his her he she you your i our can could will would should may might not no yes have has had do does did what when where who why how which while also more most some any all each other same very just said says say new one two".split())

def tokens(text):
    words = re.findall(r"[a-zA-Z][a-zA-Z0-9'-]{2,}", (text or "").lower())
    return [w for w in words if w not in STOPWORDS]


def comparison_terms(item):
    return set(tokens(item.get("title", "") + " " + (item.get("content") or item.get("excerpt", ""))))


def analyze(items):
    """Transparent, extractive pattern analysis; it does not verify identity or truth."""
    word_counts = Counter()
    domain_counts = Counter()
    dated = []
    for item in items:
        word_counts.update(tokens(item["title"] + " " + (item.get("content") or item["excerpt"])))
        domain_counts[urlparse(item["url"]).netloc.lower()] += 1
        if item["published"]:
            dated.append({"date": item["published"][:10], "title": item["title"], "url": item["url"]})
    return {
        "result_count": len(items),
        "top_terms": [{"term": term, "count": count} for term, count in word_counts.most_common(12)],
        "domains": [{"domain": domain, "count": count} for domain, count in domain_counts.most_common(10)],
        "timeline": sorted(dated, key=lambda x: x["date"]),
        "limitations": [
            "This is automated text-pattern analysis, not an AI fact-check or identity verification.",
            "Search snippets may omit context; open original sources before drawing conclusions.",
            "Repeated terms or multiple links do not independently prove a claim."
        ]
    }


def compare(items):
    """Find review candidates by text overlap; never treats similarity as corroboration."""
    items = [{**x, "terms": comparison_terms(x)} for x in items]
    pairs = []
    for i, left in enumerate(items):
        for right in items[i + 1:]:
            shared = left["terms"] & right["terms"]
            union = left["terms"] | right["terms"]
            score = len(shared) / len(union) if union else 0
            same_domain = urlparse(left["url"]).netloc.lower() == urlparse(right["url"]).netloc.lower()
            # Same-domain duplicates are less useful as cross-source comparisons.
            if score >= 0.12 and not same_domain and len(shared) >= 2:
                pairs.append({
                    "similarity_percent": round(score * 100),
                    "shared_terms": sorted(shared)[:12],
                    "same_domain": same_domain,
                    "left": {k: left[k] for k in ("source", "title", "url")},
                    "right": {k: right[k] for k in ("source", "title", "url")}
                })
    pairs.sort(key=lambda x: (x["similarity_percent"], len(x["shared_terms"])), reverse=True)
    return {
        "candidate_pairs": pairs[:30],
        "compared_sources": len(items),
        "method": "Jaccard overlap of normalized title and excerpt terms; same-domain pairs excluded.",
        "limitations": [
            "Text similarity is a review lead, not proof that sources agree, copied one another, or describe the same event.",
            "Different wording can express the same claim; matching words can also appear in unrelated contexts.",
            "Open both original sources and compare dates, context, authorship and evidence manually."
        ]
    }
