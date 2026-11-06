"""
Order documents with a known layout, read straight to MYOB codes.

Work orders, order labels, supplier order sheets and shop drawings say exactly which item
each line is: its code, or what decides the code (a flashing's colour, girth and folds; a
rainhead's or sump's kind, material and size). Those lines are read here from where the
words sit on the page, instead of being guessed from the wording:

- Metfold and Keyflash work orders: a card per item with its code (or its girth or size),
  colour and "Qty/Length  2 X3.000"
- MSM order labels: the item's catalogue description over
  "SHEET LENGTHS & QUANTITES  2 @ 3.70  1 @ 5.50"
- Flashit flashing orders: the "Cutting List & Order Sheet" (colour, folds, girth, Q x L)
- Flashit rainhead and sump orders: quantity, colour and side for each (the size is only
  on the drawing)
- Sump and rainhead drawings: "SUMP 450X285X200X200X100X50" in the title block or the file
  name, or "L Length = 600, W Width = 310, High side = 350", and the material or colour

A flashing's girth is rounded up to the next girth MYOB has (FC350G2F-MO for a 320 girth).
Rainheads and sumps are priced by size band: "<= 500X200X400" covers anything that fits
inside it, so the smallest band the size fits is taken.

Lines worked out here carry "codes" (the code to fill in first, then others to offer) and
"code_reason"; quoting._pick() takes them as they are.
"""

import bisect
import re
from collections import defaultdict

from .matching import code_key, normalise
from .quoting import DEFAULT_COLOUR, UNCOLOURED
from .reader import BOX_GUTTER, BOX_SIZE, _tidy, describe

COLOUR_NOTE = f"colour not given, {DEFAULT_COLOUR} taken"

# Flashings a roof report names without a girth or folds ("Apron Std,", "Parapet Capping,"):
# the owner's standard size for each, in the report's colour (FC240G2F-IR on an Ironstone
# roof). A girth and folds on the report itself ("Apron Flashing 350 cut 3 bend") win.
STANDARD_FLASHINGS = [
    (re.compile(r"\bparapet", re.I), "parapet capping", 240, 4),   # FC240G4F
    (re.compile(r"\baprons?\b", re.I), "apron", 240, 2),           # FC240G2F
]

# A box gutter a roof report gives by width and depth only ("Box Gutter (500Wx200D)", the
# cutting list just "Box Gutter") is a custom flashing too: base, two sides and the two
# edges at the top, 4 folds. The edges together are 100, as on the reports that give both
# ("Box gutter 600 Cut 4 bend, (300Wx100)MM": 300 + 2 x 100 + 100 = 600 girth).
BOX_GUTTER_EDGES = 100
BOX_GUTTER_FOLDS = 4
# a box gutter's board, receiver or overflow is not the gutter itself
NOT_BOX_GUTTER = re.compile(r"\b(?:boards?|receivers?|overflows?|dambusters?|hangers?|supports?|brackets?)\b", re.I)

# --------------------------------------------------------------------------
# What the catalogue's codes are made of
# --------------------------------------------------------------------------

# FC300G3F-MO, FMC300G4F-MO, FSS300G3F; not FMC300G4FT-MO (tapered)
FLASH_CODE = re.compile(r"^(F[A-Z]{1,2})(\d{3,4})G(\d{1,2})F(?:-([A-Z]{2,3}))?$")
FLASH_DESC = re.compile(r"^FLASHING (.+?) \d{3,4} GIRTH \d{1,2} ?FOLD$")
# CBTRH500X200X400, ZSU600X600X300 ("... RAINHEAD <= 500X200X400"; MYOB's item class for
# these is JOBBING, so the description says what they are)
SIZED_CODE = re.compile(r"^([A-Z]+?)(\d{3,4})X(\d{3,4})X(\d{3,4})$")
SIZED_DESC = re.compile(r"(?:RAIN\s*HEAD|SUMP)\b.*<=")
# CBPENO700X700 "COLORBOND PENETRATION 700 X 700": square, by the opening
PENO_CODE = re.compile(r"^([A-Z]*PENO)(\d{3,4})X(\d{3,4})$")

# Material part of a rainhead or sump code, and the kinds each comes in
MATERIAL_PREFIX = {"matt": "CBM", "ultra": "CBU", "colorbond": "CB", "zinc": "Z", "galvanised": "G"}
MATERIAL_NAME = {"CBM": "Colorbond Matt", "CBU": "Colorbond Ultra", "CB": "Colorbond", "Z": "Zinc",
                 "G": "Galvanised"}
# a kind MYOB doesn't have in that material falls back to the next one
SUMP_KINDS = {"HSU": ("HSU", "SSU", "SU"), "SSU": ("SSU", "HSU", "SU"), "SU": ("SU",)}
KIND_NAME = {"HSU": "high sided sump", "SSU": "step sump", "SU": "sump", "TRH": "tapered rainhead",
             "ORH": "overflow rainhead", "RH": "rainhead", "PENO": "penetration"}

_indexes = {}


def _words(text):
    return set(normalise(text).split())


