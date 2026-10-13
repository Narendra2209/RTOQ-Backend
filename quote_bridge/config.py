"""
Settings and file locations.

Settings come from backend/.env (or the real environment, which wins).
"""

import os
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BACKEND_DIR / "data"
# The page's folder sits next to this one: RTOQ-Frontend in the split repos, frontend
# in the original single-folder layout.
FRONTEND_DIR = next(
    (d for d in (BACKEND_DIR.parent / "RTOQ-Frontend", BACKEND_DIR.parent / "frontend") if d.is_dir()),
    BACKEND_DIR.parent / "frontend",
)
FRONTEND_DIST = FRONTEND_DIR / "build"

ITEMS_CACHE = DATA_DIR / "items.json"
ITEMS_CSV = DATA_DIR / "items.csv"
SYNONYMS_CSV = DATA_DIR / "synonyms.csv"
# A copy of every uploaded document. On Render this folder is wiped by each deploy.
UPLOADS_DIR = DATA_DIR / "uploads"

try:
    from dotenv import load_dotenv

    load_dotenv(BACKEND_DIR / ".env")
except ImportError:
    pass


# --------------------------------------------------------------------------
# Settings
# --------------------------------------------------------------------------

def cfg(key, default=""):
    return os.environ.get(key, default).strip()


MYOB_BASE_URL = cfg("MYOB_BASE_URL").rstrip("/")
MYOB_AUTH_MODE = cfg("MYOB_AUTH_MODE", "cookie").lower()
MYOB_ENDPOINT_VERSION = cfg("MYOB_ENDPOINT_VERSION", "20.200.001")
MYOB_USERNAME = cfg("MYOB_USERNAME")
MYOB_PASSWORD = cfg("MYOB_PASSWORD")
MYOB_COMPANY = cfg("MYOB_COMPANY")
MYOB_BRANCH = cfg("MYOB_BRANCH")
MYOB_WAREHOUSE = cfg("MYOB_WAREHOUSE")
MYOB_CLIENT_ID = cfg("MYOB_CLIENT_ID")
MYOB_CLIENT_SECRET = cfg("MYOB_CLIENT_SECRET")
QUOTE_ORDER_TYPE = cfg("QUOTE_ORDER_TYPE", "QT")

# The page's own address when it is served from somewhere else (on Render it is a
# static site on its own domain, so the browser treats every /api call as cross-origin
# and the answers need to say that address is allowed). Comma-separated for more than
# one. Blank locally, where the page and the API already share an origin.
FRONTEND_ORIGINS = [
    o.strip().rstrip("/") for o in cfg("FRONTEND_ORIGIN").split(",") if o.strip()
]

# Where the backend listens. The React page (frontend, port 3435) passes /api calls here.
BACKEND_PORT = int(cfg("BACKEND_PORT", "2324") or "2324")

ENTITY = f"{MYOB_BASE_URL}/entity/Default/{MYOB_ENDPOINT_VERSION}"
