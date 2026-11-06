"""
Turning read lines into quote lines: merging cut lists, picking codes from the
catalogue, fitting quantities to the item's own unit, and splitting lines into MYOB rows.
"""

import bisect
import re
from collections import Counter

from . import store
from .matching import PREFIX_WEIGHT, code_key, screw_size_last, tokens
from .reader import COLOURS, COUNTED

# With no AI to choose, every line gets the catalogue item that fits it best, marked
# unsure (amber) for a person to check. An item fits when it has what the line says
# (rare words counting for more) and is the same kind of thing: a downpipe line takes a
# downpipe, not a downpipe clip or offset; a Colorbond Monument line doesn't take a zinc
# or a Night Sky item; a line that doesn't say Matt, Ultra, custom or tapered doesn't get
# one. When several items fit as well, the plain one is taken if the others are the same
# item with something extra ("NON - SLOTTED"); otherwise the shortlist's first, and the
# reason names the others (a left or a right hand stop end) so the person can swap it.
# A line is left blank only when nothing in the catalogue comes close.
PREFILL_MIN_FIT = 0.51        # below this the closest item is too far off to offer: an item of
                              # another kind, colour or thickness (marked down by half) never gets in
PREFILL_SURE = 0.6            # from this, with nothing against it, it's "best match"
PREFILL_TIE = 0.02            # fits this close count as equal
PREFILL_LOOK_AT = 30          # shortlist places considered


def _merge_cut_lines(lines):
    """A cutting list sometimes comes back as one line per cut length. Put each item
    back on one line: the metres added up, every cut length kept."""
    out, first_of = [], {}
    for ln in lines:
        base = re.split(r"\s+-\s+\d+\s*/\s*\d", str(ln.get("description") or ""))[0].strip()
        # "Cut list" is the reader's name for a list whose item it couldn't tell: two of
        # them are not the same item
        if not ln.get("cut_lengths") or not base or base.lower().startswith("cut list"):
            out.append(ln)
            continue
        key = (base.lower(), str(ln.get("unit") or "").upper())
        first = first_of.get(key)
        if first is None:
            first_of[key] = ln
            out.append(ln)
            continue
        try:
            first["quantity"] = round(float(first.get("quantity") or 0) + float(ln.get("quantity") or 0), 3)
        except (TypeError, ValueError):
            out.append(ln)
            continue
        first["cut_lengths"] = f"{first['cut_lengths']}, {ln['cut_lengths']}"
        first["description"] = f"{base} - {first['cut_lengths']}"
        if isinstance(first.get("pieces"), (int, float)) and isinstance(ln.get("pieces"), (int, float)):
            first["pieces"] += ln["pieces"]
    return out


_CUTS_IN_TEXT = re.compile(r"\b\d+\s*[/@]\s*\d+(?:\.\d+)?\b")


def _query_line(ln):
    """The line as a catalogue query. Its cut list is kept in cut_lengths, so the cuts
    are taken out of the description ("44/5500", "6500mm"): they are lengths the item is
    cut to, not sizes of the item. "300 cut" on a flashing is its girth. A work order's
    line is matched on its words without another code list's codes (match_text)."""
    desc = str(ln.get("match_text") or ln.get("description") or "")
    for _, mm in CUT_LENGTHS.findall(str(ln.get("cut_lengths") or "")):
        metres = re.escape(f"{int(mm) / 1000:g}")
        desc = re.sub(rf"(?<![\d.]){mm}\s*mm\b|(?<![\d.]){metres}\s*(?:m|mtrs?|metres?)\b", " ", desc, flags=re.I)
    desc = _CUTS_IN_TEXT.sub(" ", desc)
    # "Sisalation (72Sqm cover)": how much a roll covers, not a size of the item
    desc = re.sub(r"\(\s*\d+(?:\.\d+)?\s*(?:sq\.?\s*m|sqm|m2|m²)\s*cover\s*\)", " ", desc, flags=re.I)
    desc = re.sub(r"\b(\d{2,4})\s*(?:mm\s*)?cut\b(?!\s*(?:list|to|lengths?))", r"\1 girth", desc, flags=re.I)
    if ln.get("product") == "screw":
        desc = screw_size_last(desc)   # "12x25 Metal Teck Screws" -> "Metal Teck Screws 12x25"
    desc = re.sub(r"[\s,;-]+$", "", re.sub(r"\s+", " ", desc)).strip()
    return dict(ln, description=desc)


