"""
Reading a quote request or roof report on this computer, without any AI service.

The PDF's text is read with pdfplumber and the lines to quote are pulled out with rules:

- tables with a quantity column and a description column (order forms, quote requests),
  ruled or just lined up in columns; footer rows (GST, discount, balance) are skipped
- cutting lists ("Gutter  4/6500 2/5200  Total 36.4 m", "Ridge capping 3 @ 6.1m", or a
  heading with the cut lengths underneath, "12/5200" or "2 x 6.5m", even across a page
  break): one LM line per item, every cut length kept
- measured elements from a roof report summary ("Ridge: 18.4 m", "Hips  28.6 m")
- written lines with a quantity at the start or the end ("12 x Corrugated 6500mm",
  "30 lm 115 quad gutter", "Barge flashing 300 cut 3 bend - 24 LM", "Downpipes x 6",
  "Roofing screws - 1,500", "Downpipe 100x75 qty: 4")

Each line's material, colour, profile, thickness, girth, folds and length are read from
its wording. Details a document gives once ("Gutter: Colorbond Quad 115 Colour: NIGHTSKY",
"Roof: Klip-Lok 0.48 Surfmist") are passed to the lines they belong to, and accessories
take them from their item: stop ends, corners, brackets, spring clips and over straps
from the gutter, fascia corners from the fascia, barge and other flashing accessories
from the flashings, roofing screws from the roof sheets. A roof area goes into the notes
unless it is all there is to quote, and a report's summary figures are dropped when its
cutting list covers the same items.

The result has the shape the rest of the app uses:
{"customer", "site_address", "reference", "notes", "lines": [...]}.

Photos and scanned PDFs have no text in them and can't be read this way.
"""

import io
import logging
import re

from .matching import tokens

try:
    import pdfplumber
except ImportError:  # the message below says what to install
    pdfplumber = None

# "Could not get FontBBox from font descriptor" for every page of some estimation
# reports: the text still reads fine, so it's only noise in the backend window
logging.getLogger("pdfminer").setLevel(logging.ERROR)


class UnreadableDocument(Exception):
    """Nothing on this computer can read it: a photo, a scan, a locked or broken PDF."""


PHOTO_MSG = ("Only PDFs can be read on this computer; photos need text recognition (OCR), "
             "which isn't set up. Save the document as a PDF, or type the lines in with 'Add a line'.")
SCAN_MSG = ("This PDF has no text in it: it is a scan or a photo saved as a PDF, and those need "
            "text recognition (OCR), which isn't set up. Use the original PDF (as emailed or "
            "exported from the roof report software), or type the lines in.")
PASSWORD_MSG = "This PDF is password protected. Save or print it without the password, then drop it in."

# --------------------------------------------------------------------------
# Words and numbers
# --------------------------------------------------------------------------

NUM = r"\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?"
# "no.s" and "no's" as well as "no." and "nos" ("Pops  6 No.s" on some roof reports)
UNIT_WORD = (r"m2|m²|sq\.?\s?m|sqm|l/m|lm|lin\.?\s?m|mtrs?|metres?|meters?|m|no(?:\.?'?s)?\.?|ea|each|pcs?"
             r"|pieces?|off|sheets?|shts?|lengths?|lgths?|rolls?|box(?:es)?|packs?|pkts?|bags?")
UNIT_END = r"(?![a-z0-9²])"


def _unit(word):
    """A unit as written ("mtrs", "no.", "sheets") -> LM, EA, SHT, M2, ROLL, BOX or PACK."""
    w = re.sub(r"[\s.']", "", str(word or "").lower())
    if not w:
        return ""
    if w in ("m2", "m²", "sqm") or w.startswith("sq"):
        return "M2"
    if w in ("l/m", "lm", "linm", "m", "mtr", "mtrs", "metre", "metres", "meter", "meters"):
        return "LM"
    if w in ("no", "nos", "ea", "each", "pc", "pcs", "piece", "pieces", "off", "x", "×"):
        return "EA"
    if w.startswith(("sheet", "sht", "length", "lgth")):
        return "SHT"
    if w.startswith("roll"):
        return "ROLL"
    if w.startswith(("box", "bx")):
        return "BOX"
    if w.startswith(("pack", "pkt", "pk", "bag")):
        return "PACK"
    return ""


def _number(text):
    m = re.search(NUM, str(text or ""))
    if not m:
        return None
    return _tidy(float(m.group().replace(",", "")))


def _tidy(x):
    if x is None:
        return None
    x = round(float(x), 3)
    return int(x) if x == int(x) else x


def _mm(text):
    """A cut length: "5500" is millimetres, "0.700", "6.5" or a bare "6" is metres.
    CUT_TOKEN only matches a bare length as three to five digits (millimetres) or as one
    or two digits in front of "m" ("3 @ 6 m"), so under 100 is always metres."""
    value = float(text)
    return int(round(value * 1000)) if "." in text or value < 100 else int(value)


def _x_mm(text):
    """The length in "2 x 6.5m" / "2 x 6500mm"."""
    value = float(re.search(r"\d+(?:\.\d+)?", text).group())
    return int(value) if "mm" in text.lower() else int(round(value * 1000))


# --------------------------------------------------------------------------
# What a line is: material, colour, profile, sizes, kind of product
# --------------------------------------------------------------------------

MATERIALS = [
    (r"colou?rbond|colorond|\bc\s?/?\s?b\b", "Colorbond"),
    (r"zincalume|zinc\s*alume|\bzinc\b|\bz\s?/\s?a\b|\bza\b", "Zincalume"),
    (r"galvani[sz]ed|\bgalv\b|\bgal\b|\bglav\b", "Galvanised"),
    (r"alumin(?:i)?um|\bali\b|\balu\b", "Aluminium"),
    (r"\bcopper\b", "Copper"),
    (r"stainless", "Stainless steel"),
]

# Colorbond colours, current and older ones still asked for.
COLOURS = [
    "Surfmist", "Evening Haze", "Shale Grey", "Dune", "Paperbark", "Classic Cream", "Southerly",
    "Windspray", "Blue Gum", "Wallaby", "Gully", "Jasper", "Basalt", "Woodland Grey", "Ironstone",
    "Terrain", "Manor Red", "Mangrove", "Pale Eucalypt", "Cottage Green", "Deep Ocean", "Monument",
    "Night Sky", "Dover White", "Sand Bank", "Wilderness", "Headland", "Riversand", "Merino",
    "Beige", "Hawthorn Green", "Loft", "Ghost", "Wheatfield", "Surf Mist", "Bushland", "Plantation",
]
_COLOUR_RX = [
    (re.compile(r"\b" + r"\s*".join(map(re.escape, c.lower().split())) + r"\b"),
     {"Surf Mist": "Surfmist", "Sand Bank": "Sandbank", "Blue Gum": "Bluegum"}.get(c, c))
    for c in sorted(COLOURS, key=len, reverse=True)
]

PROFILES = [
    (r"custom\s*orb|corrugated|corodek|\bcorro\b", "Corrugated"),
    (r"trim\s*-?\s*dek|trimdek|\b5\s*-?\s*rib\b", "Trimdek"),
    # Klip-Lok, Kliplok, Clip Lock, Clip-Lok, Cliplok
    (r"klip\s*-?\s*lok|clip\s*-?\s*lo(?:c?k)", "Klip-Lok"),
    (r"spandek", "Spandek"),
    (r"longline", "Longline"),
    (r"\bquad\b", "Quad"),
    (r"half\s*round", "Half Round"),
    (r"square\s*-?\s*line|squareline", "Square Line"),
    (r"\bogee\b", "Ogee"),
]

