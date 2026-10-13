"""
HTTP API used by the React frontend, plus serving the built frontend itself.
"""

import threading
from datetime import datetime

from flask import Flask, jsonify, request, send_from_directory
from werkzeug.routing import PathConverter
from werkzeug.utils import secure_filename

from . import store
from .config import (
    FRONTEND_DIST,
    FRONTEND_ORIGINS,
    MYOB_AUTH_MODE,
    MYOB_BASE_URL,
    MYOB_BRANCH,
    MYOB_CLIENT_ID,
    MYOB_CLIENT_SECRET,
    MYOB_PASSWORD,
    MYOB_USERNAME,
    MYOB_WAREHOUSE,
    QUOTE_ORDER_TYPE,
    UPLOADS_DIR,
)
from .customers import find_customers
from .myob import myob, myob_error
from .quoting import _merge_cut_lines, _quote_rows, match_lines, refit
from .reader import UnreadableDocument, read_document

class PagePath(PathConverter):
    """Any page address except /api/..., so API addresses keep Flask's own 404 / 405."""

    regex = r"(?!api(?:/|$))[^/].*?"


app = Flask(__name__, static_folder=None)
app.url_map.converters["page"] = PagePath

NOT_BUILT = """<!doctype html><meta charset="utf-8"><title>Quote Bridge</title>
<body style="font-family:system-ui,sans-serif;max-width:620px;margin:10vh auto;padding:0 20px;line-height:1.5">
<h2>The frontend has not been built yet</h2>
<p>In the <code>frontend</code> folder run <code>npm install</code> and then <code>npm run build</code>,
and reload this page. (<code>run.bat</code> does this for you.)</p>
<p>Or run <code>npm run dev</code> there and open
<a href="http://127.0.0.1:3435">http://127.0.0.1:3435</a>.</p>
</body>"""


# --------------------------------------------------------------------------
# Letting the page in when it is served from somewhere else
# --------------------------------------------------------------------------
# Nothing is added when FRONTEND_ORIGINS is empty, which is the local case: the vite
# proxy and Flask both serve the page on this same origin, so the browser never asks.
# Only an address that was configured is echoed back, never whatever the caller claims,
# so this does not open the API up to any other site. The JSON posts are preflighted by
# the browser first; Flask answers those OPTIONS requests itself, and they come through
# here for the headers.

@app.after_request
def allow_page_origin(response):
    origin = request.headers.get("Origin", "").rstrip("/")
    if origin and origin in FRONTEND_ORIGINS:
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = "Content-Type"
        response.headers["Access-Control-Max-Age"] = "86400"
    # Caches must keep the answers apart by origin even when it was not allowed.
    response.headers.add("Vary", "Origin")
    return response

# --------------------------------------------------------------------------
# Routes
# --------------------------------------------------------------------------

@app.route("/", defaults={"path": ""})
@app.route("/<page:path>")
def index(path):
    """The built React app (frontend/build): its files as they are, and index.html
    for the page itself."""
    if path and (FRONTEND_DIST / path).is_file():
        return send_from_directory(FRONTEND_DIST, path)
    if (FRONTEND_DIST / "index.html").is_file():
        return send_from_directory(FRONTEND_DIST, "index.html")
    return NOT_BUILT, 503


@app.route("/api/status")
def status():
    missing = [
        k
        for k, v in {
            "MYOB_BASE_URL": MYOB_BASE_URL,
            "MYOB_USERNAME": MYOB_USERNAME,
            "MYOB_PASSWORD": MYOB_PASSWORD,
        }.items()
        if not v
    ]
    if MYOB_AUTH_MODE == "oauth" and not (MYOB_CLIENT_ID and MYOB_CLIENT_SECRET):
        missing.append("MYOB_CLIENT_ID / MYOB_CLIENT_SECRET")
    return jsonify(
        {
            "missing": missing,
            "items": len(store._items),
            "branch": MYOB_BRANCH,
            "warehouse": MYOB_WAREHOUSE,
            "order_type": QUOTE_ORDER_TYPE,
            "sync": store._sync_state,
            # So a page that is being blocked can show which address this backend
            # actually lets in, instead of it being a guess. Empty means same-origin
            # only, which is right locally and wrong once the page is hosted apart.
            "allowed_origins": FRONTEND_ORIGINS,
        }
    )