class _Index:
    """The catalogue's flashings and size-banded items, worked out once per catalogue."""

    def __init__(self, cat):
        self.cat = cat
        self.flash_head = {}               # "matt colorbond monument" -> ("FMC", "MO")
        self.girths = defaultdict(set)     # "FC" -> {100, 150, ...}
        self.sized = defaultdict(list)     # "CBTRH" -> [(500, 200, 400), ...]
        self.by_desc = {}                  # "FLASHING COLORBOND MONUMENT 300 GIRTH 3FOLD" -> item
        self.suffix_colour = {}            # "MO" -> "MONUMENT", from the Colorbond flashings
        for it in cat.items:
            code = str(it["code"]).strip().upper()
            desc = re.sub(r"\s+", " ", str(it.get("desc") or "").upper()).strip()
            self.by_desc.setdefault(desc, it)
            m = FLASH_CODE.match(code)
            if m:
                self.girths[m.group(1)].add(int(m.group(2)))
                d = FLASH_DESC.match(desc)
                if d:
                    self.flash_head.setdefault(" ".join(normalise(d.group(1)).split()), (m.group(1), m.group(4) or ""))
                    if m.group(1) == "FC" and m.group(4) and d.group(1).startswith("COLORBOND "):
                        self.suffix_colour.setdefault(m.group(4), d.group(1)[len("COLORBOND "):])
                continue
            m = SIZED_CODE.match(code)
            if m and SIZED_DESC.search(desc):
                self.sized[m.group(1)].append(tuple(int(x) for x in m.group(2, 3, 4)))
                continue
            m = PENO_CODE.match(code)
            if m and "PENETRATION" in desc:
                self.sized[m.group(1)].append((int(m.group(2)), int(m.group(3)), 0))

    # -- flashings ------------------------------------------------------------
    def flashing_family(self, text):
        """(prefix, colour suffix) for what the text says a flashing is made of: Colorbond
        Monument, Matt Monument, Unizinc, ... A Colorbond colour on its own is Colorbond."""
        words = _words(text)
        if describe(text).get("colour") and not words & {"unicote", "unizinc", "stainless", "zinc"}:
            words.add("colorbond")
        best = None
        for head, fam in self.flash_head.items():
            hw = head.split()
            if all(w in words for w in hw) and (best is None or len(hw) > len(best[0])):
                best = (hw, fam)
        return best[1] if best else None

    def flashing_codes(self, text, girth, folds=None):
        """Codes for a flashing of this material and colour, girth rounded up to the next
        girth MYOB has: the one for `folds`, or every fold count when folds aren't known.
        No colour given ("TBA") is Colorbond Monument, the owner's default.
        Returns (codes, girth band, whether the colour was taken as Monument)."""
        fam = self.flashing_family(text)
        assumed = False
        if not fam and not describe(text).get("colour") and not UNCOLOURED.search(text):
            fam, assumed = self.flashing_family(f"{text} Colorbond {DEFAULT_COLOUR}"), True
        if not fam or not girth:
            return [], None, False
        prefix, suffix = fam
        band = min((g for g in self.girths[prefix] if g >= girth), default=None)
        if band is None:
            return [], None, False
        counts = [folds] if folds else range(1, 11)
        codes = []
        for f in counts:
            code = f"{prefix}{band}G{f}F" + (f"-{suffix}" if suffix else "")
            if self.cat.get(code):
                codes.append(self.cat.get(code)["code"])
        return codes, band, assumed

    # -- rainheads and sumps ----------------------------------------------------
    def band(self, prefix, size, turn=False):
        """The smallest size band of a family that `size` (w, d, h) fits inside. A sump can
        be turned round; a rainhead's width is its width."""
        best = None
        w, d, h = size
        for b in self.sized.get(prefix, ()):
            for x, y in ((w, d), (d, w)) if turn else ((w, d),):
                if b[0] >= x and b[1] >= y and b[2] >= h:
                    key = (b[0] * b[1] * b[2], b)
                    if best is None or key < best:
                        best = key
        return best[1] if best else None


def _index(cat):
    if id(cat) not in _indexes:
        _indexes.clear()
        _indexes[id(cat)] = _Index(cat)
    return _indexes[id(cat)]


# --------------------------------------------------------------------------
# Lines
# --------------------------------------------------------------------------

def _line(description, qty=None, unit="", *, cuts=None, codes=(), reason="", fill=None, attrs=None):
    """A line in the shape the reader gives the rest of the app. `fill` is "high" or "low"
    to fill in codes[0], None to only offer `codes` (a person picks)."""
    attrs = attrs or {}
    ln = {
        "description": description,
        "product": attrs.get("product", ""),
        "material": attrs.get("material", ""),
        "colour": attrs.get("colour", ""),
        "profile": attrs.get("profile", ""),
        "thickness": attrs.get("thickness", ""),
        "length_mm": None,
        "girth_mm": attrs.get("girth_mm"),
        "folds": attrs.get("folds"),
        "pieces": None,
        "cut_lengths": "",
        "quantity": _tidy(qty),
        "unit": unit,
        "confidence": "high" if qty is not None or cuts else "low",
        "inherited": list(attrs.get("inherited") or []),
    }
    cuts = [(n, mm) for n, mm in (cuts or []) if n > 0 and mm > 0]
    if cuts:
        ln["pieces"] = sum(n for n, _ in cuts)
        ln["cut_lengths"] = ", ".join(f"{n}/{mm}" for n, mm in cuts)
        ln["quantity"] = _tidy(sum(n * mm for n, mm in cuts) / 1000)
        ln["unit"] = "LM"
        ln["description"] = f"{description} - {ln['cut_lengths']}"
    if codes or reason:
        ln["codes"], ln["code_reason"], ln["code_fill"] = list(codes), reason, fill
    return ln


def _mm(text):
    """A length as written on an order: "5.500" or "6.7" is metres, "6,700" is millimetres."""
    t = str(text).replace(",", "")
    value = float(t)
    return int(round(value * 1000)) if value < 100 else int(round(value))


