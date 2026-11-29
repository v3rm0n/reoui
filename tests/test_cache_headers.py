from fastapi.testclient import TestClient

from reoui.api import create_app
from reoui.config import Settings
from reoui.db import connect, initialize
from reoui.media import cache_path


def test_media_cache_control_preserved_while_json_and_shared_stay_no_store(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    rid = "c" * 24
    poster = cache_path(settings, rid, "poster")
    poster.parent.mkdir(parents=True, exist_ok=True)
    poster.write_bytes(b"fake-jpg")

    with connect(settings) as conn:
        conn.execute("INSERT INTO cameras(id,name) VALUES('cam1','Driveway')")
        conn.execute(
            "INSERT INTO recordings(id,path,filename,camera_id,size,mtime,poster,indexed_at) "
            "VALUES(?,'a.mp4','a.mp4','cam1',10,100,1,100)",
            (rid,),
        )

    client = TestClient(create_app(settings))

    # Authenticated media without ?v=
    res_plain = client.get(f"/api/media/{rid}/poster")
    assert res_plain.status_code == 200
    assert res_plain.headers["cache-control"] == "private, max-age=3600"

    # Authenticated media with ?v=
    res_versioned = client.get(f"/api/media/{rid}/poster", params={"v": "100"})
    assert res_versioned.status_code == 200
    assert res_versioned.headers["cache-control"] == "private, max-age=86400, immutable"

    # Missing media stays no-store
    res_missing = client.get(f"/api/media/{rid}/sprite")
    assert res_missing.status_code == 404
    assert res_missing.headers["cache-control"] == "no-store"

    # JSON API stays no-store
    res_json = client.get("/api/status")
    assert res_json.status_code == 200
    assert res_json.headers["cache-control"] == "no-store"

    # Public share media stays no-store
    share = client.post(f"/api/recordings/{rid}/shares", json={"expires_in_hours": 24})
    assert share.status_code == 201
    token = share.json()["url"].rsplit("/", 1)[-1]
    res_shared = client.get(f"/api/shared/{token}/media/poster")
    assert res_shared.status_code == 200
    assert res_shared.headers["cache-control"] == "no-store"