# a size in a pop's own wording: "100x50 Pops", "90 Round Pop"
_SIZE_WORDS = re.compile(r"(?<![\d.])\d{2,3}(?![\d.])")


# What the line itself says. Material, colour and profile it only took from elsewhere
# in the document (a spring clip given the gutter's colour) count for half, as they do
# when shortlisting.
SAID_FIELDS = ("description", "thickness", "girth_mm", "folds", "length_mm")

# Where a flashing goes. A line with a girth and folds is a custom flashing whatever it
# is used for (FC300G3F-MO for a "barge flashing 300 girth 3 folds", FC400G5F-MO for a
# "single flashing 400 cut 5 bend"), so these words don't count against a custom flashing.
FLASHING_USES = {"barge", "apron", "capping", "cap", "parapet", "soaker", "sill", "head", "wall",
                 "hip", "ridge", "valley", "transition", "junction", "side", "change",
                 "single", "step", "boundary", "chimney", "gable",
                 "lead"}  # "Step Flashing (Lead Flashing) 350cut 4bend": folded, so a custom flashing

COLOUR_WORDS = frozenset(t for c in COLOURS for t in tokens(c))
MATERIAL_OF = {"colorbond": "colorbond", "zincalume": "zinc", "zinc": "zinc", "galvanised": "galvanised",
               "aluminium": "aluminium", "copper": "copper", "stainless": "stainless"}
FINISHES = frozenset({"matt", "ultra"})
# Versions of an item that are only right when the line asks for them
SPECIALS = frozenset({"custom", "tapered", "mini", "overflow"})
PROFILE_WORDS = frozenset(tokens("corodek corrugated 5rib trimdek lock kliplok spandek longline metrib quad "
                                 "ogee squareline"))
# Words that make an item a different kind of thing from the line if the line doesn't
# say them (in its description or its item class): a "100 X 75 OFFSET" is not a
# downpipe, "BATTEN SCREW" is not a batten, a DAMBUSTER device is not a box gutter.
KIND_WORDS = frozenset(tokens("clip offset bracket mitre screw rivet pop bend elbow strap corner angle cast panel "
                              "cover cladding sealant silicone spreader saddle shoe adaptor reducer plug joiner "
                              "mould rainhead sump outlet nozzle hanger board tool paint spray tape washer bolt "
                              "nail filler strip foam dambuster receiver fascia"))
# Names for the same kind of thing: a corner is sold as a cast angle or a mitre.
SAME_KIND = {"corner": frozenset(tokens("corner angle mitre cast"))}
# One of these must be in the item's description or class for the line's kind of product.
PRODUCT_NOUNS = {k: frozenset(tokens(v)) for k, v in {
    "downpipe": "downpipe dp", "gutter": "gutter", "batten": "batten", "rainhead": "rainhead",
    "sump": "sump", "valley": "valley", "barge": "barge", "fascia": "fascia", "rivet": "rivet",
    "bracket": "bracket", "stop end": "stop", "spring clip": "clip", "over strap": "strap",
    "corner": "corner angle mitre", "ridge": "ridge roll", "hip": "hip ridge roll", "flashing": "flashing",
}.items()}
NOT_COLOURS = frozenset(tokens("bag bags box pack length lengths mt per colorbond colourbond matt ultra zincalume "
                               "zinc galvanised aluminium gutter downpipe flashing quad class coil finish girth "
                               "fold folds paint tapered vmzinc spectrum pentagon"))
THICKNESS = re.compile(r"\.\d{2,3}")
_colour_words = {}


