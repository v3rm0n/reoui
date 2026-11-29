import time

from fastapi.testclient import TestClient

from reoui.api import create_app
from reoui.config import Settings
from reoui.db import connect, initialize
from reoui.live import LiveManager
from reoui.media import cache_path


def test_poster_request_does_not_update_accessed_at_and_proxy_throttles(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    rid = "a" * 24
    poster = cache_path(settings, rid, "poster")
    poster.parent.mkdir(parents=True, exist_ok=True)
    poster.write_bytes(b"fake-jpg")
    proxy = cache_path(settings, rid, "proxy")
    proxy.write_bytes(b"fake-mp4")

    old_ts = 1000.0
    fresh_ts = time.time() - 10
    with connect(settings) as conn:
        conn.execute("INSERT INTO cameras(id,name) VALUES('cam1','Driveway')")
        conn.execute(
            "INSERT INTO recordings(id,path,filename,camera_id,size,mtime,indexed_at) "
            "VALUES(?,'a.mp4','a.mp4','cam1',10,100,100)",
            (rid,),
        )
        conn.execute("INSERT INTO cache_files VALUES(?,'poster',8,?)", (rid, old_ts))
        conn.execute("INSERT INTO cache_files VALUES(?,'proxy',8,?)", (rid, fresh_ts))

    client = TestClient(create_app(settings))
    assert client.get(f"/api/media/{rid}/poster").status_code == 200
    assert client.get(f"/api/media/{rid}/proxy").status_code == 200

    with connect(settings) as conn:
        poster_at = conn.execute(
            "SELECT accessed_at FROM cache_files WHERE recording_id=? AND kind='poster'", (rid,)
        ).fetchone()[0]
        proxy_at = conn.execute(
            "SELECT accessed_at FROM cache_files WHERE recording_id=? AND kind='proxy'", (rid,)
        ).fetchone()[0]
        assert poster_at == old_ts
        assert proxy_at == fresh_ts

        # Make proxy accessed_at stale (> 5 min old) -> next request updates it
        conn.execute(
            "UPDATE cache_files SET accessed_at=? WHERE recording_id=? AND kind='proxy'",
            (old_ts, rid),
        )

    assert client.get(f"/api/media/{rid}/proxy").status_code == 200
    with connect(settings) as conn:
        updated_proxy_at = conn.execute(
            "SELECT accessed_at FROM cache_files WHERE recording_id=? AND kind='proxy'", (rid,)
        ).fetchone()[0]
    assert updated_proxy_at > old_ts


def test_live_manager_deduplicates_ready_state_writes(tmp_path, monkeypatch):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    cid = "b" * 24
    with connect(settings) as conn:
        conn.execute("INSERT INTO cameras(id,name) VALUES(?,'Cam')", (cid,))
        conn.execute("INSERT INTO live_streams(camera_id,status) VALUES(?,'starting')", (cid,))

    mgr = LiveManager(settings)
    writes = []
    orig_connect = __import__("reoui.live", fromlist=["connect"]).connect

    def counting_connect(s):
        writes.append(1)
        return orig_connect(s)

    monkeypatch.setattr("reoui.live.connect", counting_connect)
    mgr.state(cid, "ready")
    mgr.state(cid, "ready")
    mgr.state(cid, "ready")
    assert len(writes) == 1