# Kinds of product, most specific first. The kind groups a line with the item whose
# details it takes (see _family).
PRODUCTS = [
    ("stop end", r"stop\s*-?\s*ends?"),
    ("spring clip", r"spring\s*clips?"),
    # "Klip-Lok Clips  1361 Nos" are the clips the sheets are fixed with, not Klip-Lok sheets
    ("roof clip", r"(?:klip|clip)\s*-?\s*lo(?:c?k)\s*clips?\b"),
    ("over strap", r"over\s*straps?"),
    ("bracket", r"brackets?"),
    ("corner", r"corners?|\bangles?\b"),
    # "Battens Zips" are the batten screws, not battens
    ("screw", r"screws?|\bteks?\b|\bzips?\b"),
    ("rivet", r"rivets?"),
    ("sisalation", r"sisalation|sisolation|sarking|anticon|\bfoil\b|insulation\s*blanket"),
    ("batten", r"battens?"),
    ("rainhead", r"rain\s*heads?"),
    ("sump", r"\bsumps?\b"),
    ("pop", r"\bpops?\b|outlets?|nozzles?"),
    ("whirlybird", r"whirly\s*-?\s*birds?|roof\s*vents?|ventilators?"),
    ("downpipe", r"down\s*pipes?|\bdps?\b"),
    ("gutter", r"gutter(?:s|ing)?|\beaves\b"),
    ("fascia", r"fascias?"),
    ("hip", r"\bhips?\b"),
    ("ridge", r"\bridges?\b|roll\s*top"),
    ("valley", r"valleys?"),
    ("barge", r"\bbarges?\b|\brakes?\b|\bverges?\b"),
    ("flashing", r"flashings?|\baprons?\b|cappings?|parapet|soakers?|\bcaps?\b"),
    # "MET-LOK .42 CB" is what Metfold's roof reports call the Klip-Lok sheet in the cutting list
    ("roof sheet", r"roof(?:ing)?\s*sheets?|\bsheets?\b|sheeting|corrugated|custom\s*orb|mini\s*orb|corodek"
                   r"|trim\s*-?\s*dek|\b5\s*-?\s*rib\b|klip\s*-?\s*lok|clip\s*-?\s*lo(?:c?k)|met\s*-?\s*lok|spandek"
                   r"|longline|metrib"),
]
_PRODUCT_RX = [(name, re.compile(rx, re.I)) for name, rx in PRODUCTS]
COUNTED = {"stop end", "spring clip", "roof clip", "over strap", "bracket", "corner", "screw", "rivet",
           "rainhead", "sump", "pop", "whirlybird"}
# Sold by the piece in a stock length: "6 x downpipe 3.0m" is six downpipes, not 18 m.
PIECE_FAMILIES = {"downpipe", "batten"}


def _product(text):
    for name, rx in _PRODUCT_RX:
        if rx.search(text):
            return name
    return ""


def _family(product, text):
    """The item a line belongs to, for passing details on: a stop end belongs to the
    gutter, a barge to the flashings, a roofing screw to the roof sheets."""
    low = str(text or "").lower()
    if product in ("stop end", "spring clip", "over strap", "bracket"):
        return "gutter"
    if product == "corner":
        return "fascia" if "fascia" in low else "gutter"
    if product == "screw":
        return "batten" if "batten" in low else "roof sheet"
    if product in ("hip", "ridge", "valley", "barge", "flashing"):
        return "flashing"
    if product in ("rainhead", "sump", "pop"):
        return "downpipe"
    return product


# What an accessory takes from its item. The items themselves take everything the
# document says about their kind.
INHERIT = {
    "gutter": ("colour", "material", "profile"),
    "fascia": ("colour", "material"),
    "flashing": ("colour", "material", "thickness"),
    "roof sheet": ("colour",),
}
MAIN_FIELDS = ("colour", "material", "thickness", "profile")
# A colour or material given for the whole document ("Colour: Monument") fills these.
# A whirlybird is Colorbond in the roof's colour (VESP30DW for a Dover White roof).
GLOBAL_FAMILIES = {"gutter", "fascia", "flashing", "roof sheet", "downpipe", "whirlybird"}
# A downpipe size a report gives once ("Downpipes: Considered 100x50mm Downpipes") is
# passed to these: a 100x50 downpipe takes a 100x50 pop, not a 100 round one.
SIZED = {"downpipe", "pop"}
# "100x50mm", "100 x 75" (not "40mm X 7.5M", a batten and its stock length)
SIZE = re.compile(r"(?<![\d.])(\d{2,3})\s*(?:mm)?\s*[x×]\s*(\d{2,3})(?![\d.])\s*(?:mm)?", re.I)
# a round downpipe: "90mm Round", "90 DIA", "Ø90"
ROUND_SIZE = re.compile(r"(?<![\d.])(\d{2,3})\s*(?:mm)?\s*(?:dia(?:meter)?\b\.?|ø|round\b)|(?:ø|\bdia\b\.?)\s*(\d{2,3})(?![\d.])",
                        re.I)
# A box gutter's width and depth: "(500Wx200D)", "(300Wx100)MM", "600wide x 300deep". A
# report may give it once in its notes ("Box Gutter: Box Gutter (500Wx200D) as per Roof
# Plan") and call the item just "Box Gutter" on the cutting list; orders._improve works
# the girth out from it.
BOX_GUTTER = re.compile(r"\bbox\s*-?\s*gutters?\b", re.I)
BOX_SIZE = re.compile(r"(?<![\d.])(\d{2,4})\s*(?:mm\s*)?(?:w|wide)\s*[x×]\s*(\d{2,4})(?![\d.])", re.I)


def _no_other_number(text):
    """Is a size all the numbers there are? "Considered 100x50mm Downpipes" yes,
    "100x75 x 6" no (a count as well)."""
    return not re.search(r"\d", ROUND_SIZE.sub(" ", SIZE.sub(" ", text)))


def describe(text):
    """Material, colour, profile, thickness, girth, folds, length and kind of product
    written in `text`. "TBA" counts as not given."""
    low = " " + str(text or "").lower().replace("tba", " ") + " "
    out = {}
    for rx, name in MATERIALS:
        if re.search(rx, low):
            out["material"] = name
            break
    for rx, name in _COLOUR_RX:
        if rx.search(low):
            out["colour"] = name
            break
    for rx, name in PROFILES:
        if re.search(rx, low):
            out["profile"] = name
            break
    m = re.search(r"(?<![\d.])0?\.(\d{2,3})\s*(?:mm|bmt)?(?![\d.])(?!\s*(?:m|mtrs?|metres?)\b)", low)
    if m:
        out["thickness"] = "0." + m.group(1)
    m = (re.search(r"\b(\d{2,4})\s*(?:mm)?\s*(?:girth|cut)\b(?!\s*(?:list|lengths?))", low)
         or re.search(r"\bgirth\s*(?:of\s*)?[:\-]?\s*(\d{2,4})", low))
    if m:
        out["girth_mm"] = int(m.group(1))
    m = re.search(r"\b(\d{1,2})\s*-?\s*(?:folds?|bends?)\b", low) or re.search(r"\s(\d{1,2})f\b", low)
    if m and 0 < int(m.group(1)) <= 12:
        out["folds"] = int(m.group(1))
    lengths = [int(mm) for mm in re.findall(r"(?<![\d.x/])(\d{4,5})\s*mm\b", low)]
    lengths += [int(round(float(v) * 1000)) for v in
                re.findall(r"(?<![\d./])(\d{1,2}(?:\.\d{1,3})?)\s*(?:m|mtrs?|metres?|meters?)(?![a-z0-9²])", low)
                if 1 <= float(v) <= 20]
    m = re.search(r"\b(?:l\s*=|length\s*[:=]?)\s*(\d{3,5})\b|\b(\d{3,5})\s*(?:mm\s*)?long\b", low)
    if m:
        lengths.append(int(m.group(1) or m.group(2)))
    if lengths:
        out["length_mm"] = max(lengths)
    m = SIZE.search(low)
    if m:
        out["size"] = f"{m.group(1)}x{m.group(2)}"
    else:
        m = ROUND_SIZE.search(low)
        if m:
            out["size"] = f"{m.group(1) or m.group(2)} round"
    product = _product(low)
    if product:
        out["product"] = product
    return out


# --------------------------------------------------------------------------
# Line shapes
# --------------------------------------------------------------------------

DATE = re.compile(r"\b\d{1,2}\s*[/.\-]\s*\d{1,2}\s*[/.\-]\s*\d{2,4}\b"
                  r"|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{2,4}\b",
                  re.I)
MONEY = re.compile(r"-?\$\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*\.\d{2}\s*(?:aud|inc|ex)\b", re.I)
NOISE = re.compile(r"\babn\b|\bacn\b|\S+@\S+\.\w|www\.|https?://|\bphone\b|\bph\b|\bmob(?:ile)?\b|\btel\b"
                   r"|\bfax\b|\bemail\b|\bpage\s+\d+(?:\s*of\s*\d+)?|\bsub\s*-?\s*total\b|\bgst\b"
                   r"|\btax\s+invoice\b|\bbsb\b|\bbank\b|\bterms\b|\bsubject\b|\bregards\b|\bthanks?\b"
                   r"|\bthank you\b", re.I)