def _colours():
    """Colour names: the Colorbond list, plus whatever the catalogue's own coloured items
    end in (codes like FC300G3F-MO / ...-MOM: "... MONUMENT", "... MONOLITH MATT")."""
    cat = store._catalogue
    if id(cat) not in _colour_words:
        counts = Counter()
        for it in cat.items:
            if re.search(r"-[a-z]{2,3}$", code_key(it.get("code"))):
                words = [w for w in tokens(it.get("desc", "")) if w.isalpha() and w not in NOT_COLOURS]
                if words:
                    counts[words[-1]] += 1
        _colour_words.clear()
        _colour_words[id(cat)] = COLOUR_WORDS | {w for w, n in counts.items() if n >= 3}
    return _colour_words[id(cat)]


def _custom_flashing(ln, have):
    try:
        girth, folds = int(float(ln.get("girth_mm"))), int(float(ln.get("folds")))
    except (TypeError, ValueError):
        return False
    return str(girth) in have and f"{folds}fold" in have


def _without(words, phrases):
    """`words` with every occurrence of each phrase (a tuple of words) taken out, the
    longest first ("roofing screw 12x50" before "roofing screw")."""
    phrases = sorted(phrases, key=len, reverse=True)
    out, k = [], 0
    while k < len(words):
        for p in phrases:
            if p and tuple(words[k:k + len(p)]) == p:
                k += len(p)
                break
        else:
            out.append(words[k])
            k += 1
    return out


class _Query:
    """What a line asks for, worked out once and then scored against each candidate."""

    def __init__(self, ln):
        cat = store._catalogue
        self.ln = ln
        own = tuple(f for f in ("material", "colour", "profile", "size") if f not in (ln.get("inherited") or ()))
        _, self.pins = cat._groups(cat.query_text({k: ln.get(k) for k in SAID_FIELDS}))
        # "product" is the reader's own label for the line, already in its description
        self.full = tokens(cat.query_text({k: v for k, v in ln.items() if k != "product"}))
        self.said = tokens(cat.query_text({k: ln.get(k) for k in SAID_FIELDS + own}))
        self.groups, _ = cat._groups(" ".join(self.full))
        self.said_groups = set(cat._groups(" ".join(self.said))[0])
        self.product = ln.get("product") or ""
        self.nouns = PRODUCT_NOUNS.get(self.product, frozenset())
        # every word the line says, with the catalogue words synonyms.csv maps them to
        self.asked = (set(self.full).union(*self.groups) | set(tokens(self.product))
                      | SAME_KIND.get(self.product, frozenset()))
        self.colour_words = _colours()
        # the default colour only chooses between colours: it isn't a word the line says
        self.default_colour = not ln.get("colour") and bool(ln.get("_default_colour"))
        colour = ln.get("colour") or ln.get("_default_colour") or ""
        self.colours = set(tokens(str(colour))) & self.colour_words
        materials = [MATERIAL_OF[t] for t in tokens(str(ln.get("material") or "")) if t in MATERIAL_OF]
        self.material = materials[0] if materials else None
        self.finish = self.asked & (FINISHES | SPECIALS)
        if re.search(r"custom\s*orb", str(ln.get("description") or ""), re.I):
            self.finish.discard("custom")  # Custom Orb is a profile name, not a custom item
        self.thickness = {t for t in tokens(str(ln.get("thickness") or "")) if THICKNESS.fullmatch(t)}


