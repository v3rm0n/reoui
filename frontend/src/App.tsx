import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowDownToLine,
  ArrowRight,
  Bell,
  Bookmark,
  CalendarDays,
  Camera as CameraIcon,
  Car,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Clock3,
  Database,
  Film,
  FolderOpen,
  HardDrive,
  Info,
  LayoutGrid,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  Maximize2,
  Menu,
  Package,
  PawPrint,
  PersonStanding,
  Play,
  RefreshCw,
  Search,
  StickyNote,
  Video,
  X,
} from 'lucide-react';
import { api, bytes, clock, dayLabel, duration, media, relativeAge } from './api';
import type { Camera, Page, Recording, Status, Timeline } from './api';
import { Brand } from './Brand';
import { formatTimeSlice, TimeRangeRail } from './TimeRangeRail';
import type { TimeSlice } from './TimeRangeRail';
import { ShareControls, SharedPlayer } from './Sharing';
import { PlaybackStage } from './PlaybackStage';

const LiveView = lazy(() => import('./LiveView').then(module => ({default: module.LiveView})));

const PRIMARY_EVENTS = ['', 'person', 'vehicle', 'animal', 'motion'] as const;

const labels: Record<string, string> = {
  person: 'Person',
  vehicle: 'Vehicle',
  animal: 'Animal',
  motion: 'Motion',
  timer: 'Continuous',
  doorbell: 'Doorbell',
  package: 'Package',
  unknown: 'Unknown',
  face: 'Face',
  io: 'I/O',
  crying: 'Crying',
  crossline: 'Line crossing',
  intrusion: 'Intrusion',
  linger: 'Lingering',
  forgotten_item: 'Forgotten item',
  taken_item: 'Taken item',
};

function eventIcon(kind: string, size = 13) {
  switch (kind) {
    case 'person':
      return <PersonStanding size={size} />;
    case 'vehicle':
      return <Car size={size} />;
    case 'animal':
      return <PawPrint size={size} />;
    case 'doorbell':
      return <Bell size={size} />;
    case 'package':
      return <Package size={size} />;
    case 'timer':
      return <Clock3 size={size} />;
    default:
      return <Activity size={size} />;
  }
}

function cameraStatusLabel(status: string) {
  switch (status) {
    case 'online':
      return 'Connected';
    case 'archive':
      return 'Archive folder';
    case 'pending':
      return 'Awaiting connection';
    default:
      return 'Unavailable';
  }
}

function scanStatusLabel(status?: string) {
  if (!status) return 'Idle';
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function parseTimeSlice(params: URLSearchParams): TimeSlice | null {
  const startText = params.get('rangeStart');
  const endText = params.get('rangeEnd');
  if (!params.has('day') || !startText || !endText || !/^\d+$/.test(startText) || !/^\d+$/.test(endText)) {
    return null;
  }
  const start = Number(startText);
  const end = Number(endText);
  return start >= 0 && start < end && end <= 96 ? {start, end} : null;
}

export default function App() {
  if (location.pathname.startsWith('/share/')) return <SharedPlayer token={location.pathname.slice(7)} />;
  return <AuthenticatedApp />;
}

function AuthenticatedApp() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [connectionError, setConnectionError] = useState('');
  const [authRequired, setAuthRequired] = useState(false);

  useEffect(() => {
    api<{authenticated: boolean; auth_required: boolean}>('/session')
      .then(s => {
        setAuthenticated(s.authenticated);
        setAuthRequired(s.auth_required);
      })
      .catch(e => setConnectionError(e.message));
  }, []);

  useEffect(() => {
    const expired = () => setAuthenticated(false);
    window.addEventListener('reoui-session-expired', expired);
    return () => window.removeEventListener('reoui-session-expired', expired);
  }, []);

  if (connectionError) {
    return (
      <main className="gate">
        <Brand />
        <div className="gate-card">
          <h1>Unable to reach the archive</h1>
          <p>{connectionError}</p>
          <button type="button" className="primary" onClick={() => location.reload()}>
            Try again
          </button>
        </div>
      </main>
    );
  }

  if (authenticated === null) {
    return (
      <main className="gate">
        <Brand />
        <LoaderCircle className="spin" size={24} />
        <p>Opening your archive…</p>
      </main>
    );
  }

  if (!authenticated) return <Login onLogin={() => setAuthenticated(true)} />;

  return (
    <Archive
      authRequired={authRequired}
      onLogout={() => api('/logout', {method: 'POST'}).then(() => setAuthenticated(false))}
    />
  );
}

function Login({onLogin}: {onLogin: () => void}) {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      await api('/login', {method: 'POST', body: JSON.stringify({token})});
      onLogin();
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  }

  return (
    <main className="gate">
      <Brand />
      <div className="gate-card">
        <LockKeyhole size={26} />
        <h1>Access archive</h1>
        <p>Enter your access token to view recordings and live cameras.</p>
        <form onSubmit={submit}>
          <div>
            <label className="field-label" htmlFor="access-token">
              Access token
            </label>
            <input
              id="access-token"
              autoComplete="current-password"
              type="password"
              placeholder="Paste access token"
              value={token}
              onChange={e => setToken(e.target.value)}
              autoFocus
            />
          </div>
          {error && (
            <p role="alert" className="error-text">
              {error}
            </p>
          )}
          <button className="primary" type="submit" disabled={submitting}>
            {submitting ? <LoaderCircle className="spin" size={16} /> : null}
            Open archive
            {!submitting && <ArrowRight size={16} />}
          </button>
        </form>
      </div>
    </main>
  );
}