PHONE = re.compile(r"(?:\+?61\s?|\b0)[2-478](?:[\s-]?\d){8}\b")
STREET = re.compile(r"\b\d+[a-z]?\s+[A-Za-z][A-Za-z' ]*\b(?:st|street|rd|road|ave|avenue|crt|court|ct|dr|drive"
                    r"|pl|place|lane|ln|way|cres|crescent|cr|blvd|boulevard|hwy|highway|pde|parade|tce"
                    r"|terrace|cl|close|gr|grove|sq|square)\b", re.I)
NOTE_WORDS = re.compile(r"^(?:notes?\b|n\.?\s?b\.?\s|please\s+(?:note|call|ring|phone|contact)\b|comments?\b"
                        r"|special\s+instructions?\b|instructions?\b|delivery\b|deliver\b|pitch\b|roof\s+pitch\b"
                        r"|colou?rs?\s+(?:tba|to\s+be\s+(?:confirmed|advised))|call\s+\w+\s+(?:on|before)\b"
                        r"|site\s+contact\b|gate\s+code\b|access\b)", re.I)
# Rows under a price table that are not items
FOOTER = re.compile(r"^\s*(?:sub\s*-?\s*total|total|gst|balance|amount\s+(?:due|payable)|less\b|discount"
                    r"|deposit|freight|delivery\s+(?:fee|charge)|crane)\b", re.I)
# Headings that don't name a cut list's item and don't start a new one
NOT_A_LABEL = re.compile(r"cutting\s*list|cut\s*list|continued|cont'?d|summary|schedule|page\b|materials?\s*list",
                         re.I)
# Headings of roof report pages that are pictures (the roof plan, flashing and sheet cutting
# drawings). Their labels ("90 DIA POP.", "R 1/8100") repeat the summary and cutting list.
DRAWING_PAGE = re.compile(r"^(?:roof\s*image|flashing\s*drawing|block\s*cutting\s*drawing|plan\s*report)\b", re.I)

# "44/5500", "2@0.700", "3 @ 6.1m"
CUT_TOKEN = re.compile(r"(?<![\d/.])(\d{1,4})\s*(?:/|@)\s*(\d{3,5}|\d{1,2}\.\d{1,3}|\d{1,2}(?=\s*m\b))"
                       r"(?:\s*(?:mm|m)\b)?(?![\d/])")
# "2 x 6.5m", "3 x 4200mm" on a line of their own, under a heading
X_CUT = re.compile(r"(?<![\d.x])(\d{1,4})\s*[x×]\s*(\d{1,2}(?:\.\d{1,3})?\s*(?:m|mtrs?|metres?)|\d{3,5}\s*mm)"
                   r"(?![a-z0-9])", re.I)
X_ONLY = re.compile(r"^(?:\s*\d{1,4}\s*[x×]\s*(?:\d{1,2}(?:\.\d{1,3})?\s*(?:m|mtrs?|metres?)|\d{3,5}\s*mm)\s*[,;]?)+\s*$",
                    re.I)
TOTAL_LINE = re.compile(rf"^(?:total|tot\.?)\b[^0-9]*?({NUM})\s*(?:lm|l/m|m|mtrs?|metres?)?\b", re.I)
# "Total 110.00" with nothing after it is the price of the job, not the metres in a cut
# list; a metres total is written "265.4", "46.7 m" or with a dollar sign MONEY takes out.
_MONEY_END = re.compile(r"\d[\d,]*\.\d{2}\s*$")


def _cut_row(text):
    """The row under a cutting list's item: its cut lengths ("10/6200, 14/5870,",
    "10/7700(600wx150d),") and the metres they add up to if printed ("324.04m").
    ([], None) when the row says anything more."""
    found = list(CUT_TOKEN.finditer(text))
    rest = re.sub(r"\([^)]*\)", " ", CUT_TOKEN.sub(" ", text))
    m = re.search(rf"({NUM})\s*(?:lm|l/m|m|mtrs?)\.?\s*$", rest, re.I)
    total = _number(m.group(1)) if m else None
    if m:
        rest = rest[:m.start()]
    if not found or re.sub(r"[\s,.;]", "", rest):
        return [], None
    cuts = [(int(c.group(1)), _mm(c.group(2))) for c in found]
    return [(n, mm) for n, mm in cuts if n > 0 and mm >= 100], total


def _covered(line, covered):
    """Is a summary figure ("Gutter  73.40 m") the metres of an item on the cutting list?"""
    try:
        qty = float(line["quantity"])
    except (TypeError, ValueError):
        return False
    totals = covered.get(line["_family"] or line["product"], []) + covered.get(("all", line["product"]), [])
    return any(abs(qty - t) <= max(0.05, t * 0.01) for t in totals)


# sizes and fold talk, which a summary and its cutting list word differently
_SIZE_WORDS = {"wide", "deep", "high", "long", "mm", "x", "girth", "cut", "bend", "bends", "fold", "folds", "tba"}


def _plain_words(text):
    return {w for w in re.findall(r"[a-z]+", str(text or "").lower()) if w not in _SIZE_WORDS}


def _part_covered(line, parts):
    """Is a summary figure one part of an item on the cutting list? A report sums a box
    gutter by size ("Box Gutter 600wide x 300deep  12.00 m", "300wide x 150deep  2.60 m")
    and cuts it as one ("Box gutter 600 Cut 4 bend - 2/6000, 1/2600"). Only when the
    summary names nothing the cut list doesn't: a "Box Gutter Board" is its own item."""
    try:
        qty = float(line["quantity"])
    except (TypeError, ValueError):
        return False
    family, words = line["_family"] or line["product"], _plain_words(line["description"])
    return any(fam == family and words and words <= label and any(abs(qty - g) <= max(0.05, g * 0.01) for g in groups)
               for fam, label, groups in parts)
COUNT_WORDS = re.compile(r"\b(?:sheets?|pieces|pcs|lengths?|no\.?|qty|items?)\b", re.I)
LABELLED = re.compile(r"^([A-Za-z][A-Za-z0-9 /&().'+-]{0,48}?)\s*[:=]\s*(.+)$")
MEASURE = re.compile(rf"^({NUM})\s*({UNIT_WORD}){UNIT_END}\.?\s*(.*)$", re.I)
QTY_LABEL = re.compile(rf"^(?P<d>.*?[A-Za-z].*?)\s*[-,]?\s*(?:qty|quantity|qnty)\.?\s*[:=]?\s*(?P<q>{NUM})"
                       rf"\s*(?:(?P<u>{UNIT_WORD}){UNIT_END}\.?)?\s*$", re.I)

STRONG_LEADING = re.compile(
    rf"^(?:qty\.?\s*:?\s*)?(?P<q>{NUM})\s*(?P<u>x|×|{UNIT_WORD}){UNIT_END}\.?\s*(?:x|×|of)?\s*[-–:]?\s*"
    rf"(?P<d>(?=.*[A-Za-z])[A-Za-z0-9(].*)$", re.I)
TRAILING = re.compile(
    rf"^(?P<d>.*?[A-Za-z].*?)\s*(?:[-–:=@(]|qty\.?:?|x|×)?\s*(?P<q>{NUM})\s*(?P<u>{UNIT_WORD}){UNIT_END}\.?\)?\s*$",
    re.I)
TRAILING_TIMES = re.compile(r"^(?P<d>.*[A-Za-z%)\]])\s*(?:x|×|qty\.?:?|-|–)\s*(?P<q>\d{1,3}(?:,\d{3})+|\d{1,5})"
                            r"\s*(?:off|pcs?|no\.?|nos)?\.?$", re.I)
TRAILING_BARE = re.compile(r"^(?P<d>[A-Za-z].*[A-Za-z)])\s+(?P<q>\d{1,3}(?:,\d{3})+|\d{1,5})$")
WEAK_LEADING = re.compile(r"^(?P<q>\d{1,3}(?:,\d{3})+|\d{1,5})\s+(?![x×]\s*\d)(?P<d>[A-Za-z].*)$")


