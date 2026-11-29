import json
import time

from fastapi.testclient import TestClient

from reoui.api import create_app
from reoui.config import Settings
from reoui.db import connect, initialize, set_state
from reoui.live import live_command


def test_live_command_supports_sub_and_main_streams(tmp_path):
    camera = {
        "channel": 0,
        "metadata": json.dumps({"host": {"GetNetPort": {"NetPort": {"rtspEnable": 1, "rtspPort": 554}}}}),
    }
    config = {"host": "192.168.1.50", "username": "viewer", "password": "secret"}

    sub_cmd = live_command(config, camera, tmp_path, stream="sub")
    main_cmd = live_command(config, camera, tmp_path, stream="main")

    assert any(arg.endswith("/Preview_01_sub") for arg in sub_cmd)
    assert any(arg.endswith("/Preview_01_main") for arg in main_cmd)


def test_start_live_persists_stream_quality_and_rejects_invalid(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)
    set_state(settings, "worker", {"heartbeat": time.time(), "active": []})

    cid = "e" * 24
    meta = {"host": {"GetNetPort": {"NetPort": {"rtspEnable": 1, "rtspPort": 554}}}}
    with connect(settings) as conn:
        conn.execute(
            "INSERT INTO cameras(id,name,device_host,channel,metadata,status) VALUES(?,'Driveway','192.168.1.50',0,?,'online')",
            (cid, json.dumps(meta)),
        )

    client = TestClient(create_app(settings))
    bad = client.post(f"/api/live/{cid}", params={"stream": "ultra"})
    assert bad.status_code == 422

    res_main = client.post(f"/api/live/{cid}", params={"stream": "main"})
    assert res_main.status_code == 200
    assert res_main.json()["stream"] == "main"

    status = client.get(f"/api/live/{cid}")
    assert status.status_code == 200
    assert status.json()["stream"] == "main"
