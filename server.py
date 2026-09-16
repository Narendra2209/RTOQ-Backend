"""
Quote Bridge - backend server.

Reads a quote request or roof report (PDF) on this computer, pulls out the line items,
matches them to MYOB Advanced inventory codes, and creates a Quote in MYOB.

Run:  python server.py     (API on http://127.0.0.1:2324)
then start the page in ../frontend (npm run dev) and open http://127.0.0.1:3435;
run.bat does all of it.
"""

from quote_bridge import store
from quote_bridge.config import BACKEND_PORT, FRONTEND_DIST
from quote_bridge.routes import app

if __name__ == "__main__":
    store.load_items()
    print(f"\n  Quote Bridge backend running at http://127.0.0.1:{BACKEND_PORT}")
    print(f"  Item catalogue: {len(store._items)} codes loaded\n")
    if not (FRONTEND_DIST / "index.html").is_file():
        print("  The frontend is not built yet: run `npm install` then `npm run build` in frontend\\\n")
    app.run(host="127.0.0.1", port=BACKEND_PORT, debug=False)