DIMS = r"\d{2,4}(?:\.\d+)?(?:\s*[xX×]\s*\d{2,4}(?:\.\d+)?){2,6}"


def _dims(text):
    return [int(round(float(x))) for x in re.split(r"\s*[xX×]\s*", text.strip())]


def _material(text):
    """Material part of a rainhead or sump code, and whether the document said it (a
    Colorbond colour says Colorbond)."""
    words = _words(text)
    for word, prefix in MATERIAL_PREFIX.items():
        if word in words:
            return prefix, True
    if words & {"zincalume", "unizinc", "vmzinc"}:
        return "Z", True
    if describe(text).get("colour"):
        return "CB", True
    return "CB", False


def _sized(idx, text, product, size, qty, label):
    """A rainhead, sump or penetration line: its code from its kind, material and size
    band, the other kinds of the same band offered with it. `size` is (w, d, h) (h 0 for a
    penetration, sized by its opening), and for a sump a 4th value saying its walls aren't
    all one height."""
    w, d, h = size[:3]
    prefix, said = _material(text)
    guessed = [] if said else ["material not given, Colorbond taken"]
    if product == "penetration":
        if prefix not in ("CB", "Z"):
            guessed.append(f"no {MATERIAL_NAME[prefix]} penetration, Colorbond taken")
            prefix = "CB"
        kind, order, turn = "PENO", ("PENO",), True
    elif product == "rainhead":
        kind = "TRH" if re.search(r"\btaper", text, re.I) else "ORH" if re.search(r"\boverflow", text, re.I) else "RH"
        order = (kind,) + tuple(k for k in ("RH", "TRH", "ORH") if k != kind)
        turn = False
    else:
        if re.search(r"\bstep\b", text, re.I):
            kind = "SSU"
        elif re.search(r"\bhigh\b", text, re.I) or len(size) > 3 and size[3]:
            kind = "HSU"
        else:
            kind = "SU"
        order = SUMP_KINDS[kind] + tuple(k for k in ("SU", "HSU", "SSU") if k not in SUMP_KINDS[kind])
        turn = True
    sizes = lambda s: "x".join(str(x) for x in (s[:2] if product == "penetration" else s[:3]))
    codes, first = [], None
    for k in order:
        b = idx.band(prefix + k, (w, d, h), turn)
        if b:
            it = idx.cat.get(f"{prefix}{k}{sizes(b).upper()}")
            if it:
                codes.append(it["code"])
                first = first or (k, b)
    name = f"{MATERIAL_NAME[prefix]} {KIND_NAME[kind]}"
    description = f"{label} - {name} {sizes(size)}"
    if not codes:
        return _line(description, qty, "EA", attrs={"product": product},
                     reason=f"No {name} size band in MYOB fits {sizes(size)}: search for the item")
    k, b = first
    if k != kind:
        guessed.append(f"no {KIND_NAME[kind]} in {MATERIAL_NAME[prefix]}, {KIND_NAME[k]} taken")
    reason = f"Size {sizes(size)} fits the <= {sizes(b)} band"
    if guessed:
        reason += "; " + "; ".join(guessed) + ": check it"
    return _line(description, qty, "EA", codes=codes, reason=reason, fill="low" if guessed else "high",
                 attrs={"product": product})


def _sump_size(dims):
    """(length, width, height, walls differ) of a sump named L x W x walls ... x tag
    ("600X310X520X370X150X50": walls 520 and 370, ends 150, 50 tags): the tallest wall is
    its height, and walls of different heights make it high sided."""
    if len(dims) < 3:
        return None
    walls = dims[2:-1] if len(dims) >= 4 else dims[2:]
    return (dims[0], dims[1], max(walls), len(set(walls)) > 1)


def _size_of(product, dims):
    if product == "sump":
        return _sump_size(dims)
    if product == "penetration":
        return (dims[0], dims[1], 0) if len(dims) >= 2 else None
    return tuple(dims[:3]) if len(dims) >= 3 else None


def _product_of(word):
    word = word.lower()
    return "rainhead" if "rain" in word else "penetration" if word.startswith(("peno", "penetration")) else "sump"


# --------------------------------------------------------------------------
# Work orders (Metfold, Keyflash): a card per item, anchored by "Qty/Length"
# --------------------------------------------------------------------------

CARD_START = {"material:", "girth:", "jid:", "size:"}
QTY_ROW = re.compile(r"^(\d+(?:\.\d+)?)(?:\s*X\s*(\d+(?:\.\d+)?))?$", re.I)
CARD_NOISE = re.compile(r"\b(?:Material|Revision|Girth|JID|Size|Tag):\s*|\*\d+\*|-{3,}|\bNO IMAGE\b|\bJID:\s*\d+", re.I)


def _rows(words, tol=3):
    rows = []
    for w in sorted(words, key=lambda w: (w["top"], w["x0"])):
        if rows and abs(rows[-1][0]["top"] - w["top"]) <= tol:
            rows[-1].append(w)
        else:
            rows.append([w])
    return [" ".join(x["text"] for x in sorted(r, key=lambda x: x["x0"])) for r in rows]


