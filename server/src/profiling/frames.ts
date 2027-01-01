// Arma writes two representations of a frame. Trace timestamps are microseconds,
// text timestamps are milliseconds. Work in milliseconds after decoding.
interface Span {
  thread: string;
  name: string;
  start: number;
  end: number;
  info: string;
}
export type ProfileScope = {
  thread: string;
  kind: 'engine' | 'call' | 'scheduled';
  name: string;
  calls: number;
  ms: number;
  longestMs: number;
};
export const msValue = (n: number) => Math.round(n * 10000) / 10000;
export const normalAsset = (s: string) => s.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();

function decodeTrace(text: string): Span[] {
  // Some Arma builds write literal tabs and newlines in script labels.
  const data = JSON.parse(text.replace(/[\x00-\x1f]/g, ' '));
  const events = Array.isArray(data) ? data : data?.traceEvents;
  if (!Array.isArray(events)) throw Error('trace 이벤트 목록이 없습니다.');
  const names = new Map<number, string>();
  for (const e of events)
    if (e?.ph === 'M' && e.name === 'thread_name' && typeof e.args?.name === 'string')
      names.set(e.tid, e.args.name);
  const spans: Span[] = [];
  for (const e of events) {
    if (
      e?.ph !== 'X' ||
      typeof e.name !== 'string' ||
      !Number.isFinite(e.ts) ||
      !Number.isFinite(e.dur) ||
      e.dur <= 0
    )
      continue;
    spans.push({
      thread: names.get(e.tid) ?? 'T' + e.tid,
      name: e.name,
      start: e.ts / 1000,
      end: (e.ts + e.dur) / 1000,
      info: typeof e.args?.info === 'string' ? e.args.info : '',
    });
  }
  return spans;
}

function decodeLog(text: string): Span[] {
  const spans: Span[] = [];
  let thread = 'Main Thread';
  for (const line of text.split(/\r?\n/)) {
    const head = /^\s*\*?\s*Thread\s*:?\s+(.+)$/i.exec(line);
    if (head) {
      thread = head[1]!.trim();
      continue;
    }
    const m = /^\s*([^\s;]+);\s*([^;]+);\s*([^;]+);\s*(.*)$/.exec(line);
    if (!m) continue;
    const start = Number(m[2]),
      duration = Number(m[3]);
    if (!Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0) continue;
    spans.push({ thread, name: m[1]!, start, end: start + duration, info: m[4]!.replace(/^"|"$/g, '') });
  }
  return spans;
}

function safeFunctionLabel(s: Span) {
  if (s.name === 'scrVM') return /^(\w+_fnc_\w+)(?::\d+)?$/i.exec(s.info.trim())?.[1];
  if (s.name !== 'gsEva') return;
  // Only direct calls, optionally preceded by a plain argument list.
  return /^(?:\[[\w\s'".,+-]*\]\s*)?call\s+(\w+_fnc_\w+)\s*;?$/i.exec(s.info.trim())?.[1];
}

export function frameFrom(text: string, format: 'trace' | 'log') {
  const spans = format === 'trace' ? decodeTrace(text) : decodeLog(text);
  if (!spans.length) throw Error('읽을 수 있는 프로파일링 구간이 없습니다.');
  const main =
    spans.find((s) => s.name === 'total' && s.thread === 'Main Thread') ??
    spans.find((s) => s.name === 'total') ??
    spans.find((s) => s.name === 'sLoop');
  type Bucket = { row: ProfileScope; until: number };
  const byScope = new Map<string, Bucket>();
  const assets = new Map<string, { scope: string; path: string; events: number }>();
  function include(s: Span, kind: ProfileScope['kind'], name: string) {
    const id = JSON.stringify([s.thread, kind, name]);
    let bucket = byScope.get(id);
    if (!bucket) {
      bucket = { row: { thread: s.thread, kind, name, calls: 0, ms: 0, longestMs: 0 }, until: -Infinity };
      byScope.set(id, bucket);
    }
    const row = bucket.row;
    row.calls++;
    row.ms += Math.max(0, s.end - Math.max(s.start, bucket.until));
    row.longestMs = Math.max(row.longestMs, s.end - s.start);
    bucket.until = Math.max(bucket.until, s.end);
  }
  for (const s of spans.sort((a, b) => a.start - b.start)) {
    include(s, 'engine', s.name);
    const fn = safeFunctionLabel(s);
    if (fn) include(s, s.name === 'scrVM' ? 'scheduled' : 'call', fn);
    // Preserve only virtual paths. Do not copy script snippets or local paths
    // from args.info. A filename in an I/O event is not proof of residency.
    if (s.name === 'scrVM' || s.name === 'gsEva') continue;
    const info = normalAsset(s.info);
    for (const m of info.matchAll(
      /(?:^|[:\s,])([a-z0-9_@.-]+(?:\/[a-z0-9_@.-]+)+\.(?:paa|pac|dds|p3d|rvmat))(?=$|[:,\s])/g,
    )) {
      const raw = m[1]!;
      const v = raw.includes('.pbo/') ? raw.replace(/^.*\/([^/]+\.pbo\/)/, '$1') : raw;
      if (v.includes('..') || v.length > 512) continue;
      const id = s.name + ' ' + v;
      const hit = assets.get(id) ?? { scope: s.name, path: v, events: 0 };
      hit.events++;
      assets.set(id, hit);
    }
  }
  const scopes = [...byScope.values()]
    .map(({ row }) => ({ ...row, ms: msValue(row.ms), longestMs: msValue(row.longestMs) }))
    .sort((a, b) => b.ms - a.ms);
  return {
    format,
    events: spans.length,
    root: main?.name ?? null,
    frameMs: main ? msValue(main.end - main.start) : null,
    scopes,
    assets: [...assets.values()],
  };
}
export type NativeFrame = ReturnType<typeof frameFrom>;

export function scopeSummary(frames: NativeFrame[]) {
  const groups = new Map<string, ProfileScope[]>();
  for (const frame of frames)
    for (const s of frame.scopes) {
      const id = JSON.stringify([s.thread, s.kind, s.name]);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id)!.push(s);
    }
  return [...groups.values()]
    .map((rows) => {
      const { thread, kind, name } = rows[0]!;
      const times = rows.map((r) => r.ms).sort((a, b) => a - b);
      const n = times.length;
      return {
        thread,
        kind,
        name,
        seen: n,
        captures: frames.length,
        calls: rows.reduce((a, r) => a + r.calls, 0),
        medianMs: msValue((times[(n - 1) >> 1]! + times[n >> 1]!) / 2),
        peakMs: times[n - 1]!,
      };
    })
    .sort((a, b) => b.medianMs - a.medianMs);
}
