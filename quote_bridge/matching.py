"""
Shortlisting catalogue items for a quote line.

The MYOB catalogue and the customer's wording go through the same normaliser, so
"0.42", "300mm", "1.8m", "100 x 75", "4 bends" and "Nightsky" line up with the
catalogue's ".42", "300", "1800MM", "100X75", "4FOLD" and "NIGHT SKY". Rare words
count for more than common ones (IDF), and synonyms.csv maps the words customers
use onto the words the catalogue uses.
"""

import bisect
import csv
import math
import re
import unicodedata
from collections import defaultdict

SHORTLIST_SIZE = 30
PIN_BONUS = 100.0         # items the owner named by code in synonyms.csv always come first
MAX_PINNED = 15           # ...but take at most this many of the shortlist's places
PREFIX_WEIGHT = 0.6       # unknown word that starts a catalogue word ("woodland" -> "woodlandgrey")
NUMBER_WEIGHT = 1.25      # sizes, girths and fold counts decide between variants
IGNORE = "IGNORE"         # catalogue_says value for things that are never quoted (hand rails)

STOP_WORDS = {
    "the", "and", "for", "with", "of", "to", "a", "x", "mm", "m", "no", "nos",
    "each", "off", "per", "lm", "ea", "qty", "pcs", "pc", "at", "in", "on", "as",
    "or", "suit", "suits", "suitable", "tba", "please", "supply",
}

# Catalogue misspellings and spelling variants, fixed on both sides.
SPELLING = {
    "colorond": "colorbond",
    "colourbond": "colorbond",
    "eucalpt": "eucalypt",
    "galvanized": "galvanised",
    "galvanise": "galvanised",
    "galv": "galvanised",
    "glav": "galvanised",
    "gal": "galvanised",
}

# Written both joined and spaced; always joined after normalising.
JOINED = [
    "classic cream", "cottage green", "deep ocean", "dover white", "evening haze",
    "manor red", "night sky", "pale eucalypt", "shale grey", "woodland grey",
    "surf mist", "blue gum", "paper bark", "sand bank", "5 rib",
]

_NUMERIC = re.compile(r"\.?\d+(?:\.\d+)?(?:x\.?\d+(?:\.\d+)?)*[a-z]*$")
_METRES = r"(?:m|mt|mtr|mtrs|metre|metres|meter|meters)\b"


def _mm(metres):
    return str(int(round(float(metres) * 1000)))


# "12x25 Metal Teck Screws", "25mm screw": a screw's size written before its name
SCREW_SIZE_FIRST = re.compile(r"^\s*(\d{1,2}\s*[x×-]\s*\d{2,3}(?:\s*mm)?|\d{2,3}\s*mm)\s+((?=.*\bscrews?\b)\S.*)$", re.I)


def screw_size_last(text):
    """A screw's size moved after its name, the way synonyms.csv writes it ("roofing
    screw 12x65", "screw 25mm"): "25mm Screws" -> "Screws 25mm". Anything else as it is."""
    m = SCREW_SIZE_FIRST.match(str(text or ""))
    return f"{m.group(2)} {m.group(1)}" if m else text


