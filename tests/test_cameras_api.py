import json

from fastapi.testclient import TestClient

from reoui.api import create_app
from reoui.config import Settings
from reoui.db import connect, initialize


def test_cameras_endpoint_omits_raw_metadata_and_detail_returns_it(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    raw_meta = {
        "host": {
            "GetDevInfo": {"DevInfo": {"model": "RLC-810WA", "firmVer": "v3.1.0", "hardVer": "IPC_123"}},
            "GetNetPort": {"NetPort": {"rtspEnable": 1, "rtspPort": 554}},
            "GetLocalLink": {"LocalLink": {"activeLink": "WIFI"}},
            "GetWifiSignal": {"wifiSignal": 3},
            "GetHddInfo": {
                "HddInfo": [{"capacity": 60000, "size": 45000, "mount": 1, "format": 1, "storageType": 2}]
            },
        },
        "channel": {"GetBatteryInfo": {"Battery": {"batteryPercent": 88}}},
        "coverage": {"GetDevInfo": "collected", "GetEnc": "collected", "GetPtzPreset": "unavailable"},
        "captured_at": 1700000000.0,
    }
    with connect(settings) as conn:
        conn.execute(
            "INSERT INTO cameras(id,name,device_host,channel,metadata,last_seen,status) "
            "VALUES('cam1','Driveway','192.168.1.50',0,?,1700000000.0,'online')",
            (json.dumps(raw_meta),),
        )

    client = TestClient(create_app(settings))
    res = client.get("/api/cameras")
    assert res.status_code == 200
    cams = res.json()
    assert len(cams) == 1
    assert "metadata" not in cams[0]
    summary = cams[0]["summary"]
    assert summary["has_metadata"] is True
    assert summary["model"] == "RLC-810WA"
    assert summary["firm_ver"] == "v3.1.0"
    assert summary["rtsp_enabled"] is True
    assert summary["rtsp_port"] == 554
    assert summary["link_type"] == "WIFI"
    assert summary["wifi_signal"] == 3
    assert summary["battery_percent"] == 88
    assert summary["coverage_collected"] == 2
    assert summary["coverage_total"] == 3
    assert summary["hdd"] == [
        {"capacity_mb": 60000, "size_mb": 45000, "mount": True, "format": True, "storage_type": 2}
    ]

    detail = client.get("/api/cameras/cam1")
    assert detail.status_code == 200
    assert detail.json()["metadata"] == raw_meta
    assert detail.json()["summary"] == summary

    assert client.get("/api/cameras/does-not-exist").status_code == 404