def _fit(q, item):
    """How well one catalogue item fits a line: (share of the line the item has, words of
    the item's description the line doesn't mention, owner-mapped?, penalty from 0 to 1,
    what is wrong with it)."""
    cat = store._catalogue
    i = cat._pos.get(id(item))
    if i is None:
        return 0.0, frozenset(), False, 0.0, []
    pinned = i in q.pins
    groups, said_groups = q.groups, q.said_groups
    mapped = [say for say, _, pin in cat.synonyms if i in pin] if pinned else []
    if mapped:
        # words the owner mapped to this item (synonyms.csv) are matched by that mapping
        groups, _ = cat._groups(" ".join(_without(q.full, mapped)))
        said_groups = set(cat._groups(" ".join(_without(q.said, mapped)))[0])
    have = cat.toks[i]
    custom = _custom_flashing(q.ln, have)
    if custom:
        groups = [g for g in groups if not g <= FLASHING_USES]

    total = got = said_total = 0.0
    for alts in groups:
        weight, hit = 0.0, False
        for t in alts:
            if t in cat.idf:
                weight = max(weight, cat.idf[t])
                hit = hit or t in have
            else:
                for v in cat._prefix_matches(t):
                    weight = max(weight, cat.idf[v] * PREFIX_WEIGHT)
                    hit = hit or v in have
        # "corner" is met by a CAST ANGLE, "downpipe" by DP
        hit = hit or bool(q.nouns and alts & q.nouns and have & q.nouns)
        if weight:
            if alts not in said_groups:
                weight *= 0.5
            else:
                said_total += weight
            total += weight
            got += weight if hit else 0.0
    share = got / total if total else (1.0 if pinned else 0.0)
    if mapped and not said_total:
        # the owner's mapping accounts for all the line itself says; what it only took
        # from elsewhere in the document (the gutter's Quad on a cast corner) can't count
        # against the item it maps to
        share = 1.0

    asked = q.asked | {w for p in mapped for w in p}
    desc = {w for w in tokens(item.get("desc", "")) if cat.idf.get(w)}
    extras = frozenset(w for w in desc
                       if w not in asked and not any(len(a) >= 4 and w.startswith(a) for a in asked))
    penalty, wrong = _penalty(q, item, desc, asked, pinned, custom)
    return share, extras, pinned, penalty, wrong


def _penalty(q, item, desc, asked, pinned, custom):
    """How much to mark an item down for being a different product, colour, material,
    finish or profile from the line, and what to tell the person about it."""
    p, wrong = 1.0, []
    cls = set(tokens(str(item.get("class") or "")))
    # against the default colour only a real Colorbond colour counts: the words learnt from
    # the catalogue take in some that aren't ("CLASS 3" on screws coded -MF)
    colours = desc & (COLOUR_WORDS if q.default_colour else q.colour_words)
    if q.colours and colours and not q.colours & colours:
        p *= 0.5
        wrong.append("its colour is different")
    materials = {MATERIAL_OF[t] for t in desc if t in MATERIAL_OF}
    if q.material and materials and q.material not in materials and not pinned:
        p *= 0.6
        wrong.append("its material is different")
    missing = q.finish - desc
    if missing:
        p *= 0.65
        wrong.append(f"it isn't {' / '.join(sorted(missing)).title()}")
    thickness = {t for t in desc if THICKNESS.fullmatch(t)}
    if q.thickness and thickness and not q.thickness & thickness:
        p *= 0.5
        wrong.append("its thickness is different")
    special = (desc & (FINISHES | SPECIALS)) - asked - ({"custom"} if custom else set())
    if special:
        p *= 0.6
        wrong.append(f"it is {' / '.join(sorted(special)).title()}")
    profiles = desc & PROFILE_WORDS
    if q.ln.get("profile") and profiles and not profiles & asked:
        p *= 0.5
        wrong.append("its profile is different")
    if not pinned:
        if ((desc | cls) & KIND_WORDS) - asked:
            p *= 0.5
            wrong.append("it is a different kind of item")
        if q.ln.get("girth_mm") and q.ln.get("folds"):
            if not custom:
                p *= 0.3
                wrong.append("its girth or folds are different")
        elif q.nouns and not (desc | cls) & q.nouns:
            p *= 0.6
            wrong.append(f"it isn't described as a {q.product}")
    if q.product in COUNTED and str(item.get("uom") or "").upper() == "LM":
        p *= 0.8
    return p, wrong