@app.route("/api/test-connection", methods=["POST"])
def test_connection():
    try:
        r = myob.call("GET", "Customer", params={"$top": "1", "$select": "CustomerID"})
        if r.status_code != 200:
            return jsonify({"ok": False, "error": myob_error(r)}), 400
        return jsonify({"ok": True})
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400


@app.route("/api/items/sync", methods=["POST"])
def items_sync():
    if store._sync_state["running"]:
        return jsonify({"ok": False, "error": "Sync already running"}), 409
    body = request.get_json(silent=True) or {}
    threading.Thread(
        target=store.sync_items_from_myob,
        kwargs={"active_only": bool(body.get("active_only", True))},
        daemon=True,
    ).start()
    return jsonify({"ok": True})


@app.route("/api/items/search")
def items_search():
    q = (request.args.get("q") or "").strip()
    if not q or not store._catalogue:
        return jsonify([])
    return jsonify(store._catalogue.search(q, limit=30))


@app.route("/api/fit", methods=["POST"])
def fit():
    """Quantity and unit for a line after a person picks a different item for it
    (1500 screws are 2 packs of one screw, 15 bags of another)."""
    body = request.get_json(silent=True) or {}
    code = str(body.get("code") or "").strip()
    item = store._catalogue.get(code) if store._catalogue and code else None
    if not item:
        return jsonify({"error": "That code isn't in the item catalogue."}), 400
    return jsonify(refit(body.get("line") or {}, item))


@app.route("/api/customers")
def customers():
    q = (request.args.get("q") or "").strip()
    try:
        return jsonify(find_customers(q))
    except Exception as exc:
        return jsonify({"error": str(exc)}), 400


def _keep_upload(raw, filename):
    """Save a copy of an uploaded document in data/uploads, named by when it came in
    ("2026-10-14_103512_9_KINGSTON_BOULEVARD_ESTIMATION_REPORT.pdf"). A copy that can't
    be saved is reported in the backend window, never a reason to refuse the document."""
    try:
        UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
        name = secure_filename(filename or "") or "document.pdf"
        stamp = datetime.now().strftime("%Y-%m-%d_%H%M%S")
        path = UPLOADS_DIR / f"{stamp}_{name}"
        n = 1
        while path.exists():
            n += 1
            path = UPLOADS_DIR / f"{stamp}_{n}_{name}"
        path.write_bytes(raw)
    except OSError as exc:
        print(f"  The upload {filename!r} could not be saved: {exc}", flush=True)


@app.route("/api/extract", methods=["POST"])
def extract():
    f = request.files.get("file")
    if not f:
        return jsonify({"error": "No file was uploaded."}), 400
    raw = f.read()
    if len(raw) > 30 * 1024 * 1024:
        return jsonify({"error": "That file is over 30 MB. Split it into smaller PDFs."}), 400
    _keep_upload(raw, f.filename)

    # Read on this computer: no AI service, nothing sent anywhere.
    try:
        data = read_document(raw, f.filename or "", store._catalogue)
    except UnreadableDocument as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:
        return jsonify({"error": f"Could not read that document: {exc}"}), 400

    lines = data.get("lines") or []
    if store._catalogue:
        # Things the owner never quotes (synonyms.csv rows marked IGNORE) are listed, not quoted.
        dropped = [str(ln.get("description") or "") for ln in lines if store._catalogue.ignored(ln)]
        if dropped:
            lines = [ln for ln in lines if not store._catalogue.ignored(ln)]
            note = "Left out, not quoted: " + "; ".join(dropped)
            data["notes"] = f"{data['notes']}\n{note}" if data.get("notes") else note
    lines, warning = match_lines(_merge_cut_lines(lines))
    if not lines:
        warning = warning or "No lines to quote were found in this document. Add them with 'Add a line'."
    if warning:
        data["match_warning"] = warning
    data["lines"] = lines
    return jsonify(data)


