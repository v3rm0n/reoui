import time

from fastapi.testclient import TestClient

from reoui.api import create_app
from reoui.config import Settings
from reoui.db import connect, initialize


def test_list_and_revoke_all_active_shares(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    rid = "d" * 24
    now = time.time()
    with connect(settings) as conn:
        conn.execute("INSERT INTO cameras(id,name) VALUES('cam1','Front Porch')")
        conn.execute(
            "INSERT INTO recordings(id,path,filename,camera_id,size,mtime,start,local_day,indexed_at) "
            "VALUES(?,'a.mp4','a.mp4','cam1',10,100,?,'2026-11-29',100)",
            (rid, now - 600),
        )
        # Expired share must not appear in GET /api/shares
        conn.execute(
            "INSERT INTO recording_shares VALUES('expired-id','expired-hash',?,?,?)",
            (rid, now - 7200, now - 60),
        )

    client = TestClient(create_app(settings))
    created = client.post(f"/api/recordings/{rid}/shares", json={"expires_in_hours": 24})
    assert created.status_code == 201
    share_id = created.json()["id"]

    res = client.get("/api/shares")
    assert res.status_code == 200
    items = res.json()
    assert len(items) == 1
    assert items[0]["id"] == share_id
    assert items[0]["camera_name"] == "Front Porch"
    assert items[0]["recording_id"] == rid
    assert items[0]["local_day"] == "2026-11-29"

    revoked = client.delete(f"/api/shares/{share_id}")
    assert revoked.status_code == 200
    assert client.get("/api/shares").json() == []
    assert client.delete(f"/api/shares/{share_id}").status_code == 404