DEFAULT_COLOUR = "Monument"
# no colour on these: a zinc valley or a galv barge mitre stays zinc or galv
UNCOLOURED = re.compile(r"zinc|galv|\bzin\b|\bgal\b|alumin|stainless|copper|pvc|unicote|\bali\b|\balu\b|\bmill\b",
                        re.I)


def _default_colour(ln):
    """A line with no colour ("TBA", or none given) is quoted in Monument, the owner's
    default, instead of whichever colour comes first. Kept apart from the line's own
    colour: it picks between colours of an item and nothing else."""
    if ln.get("colour") or ln.get("codes") is not None:
        return
    text = " ".join(str(ln.get(k) or "") for k in ("description", "material"))
    if not UNCOLOURED.search(text):
        ln["_default_colour"] = DEFAULT_COLOUR


def match_lines(lines):
    """Shortlist each line in the catalogue and pre-fill the item that fits it best
    (marked unsure, so a person checks it), quoted in the item's own unit. A code written
    on the document itself is taken as it is.
    Returns (lines, warning)."""
    for i, ln in enumerate(lines):
        _default_colour(ln)
        ln["index"] = i
        ln["candidates"] = store.candidates(_query_line(ln))
        ln["code"] = None
        ln["match_confidence"] = None
        # the document's own count, for fitting again if a person picks another item
        ln["doc_quantity"], ln["doc_unit"] = ln.get("quantity"), ln.get("unit")
    if not lines or not store._items:
        return lines, None
    cat = store._catalogue
    for ln in lines:
        _pick(ln, cat)
        default = ln.pop("_default_colour", None)
        item = cat.get(ln["code"]) if ln.get("code") and default else None
        if item and default.lower() in str(item.get("desc") or "").lower() and ln.get("match_reason"):
            reason = ln["match_reason"]
            note = f"colour not given, {default} taken"
            ln["match_reason"] = (f"{reason[:-len(': check it')]}; {note}: check it" if reason.endswith(": check it")
                                  else f"{reason}; {note}")
        ln["fit_quantity"] = ln.get("quantity")
    return lines, None


def _worked_out(ln, cat):
    """Codes orders.py worked out from the document's layout (a code on a work order, a
    flashing's colour, girth and folds, a sump's size band): codes[0] filled in when
    code_fill says so, every one of them offered first. False if there are none."""
    codes, reason, fill = ln.pop("codes", None), ln.pop("code_reason", ""), ln.pop("code_fill", None)
    if codes is None:
        return False
    items = [it for it in (cat.get(c) for c in codes) if it]
    if items:
        have = {it["code"] for it in items}
        ln["candidates"] = [cat._cand(it) for it in items] + [c for c in ln["candidates"] if c["code"] not in have]
    if not items and not reason:
        return False
    ln["match_reason"] = reason
    if items and fill:
        ln["code"], ln["match_confidence"] = items[0]["code"], fill
        _fit_unit(ln, items[0])
    return True


LINE_UNITS = {"EA", "EACH", "LM", "M", "QTY", "NO", "NOS", "PCS"}


def _only_code(ln, cat):
    """A line that is a code and nothing else ("BSQUASH", "CLOKCLIP — EA"). Codes made of
    letters alone are left to scoring elsewhere, since many are words as well, but written
    in capitals on a line of their own they are the code."""
    words = [w for w in re.findall(r"[A-Za-z0-9.\-/]+", str(ln.get("description") or ""))
             if w.upper() not in LINE_UNITS]
    if len(words) == 1 and words[0].isupper() and cat.get(words[0]):
        return [cat.get(words[0])]
    return []