def _cards(page):
    """(card text, quantity rows) for each "Qty/Length" on a page. Cards sit in two columns;
    a card runs from its first label (Material:, Girth:, JID:, Size:) down to Qty/Length,
    and its quantities are the rows under that."""
    words = page.get("words") or []
    mid = (page.get("width") or 600) / 2
    col = lambda w: 0 if (w["x0"] + w["x1"]) / 2 < mid else 1
    out = []
    for c in (0, 1):
        mine = [w for w in words if col(w) == c]
        prev = -1.0
        for a in sorted((w for w in mine if w["text"].lower() == "qty/length"), key=lambda w: w["top"]):
            above = [w for w in mine if prev < w["top"] < a["top"] - 1]
            starts = [w["top"] for w in above if w["text"].lower() in CARD_START]
            if starts:
                above = [w for w in above if w["top"] >= min(starts) - 2]
            below = [w for w in mine if a["top"] + 1 < w["top"] < a["top"] + 120 and w["x0"] >= a["x0"] - 8]
            qty_rows = []
            for row in _rows(below):
                if not QTY_ROW.match(row):
                    break
                qty_rows.append(row)
            out.append((" ".join(_rows(above)), qty_rows))
            prev = a["top"]
    return out


def _accessories(page):
    """The accessory codes listed under "Accessories" on a work order card."""
    words = page.get("words") or []
    found = []
    for a in (w for w in words if w["text"].lower() == "accessories"):
        col = [w for w in words if abs(w["x0"] - a["x0"]) < 6 and w["top"] > a["top"] + 1]
        last = a["top"]
        for w in sorted(col, key=lambda w: w["top"]):
            if w["top"] - last > 25 or w["text"].lower() in CARD_START or w["text"].lower() == "qty/length":
                break
            row = " ".join(x["text"] for x in words if abs(x["top"] - w["top"]) <= 3 and x["x0"] >= a["x0"] - 2
                           and x["x0"] < a["x0"] + 120)
            if row not in found[-1:]:
                found.append(row)
            last = w["top"]
    return list(dict.fromkeys(found))


def _quantity(rows):
    """Cut lengths ("1 X5.500"), a count ("14") or metres ("943.66") under Qty/Length."""
    cuts, count, metres = [], 0, 0.0
    for r in rows:
        m = QTY_ROW.match(r)
        n, length = m.group(1), m.group(2)
        if length:
            cuts.append((int(float(n)), _mm(length)))
        elif "." in n:
            metres += float(n)
        else:
            count += int(n)
    if cuts:
        return {"cuts": cuts}
    if metres:
        return {"qty": metres, "unit": "LM"}
    if count:
        return {"qty": count, "unit": "EA"}
    return {"qty": None, "unit": ""}


def _code_family(cat, text):
    """A code written without its colour ("FC300G3F", colour TBA): the word as written,
    and every catalogue code that is it plus a colour ("FC300G3F-MO", ...)."""
    for raw in re.findall(r"[A-Za-z0-9][A-Za-z0-9.\-]*[A-Za-z0-9]", text):
        key = code_key(raw)
        if len(key) < 5 or not any(ch.isdigit() for ch in key):
            continue
        lo = bisect.bisect_left(cat.code_keys, (key + "-",))
        family = []
        for k, i in cat.code_keys[lo:lo + 80]:
            if not k.startswith(key + "-"):
                break
            family.append(cat.items[i])
        if family:
            return raw, family
    return None, []


def _card_line(idx, text, rows):
    q = _quantity(rows)
    cuts, qty, unit = q.get("cuts"), q.get("qty"), q.get("unit", "")
    named = idx.cat.codes_in(text)
    if named:
        it = named[0]
        return _line(it.get("desc") or it["code"], qty, unit, cuts=cuts, codes=[it["code"]],
                     reason="Code written on the work order", fill="high")
    girth = re.search(r"Girth:\s*(\d{2,4})", text, re.I)
    size = re.search(rf"Size:\s*({DIMS})", text, re.I)
    clean = re.sub(r"\s+", " ", CARD_NOISE.sub(" ", text)).strip()
    attrs = describe(clean)
    word, family = _code_family(idx.cat, clean)
    if family:
        colour = attrs.get("colour") or ""
        assumed = not colour and not UNCOLOURED.search(clean)
        want = set(normalise(colour or (DEFAULT_COLOUR if assumed else "")).split())
        hit = [it for it in family if want and want <= set(normalise(it.get("desc", "")).split())]
        codes = [it["code"] for it in hit[:1]] + [it["code"] for it in family if it not in hit[:1]]
        if hit and assumed:
            return _line(clean, qty, unit, cuts=cuts, codes=codes, attrs=attrs, fill="low",
                         reason=f"{word} on the work order; {COLOUR_NOTE}: check it")
        if hit:
            return _line(clean, qty, unit, cuts=cuts, codes=codes, attrs=attrs, fill="high",
                         reason=f"{word} on the work order, in {colour}")
        return _line(clean, qty, unit, cuts=cuts, codes=codes, attrs=attrs,
                     reason=f"{word} on the work order without its colour: pick the colour")
    product = "rainhead" if re.search(r"rain\s*head", text, re.I) else "sump" if re.search(r"\bsumps?\b", text, re.I) else ""
    if size and product:
        s = _size_of(product, _dims(size.group(1)))
        if s:
            return _sized(idx, clean, product, s, qty or 1, product.title())
    if girth:
        g = int(girth.group(1))
        folds = attrs.get("folds")
        codes, band, assumed = idx.flashing_codes(clean, g, folds)
        colour = attrs.get("colour") or (DEFAULT_COLOUR if assumed else "")
        desc = f"Flashing {colour} {g} girth".replace("  ", " ")
        attrs = dict(attrs, girth_mm=g, product="flashing")
        note = f"; {COLOUR_NOTE}" if assumed else ""
        if codes and folds:
            return _line(desc, qty, unit, cuts=cuts, codes=codes, attrs=attrs, fill="low" if assumed else "high",
                         reason=f"Girth {g} in the {band} girth band, {folds} folds{note}"
                                + (": check it" if assumed else ""))
        if codes:
            return _line(desc, qty, unit, cuts=cuts, codes=codes, attrs=attrs,
                         reason=(f"Girth {g} is in the {band} girth band{note}, but the order doesn't say how "
                                 "many folds: count them on the drawing and pick that code"))
        return _line(desc, qty, unit, cuts=cuts, attrs=attrs)
    # a code from another code list still says its colour or material at the end:
    # LEFTSQ-MO is Monument, BARMLH-ZIN zinc, 90RDP1.8-GAL galvanised. Read from a code,
    # not said in words, so it picks between items like an inherited colour does.
    for suffix in re.findall(r"\b[A-Z0-9.]{3,}-([A-Z]{2,4})\b", clean):
        if suffix in ("ZIN", "ZINC", "ZA"):
            attrs = dict(attrs, material="Zincalume", inherited=["material"])
        elif suffix in ("GAL", "GALV"):
            attrs = dict(attrs, material="Galvanised", inherited=["material"])
        elif suffix in idx.suffix_colour and not attrs.get("colour"):
            attrs = dict(attrs, colour=idx.suffix_colour[suffix].title(), material=attrs.get("material") or "Colorbond",
                         inherited=["colour"] + ([] if attrs.get("material") else ["material"]))
        else:
            continue
        break
    ln = _line(clean or "Item on the work order", qty, unit, cuts=cuts, attrs=attrs)
    # matched without those other codes ("Battens Zips S40T-ZIN" is batten screws, and
    # S40T only gets in the way); they stay in the description for the person
    foreign = [w for w in re.findall(r"\b[A-Z0-9][A-Z0-9.]*-[A-Z]{2,4}\b|\b(?=[A-Z.]*\d)(?=[0-9.]*[A-Z])[A-Z0-9.]{4,}\b",
                                     clean) if not idx.cat.get(w)]
    if foreign:
        ln["match_text"] = re.sub(r"\s+", " ", re.sub("|".join(map(re.escape, foreign)), " ", clean)).strip(" ,-")
    return ln


