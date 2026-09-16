"""
MYOB connection: one logged-in session to MYOB Advanced, and readable errors.
"""

import atexit
import threading
import time

import requests

from .config import (
    ENTITY,
    MYOB_AUTH_MODE,
    MYOB_BASE_URL,
    MYOB_BRANCH,
    MYOB_CLIENT_ID,
    MYOB_CLIENT_SECRET,
    MYOB_COMPANY,
    MYOB_PASSWORD,
    MYOB_USERNAME,
)


class Myob:
    """Holds one logged-in session to MYOB Advanced."""

    def __init__(self):
        self.session = requests.Session()
        self.token = None
        self.token_expires = 0
        self.lock = threading.Lock()

    # -- oauth (client + user credentials) ---------------------------------
    def _get_token(self):
        # MYOB shows the client ID as "<id>@<company>"; accept it with or without the suffix.
        client_id = MYOB_CLIENT_ID
        if MYOB_COMPANY and "@" not in client_id:
            client_id = f"{client_id}@{MYOB_COMPANY}"
        r = self.session.post(
            f"{MYOB_BASE_URL}/identity/connect/token",
            data={
                "grant_type": "password",
                "client_id": client_id,
                "client_secret": MYOB_CLIENT_SECRET,
                "username": MYOB_USERNAME,
                "password": MYOB_PASSWORD,
                "scope": "api",
            },
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=60,
        )
        r.raise_for_status()
        data = r.json()
        self.token = data["access_token"]
        self.token_expires = time.time() + int(data.get("expires_in", 3600)) - 60

    # -- cookie login (username / password / company) -----------------------
    def _cookie_login(self):
        body = {"name": MYOB_USERNAME, "password": MYOB_PASSWORD}
        if MYOB_COMPANY:
            body["company"] = MYOB_COMPANY
        if MYOB_BRANCH:
            body["branch"] = MYOB_BRANCH
        r = self.session.post(
            f"{MYOB_BASE_URL}/entity/auth/login", json=body, timeout=60
        )
        r.raise_for_status()
        self.token_expires = time.time() + 20 * 60

    def connect(self, force=False):
        with self.lock:
            if not force and time.time() < self.token_expires:
                return
            # MYOB allows each user only a few API logins at once, so the old session is
            # ended before a new one starts.
            self._end_session()
            if MYOB_AUTH_MODE == "oauth":
                self._get_token()
            else:
                self._cookie_login()

    def _end_session(self):
        if not self.token_expires:
            return
        try:
            headers = {"Authorization": f"Bearer {self.token}"} if MYOB_AUTH_MODE == "oauth" and self.token else {}
            self.session.post(f"{MYOB_BASE_URL}/entity/auth/logout", headers=headers, timeout=15)
        except Exception:
            pass
        self.token, self.token_expires = None, 0

    def logout(self):
        """Give the API login back to MYOB (called when the app closes)."""
        with self.lock:
            self._end_session()

    def call(self, method, path, retry=True, **kwargs):
        self.connect()
        headers = kwargs.pop("headers", {})
        headers["Accept"] = "application/json"
        if MYOB_AUTH_MODE == "oauth":
            headers["Authorization"] = f"Bearer {self.token}"
        url = path if path.startswith("http") else f"{ENTITY}/{path.lstrip('/')}"
        r = self.session.request(
            method, url, headers=headers, timeout=180, **kwargs
        )
        if r.status_code in (401, 403) and retry:
            self.connect(force=True)
            return self.call(method, path, retry=False, headers=headers, **kwargs)
        return r


myob = Myob()
atexit.register(myob.logout)  # give the MYOB API login back when the app closes


def myob_error(r):
    """Turn a MYOB error response into something readable: the message plus every
    field MYOB flagged, on the record itself and on each of its lines."""
    try:
        data = r.json()
    except Exception:
        return r.text[:400] or f"HTTP {r.status_code}"
    if not isinstance(data, dict):
        return r.text[:400] or f"HTTP {r.status_code}"
    parts = []
    msg = data.get("exceptionMessage") or data.get("message") or ""
    if msg:
        parts.append(msg)
    for k, v in (data.get("modelState") or {}).items():
        parts.append(f"{k}: {', '.join(v)}")
    # A rejected record comes back with "error" set on the offending fields and lines.
    for k, v in data.items():
        if isinstance(v, dict) and v.get("error"):
            parts.append(f"{k}: {v['error']}")
    for n, line in enumerate(data.get("Details") or [], 1):
        if not isinstance(line, dict):
            continue
        errs = [line["error"]] if line.get("error") else []
        errs += [f"{k}: {v['error']}" for k, v in line.items() if isinstance(v, dict) and v.get("error")]
        if errs:
            code = (line.get("InventoryID") or {}).get("value") or "?"
            parts.append(f"line {n} ({code}): " + "; ".join(errs))
    if not parts and data.get("error"):
        parts.append(str(data["error"]))
    return " | ".join(parts) or r.text[:400] or f"HTTP {r.status_code}"