@app.route("/api/quote", methods=["POST"])
def create_quote():
    body = request.get_json(force=True)
    customer = (body.get("customer_id") or "").strip()
    if not customer:
        return jsonify({"error": "Pick a customer before creating the quote."}), 400

    # Stock items can't go on a quote without a warehouse (Sunbury, Melton, Pakenham);
    # staff set it on every line, so the app does too.
    warehouse = (body.get("warehouse") or MYOB_WAREHOUSE).strip().upper()

    details = []
    for ln in body.get("lines", []):
        code = (ln.get("code") or "").strip()
        if not code:
            return jsonify({"error": "Every line needs an item code, or remove it."}), 400
        try:
            ordered = float(ln.get("quantity"))
        except (TypeError, ValueError):
            ordered = 0
        if ordered <= 0:
            return jsonify({"error": f"{code} has no quantity: enter one, or remove the line."}), 400
        price = ln.get("unit_price")
        for qty, pieces, length, note in _quote_rows(ln):
            # No UOM and no description are sent: MYOB uses the item's own sales unit
            # (LM for sheets, EA for flashings with the metres as the quantity) and its
            # catalogue description, the way staff enter quotes.
            detail = {"InventoryID": {"value": code}, "OrderQty": {"value": qty}}
            if warehouse:
                detail["WarehouseID"] = {"value": warehouse}
            if pieces is not None:
                # Metfold's own PIECES and LENGTH columns on the quote
                detail["custom"] = {"Transactions": {
                    "UsrACSNoOfPeices": {"type": "CustomDecimalField", "value": pieces},
                    "UsrACSLength": {"type": "CustomDecimalField", "value": length},
                }}
            if note:
                detail["note"] = {"value": note}
            if price not in (None, "", False):
                detail["UnitPrice"] = {"value": float(price)}
            details.append(detail)

    if not details:
        return jsonify({"error": "There are no lines to quote."}), 400

    payload = {
        "OrderType": {"value": QUOTE_ORDER_TYPE},
        "CustomerID": {"value": customer},
        "Details": details,
    }
    if body.get("description"):
        payload["Description"] = {"value": body["description"][:250]}
    if body.get("reference"):
        payload["CustomerOrder"] = {"value": body["reference"][:50]}
    branch = (body.get("branch") or MYOB_BRANCH).strip()
    if branch:
        payload["Branch"] = {"value": branch}

    try:
        r = myob.call(
            "PUT",
            "SalesOrder?$expand=Details",
            json=payload,
            headers={"Content-Type": "application/json"},
        )
        if r.status_code not in (200, 201):
            err = myob_error(r)
            print(f"  MYOB rejected the quote for {customer} (HTTP {r.status_code}): {err}", flush=True)
            return jsonify({"error": err}), 400
        created = r.json()
        return jsonify(
            {
                "ok": True,
                "order_nbr": (created.get("OrderNbr") or {}).get("value"),
                "order_type": (created.get("OrderType") or {}).get("value"),
                "total": (created.get("OrderTotal") or {}).get("value"),
                "status": (created.get("Status") or {}).get("value"),
                "lines": [
                    {
                        "code": (d.get("InventoryID") or {}).get("value"),
                        "qty": (d.get("OrderQty") or {}).get("value"),
                        "price": (d.get("UnitPrice") or {}).get("value"),
                        "amount": (d.get("Amount") or {}).get("value"),
                    }
                    for d in created.get("Details", [])
                ],
            }
        )
    except Exception as exc:
        return jsonify({"error": str(exc)}), 400
