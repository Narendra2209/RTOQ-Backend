"""
Item catalogue (cached locally so matching is fast).

The live catalogue lives in this module's globals (_items, _catalogue, _synonyms).
Other modules read them as `store._catalogue` etc. at call time, never with
`from .store import _catalogue`, because a sync or reload rebinds them.
"""

import csv
import json
import os

from .config import ITEMS_CACHE, ITEMS_CSV, SYNONYMS_CSV
from .matching import SHORTLIST_SIZE, Catalogue, load_synonyms
from .myob import myob, myob_error

_items = []
_catalogue = None
_synonyms = []
_sync_state = {"running": False, "count": 0, "message": "", "error": ""}


def _read_items_csv():
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            with ITEMS_CSV.open(newline="", encoding=encoding) as fh:
                return _item_rows(csv.DictReader(fh))
        except UnicodeDecodeError:
            continue
    return []


def _item_rows(reader):
    rows = []
    for row in reader:
        # stray fields from an unquoted comma land under the key None
        low = {k.lower().strip(): (v if isinstance(v, str) else "").strip() for k, v in row.items() if k}
        code = low.get("inventoryid") or low.get("inventory id") or low.get("item code") or low.get("code")
        if not code:
            continue
        rows.append(
            {
                "code": code,
                "desc": low.get("descr")
                or low.get("description")
                or low.get("item description", ""),
                "uom": low.get("uom") or low.get("salesuom") or low.get("sales unit")
                or low.get("baseuom") or low.get("base unit", ""),
                "class": low.get("class") or low.get("item class") or low.get("itemclass", ""),
            }
        )
    return rows


def _save_items(items):
    """Write the catalogue cache whole or not at all: closing the backend window part way
    through a 4 MB write would otherwise leave a half-written items.json behind."""
    tmp = ITEMS_CACHE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(items), encoding="utf-8")
    os.replace(tmp, ITEMS_CACHE)


def _load_cache():
    """The saved item list, or [] if it can't be read. A half-written or hand-edited
    items.json must not stop the backend from starting."""
    try:
        items = json.loads(ITEMS_CACHE.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"  items.json could not be read ({exc}); starting with no items. "
              "Pull them again from Setup, or drop an items.csv into backend\\data.")
        return []
    if not isinstance(items, list):
        print("  items.json is not a list of items; starting with no items.")
        return []
    return [it for it in items if isinstance(it, dict) and it.get("code")]


def _use_items(items):
    """Make `items` the live catalogue and rebuild the matching index."""
    global _items, _catalogue, _synonyms
    _synonyms = load_synonyms(SYNONYMS_CSV)
    _catalogue = Catalogue(items, _synonyms)
    _items = items


def load_items():
    # A newer items.csv wins over the cache, so replacing the CSV is enough. If it
    # can't be read, the saved list is kept rather than wiped.
    items = []
    if ITEMS_CSV.exists() and (
        not ITEMS_CACHE.exists()
        or ITEMS_CSV.stat().st_mtime > ITEMS_CACHE.stat().st_mtime
    ):
        try:
            items = _read_items_csv()
        except Exception as exc:
            print(f"  items.csv could not be read ({exc}); keeping the saved item list")
        if items:
            _save_items(items)
        else:
            print("  items.csv has no usable rows (it needs an InventoryID column); keeping the saved item list")
    if not items and ITEMS_CACHE.exists():
        items = _load_cache()
    _use_items(items)
    return _items


# A quote is written in the item's sales unit (falling back to its base unit). MYOB
# names these fields differently on stock and non-stock items.
UNIT_FIELDS = {"StockItem": ("SalesUOM", "BaseUOM"), "NonStockItem": ("SalesUnit", "BaseUnit")}


def _field(row, name):
    return str((row.get(name) or {}).get("value") or "").strip()


def _pull_items(entity, active_only, limit, collected, seen):
    sales, base = UNIT_FIELDS[entity]
    skip, page = 0, 1000
    while True:
        params = {
            "$select": f"InventoryID,Description,{sales},{base},ItemClass,ItemStatus",
            "$top": str(page),
            "$skip": str(skip),
        }
        if active_only:
            params["$filter"] = "ItemStatus eq 'Active'"
        r = myob.call("GET", entity, params=params)
        if r.status_code != 200:
            raise RuntimeError(f"{entity}: {myob_error(r)}")
        batch = r.json()
        for row in batch:
            code = _field(row, "InventoryID")
            if not code or code.upper() in seen:
                continue
            seen.add(code.upper())
            collected.append(
                {
                    "code": code,
                    "desc": _field(row, "Description"),
                    "uom": _field(row, sales) or _field(row, base),
                    "class": _field(row, "ItemClass"),
                }
            )
        skip += page
        _sync_state.update(count=len(collected), message=f"Pulled {len(collected)} items")
        if len(batch) < page or (limit and len(collected) >= limit):
            return


def sync_items_from_myob(limit=0, active_only=True):
    _sync_state.update(running=True, count=0, message="Starting", error="")
    try:
        collected, seen = [], set()
        # Stock items and non-stock items (flashings, rainheads, sumps) are separate in MYOB.
        for entity in ("StockItem", "NonStockItem"):
            _pull_items(entity, active_only, limit, collected, seen)
        if not collected:
            raise RuntimeError("MYOB returned no items; the current list was kept.")
        _save_items(collected)
        _use_items(collected)
        _sync_state.update(
            running=False, count=len(collected), message=f"{len(collected)} items ready"
        )
    except Exception as exc:
        _sync_state.update(running=False, error=str(exc), message="Sync failed")


def candidates(line, top=SHORTLIST_SIZE):
    """Local shortlist of catalogue items for one quote line, best first."""
    if not _catalogue:
        return []
    return _catalogue.shortlist(line, top)