def _pick(ln, cat):
    if _worked_out(ln, cat):
        return
    named = cat.codes_in(ln.get("description")) or _only_code(ln, cat)
    if named:
        ln["code"], ln["match_confidence"] = named[0]["code"], "high"
        ln["match_reason"] = "Code written on the document"
        _fit_unit(ln, named[0])
        return
    if not ln["candidates"]:
        ln["match_reason"] = "Nothing in the catalogue looks like this line: search for the item"
        return
    if str(ln.get("description") or "").startswith("Cut list"):
        ln["match_reason"] = "This cut list doesn't say what item it is: pick one from the list"
        return
    if ln.get("product") == "pop" and not ln.get("size") and not _SIZE_WORDS.search(str(ln.get("description") or "")):
        # a pop is the downpipe's size (100X50RECPOP, 90ROUPOP...): with no size anywhere
        # in the document any one of them would be a guess
        ln["match_reason"] = ("The document doesn't give the downpipe size, so the pop can't be told: "
                              "pick the one that suits the downpipes")
        return

    q = _Query(_query_line(ln))
    fits = []
    for rank, c in enumerate(ln["candidates"][:PREFILL_LOOK_AT]):
        it = cat.get(c["code"])
        if it:
            share, extras, pinned, penalty, wrong = _fit(q, it)
            fits.append((share * penalty, extras, pinned, rank, it, share, wrong))
    if any(f[2] for f in fits):
        fits = [f for f in fits if f[2]]  # the owner's mapping decides the family
    best = max((f[0] for f in fits), default=0.0)
    if best < PREFILL_MIN_FIT:
        closest = max(fits, key=lambda f: (f[0], -f[3]), default=None)
        if closest and closest[5] >= 0.5:
            but = f", but {' and '.join(closest[6])}" if closest[6] else ""
            ln["match_reason"] = (f"No item fits well enough to fill in (closest: {closest[4]['code']}{but}): "
                                  "pick one from the list")
        else:
            ln["match_reason"] = "Nothing in the catalogue is close to this line: pick one from the list"
        return
    tied = [f for f in fits if f[0] >= best - PREFILL_TIE]
    if q.material in ("zinc", "galvanised") and not q.colours:
        # a zinc or galv line ("S50T-ZIN") never gets a coloured item picked at random
        bare = [f for f in tied if not COLOUR_WORDS & set(tokens(f[4].get("desc", "")))]
        if not bare:
            ln["match_reason"] = f"It says {q.material}, but the items that fit are coloured: pick one from the list"
            return
        tied = bare
    if q.default_colour:
        # nothing said about colour or material: of the items that fit as well, the one in
        # the default colour (BARMLHCOL-MO, not BARMLHGAL)
        coloured = [f for f in tied if q.colours & set(tokens(f[4].get("desc", "")))]
        tied = coloured or tied
    # the plain one: whatever it has that the line doesn't mention, every other equally
    # good item has too
    plain = [f for f in tied if all(f[1] <= g[1] for g in tied)]
    score, _, _, _, item, share, wrong = min(plain or tied, key=lambda f: f[3])
    rivals = [] if plain else [f[4]["code"] for f in sorted(tied, key=lambda f: f[3]) if f[4] is not item]

    pct = f"{round(share * 100)}% of the line's words"
    parts = [f"Best match in the catalogue ({pct})" if score >= PREFILL_SURE and not wrong and not rivals
             else f"Closest match ({pct})"]
    if wrong:
        parts.append("but " + " and ".join(wrong))
    if rivals:
        more = f" and {len(rivals) - 3} more" if len(rivals) > 3 else ""
        parts.append(f"{', '.join(rivals[:3])}{more} could fit too")
    ln["match_reason"] = "; ".join(parts) + ": check it"
    ln["code"], ln["match_confidence"] = item["code"], "low"
    _fit_unit(ln, item)


def _same(a, b):
    try:
        return abs(float(a) - float(b)) < 1e-9
    except (TypeError, ValueError):
        return a == b


