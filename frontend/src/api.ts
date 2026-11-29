export type Recording = {
  id: string; filename: string; path: string; camera_id: string; camera_name: string;
  size: number; mtime: number; start: number | null; end: number | null; duration: number | null;
  width: number | null; height: number | null; fps: number | null; bitrate?: number | null; video_codec: string | null;
  audio_codec: string | null; time_source: string; time_warning: string | null; stream: string | null;
  triggers: string[]; triggers_known: boolean; poster: boolean; proxy: boolean; status: string; available: boolean;
  note: string; bookmarked: boolean; error: string | null;
  sprite: { width: number; height: number; columns: number; rows: number; timestamps: number[] } | null;
  probe?: unknown; trigger_sources?: {kind: string; source: string}[];
  event_match?: {start: number; end: number; captured_at: number; offset_seconds: number; device_filename: string} | null;
  event_recovery_status?: string;
  jobs?: {kind: string; status: string; error: string | null}[];
};
export type CameraHdd = {
  capacity_mb?: number | null;
  size_mb?: number | null;
  mount?: boolean;
  format?: boolean;
  storage_type?: number | null;
};
export type CameraSummary = {
  has_metadata?: boolean;
  captured_at?: number | null;
  model?: string | null;
  firm_ver?: string | null;
  hard_ver?: string | null;
  rtsp_enabled?: boolean | null;
  rtsp_port?: number | null;
  link_type?: string | null;
  wifi_signal?: number | null;
  hdd?: CameraHdd[];
  clock_drift_seconds?: number | null;
  battery_percent?: number | null;
  coverage_collected?: number;
  coverage_total?: number;
};
export type Camera = {
  id: string; name: string; device_host: string | null; folder: string | null;
  status: string; recordings: number; bytes: number; latest: number | null; last_seen: number | null;
  summary?: CameraSummary;
  metadata?: { captured_at?: number; coverage?: Record<string,string>;
    host?: {GetDevInfo?: {DevInfo?: {model?: string; firmVer?: string; hardVer?: string}}};
    channel?: Record<string,unknown>;
  };
};
export type Status = {
  archive: string; timezone: string; read_only: boolean;
  counts: {recordings: number; bytes: number; seconds: number; previews: number; errors: number; pending: number; cameras: number; first_day: string | null; last_day: string | null; event_tagged: number};
  event_recovery?: {searched_days: number; total_days: number; failed_days: number; empty_days: number};
  source: {available: boolean | null; error?: string};
  scan: {status: string; seen?: number; added?: number; changed?: number; missing?: number; finished_at?: number; error?: string};
  worker: {online: boolean; active?: string[]}; cache: {bytes: number; budget: number};
  collector: {updated_at?: number; error?: string; devices?: {host: string; status: string; error?: string; event_error?: string}[]};
};
export type Page = {items: Recording[]; next_cursor: string | null; total?: number; event_counts?: Record<string, number>};
export type Timeline = {start: number; end: number; bin_seconds: number; lanes: {camera: string; bins: number[]; events: number[]; event_kinds?: Record<string, number>[]; first: (string | null)[]}[]};

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, { ...options, headers: {'Content-Type': 'application/json', ...options?.headers} });
  if (!response.ok) {
    if (response.status === 401 && path !== '/login') window.dispatchEvent(new Event('reoui-session-expired'));
    const data = await response.json().catch(() => ({}));
    throw new Error(typeof data.detail === 'string' ? data.detail : `Request failed (${response.status})`);
  }
  return response.json() as Promise<T>;
}
export const media = (recording: Recording, kind: string) => `/api/media/${recording.id}/${kind}?v=${recording.mtime}`;
export function bytes(value: number) {
  if (value < 1000) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let amount = value / 1000; let index = 0;
  while (amount >= 1000 && index < units.length - 1) { amount /= 1000; index++; }
  return `${amount.toFixed(amount >= 100 ? 0 : 1)} ${units[index]}`;
}
export function duration(seconds: number | null) {
  if (seconds === null) return '—';
  const value = Math.max(0, Math.round(seconds));
  return value >= 3600 ? `${Math.floor(value / 3600)}:${String(Math.floor(value / 60) % 60).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`
    : `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}
export function clock(stamp: number | null, timezone: string, seconds = false) {
  return stamp ? new Intl.DateTimeFormat('en-GB', {timeZone: timezone, hour: '2-digit', minute: '2-digit', ...(seconds ? {second: '2-digit'} : {})}).format(stamp * 1000) : 'Time unknown';
}
export function dayLabel(day: string) {
  return day ? new Intl.DateTimeFormat('en-GB', {day:'numeric',month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(`${day}T12:00:00Z`)) : 'All dates';
}
export function relativeAge(stamp: number | null) {
  if (!stamp) return 'None';
  const diff = Math.max(0, Math.round(Date.now() / 1000 - stamp));
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}