def _work_order(pages, idx):
    lines, accessories = [], []
    for page in pages:
        for text, rows in _cards(page):
            if text.strip() or rows:
                lines.append(_card_line(idx, text, rows))
        accessories += _accessories(page)
    notes = []
    if accessories:
        notes.append("Accessories listed on the work order (not on the quote; add them if they are charged): "
                     + ", ".join(dict.fromkeys(accessories)))
    return lines, notes


# --------------------------------------------------------------------------
# MSM order labels: one item per page
# --------------------------------------------------------------------------

LABEL_HEAD = re.compile(r"SHEET\s+LENGTHS\s*&\s*QUANTIT\w*", re.I)
AT_CUT = re.compile(r"(\d+)\s*@\s*(\d+(?:\.\d+)?)")


def _label_line(idx, title):
    attrs = describe(title)
    it = idx.by_desc.get(re.sub(r"\s+", " ", title.upper()).strip())
    if it:
        return [it["code"]], "Item named on the order label", "high", attrs
    girth = re.search(r"(\d{2,4})\s*(?:mm\s*)?girth", title, re.I)
    folds = re.search(r"(\d{1,2})\s*-?\s*(?:folds?|bends?)\b", title, re.I)
    if girth and folds:
        codes, band, assumed = idx.flashing_codes(title, int(girth.group(1)), int(folds.group(1)))
        if codes:
            reason = f"Girth {girth.group(1)} in the {band} girth band, {folds.group(1)} folds"
            if assumed:
                return codes, f"{reason}; {COLOUR_NOTE}: check it", "low", attrs
            return codes, reason, "high", attrs
    return [], "", None, attrs


def _labels(pages, idx):
    lines = []
    for page in pages:
        text = page.get("text") or ""
        m = LABEL_HEAD.search(text)
        if not m:
            continue
        before = text[:m.start()].rstrip().splitlines()
        # the item's name sits between the handling warning ("...on this product.") and the heading
        k = max((i for i, ln in enumerate(before) if re.search(r"product\.\s*$", ln)), default=len(before) - 2)
        title = " ".join(ln.strip() for ln in before[k + 1:] if ln.strip())
        after = re.split(r"Del\.\s*Dt", text[m.end():], 1)[0]
        cuts = [(int(n), _mm(length)) for n, length in AT_CUT.findall(after)]
        codes, reason, fill, attrs = _label_line(idx, title)
        lines.append(_line(title or "Item on the order label", None, "", cuts=cuts, codes=codes,
                           reason=reason, fill=fill, attrs=attrs))
    return lines


# --------------------------------------------------------------------------
# Flashit orders
# --------------------------------------------------------------------------

FLASHIT_ROW = re.compile(r"^(\d+)\s+(.+?)\s+(\d{1,2})\s+(\d{1,3}(?:,\d{3})+|\d{2,4})\s+(\d+)\s*x\s*"
                         r"(\d{1,3}(?:,\d{3})+|\d+)\s+\d+(?:\.\d+)?\s*LM\s*$", re.I)
FLASHIT_ITEM = re.compile(r"(\d+)\s+([A-Za-z][A-Za-z ]*?)\s+(Inside|Outside)\b(?:\s+([A-Z])\b)?")