def _clean(text):
    text = DATE.sub(" ", text)
    text = MONEY.sub(" ", text)
    text = re.sub(r"^[-–—•·*>]+\s+", "", text.strip())            # bullets
    text = re.sub(r"^\(?\d{1,2}[.)]\s+(?=\S)", "", text)            # "1. ", "2) " numbering
    return re.sub(r"\s+", " ", text).strip(" \t|•·*")


def _layout_cells(line):
    """Pieces of a lined-up text line separated by 2+ spaces, with their columns."""
    return [(m.start(), m.end(), m.group()) for m in re.finditer(r"\S+(?:\s\S+)*", line)]


def _layout_words(line):
    return [(m.start(), m.end(), m.group()) for m in re.finditer(r"\S+", line)]


# "73.40 m", "6.00 EA", "2200 Nos" at the end of a cell
_FIGURE_END = re.compile(rf"(?:{NUM})\s*(?:{UNIT_WORD}){UNIT_END}\.?$", re.I)


def _column_pairs(cells):
    """The "item figure" pieces of a summary printed in two columns ("Gutter  73.40 m
    Stop End Left  6.00 EA"), or [] when the row isn't one: every piece must start with
    a word and end with a figure and its unit."""
    pieces, cur = [], []
    for _, _, cell in cells:
        cur.append(cell)
        if _FIGURE_END.search(cell):
            pieces.append(" ".join(cur))
            cur = []
    if cur or len(pieces) < 2 or not all(re.match(r"[A-Za-z]", p) for p in pieces):
        return []
    return pieces


# A figure alone in a summary table's cell: "73.40 m", "6.00 EA", "2200 Nos", "105 Qty"
_FIGURE = re.compile(rf"^({NUM})\s*({UNIT_WORD}|qty){UNIT_END}\.?$", re.I)


def _summary_pairs(rows):
    """A roof report's summary table ("Gutter | 73.40 m | Stop End Left | 6.00 EA") as
    "item figure" pieces, or [] when the table isn't one. A cell repeated across merged
    columns counts once; a label with no figure after it (the roof pitch) is left out.
    A label too long for its cell can wrap onto a row of its own ("Standard Rafter" then
    "Brackets", with "128 Nos" drawn down beside both): words alone in a row, each under
    a label of the row above whose figure's cell reaches down into this row (None, from
    _table_rows), are the end of that label. A label with an empty figure cell of its
    own is another item, and is left out like the pitch."""
    pieces, seen, above = [], 0, {}   # above: label column -> (piece, figure column)
    for row in rows:
        cells = []
        for i, c in enumerate(row):
            if c and (not cells or cells[-1][1] != c):
                cells.append((i, c))
        if cells and all(i in above and not _FIGURE.match(c) and above[i][1] < len(row) and row[above[i][1]] is None
                         for i, c in cells):
            for i, c in cells:
                pieces[above[i][0]][0] += f" {c}"
            continue
        seen += len(cells)
        label, at, above = "", None, {}
        for i, c in cells:
            m = _FIGURE.match(c)
            if not m:
                label, at = c, i
                continue
            if re.search(r"[A-Za-z]{2}", label):
                unit = "EA" if m.group(2).lower() == "qty" else m.group(2)
                above[at] = (len(pieces), i)
                pieces.append([label, f"{m.group(1)} {unit}"])
            label = ""
    pieces = [f"{label} {figure}" for label, figure in pieces]
    return pieces if len(pieces) >= 3 and 2 * len(pieces) >= 0.6 * seen else []


# --------------------------------------------------------------------------
# Tables: which column is which
# --------------------------------------------------------------------------

COLUMN_ROLES = [
    ("code", r"(?:item\s*|product\s*|stock\s*)?code|part\s*(?:no\.?|number|#)|sku|inventory\s*id"),
    ("qty", r"qty|qnty|quantity|quan\.?|pcs|pieces|no\.?\s*(?:of\s*)?(?:pieces|pcs|lengths|sheets)|count"),
    ("unit", r"units?|uom|u/m|unit\s*of\s*measure"),
    ("length", r"(?:cut\s*)?(?:length|len|lgth)s?"),
    ("girth", r"girth|cut|width"),
    ("folds", r"folds?|bends?"),
    ("colour", r"colou?rs?|finish"),
    ("thickness", r"thickness|bmt|gauge"),
    ("profile", r"profile"),
    ("cuts", r"cut\s*list|cutting\s*list|cuts|lengths\s*required"),
    ("total", r"total\s*(?:lm|m|length|metres|meters)?|lm|lin\.?\s*m|lineal\s*(?:m|metres)|metres|meters"),
    ("desc", r"description|desc\.?|items?(?:\s*description)?|products?(?:\s*description)?|details|particulars"
             r"|component|material\s*description"),
    ("material", r"material"),
]
_ROLE_RX = [(role, re.compile(rf"^(?:{rx})(?:\s*\((?P<unit>[^)]*)\))?\s*:?$", re.I)) for role, rx in COLUMN_ROLES]
_IGNORE_COLUMN = re.compile(r"price|amount|rate|cost|\$|gst|ext\b|subtotal|^#$|^item\s*no|^line$|^no\.?$", re.I)


def _role(header):
    h = re.sub(r"\s+", " ", str(header or "")).strip()
    if not h or _IGNORE_COLUMN.search(h):
        return None, ""
    for role, rx in _ROLE_RX:
        m = rx.match(h)
        if m:
            return role, (m.group("unit") or "")
    return None, ""


def _header_roles(cells):
    """Roles for a row of header cells, or None if it isn't an item table's header."""
    roles = [_role(c) for c in cells]
    names = [r for r, _ in roles if r]
    has_what = any(r in names for r in ("desc", "code", "material"))
    has_how_many = any(r in names for r in ("qty", "total", "cuts"))
    if len(names) >= 2 and has_what and has_how_many:
        return roles
    return None


def _clean_cell(c):
    return re.sub(r"\s+", " ", str(c or "")).strip()


# --------------------------------------------------------------------------
# The document
# --------------------------------------------------------------------------

FIELD_LABELS = {
    # "Report For Company:  SKY VIEW ROOFING" on the estimation reports
    "customer": [r"customer\s*name", r"client\s*name", r"report\s*for\s*company", r"report\s*for",
                 r"prepared\s*for", r"customer", r"client", r"company(?:\s*name)?",
                 r"builder", r"bill\s*to", r"account\s*name", r"attention", r"attn", r"from"],
    "site_address": [r"site\s*address", r"job\s*address", r"project\s*address", r"property\s*address",
                     r"delivery\s*address", r"deliver\s*to", r"job\s*site", r"site", r"address"],
    "reference": [r"(?:our\s+|your\s+)?p\.?\s?o\.?(?:\s*(?:number|no\.?|#))?",
                  r"(?:our\s+|your\s+)?purchase\s*order(?:\s*(?:number|no\.?|#))?",
                  r"(?:our\s+|your\s+)?order\s*(?:number|no\.?|#)", r"job\s*(?:number|no\.?|#|ref)",
                  r"quote\s*(?:number|no\.?|#|ref)", r"(?:our\s+|your\s+)?ref(?:erence)?(?:\s*(?:number|no\.?|#))?",
                  r"job"],
}
_FIELD_RX = {f: [re.compile(rf"^(?:{lab})\s*(?:[:#]|\s-\s)\s*(?P<v>.+)$", re.I) for lab in labs]
             for f, labs in FIELD_LABELS.items()}
_FIELD_ONLY = {f: [re.compile(rf"^(?:{lab})\s*:$", re.I) for lab in labs] for f, labs in FIELD_LABELS.items()}
# Labels written with no colon at all ("Site Address 9 KINGSTON BOULEVARD", "Delivery Address
# 78 Verday Boulevard, Tarneit"): only these, and only with an address after them
_BARE_LABELS = {"site_address": [r"site\s*address", r"job\s*address", r"project\s*address", r"property\s*address",
                                 r"delivery\s*address"]}
_FIELD_BARE = {f: [(FIELD_LABELS[f].index(lab), re.compile(rf"^(?:{lab})\s+(?P<v>.+)$", re.I)) for lab in labs]
               for f, labs in _BARE_LABELS.items()}
