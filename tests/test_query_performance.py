from datetime import datetime
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient

from reoui.api import create_app
from reoui.config import Settings
from reoui.db import connect, initialize, serialize_recording, serialize_recordings


def test_query_plans_use_expression_and_partial_indexes(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    with connect(settings) as conn:
        pending_plan = " ".join(
            r["detail"]
            for r in conn.execute(
                "EXPLAIN QUERY PLAN SELECT id FROM recordings WHERE status='pending' AND available=1 "
                "ORDER BY COALESCE(start,mtime) DESC LIMIT 1"
            ).fetchall()
        )
        assert "recordings_pending" in pending_plan

        day_plan = " ".join(
            r["detail"]
            for r in conn.execute(
                "EXPLAIN QUERY PLAN SELECT r.* FROM recordings r WHERE r.available=1 AND r.local_day=? "
                "ORDER BY COALESCE(r.start,r.mtime) DESC, r.id DESC LIMIT 36",
                ("2026-11-29",),
            ).fetchall()
        )
        assert "recordings_day_sort" in day_plan


def test_serialize_recordings_batches_triggers(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    with connect(settings) as conn:
        conn.execute("INSERT INTO cameras(id,name) VALUES('cam1','Driveway')")
        for idx in range(3):
            conn.execute(
                "INSERT INTO recordings(id,path,filename,camera_id,size,mtime,indexed_at) VALUES(?,?,?,?,?,?,?)",
                (f"r{idx}", f"r{idx}.mp4", f"r{idx}.mp4", "cam1", 100, 1000 + idx, 1000),
            )
        conn.execute("INSERT INTO triggers VALUES('r0','person','filename')")
        conn.execute("INSERT INTO triggers VALUES('r0','vehicle','device_recording_time_match')")
        conn.execute("INSERT INTO triggers VALUES('r2','motion','filename')")

        rows = conn.execute("SELECT * FROM recordings ORDER BY id").fetchall()
        batched = serialize_recordings(conn, rows)
        single = [serialize_recording(conn, row) for row in rows]

    assert batched == single
    assert batched[0]["triggers"] == ["person", "vehicle"]
    assert batched[1]["triggers"] == []
    assert batched[2]["triggers"] == ["motion"]


def test_timeline_includes_midnight_crossing_clip(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    tz = ZoneInfo(settings.timezone)
    # Clip starts at 23:59:30 on 2026-11-28 and runs 60 seconds into 2026-11-29
    start_ts = datetime(2026, 11, 28, 23, 59, 30, tzinfo=tz).timestamp()
    end_ts = start_ts + 60
    with connect(settings) as conn:
        conn.execute("INSERT INTO cameras(id,name) VALUES('cam1','Driveway')")
        conn.execute(
            "INSERT INTO recordings(id,path,filename,camera_id,size,mtime,start,end,local_day,duration,indexed_at) "
            "VALUES('r_mid','mid.mp4','mid.mp4','cam1',100,?,?,?,?,?,?)",
            (start_ts, start_ts, end_ts, "2026-11-28", 60.0, start_ts),
        )

    client = TestClient(create_app(settings))
    res = client.get("/api/timeline", params={"day": "2026-11-29"})
    assert res.status_code == 200
    lanes = res.json()["lanes"]
    assert len(lanes) == 1
    assert lanes[0]["bins"][0] == 1