def refit(line, item):
    """Quantity and unit for a line once a person picks `item` for it: the document's own
    count fitted to the item (packs, stock lengths, metres), unless the person has changed
    the quantity since, which is kept."""
    ln = {k: line.get(k) for k in ("description", "quantity", "unit", "length_mm", "cut_lengths")}
    fitted, doc_qty = line.get("fit_quantity"), line.get("doc_quantity")
    if (fitted is None or _same(line.get("quantity"), fitted)) and doc_qty not in (None, ""):
        ln["quantity"], ln["unit"] = doc_qty, line.get("doc_unit")
    _fit_unit(ln, item)
    return {
        "quantity": ln.get("quantity"),
        "unit": ln.get("unit") or "",
        "uom": ln.get("uom") or str(item.get("uom") or ""),
        "qty_note": ln.get("qty_note") or "",
        "unit_warning": ln.get("unit_warning") or "",
        "fit_quantity": ln.get("quantity"),
    }


UNIT_ALIASES = {"M": "LM", "MT": "LM", "MTR": "LM", "METRE": "LM", "METRES": "LM", "L/M": "LM",
                "NO": "EA", "NOS": "EA", "EACH": "EA", "PC": "EA", "PCS": "EA",
                "ROLL": "EA", "ROLLS": "EA", "BOXES": "BOX", "SQM": "M2"}

# "1000 bag", "500 BOX", "1000Box", "100BAGS" in a description (not "300 box gutter")
PACK_SIZE = re.compile(r"(\d{2,5})\s*(?:box|boxes|bag|bags|pack|packs|pk|tub|carton|ctn)\b(?!\s*gutter)", re.I)


def _fmt(x):
    return f"{float(x):g}"


def _unit_key(u):
    u = str(u or "").strip().upper()
    return UNIT_ALIASES.get(u, u)


def _pack_size(item):
    """The pack an item is sold in: from its description, or, when that leaves it out
    (SDN4M6050-MF-PWI "...Class 4, Wilderness"), from the items coded like it."""
    m = PACK_SIZE.search(str(item.get("desc") or ""))
    if m:
        return int(m.group(1))
    cat = store._catalogue
    key = code_key(item.get("code"))
    prefix = key[:-2]
    if cat is None or len(prefix) < 6:
        return 0
    sizes = Counter()
    lo = bisect.bisect_left(cat.code_keys, (prefix,))
    for k, i in cat.code_keys[lo:lo + 200]:
        if not k.startswith(prefix):
            break
        s = PACK_SIZE.search(str(cat.items[i].get("desc") or "")) if k != key else None
        if s:
            sizes[int(s.group(1))] += 1
    if sizes:
        size, n = sizes.most_common(1)[0]
        if n >= 2 and n >= 0.6 * sum(sizes.values()):
            return size
    return 0


