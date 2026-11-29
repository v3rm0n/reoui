from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
import time
import uuid
from contextlib import asynccontextmanager
from datetime import date as Date
from datetime import datetime, timedelta
from datetime import time as Time
from zoneinfo import ZoneInfo

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .config import Settings, archive_file
from .db import connect, enqueue, get_state, initialize, serialize_recording, serialize_recordings
from .live import LEASE_SECONDS, live_file, snapshot_file
from .media import cache_path
from .sharing import share_html


class Annotation(BaseModel):
    bookmarked: bool | None = None
    note: str | None = Field(default=None, max_length=5000)


class Login(BaseModel):
    token: str = Field(max_length=256)


class Share(BaseModel):
    expires_in: int = Field(default=7 * 86400, ge=3600, le=30 * 86400)


class Mapping(BaseModel):
    archive_camera_id: str


def summarize_camera_metadata(raw: dict) -> dict:
    host = raw.get("host") if isinstance(raw.get("host"), dict) else {}
    channel = raw.get("channel") if isinstance(raw.get("channel"), dict) else {}
    coverage = raw.get("coverage") if isinstance(raw.get("coverage"), dict) else {}
    dev = host.get("GetDevInfo", {}).get("DevInfo", {}) if isinstance(host.get("GetDevInfo"), dict) else {}
    net_port = host.get("GetNetPort", {}).get("NetPort", {}) if isinstance(host.get("GetNetPort"), dict) else {}
    local_link = (
        host.get("GetLocalLink", {}).get("LocalLink", {}) if isinstance(host.get("GetLocalLink"), dict) else {}
    )
    wifi = host.get("GetWifiSignal", {}) if isinstance(host.get("GetWifiSignal"), dict) else {}
    hdd_list = host.get("GetHddInfo", {}).get("HddInfo", []) if isinstance(host.get("GetHddInfo"), dict) else []
    hdd = []
    if isinstance(hdd_list, list):
        for entry in hdd_list:
            if not isinstance(entry, dict):
                continue
            hdd.append(
                {
                    "capacity_mb": entry.get("capacity"),
                    "size_mb": entry.get("size"),
                    "mount": bool(entry.get("mount")),
                    "format": bool(entry.get("format")),
                    "storage_type": entry.get("storageType"),
                }
            )
    clock_drift_seconds = None
    captured_at = raw.get("captured_at")
    time_block = host.get("GetTime", {}) if isinstance(host.get("GetTime"), dict) else {}
    t = time_block.get("Time") if isinstance(time_block.get("Time"), dict) else None
    if isinstance(captured_at, (int, float)) and isinstance(t, dict):
        try:
            from reolink_aio.typings import Reolink_timezone

            tz = Reolink_timezone.create_or_get(time_block)
            cam_dt = datetime(
                int(t["year"]),
                int(t["mon"]),
                int(t["day"]),
                int(t["hour"]),
                int(t["min"]),
                int(t["sec"]),
                tzinfo=tz,
            )
            clock_drift_seconds = round(cam_dt.timestamp() - captured_at, 1)
        except (KeyError, ValueError, TypeError):
            pass
    battery = (
        channel.get("GetBatteryInfo", {}).get("Battery", {})
        if isinstance(channel.get("GetBatteryInfo"), dict)
        else {}
    )
    rtsp_enable = net_port.get("rtspEnable")
    return {
        "has_metadata": bool(host),
        "captured_at": captured_at,
        "model": dev.get("model"),
        "firm_ver": dev.get("firmVer"),
        "hard_ver": dev.get("hardVer"),
        "rtsp_enabled": bool(rtsp_enable == 1) if rtsp_enable is not None else None,
        "rtsp_port": net_port.get("rtspPort"),
        "link_type": local_link.get("activeLink"),
        "wifi_signal": wifi.get("wifiSignal"),
        "hdd": hdd,
        "clock_drift_seconds": clock_drift_seconds,
        "battery_percent": battery.get("batteryPercent"),
        "coverage_collected": sum(1 for v in coverage.values() if v == "collected"),
        "coverage_total": len(coverage),
    }


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    initialize(settings)

    @asynccontextmanager
    async def lifespan(_app):
        yield

    app = FastAPI(
        title="ReoUI", version="0.1.0", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
    )

    def session_hash(token: str) -> str:
        # Changing the access token invalidates all previously issued sessions.
        return hmac.new(settings.auth_token.encode(), token.encode(), hashlib.sha256).hexdigest()

    def authorized(request: Request) -> bool:
        if not settings.auth_token:
            return True
        bearer = request.headers.get("authorization", "").removeprefix("Bearer ")
        if hmac.compare_digest(bearer.encode(), settings.auth_token.encode()):
            return True
        cookie = request.cookies.get("reoui_session", "")
        if not cookie:
            return False
        with connect(settings) as conn:
            return (
                conn.execute(
                    "SELECT 1 FROM auth_sessions WHERE token_hash=? AND expires_at>?",
                    (session_hash(cookie), time.time()),
                ).fetchone()
                is not None
            )

    @app.middleware("http")
    async def protection(request: Request, call_next):
        public_share = request.method in ("GET", "HEAD") and re.fullmatch(
            r"/api/shared/[A-Za-z0-9_-]{43}(?:/media/(?:original|proxy|poster))?", request.url.path
        )
        response = None
        if (
            request.url.path.startswith("/api/")
            and not public_share
            and request.url.path
            not in (
                "/api/session",
                "/api/login",
                "/api/health",
            )
        ):
            if not authorized(request):
                response = JSONResponse({"detail": "Sign in to view the archive"}, status_code=401)
        origin = request.headers.get("origin")
        expected_origin = settings.public_origin or f"{request.url.scheme}://{request.headers.get('host')}"
        permitted_origins = {expected_origin, *settings.allowed_origins}
        if request.method not in ("GET", "HEAD", "OPTIONS") and origin and origin not in permitted_origins:
            response = JSONResponse({"detail": "Cross-origin changes are not allowed"}, status_code=403)
        if response is None:
            response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        if request.url.path.startswith(("/api/", "/share/")):
            if not (
                request.url.path.startswith("/api/media/")
                and response.status_code == 200
                and "cache-control" in response.headers
            ):
                response.headers["Cache-Control"] = "no-store"
        if public_share or request.url.path.startswith("/share/"):
            response.headers["X-Robots-Tag"] = "noindex, nofollow, noarchive"
        return response

    @app.get("/api/health")
    def health():
        with connect(settings) as conn:
            conn.execute("SELECT 1")
        return {"status": "ok"}

    @app.get("/api/session")
    def session(request: Request):
        return {"authenticated": authorized(request), "auth_required": bool(settings.auth_token)}

    @app.post("/api/live/{camera_id}")
    def start_live(camera_id: str, stream: str = Query("sub")):
        if stream not in ("sub", "main"):
            raise HTTPException(422, "Stream must be 'sub' or 'main'")
        now = time.time()
        with connect(settings) as conn:
            conn.execute("BEGIN IMMEDIATE")
            camera = conn.execute(
                "SELECT * FROM cameras WHERE id=? AND device_host IS NOT NULL", (camera_id,)
            ).fetchone()
            if not camera:
                raise HTTPException(404, "No live camera connected to this archive")
            ports = json.loads(camera["metadata"]).get("host", {}).get("GetNetPort", {}).get("NetPort", {})
            if ports.get("rtspEnable") != 1:
                raise HTTPException(
                    409, "RTSP is not enabled or has not been discovered. Camera settings remain unchanged."
                )
            worker = get_state(conn, "worker", {})
            if worker.get("stopped") or now - worker.get("heartbeat", 0) > 30:
                raise HTTPException(503, "The live stream worker is offline")
            active = [
                r[0]
                for r in conn.execute(
                    "SELECT DISTINCT camera_id FROM live_viewers WHERE expires_at>?", (now,)
                )
            ]
            if camera_id not in active and len(active) >= 5:
                raise HTTPException(429, "Five cameras are already streaming")
            conn.execute(
                """INSERT INTO live_streams(camera_id,stream) VALUES(?,?) ON CONFLICT(camera_id)
                DO UPDATE SET
                  status=CASE WHEN status IN ('error','stopped') OR stream!=excluded.stream THEN 'pending' ELSE status END,
                  stream=excluded.stream,
                  error=NULL""",
                (camera_id, stream),
            )
            viewer = uuid.uuid4().hex
            conn.execute("INSERT INTO live_viewers VALUES(?,?,?)", (viewer, camera_id, now + LEASE_SECONDS))
        return {"viewer": viewer, "stream": stream}

    @app.post("/api/snapshots/{camera_id}")
    def request_snapshot(camera_id: str):
        now = time.time()
        with connect(settings) as conn:
            conn.execute("BEGIN IMMEDIATE")
            if not conn.execute(
                "SELECT 1 FROM cameras WHERE id=? AND device_host IS NOT NULL", (camera_id,)
            ).fetchone():
                raise HTTPException(404, "Camera not found")
            worker = get_state(conn, "worker", {})
            if worker.get("stopped") or now - worker.get("heartbeat", 0) > 30:
                raise HTTPException(503, "Snapshot worker is offline")
            conn.execute(
                """INSERT INTO live_snapshots(camera_id,status,requested_at) VALUES(?,'pending',?)
                ON CONFLICT(camera_id) DO UPDATE SET status='pending',requested_at=excluded.requested_at,error=NULL
                WHERE live_snapshots.status NOT IN ('pending','capturing') AND live_snapshots.requested_at<?""",
                (camera_id, now, now - 2),
            )
        return {"ok": True}

    @app.get("/api/snapshots/{camera_id}")
    def snapshot_status(camera_id: str):
        with connect(settings) as conn:
            row = conn.execute(
                "SELECT status,captured_at,error FROM live_snapshots WHERE camera_id=?", (camera_id,)
            ).fetchone()
            if not row:
                raise HTTPException(404, "Snapshot not requested")
            result = dict(row)
            result["url"] = (
                f"/api/snapshots/{camera_id}/image.jpg?t={row['captured_at']}" if row["captured_at"] else None
            )
            return result

    @app.get("/api/snapshots/{camera_id}/image.jpg")
    def snapshot_image(camera_id: str):
        try:
            path = snapshot_file(settings, camera_id)
        except ValueError:
            raise HTTPException(404, "Snapshot not found") from None
        if not path.is_file():
            raise HTTPException(404, "Snapshot not ready")
        return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "no-store"})

    @app.post("/api/live/{camera_id}/viewers/{viewer}")
    def renew_live(camera_id: str, viewer: str):
        with connect(settings) as conn:
            changed = conn.execute(
                "UPDATE live_viewers SET expires_at=? WHERE id=? AND camera_id=? AND expires_at>?",
                (time.time() + LEASE_SECONDS, viewer, camera_id, time.time()),
            ).rowcount
            if not changed:
                raise HTTPException(404, "Live viewing session expired. Reconnect to continue.")
        return {"ok": True}

    @app.delete("/api/live/{camera_id}/viewers/{viewer}")
    def stop_live(camera_id: str, viewer: str):
        with connect(settings) as conn:
            conn.execute("DELETE FROM live_viewers WHERE id=? AND camera_id=?", (viewer, camera_id))
        return {"ok": True}

    @app.get("/api/live/{camera_id}")
    def live_status(camera_id: str):
        with connect(settings) as conn:
            row = conn.execute("SELECT * FROM live_streams WHERE camera_id=?", (camera_id,)).fetchone()
            if not row:
                raise HTTPException(404, "Live stream not started")
            result = dict(row)
            result["playlist"] = (
                f"/api/live/{camera_id}/{row['generation']}/index.m3u8" if row["status"] == "ready" else None
            )
            return result

    @app.get("/api/live/{camera_id}/{generation}/{filename}")
    def live_asset(camera_id: str, generation: str, filename: str):
        with connect(settings) as conn:
            row = conn.execute(
                """SELECT 1 FROM live_streams s WHERE camera_id=? AND generation=?
                AND EXISTS(SELECT 1 FROM live_viewers v WHERE v.camera_id=s.camera_id AND expires_at>?)""",
                (camera_id, generation, time.time()),
            ).fetchone()
        if not row:
            raise HTTPException(404, "Live viewing session ended")
        try:
            path = live_file(settings, camera_id, generation, filename)
        except ValueError:
            raise HTTPException(404, "Live asset not found") from None
        if not path.is_file():
            raise HTTPException(404, "Live asset not ready")
        return FileResponse(
            path,
            media_type="application/vnd.apple.mpegurl" if filename.endswith(".m3u8") else "video/mp2t",
            headers={"Cache-Control": "no-store"},
        )

    @app.post("/api/login")
    def login(body: Login, request: Request):
        now = time.time()
        peer = request.client.host if request.client else "unknown"
        valid = bool(settings.auth_token) and hmac.compare_digest(
            body.token.encode(), settings.auth_token.encode()
        )
        with connect(settings) as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("DELETE FROM login_attempts WHERE reset_at<=?", (now,))
            attempt = conn.execute("SELECT failures FROM login_attempts WHERE peer=?", (peer,)).fetchone()
            if attempt and attempt["failures"] >= 10:
                return JSONResponse(
                    {"detail": "Too many sign-in attempts. Try again in five minutes."},
                    status_code=429,
                    headers={"Retry-After": "300"},
                )
            if not valid:
                conn.execute(
                    """INSERT INTO login_attempts VALUES(?,1,?) ON CONFLICT(peer)
                    DO UPDATE SET failures=failures+1""",
                    (peer, now + 300),
                )
                return JSONResponse({"detail": "Incorrect access token"}, status_code=401)
            conn.execute("DELETE FROM login_attempts WHERE peer=?", (peer,))
            conn.execute("DELETE FROM auth_sessions WHERE expires_at<=?", (now,))
            conn.execute(
                "DELETE FROM auth_sessions WHERE token_hash=?",
                (session_hash(request.cookies.get("reoui_session", "")),),
            )
            token = secrets.token_urlsafe(32)
            conn.execute("INSERT INTO auth_sessions VALUES(?,?)", (session_hash(token), now + 30 * 86400))
        response = JSONResponse({"authenticated": True})
        response.set_cookie(
            "reoui_session",
            token,
            httponly=True,
            samesite="strict",
            secure=settings.public_origin.startswith("https://") or request.url.scheme == "https",
            max_age=30 * 86400,
        )
        return response

    @app.post("/api/logout")
    def logout(request: Request):
        with connect(settings) as conn:
            conn.execute(
                "DELETE FROM auth_sessions WHERE token_hash=?",
                (session_hash(request.cookies.get("reoui_session", "")),),
            )
        response = JSONResponse({"authenticated": False})
        response.delete_cookie("reoui_session", httponly=True, samesite="strict")
        return response

    @app.post("/api/recordings/{rid}/shares", status_code=201)
    def create_share(rid: str, body: Share, request: Request):
        now = time.time()
        token = secrets.token_urlsafe(32)
        share_id = uuid.uuid4().hex
        expires_at = now + body.expires_in
        with connect(settings) as conn:
            if not conn.execute("SELECT 1 FROM recordings WHERE id=? AND available=1", (rid,)).fetchone():
                raise HTTPException(404, "Recording is unavailable")
            conn.execute(
                "INSERT INTO recording_shares VALUES(?,?,?,?,?)",
                (share_id, hashlib.sha256(token.encode()).hexdigest(), rid, now, expires_at),
            )
        origin = settings.public_origin or str(request.base_url).rstrip("/")
        return {"id": share_id, "url": f"{origin}/share/{token}", "expires_at": expires_at}

    @app.get("/api/recordings/{rid}/shares")
    def list_shares(rid: str):
        with connect(settings) as conn:
            return [
                dict(row)
                for row in conn.execute(
                    """SELECT id,created_at,expires_at FROM recording_shares
                WHERE recording_id=? AND expires_at>? ORDER BY created_at DESC""",
                    (rid, time.time()),
                )
            ]

    @app.delete("/api/recordings/{rid}/shares/{share_id}")
    def revoke_share(rid: str, share_id: str):
        with connect(settings) as conn:
            conn.execute("DELETE FROM recording_shares WHERE id=? AND recording_id=?", (share_id, rid))
        return {"revoked": True}

    def shared_recording(token: str):
        with connect(settings) as conn:
            row = conn.execute(
                """SELECT r.*,c.name AS camera_name,s.expires_at FROM recording_shares s
                JOIN recordings r ON r.id=s.recording_id JOIN cameras c ON c.id=r.camera_id
                WHERE s.token_hash=? AND s.expires_at>? AND r.available=1""",
                (hashlib.sha256(token.encode()).hexdigest(), time.time()),
            ).fetchone()
        if not row:
            raise HTTPException(404, "This share link is invalid, expired, or revoked")
        return row

    @app.get("/api/shared/{token}")
    def shared_details(token: str):
        row = shared_recording(token)
        # Only playback metadata: no archive paths, notes, camera connections, or jobs.
        result = {
            key: row[key] for key in ("camera_name", "start", "end", "duration", "video_codec", "expires_at")
        }
        result.update(poster=bool(row["poster"]), proxy=bool(row["proxy"]), timezone=settings.timezone)
        return result

    @app.api_route("/api/shared/{token}/media/{kind}", methods=["GET", "HEAD"])
    def shared_media(token: str, kind: str, download: bool = False):
        if kind not in ("original", "proxy", "poster"):
            raise HTTPException(404)
        row = shared_recording(token)
        return media(row["id"], kind, download)

    @app.get("/api/status")
    def status():
        with connect(settings) as conn:
            counts = dict(
                conn.execute("""SELECT COUNT(*) AS recordings,COALESCE(SUM(size),0) AS bytes,
                COALESCE(SUM(duration),0) AS seconds,MIN(local_day) AS first_day,MAX(local_day) AS last_day,
                COALESCE(SUM(poster),0) AS previews,COALESCE(SUM(status='error'),0) AS errors,
                COALESCE(SUM(status IN ('pending','processing')),0) AS pending
                FROM recordings WHERE available=1""").fetchone()
            )
            counts["cameras"] = conn.execute("SELECT COUNT(*) FROM cameras").fetchone()[0]
            counts["event_tagged"] = conn.execute(
                "SELECT COUNT(*) FROM recordings WHERE available=1 AND triggers_known=1"
            ).fetchone()[0]
            event_recovery = dict(
                conn.execute("""SELECT COUNT(*) AS searched_days,
                COALESCE(SUM(status='error'),0) AS failed_days,
                COALESCE(SUM(status='complete' AND recordings=0),0) AS empty_days
                FROM event_search_days""").fetchone()
            )
            event_recovery["total_days"] = conn.execute("""SELECT COUNT(*) FROM (
                SELECT DISTINCT r.camera_id,r.local_day FROM recordings r JOIN cameras c ON c.id=r.camera_id
                WHERE c.device_host IS NOT NULL AND r.available=1 AND r.local_day IS NOT NULL)""").fetchone()[0]
            cache = conn.execute("SELECT COALESCE(SUM(bytes),0) FROM cache_files").fetchone()[0]
            worker = get_state(conn, "worker", {})
            worker["online"] = bool(
                worker and not worker.get("stopped") and time.time() - worker.get("heartbeat", 0) < 15
            )
            return {
                "archive": str(settings.archive),
                "timezone": settings.timezone,
                "counts": counts,
                "source": get_state(conn, "source", {"available": None}),
                "scan": get_state(conn, "scan", {"status": "idle"}),
                "worker": worker,
                "collector": get_state(conn, "collector", {}),
                "event_recovery": event_recovery,
                "cache": {"bytes": cache, "budget": settings.cache_bytes},
                "read_only": True,
            }

    @app.get("/api/cameras")
    def cameras(include_metadata: bool = False):
        with connect(settings) as conn:
            rows = conn.execute("""SELECT c.*,COUNT(r.id) AS recordings,MAX(r.start) AS latest,
                COALESCE(SUM(r.size),0) AS bytes FROM cameras c
                LEFT JOIN recordings r ON c.id=r.camera_id AND r.available=1
                GROUP BY c.id ORDER BY c.name""").fetchall()
            result = []
            for row in rows:
                item = dict(row)
                item.pop("color", None)  # Legacy catalogs may still have this column.
                raw_meta = json.loads(item.pop("metadata") or "{}")
                item["summary"] = summarize_camera_metadata(raw_meta)
                if include_metadata:
                    item["metadata"] = raw_meta
                result.append(item)
            return result

    @app.get("/api/cameras/{camera_id}")
    def camera_detail(camera_id: str):
        with connect(settings) as conn:
            row = conn.execute(
                """SELECT c.*,COUNT(r.id) AS recordings,MAX(r.start) AS latest,
                COALESCE(SUM(r.size),0) AS bytes FROM cameras c
                LEFT JOIN recordings r ON c.id=r.camera_id AND r.available=1
                WHERE c.id=? GROUP BY c.id""",
                (camera_id,),
            ).fetchone()
            if not row:
                raise HTTPException(404, "Camera not found")
            item = dict(row)
            item.pop("color", None)
            raw_meta = json.loads(item["metadata"] or "{}")
            item["metadata"] = raw_meta
            item["summary"] = summarize_camera_metadata(raw_meta)
            return item

    @app.post("/api/cameras/{camera_id}/mapping")
    def mapping(camera_id: str, body: Mapping):
        with connect(settings) as conn:
            device = conn.execute(
                "SELECT * FROM cameras WHERE id=? AND device_host IS NOT NULL", (camera_id,)
            ).fetchone()
            archive = conn.execute(
                "SELECT * FROM cameras WHERE id=? AND device_host IS NULL", (body.archive_camera_id,)
            ).fetchone()
            if not device or not archive:
                raise HTTPException(400, "Choose a device and an unassigned archive folder")
            if device["folder"]:
                raise HTTPException(409, "This camera already has a mapped archive folder")
            conn.execute("UPDATE recordings SET camera_id=? WHERE camera_id=?", (camera_id, archive["id"]))
            conn.execute("UPDATE cameras SET folder=? WHERE id=?", (archive["folder"], camera_id))
            conn.execute("DELETE FROM cameras WHERE id=?", (archive["id"],))
        return {"mapped": True}

    def filters(
        camera: str | None,
        day: str | None,
        event: str | None,
        q: str | None,
        bookmarked: bool,
        time_start: int | None,
        time_end: int | None,
        has_note: bool = False,
    ):
        clauses = ["r.bookmarked=1" if bookmarked else "r.available=1"]
        params: list = []
        if has_note:
            clauses.append("r.note!=''")
        if camera:
            clauses.append("r.camera_id=?")
            params.append(camera)
        if (time_start is None) != (time_end is None):
            raise HTTPException(422, "Both time range boundaries are required")
        if time_start is not None and not day:
            raise HTTPException(422, "Choose a recording day for a time range")
        if day:
            try:
                date = Date.fromisoformat(day)
            except ValueError:
                raise HTTPException(422, "Date must be YYYY-MM-DD") from None
            if time_start is None:
                clauses.append("r.local_day=?")
                params.append(day)
            else:
                tz = ZoneInfo(settings.timezone)
                begin = datetime.combine(date, Time.min, tz).timestamp()
                finish = datetime.combine(date + timedelta(days=1), Time.min, tz).timestamp()
                if not begin <= time_start < time_end <= finish:
                    raise HTTPException(422, "Time range must be within the selected day")
                prev_day = (date - timedelta(days=1)).isoformat()
                clauses.append(
                    "r.local_day IN (?,?) AND r.start>=? AND r.start<? AND COALESCE(r.end,r.start+COALESCE(r.duration,1))>?"
                )
                params.extend((prev_day, day, begin - 86400, time_end, time_start))
        if event == "unknown":
            clauses.append("r.triggers_known=0")
        elif event:
            clauses.append("EXISTS(SELECT 1 FROM triggers t WHERE t.recording_id=r.id AND t.kind=?)")
            params.append(event)
        if q:
            clauses.append(
                "(r.filename LIKE ? ESCAPE '\\' OR r.note LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')"
            )
            escaped = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            params += [f"%{escaped}%"] * 3
        return clauses, params

    @app.get("/api/recordings")
    def recordings(
        camera: str | None = None,
        day: str | None = None,
        event: str | None = None,
        q: str | None = Query(None, max_length=200),
        bookmarked: bool = False,
        has_note: bool = False,
        time_start: int | None = Query(None, ge=0),
        time_end: int | None = Query(None, ge=0),
        cursor: str | None = None,
        limit: int = Query(36, ge=1, le=100),
    ):
        clauses, params = filters(camera, day, event, q, bookmarked, time_start, time_end, has_note)
        base_clauses, base_params = (
            filters(camera, day, None, q, bookmarked, time_start, time_end, has_note)
            if cursor is None
            else (None, None)
        )
        if cursor:
            try:
                stamp, rid = json.loads(base64.urlsafe_b64decode(cursor))
                if not isinstance(stamp, (int, float)) or not isinstance(rid, str):
                    raise ValueError
            except Exception:
                raise HTTPException(422, "Invalid page cursor") from None
            clauses.append("(COALESCE(r.start,r.mtime),r.id)<(?,?)")
            params += [stamp, rid]
        with connect(settings) as conn:
            rows = conn.execute(
                f"""SELECT r.*,c.name AS camera_name
                FROM recordings r JOIN cameras c ON c.id=r.camera_id WHERE {" AND ".join(clauses)}
                ORDER BY COALESCE(r.start,r.mtime) DESC,r.id DESC LIMIT ?""",
                (*params, limit + 1),
            ).fetchall()
            items = serialize_recordings(conn, rows[:limit])
            next_cursor = None
            if len(rows) > limit:
                last = rows[limit - 1]
                next_cursor = base64.urlsafe_b64encode(
                    json.dumps([last["start"] or last["mtime"], last["id"]]).encode()
                ).decode()
            result: dict = {"items": items, "next_cursor": next_cursor}
            if cursor is None and base_clauses is not None and base_params is not None:
                result["total"] = conn.execute(
                    f"SELECT COUNT(*) FROM recordings r JOIN cameras c ON c.id=r.camera_id WHERE {' AND '.join(clauses)}",
                    params,
                ).fetchone()[0]
                base_where = " AND ".join(base_clauses)
                all_count, unknown_count = conn.execute(
                    f"SELECT COUNT(*), COALESCE(SUM(r.triggers_known=0),0) "
                    f"FROM recordings r JOIN cameras c ON c.id=r.camera_id WHERE {base_where}",
                    base_params,
                ).fetchone()
                event_counts: dict[str, int] = {"all": all_count, "unknown": unknown_count}
                for kind, cnt in conn.execute(
                    f"""SELECT t.kind, COUNT(DISTINCT r.id)
                    FROM recordings r
                    JOIN cameras c ON c.id=r.camera_id
                    JOIN triggers t ON t.recording_id=r.id
                    WHERE {base_where}
                    GROUP BY t.kind""",
                    base_params,
                ):
                    event_counts[kind] = cnt
                result["event_counts"] = event_counts
            return result

    @app.get("/api/recordings/{rid}")
    def recording(rid: str):
        with connect(settings) as conn:
            row = conn.execute(
                """SELECT r.*,c.name AS camera_name
                FROM recordings r JOIN cameras c ON c.id=r.camera_id WHERE r.id=?""",
                (rid,),
            ).fetchone()
            if not row:
                raise HTTPException(404, "Recording not found")
            data = serialize_recording(conn, row)
            data["probe"] = json.loads(row["probe_json"] or "null")
            data["trigger_sources"] = [
                dict(r) for r in conn.execute("SELECT kind,source FROM triggers WHERE recording_id=?", (rid,))
            ]
            data["event_match"] = None
            history = conn.execute(
                "SELECT status,recordings FROM event_search_days WHERE camera_id=? AND day=?",
                (row["camera_id"], row["local_day"]),
            ).fetchone()
            data["event_recovery_status"] = (
                "recovered"
                if data["triggers_known"]
                else "pending"
                if not history
                else "search_failed"
                if history["status"] == "error"
                else "camera_history_unavailable"
                if history["recordings"] == 0
                else "no_reliable_match"
            )
            match = conn.execute(
                """SELECT d.start,d.end,d.captured_at,d.payload,m.offset_seconds
                FROM recording_event_matches m JOIN device_recordings d ON d.id=m.device_recording_id
                WHERE m.recording_id=?""",
                (rid,),
            ).fetchone()
            if match:
                data["event_match"] = dict(match)
                data["event_match"]["device_filename"] = json.loads(data["event_match"].pop("payload")).get(
                    "name"
                )
            data["jobs"] = [
                dict(r)
                for r in conn.execute(
                    "SELECT kind,status,error FROM jobs WHERE target=? ORDER BY id DESC LIMIT 5", (rid,)
                )
            ]
            return data

    @app.patch("/api/recordings/{rid}")
    def annotate(rid: str, body: Annotation):
        with connect(settings) as conn:
            if not conn.execute("SELECT 1 FROM recordings WHERE id=?", (rid,)).fetchone():
                raise HTTPException(404, "Recording not found")
            if body.bookmarked is not None:
                conn.execute("UPDATE recordings SET bookmarked=? WHERE id=?", (body.bookmarked, rid))
            if body.note is not None:
                conn.execute("UPDATE recordings SET note=? WHERE id=?", (body.note, rid))
        return {"saved": True}

    @app.post("/api/recordings/{rid}/prepare")
    def queue_prepare(rid: str, compatible: bool = True):
        with connect(settings) as conn:
            row = conn.execute("SELECT available FROM recordings WHERE id=?", (rid,)).fetchone()
            if not row:
                raise HTTPException(404, "Recording not found")
            if not row["available"]:
                raise HTTPException(409, "Recording source is unavailable")
        return {"job": enqueue(settings, "proxy" if compatible else "prepare", rid, priority=20)}

    @app.get("/api/dates")
    def dates(camera: str | None = None, bookmarked: bool = False):
        with connect(settings) as conn:
            return [
                dict(row)
                for row in conn.execute(
                    """SELECT local_day AS day,COUNT(*) AS count
                FROM recordings WHERE local_day IS NOT NULL
                AND (available=1 OR (? AND bookmarked=1)) AND (? IS NULL OR camera_id=?)
                GROUP BY local_day ORDER BY local_day DESC""",
                    (bookmarked, camera, camera),
                )
            ]

    @app.get("/api/timeline")
    def timeline(
        day: str,
        camera: str | None = None,
        event: str | None = None,
        q: str | None = Query(None, max_length=200),
        bookmarked: bool = False,
        has_note: bool = False,
    ):
        try:
            date = Date.fromisoformat(day)
        except ValueError:
            raise HTTPException(422, "Date must be YYYY-MM-DD") from None
        tz = ZoneInfo(settings.timezone)
        begin = datetime.combine(date, Time.min, tz).timestamp()
        finish = datetime.combine(date + timedelta(days=1), Time.min, tz).timestamp()
        step = (finish - begin) / 96
        prev_day = (date - timedelta(days=1)).isoformat()
        clauses, params = filters(camera, None, event, q, bookmarked, None, None, has_note)
        clauses.append(
            "r.local_day IN (?,?) AND r.start>=? AND r.start<? AND COALESCE(r.end,r.start+COALESCE(r.duration,1))>?"
        )
        params.extend((prev_day, day, begin - 86400, finish, begin))
        with connect(settings) as conn:
            rows = conn.execute(
                f"""SELECT r.camera_id,r.start,r.end,r.duration,r.id,r.triggers_known,
                EXISTS(SELECT 1 FROM triggers t WHERE t.recording_id=r.id AND t.kind!='timer') AS event
                FROM recordings r JOIN cameras c ON c.id=r.camera_id
                WHERE {" AND ".join(clauses)}""",
                params,
            ).fetchall()
            kinds_by_id: dict[str, list[str]] = {}
            if rows:
                rids = [r["id"] for r in rows]
                for i in range(0, len(rids), 500):
                    chunk = rids[i : i + 500]
                    placeholders = ",".join("?" for _ in chunk)
                    for rid, kind in conn.execute(
                        f"SELECT DISTINCT recording_id, kind FROM triggers "
                        f"WHERE recording_id IN ({placeholders}) AND kind!='timer'",
                        chunk,
                    ):
                        kinds_by_id.setdefault(rid, []).append(kind)
        lanes = {}
        for row in rows:
            lane = lanes.setdefault(
                row["camera_id"],
                {
                    "camera": row["camera_id"],
                    "bins": [0] * 96,
                    "events": [0] * 96,
                    "event_kinds": [{} for _ in range(96)],
                    "first": [None] * 96,
                },
            )
            lo = max(0, int((row["start"] - begin) / step))
            hi = min(95, int(((row["end"] or row["start"] + (row["duration"] or 1)) - begin - 0.001) / step))
            row_kinds = kinds_by_id.get(row["id"], ())
            for index in range(lo, hi + 1):
                lane["bins"][index] += 1
                lane["events"][index] += row["event"]
                for kind in row_kinds:
                    lane["event_kinds"][index][kind] = lane["event_kinds"][index].get(kind, 0) + 1
                lane["first"][index] = lane["first"][index] or row["id"]
        return {"start": begin, "end": finish, "lanes": list(lanes.values()), "bin_seconds": step}

    @app.api_route("/api/media/{rid}/{kind}", methods=["GET", "HEAD"])
    def media(rid: str, kind: str, download: bool = False, v: str | None = None):
        if kind not in ("original", "poster", "sprite", "proxy"):
            raise HTTPException(404)
        with connect(settings) as conn:
            row = conn.execute("SELECT * FROM recordings WHERE id=?", (rid,)).fetchone()
            if not row:
                raise HTTPException(404, "Recording not found")
            if kind == "proxy":
                now = time.time()
                cached = conn.execute(
                    "SELECT accessed_at FROM cache_files WHERE recording_id=? AND kind='proxy'",
                    (rid,),
                ).fetchone()
                if cached is not None and (now - cached[0]) > 300:
                    conn.execute(
                        "UPDATE cache_files SET accessed_at=? WHERE recording_id=? AND kind='proxy'",
                        (now, rid),
                    )
        try:
            path = (
                archive_file(settings, row["path"]) if kind == "original" else cache_path(settings, rid, kind)
            )
            if not path.is_file():
                raise HTTPException(404, "Media is unavailable or not prepared yet")
        except (OSError, ValueError):
            raise HTTPException(404, "Source is unavailable") from None
        cache_header = "private, max-age=86400, immutable" if v else "private, max-age=3600"
        return FileResponse(
            path,
            media_type="image/jpeg" if kind in ("poster", "sprite") else "video/mp4",
            filename=row["filename"] if download else None,
            headers={"Cache-Control": cache_header},
        )

    @app.get("/api/shares")
    def all_shares():
        now = time.time()
        with connect(settings) as conn:
            rows = conn.execute(
                """SELECT s.id, s.recording_id, s.created_at, s.expires_at,
                r.camera_id, r.filename, r.start, r.local_day, c.name AS camera_name
                FROM recording_shares s
                JOIN recordings r ON r.id = s.recording_id
                JOIN cameras c ON c.id = r.camera_id
                WHERE s.expires_at > ?
                ORDER BY s.created_at DESC""",
                (now,),
            ).fetchall()
        return [dict(row) for row in rows]

    @app.delete("/api/shares/{share_id}")
    def revoke_share_by_id(share_id: str):
        with connect(settings) as conn:
            deleted = conn.execute("DELETE FROM recording_shares WHERE id=?", (share_id,)).rowcount
        if not deleted:
            raise HTTPException(404, "Share link not found")
        return {"revoked": True}

    @app.post("/api/index")
    def index():
        return {"job": enqueue(settings, "scan", priority=10)}

    if settings.web.is_dir():
        app.mount("/assets", StaticFiles(directory=settings.web / "assets"), name="assets")

        @app.api_route("/share/{token}", methods=["GET", "HEAD"])
        def share_page(token: str, request: Request):
            template = (settings.web / "index.html").read_text()
            try:
                row = shared_recording(token)
            except HTTPException as exc:
                if exc.status_code != 404:
                    raise
                # Keep the SPA's friendly unavailable page, without recording metadata.
                return HTMLResponse(template, status_code=404)
            origin = settings.public_origin or str(request.base_url).rstrip("/")
            return HTMLResponse(share_html(template, row, token, origin, settings))

        @app.get("/{path:path}")
        def frontend(path: str):
            if path.startswith("api/"):
                raise HTTPException(404)
            return FileResponse(settings.web / "index.html", headers={"Cache-Control": "no-cache"})

    return app
