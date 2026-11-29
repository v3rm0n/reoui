import time

from reoui.config import Settings
from reoui.db import connect, initialize, prune_tables


def test_jobs_target_index_used_by_query_plan(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    with connect(settings) as conn:
        plan = conn.execute(
            "EXPLAIN QUERY PLAN SELECT kind,status,error FROM jobs WHERE target=? ORDER BY id DESC LIMIT 5",
            ("rec123",),
        ).fetchall()
    details = " ".join(row["detail"] for row in plan)
    assert "jobs_target" in details


def test_prune_tables_cleans_jobs_sessions_attempts_and_shares(tmp_path):
    settings = Settings(archive=tmp_path / "src", data=tmp_path / "data", cache=tmp_path / "cache")
    settings.archive.mkdir()
    initialize(settings)

    now = time.time()
    with connect(settings) as conn:
        conn.execute("INSERT INTO cameras(id,name) VALUES('cam1','Cam 1')")
        conn.execute(
            "INSERT INTO recordings(id,path,filename,camera_id,size,mtime,indexed_at) VALUES('rec1','a.mp4','a.mp4','cam1',10,100,100)"
        )
        # Old finished scan job (30h ago -> pruned)
        conn.execute(
            "INSERT INTO jobs(kind,target,status,created_at,finished_at) VALUES('scan','recent','done',?,?)",
            (now - 30 * 3600, now - 30 * 3600),
        )
        # Recent finished scan job (2h ago -> kept)
        conn.execute(
            "INSERT INTO jobs(kind,target,status,created_at,finished_at) VALUES('scan','recent','done',?,?)",
            (now - 2 * 3600, now - 2 * 3600),
        )
        # Old finished prepare job (10d ago -> pruned)
        conn.execute(
            "INSERT INTO jobs(kind,target,status,created_at,finished_at) VALUES('prepare','rec1','error',?,?)",
            (now - 10 * 86400, now - 10 * 86400),
        )
        # Queued job (even if old -> kept)
        conn.execute(
            "INSERT INTO jobs(kind,target,status,created_at) VALUES('prepare','rec1','queued',?)",
            (now - 10 * 86400,),
        )
        # Auth sessions: 1 expired, 1 valid
        conn.execute("INSERT INTO auth_sessions VALUES('expired', ?)", (now - 10,))
        conn.execute("INSERT INTO auth_sessions VALUES('valid', ?)", (now + 3600,))
        # Login attempts: 1 expired, 1 active
        conn.execute("INSERT INTO login_attempts VALUES('1.2.3.4', 3, ?)", (now - 10,))
        conn.execute("INSERT INTO login_attempts VALUES('5.6.7.8', 1, ?)", (now + 3600,))
        # Recording shares: 1 expired, 1 valid
        conn.execute(
            "INSERT INTO recording_shares VALUES('s1','h1','rec1',?,?)", (now - 1000, now - 10)
        )
        conn.execute(
            "INSERT INTO recording_shares VALUES('s2','h2','rec1',?,?)", (now - 100, now + 3600)
        )

        result = prune_tables(conn, now=now)
        remaining_jobs = conn.execute("SELECT COUNT(*) FROM jobs").fetchone()[0]
        remaining_sessions = conn.execute("SELECT COUNT(*) FROM auth_sessions").fetchone()[0]
        remaining_attempts = conn.execute("SELECT COUNT(*) FROM login_attempts").fetchone()[0]
        remaining_shares = conn.execute("SELECT COUNT(*) FROM recording_shares").fetchone()[0]

    assert result == {
        "jobs_deleted": 2,
        "auth_sessions_deleted": 1,
        "login_attempts_deleted": 1,
        "recording_shares_deleted": 1,
    }
    assert remaining_jobs == 2
    assert remaining_sessions == 1
    assert remaining_attempts == 1
    assert remaining_shares == 1