def _fit_unit(ln, item):
    """Quote in the item's own unit. Pieces x length becomes lineal metres, a count of
    screws becomes packs; any other mismatch is flagged so a person fixes the quantity."""
    uom = str(item.get("uom") or "").strip()
    if not uom:
        return
    ln["uom"] = uom
    ln.pop("qty_note", None)
    ln.pop("unit_warning", None)
    unit = str(ln.get("unit") or "").strip().upper()
    size = _pack_size(item)
    if size and _unit_key(uom) == "EA" and _unit_key(unit or "EA") == "EA":
        try:
            qty = float(ln.get("quantity") or 0)
        except (TypeError, ValueError):
            qty = 0
        # a count of screws (1500, or 800 of a 1000 bag) becomes packs; a small number
        # may already be the number of packs, so it is only flagged
        if qty >= size or (qty >= 50 and qty * 20 >= size):
            packs = int(-(-qty // size))
            ln["qty_note"] = f"{_fmt(qty)} pieces = {packs} packs of {size} (rounded up)"
            ln["quantity"] = packs
            return
        if qty > 0:
            ln["unit_warning"] = f"Sold in packs of {size}: is {_fmt(qty)} the number of packs? Check the quantity"
            return
    if size and _unit_key(uom) == "EA" and _unit_key(unit) in ("BOX", "PACK"):
        # "Roofing Screws  10 Box": already the number of packs, and one of the item is a pack
        try:
            qty = float(ln.get("quantity") or 0)
        except (TypeError, ValueError):
            qty = 0
        if 0 < qty < size:
            ln["qty_note"] = f"{_fmt(qty)} {'boxes' if _unit_key(unit) == 'BOX' else 'packs'} of {size}"
            ln["unit"] = uom
            return
    if not unit or _unit_key(unit) == _unit_key(uom):
        return
    qty, length = ln.get("quantity"), ln.get("length_mm")
    if uom.upper() == "LM" and unit in ("SHT", "SHEET", "SHEETS", "LENGTH", "LENGTHS", "EA", "NO", "NOS", "PC", "PCS"):
        try:
            # a length under 100 mm is a misread (6.5 for 6500), not a real sheet
            lm = round(float(qty) * float(length) / 1000, 3) if float(length) >= 100 else 0
        except (TypeError, ValueError):
            lm = 0
        if lm > 0:
            ln["qty_note"] = f"{_fmt(qty)} x {_fmt(float(length) / 1000)} m = {_fmt(lm)} LM"
            ln["quantity"] = lm
            ln["unit"] = uom
            return
    if _unit_key(uom) == "EA" and _unit_key(unit) == "LM":
        pieces, how = _pieces_for(ln, item)
        if pieces:
            ln["qty_note"] = f"{how} = {pieces} EA"
            ln["quantity"] = pieces
            ln["unit"] = uom
            return
        if CUT_PIECES.search(str(ln.get("cut_lengths") or "")):
            # Staff quote cut-list items sold EA (roll top ridge, flashings) in metres,
            # one line per cut length: 2 x 7.80 = 15.60 EA.
            ln["unit"] = uom
            ln["qty_note"] = "metres; one quote line per cut length"
            return
    ln["unit_warning"] = f"Document says {ln.get('unit')}, item is sold per {uom}: check the quantity"


# A stock length in a description: "40MM X 6000MM", "1800MM DOWNPIPE", "BARGE ROLL - 1.8M"
STOCK_LENGTH = re.compile(r"(\d{4,5})\s*mm\b|(\d+(?:\.\d+)?)\s*m\b", re.I)
CUT_PIECES = re.compile(r"(\d+)\s*/\s*\d{3,5}")


def _pieces_for(ln, item):
    """Whole stock lengths for an item sold by the piece in a set length (roof battens
    6000 / 7500 mm, downpipes) on a line measured in metres."""
    try:
        metres = float(ln.get("quantity") or 0)
    except (TypeError, ValueError):
        metres = 0
    found = STOCK_LENGTH.findall(str(item.get("desc") or ""))
    stock = max((float(mm) if mm else float(m) * 1000 for mm, m in found), default=0)
    if stock >= 1000 and metres > 0:
        stock /= 1000
        return int(-(-metres // stock)), f"{_fmt(metres)} m in {_fmt(stock)} m lengths, rounded up"
    return 0, ""


CUT_LENGTHS = re.compile(r"(\d+)\s*/\s*(\d{3,5})")


def _quote_rows(ln):
    """How one screen line goes onto the MYOB quote, the way staff enter it: a cut-list
    item becomes one row per cut length (pieces x length; a cut under 1 m is charged as
    1 m with the real cut in the note, "2@0.700"); a counted item is pieces x 1.00.
    Returns (qty, pieces, length, note) rows."""
    try:
        qty = float(ln.get("quantity") or 0)
    except (TypeError, ValueError):
        qty = 0
    cuts = [(int(n), int(mm) / 1000) for n, mm in CUT_LENGTHS.findall(str(ln.get("cut_lengths") or ""))]
    # Only when the cut list still adds up to the quantity; an edited quantity wins.
    if cuts and abs(sum(n * m for n, m in cuts) - qty) <= max(0.05, qty * 0.01):
        return [(round(n * max(m, 1.0), 3), n, max(m, 1.0), f"{n}@{m:.3f}" if m < 1 else "") for n, m in cuts]
    if _unit_key(ln.get("uom")) == "EA" and qty == int(qty):
        return [(qty, qty, 1.0, "")]
    return [(qty, None, None, "")]