_ADDRESS_START = re.compile(r"^(?:lot|unit|shop|factory|level)\b|^\d", re.I)
# the next label on the same line ends a value ("JMP Roofing & Plumbing Pty Ltd SO NUMBER",
# "21 DARRYN STREET, SUNBURY, VIC, 3429 DELIVERY TIME")
_NEXT_LABEL = re.compile(r"\s+(?:(?:SO|PO|QT|JOB)\s*(?:NUMBER|NO\.?|#)|DELIVERY\s+(?:DATE|TIME)|DISPATCH\b"
                         r"|(?:Ph|Phone|Mob|Mobile|Tel|E-?mail|Date|Contact|Account)\s*:)", re.I)
# the suburb on the line under a site address ("HOPPERS CROSSING", "Tarneit VIC 3029")
_SUBURB = re.compile(r"^[A-Za-z][A-Za-z' .-]{2,40}?(?:,?\s+(?:VIC|NSW|QLD|SA|WA|TAS|NT|ACT))?(?:,?\s+\d{4})?$")

# A value that is only another label ("Customer:  Email:") is not a value.
_JUST_A_LABEL = re.compile(r"^(?:e-?mail(?:\s*address)?|phone|ph|mobile|mob|tel|fax|date|address|abn|acn|name"
                           r"|attention|attn|contact(?:\s*name)?|details|site|job|ref(?:erence)?|p\.?\s?o\.?"
                           r"|order|quote|company|customer|client|n/?a|tba|none)\b\s*:?$", re.I)


def _field_value(field, value):
    v = re.sub(r"<[^>]*>|\S+@\S+", " ", value)
    v = _NEXT_LABEL.split(re.sub(r"\s+", " ", v), 1)[0].strip(" ,;:-")
    if not v or len(v) > 120 or _JUST_A_LABEL.match(v):
        return ""
    if field == "reference":
        m = re.match(r"[A-Za-z0-9][\w\-/.]*", v)
        return m.group() if m and re.search(r"\d", m.group()) else ""
    if field == "customer":
        return v[:80] if re.search(r"[A-Za-z]{2}", v) and not STREET.search(v) else ""
    return v if re.search(r"[A-Za-z]{2}", v) else ""


