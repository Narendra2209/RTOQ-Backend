"""
Customer lookup in MYOB, tolerant of how documents write names.
"""

import re

from .myob import myob, myob_error


def _customer_rows(q):
    params = {"$select": "CustomerID,CustomerName,PriceClassID", "$top": "20"}
    if q:
        safe = q.replace("'", "''")
        params["$filter"] = (
            f"substringof('{safe}', CustomerName) or substringof('{safe}', CustomerID)"
        )
    r = myob.call("GET", "Customer", params=params)
    if r.status_code != 200:
        raise RuntimeError(myob_error(r))
    return [
        {
            "id": (c.get("CustomerID") or {}).get("value"),
            "name": (c.get("CustomerName") or {}).get("value"),
            "price_class": (c.get("PriceClassID") or {}).get("value"),
        }
        for c in r.json()
    ]


NAME_FILLER = {"pty", "ltd", "the"}


def _squash(name):
    """'Skyview Roofing Pty Ltd' and 'SKY VIEW ROOFING' both become 'skyviewroofing'."""
    return "".join(w for w in re.findall(r"[a-z0-9]+", str(name or "").lower()) if w not in NAME_FILLER)


def find_customers(q):
    """MYOB customers for what was typed (or read off the document), each marked
    `exact` when its name is the same name written differently."""
    found = _customer_rows(q)
    if not found and q:
        # Documents write names differently from MYOB ("SKY VIEW ROOFING" vs "Skyview
        # Roofing Pty Ltd"): try words run together, then single words, and stop once
        # a customer has every word.
        words = [w for w in re.findall(r"[A-Za-z0-9]+", q) if len(w) >= 3 and w.lower() not in NAME_FILLER][:4]
        tries = [a + b for a, b in zip(words, words[1:])] + sorted(words, key=len, reverse=True)
        seen = {}
        for t in tries:
            for c in _customer_rows(t):
                seen.setdefault(c["id"], c)
            if any(all(w.lower() in _squash(c["name"]) for w in words) for c in seen.values()):
                break
        found = sorted(seen.values(), key=lambda c: -sum(w.lower() in _squash(c["name"]) for w in words))[:20]
    key = _squash(q)
    for c in found:
        c["exact"] = bool(key) and _squash(c["name"]) == key
    return found
