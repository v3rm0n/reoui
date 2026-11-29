import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { Camera as CameraIcon, Film, LoaderCircle, Play, RefreshCw, Square, Volume2, VolumeX } from 'lucide-react';
import { api, relativeAge } from './api';
import type { Camera } from './api';

type LiveStatus = { status: string; error: string | null; playlist: string | null; stream?: string };

export function LiveView({cameras, onRecordings}: {cameras: Camera[]; onRecordings: (id: string) => void}) {
  const connected = cameras.filter(c => c.device_host);
  const [autoRefreshSeconds, setAutoRefreshSeconds] = useState(0);

  return (
    <>
      <div className="page-heading">
        <div className="heading-row">
          <h1>Live view</h1>
          {connected.length > 0 && (
            <label className="live-refresh-control">
              <span>Auto-refresh snapshots</span>
              <select
                aria-label="Snapshot auto-refresh interval"
                value={autoRefreshSeconds}
                onChange={e => setAutoRefreshSeconds(Number(e.target.value))}
              >
                <option value={0}>Off</option>
                <option value={30}>Every 30s</option>
                <option value={60}>Every 60s</option>
              </select>
            </label>
          )}
        </div>
      </div>
      {connected.length > 0 ? (
        <div className="live-grid">
          {connected.map(c => (
            <LiveCamera
              key={c.id}
              camera={c}
              autoRefreshSeconds={autoRefreshSeconds}
              onRecordings={() => onRecordings(c.id)}
            />
          ))}
        </div>
      ) : (
        <div className="empty-archive">
          <CameraIcon size={36} />
          <h2>No live cameras connected</h2>
          <p>Archived recordings are still available under Recordings.</p>
        </div>
      )}
    </>
  );
}

