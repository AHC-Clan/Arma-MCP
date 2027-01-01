import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { frameFrom, msValue, normalAsset, scopeSummary, type NativeFrame } from './frames.js';
import type { Audit } from '../assets/analyze.js';

interface FrameEvidence extends NativeFrame {
  file: string;
  pairDeltaMs: number | null;
  world?: string;
  mission?: string;
}
export type Source = { role: string; rpt?: string; dir: string; capture?: string; token?: string };
type Log = { label: string; value: unknown };
const capturePattern = /^captureFrame-[\w.-]+\.(?:log|trace)$/i;
export async function readBounded(file: string, limit = 96) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > limit * 1024 * 1024)
    throw Error('일반 파일인지 크기가 제한 안에 있는지 확인하세요. ' + path.basename(file));
  return (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
}

async function namesFrom(source: Source, signal?: AbortSignal) {
  const names = new Set<string>();
  const contexts = new Map<string, { world?: string; mission?: string }>();
  let world: string | undefined, mission: string | undefined;
  if (source.capture) names.add(source.capture);
  else if (source.rpt) {
    let active = !source.token;
    const stream = createReadStream(source.rpt, { encoding: 'utf8', signal });
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        const context = /^\s*(?:\S+,\s+)?\d+:\d+:\d+\s+Mission (file|world):\s*([\w. -]{1,100})\s*$/i.exec(line);
        if (context) {
          if (context[1]!.toLowerCase() === 'file') {
            mission = context[2]!.trim();
            world = undefined;
          } else world = context[2]!.trim();
        }
        if (source.token && line.includes('[A3P] ' + source.token + ' start')) {
          active = true;
          continue;
        }
        if (source.token && line.includes('[A3P] ' + source.token + ' end')) break;
        if (!active || !line.includes('Capture Frame saved to file')) continue;
        const m = /Capture Frame saved to file (?:.*[\\/])?(captureFrame-[\w.-]+\.(?:log|trace))\s*--/i.exec(line);
        if (m) {
          names.add(m[1]!);
          contexts.set(path.parse(m[1]!).name, { world, mission });
        }
      }
    } finally {
      stream.destroy();
    }
  }
  const stems = new Map<string, Set<string>>();
  for (const name of names) {
    if (!capturePattern.test(name)) throw Error('Arma 프레임 캡처 파일 이름을 확인하세요.');
    const stem = path.parse(name).name;
    if (!stems.has(stem)) stems.set(stem, new Set());
    stems.get(stem)!.add(path.extname(name).toLowerCase());
  }
  if (stems.size > 300) throw Error('프레임이 300개를 넘습니다. 개별 캡처를 지정하세요.');
  return { stems, contexts };
}