class _Doc:
    def __init__(self, catalogue=None):
        self.catalogue = catalogue
        self.found = {f: [] for f in FIELD_LABELS}   # (priority, order, value)
        self.notes, self.items, self.areas = [], [], []
        self.spec = {}
        self.pending_label = ""   # a heading naming the cut list below it
        self.section = ""         # a heading that doesn't ("Front elevation")
        self.open_cut = None      # the cut list more cut lengths belong to
        self.carry = False        # at the top of a new page: a cut list may continue
        self.drawing = False      # the rest of this page is a drawing, not lines to quote
        self.table_line = None    # the last item read from a table, for the cut lengths under it
        self.address_read = False  # the line before was a site address: its suburb may follow
        self.address_more = None   # (priority, text so far, lines left) of an address not finished yet
        self.order = 0

    def new_page(self):
        self.carry = self.open_cut is not None
        self.drawing = False
        self.address_more = None

    # -- header fields ------------------------------------------------------
    def _fields(self, cells):
        texts = [c[2] for c in cells]
        hit = False
        self.address_read = False
        for i, cell in enumerate(texts):
            for field, patterns in _FIELD_RX.items():
                for prio, rx in enumerate(patterns):
                    m = rx.match(cell)
                    value = m.group("v") if m else None
                    if value is None and i + 1 < len(texts) and _FIELD_ONLY[field][prio].match(cell):
                        value = texts[i + 1]
                    if value is None:
                        continue
                    v = _field_value(field, value)
                    if v:
                        self.order += 1
                        self.found[field].append((prio, self.order, v))
                        self.address_read = field == "site_address"
                        hit = True
                    break
            for field, patterns in _FIELD_BARE.items():
                for prio, rx in patterns:
                    m = rx.match(cell)
                    v = _field_value(field, m.group("v")) if m else ""
                    if v and (STREET.search(v) or _ADDRESS_START.match(v)):
                        self.order += 1
                        self.found[field].append((prio, self.order, v))
                        self.address_read = field == "site_address"
                        hit = True
                        break
                    if v and i == 0 and len(texts) == 1 and not hit:
                        # "Site Address BACCHUS MARSH GRAMMAR": a place first, its street and
                        # suburb on the lines under it (_address_more)
                        self.address_more = (prio, v, 3)
                        hit = True
                        break
        return hit

    def _address_more(self, text):
        """The lines under a site address that started with a place name: "WOODLEA CAMPUS
        111 FRONTIER", "AVENUE, AINTREE 3336 (North wing)". Taken until the address has
        its street or postcode, for three lines at most; a line that looks like anything
        else ends it and is read as usual."""
        if not self.address_more:
            return False
        prio, value, left = self.address_more
        self.address_more = None
        if ":" in text or len(text) > 60 or _product(text) or NOISE.search(text) or PHONE.search(text):
            return False
        value = f"{value} {text}"
        postcode = re.search(r"\b\d{4}\b", text)
        if postcode or STREET.search(value):
            self.order += 1
            self.found["site_address"].append((prio, self.order, value))
            # a street with no suburb yet: the suburb may be on the next line (_suburb)
            self.address_read = not postcode
            return True
        if left > 1:
            self.address_more = (prio, value, left - 1)
            return True
        return False

    def _suburb(self, cells, text):
        """The suburb on the line under a site address is part of it: "9 KINGSTON
        BOULEVARD" then "HOPPERS CROSSING"."""
        if not self.address_read or len(cells) != 1 or not _SUBURB.match(text) or _product(text):
            return False
        entries = self.found["site_address"]
        last = max(range(len(entries)), key=lambda k: entries[k][1])
        prio, order, v = entries[last]
        entries[last] = (prio, order, f"{v}, {text}")
        self.address_read = False
        return True

    # -- lines --------------------------------------------------------------
    def _known(self, text):
        """Does the text name something this business sells? Keeps addresses, names
        and chatter off the quote."""
        if _product(text):
            return True
        cat = self.catalogue
        if cat is None:
            return True
        if cat.codes_in(text):
            return True
        words = [t for t in tokens(text) if t.isalpha() and len(t) > 2]
        if any(t in cat.post or cat._prefix_matches(t) for t in words):
            return True
        return any(set(say) <= set(words) for say, _, _ in cat.synonyms)

    def _add(self, description, qty=None, unit="", *, extra="", length_mm=None, cuts=None, total=None,
             girth=None, folds=None, source="text", confidence="medium", label=None):
        description = re.sub(r"\s+", " ", str(description or "")).strip(" -–:,;")
        attrs = describe(f"{description} {extra}")
        product = attrs.get("product", "")
        family = _family(product, description)
        line = {
            "description": description,
            "product": product,
            "material": attrs.get("material", ""),
            "colour": attrs.get("colour", ""),
            "profile": attrs.get("profile", ""),
            "thickness": attrs.get("thickness", ""),
            "length_mm": None,
            "girth_mm": girth or attrs.get("girth_mm"),
            "folds": folds or attrs.get("folds"),
            "pieces": None,
            "cut_lengths": "",
            "quantity": _tidy(qty),
            "unit": unit or "",
            "confidence": confidence if qty is not None or cuts else "low",
            "inherited": [],
            "_family": family,
            "_source": source,
            "_label": label,
            "_cuts": list(cuts or []),
            "_total": total,
        }
        length = length_mm or attrs.get("length_mm")
        # pieces x length of something sold by the metre is a cutting list: 12 sheets at
        # 6500 = 12/6500, 78 LM. Downpipes and battens stay pieces with their length.
        by_length = product not in COUNTED and family not in PIECE_FAMILIES
        if (not line["_cuts"] and by_length and qty and length and length >= 100
                and unit in ("", "EA", "SHT") and float(qty) == int(qty)):
            line["_cuts"] = [(int(qty), int(length))]
        elif not line["_cuts"]:
            line["length_mm"] = length
            if not unit:
                line["unit"] = "EA" if product in COUNTED or qty is None or float(qty) == int(qty) else "LM"
        self.items.append(line)
        return line

    def _item(self, *args, **kw):
        """A line that isn't part of a cut list: it ends the one above."""
        line = self._add(*args, **kw)
        self.open_cut = None
        self.pending_label = ""
        self.carry = False
        return line

    def _area(self, label, qty, unit_text):
        self.areas.append((label, qty, unit_text))

    def _cut_line(self, text, x_form=False):
        if x_form:
            found = list(X_CUT.finditer(text))
            cuts = [(int(m.group(1)), _x_mm(m.group(2))) for m in found]
        else:
            found = list(CUT_TOKEN.finditer(text))
            cuts = [(int(m.group(1)), _mm(m.group(2))) for m in found]
        cuts = [(n, mm) for n, mm in cuts if n > 0 and mm >= 100]
        if not cuts:
            return False
        label = text[:found[0].start()].strip(" -–:,;=")
        after = text[found[-1].end():]
        m = (re.search(rf"(?:total|tot\.?)\s*(?:lm|m)?\s*[:=]?\s*({NUM})", after, re.I)
             or re.search(rf"=\s*({NUM})", after)
             or re.search(rf"({NUM})\s*(?:lm|l/m|m|mtrs?|metres?)\s*$", after, re.I)
             or re.match(rf"^\s*({NUM})\s*$", after))
        total = _number(m.group(1)) if m and not _MONEY_END.search(after) else None
        if not label and self.open_cut is not None:
            self.open_cut["_cuts"] += cuts
            if total is not None:
                self.open_cut["_total"] = total
            self.carry = False
            return True
        if not label:
            label = self.pending_label or (f"Cut list ({self.section})" if self.section else "Cut list")
        placeholder = label.startswith("Cut list")
        line = self._add(label, None, "LM", cuts=cuts, total=total, source="cutlist",
                         confidence="low" if placeholder else "high", label=label)
        self.open_cut = line
        self.pending_label = ""
        self.carry = False
        return True

    def _spec(self, label, rest):
        """ "Gutter: Colorbond Quad 115 Colour: NIGHTSKY" -> ("gutter", {...}), or None."""
        low = label.lower().strip()
        if re.match(r"^(?:colou?rs?|finish|material)$", low):
            family = "*"
        elif re.match(r"^(?:roof(?:ing)?|roof\s*cladding|cladding|roof\s*sheets?)$", low):
            family = "roof sheet"
        else:
            product = _product(label)
            if not product:
                return None
            family = _family(product, label)
        keep = ("material", "colour", "profile", "thickness", "length_mm")
        # "Downpipes: Considered 100x50mm Downpipes", "Pops: 90mm Round" (but not
        # "Downpipe: 100x75 x 6", a count)
        if family == "downpipe" and _no_other_number(rest):
            keep += ("size",)
        attrs = {k: v for k, v in describe(f"{label} {rest}").items() if k in keep}
        if not attrs:
            return None
        return family, attrs

    def line(self, text, raw=None, summary=False):
        """One line of text. `summary`: it is a figure from a report's summary table."""
        raw = re.sub(r"\s+", " ", raw or text).strip()
        m = TOTAL_LINE.match(text)
        if m:
            # "Total 46.7 m" ends a cut list; "Total sheets: 20" is a count, not metres
            if (self.open_cut is not None and self.open_cut["_total"] is None
                    and not COUNT_WORDS.search(text) and not _MONEY_END.search(text)):
                self.open_cut["_total"] = _number(m.group(1))
            return
        if NOTE_WORDS.match(text):
            if not re.fullmatch(r"(?:notes?|comments?)\s*:?", text, re.I):   # just the heading
                self.notes.append(raw)
            self.open_cut = None
            return
        if CUT_TOKEN.search(text) and self._cut_line(text):
            return
        if (X_ONLY.match(text) and (self.open_cut is not None or self.pending_label or self.section)
                and self._cut_line(text, x_form=True)):
            return
        if NOISE.search(text) or PHONE.search(text):
            return

        m = QTY_LABEL.match(text)
        if m and self._known(m.group("d")):
            self._item(m.group("d"), _number(m.group("q")), _unit(m.group("u")))
            return

        m = LABELLED.match(text)
        if m:
            label, rest = m.group(1).strip(), m.group(2).strip()
            mm = MEASURE.match(rest)
            if mm:
                qty, unit = _number(mm.group(1)), _unit(mm.group(2))
                if re.search(r"\barea\b", label, re.I) or unit == "M2" and re.search(r"\broof\b", label, re.I):
                    self._area(label, qty, mm.group(2))
                    return
                if self._known(label):
                    self._item(label, qty, unit, extra=mm.group(3), source="measured")
                else:
                    self.notes.append(raw)   # a figure the reader doesn't know, kept for the person
                return
            spec = self._spec(label, rest)
            box = BOX_SIZE.search(rest) if BOX_GUTTER.search(f"{label} {rest}") else None
            if box:
                # "Box Gutter: Box Gutter (500Wx200D) as per Roof Plan": the size of the box
                # gutter the cutting list names without one
                self.spec.setdefault("box gutter", {}).setdefault("box_size", f"{box.group(1)}x{box.group(2)}")
            if spec or box:
                if spec:
                    family, attrs = spec
                    have = self.spec.setdefault(family, {})
                    for k, v in attrs.items():
                        have.setdefault(k, v)
                self.notes.append(raw)
                self.open_cut = None
                return

        m = STRONG_LEADING.match(text)
        # "100 x 75 downpipe" is a size, not 100 of something
        size = m and m.group("u") in ("x", "×", "X") and m.group("d")[:1].isdigit() and (_number(m.group("q")) or 0) >= 50
        if m and not size and self._known(m.group("d")):
            self._item(m.group("d"), _number(m.group("q")), _unit(m.group("u")))
            return
        for rx, confidence in ((TRAILING, "medium"), (TRAILING_TIMES, "medium"), (TRAILING_BARE, "low")):
            m = rx.match(text)
            if m and self._known(m.group("d")) and not STREET.search(text):
                unit = _unit(m.group("u")) if "u" in m.groupdict() else "EA"
                desc = m.group("d")
                if re.search(r"\barea\b", desc, re.I) and unit in ("M2", ""):
                    self._area(desc, _number(m.group("q")), m.groupdict().get("u") or "")
                    return
                # "Ridges      14.2 m" on its own is a summary figure, like "Ridge: 14.2 m"
                measured = rx is TRAILING and unit == "LM" and (summary or (
                    len(desc.split()) <= 2 and re.fullmatch(r"[A-Za-z][A-Za-z/&' -]*", desc)))
                self._item(desc, _number(m.group("q")), unit, confidence=confidence,
                           source="measured" if measured else "text")
                return
        m = WEAK_LEADING.match(text)
        if m and self._known(m.group("d")) and not STREET.search(text):
            self._item(m.group("d"), _number(m.group("q")), "", confidence="low")
            return
        # a heading such as "Roof Sheets" or "GUTTER - QUAD 115" names the cut list below it
        if _product(text) and len(text.split()) <= 8 and not re.search(r"[.?!]$", text):
            self.pending_label = text
            self.open_cut = None
            self.carry = False
            return
        # "Front elevation" starts a new list without naming its item; "CUTTING LIST
        # (continued)" or a page header on the next page does neither
        if (not self.carry and not NOT_A_LABEL.search(text) and len(text.split()) <= 5
                and not re.search(r"\d|[.?!,]$", text)):
            self.section = text
            self.open_cut = None

    # -- tables ---------------------------------------------------------------
    def table(self, rows):
        """A ruled table (from pdfplumber) whose header names a quantity and an item."""
        for at, row in enumerate(rows[:4]):
            roles = _header_roles(row)
            if roles:
                break
        else:
            return False
        header = [_clean_cell(c) for c in rows[at]]
        self.table_line = None
        for row in rows[at + 1:]:
            if _header_roles(row):
                continue  # the header again on the next page
            self.table_row(roles, header, [_clean_cell(c) for c in row])
        return True

    def table_row(self, roles, header, row):
        cells, units = {}, {}
        for (role, unit_hint), cell in zip(roles, row):
            if role and cell:
                cells[role] = f"{cells[role]} {cell}".strip() if role in cells else cell
                units[role] = unit_hint
        # A roof report's cutting list prints each item's cut lengths in the row under it,
        # sometimes with the metres they add up to in the Qty column.
        if self.table_line is not None:
            cuts, total = _cut_row(" ".join(cells.values()))
            if cuts:
                ln = self.table_line
                ln["_cuts"] += cuts
                if total is not None:
                    ln["_total"] = total
                elif ln["_total"] is None and ln["unit"] != "M2":
                    ln["_total"] = ln["quantity"]   # the item's Qty is its metres
                return
        code = cells.get("code", "")
        desc = cells.get("desc") or ("" if "desc" in cells else cells.pop("material", ""))
        description = " ".join(x for x in (code, desc) if x).strip()
        if not description or FOOTER.match(description) or NOISE.search(description):
            return
        qty_text = cells.get("qty", "")
        # "3 @ 6.1m" in a quantity or length cell is a cut list
        cut_text = " ".join(cells.get(r, "") for r in ("cuts", "qty", "length"))
        cuts = [(int(m.group(1)), _mm(m.group(2))) for m in CUT_TOKEN.finditer(cut_text)]
        cuts = [(n, mm) for n, mm in cuts if n > 0 and mm >= 100]
        qty = None if CUT_TOKEN.search(qty_text) else _number(qty_text)
        unit = (_unit(cells.get("unit")) or _unit(re.sub(NUM, "", qty_text).strip())
                or _unit(units.get("qty", "")))
        length = None
        if cells.get("length") and not CUT_TOKEN.search(cells["length"]):
            value = _number(cells["length"])
            in_metres = "m" == units.get("length", "").strip().lower() or (
                value is not None and value < 30 and "mm" not in cells["length"].lower())
            length = int(round(value * 1000)) if value is not None and in_metres else value
        total = None
        if cells.get("total") and "$" not in cells["total"]:
            total = _number(cells["total"])
        extra = " ".join(cells.get(r, "") for r in ("colour", "material", "thickness", "profile"))
        if total is not None and not cuts:
            if qty and length:
                cuts = [(int(qty), int(length))]
            qty, unit = total, "LM"
        self.table_line = self._add(
            description, qty, unit, extra=extra, length_mm=length, cuts=cuts, total=total if cuts else None,
            girth=_number(cells.get("girth")), folds=_number(cells.get("folds")), source="table",
            confidence="high", label=description)

    # -- text -----------------------------------------------------------------
    def text(self, raw_lines):
        table = None     # (roles, header cells, rows) of a lined-up text table
        blanks = 0
        for raw in raw_lines:
            if not raw.strip():
                blanks += 1
                if table and blanks >= 3:
                    self._flush(table)
                    table = None
                continue
            blanks = 0
            cells = _layout_cells(raw)
            text = _clean(" ".join(c[2] for c in cells))
            if not text or self.drawing:
                continue
            if DRAWING_PAGE.match(text):
                self.drawing = True
                if table:
                    self._flush(table)
                    table = None
                continue
            roles = _header_roles([c[2] for c in cells])
            if roles:
                if table:
                    self._flush(table)
                table = (roles, cells, [])
                continue
            if table:
                if self._table_text_row(table, raw, text):
                    continue
                self._flush(table)
                table = None
            if self._address_more(text):
                continue
            if self._suburb(cells, text):
                continue
            if self._fields(cells):
                continue
            self.address_read = False
            pieces = _column_pairs(cells)
            if pieces:
                # "Barge Capping 9.80 m" and "Stop End Right 6.00 EA" side by side are two
                # summary figures, not one line
                for piece in pieces:
                    self.line(_clean(piece), piece, summary=True)
                continue
            self.line(text, raw)
        if table:
            self._flush(table)

    def _table_text_row(self, table, raw, text):
        """Put a lined-up row's words under the header's columns. False ends the table."""
        roles, header, rows = table
        if FOOTER.match(raw.strip()) or TOTAL_LINE.match(text) or NOISE.search(text) or NOTE_WORDS.match(text):
            return False
        row = [""] * len(header)
        for start, end, word in _layout_words(raw):
            best, overlap = None, 0
            for i, (hs, he, _) in enumerate(header):
                o = min(end, he + 2) - max(start, hs - 2)
                if o > overlap:
                    best, overlap = i, o
            if best is None:
                # under no header: it belongs to the column it starts in
                left = [i for i, (hs, _, _) in enumerate(header) if hs <= start + 1]
                best = max(left, key=lambda i: header[i][0]) if left else 0
            row[best] = f"{row[best]} {word}".strip()
        filled = [i for i, v in enumerate(row) if v]
        what = [i for i in filled if roles[i][0] in ("desc", "code", "material")]
        if not any(re.search(r"\d", row[i]) for i in filled if i not in what):
            # a wrapped description continues the row above; anything else ends the table
            if rows and what and len(filled) == len(what) and len(text) <= 50:
                i = what[0]
                rows[-1][i] = f"{rows[-1][i]} {row[i]}".strip()
                return True
            return False
        rows.append(row)
        return True

    def _flush(self, table):
        roles, header, rows = table
        self.table_line = None
        for row in rows:
            self.table_row(roles, [h[2] for h in header], row)

    # -- the result -----------------------------------------------------------
    def result(self):
        # a copy: _add() below appends to self.items, and the area line must not be
        # finished twice (_finish pops the private keys off the line it is given)
        lines = list(self.items)
        self._inherit(lines)
        notes = list(self.notes)

        # A summary figure is dropped when the cutting list has the same kind of item with the
        # same metres ("Gutter 73.40 m" and "115 Quad Gutter Slotted 73.40"); one the cutting
        # list doesn't account for (a box gutter board) stays on the quote.
        covered, parts, sums = {}, [], {}
        for ln in lines:
            if ln["_cuts"]:
                lm = sum(n * mm for n, mm in ln["_cuts"]) / 1000
                covered.setdefault(ln["_family"] or ln["product"], []).extend(t for t in (ln["_total"], lm) if t)
                parts.append((ln["_family"] or ln["product"], _plain_words(ln["description"]),
                              [n * mm / 1000 for n, mm in ln["_cuts"]]))
                if ln["product"]:
                    sums.setdefault(ln["product"], []).append(ln["_total"] or lm)
        # "Ridge 58.2 m" in a summary can be the ridge and the hips together, cut as two
        # Roll Top Ridge items (7.20 and 51.00)
        for product, metres in sums.items():
            if len(metres) > 1:
                covered[("all", product)] = [sum(metres)]
        dropped = [ln for ln in lines if ln["_source"] == "measured"
                   and (_covered(ln, covered) or _part_covered(ln, parts))]
        if dropped:
            notes.append("From the summary, not quoted (the cutting list covers it): "
                         + "; ".join(f"{ln['description']} {ln['quantity']} {ln['unit']}" for ln in dropped))
            lines = [ln for ln in lines if not any(ln is d for d in dropped)]
        for label, qty, unit_text in self.areas:
            if not lines and qty is not None:
                lines.append(self._add(label, qty, "M2", source="area", confidence="medium"))
                self._inherit(lines)
            else:
                notes.append(f"{label}: {qty} {unit_text}".strip())

        out = [self._finish(ln) for ln in lines]
        fields = {f: (min(found)[2] if found else "") for f, found in self.found.items()}
        return {
            "customer": fields["customer"],
            "site_address": fields["site_address"],
            "reference": fields["reference"],
            "notes": "\n".join(dict.fromkeys(n for n in notes if n)),
            "lines": out,
        }

    def _inherit(self, lines):
        # the downpipe size: from the notes ("Downpipes: Considered 100x50mm Downpipes"),
        # else from the downpipe lines when they all give the same one ("Downpipe 100x50")
        size = self.spec.get("downpipe", {}).get("size")
        if not size:
            sizes = {describe(ln["description"]).get("size") for ln in lines if ln["product"] == "downpipe"} - {None}
            size = sizes.pop() if len(sizes) == 1 else None
        box_size = self.spec.get("box gutter", {}).get("box_size")
        main = {}
        for ln in lines:
            fam = ln["_family"]
            if fam and ln["product"] == fam:
                for f in MAIN_FIELDS:
                    if ln.get(f):
                        main.setdefault(fam, {}).setdefault(f, ln[f])
        everywhere = self.spec.get("*", {})
        for ln in lines:
            fam = ln["_family"]
            if not fam:
                continue
            # a barge, valley or hip is a flashing: what the document says about
            # flashings is said about it
            is_main = ln["product"] == fam or fam == "flashing" and ln["product"] in ("barge", "valley", "hip", "ridge")
            fields = MAIN_FIELDS if is_main else INHERIT.get(fam, ())
            sources = [self.spec.get(fam, {})] + ([] if is_main else [main.get(fam, {})])
            if fam in GLOBAL_FAMILIES:
                sources.append(everywhere)
            for f in fields:
                if not ln.get(f):
                    for s in sources:
                        if s.get(f):
                            ln[f] = s[f]
                            # what the document says about this kind of item is the line's
                            # own; what an accessory takes from its item, or a colour for
                            # the whole document, is marked as taken from elsewhere
                            if not is_main or s is everywhere:
                                ln["inherited"].append(f)
                            break
            # the stock length a report says battens are taken in (7.5 m) picks the batten
            if fam == "batten" and ln["product"] == "batten" and not ln.get("length_mm"):
                ln["length_mm"] = self.spec.get("batten", {}).get("length_mm")
            if size and ln["product"] in SIZED and not ln.get("size") and "size" not in describe(ln["description"]):
                ln["size"] = size
                if ln["product"] != "downpipe":
                    ln["inherited"].append("size")
            # "Box Gutter, - 3/6850" takes the box gutter size the notes give (500x200)
            if (box_size and ln["product"] == "gutter" and BOX_GUTTER.search(ln["description"])
                    and not BOX_SIZE.search(ln["description"])):
                ln["box_size"] = box_size

    def _finish(self, ln):
        cuts, total, label = ln.pop("_cuts"), ln.pop("_total"), ln.pop("_label")
        ln.pop("_family"), ln.pop("_source")
        if cuts:
            lm = round(sum(n * mm for n, mm in cuts) / 1000, 3)
            ln["pieces"] = sum(n for n, _ in cuts)
            ln["cut_lengths"] = ", ".join(f"{n}/{mm}" for n, mm in cuts)
            ln["quantity"] = _tidy(total if total else lm)
            ln["unit"] = "LM"
            if total and abs(total - lm) > max(0.05, lm * 0.01) and ln["confidence"] == "high":
                ln["confidence"] = "medium"
            ln["description"] = f"{label or ln['description']} - {ln['cut_lengths']}"
        return ln