function LiveCamera({
  camera,
  autoRefreshSeconds,
  onRecordings,
}: {
  camera: Camera;
  autoRefreshSeconds: number;
  onRecordings: () => void;
}) {
  const [watching, setWatching] = useState(false);
  const [stream, setStream] = useState<'sub' | 'main'>('sub');
  const [error, setError] = useState('');
  const [playlist, setPlaylist] = useState('');
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  const video = useRef<HTMLVideoElement>(null);
  const [snapshot, setSnapshot] = useState<{url: string | null; captured_at: number | null}>({
    url: null,
    captured_at: null,
  });
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [snapshotError, setSnapshotError] = useState('');
  const [snapshotRefresh, setSnapshotRefresh] = useState(0);

  const rtspDisabled = camera.summary?.rtsp_enabled === false;
  const statusBadgeLabel = rtspDisabled
    ? 'RTSP disabled'
    : camera.status === 'online'
      ? 'Online'
      : camera.status === 'unreachable'
        ? 'Unreachable'
        : 'Pending';
  const statusBadgeClass = rtspDisabled || camera.status === 'unreachable' ? 'warn' : camera.status === 'online' ? 'ok' : '';

  useEffect(() => {
    if (watching || rtspDisabled || autoRefreshSeconds <= 0) return;
    const timer = setInterval(() => {
      if (!document.hidden) setSnapshotRefresh(n => n + 1);
    }, autoRefreshSeconds * 1000);
    return () => clearInterval(timer);
  }, [watching, rtspDisabled, autoRefreshSeconds]);

  useEffect(() => {
    if (watching || rtspDisabled) return;
    let canceled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + 22000;
    setSnapshotLoading(true);
    setSnapshotError('');

    const poll = async () => {
      try {
        const result = await api<{status: string; url: string | null; captured_at: number | null; error: string | null}>(
          `/snapshots/${camera.id}`,
        );
        if (canceled) return;
        if (result.url) setSnapshot({url: result.url, captured_at: result.captured_at});
        if (result.status === 'ready') {
          setSnapshotLoading(false);
          return;
        }
        if (result.status === 'error' || Date.now() > deadline) {
          throw new Error(result.error || 'Snapshot timed out. Try refreshing.');
        }
        timer = setTimeout(poll, 700);
      } catch (e) {
        if (!canceled) {
          setSnapshotLoading(false);
          setSnapshotError((e as Error).message);
        }
      }
    };

    api(`/snapshots/${camera.id}`, {method: 'POST'})
      .then(() => {
        if (!canceled) poll();
      })
      .catch(e => {
        if (!canceled) {
          setSnapshotLoading(false);
          setSnapshotError(e.message);
        }
      });

    return () => {
      canceled = true;
      if (timer) clearTimeout(timer);
    };
  }, [camera.id, watching, rtspDisabled, snapshotRefresh]);

  useEffect(() => {
    if (!watching) return;
    let canceled = false;
    let viewer = '';
    let busy = false;
    setError('');
    setPlaylist('');
    setPlaying(false);

    const release = () => {
      if (viewer) fetch(`/api/live/${camera.id}/viewers/${viewer}`, {method: 'DELETE', keepalive: true}).catch(() => {});
    };
    const fail = (message: string) => {
      if (!canceled) {
        setError(message);
        setWatching(false);
      }
    };

    api<{viewer: string}>(`/live/${camera.id}?stream=${stream}`, {method: 'POST'})
      .then(r => {
        viewer = r.viewer;
        if (canceled) release();
      })
      .catch(e => fail(e.message));

    const poll = setInterval(async () => {
      if (canceled || !viewer || busy) return;
      busy = true;
      try {
        const s = await api<LiveStatus>(`/live/${camera.id}`);
        if (canceled) return;
        if (s.status === 'error' || s.status === 'stopped') {
          fail(s.error || 'Live stream ended. Select Watch live to resume.');
        } else if (s.playlist) {
          setPlaylist(s.playlist);
        }
      } catch (e) {
        fail((e as Error).message);
      } finally {
        busy = false;
      }
    }, 1000);

    const heartbeat = setInterval(() => {
      if (viewer) api(`/live/${camera.id}/viewers/${viewer}`, {method: 'POST'}).catch(e => fail(e.message));
    }, 15000);

    // Hidden tabs relinquish their streams rather than continuing camera reads.
    const hidden = () => {
      if (document.hidden) setWatching(false);
    };
    document.addEventListener('visibilitychange', hidden);

    return () => {
      canceled = true;
      clearInterval(poll);
      clearInterval(heartbeat);
      document.removeEventListener('visibilitychange', hidden);
      release();
    };
  }, [watching, camera.id, stream]);

  useEffect(() => {
    const element = video.current;
    if (!element || !watching || !playlist) return;
    let hls: Hls | undefined;
    if (Hls.isSupported()) {
      hls = new Hls({liveSyncDurationCount: 2, maxBufferLength: 12, backBufferLength: 0});
      hls.loadSource(playlist);
      hls.attachMedia(element);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        element.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          setError('Live playback interrupted. Try connecting again.');
          setWatching(false);
        }
      });
    } else if (element.canPlayType('application/vnd.apple.mpegurl')) {
      element.src = playlist;
      element.play().catch(() => {});
    } else {
      setError('This browser does not support live playback.');
      setWatching(false);
    }
    return () => {
      hls?.destroy();
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, [playlist, watching]);

  return (
    <section className="live-card">
      <div className="live-card-heading">
        <div>
          <h2>{camera.name}</h2>
          <div className="live-camera-meta">
            <span className={`live-status-pill ${statusBadgeClass}`}>{statusBadgeLabel}</span>
            {camera.last_seen && <span>Seen {relativeAge(camera.last_seen)}</span>}
          </div>
        </div>
        {watching && (
          <span className={`live-badge ${playing ? 'is-live' : ''}`}>
            <span className="live-dot" aria-hidden="true" />
            {playing ? `LIVE · ${stream.toUpperCase()}` : 'CONNECTING'}
          </span>
        )}
      </div>
      <div className="live-screen">
        {watching ? (
          <>
            <video
              ref={video}
              muted={muted}
              playsInline
              autoPlay
              controls
              onPlaying={() => setPlaying(true)}
              aria-label={`Live video from ${camera.name}`}
            />
            {!playing && (
              <div className="live-overlay">
                <LoaderCircle className="spin" size={24} />
                <span>Connecting to camera ({stream} stream)…</span>
              </div>
            )}
          </>
        ) : (
          <button
            type="button"
            className="live-placeholder"
            disabled={rtspDisabled}
            onClick={() => setWatching(true)}
            aria-label={`Watch ${camera.name} live`}
          >
            {snapshot.url ? (
              <img
                className="snapshot-image"
                src={snapshot.url}
                alt={`Snapshot from ${camera.name}`}
                onError={() => {
                  setSnapshot({url: null, captured_at: null});
                  setSnapshotError('Snapshot could not load. Try refreshing.');
                }}
              />
            ) : (
              <CameraIcon size={34} />
            )}
            {!rtspDisabled && (
              <span className="snapshot-play">
                <Play size={15} fill="currentColor" />
                Watch live
              </span>
            )}
            <span className="snapshot-caption">
              {rtspDisabled ? (
                'RTSP disabled on camera'
              ) : snapshotLoading ? (
                <>
                  <LoaderCircle className="spin" size={13} />
                  Capturing snapshot…
                </>
              ) : snapshot.captured_at ? (
                `Snapshot · ${new Date(snapshot.captured_at * 1000).toLocaleTimeString()}`
              ) : (
                'Snapshot unavailable'
              )}
            </span>
          </button>
        )}
      </div>
      {rtspDisabled && (
        <p className="detail-help live-error" role="status">
          RTSP is disabled on this camera. Enable RTSP in the camera settings to stream live.
        </p>
      )}
      {!watching && !rtspDisabled && snapshotError && (
        <p className="error-text live-error" role="status">
          {snapshotError}
        </p>
      )}
      {error && (
        <p className="error-text live-error" role="alert">
          {error}
        </p>
      )}
      <div className="live-actions">
        {watching ? (
          <>
            <button type="button" className="secondary" onClick={() => setWatching(false)}>
              <Square size={13} fill="currentColor" />
              Stop
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={muted ? `Unmute ${camera.name}` : `Mute ${camera.name}`}
              title={muted ? 'Unmute' : 'Mute'}
              onClick={() => setMuted(m => !m)}
            >
              {muted ? <VolumeX size={17} /> : <Volume2 size={17} />}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="icon-button"
            disabled={snapshotLoading || rtspDisabled}
            aria-label={`Refresh ${camera.name} snapshot`}
            title="Refresh snapshot"
            onClick={() => setSnapshotRefresh(n => n + 1)}
          >
            <RefreshCw size={17} className={snapshotLoading ? 'spin' : ''} />
          </button>
        )}
        {!rtspDisabled && (
          <div className="stream-toggle" role="group" aria-label={`Stream quality for ${camera.name}`}>
            <button
              type="button"
              className={stream === 'sub' ? 'active' : ''}
              aria-pressed={stream === 'sub'}
              onClick={() => setStream('sub')}
            >
              Sub
            </button>
            <button
              type="button"
              className={stream === 'main' ? 'active' : ''}
              aria-pressed={stream === 'main'}
              onClick={() => setStream('main')}
            >
              Main
            </button>
          </div>
        )}
        <button type="button" className="text-button" onClick={onRecordings}>
          <Film size={15} />
          Recordings
        </button>
      </div>
    </section>
  );
}
