// crashReports.ts: 시험 게임의 크래시 기록. 크래시마다 덤프와 RPT 를 바로 풀어 결과를 파일로 남긴다.
//
// 게임이 쓴 덤프와 RPT 는 다음 실행이나 정리 스크립트가 지울 수 있다. 푼 결과는 상태 폴더의 crashes\<id>.json 에 남아
// 원본이 지워지거나 데몬이 다시 떠도 볼 수 있다. 원본은 크기(70~90MB) 때문에 옮기지 않는다.

import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DialogState } from '../tiler/dialogGuard.js';
import { analyzeCrash, findCrashFiles, type CrashAnalysis } from './crashAnalysis.js';

export const REPORTS_MAX = 50;
const FILE_RE = /^\d{8}-\d{6}-[\w.-]+\.json$/;

export interface GameCrash {
  /** 난 시각과 게임 이름. arma_crash 의 id 다. */
  id: string;
  stack: string;
  label: string;
  role: 'client' | 'server';
  /** 크래시한 게임의 pid. 모르면 0. */
  pid: number;
  /** Crash Reporter 가 뜬 시각(epoch ms). */
  crashedAt: number;
  /** Crash Reporter 창의 상태. 뜻은 DialogState 와 같고, none 은 창을 못 본 것이다(전용 서버는 창이 없다). */
  window: DialogState | 'none';
  /** 한 문장 요약. 아직 푸는 중이면 없다. */
  summary?: string;
  rpt?: string;
  mdmp?: string;
}

export interface CrashSource {
  cmd: string | null;
  /** 게임의 -profiles 폴더. 덤프 경로를 모를 때 여기서 찾는다. */
  dir: string | null;
  rpt?: string;
  mdmp?: string;
}

interface Entry {
  crash: GameCrash;
  analysis: CrashAnalysis | null;
  work: Promise<void> | null;
}

export interface CrashReportsOptions {
  /** 결과를 남기는 폴더. */
  dir: string;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

function crashId({ crashedAt, label, role, stack }: Omit<GameCrash, 'id'>, taken: (id: string) => boolean): string {
  const d = new Date(crashedAt);
  // 서버의 이름은 '<스택> 서버' 라 파일 이름에 쓰지 못한다.
  const name = role === 'server' && !label.startsWith('pid ') ? `${stack}_server` : label;
  const day = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  const base = `${day}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${name.replace(/[^\w.-]+/g, '_')}`;
  for (let i = 1; ; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    if (!taken(id)) return id;
  }
}

export class CrashReports {
  private readonly entries = new Map<string, Entry>();
  private readonly log: (msg: string) => void;
  private readonly warn: (msg: string) => void;

  constructor(private readonly opts: CrashReportsOptions) {
    this.log = opts.log ?? (() => {});
    this.warn = opts.warn ?? this.log;
    this.load();
  }

  add(crash: Omit<GameCrash, 'id'>): GameCrash {
    // 창이 열린 채 데몬이 다시 떴으면 같은 Crash Reporter 를 또 본다. 앞의 기록을 이어 쓴다.
    const same = [...this.entries.values()].find((e) => e.crash.crashedAt === crash.crashedAt && e.crash.pid === crash.pid && crash.pid !== 0);
    if (same) return Object.assign(same.crash, { window: crash.window });
    const rec: GameCrash = { id: crashId(crash, (id) => this.entries.has(id)), ...crash };
    this.entries.set(rec.id, { crash: rec, analysis: null, work: null });
    this.warn(`게임이 크래시함: ${rec.label}(스택 ${rec.stack}, pid ${rec.pid}), id ${rec.id}`);
    this.prune();
    return rec;
  }