function Archive({authRequired, onLogout}: {authRequired: boolean; onLogout: () => Promise<void>}) {
  const initial = useRef(new URLSearchParams(location.search));
  const viewerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [view, setView] = useState('archive');
  const [mobile, setMobile] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [camera, setCamera] = useState(initial.current.get('camera') || '');
  const [day, setDay] = useState(initial.current.get('day') || '');
  const [dates, setDates] = useState<{day: string; count: number}[]>([]);
  const [event, setEvent] = useState(initial.current.get('event') || '');
  const [hasNote, setHasNote] = useState(initial.current.get('has_note') === 'true');
  const [playbackSpeed, setPlaybackSpeed] = useState<number>(() => {
    const saved = Number(localStorage.getItem('reoui_playback_speed'));
    return [0.5, 1, 1.5, 2, 4].includes(saved) ? saved : 1;
  });
  const [autoAdvance, setAutoAdvance] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<Page>({items: [], next_cursor: null});
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<Recording | null>(null);
  const [selectedId, setSelectedId] = useState(initial.current.get('clip') || '');
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [timeRange, setTimeRange] = useState<TimeSlice | null>(() => parseTimeSlice(initial.current));
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [dayPinned, setDayPinned] = useState(initial.current.has('day') || initial.current.has('clip'));
  const followingLatestDay = useRef(!initial.current.has('day') && !initial.current.has('clip'));
  const [refresh, setRefresh] = useState(0);

  const timezone = status?.timezone || 'Europe/Tallinn';
  const tell = (message: string) => setToast(message);
  const isArchiveView = view === 'archive' || view === 'bookmarks';

  const updateSpeed = useCallback((next: number) => {
    setPlaybackSpeed(next);
    try {
      localStorage.setItem('reoui_playback_speed', String(next));
    } catch {
      // Ignore storage failures in private browsing.
    }
  }, []);

  const loadStatus = useCallback(() => {
    Promise.all([api<Status>('/status'), api<Camera[]>('/cameras')])
      .then(([s, c]) => {
        setStatus(s);
        setCameras(c);
        setError('');
      })
      .catch(e => setError(e.message));
  }, []);

  useEffect(() => {
    loadStatus();
    const timer = setInterval(() => {
      if (!document.hidden) loadStatus();
    }, 5000);
    const onVisibility = () => {
      if (!document.hidden) loadStatus();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [loadStatus]);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search), 200);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 4500);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!mobile) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobile(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [mobile]);

  useEffect(() => {
    let canceled = false;
    const dateParams = new URLSearchParams(camera ? {camera} : {});
    if (view === 'bookmarks') dateParams.set('bookmarked', 'true');
    api<{day: string; count: number}[]>(`/dates?${dateParams}`)
      .then(result => {
        if (canceled) return;
        setDates(result);
        if (followingLatestDay.current && result[0]?.day && result[0].day !== day) {
          setDay(result[0].day);
          setTimeRange(null);
          setTimeline(null);
          setSelectedId('');
          setSelected(null);
        }
      })
      .catch(e => {
        if (!canceled) setError(e.message);
      });
    return () => {
      canceled = true;
    };
  }, [camera, view, status?.counts.recordings]);

  const params = useCallback(() => {
    const p = new URLSearchParams({limit: '36'});
    if (camera) p.set('camera', camera);
    if (day) p.set('day', day);
    if (event) p.set('event', event);
    if (hasNote) p.set('has_note', 'true');
    if (query) p.set('q', query);
    if (view === 'bookmarks') p.set('bookmarked', 'true');
    if (day && timeRange && timeline) {
      const step = (timeline.end - timeline.start) / 96;
      p.set('time_start', String(Math.round(timeline.start + timeRange.start * step)));
      p.set('time_end', String(Math.round(timeline.start + timeRange.end * step)));
    }
    return p;
  }, [camera, day, event, hasNote, query, view, timeRange, timeline]);

  useEffect(() => {
    if (timeRange && !timeline) {
      setLoading(true);
      return;
    }
    let canceled = false;
    setLoading(true);
    api<Page>(`/recordings?${params()}`)
      .then(p => {
        if (!canceled) {
          setPage(p);
          setLoading(false);
        }
      })
      .catch(e => {
        if (!canceled) {
          setError(e.message);
          setLoading(false);
        }
      });
    return () => {
      canceled = true;
    };
  }, [params, refresh, status?.counts.recordings, status?.counts.previews, status?.counts.event_tagged, timeRange, timeline]);

  useEffect(() => {
    if (!isArchiveView) return;
    const id = selectedId || page.items[0]?.id;
    if (!id) {
      setSelected(null);
      return;
    }
    let canceled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const needsPolling = (r: Recording) =>
      r.status === 'pending' ||
      r.status === 'processing' ||
      r.event_recovery_status === 'pending' ||
      (r.jobs || []).some(j => j.status === 'queued' || j.status === 'running');
    const stopPolling = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const load = () =>
      api<Recording>(`/recordings/${id}`)
        .then(r => {
          if (canceled) return;
          setSelected(r);
          if (needsPolling(r)) {
            if (timer === null) {
              timer = setInterval(() => {
                if (!document.hidden) load();
              }, 5000);
            }
          } else {
            stopPolling();
          }
        })
        .catch(e => {
          if (!canceled) setError(e.message);
        });
    load();
    const onVisibility = () => {
      if (!document.hidden && timer !== null) load();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      canceled = true;
      stopPolling();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isArchiveView, selectedId, page.items[0]?.id, refresh]);

  useEffect(() => {
    if (!day) {
      setTimeline(null);
      return;
    }
    let canceled = false;
    const p = new URLSearchParams({day});
    if (camera) p.set('camera', camera);
    if (event) p.set('event', event);
    if (hasNote) p.set('has_note', 'true');
    if (query) p.set('q', query);
    if (view === 'bookmarks') p.set('bookmarked', 'true');
    api<Timeline>(`/timeline?${p}`)
      .then(t => {
        if (!canceled) setTimeline(t);
      })
      .catch(e => {
        if (!canceled) setError(e.message);
      });
    return () => {
      canceled = true;
    };
  }, [day, camera, event, query, view, refresh, status?.counts.recordings, status?.counts.previews, status?.counts.event_tagged]);

  useEffect(() => {
    const p = new URLSearchParams();
    if (camera) p.set('camera', camera);
    if (day && dayPinned) p.set('day', day);
    if (event) p.set('event', event);
    if (selectedId) p.set('clip', selectedId);
    if (day && timeRange) {
      p.set('rangeStart', String(timeRange.start));
      p.set('rangeEnd', String(timeRange.end));
    }
    history.replaceState(null, '', `${location.pathname}${p.size ? `?${p}` : ''}`);
  }, [camera, day, dayPinned, event, selectedId, timeRange]);

  function changeCamera(id: string) {
    setCamera(id);
    setSelectedId('');
    setSelected(null);
    setMobile(false);
  }

  function scrollPlayerIntoView() {
    const node = viewerRef.current;
    if (!node) return;
    if (node.getBoundingClientRect().top < 0) {
      node.scrollIntoView({behavior: 'smooth', block: 'start'});
    }
  }

  function choose(recording: Recording) {
    followingLatestDay.current = false;
    setDayPinned(true);
    setSelected(recording);
    setSelectedId(recording.id);
    scrollPlayerIntoView();
  }

  function chooseFromTimeline(id: string) {
    followingLatestDay.current = false;
    setDayPinned(true);
    setSelectedId(id);
    scrollPlayerIntoView();
  }

  function changeEvent(type: string) {
    setEvent(type);
    setSelectedId('');
    setSelected(null);
  }

  function pinDay(value: string) {
    followingLatestDay.current = false;
    setDayPinned(true);
    setDay(value);
    setTimeRange(null);
    setTimeline(null);
    setSelectedId('');
    setSelected(null);
  }

  function changeTimeRange(value: TimeSlice | null) {
    if (value) {
      followingLatestDay.current = false;
      setDayPinned(true);
    }
    setTimeRange(value);
    setSelectedId('');
    setSelected(null);
    setPage({items: [], next_cursor: null});
    setLoading(true);
  }

  async function bookmark(recording: Recording) {
    try {
      await api(`/recordings/${recording.id}`, {
        method: 'PATCH',
        body: JSON.stringify({bookmarked: !recording.bookmarked}),
      });
      setRefresh(n => n + 1);
      tell(recording.bookmarked ? 'Bookmark removed' : 'Recording bookmarked');
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function triggerScan() {
    try {
      await api('/index', {method: 'POST'});
      tell('Archive scan queued');
      loadStatus();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function loadMore() {
    if (!page.next_cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const p = params();
      p.set('cursor', page.next_cursor);
      const next = await api<Page>(`/recordings?${p}`);
      setPage(old => ({items: [...old.items, ...next.items], next_cursor: next.next_cursor}));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  }

  function moveDay(direction: number) {
    const index = dates.findIndex(d => d.day === day);
    const next = dates[index + direction];
    if (next) pinDay(next.day);
  }

  const current =
    selected && (!timeRange || page.items.some(r => r.id === selected.id)) ? selected : page.items[0] || null;
  const currentCamera = cameras.find(c => c.id === current?.camera_id);
  const currentIndex = current ? page.items.findIndex(item => item.id === current.id) : -1;
  const hasPrevClip = currentIndex > 0;
  const hasNextClip = currentIndex >= 0 && currentIndex < page.items.length - 1;
  const stepClip = useCallback(
    (delta: -1 | 1) => {
      if (currentIndex < 0) return;
      const nextItem = page.items[currentIndex + delta];
      if (!nextItem) return;
      setSelectedId(nextItem.id);
      setSelected(nextItem);
    },
    [currentIndex, page.items],
  );
  const activeCamera = cameras.find(c => c.id === camera);
  const allTypes = Array.from(new Set(page.items.flatMap(r => r.triggers)));
  const extraEvents = Array.from(new Set(['doorbell', 'package', 'unknown', ...allTypes])).filter(
    k => !(PRIMARY_EVENTS as readonly string[]).includes(k),
  );
  const isExtraEvent = Boolean(event && !(PRIMARY_EVENTS as readonly string[]).includes(event));
  const scanning = status?.scan.status === 'running';
  const topbarLabel =
    view === 'live'
      ? 'Live view'
      : view === 'status'
        ? 'Indexing & storage'
        : view === 'bookmarks'
          ? 'Bookmarks'
          : activeCamera?.name || 'All cameras';

  return (
    <div className="app-shell">
      {mobile && (
        <button type="button" className="sidebar-scrim" aria-label="Close navigation" onClick={() => setMobile(false)} />
      )}
      <aside className={`sidebar ${mobile ? 'mobile-open' : ''}`}>
        <div className="sidebar-header">
          <Brand />
          <button
            type="button"
            className="icon-button sidebar-close"
            aria-label="Close navigation"
            onClick={() => setMobile(false)}
          >
            <X size={18} />
          </button>
        </div>
        <nav aria-label="Main navigation">
          <button
            type="button"
            className={`nav-item ${view === 'archive' && !camera ? 'active' : ''}`}
            onClick={() => {
              setView('archive');
              changeCamera('');
            }}
          >
            <Film size={17} />
            <span>Recordings</span>
          </button>
          {cameras.length > 0 && (
            <div className="camera-list nested-cameras" aria-label="Recording cameras">
              {cameras.map(c => (
                <button
                  type="button"
                  key={c.id}
                  className={`camera-item ${view === 'archive' && camera === c.id ? 'chosen' : ''}`}
                  onClick={() => {
                    changeCamera(c.id);
                    setView('archive');
                  }}
                >
                  <span className="camera-name">{c.name}</span>
                </button>
              ))}
            </div>
          )}
          {(
            [
              ['live', 'Live view', Video],
              ['bookmarks', 'Bookmarks', Bookmark],
              ['status', 'Indexing & storage', Database],
            ] as const
          ).map(([key, label, NavIcon]) => (
            <button
              type="button"
              key={key}
              className={`nav-item ${view === key ? 'active' : ''}`}
              onClick={() => {
                setView(key);
                setSelectedId('');
                setSelected(null);
                setMobile(false);
              }}
            >
              <NavIcon size={17} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
        {authRequired && (
          <div className="sidebar-footer">
            <button type="button" className="nav-item" onClick={() => onLogout().catch(e => setError(e.message))}>
              <LogOut size={17} />
              <span>Sign out</span>
            </button>
          </div>
        )}
      </aside>

      <main className="main-content">
        <header className="topbar">
          <button
            type="button"
            className="icon-button mobile-menu"
            aria-label="Open navigation"
            onClick={() => setMobile(true)}
          >
            <Menu size={20} />
          </button>
          <Brand compact />
          <span className="topbar-context">{topbarLabel}</span>
        </header>

        <div className="page-content">
          {error && (
            <div className="notice error-notice" role="alert">
              <Info size={17} />
              <span>{error}</span>
              <button type="button" className="icon-button" aria-label="Dismiss error" onClick={() => setError('')}>
                <X size={15} />
              </button>
            </div>
          )}

          {view === 'status' && (status?.collector?.error || cameras.some(c => c.status === 'unreachable')) && (
            <div className="notice error-notice" role="status">
              <Info size={17} />
              <span>
                {status?.collector?.error
                  ? `Camera collector error: ${status.collector.error}.`
                  : `Unreachable cameras: ${cameras
                      .filter(c => c.status === 'unreachable')
                      .map(c => c.name)
                      .join(', ')}.`}
              </span>
            </div>
          )}

          {view === 'live' ? (
            <Suspense
              fallback={
                <div className="loading-panel">
                  <LoaderCircle className="spin" size={24} />
                  <p>Opening live view…</p>
                </div>
              }
            >
              <LiveView
                cameras={cameras}
                onRecordings={id => {
                  changeCamera(id);
                  setView('archive');
                }}
              />
            </Suspense>
          ) : view === 'status' ? (
            <>
              <StatusView
                status={status}
                cameras={cameras}
                timezone={timezone}
                scanning={scanning}
                onScan={triggerScan}
                onOpenClip={(rid, camId, clipDay) => {
                  setView('archive');
                  setCamera(camId);
                  if (clipDay) {
                    followingLatestDay.current = false;
                    setDayPinned(true);
                    setDay(clipDay);
                  }
                  setTimeRange(null);
                  setSelectedId(rid);
                }}
                onError={setError}
                onTell={tell}
              />
              <details className="connection-details">
                <summary>
                  <span>Camera connections &amp; metadata</span>
                  <ChevronDown size={17} />
                </summary>
                <div className="connection-details-body">
                  <CamerasView
                    cameras={cameras}
                    onUpdate={() => {
                      loadStatus();
                      setRefresh(n => n + 1);
                    }}
                    onError={setError}
                  />
                </div>
              </details>
            </>
          ) : (
            <>
              <div className="page-heading">
                <div className="heading-row">
                  <h1>{view === 'bookmarks' ? 'Bookmarks' : 'Recording archive'}</h1>
                  <button
                    type="button"
                    className="secondary scan-button"
                    aria-label={scanning ? 'Indexing archive' : 'Scan archive'}
                    title={scanning ? 'Indexing…' : 'Scan archive'}
                    onClick={triggerScan}
                  >
                    <RefreshCw size={15} className={scanning ? 'spin' : ''} />
                    {scanning ? 'Indexing…' : 'Scan archive'}
                  </button>
                </div>
              </div>

              <div className="filters">
                <div className="date-controls">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="Previous recording day"
                    title="Previous recording day"
                    disabled={!dates.length || dates.findIndex(d => d.day === day) >= dates.length - 1}
                    onClick={() => moveDay(1)}
                  >
                    <ChevronLeft size={17} />
                  </button>
                  <DatePopover day={day} dates={dates} onSelect={pinDay} />
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="Next recording day"
                    title="Next recording day"
                    disabled={dates.findIndex(d => d.day === day) <= 0}
                    onClick={() => moveDay(-1)}
                  >
                    <ChevronRight size={17} />
                  </button>
                  {day && (
                    <button type="button" className="text-button all-dates" onClick={() => pinDay('')}>
                      All dates
                    </button>
                  )}
                </div>

                <div className="filter-right">
                  {activeCamera ? (
                    <button
                      type="button"
                      className="camera-filter-chip"
                      title="Clear camera filter"
                      onClick={() => changeCamera('')}
                    >
                      <CameraIcon size={14} />
                      <span>{activeCamera.name}</span>
                      <X size={13} aria-hidden="true" />
                    </button>
                  ) : (
                    <span className="camera-filter-label">
                      <CameraIcon size={15} />
                      All cameras
                    </span>
                  )}
                  <div className="search-box">
                    <Search size={15} />
                    <input
                      ref={searchInputRef}
                      placeholder="Search recordings…"
                      aria-label="Search recordings"
                      value={search}
                      onChange={e => {
                        setSearch(e.target.value);
                        setSelectedId('');
                        setSelected(null);
                      }}
                    />
                    {search && (
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="Clear search"
                        onClick={() => {
                          setSearch('');
                          setQuery('');
                          setSelectedId('');
                          setSelected(null);
                          searchInputRef.current?.focus();
                        }}
                      >
                        <X size={14} />
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="event-filters">
                {PRIMARY_EVENTS.map(type => {
                  const countKey = type || 'all';
                  const count = page.event_counts?.[countKey];
                  return (
                    <button
                      type="button"
                      className={`event-filter ${event === type ? 'selected' : ''}`}
                      key={type}
                      onClick={() => changeEvent(type)}
                    >
                      {type ? eventIcon(type, 14) : <LayoutGrid size={14} />}
                      {type ? labels[type] : 'All recordings'}
                      {count !== undefined && (
                        <span className="filter-count" aria-hidden="true">
                          {count}
                        </span>
                      )}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className={`event-filter ${hasNote ? 'selected' : ''}`}
                  aria-pressed={hasNote}
                  onClick={() => {
                    setHasNote(prev => !prev);
                    setSelectedId('');
                    setSelected(null);
                  }}
                >
                  <StickyNote size={14} />
                  Has note
                </button>
                <select
                  className={`event-select ${isExtraEvent ? 'active' : ''}`}
                  aria-label="More event filters"
                  value={isExtraEvent ? event : ''}
                  onChange={e => changeEvent(e.target.value)}
                >
                  <option value="">More events</option>
                  {extraEvents.map(k => {
                    const count = page.event_counts?.[k];
                    return (
                      <option key={k} value={k}>
                        {labels[k] || k}
                        {count !== undefined ? ` (${count})` : ''}
                      </option>
                    );
                  })}
                </select>
                {page.total !== undefined && (
                  <span className="filter-total" aria-live="polite">
                    {page.total.toLocaleString()} {page.total === 1 ? 'clip' : 'clips'}
                  </span>
                )}
              </div>

              {!current && loading ? (
                <div className="loading-panel">
                  <LoaderCircle className="spin" size={24} />
                  <p>Finding your recordings…</p>
                </div>
              ) : !current ? (
                timeRange ? (
                  <div className="time-range-empty">No recordings match this time range.</div>
                ) : (
                  <EmptyArchive
                    hasRecordings={!!status?.counts.recordings}
                    source={status?.source.available}
                    pending={scanning}
                    clear={() => {
                      changeEvent('');
                      setHasNote(false);
                      pinDay('');
                      setSearch('');
                      setQuery('');
                      setCamera('');
                    }}
                  />
                )
              ) : (
                <div className="viewer-layout" ref={viewerRef}>
                  <Player
                    key={`player-${current.id}`}
                    recording={current}
                    timezone={timezone}
                    hasPrev={hasPrevClip}
                    hasNext={hasNextClip}
                    onPrev={() => stepClip(-1)}
                    onNext={() => stepClip(1)}
                    speed={playbackSpeed}
                    onSpeedChange={updateSpeed}
                    autoAdvance={autoAdvance}
                    onToggleAutoAdvance={() => setAutoAdvance(prev => !prev)}
                    onToggleShortcuts={() => setShowShortcuts(prev => !prev)}
                    onTell={tell}
                    onBookmark={() => bookmark(current)}
                    onPrepared={() => {
                      setSelectedId(current.id);
                      setRefresh(n => n + 1);
                    }}
                    onError={setError}
                  />
                  <Details
                    key={`details-${current.id}`}
                    recording={current}
                    camera={currentCamera}
                    timezone={timezone}
                    onSave={() => {
                      setRefresh(n => n + 1);
                      tell('Note saved');
                    }}
                    onError={setError}
                  />
                </div>
              )}

              {day && (
                <TimelinePanel
                  day={day}
                  timeline={timeline}
                  cameras={cameras}
                  timezone={timezone}
                  range={timeRange}
                  selectedRecording={current}
                  onRangeChange={changeTimeRange}
                  onChooseRecording={chooseFromTimeline}
                />
              )}

              {page.items.length > 0 && (
                <section className="recording-section">
                  <div className="section-heading">
                    <h2>{view === 'bookmarks' ? 'Saved recordings' : 'Browse recordings'}</h2>
                  </div>
                  <div className="recording-grid">
                    {page.items.map(r => (
                      <RecordingCard
                        key={r.id}
                        recording={r}
                        active={current?.id === r.id}
                        timezone={timezone}
                        onChoose={() => choose(r)}
                        onBookmark={() => bookmark(r)}
                      />
                    ))}
                  </div>
                  {page.next_cursor && (
                    <div className="load-more">
                      <button type="button" className="secondary" disabled={loadingMore} onClick={loadMore}>
                        {loadingMore ? (
                          <>
                            <LoaderCircle className="spin" size={15} />
                            Loading more…
                          </>
                        ) : (
                          <>
                            Load more recordings
                            <ChevronDown size={15} />
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      </main>

      {showShortcuts && (
        <div className="shortcut-backdrop" role="dialog" aria-label="Keyboard shortcuts" onClick={() => setShowShortcuts(false)}>
          <div className="shortcut-dialog" onClick={e => e.stopPropagation()}>
            <div className="shortcut-head">
              <h2>Keyboard shortcuts</h2>
              <button type="button" className="icon-button" aria-label="Close shortcuts" onClick={() => setShowShortcuts(false)}>
                <X size={16} />
              </button>
            </div>
            <dl className="shortcut-list">
              <div><dt><kbd>Space</kbd></dt><dd>Play / pause</dd></div>
              <div><dt><kbd>←</kbd> / <kbd>→</kbd></dt><dd>Seek ±5s (hold <kbd>Shift</kbd> for ±15s)</dd></div>
              <div><dt><kbd>J</kbd> / <kbd>K</kbd></dt><dd>Previous / next clip</dd></div>
              <div><dt><kbd>[</kbd> / <kbd>]</kbd></dt><dd>Decrease / increase speed</dd></div>
              <div><dt><kbd>B</kbd></dt><dd>Toggle bookmark</dd></div>
              <div><dt><kbd>F</kbd></dt><dd>Toggle fullscreen</dd></div>
              <div><dt><kbd>?</kbd></dt><dd>Show / hide shortcuts</dd></div>
            </dl>
          </div>
        </div>
      )}

      {toast && (
        <div className="toast" role="status">
          <Check size={16} />
          {toast}
        </div>
      )}
    </div>
  );
}

function DatePopover({
  day,
  dates,
  onSelect,
}: {
  day: string;
  dates: {day: string; count: number}[];
  onSelect: (day: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const countsByDay = new Map(dates.map(d => [d.day, d.count]));
  const latestDay = dates[0]?.day || '';
  const initialIso = day || latestDay || new Date().toISOString().slice(0, 10);
  const [month, setMonth] = useState(() => initialIso.slice(0, 7));

  useEffect(() => {
    if (day) setMonth(day.slice(0, 7));
  }, [day]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const [yearNum, monthNum] = month.split('-').map(Number);
  const firstOfMonth = new Date(Date.UTC(yearNum, monthNum - 1, 1));
  const startOffset = (firstOfMonth.getUTCDay() + 6) % 7; // Monday = 0
  const daysInMonth = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
  const monthLabel = new Intl.DateTimeFormat('en-GB', {month: 'long', year: 'numeric', timeZone: 'UTC'}).format(
    firstOfMonth,
  );
  const shiftMonth = (delta: number) => {
    const next = new Date(Date.UTC(yearNum, monthNum - 1 + delta, 1));
    setMonth(`${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`);
  };

  const cells: (string | null)[] = [];
  for (let i = 0; i < startOffset; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push(`${yearNum}-${String(monthNum).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
  }
  const activeCount = day ? countsByDay.get(day) : undefined;

  return (
    <div className="date-popover-wrap" ref={containerRef}>
      <button
        type="button"
        className="date-picker"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen(prev => !prev)}
      >
        <CalendarDays size={16} />
        <span>{dayLabel(day)}</span>
        {activeCount !== undefined && <span className="date-day-count">{activeCount}</span>}
        <ChevronDown size={14} />
      </button>
      <input
        type="date"
        className="sr-date-input"
        aria-label="Recording date"
        value={day}
        onChange={e => {
          onSelect(e.target.value);
          setOpen(false);
        }}
      />
      {open && (
        <>
          <div className="date-popover-scrim" aria-hidden="true" onClick={() => setOpen(false)} />
          <div className="date-popover" role="dialog" aria-label="Choose recording date">
            <div className="date-popover-head">
              <button type="button" className="icon-button" aria-label="Previous month" onClick={() => shiftMonth(-1)}>
                <ChevronLeft size={16} />
              </button>
              <strong>{monthLabel}</strong>
              <button type="button" className="icon-button" aria-label="Next month" onClick={() => shiftMonth(1)}>
                <ChevronRight size={16} />
              </button>
            </div>
            <div className="date-weekdays" aria-hidden="true">
              {['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map(w => (
                <span key={w}>{w}</span>
              ))}
            </div>
            <div className="date-grid">
              {cells.map((iso, idx) => {
                if (!iso) return <span key={`empty-${idx}`} />;
                const count = countsByDay.get(iso) || 0;
                const isSelected = iso === day;
                return (
                  <button
                    type="button"
                    key={iso}
                    className={`date-cell ${count > 0 ? 'has-clips' : ''} ${isSelected ? 'selected' : ''}`}
                    title={count > 0 ? `${dayLabel(iso)}: ${count} recordings` : `${dayLabel(iso)}: no recordings`}
                    onClick={() => {
                      onSelect(iso);
                      setOpen(false);
                    }}
                  >
                    <span>{Number(iso.slice(8, 10))}</span>
                    {count > 0 && <em className="date-cell-count">{count > 99 ? '99+' : count}</em>}
                  </button>
                );
              })}
            </div>
            <div className="date-popover-foot">
              {latestDay && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    onSelect(latestDay);
                    setOpen(false);
                  }}
                >
                  Jump to latest
                </button>
              )}
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  onSelect('');
                  setOpen(false);
                }}
              >
                All dates
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function TimelinePanel({
  day,
  timeline,
  cameras,
  timezone,
  range,
  selectedRecording,
  onRangeChange,
  onChooseRecording,
}: {
  day: string;
  timeline: Timeline | null;
  cameras: Camera[];
  timezone: string;
  range: TimeSlice | null;
  selectedRecording?: Recording | null;
  onRangeChange: (range: TimeSlice | null) => void;
  onChooseRecording: (id: string) => void;
}) {
  const cameraNames = new Map(cameras.map(camera => [camera.id, camera.name]));

  return (
    <section className="timeline-panel" aria-label="Day at a glance">
      <div className="section-heading">
        <div>
          <Clock3 size={16} />
          <h2>Day at a glance</h2>
          <span className="subtle">{dayLabel(day)}</span>
        </div>
        <div className="timeline-actions">
          {range && timeline && (
            <>
              <span className="timeline-range-label">{formatTimeSlice(range, timeline, timezone)}</span>
              <button type="button" className="text-button" onClick={() => onRangeChange(null)}>
                Clear time range
              </button>
            </>
          )}
          <div className="timeline-legend">
            <span>
              <i />
              Recording
            </span>
            <span>
              <i className="event" />
              Event tagged
            </span>
          </div>
        </div>
      </div>

      {timeline ? (
        <div className="timeline-content">
          <div className="timeline-hours" aria-hidden="true">
            <span>00:00</span>
            <span>06:00</span>
            <span>12:00</span>
            <span>18:00</span>
            <span>24:00</span>
          </div>
          <div className="timeline-select-row">
            <span className="timeline-select-spacer" />
            <TimeRangeRail timeline={timeline} timezone={timezone} value={range} onChange={onRangeChange} />
          </div>
          {timeline.lanes.map(lane => {
            const markerPct =
              selectedRecording &&
              selectedRecording.camera_id === lane.camera &&
              selectedRecording.start != null &&
              selectedRecording.start >= timeline.start &&
              selectedRecording.start <= timeline.end
                ? ((selectedRecording.start - timeline.start) / (timeline.end - timeline.start)) * 100
                : null;
            return (
              <div className="timeline-lane" key={lane.camera}>
                <span title={cameraNames.get(lane.camera)}>{cameraNames.get(lane.camera)}</span>
                <div className="timeline-track">
                  {markerPct !== null && (
                    <span
                      className="timeline-playhead"
                      style={{left: `${Math.max(0, Math.min(100, markerPct))}%`}}
                      aria-hidden="true"
                      title={`Selected clip · ${clock(selectedRecording?.start ?? null, timezone, true)}`}
                    />
                  )}
                  {lane.bins.map((count, i) => {
                    const outside = Boolean(range && (i < range.start || i >= range.end));
                    const hasEvent = Boolean(lane.events[i]);
                    const kindMap = lane.event_kinds?.[i];
                    const kindBreakdown = kindMap
                      ? Object.entries(kindMap)
                          .sort((a, b) => b[1] - a[1])
                          .map(([k, n]) => `${n} ${labels[k] || k}`)
                          .join(', ')
                      : '';
                    const tooltip = `${clock(timeline.start + i * timeline.bin_seconds, timezone)} · ${count} recording${count === 1 ? '' : 's'}${kindBreakdown ? ` (${kindBreakdown})` : ''}`;
                    const className = [
                      count ? 'filled' : '',
                      count && hasEvent ? 'has-event' : '',
                      count && outside ? 'outside-range' : '',
                    ]
                      .filter(Boolean)
                      .join(' ');
                    return (
                      <button
                        type="button"
                        key={i}
                        className={className}
                        aria-label={`${cameraNames.get(lane.camera)}, ${tooltip}`}
                        title={tooltip}
                        style={count && !outside ? {opacity: 0.45 + Math.min(count, 5) / 10} : undefined}
                        disabled={!count || outside}
                        onClick={() => {
                          if (lane.first[i]) onChooseRecording(lane.first[i]!);
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            );
          })}
          {!timeline.lanes.length && <div className="timeline-empty">No timed recordings match these filters.</div>}
        </div>
      ) : (
        <div className="timeline-empty">No timed recordings for this date.</div>
      )}
    </section>
  );
}

function EventChips({recording}: {recording: Recording}) {
  return (
    <div className="event-chips">
      {recording.triggers.length ? (
        recording.triggers.map(kind => (
          <span className={`event-chip ${kind}`} key={kind}>
            {eventIcon(kind, 12)}
            {labels[kind] || kind}
          </span>
        ))
      ) : (
        <span className="event-chip unknown">
          <CircleHelp size={12} />
          Event unknown
        </span>
      )}
    </div>
  );
}

function RecordingCard({
  recording: r,
  active,
  timezone,
  onChoose,
  onBookmark,
}: {
  recording: Recording;
  active: boolean;
  timezone: string;
  onChoose: () => void;
  onBookmark: () => void;
}) {
  const [preview, setPreview] = useState(-1);
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [r.id, r.mtime]);

  const spritePosition = () => {
    if (!r.sprite || preview < 0) return undefined;
    const col = preview % r.sprite.columns;
    const row = Math.floor(preview / r.sprite.columns);
    const x = r.sprite.columns > 1 ? (col / (r.sprite.columns - 1)) * 100 : 0;
    const y = r.sprite.rows > 1 ? (row / (r.sprite.rows - 1)) * 100 : 0;
    return `${x}% ${y}%`;
  };

  return (
    <article className={`recording-card ${active ? 'is-active' : ''}`}>
      <button
        type="button"
        className="card-image"
        aria-label={`${r.available ? 'Play' : 'View unavailable'} ${r.camera_name} at ${clock(r.start, timezone)}`}
        onClick={onChoose}
        onMouseMove={e => {
          if (r.sprite && r.sprite.timestamps.length > 0) {
            const box = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(0.9999, (e.clientX - box.left) / box.width));
            setPreview(Math.floor(ratio * r.sprite.timestamps.length));
          }
        }}
        onMouseLeave={() => setPreview(-1)}
      >
        {r.poster && !imageFailed ? (
          <img
            loading="lazy"
            src={media(r, 'poster')}
            alt={`${r.camera_name} recording preview`}
            onError={() => setImageFailed(true)}
          />
        ) : (
          <div className="thumbnail-placeholder">
            <Video size={22} />
            <span>{r.status === 'error' ? 'Preview unavailable' : 'Preparing preview'}</span>
          </div>
        )}
        {preview >= 0 && r.sprite && (
          <div
            className="sprite-preview"
            style={{
              backgroundImage: `url(${media(r, 'sprite')})`,
              backgroundSize: `${r.sprite.columns * 100}% ${r.sprite.rows * 100}%`,
              backgroundPosition: spritePosition(),
            }}
          />
        )}
        <span className="card-camera">{r.camera_name}</span>
        <span className="card-duration">
          {preview >= 0 && r.sprite ? duration(r.sprite.timestamps[preview]) : duration(r.duration)}
        </span>
        {r.available ? (
          <span className="card-play" aria-hidden="true">
            <Play size={18} fill="currentColor" />
          </span>
        ) : (
          <span className="missing-badge">Source missing</span>
        )}
        {active && r.available && <span className="viewing-badge">Viewing</span>}
      </button>
      <div className="card-info">
        <div>
          <button type="button" className="card-time" onClick={onChoose}>
            {clock(r.start, timezone, true)}
          </button>
          <div className="card-actions">
            {r.note.trim() && (
              <span className="card-note-indicator" title={r.note.trim()} aria-hidden="true">
                <StickyNote size={13} />
              </span>
            )}
            <button
              type="button"
              className={`icon-button bookmark-button ${r.bookmarked ? 'saved' : ''}`}
              aria-label={r.bookmarked ? 'Remove bookmark' : 'Bookmark recording'}
              title={r.bookmarked ? 'Remove bookmark' : 'Bookmark recording'}
              aria-pressed={r.bookmarked}
              onClick={onBookmark}
            >
              <Bookmark size={15} fill={r.bookmarked ? 'currentColor' : 'none'} />
            </button>
          </div>
        </div>
        <EventChips recording={r} />
      </div>
    </article>
  );
}

const SPEED_OPTIONS = [0.5, 1, 1.5, 2, 4] as const;

function Player({
  recording: r,
  timezone,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  speed,
  onSpeedChange,
  autoAdvance,
  onToggleAutoAdvance,
  onToggleShortcuts,
  onTell,
  onBookmark,
  onPrepared,
  onError,
}: {
  recording: Recording;
  timezone: string;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  speed: number;
  onSpeedChange: (speed: number) => void;
  autoAdvance: boolean;
  onToggleAutoAdvance: () => void;
  onToggleShortcuts: () => void;
  onTell: (msg: string) => void;
  onBookmark: () => void;
  onPrepared: () => void;
  onError: (e: string) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const [original, setOriginal] = useState(false);
  const [queued, setQueued] = useState(false);

  const proxyJob = r.jobs?.find(j => j.kind === 'proxy');
  const preparationFailed = proxyJob?.status === 'error';
  const preparing =
    !r.proxy && (queued || proxyJob?.status === 'queued' || proxyJob?.status === 'running') && !preparationFailed;

  useEffect(() => {
    if (r.proxy) {
      setQueued(false);
      setFailed(false);
      setOriginal(false);
    }
  }, [r.proxy]);

  useEffect(() => {
    if (video.current) {
      video.current.playbackRate = speed;
    }
  }, [speed, playing]);

  const prepare = async () => {
    try {
      await api(`/recordings/${r.id}/prepare`, {method: 'POST'});
      setQueued(true);
      onPrepared();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  const fullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    if (playing && video.current) {
      video.current.requestFullscreen().catch(() => {});
      return;
    }
    setPlaying(true);
    stage.current?.requestFullscreen().catch(() => {});
  }, [playing]);

  const captureFrame = () => {
    const el = video.current;
    if (!playing || !el || el.videoWidth === 0 || el.videoHeight === 0) {
      onTell('Start playback first to capture a video frame.');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = el.videoWidth;
    canvas.height = el.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
    const camSlug = r.camera_name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'camera';
    const stamp = Math.round((r.start || Date.now() / 1000) + el.currentTime);
    const iso = new Date(stamp * 1000).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    canvas.toBlob(blob => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${camSlug}-${iso}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onTell('Frame saved as PNG');
    }, 'image/png');
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === '?') {
        e.preventDefault();
        onToggleShortcuts();
      } else if (e.key === ' ') {
        e.preventDefault();
        if (!playing) {
          if (r.available) setPlaying(true);
        } else if (video.current) {
          if (video.current.paused) video.current.play().catch(() => {});
          else video.current.pause();
        }
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (!video.current) return;
        e.preventDefault();
        const delta = (e.shiftKey ? 15 : 5) * (e.key === 'ArrowLeft' ? -1 : 1);
        video.current.currentTime = Math.max(0, Math.min(video.current.duration || Infinity, video.current.currentTime + delta));
      } else if (e.key === 'j' || e.key === 'J') {
        if (hasPrev) {
          e.preventDefault();
          onPrev();
        }
      } else if (e.key === 'k' || e.key === 'K') {
        if (hasNext) {
          e.preventDefault();
          onNext();
        }
      } else if (e.key === 'b' || e.key === 'B') {
        e.preventDefault();
        onBookmark();
      } else if (e.key === 'f' || e.key === 'F') {
        if (r.available) {
          e.preventDefault();
          fullscreen();
        }
      } else if (e.key === '[' || e.key === ']') {
        e.preventDefault();
        const idx = SPEED_OPTIONS.indexOf(speed as (typeof SPEED_OPTIONS)[number]);
        const nextIdx =
          e.key === '[' ? Math.max(0, (idx === -1 ? 1 : idx) - 1) : Math.min(SPEED_OPTIONS.length - 1, (idx === -1 ? 1 : idx) + 1);
        onSpeedChange(SPEED_OPTIONS[nextIdx]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [playing, r.available, hasPrev, hasNext, onPrev, onNext, onBookmark, fullscreen, speed, onSpeedChange, onToggleShortcuts]);

  const qualityLabel = [r.height ? `${r.height}p` : 'Original', r.video_codec?.toUpperCase()].filter(Boolean).join(' ');

  return (
    <section className="player-panel">
      <PlaybackStage
        playing={playing}
        videoRef={video}
        stageRef={stage}
        available={r.available}
        src={media(r, r.proxy && !original ? 'proxy' : 'original')}
        poster={r.poster ? media(r, 'poster') : undefined}
        posterAlt={`${r.camera_name} selected recording`}
        onPlay={() => setPlaying(true)}
        onError={() => setFailed(true)}
        onLoadedMetadata={() => {
          if (video.current) video.current.playbackRate = speed;
        }}
        onEnded={() => {
          if (autoAdvance && hasNext) onNext();
        }}
        placeholder={
          <>
            <Video size={40} />
            <span>{r.status === 'error' ? 'Preview unavailable' : 'Preview is being prepared'}</span>
          </>
        }
        unavailable={
          <>
            <Video size={40} />
            <span>The original recording is no longer in the archive</span>
          </>
        }
        caption={
          <>
            {clock(r.start, timezone, true)}
            {r.end ? ` — ${clock(r.end, timezone, true)}` : ''}
          </>
        }
      >
        {r.available && !playing && <span className="quality-badge">{qualityLabel}</span>}
        {r.available && failed && (
          <div className="playback-error">
            <Film size={28} />
            <h3>Prepare this recording for your browser</h3>
            <p>Your browser could not play the original format. A compatible copy keeps the original untouched.</p>
            <button type="button" className="primary" disabled={preparing} onClick={prepare}>
              {preparing ? <LoaderCircle className="spin" size={16} /> : <Film size={16} />}
              {preparing ? 'Preparing playback…' : 'Prepare compatible playback'}
            </button>
            {preparationFailed && (
              <p className="error-text">{proxyJob.error || 'Preparation failed. Try again.'}</p>
            )}
          </div>
        )}
      </PlaybackStage>

      <div className="player-toolbar">
        <div className="player-title">
          <div className="clip-step-buttons">
            <button
              type="button"
              className="icon-button"
              aria-label="Previous clip"
              title="Previous clip (J)"
              disabled={!hasPrev}
              onClick={onPrev}
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Next clip"
              title="Next clip (K)"
              disabled={!hasNext}
              onClick={onNext}
            >
              <ChevronRight size={16} />
            </button>
          </div>
          <strong>{r.camera_name}</strong>
          <span>{duration(r.duration)}</span>
        </div>
        <div className="player-actions">
          <select
            className="speed-select"
            aria-label="Playback speed"
            title="Playback speed ([ / ])"
            value={speed}
            onChange={e => onSpeedChange(Number(e.target.value))}
          >
            {SPEED_OPTIONS.map(opt => (
              <option key={opt} value={opt}>
                {opt}×
              </option>
            ))}
          </select>
          {r.available && (
            <button
              type="button"
              className="icon-button"
              aria-label="Capture still frame"
              title="Capture still frame (PNG)"
              onClick={captureFrame}
            >
              <CameraIcon size={16} />
            </button>
          )}
          {r.available && <ShareControls recordingId={r.id} />}
          <button
            type="button"
            className={`icon-button ${r.bookmarked ? 'saved' : ''}`}
            aria-label={r.bookmarked ? 'Remove selected bookmark' : 'Bookmark selected recording'}
            title={r.bookmarked ? 'Remove bookmark (B)' : 'Bookmark recording (B)'}
            onClick={onBookmark}
          >
            <Bookmark size={17} fill={r.bookmarked ? 'currentColor' : 'none'} />
          </button>
          {r.available && (
            <a
              className="icon-button"
              aria-label="Download original recording"
              title="Download original recording"
              href={`${media(r, 'original')}&download=true`}
            >
              <ArrowDownToLine size={17} />
            </a>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="Full screen"
            title="Full screen (F)"
            onClick={fullscreen}
            disabled={!r.available}
          >
            <Maximize2 size={17} />
          </button>
          <button
            type="button"
            className="icon-button shortcuts-button"
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
            onClick={onToggleShortcuts}
          >
            <CircleHelp size={16} />
          </button>
        </div>
      </div>

      {r.available && (
        <div className="playback-options">
          <span>
            <Film size={14} />
            {r.proxy && !original ? 'Compatible playback copy' : 'Original recording'}
          </span>
          <div className="playback-options-right">
            <label className="auto-advance-toggle">
              <input type="checkbox" checked={autoAdvance} onChange={onToggleAutoAdvance} />
              <span>Auto-advance</span>
            </label>
            {r.proxy ? (
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  setOriginal(!original);
                  setFailed(false);
                }}
              >
                {original ? 'Use compatible copy' : 'View original'}
              </button>
            ) : (
              <button type="button" className="text-button" disabled={preparing} onClick={prepare}>
                {preparing ? 'Preparing compatible copy…' : 'Prepare compatible copy'}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function Details({
  recording: r,
  camera,
  timezone,
  onSave,
  onError,
}: {
  recording: Recording;
  camera: Camera | undefined;
  timezone: string;
  onSave: () => void;
  onError: (s: string) => void;
}) {
  const [tab, setTab] = useState<'details' | 'device'>('details');
  const [note, setNote] = useState(r.note);
  const [saving, setSaving] = useState(false);

  const dirty = note !== r.note;

  const save = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      await api(`/recordings/${r.id}`, {method: 'PATCH', body: JSON.stringify({note})});
      onSave();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const streamLabel = r.stream
    ? r.stream.toLowerCase() === 'main'
      ? 'Main stream'
      : r.stream.toLowerCase() === 'sub'
        ? 'Sub stream'
        : r.stream
    : null;
  const rateParts: string[] = [];
  if (r.fps) rateParts.push(`${Number(r.fps.toFixed(1))} fps`);
  if (r.bitrate) {
    rateParts.push(
      r.bitrate >= 1_000_000
        ? `${(r.bitrate / 1_000_000).toFixed(1)} Mbps`
        : `${Math.round(r.bitrate / 1000)} kbps`,
    );
  }
  const fields: [string, string][] = [
    [r.time_source === 'filename' ? 'Filename time' : 'Recorded', clock(r.start, timezone, true)],
    ['Duration', duration(r.duration)],
    ['Resolution', r.width && r.height ? `${r.width} × ${r.height}` : 'Preparing'],
    ...(streamLabel ? ([['Stream', streamLabel]] as [string, string][]) : []),
    ...(rateParts.length ? ([['Frame rate & bitrate', rateParts.join(' · ')]] as [string, string][]) : []),
    ['Video', r.video_codec?.toUpperCase() || 'Preparing'],
    ['Audio', r.audio_codec?.toUpperCase() || (r.status === 'ready' ? 'No audio' : 'Preparing')],
    ['File size', bytes(r.size)],
  ];

  const provenanceLabel = r.event_match
    ? `Matched from camera SD (${r.event_match.offset_seconds >= 0 ? '+' : ''}${r.event_match.offset_seconds.toFixed(1)}s)`
    : (r.trigger_sources || []).some(s => s.source === 'filename')
      ? 'From filename'
      : null;

  const eventHelp = r.event_match
    ? 'Camera-reported events from a recording matched by camera and start time. FTP and camera recordings can have different boundaries; these are not exact event timestamps.'
    : r.triggers_known
      ? 'Labels apply to this recording. Exact event timing may be unavailable.'
      : r.event_recovery_status === 'camera_history_unavailable'
        ? 'The camera returned no recordings for this day. The backup still exists, but its filename has no event flags. The camera copy may have been overwritten or never recorded there.'
        : r.event_recovery_status === 'no_reliable_match'
          ? 'Camera history was searched, but no unambiguous event match was found for this backup.'
          : r.event_recovery_status === 'search_failed'
            ? 'The camera history search failed and will be retried. The backup remains available.'
            : 'Event recovery is pending. The backup filename does not contain event flags.';

  return (
    <aside className="details-panel">
      <div className="detail-tabs" role="tablist" aria-label="Recording inspector">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'details'}
          className={tab === 'details' ? 'active' : ''}
          onClick={() => setTab('details')}
        >
          <Info size={14} />
          Recording details
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'device'}
          className={tab === 'device' ? 'active' : ''}
          onClick={() => setTab('device')}
        >
          <CameraIcon size={14} />
          Device
        </button>
      </div>

      <div className="details-body">
        {tab === 'details' ? (
          <>
            <div className="detail-label-row">
              <div className="detail-label">Events</div>
              {provenanceLabel && <span className="provenance-pill">{provenanceLabel}</span>}
            </div>
            <EventChips recording={r} />
            <p className="detail-help">{eventHelp}</p>
            <dl className="metadata-list">
              {fields.map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            {r.time_warning && <p className="notice">{r.time_warning}</p>}
            <div className="note-heading">
              <label htmlFor="recording-note">Note</label>
              {dirty && <span className="note-hint">Unsaved</span>}
            </div>
            <textarea
              id="recording-note"
              placeholder="Add a note…"
              value={note}
              maxLength={5000}
              onChange={e => setNote(e.target.value)}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  save();
                }
              }}
            />
            {dirty && (
              <button type="button" className="secondary note-save" disabled={saving} onClick={save}>
                {saving ? 'Saving…' : 'Save note'}
              </button>
            )}
            <details className="raw-details">
              <summary>
                <span>Source metadata</span>
                <ChevronDown size={14} />
              </summary>
              <p className="file-path">{r.path}</p>
              <p>Timestamp source: {r.time_source}</p>
              {r.event_match && (
                <>
                  <p>
                    Event source: camera recording matched by time ({r.event_match.offset_seconds.toFixed(1)}s filename
                    offset)
                  </p>
                  <p className="file-path">{r.event_match.device_filename}</p>
                  <p>
                    Camera recording: {clock(r.event_match.start, timezone, true)} –{' '}
                    {clock(r.event_match.end, timezone, true)}
                  </p>
                </>
              )}
              {r.error && <p className="error-text">{r.error}</p>}
              <pre>{JSON.stringify(r.probe || {status: 'Media inspection pending'}, null, 2)}</pre>
            </details>
          </>
        ) : (
          <>
            <div className="detail-label">Latest device observation</div>
            <h3>{camera?.name || r.camera_name}</h3>
            <p className="detail-help">Device settings describe when they were collected, not when this recording was made.</p>
            {camera?.last_seen && (
              <p className="observed-at">
                Collected {new Date(camera.last_seen * 1000).toLocaleString('en-GB', {timeZone: timezone})}
              </p>
            )}
            {camera?.summary?.has_metadata ? (
              <>
                <CameraTelemetryList camera={camera} timezone={timezone} />
                <CameraRawMetadata cameraId={camera.id} label="All collected metadata" />
              </>
            ) : (
              <div className="device-empty">
                <CameraIcon size={28} />
                <p>Connect this archive folder to a camera under Indexing &amp; storage to see device metadata.</p>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

function EmptyArchive({
  hasRecordings,
  source,
  pending,
  clear,
}: {
  hasRecordings: boolean;
  source: boolean | null | undefined;
  pending: boolean;
  clear: () => void;
}) {
  return (
    <div className="empty-archive">
      <h2>
        {hasRecordings
          ? 'No recordings match these filters'
          : source === false
            ? 'Archive unavailable'
            : pending
              ? 'Indexing recordings'
              : 'No recordings yet'}
      </h2>
      <p>
        {hasRecordings
          ? 'Try a different date, camera, or event type.'
          : source === false
            ? 'Check the recording source connection.'
            : pending
              ? 'Recordings will appear as they are indexed.'
              : 'Scan the archive to find recordings.'}
      </p>
      {hasRecordings && (
        <button type="button" className="primary" onClick={clear}>
          Clear filters
          <ArrowRight size={15} />
        </button>
      )}
    </div>
  );
}

function CamerasView({
  cameras,
  onUpdate,
  onError,
}: {
  cameras: Camera[];
  onUpdate: () => void;
  onError: (s: string) => void;
}) {
  const folders = cameras.filter(c => !c.device_host);
  if (!cameras.length) {
    return (
      <div className="empty-archive">
        <CameraIcon size={36} />
        <h2>No cameras discovered yet</h2>
        <p>Start the worker with your local camera configuration, or index an archive folder.</p>
      </div>
    );
  }

  return (
    <div className="device-grid">
      {cameras.map(camera => (
        <section className="device-card" key={camera.id}>
          <div className="device-card-top">
            <span className="device-icon">
              <CameraIcon size={20} />
            </span>
            <span className={`connection-pill ${camera.status === 'online' ? 'connected' : ''}`}>
              {cameraStatusLabel(camera.status)}
            </span>
          </div>
          <h2>{camera.name}</h2>
          <p>{camera.summary?.model || camera.device_host || 'Local recording source'}</p>
          <dl className="metadata-list">
            <div>
              <dt>Recordings</dt>
              <dd>{camera.recordings.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Archive size</dt>
              <dd>{bytes(camera.bytes)}</dd>
            </div>
            <div>
              <dt>Last recording</dt>
              <dd className={camera.latest && Date.now() / 1000 - camera.latest > 86400 ? 'telemetry-warn' : ''}>
                {camera.latest ? relativeAge(camera.latest) : 'None yet'}
              </dd>
            </div>
            <div>
              <dt>Folder</dt>
              <dd>{camera.folder || 'Not mapped'}</dd>
            </div>
            {camera.summary?.firm_ver && (
              <div>
                <dt>Firmware</dt>
                <dd>{camera.summary.firm_ver}</dd>
              </div>
            )}
            {camera.summary?.hdd && camera.summary.hdd.length > 0 && (
              <div>
                <dt>SD / Storage</dt>
                <dd>{formatHddSummary(camera.summary.hdd)}</dd>
              </div>
            )}
            {(camera.summary?.link_type || camera.summary?.rtsp_enabled !== undefined) && (
              <div>
                <dt>Network &amp; RTSP</dt>
                <dd>{formatNetworkSummary(camera.summary)}</dd>
              </div>
            )}
            {camera.summary?.clock_drift_seconds != null && (
              <div>
                <dt>Clock drift</dt>
                <dd className={Math.abs(camera.summary.clock_drift_seconds) > 5 ? 'telemetry-warn' : ''}>
                  {camera.summary.clock_drift_seconds > 0 ? '+' : ''}
                  {camera.summary.clock_drift_seconds}s
                </dd>
              </div>
            )}
            {camera.summary?.battery_percent != null && (
              <div>
                <dt>Battery</dt>
                <dd>{camera.summary.battery_percent}%</dd>
              </div>
            )}
            <div>
              <dt>Metadata reads</dt>
              <dd>{camera.summary?.coverage_collected ?? 0} collected</dd>
            </div>
          </dl>
          {camera.device_host && !camera.folder && folders.length > 0 && (
            <label className="mapping-select">
              Connect archive folder
              <select
                aria-label={`Archive folder for ${camera.name}`}
                defaultValue=""
                onChange={e => {
                  if (e.target.value) {
                    api(`/cameras/${camera.id}/mapping`, {
                      method: 'POST',
                      body: JSON.stringify({archive_camera_id: e.target.value}),
                    })
                      .then(onUpdate)
                      .catch(err => onError(err.message));
                  }
                }}
              >
                <option value="" disabled>
                  Choose a folder…
                </option>
                {folders.map(f => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <CameraRawMetadata cameraId={camera.id} label="Metadata and coverage" />
        </section>
      ))}
    </div>
  );
}

function formatHddSummary(hdd: NonNullable<Camera['summary']>['hdd']) {
  if (!hdd || hdd.length === 0) return 'None';
  return hdd
    .map(disk => {
      if (!disk.mount) return 'Unmounted';
      if (!disk.format) return 'Unformatted';
      const cap = disk.capacity_mb || 0;
      const used = disk.size_mb || 0;
      if (!cap) return 'Mounted';
      const pct = Math.min(100, Math.round((used / cap) * 100));
      return `${(used / 1024).toFixed(1)} / ${(cap / 1024).toFixed(1)} GB (${pct}%)`;
    })
    .join(', ');
}

function formatNetworkSummary(summary: NonNullable<Camera['summary']>) {
  const parts: string[] = [];
  if (summary.link_type) {
    const wifi = summary.wifi_signal != null && summary.link_type.toUpperCase().includes('WIFI')
      ? ` (signal ${summary.wifi_signal}/4)`
      : '';
    parts.push(`${summary.link_type}${wifi}`);
  }
  if (summary.rtsp_enabled !== null && summary.rtsp_enabled !== undefined) {
    parts.push(summary.rtsp_enabled ? `RTSP ${summary.rtsp_port || 554}` : 'RTSP disabled');
  }
  return parts.join(' · ') || 'Unknown';
}

function CameraTelemetryList({camera, timezone}: {camera: Camera; timezone: string}) {
  const s = camera.summary;
  const stale = Boolean(camera.latest && Date.now() / 1000 - camera.latest > 86400);
  const drift = s?.clock_drift_seconds;
  return (
    <dl className="metadata-list">
      <div>
        <dt>Model</dt>
        <dd>{s?.model || 'Unknown'}</dd>
      </div>
      {s?.firm_ver && (
        <div>
          <dt>Firmware</dt>
          <dd>{s.hard_ver ? `${s.firm_ver} (${s.hard_ver})` : s.firm_ver}</dd>
        </div>
      )}
      <div>
        <dt>Address</dt>
        <dd>{camera.device_host || 'Archive only'}</dd>
      </div>
      <div>
        <dt>Connection</dt>
        <dd className={camera.status === 'unreachable' ? 'telemetry-warn' : ''}>{cameraStatusLabel(camera.status)}</dd>
      </div>
      <div>
        <dt>Last recording</dt>
        <dd className={stale ? 'telemetry-warn' : ''} title={camera.latest ? new Date(camera.latest * 1000).toLocaleString('en-GB', {timeZone: timezone}) : ''}>
          {camera.latest ? relativeAge(camera.latest) : 'None yet'}
        </dd>
      </div>
      {s?.hdd && s.hdd.length > 0 && (
        <div>
          <dt>SD / Storage</dt>
          <dd>{formatHddSummary(s.hdd)}</dd>
        </div>
      )}
      {(s?.link_type || s?.rtsp_enabled !== undefined) && (
        <div>
          <dt>Network &amp; RTSP</dt>
          <dd>{formatNetworkSummary(s)}</dd>
        </div>
      )}
      {drift != null && (
        <div>
          <dt>Clock drift</dt>
          <dd className={Math.abs(drift) > 5 ? 'telemetry-warn' : ''}>
            {drift > 0 ? '+' : ''}
            {drift}s
          </dd>
        </div>
      )}
      {s?.battery_percent != null && (
        <div>
          <dt>Battery</dt>
          <dd>{s.battery_percent}%</dd>
        </div>
      )}
    </dl>
  );
}

function CameraRawMetadata({cameraId, label}: {cameraId: string; label: string}) {
  const [open, setOpen] = useState(false);
  const [metadata, setMetadata] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setMetadata(null);
    setError('');
  }, [cameraId]);

  useEffect(() => {
    if (!open || metadata !== null || loading) return;
    let canceled = false;
    setLoading(true);
    api<Camera>(`/cameras/${cameraId}`)
      .then(cam => {
        if (!canceled) {
          setMetadata(cam.metadata ?? {});
          setLoading(false);
        }
      })
      .catch(err => {
        if (!canceled) {
          setError(err.message);
          setLoading(false);
        }
      });
    return () => {
      canceled = true;
    };
  }, [open, cameraId, metadata, loading]);

  return (
    <details className="raw-details" onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <span>{label}</span>
        <ChevronDown size={14} />
      </summary>
      {loading && <p className="detail-help">Loading metadata…</p>}
      {error && <p className="error-text">{error}</p>}
      {metadata !== null && <pre>{JSON.stringify(metadata, null, 2)}</pre>}
    </details>
  );
}

type ActiveShareSummary = {
  id: string;
  recording_id: string;
  camera_id: string;
  camera_name: string;
  filename: string;
  start: number | null;
  local_day: string | null;
  created_at: number;
  expires_at: number;
};

function StatusView({
  status,
  cameras,
  timezone,
  scanning,
  onScan,
  onOpenClip,
  onError,
  onTell,
}: {
  status: Status | null;
  cameras: Camera[];
  timezone: string;
  scanning: boolean;
  onScan: () => void;
  onOpenClip: (recordingId: string, cameraId: string, day: string | null) => void;
  onError: (message: string) => void;
  onTell: (message: string) => void;
}) {
  const [shares, setShares] = useState<ActiveShareSummary[]>([]);
  const [sharesLoaded, setSharesLoaded] = useState(false);

  const loadShares = useCallback(() => {
    api<ActiveShareSummary[]>('/shares')
      .then(list => {
        setShares(list);
        setSharesLoaded(true);
      })
      .catch(e => onError(e.message));
  }, [onError]);

  useEffect(() => {
    loadShares();
  }, [loadShares]);

  const stats = [
    ['Indexed recordings', status?.counts.recordings.toLocaleString() || '0', Film],
    ['Original recordings', bytes(status?.counts.bytes || 0), HardDrive],
    ['Previews ready', status?.counts.previews.toLocaleString() || '0', LayoutGrid],
    ['Awaiting processing', status?.counts.pending.toLocaleString() || '0', Clock3],
  ] as const;

  const cacheBytes = status?.cache.bytes || 0;
  const cacheBudget = status?.cache.budget || 1;
  const cachePercent = cacheBytes > 0 ? Math.min(100, Math.max(2, (cacheBytes / cacheBudget) * 100)) : 0;
  const recovery = status?.event_recovery;
  const recoverySummary = recovery?.total_days
    ? `Camera history searched for ${recovery.searched_days} of ${recovery.total_days} camera-days${recovery.failed_days ? ` (${recovery.failed_days} failed)` : ''}. Older events may be unavailable after camera storage overwrites them.`
    : 'Older events may be unavailable after camera storage overwrites them. Uncertain matches stay unknown.';

  const totalHours = status?.counts.seconds ? (status.counts.seconds / 3600).toFixed(1) : '0';
  const spanLabel =
    status?.counts.first_day && status?.counts.last_day
      ? `${dayLabel(status.counts.first_day)} – ${dayLabel(status.counts.last_day)} · ${totalHours} hours across ${status.counts.cameras} ${status.counts.cameras === 1 ? 'camera' : 'cameras'}`
      : null;

  const totalCameraBytes = cameras.reduce((acc, c) => acc + c.bytes, 0) || 1;
  const camerasBySize = [...cameras].sort((a, b) => b.bytes - a.bytes);

  async function revokeShare(id: string) {
    try {
      await api(`/shares/${id}`, {method: 'DELETE'});
      setShares(prev => prev.filter(s => s.id !== id));
      onTell('Share link revoked.');
    } catch (e) {
      onError((e as Error).message);
    }
  }

  return (
    <>
      <div className="page-heading">
        <div className="heading-row">
          <div>
            <h1>Indexing &amp; storage</h1>
            {spanLabel && <p className="archive-span">{spanLabel}</p>}
          </div>
          <button type="button" className="secondary" onClick={onScan}>
            <RefreshCw size={15} className={scanning ? 'spin' : ''} />
            {scanning ? 'Indexing…' : 'Scan archive'}
          </button>
        </div>
      </div>

      <div className="stats-grid">
        {stats.map(([label, value, StatIcon]) => (
          <div className="stat-card" key={label}>
            <StatIcon size={18} />
            <strong>{value}</strong>
            <span>{label}</span>
          </div>
        ))}
      </div>

      <div className="notice">
        <Info size={17} />
        <span>
          <strong>{status?.counts.event_tagged?.toLocaleString() || 0} recordings with event labels.</strong>{' '}
          {recoverySummary}
        </span>
      </div>

      <div className="status-grid">
        <section className="status-card">
          <h2>
            <FolderOpen size={17} />
            Recording source
          </h2>
          <p className="file-path">{status?.archive || 'Not configured'}</p>
          <dl className="metadata-list">
            <div>
              <dt>Source</dt>
              <dd>
                {status?.source.available === true
                  ? 'Available'
                  : status?.source.available === false
                    ? 'Unavailable'
                    : 'Not checked yet'}
              </dd>
            </div>
            <div>
              <dt>Access</dt>
              <dd>Read only</dd>
            </div>
            <div>
              <dt>Latest scan</dt>
              <dd>
                {scanStatusLabel(status?.scan.status)}
                {status?.scan.finished_at ? ` · ${relativeAge(status.scan.finished_at)}` : ''}
              </dd>
            </div>
            <div>
              <dt>Files seen in scan</dt>
              <dd>{status?.scan.seen?.toLocaleString() || '0'}</dd>
            </div>
            {(status?.scan.added !== undefined || status?.scan.changed !== undefined || status?.scan.missing !== undefined) && (
              <div>
                <dt>Last scan delta</dt>
                <dd>
                  +{status?.scan.added ?? 0} added · {status?.scan.changed ?? 0} changed · {status?.scan.missing ?? 0} missing
                </dd>
              </div>
            )}
          </dl>
          {status?.scan.error && <p className="error-text">{status.scan.error}</p>}
        </section>

        <section className="status-card">
          <h2>
            <Database size={17} />
            Preview &amp; playback cache
          </h2>
          <strong className="cache-number">
            {bytes(cacheBytes)} <span>of {bytes(status?.cache.budget || 0)}</span>
          </strong>
          <div className="storage-meter">
            {cachePercent > 0 && <span style={{width: `${cachePercent}%`}} />}
          </div>
          <p>
            Thumbnails and compatible playback copies are stored separately. Clearing cached previews does not affect
            notes, bookmarks, or captured metadata.
          </p>
          <dl className="metadata-list">
            <div>
              <dt>Worker</dt>
              <dd>{status?.worker.online ? 'Running' : 'Offline'}</dd>
            </div>
            <div>
              <dt>Active worker lanes</dt>
              <dd>{status?.worker.active?.length ? status.worker.active.join(', ') : 'Idle'}</dd>
            </div>
            <div>
              <dt>Processing errors</dt>
              <dd>{status?.counts.errors || 0}</dd>
            </div>
          </dl>
        </section>

        {camerasBySize.length > 0 && (
          <section className="status-card">
            <h2>
              <HardDrive size={17} />
              Storage by camera
            </h2>
            <div className="camera-storage-list">
              {camerasBySize.map(cam => {
                const pct = cam.bytes > 0 ? Math.max(2, Math.round((cam.bytes / totalCameraBytes) * 100)) : 0;
                return (
                  <div className="camera-storage-row" key={cam.id}>
                    <div className="camera-storage-head">
                      <strong>{cam.name}</strong>
                      <span>
                        {bytes(cam.bytes)} · {cam.recordings.toLocaleString()} clips
                      </span>
                    </div>
                    <div className="storage-meter">
                      {pct > 0 && <span style={{width: `${pct}%`}} />}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <section className="status-card">
          <h2>
            <LockKeyhole size={17} />
            Active share links ({shares.length})
          </h2>
          {!sharesLoaded ? (
            <p className="detail-help">Loading active shares…</p>
          ) : shares.length === 0 ? (
            <p className="detail-help">No active public share links across the archive.</p>
          ) : (
            <div className="active-shares-list">
              {shares.map(share => (
                <div className="active-share-row" key={share.id}>
                  <div className="active-share-meta">
                    <strong>{share.camera_name}</strong>
                    <span>
                      {share.local_day ? dayLabel(share.local_day) : share.filename}
                      {share.start ? ` · ${clock(share.start, timezone, true)}` : ''}
                    </span>
                    <span className="detail-help">
                      Expires {new Date(share.expires_at * 1000).toLocaleString('en-GB', {timeZone: timezone})}
                    </span>
                  </div>
                  <div className="active-share-actions">
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => onOpenClip(share.recording_id, share.camera_id, share.local_day)}
                    >
                      Open clip
                    </button>
                    <button type="button" className="secondary" onClick={() => revokeShare(share.id)}>
                      Revoke
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
