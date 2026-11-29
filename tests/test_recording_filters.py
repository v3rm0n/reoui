from fastapi.testclient import TestClient

from reoui.api import create_app
from reoui.config import Settings
from reoui.db import connect, initialize


def test_recordings_returns_total_event_counts_and_has_note_filter(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    with connect(settings) as conn:
        conn.execute("INSERT INTO cameras(id,name) VALUES('cam1','Driveway')")
        conn.execute(
            "INSERT INTO recordings(id,path,filename,camera_id,size,mtime,start,local_day,triggers_known,note,indexed_at) "
            "VALUES('r1','a.mp4','a.mp4','cam1',10,100,100,'2026-11-29',1,'Delivery guy',100)"
        )
        conn.execute(
            "INSERT INTO recordings(id,path,filename,camera_id,size,mtime,start,local_day,triggers_known,note,indexed_at) "
            "VALUES('r2','b.mp4','b.mp4','cam1',10,110,110,'2026-11-29',1,'',100)"
        )
        conn.execute(
            "INSERT INTO recordings(id,path,filename,camera_id,size,mtime,start,local_day,triggers_known,note,indexed_at) "
            "VALUES('r3','c.mp4','c.mp4','cam1',10,120,120,'2026-11-29',0,'',100)"
        )
        conn.execute("INSERT INTO triggers VALUES('r1','person','filename')")
        conn.execute("INSERT INTO triggers VALUES('r2','vehicle','filename')")

    client = TestClient(create_app(settings))
    res = client.get("/api/recordings", params={"day": "2026-11-29"})
    assert res.status_code == 200
    body = res.json()
    assert body["total"] == 3
    assert body["event_counts"]["all"] == 3
    assert body["event_counts"]["person"] == 1
    assert body["event_counts"]["vehicle"] == 1
    assert body["event_counts"]["unknown"] == 1

    # Filter by has_note
    noted = client.get("/api/recordings", params={"day": "2026-11-29", "has_note": "true"})
    assert noted.status_code == 200
    assert noted.json()["total"] == 1
    assert [r["id"] for r in noted.json()["items"]] == ["r1"]