def normalise(text):
    # "™" would turn into "TM" and join the word before it ("CLASSIC CREAM™" -> "creamtm")
    text = str(text or "").replace("™", " ").replace("℠", " ")
    t = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    t = t.replace("&", " and ")
    # thousands separators: "6,500mm" -> "6500mm"
    t = re.sub(r"(?<=\d),(?=\d{3}(?!\d))", "", t)
    # thickness: "0.42", "0.42mm", ".42bmt" -> ".42"  (but "0.6m" is a length)
    t = re.sub(r"(?<![\d.])0?(\.\d+)(?:\s*(?:mm|bmt))?(?![\d.])(?!\s*" + _METRES + ")", r"\1", t)
    # millimetres and lineal metres: "300mm" -> "300", "36 lm" -> "36", "1200mmx600mm" -> "1200x600"
    t = re.sub(r"(\d)\s*(?:mm|lm|l/m)(?:\b|(?=x\d))", r"\1", t)
    # metres: "1.8m", "6.5 metres", "6mt", "0.6m" -> "1800", "6500", "6000", "600"
    t = re.sub(r"(?<![\d.])(\d*\.?\d+)\s*" + _METRES, lambda m: _mm(m.group(1)), t)
    # dimensions: "100 x 75", "100X75", "300 by 300" -> "100x75", "300x300"
    # (not ".48 x 20", which is a thickness and a count)
    t = re.sub(r"(?<![\d.])(\d+(?:\.\d+)?)\s*(?:x|\*|by)\s*(?=\d)", r"\1x", t)
    # fold counts: "4 folds", "3 bend", "3-fold", "6F" -> "4fold"
    t = re.sub(r"\b(\d{1,2})\s*-?\s*(?:folds?|bends?|f)\b", r"\1fold", t)
    # number glued to a word by a hyphen: "5-rib" -> "5rib"
    t = re.sub(r"(\d)-(?=[a-z])", r"\1", t)
    t = re.sub(r"\bz\s*/\s*a\b", " zincalume ", t)
    t = re.sub(r"[^a-z0-9.\s]", " ", t)
    t = " " + re.sub(r"\s+", " ", t).strip() + " "
    for wrong, right in SPELLING.items():
        t = t.replace(f" {wrong} ", f" {right} ")
    for phrase in JOINED:
        t = t.replace(f" {phrase} ", f" {phrase.replace(' ', '')} ")
    return t.strip()


def _stem(w):
    if len(w) <= 3 or not w.isalpha():
        return w
    if w.endswith("ies") and len(w) > 4:
        return w[:-3] + "y"
    if w.endswith(("xes", "ches", "shes", "sses")):
        return w[:-2]
    if w.endswith("s") and not w.endswith(("ss", "us", "is")):
        return w[:-1]
    return w


def tokens(text):
    out = []
    for raw in normalise(text).split():
        if _NUMERIC.match(raw):
            tok = raw.rstrip(".")
            out.append(tok)
            # "1500x3000" should still meet "1500 WIDE x 3000 LENGTH"
            if "x" in tok:
                out.extend(p for p in tok.split("x") if p[:1].isdigit())
            continue
        out.extend(_stem(part) for part in raw.split(".") if part)
    return [t for t in out if len(t) > 1 and t not in STOP_WORDS]


def code_key(code):
    return re.sub(r"\s+", "", str(code or "").lower())


def _num(v):
    try:
        f = float(v)
        return str(int(f)) if f == int(f) else str(f)
    except (TypeError, ValueError):
        return str(v)


def _cell(v):
    if isinstance(v, list):  # an unquoted comma spills into extra fields
        v = ",".join(x for x in v if x)
    return (v or "").strip()


def load_synonyms(path):
    """synonyms.csv: customer_says, catalogue_says, note. A missing or unreadable file
    means no synonyms, never a server that won't start."""
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            rows = []
            with open(path, newline="", encoding=encoding) as fh:
                for row in csv.DictReader(fh):
                    extra = _cell(row.pop(None, None))
                    low = {(k or "").strip().lower(): _cell(v) for k, v in row.items()}
                    say, cat = low.get("customer_says", ""), low.get("catalogue_says", "")
                    note = ",".join(x for x in (low.get("note", ""), extra) if x)
                    if say and cat and not say.startswith("#"):
                        rows.append({"say": say, "cat": cat, "note": note})
            return rows
        except FileNotFoundError:
            return []
        except UnicodeDecodeError:
            continue
        except Exception:
            return []
    return []


def _contains(qt, phrase):
    n = len(phrase)
    return any(tuple(qt[k:k + n]) == phrase for k in range(len(qt) - n + 1))