def parse_pages(pages, catalogue=None):
    """`pages`: [{"lines": [text lines, lined up], "tables": [[[cell, ...], ...], ...],
    "summary": ["Gutter 73.40 m", ...]}]."""
    doc = _Doc(catalogue)
    for n, page in enumerate(pages):
        if n:
            doc.new_page()
        for piece in page.get("summary", []):
            doc.line(_clean(piece), piece, summary=True)
        for rows in page.get("tables", []):
            doc.table(rows)
        doc.text(page.get("lines", []))
    return doc.result()


# pdfplumber joins letters closer together than this into one word. Its default (3) is the
# very gap the estimation reports leave between words, so "Barge Capping 350 cut 3 bend"
# came out as "BargeCapping 350cut3bend" and "Colour: Monument for all" as "Monumentforall".
WORD_GAP = 1.5


def _table_rows(page, t):
    """A ruled table's rows as text. A row drawn without column lines (the cut lengths under
    each item of a roof report's cutting list) has no cells past the first, so pdfplumber
    returns it empty; its text is read under the header's columns instead. A gap covered by
    a cell from a row above is that cell merged down ("Corrugated Roof Area @ 22.5 / Degree
    Pitch | 236.38 Sq.m"), so its figure is not read a second time for the row below;
    that gap is None in the row, every other empty cell "".
    A header cell drawn across several columns names all of them: "Item Description" over
    the narrow gap and the wide cell each item's text is in, "Qty" over the cell its
    figure is in (the BACCHUS MARSH GRAMMAR report's cutting list)."""
    extracted = t.extract(x_tolerance=WORD_GAP)
    rows = [[_clean_cell(c) for c in row] for row in extracted]
    columns = t.rows[0].cells if t.rows else []
    drawn = [c for row in t.rows for c in row.cells if c is not None]
    for texts, row in zip(rows, t.rows):
        _, top, _, bottom = row.bbox
        for i, cell in enumerate(row.cells):
            if cell is None and i < len(columns) and columns[i] is not None and i < len(texts):
                x0, _, x1, _ = columns[i]
                mx, my = (x0 + x1) / 2, (top + bottom) / 2
                if any(a <= mx <= c and b < top - 1 and my <= d for a, b, c, d in drawn):
                    # None, not "": _summary_pairs tells a wrapped label by it
                    texts[i] = None
                    continue
                texts[i] = _clean_cell(page.crop((x0, top, x1, bottom), strict=False).extract_text(x_tolerance=WORD_GAP))
    for raw, texts in zip(extracted[:4], rows[:4]):
        if _header_roles(texts):
            for i in range(1, len(texts)):
                if raw[i] is None and not texts[i] and texts[i - 1]:
                    texts[i] = texts[i - 1]
            break
    return rows