def _flashit_flashings(pages, idx):
    lines = []
    for page in pages:
        text = page.get("text") or ""
        if not re.search(r"cutting\s+list\s*&\s*order\s+sheet", text, re.I):
            continue
        for row in text.splitlines():
            m = FLASHIT_ROW.match(row.strip())
            if not m:
                continue
            num, what, folds, girth, n, length = m.groups()
            girth = int(girth.replace(",", ""))
            folds = int(folds)
            attrs = describe(what)
            colour = attrs.get("colour") or ""
            tag = re.sub(re.escape(colour), "", what, flags=re.I).strip() if colour else what
            desc = f"Flashing {num}" + (f" ({tag})" if tag else "") + f" {colour} {girth} girth {folds} folds"
            codes, band, assumed = idx.flashing_codes(what, girth, folds)
            attrs = dict(attrs, product="flashing", girth_mm=girth, folds=folds)
            reason = f"Girth {girth} in the {band} girth band, {folds} folds" if codes else ""
            if codes and assumed:
                reason += f"; {COLOUR_NOTE}: check it"
            lines.append(_line(re.sub(r"\s+", " ", desc), None, "", cuts=[(int(n), _mm(length))], codes=codes,
                               reason=reason, fill=("low" if assumed else "high") if codes else None, attrs=attrs))
    return lines


def _flashit_items(pages):
    """Rainheads and sumps on a Flashit order: the size is drawn, not written."""
    lines = []
    for page in pages:
        text = page.get("text") or ""
        kind = re.search(r"\d+\s+(sumps?|rain\s*heads?)\s+(?:were|was)\s+added", text, re.I)
        if not kind:
            continue
        name = "Rainhead" if "rain" in kind.group(1).lower() else "Sump"
        for row in text.splitlines():
            for m in FLASHIT_ITEM.finditer(row):
                qty, colour, side, letter = m.groups()
                desc = f"{name}{' ' + letter if letter else ''} - {colour.strip()}"
                lines.append(_line(desc, int(qty), "EA", attrs=dict(describe(colour), product=name.lower()),
                                   reason=f"The {name.lower()}'s size is only on the order's drawing: "
                                          "pick the size band that fits it"))
    return lines


# --------------------------------------------------------------------------
# Sump and rainhead drawings
# --------------------------------------------------------------------------

# a shop drawing's title block
TITLE_BLOCK = re.compile(r"do\s+not\s+scale|\bdwg\b|drawing\s*no|sheet\s*:?\s*\d+\s*(?:of|/)\s*\d+|flat\s+blank|\.dxf\b",
                         re.I)
# "SUMP 450X285X200X200X100X50", "RAINHEAD 450X175X400X200", "PENO 660X660" (a sump or
# rainhead needs three sizes, a penetration two)
SIZE_TITLE = re.compile(r"\b(sump|rain\s*head|peno|penetration)\s*[:\-–]?\s*"
                        r"(\d{2,4}(?:\.\d+)?(?:\s*[xX×]\s*\d{2,4}(?:\.\d+)?){1,6})", re.I)
LABELLED = re.compile(r"\bL(?:\s*length)?\s*=\s*(\d{2,4})(?:\.\d+)?.*?\bW(?:\s*width)?\s*=\s*(\d{2,4})(?:\.\d+)?", re.I | re.S)
SIDE = re.compile(r"(?:\bside(?:\s*\d)?|\bH)\s*=\s*(\d{2,4})(?:\.\d+)?", re.I)


def _drawing_qty(text):
    for rx in (r"(\d+)\s*x\s*sumps?\b", r"x\s*(\d+)\s*sumps\b", r"total\s+for\s+(\d+)", r"\bqty\b\s*[:\-]?\s*(\d+)\b"):
        m = re.search(rx, text, re.I)
        if m and int(m.group(1)) > 0:
            return int(m.group(1))
    return 1


def _drawings(pages, filename, idx):
    text = "\n".join(p.get("text") or "" for p in pages)
    name = re.sub(r"\.pdf$", "", str(filename or ""), flags=re.I)
    # only a shop drawing of the one item: a roof report has "Flashing Drawing" pages and
    # may list a sump among everything else, and those lines are the general reader's
    if not (TITLE_BLOCK.search(text) or SIZE_TITLE.search(name)):
        return []
    qty = _drawing_qty(text)
    found = {}
    # "L Length = 600, W Width = 310, 1 Low side = 150, 2 High side 1 = 350" says which is which
    m = LABELLED.search(text)
    if m and re.search(r"sump", text + name, re.I):
        walls = [int(x) for x in SIDE.findall(text[m.end():m.end() + 300])]
        if walls:
            l, w = int(m.group(1)), int(m.group(2))
            found[("sump", l, w, max(walls))] = (l, w, max(walls), len(set(walls)) > 1)
    if not found:
        for src in (text, name):
            for m in SIZE_TITLE.finditer(src):
                product = _product_of(m.group(1))
                size = _size_of(product, _dims(m.group(2)))
                if size:
                    found.setdefault((product,) + tuple(size[:3]), size)
            if found:
                break
    lines = []
    for key, size in found.items():
        product = key[0]
        lines.append(_sized(idx, f"{text} {name}", product, size, qty, f"{product.title()} drawing"))
    if not lines and TITLE_BLOCK.search(text):
        # a shop drawing of a sump or rainhead with no overall size written on it: one
        # line to pick the size band for, not the drawing's notes read as items
        m = re.search(r"(?<![a-z])(sump|rain\s*head)", f"{name} {text}", re.I)  # "MONUMENT_SUMP2"
        if m:
            product = "rainhead" if "rain" in m.group(1).lower() else "sump"
            prefix, _ = _material(text)
            lines.append(_line(f"{product.title()} drawing - {MATERIAL_NAME[prefix]} {product}", qty, "EA",
                               attrs={"product": product, "material": MATERIAL_NAME[prefix]},
                               reason=f"The {product}'s overall size isn't written on the drawing: "
                                      "work it out from the drawing and pick the size band"))
    return lines