class Catalogue:
    def __init__(self, items, synonyms=()):
        self.items = items
        n = len(items)
        self.toks = []
        post = defaultdict(list)
        for i, it in enumerate(items):
            ts = set(tokens(f"{it.get('desc', '')} {it.get('class', '')}"))
            ts.add(code_key(it["code"]))
            self.toks.append(ts)
            for t in ts:
                post[t].append(i)
        self.post = dict(post)
        self.idf = {t: math.log(1 + (n - len(p) + 0.5) / (len(p) + 0.5)) for t, p in self.post.items()}
        self.vocab = sorted(self.post)
        self.by_code = {code_key(it["code"]): it for it in items}
        self.code_keys = sorted((code_key(it["code"]), i) for i, it in enumerate(items))
        self._pos = {id(it): i for i, it in enumerate(items)}
        self.dup_key = [
            (re.sub(r"\s+", " ", str(it.get("desc", "")).strip().upper()), str(it.get("uom", "")).upper())
            for it in items
        ]
        self.synonyms, self.ignore = [], []
        for row in synonyms:
            say = tuple(tokens(row["say"]))
            if not say:
                continue
            if row["cat"].strip().upper() == IGNORE:
                self.ignore.append(say)
                continue
            # A value names items by code when written "code:FASCCB" or when it looks like a
            # code (has a digit); "cb -> colorbond" stays a word though a code starts COLORBOND.
            # An exact code names just that item, otherwise every code starting with it.
            value = row["cat"].strip()
            explicit = value.lower().startswith("code:")
            if explicit:
                value = value[5:].strip()
            prefix = code_key(value)
            pins = set()
            if explicit or (len(prefix) >= 4 and any(ch.isdigit() for ch in prefix)):
                exact = self.by_code.get(prefix)
                pins = {self._pos[id(exact)]} if exact else {
                    i for i, it in enumerate(items) if code_key(it["code"]).startswith(prefix)
                }
            cat = set() if pins else set(tokens(value))
            if pins or cat:
                self.synonyms.append((say, cat, pins))

    def ignored(self, line):
        """True for things the owner never quotes (synonyms.csv rows marked IGNORE)."""
        qt = tokens(" ".join(str(line.get(k) or "") for k in ("description", "product")))
        return any(_contains(qt, phrase) for phrase in self.ignore)

    # -- query ---------------------------------------------------------------
    def _groups(self, text):
        """Query words as groups of alternatives; each group scores once. Where mappings
        overlap, the longest applies: "roofing screw 12x65" (the 65 mm screws) over
        "roofing screw" (the 50 mm ones)."""
        qt = tokens(text)
        found = []
        for order, (say, cat, pin) in enumerate(self.synonyms):
            n = len(say)
            for k in range(len(qt) - n + 1):
                if tuple(qt[k:k + n]) == say:
                    found.append((-n, order, k))
        used, groups, pins = set(), [], set()
        for neg_n, order, k in sorted(found):
            say, cat, pin = self.synonyms[order]
            span = set(range(k, k - neg_n))
            if span & used:
                continue
            used |= span
            pins |= pin
            if cat:
                groups.append(frozenset(cat | (set(say) if neg_n == -1 else set())))
        for k, t in enumerate(qt):
            if k not in used:
                groups.append(frozenset([t]))
        return list(dict.fromkeys(groups)), pins

    def _prefix_matches(self, t):
        if len(t) < 4 or not t.isalpha():
            return []
        lo = bisect.bisect_left(self.vocab, t)
        out = []
        for v in self.vocab[lo:lo + 50]:
            if not v.startswith(t):
                break
            if v != t:
                out.append(v)
        return out

    def codes_in(self, text):
        """Catalogue codes written out in the line itself ("as per invoice: FC300G4F-MO")."""
        t = re.sub(r"\s*-\s*", "-", str(text or "").lower())
        found = []
        for raw in re.findall(r"\.?[a-z0-9][a-z0-9.\-/]*[a-z0-9]", t):
            k = raw.rstrip(".")
            # word-like codes ("CUSTOM", "QUADSZIN") are left to normal scoring
            looks_like_code = len(k) >= 5 and (any(c.isdigit() for c in k) or "-" in k)
            it = self.by_code.get(k) if looks_like_code else None
            if it and it not in found:
                found.append(it)
        return found

    def query_text(self, line):
        parts = [str(line.get(k) or "") for k in ("description", "product", "material", "colour", "profile")]
        if line.get("thickness"):
            parts.append(str(line["thickness"]))
        if line.get("girth_mm"):
            parts.append(f"{_num(line['girth_mm'])} girth")
        if line.get("folds"):
            parts.append(f"{_num(line['folds'])} folds")
        if line.get("length_mm"):
            parts.append(_num(line["length_mm"]))
        if line.get("size"):
            parts.append(str(line["size"]))
        return " ".join(parts)

    def _cand(self, it):
        cand = {"code": it["code"], "desc": it.get("desc", ""), "uom": it.get("uom", "")}
        if it.get("class"):
            cand["class"] = it["class"]
        return cand

    def shortlist(self, line, top=SHORTLIST_SIZE):
        exact = self.codes_in(line.get("description"))
        groups, _ = self._groups(self.query_text(line))
        # What the line itself says counts in full. Material, colour and profile it only
        # inherited from elsewhere in the document ("115 Quad Gutter" on a spring clip)
        # count for half, and owner mappings by code apply only to what it says
        # ("Metal Fascia" on a fascia corner must not pull in fascia covers).
        said_fields = ("description", "product", "thickness", "girth_mm", "folds", "length_mm", "size")
        said, pins = self._groups(self.query_text({k: line.get(k) for k in said_fields}))
        said = set(said)
        scores = defaultdict(float)
        for alts in groups:
            group_weight = 1.0 if alts in said else 0.5
            best = defaultdict(list)
            for t in alts:
                hits = [(t, 1.0)] if t in self.post else [(v, PREFIX_WEIGHT) for v in self._prefix_matches(t)]
                for v, factor in hits:
                    # sizes, girths and fold counts decide between variants; thickness
                    # (".55") is missing from many descriptions, so it gets no boost
                    w = self.idf[v] * factor * (NUMBER_WEIGHT if v[:1].isdigit() else 1.0)
                    for i in self.post[v]:
                        best[i].append(w)
            for i, ws in best.items():
                ws.sort(reverse=True)
                scores[i] += (ws[0] + 0.3 * sum(ws[1:])) * group_weight
        for i in pins:
            scores[i] += PIN_BONUS

        qset = set().union(*groups) if groups else set()
        ranked = sorted(scores.items(), key=lambda p: -p[1])[: top * 10]
        # equal scores: an item in the default colour first when the line names no colour
        # (quoting._default_colour), then the item with the least left unexplained
        # ("slotted" over "non slotted")
        prefer = set() if line.get("colour") else set(tokens(str(line.get("_default_colour") or "")))
        ranked.sort(key=lambda p: (-round(p[1], 6), not prefer & self.toks[p[0]],
                                   sum(self.idf[t] for t in self.toks[p[0]] if t not in qset)))

        picked = [self._pos[id(it)] for it in exact]
        picked += [i for i, _ in ranked if i not in picked]

        out, seen, n_pinned = [], {}, 0
        for i in picked:
            if i in pins:
                # a mapped code family never takes the whole shortlist
                if n_pinned >= MAX_PINNED:
                    continue
                n_pinned += 1
            it = self.items[i]
            key = self.dup_key[i]
            if key in seen:
                seen[key].setdefault("same_as", []).append(it["code"])
                continue
            seen[key] = self._cand(it)
            out.append(seen[key])
            if len(out) >= top:
                break
        return out

    def search(self, q, limit=30):
        """Manual search: codes starting with what was typed come first, then the best matches."""
        key = code_key(q)
        out, seen = [], set()
        if len(key) >= 2:
            lo = bisect.bisect_left(self.code_keys, (key,))
            for k, i in self.code_keys[lo:lo + limit]:
                if not k.startswith(key):
                    break
                out.append(self._cand(self.items[i]))
                seen.add(self.items[i]["code"])
        for c in self.shortlist({"description": screw_size_last(q)}, top=limit):
            if len(out) >= limit:
                break
            if c["code"] not in seen:
                out.append(c)
                seen.add(c["code"])
        return out

    def get(self, code):
        """The catalogue item for a code, tolerant of case and stray spaces."""
        return self.by_code.get(code_key(code))

    def resolve(self, code):
        """A code as the model wrote it -> the catalogue's exact code, or None."""
        it = self.get(code)
        return it["code"] if it else None


def glossary(synonym_rows):
    lines = []
    for r in synonym_rows:
        if r["cat"].strip().upper() == IGNORE:
            continue
        lines.append(f'- "{r["say"]}" means {r["cat"]}' + (f" ({r['note']})" if r["note"] else ""))
    return "\n".join(lines)