export async function readFrames(source: Source, warnings: string[], signal?: AbortSignal) {
  const frames: FrameEvidence[] = [];
  const { stems, contexts } = await namesFrom(source, signal);
  for (const [stem, exts] of stems) {
    signal?.throwIfAborted();
    const decoded: Partial<Record<'trace' | 'log', NativeFrame>> = {};
    for (const format of ['trace', 'log'] as const) {
      if (!source.capture && !exts.has('.' + format)) continue;
      const file = stem + '.' + format;
      try {
        decoded[format] = frameFrom(await readBounded(path.join(source.dir, file)), format);
      } catch (e) {
        if (source.capture && !exts.has('.' + format) && (e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        warnings.push(file + ' 캡처를 읽지 못했습니다.');
      }
    }
    const { trace, log } = decoded;
    const chosen = trace ?? log;
    if (!chosen) continue;
    let delta = null;
    if (trace?.frameMs != null && log?.frameMs != null && trace.root === log.root) {
      delta = msValue(Math.abs(trace.frameMs - log.frameMs));
      if (delta > 0.02) {
        warnings.push(stem + ' 두 형식의 전체 시간이 달라 제외했습니다.');
        continue;
      }
    }
    frames.push({ ...chosen, ...contexts.get(stem), file: stem + '.' + chosen.format, pairDeltaMs: delta });
  }
  return frames;
}

export function snapshot(logs: Log[], role: string) {
  const values = (label: string) =>
    logs
      .filter((l) => l.label === label)
      .map((l) => l.value)
      .filter((v): v is unknown[] => Array.isArray(v) && v[0] === role);
  const row = values('profileState').at(-1);
  if (!row) return;
  const [
    ,
    world,
    version,
    build,
    frame,
    fps,
    fpsMin,
    active,
    sqfCount,
    nearby,
    supportsCapture,
    requested,
    slowMs,
    radius,
  ] = row;
  const chunks = (label: string) =>
    values(label)
      .flatMap((v) => (Array.isArray(v[1]) ? v[1] : []))
      .filter(Array.isArray);
  const scripts = chunks('profileScripts')
    .map(([fn, file, running, line]) => ({
      fn: typeof fn === 'string' && /^\w+_fnc_\w+$/i.test(fn) ? fn : '',
      file: typeof file === 'string' && /^[\w.-]+\.sqf$/i.test(file) ? file : '',
      running: running === true,
      line: Number(line),
    }))
    .filter((x) => x.fn || x.file);
  const objects = chunks('profileObjects');
  const paths = new Map<string, Set<number>>();
  for (const [i, [model, textures, materials]] of objects.entries()) {
    for (const p of [
      model,
      ...(Array.isArray(textures) ? textures : []),
      ...(Array.isArray(materials) ? materials : []),
    ]) {
      if (typeof p !== 'string' || !/^[\w@. ()\\/+-]+\.(?:paa|pac|dds|p3d|rvmat)$/i.test(p)) continue;
      const name = normalAsset(p);
      if (!paths.has(name)) paths.set(name, new Set());
      paths.get(name)!.add(i);
    }
  }
  return {
    world,
    version,
    build,
    frame,
    fps,
    fpsMin,
    active,
    sqfCount,
    nearby,
    supportsCapture,
    requested,
    slowMs,
    radius,
    scanned: objects.length,
    scripts,
    assets: [...paths].map(([p, v]) => ({ scope: 'object', path: p, events: v.size })),
  };
}

// A model in a trace is evidence for that path only. The texture list below
// comes from a separate inventory and may belong to a different build.
export function linkAssets(frames: NativeFrame[], state: ReturnType<typeof snapshot>, audit?: Audit) {
  const matches = new Map<string, Set<number>>();
  const materialTextures = new Map<number, Set<number>>();
  for (const ref of audit?.edges ?? []) {
    if (ref.to === undefined || audit?.files[ref.from]?.ext !== 'rvmat' || !audit.files[ref.to]?.texture) continue;
    if (!materialTextures.has(ref.from)) materialTextures.set(ref.from, new Set());
    materialTextures.get(ref.from)!.add(ref.to);
  }
  for (const a of audit?.files ?? []) {
    if (!['p3d', 'rvmat', 'paa', 'pac', 'dds'].includes(a.ext)) continue;
    for (const name of [a.virtual, path.basename(a.group) + '/' + a.name]) {
      const k = normalAsset(name);
      if (!matches.has(k)) matches.set(k, new Set());
      matches.get(k)!.add(a.id);
    }
  }
  const hits = new Map<string, { scope: string; path: string; events: number }>();
  for (const row of [...frames.flatMap((f) => f.assets), ...(state?.assets ?? [])]) {
    const k = row.scope + ' ' + row.path;
    const existing = hits.get(k);
    if (existing) existing.events += row.events;
    else hits.set(k, { ...row });
  }
  const all = new Set<number>();
  const observations = [...hits.values()].map((row) => {
    const ids = matches.get(normalAsset(row.path));
    const match = ids?.size === 1 ? audit?.files[[...ids][0]!] : undefined;
    const candidates = match?.texture
      ? [match.id]
      : (match?.textureIds ?? [...(materialTextures.get(match?.id ?? -1) ?? [])]);
    for (const id of candidates) if (audit?.files[id]?.texture) all.add(id);
    return { ...row, matchedPath: match?.virtual, modelOrTextureId: match?.id, textureCount: candidates.length };
  });
  const candidates = [...all]
    .map((id) => {
      const a = audit!.files[id]!;
      return { id, path: a.virtual, bytes: a.texture!.bytes, saved1024: a.scenarios?.[1024]?.saved };
    })
    .sort((a, b) => b.bytes - a.bytes);
  return { observations, candidates, estimatedBytes: candidates.reduce((n, a) => n + a.bytes, 0) };
}

export async function inspectSources(sources: Source[], logs: Log[], auditFile?: string, signal?: AbortSignal) {
  const warnings: string[] = [];
  let audit: Audit | undefined;
  if (auditFile) {
    audit = JSON.parse(await readBounded(auditFile, 192));
    if (audit?.schema !== 1 || !Array.isArray(audit.files) || !audit.totals)
      throw Error('애드온 분석 결과 audit.json을 지정하세요.');
  }
  const roles = [];
  for (const source of sources) {
    const frames = await readFrames(source, warnings, signal);
    const state = snapshot(logs, source.role);
    if (!state && !frames.length) warnings.push(source.role + ' 프로파일링 기록이 없습니다.');
    if (state && Number(state.requested) > frames.length) {
      warnings.push(
        !state.supportsCapture
          ? source.role + ' 실행 파일에서 프레임 캡처를 지원하지 않습니다.'
          : source.role +
              ' 요청 ' +
              state.requested +
              '개 중 ' +
              frames.length +
              '개가 기록됐습니다.' +
              (state.slowMs ? ' 기준 시간을 넘지 않았을 수 있습니다.' : ''),
      );
    }
    roles.push({
      role: source.role,
      state,
      frames,
      summary: scopeSummary(frames),
      ...linkAssets(frames, state, audit),
    });
  }
  return { schema: 1, audit: auditFile, warnings, roles };
}
export type ProfileData = Awaited<ReturnType<typeof inspectSources>>;

export async function inspectFile(input: string, audit?: string, signal?: AbortSignal) {
  const dir = path.dirname(input),
    name = path.basename(input);
  if (name.toLowerCase() === 'result.json') {
    const result = JSON.parse(await readBounded(input, 128));
    const logs: Log[] = result.tests?.flatMap((t: { logs: Log[] }) => t.logs ?? []) ?? [];
    const sources: Source[] = [];
    for (const id of ['client1', 'server']) {
      const rpt = path.join(dir, id + '.rpt');
      if (!(await lstat(rpt).catch(() => null))?.isFile()) continue;
      sources.push({ rpt, role: id === 'client1' ? 'client' : 'server', dir: path.join(dir, 'engine', id) });
    }
    if (!sources.length) throw Error('result.json과 같은 폴더에 시험 RPT가 없습니다.');
    const data = await inspectSources(sources, logs, audit, signal);
    if (!result.ok) data.warnings.push('시험 묶음 중 실패한 검사가 있습니다.');
    return data;
  }
  const role = /^(?:arma3server|server)/i.test(name) ? 'server' : /\.rpt$/i.test(name) ? 'client' : 'capture';
  if (capturePattern.test(name)) return inspectSources([{ dir, role, capture: name }], [], audit, signal);
  if (!/\.rpt$/i.test(name) || !(await lstat(input)).isFile())
    throw Error('RPT, captureFrame 로그, trace 또는 result.json을 지정하세요.');
  return inspectSources([{ dir, role, rpt: input }], [], audit, signal);
}
