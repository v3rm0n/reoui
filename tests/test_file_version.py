import math
import os

import pytest

from reoui.db import connect
from reoui.indexer import scan
from reoui.media import assert_unchanged


@pytest.mark.parametrize("direction", [-math.inf, math.inf])
def test_timestamp_rounding_preserves_completed_metadata(settings, archive, direction):
    scan(settings)
    with connect(settings) as conn:
        row = conn.execute("SELECT * FROM recordings").fetchone()
        rounded = math.nextafter(row["mtime"], direction)
        conn.execute(
            "UPDATE recordings SET mtime=?,status='ready',poster=1,proxy=1,"
            "sprite_json='{}',probe_json='{}',processed_at=123",
            (rounded,),
        )
        before = dict(conn.execute("SELECT * FROM recordings").fetchone())
    assert_unchanged(archive, before)
    assert scan(settings)["changed"] == 0
    with connect(settings) as conn:
        after = dict(conn.execute("SELECT * FROM recordings").fetchone())
    for field in ("mtime", "status", "poster", "proxy", "sprite_json", "probe_json", "processed_at"):
        assert after[field] == before[field]


@pytest.mark.parametrize("change", ["size", "mtime"])
def test_real_changes_invalidate_completed_metadata(settings, archive, change):
    scan(settings)
    with connect(settings) as conn:
        conn.execute("UPDATE recordings SET status='ready',poster=1,proxy=1,processed_at=123")
        before = dict(conn.execute("SELECT * FROM recordings").fetchone())
    if change == "size":
        archive.write_bytes(archive.read_bytes() + b"changed")
    else:
        stamp = archive.stat().st_mtime - 0.001
        os.utime(archive, (stamp, stamp))
    with pytest.raises(ValueError, match="Recording changed"):
        assert_unchanged(archive, before)
    assert scan(settings)["changed"] == 1
    with connect(settings) as conn:
        after = conn.execute("SELECT * FROM recordings").fetchone()
        assert after["status"] == "pending"
        assert after["poster"] == after["proxy"] == 0
        assert after["processed_at"] is None