# --------------------------------------------------------------------------
# Customer and site address on order forms: the value under its heading
# --------------------------------------------------------------------------

# Keyflash and MSM print a row of headings with the values on the row under them
# ("ACCOUNT  ORDER DATE ..." over "C0210 Metroll Victoria Pty Ltd  12/10/2026"), so the
# general reader, which looks for "Customer: ..." on one line, misses them.
FORM_HEADINGS = {"customer": ("ACCOUNT", "ACCOUNT NAME", "CUSTOMER", "CUSTOMER NAME", "CLIENT"),
                 "site_address": ("DELIVERY ADDRESS", "SITE ADDRESS", "JOB ADDRESS")}
HEADING_ROW = re.compile(r"^[A-Z&#./()-]+$")
GROUP_GAP = 14   # points between words of different columns
ACCOUNT_CODE = re.compile(r"^[A-Z]{0,4}\d{2,}[A-Z0-9]*\s+")
ICONS = re.compile(r"[-]")   # symbol-font icons before a heading (Keyflash)
# The estimation reports put a label on the left and its value beside it, wrapped onto
# the lines above and below when it is long:
#     JMP ROOFING &                          Site Address
#     Report For Company:          Ph:       UNIT 10 LOT 19 NO 41 McHARRY
#     PLUMBING                               CIRCUIT CORIO
LABEL_BLOCKS = {"customer": ("report for company",), "site_address": ("site address", "delivery address", "job address")}
ADDRESS = re.compile(r"^(?:lot|unit|shop|factory|level)\b|^\d|\b(?:st|street|rd|road|ave|avenue|ct|court|dr|drive|"
                     r"pl|place|lane|way|cres|crescent|blvd|boulevard|hwy|highway|pde|parade|cct|circuit|close|grove)\b",
                     re.I)


def _word_rows(words, tol=3):
    rows = []
    words = [dict(w, text=ICONS.sub("", w["text"]).strip()) for w in words]
    for w in sorted((w for w in words if w["text"]), key=lambda w: (w["top"], w["x0"])):
        if rows and abs(rows[-1][0]["top"] - w["top"]) <= tol:
            rows[-1].append(w)
        else:
            rows.append([w])
    return [sorted(r, key=lambda w: w["x0"]) for r in rows]


def _groups(row):
    """A row's words in column groups, split where the gap between words is wide."""
    groups = [[row[0]]]
    for w in row[1:]:
        if w["x0"] - groups[-1][-1]["x1"] > GROUP_GAP:
            groups.append([w])
        else:
            groups[-1].append(w)
    return [(" ".join(w["text"] for w in g), (g[0]["x0"] + g[-1]["x1"]) / 2) for g in groups]


def _label_blocks(page, rows):
    """Values beside a label, on its line and the lines just above and below it: the words
    between the label and the next "Xxx:" label to its right, up to a line that starts
    back in the label's column."""
    found = {}
    width = page.get("width") or 600
    for r, row in enumerate(rows):
        low = [w["text"].lower().rstrip(":") for w in row]
        for field, labels in LABEL_BLOCKS.items():
            for label in labels:
                n = len(label.split())
                for k in range(len(row) - n + 1):
                    if field in found or low[k:k + n] != label.split():
                        continue
                    x1, top = row[k + n - 1]["x1"], row[k]["top"]
                    right = next((w["x0"] for w in row[k + n:] if w["text"].endswith(":")), width)
                    lines = []
                    for other in rows[max(0, r - 2):r + 4]:
                        dy = other[0]["top"] - top
                        if dy < -12 or dy > 22:
                            continue
                        starts_left = any(w["x0"] < x1 - 5 for w in other)
                        if other is not row and starts_left:
                            if dy > 0:
                                break        # the next label's line
                            continue
                        words = [w["text"] for w in other if x1 + 2 < w["x0"] < right - 2]
                        if words:
                            lines.append(" ".join(words))
                    value = re.sub(r"\s+", " ", " ".join(lines)).strip(" ,;:-")
                    if re.search(r"[A-Za-z]{2}", value) and (field != "site_address" or ADDRESS.search(value)):
                        found[field] = value
    return found


def form_fields(pages):
    """{"customer": ..., "site_address": ...} read from an order form's heading rows, and
    the company a Flashit order is from (its first line)."""
    found = {}
    for page in pages:
        rows = _word_rows(page.get("words") or [])
        for r, row in enumerate(rows):
            headings = _groups(row)
            for field, names in FORM_HEADINGS.items():
                for k, (head, centre) in enumerate(headings):
                    if field in found or head not in names:
                        continue
                    # the first row under the heading that isn't more headings
                    for nxt in rows[r + 1:r + 4]:
                        if nxt[0]["top"] - row[0]["top"] > 40:
                            break
                        if all(HEADING_ROW.match(w["text"]) for w in nxt):
                            continue
                        values = _groups(nxt)
                        # the value nearest this heading, and nearer it than any other heading
                        text, at = min(values, key=lambda v: abs(v[1] - centre))
                        if min(range(len(headings)), key=lambda j: abs(headings[j][1] - at)) == k:
                            text = ACCOUNT_CODE.sub("", text) if field == "customer" else text
                            text = text.strip(" ,;-")
                            if re.search(r"[A-Za-z]{2}", text):
                                found[field] = text
                        break
        for field, value in _label_blocks(page, rows).items():
            found.setdefault(field, value)
    text = "\n".join(p.get("text") or "" for p in pages)
    if "customer" not in found and re.search(r"flashit\.app", text, re.I):
        first = next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
        if first and "no company" not in first.lower() and not re.search(r"@|\d{6,}", first):
            found["customer"] = first
    return found


