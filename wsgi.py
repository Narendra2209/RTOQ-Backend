"""
Entry point for a WSGI server (gunicorn on Render).

`python server.py` loads the item catalogue before it starts serving. Gunicorn never
runs that file, it imports this one, so the same loading happens here.
"""

from quote_bridge import store
from quote_bridge.routes import app

store.load_items()
print(f"  Quote Bridge: {len(store._items)} item codes loaded", flush=True)

__all__ = ["app"]
