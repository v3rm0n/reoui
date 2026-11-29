import json
import time

from reoui.cameras import prune_snapshots, record_snapshot, snapshot_fingerprint
from reoui.config import Settings
from reoui.db import connect, initialize


def _sample_payload(captured_at: float, firm_ver: str = "v3.1.0", wifi_signal: int = 3, sec: int = 10):
    return {
        "host": {
            "GetDevInfo": {"DevInfo": {"firmVer": firm_ver, "model": "RLC-810WA"}},
            "GetTime": {"Time": {"sec": sec}},
            "GetWifiSignal": {"wifiSignal": wifi_signal},
        },
        "channel": {
            "GetEnc": {"Enc": {"mainStream": {"bitRate": 4096}}},
            "GetEvents": {"events": [sec]},
            "GetAiState": {"people": {"alarm_state": sec % 2}},
            "GetMdState": {"state": sec % 2},
        },
        "captured_at": captured_at,
        "source": "device_http_readonly",
    }


def test_snapshot_fingerprint_ignores_volatile_fields():
    p1 = _sample_payload(1000.0, firm_ver="v3.1.0", wifi_signal=3, sec=10)
    p2 = _sample_payload(1300.0, firm_ver="v3.1.0", wifi_signal=4, sec=42)
    p3 = _sample_payload(1600.0, firm_ver="v3.2.0", wifi_signal=4, sec=42)

    assert snapshot_fingerprint(p1) == snapshot_fingerprint(p2)
    assert snapshot_fingerprint(p1) != snapshot_fingerprint(p3)


def test_record_snapshot_deduplicates_and_detects_changes(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    with connect(settings) as conn:
        assert record_snapshot(conn, "cam1", 1000.0, "device_http_readonly", _sample_payload(1000.0, sec=1))
        assert not record_snapshot(
            conn, "cam1", 1300.0, "device_http_readonly", _sample_payload(1300.0, wifi_signal=2, sec=2)
        )
        assert record_snapshot(
            conn, "cam1", 1600.0, "device_http_readonly", _sample_payload(1600.0, firm_ver="v3.2.0", sec=3)
        )
        count = conn.execute("SELECT COUNT(*) FROM snapshots WHERE camera_id='cam1'").fetchone()[0]
    assert count == 2


def test_prune_snapshots_deduplicates_history_and_enforces_retention(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    now = time.time()
    old = now - 40 * 86400
    recent = now - 2 * 86400

    with connect(settings) as conn:
        rows = [
            # cam1: two old snapshots (different configs), three recent duplicates, one recent change
            ("cam1", old, "device_http_readonly", json.dumps(_sample_payload(old, firm_ver="v1"))),
            ("cam1", old + 60, "device_http_readonly", json.dumps(_sample_payload(old + 60, firm_ver="v2"))),
            ("cam1", recent, "device_http_readonly", json.dumps(_sample_payload(recent, firm_ver="v2", sec=1))),
            ("cam1", recent + 60, "device_http_readonly", json.dumps(_sample_payload(recent + 60, firm_ver="v2", sec=2))),
            ("cam1", recent + 120, "device_http_readonly", json.dumps(_sample_payload(recent + 120, firm_ver="v3", sec=3))),
            # cam2: only old snapshots -> must keep latest one
            ("cam2", old, "device_http_readonly", json.dumps(_sample_payload(old, firm_ver="v1"))),
            ("cam2", old + 300, "device_http_readonly", json.dumps(_sample_payload(old + 300, firm_ver="v1"))),
        ]
        conn.executemany(
            "INSERT INTO snapshots(camera_id,captured_at,source,payload) VALUES(?,?,?,?)", rows
        )
        deleted = prune_snapshots(conn, retention_days=30, now=now)
        cam1_rows = conn.execute(
            "SELECT captured_at FROM snapshots WHERE camera_id='cam1' ORDER BY captured_at"
        ).fetchall()
        cam2_rows = conn.execute(
            "SELECT captured_at FROM snapshots WHERE camera_id='cam2' ORDER BY captured_at"
        ).fetchall()

    assert deleted == 4
    assert [r[0] for r in cam1_rows] == [recent, recent + 120]
    assert [r[0] for r in cam2_rows] == [old + 300]