  /** 덤프와 RPT 를 푼다. 이미 덤프를 풀었거나 푸는 중이면 그대로 둔다. */
  analyze(id: string, src: CrashSource): void {
    const e = this.entries.get(id);
    if (!e) return;
    const run = async (): Promise<void> => {
      if (e.analysis?.dump) return;
      const found = src.mdmp ? {} : src.dir ? await findCrashFiles(src.dir, e.crash.crashedAt) : {};
      const files = { rpt: src.rpt, mdmp: src.mdmp, ...found };
      const analysis = await analyzeCrash({ ...files, cmd: src.cmd });
      // 앞서 RPT 만 읽었는데 이번에 아무것도 못 읽었으면 앞의 결과를 지킨다.
      if (e.analysis && !analysis.dump && !analysis.rpt) return;
      e.analysis = analysis;
      e.crash.summary = analysis.summary;
      if (files.rpt) e.crash.rpt = files.rpt;
      if (files.mdmp) e.crash.mdmp = files.mdmp;
      this.warn(`크래시 분석: ${e.crash.label} ${analysis.summary}`);
      this.save(id);
    };
    const work = (e.work ?? Promise.resolve()).then(run).catch((err: Error) => this.warn(`크래시 분석 실패: ${e.crash.label} ${err.message}`));
    e.work = work;
  }

  /** 분석이 끝나거나 ms 가 지날 때까지 기다린다. */
  async settled(id: string, ms: number): Promise<void> {
    const work = this.entries.get(id)?.work;
    if (!work) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  /** 크래시들(오래된 것이 앞). since 를 주면 그 뒤에 난 것만이다. */
  list(filter: { stack?: string; since?: number } = {}): GameCrash[] {
    return [...this.entries.values()]
      .map((e) => e.crash)
      .filter((c) => (filter.stack === undefined || c.stack === filter.stack) && (filter.since === undefined || c.crashedAt >= filter.since))
      .sort((a, b) => a.crashedAt - b.crashedAt)
      .map((c) => ({ ...c }));
  }

  get(id: string): { crash: GameCrash; analysis: CrashAnalysis | null } | null {
    const e = this.entries.get(id);
    return e ? { crash: { ...e.crash }, analysis: e.analysis } : null;
  }

  /** 창 상태처럼 기록이 바뀐 뒤 부른다. 분석 전이면 분석이 끝날 때 함께 쓴다. */
  save(id: string): void {
    const e = this.entries.get(id);
    if (!e?.analysis) return;
    try {
      mkdirSync(this.opts.dir, { recursive: true });
      const file = path.join(this.opts.dir, `${id}.json`);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ crash: e.crash, analysis: e.analysis }, null, 1), 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      this.warn(`크래시 기록 쓰기 실패: ${(err as Error).message}`);
    }
  }

  private load(): void {
    for (const name of this.files().slice(-REPORTS_MAX)) {
      try {
        const e = JSON.parse(readFileSync(path.join(this.opts.dir, name), 'utf8')) as { crash: GameCrash; analysis: CrashAnalysis };
        if (typeof e.crash?.crashedAt !== 'number' || `${e.crash.id}.json` !== name) continue;
        // 지난 데몬이 보던 창이다. 아직 열려 있으면 새 데몬이 다시 본다.
        if (e.crash.window === 'open' || e.crash.window === 'dismissing') e.crash.window = 'closed';
        this.entries.set(e.crash.id, { crash: e.crash, analysis: e.analysis, work: null });
      } catch (err) {
        this.warn(`크래시 기록을 못 읽음: ${name} ${(err as Error).message}`);
      }
    }
  }

  /** 이름이 시각으로 시작해 이름 순서가 곧 오래된 순서다. */
  private files(): string[] {
    try {
      return readdirSync(this.opts.dir).filter((n) => FILE_RE.test(n)).sort();
    } catch {
      return [];
    }
  }

  private prune(): void {
    for (const c of this.list().slice(0, -REPORTS_MAX)) this.entries.delete(c.id);
    for (const name of this.files().slice(0, -REPORTS_MAX)) {
      try {
        unlinkSync(path.join(this.opts.dir, name));
      } catch {
        /* 다음에 지운다 */
      }
    }
  }
}