def _pdf_pages(raw):
    pages = []
    with pdfplumber.open(io.BytesIO(raw)) as pdf:
        for page in pdf.pages:
            tables, summary, boxes = [], [], []
            for t in page.find_tables():
                rows = _table_rows(page, t)
                if any(_header_roles(r) for r in rows[:4]):
                    tables.append(rows)
                    boxes.append(t.bbox)
                    continue
                # read from its cells: as lined-up text a long item name runs into the
                # next column ("Parapet Capping 4.80 m 12x25 Metal Teck Screws 100 Nos")
                pairs = _summary_pairs(rows)
                if pairs:
                    summary += pairs
                    boxes.append(t.bbox)
            rest = page
            # a table drawn past the page edge (Keyflash orders) is cut off at the edge,
            # not a reason to give up on the document
            for box in boxes:
                rest = rest.outside_bbox(box, strict=False)
            text = rest.extract_text(layout=True, x_tolerance=WORD_GAP) or ""
            pages.append({
                "lines": text.splitlines(), "tables": tables, "summary": summary,
                # the whole page as read, and where each word sits (orders.py reads
                # work order cards by position)
                "text": page.extract_text(x_tolerance=WORD_GAP) or "",
                "words": page.extract_words(x_tolerance=WORD_GAP),
                "width": float(page.width),
            })
    return pages


def _is_password_error(exc):
    seen, todo = set(), [exc]
    while todo:
        e = todo.pop()
        if e is None or id(e) in seen:
            continue
        seen.add(id(e))
        if re.search(r"password|encrypt", f"{type(e).__name__} {e}", re.I):
            return True
        todo += [e.__cause__, e.__context__] + [a for a in getattr(e, "args", ()) if isinstance(a, BaseException)]
    return False


def read_document(raw, filename="", catalogue=None):
    """Read an uploaded PDF on this computer. Raises UnreadableDocument with a message
    for the person when it can't be read."""
    name = str(filename or "").lower()
    if b"%PDF" not in raw[:1024]:
        if name.endswith((".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".heic")):
            raise UnreadableDocument(PHOTO_MSG)
        raise UnreadableDocument("That file isn't a PDF. Only PDFs can be read.")
    if pdfplumber is None:
        raise UnreadableDocument("The PDF reader isn't installed: run  pip install -r requirements.txt  in backend.")
    try:
        pages = _pdf_pages(raw)
    except Exception as exc:
        if _is_password_error(exc):
            raise UnreadableDocument(PASSWORD_MSG) from exc
        raise UnreadableDocument(f"This PDF could not be opened ({str(exc) or type(exc).__name__}). "
                                 "It may be damaged.") from exc
    has_text = any(re.search(r"[A-Za-z]{3}", ln) for p in pages for ln in p["lines"]) or any(p["tables"] for p in pages)
    if not has_text:
        raise UnreadableDocument(SCAN_MSG)
    data = parse_pages(pages, catalogue)
    # work orders, order labels, supplier order sheets and drawings: their lines come
    # straight from the layout, with the MYOB code the document names or decides
    from .orders import form_fields, read_orders

    # an order form's customer and delivery address sit under headings, not after labels
    for field, value in form_fields(pages).items():
        if not data.get(field):
            data[field] = value
    found = read_orders(pages, filename, catalogue, data["lines"])
    if found is not None:
        data["lines"], notes = found
        data["notes"] = "\n".join(n for n in [data.get("notes"), *notes] if n)
    return data
