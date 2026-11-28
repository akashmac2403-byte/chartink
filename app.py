import asyncio
import csv
import hashlib
import hmac
import io
import os
import secrets
from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path
from urllib.parse import urlencode

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse

from scanner import WINDOWS, connect, now, scanner

PASSWORD = os.getenv("SCANNER_PASSWORD", "")
SECRET = os.getenv("SESSION_SECRET", "")
CLIENT_ID = os.getenv("UPSTOX_CLIENT_ID", "")
CLIENT_SECRET = os.getenv("UPSTOX_CLIENT_SECRET", "")
REDIRECT = os.getenv("UPSTOX_REDIRECT_URI", "")
if not PASSWORD or not SECRET:
    raise RuntimeError("Set SCANNER_PASSWORD and SESSION_SECRET before startup")


def signed(value):
    return value + "." + hmac.new(SECRET.encode(), value.encode(), hashlib.sha256).hexdigest()


def verified(value):
    if not value or "." not in value:
        return None
    raw, signature = value.rsplit(".", 1)
    return raw if hmac.compare_digest(signed(raw).rsplit(".", 1)[1], signature) else None


def owner(request):
    if verified(request.cookies.get("scanner_session")) != "owner":
        raise HTTPException(401, "Sign in to scanner")


@asynccontextmanager
async def lifespan(app):
    with connect():
        pass
    task = asyncio.create_task(scanner.loop())
    yield
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None)


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/")
def home():
    return FileResponse(Path(__file__).parent / "static" / "index.html")


@app.post("/api/login")
async def login(request: Request):
    body = await request.json()
    if not hmac.compare_digest(str(body.get("password", "")), PASSWORD):
        raise HTTPException(401, "Incorrect password")
    response = JSONResponse({"ok": True})
    response.set_cookie("scanner_session", signed("owner"), httponly=True, secure=request.url.scheme == "https",
                        samesite="lax", max_age=86400)
    return response


@app.post("/api/logout")
def logout():
    response = JSONResponse({"ok": True})
    response.delete_cookie("scanner_session")
    return response


@app.get("/auth/upstox")
def upstox(request: Request):
    owner(request)
    if not all((CLIENT_ID, CLIENT_SECRET, REDIRECT)):
        raise HTTPException(503, "Set UPSTOX_CLIENT_ID, UPSTOX_CLIENT_SECRET, UPSTOX_REDIRECT_URI")
    nonce = secrets.token_urlsafe(24)
    params = urlencode({"response_type": "code", "client_id": CLIENT_ID, "redirect_uri": REDIRECT,
                        "state": nonce})
    response = RedirectResponse("https://api.upstox.com/v2/login/authorization/dialog?" + params)
    response.set_cookie("oauth_state", signed(nonce), httponly=True, secure=request.url.scheme == "https",
                        samesite="lax", max_age=600)
    return response


@app.get("/auth/callback")
async def callback(request: Request, code: str = "", state: str = ""):
    owner(request)
    if not code or verified(request.cookies.get("oauth_state")) != state:
        raise HTTPException(400, "Invalid OAuth state or missing code. Start login again.")
    async with httpx.AsyncClient(timeout=20) as client:
        response = await client.post("https://api.upstox.com/v2/login/authorization/token",
            data={"code": code, "client_id": CLIENT_ID, "client_secret": CLIENT_SECRET,
                  "redirect_uri": REDIRECT, "grant_type": "authorization_code"},
            headers={"Accept": "application/json"})
        if response.status_code != 200:
            raise HTTPException(502, "Upstox token exchange failed. Check app key and exact redirect URL.")
        token = response.json().get("access_token")
        if not token:
            raise HTTPException(502, "Upstox returned no access token")
    scanner.token = token
    scanner.token_day = now().date().isoformat()
    scanner.status = "Connected · scanning scheduled candles"
    result = RedirectResponse("/", status_code=303)
    result.delete_cookie("oauth_state")
    return result


@app.get("/api/status")
def status(request: Request):
    owner(request)
    today = now().date().isoformat()
    with connect() as db:
        scans = [dict(r) for r in db.execute("SELECT * FROM scans WHERE date=? ORDER BY candle_till", (today,))]
        count = db.execute("SELECT count(*) FROM signals WHERE date=?", (today,)).fetchone()[0]
    return {"date": today, "time_ist": now().strftime("%H:%M:%S"), "connected": scanner.authorized(),
            "configured": all((CLIENT_ID, CLIENT_SECRET, REDIRECT)), "running": scanner.running,
            "status": scanner.status, "total": scanner.total, "progress": scanner.progress,
            "errors": scanner.errors, "last_error": scanner.last_error, "matches": count,
            "scans": scans, "windows": WINDOWS}


@app.get("/api/signals")
def signals(request: Request, day: str = "", till: str = "all"):
    owner(request)
    day = day or now().date().isoformat()
    try:
        date.fromisoformat(day)
    except ValueError:
        raise HTTPException(400, "Invalid date")
    if till != "all" and till not in WINDOWS:
        raise HTTPException(400, "Invalid candle window")
    query = "SELECT * FROM signals WHERE date=?"
    args = [day]
    if till != "all":
        query += " AND candle_till=?"
        args.append(till)
    with connect() as db:
        rows = [dict(r) for r in db.execute(query + " ORDER BY candle_till, symbol", args)]
    return {"rows": rows}


@app.get("/api/export")
def export(request: Request, day: str = ""):
    owner(request)
    day = day or now().date().isoformat()
    try:
        date.fromisoformat(day)
    except ValueError:
        raise HTTPException(400, "Invalid date")
    with connect() as db:
        rows = [dict(r) for r in db.execute("SELECT * FROM signals WHERE date=? ORDER BY candle_till,symbol", (day,))]
    columns = ["date", "candle_till", "symbol", "instrument_key", "close", "volume",
               "daily_ema20", "daily_vol_sma20", "prior_5d_high", "candle_high",
               "candle_open", "prev_5m_close", "detected_at"]
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=columns)
    writer.writeheader()
    writer.writerows(rows)
    return StreamingResponse(iter([output.getvalue()]), media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="fo-scanner-{day}.csv"'})