# --------------------------------------------------------------------------
# Lines the general reader found
# --------------------------------------------------------------------------

def _improve(lines, idx):
    """Codes for the general reader's own lines when the line says what decides them: a
    flashing's girth, folds and colour, or a rainhead's or sump's size."""
    changed = False
    for ln in lines:
        text = " ".join(str(ln.get(k) or "") for k in ("description", "material", "colour"))
        if idx.cat.codes_in(ln.get("description")):
            continue  # a code written on the line is taken as it is
        if ln.get("girth_mm") and ln.get("folds"):
            try:
                g, f = int(float(ln["girth_mm"])), int(float(ln["folds"]))
            except (TypeError, ValueError):
                continue
            # a girth and folds make it a custom flashing whatever it's for: a box gutter
            # "600 Cut 4 bend" is FC600G4F, not a box gutter rainhead receiver
            codes, band, assumed = idx.flashing_codes(text, g, f)
            if codes:
                note = f"; {COLOUR_NOTE}" if assumed else ""
                ln.update(codes=codes, code_fill="low",
                          code_reason=f"Girth {g} in the {band} girth band, {f} folds{note}: check it")
                changed = True
            continue
        desc = str(ln.get("description") or "")
        if (ln.get("product") == "gutter" and not ln.get("girth_mm") and BOX_GUTTER.search(desc)
                and not NOT_BOX_GUTTER.search(desc)):
            # "Box Gutter (500Wx200D)", or "Box Gutter" with the size from the notes ("500x200")
            m = BOX_SIZE.search(desc)
            size = m.groups() if m else str(ln.get("box_size") or "").split("x")
            if len(size) == 2 and all(s.isdigit() for s in size):
                w, d = int(size[0]), int(size[1])
                g = w + 2 * d + BOX_GUTTER_EDGES
                try:
                    f = int(float(ln.get("folds"))) if ln.get("folds") else BOX_GUTTER_FOLDS
                except (TypeError, ValueError):
                    f = BOX_GUTTER_FOLDS
                codes, band, assumed = idx.flashing_codes(text, g, f)
                if codes:
                    where = "" if m else "the report's notes give the box gutter as "
                    in_band = f", in the {band} girth band" if band != g else ""
                    note = f"; {COLOUR_NOTE}" if assumed else ""
                    ln.update(girth_mm=g, folds=f, codes=codes, code_fill="low",
                              code_reason=f"No girth on the report: {where}{w}W x {d}D, so {w} + 2 x {d} + "
                                          f"{BOX_GUTTER_EDGES} for the edges = {g} girth{in_band}, {f} folds"
                                          f"{note}: check it")
                    changed = True
                    continue
        if ln.get("product") == "flashing" and not ln.get("girth_mm") and not ln.get("folds"):
            standard = next((s for s in STANDARD_FLASHINGS if s[0].search(str(ln.get("description") or ""))), None)
            if standard:
                _, name, g, f = standard
                codes, band, assumed = idx.flashing_codes(text, g, f)
                if codes:
                    note = f"; {COLOUR_NOTE}" if assumed else ""
                    ln.update(girth_mm=g, folds=f, codes=codes, code_fill="low",
                              code_reason=f"No girth or folds on the report: the standard {name}, {g} girth "
                                          f"{f} folds{note}: check it")
                    changed = True
                continue
        m = SIZE_TITLE.search(str(ln.get("description") or ""))
        if m and _product_of(m.group(1)) == "sump" and len(_dims(m.group(2))) == 2:
            # "Sump 300x300": no depth, so every height of the size band is offered
            prefix, _ = _material(text)
            b = idx.band(prefix + "SU", tuple(_dims(m.group(2))) + (0,), True)
            if b:
                codes = sorted((c for c in (f"{prefix}SU{b[0]}X{b[1]}X{h}" for h in range(100, 1300, 100))
                                if idx.cat.get(c)), key=lambda c: int(c.rsplit("X", 1)[1]))
                if codes:
                    ln.update(codes=codes, code_fill=None,
                              code_reason=f"The sump's depth isn't given: pick the height of the "
                                          f"<= {b[0]}x{b[1]} band")
                    changed = True
            continue
        if m:
            product = _product_of(m.group(1))
            size = _size_of(product, _dims(m.group(2)))
            if size:
                sized = _sized(idx, text, product, size, ln.get("quantity"), product.title())
                if sized.get("codes"):
                    ln.update(codes=sized["codes"], code_fill=sized["code_fill"], code_reason=sized["code_reason"])
                    changed = True
    return changed


def read_orders(pages, filename, catalogue, lines):
    """(lines, notes) for a document with one of the layouts above, or None to keep the
    general reader's lines. `lines` are those lines: given codes here where their wording
    decides one."""
    if catalogue is None or not catalogue.items:
        return None
    idx = _index(catalogue)
    for read in (lambda: _work_order(pages, idx), lambda: (_labels(pages, idx), []),
                 lambda: (_flashit_flashings(pages, idx), []), lambda: (_flashit_items(pages), []),
                 lambda: (_drawings(pages, filename, idx), [])):
        found, notes = read()
        if found:
            return found, notes
    if _improve(lines, idx):
        return lines, []
    return None
