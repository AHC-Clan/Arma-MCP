// crashGuard.ts: 시험 게임이 크래시한 것을 알아보고, 남은 Crash Reporter 창을 보고서를 보내지 않고 닫는다.
//
// Arma 는 크래시하면 덤프와 RPT 를 다 쓴 뒤 CrashReporter.exe 를 따로 띄운다. 게임은 몇 초 안에 끝나지만 클라가 띄운 창은
// 누가 닫을 때까지 남는다. 전용 서버가 띄운 것은 창 없이 스스로 보고서를 보내고 끝난다.
// 창 헬퍼(agentSource.ts)가 그 프로세스의 부모 pid 와 창의 보고서 글을 읽어 보내고, 여기서 누구 게임인지 가려 기록하고 닫을지 정한다.
// 덤프를 풀고 기록을 남기는 일은 crash/crashReports.ts 가 한다.
//
// 누구 게임인가
//   부모 pid 가 데몬이 보던 게임이면 그 게임이다. 창을 기다리지 않고 바로 기록한다.
//   아니면 보고서에 적힌 게임 명령줄의 -profiles 폴더로 가린다. 그 폴더가 없으면 RPT 가 놓인 폴더를 본다.
//   stacksRoot 아래면 그 스택, roots(Windows 임시 폴더) 아래면 데몬 없이 띄웠거나 다른 데몬이 띄운 시험 게임이다.
//   그 밖은 사람이 켠 게임이거나 모르는 게임이다. 기록하지도 닫지도 않는다.
//
// 규칙
//   Send 와 Send && copy 는 누르지 않는다. 개인정보가 든 보고서가 외부로 나간다.
//   창에 WM_CLOSE 를 게시한다. Crash Reporter 는 이것을 취소로 보고 CrashReporter.log 에 User canceled Crash Report! 를 남긴다.
//   취소해도 보낸다고 적힌 창(FORCED MODE)은 닫지 않는다. 보고서 글을 못 읽은 창도 닫지 않는다.
//   앞 창과 포커스는 바꾸지 않는다.
//   스택 게임은 바로 닫는다. roots 아래 게임은 EXTERNAL_WAIT_MS 기다린다. 그 게임을 띄운 데몬이 먼저 보고 기록하게 하려는 것이다.
//   안 닫히면 RETRY_MS 마다 다시 게시해 MAX_CLOSES 번까지 한다.

import path from 'node:path';
import { splitCommandLine } from '../cmdline.js';
import type { CrashSource, GameCrash } from '../crash/crashReports.js';
import { profilesArg, stackOfProfiles } from '../stack/processIndex.js';
import { EXTERNAL_STACK, nameArg, stackAllowed, underRoot, type AgentCrash, type KnownGame } from './windowTiler.js';

export const EXTERNAL_WAIT_MS = 1500;
export const RETRY_MS = 3000;
export const MAX_CLOSES = 4;
/** 꺼진 게임을 이만큼 기억한다. */
const FORGET_MS = 10 * 60_000;
/** Crash Reporter 가 시작하기 이만큼 전까지 게임이 살아 있었어야 그 게임의 것으로 본다. pid 가 다시 쓰인 것을 가른다. */
const PARENT_GAP_MS = 10_000;

/** 헬퍼에 보내는 닫기 명령. */
export interface CloseCommand {
  hwnd: number;
  pid: number;
}

export interface CrashGuardOptions {
  stacksRoot: string;
  /** 볼 스택 이름 패턴(windowTiler.stacks). 비면 모두 본다. */
  stacks: readonly string[];
  /** 이 데몬의 스택이 아닌 시험 게임의 -profiles 가 놓이는 상위 폴더들. 비면 스택 게임만 본다. */
  roots: readonly string[];
  /** 창을 닫는다(windowTiler.dismissDialogs). 기본 true. false 면 기록만 한다. */
  dismiss?: boolean;
  send(cmd: CloseCommand): void;
  /** 크래시를 기록한다. 돌려준 객체의 window 를 이 클래스가 바꾸고 changed 로 알린다. */
  record(crash: Omit<GameCrash, 'id'>): GameCrash;
  /** 덤프와 RPT 를 푼다. 창의 글을 읽어 경로를 알면 한 번 더 부른다. */
  analyze(id: string, src: CrashSource): void;
  changed?(id: string): void;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  now?: () => number;
}

/** Crash Reporter 창의 보고서 글에서 읽은 것. */
export interface CrashReportText {
  cmd: string | null;
  server: boolean;
  rpt?: string;
  mdmp?: string;
  /** 취소해도 보고서를 보내는 창이다. */
  forced: boolean;
}

export function parseCrashReport(text: string): CrashReportText {
  const line = (name: string): string | undefined => new RegExp(`^${name}:[ \\t]*(\\S.*?)\\s*$`, 'm').exec(text)?.[1];
  // 파일 목록은 들여 쓴 줄이다. 게임이 준 경로라 / 와 \ 가 섞여 있다.
  const file = (ext: string): string | undefined => {
    const found = new RegExp(`^[ \\t]+(\\S.*\\.${ext})\\s*$`, 'im').exec(text)?.[1];
    return found ? path.normalize(found) : undefined;
  };
  const rpt = file('rpt');
  const mdmp = file('mdmp');
  return {
    cmd: line('Command line') ?? null,
    server: /server/i.test(line('Mode') ?? ''),
    ...(rpt ? { rpt } : {}),
    ...(mdmp ? { mdmp } : {}),
    forced: /\bforced mode\b/i.test(text),
  };
}

/** 절대 경로로 준 -profiles 폴더. */
function profilesDir(cmd: string | null): string | null {
  const dir = cmd ? profilesArg(cmd) : null;
  return dir && path.isAbsolute(dir) ? dir : null;
}

interface Live {
  /** 맡은 게임이 아니거나 아직 모르면 null. */
  rec: GameCrash | null;
  report: CrashReportText | null;
  /** 창을 처음 본 시각. 아직 없으면 0. */
  windowSeen: number;
  hwnd: number;
  closes: number;
  lastClose: number;
  noted: boolean;
}

export class CrashGuard {
  private readonly live = new Map<string, Live>();
  private readonly games = new Map<number, KnownGame & { lastSeen: number }>();
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private readonly warn: (msg: string) => void;

  constructor(private readonly opts: CrashGuardOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.warn = opts.warn ?? this.log;
  }

  /** crashes 는 지금 떠 있는 Crash Reporter, games 는 지금 떠 있는 데몬 게임이다. */
  onSnapshot(crashes: readonly AgentCrash[], games: readonly KnownGame[]): void {
    const now = this.now();
    for (const g of games) this.games.set(g.pid, { ...g, lastSeen: now });
    for (const [pid, g] of this.games) if (now - g.lastSeen > FORGET_MS) this.games.delete(pid);

    const seen = new Set<string>();
    for (const c of crashes) {
      const k = `${c.pid}:${c.start}`;
      seen.add(k);
      let e = this.live.get(k);
      if (!e) {
        e = { rec: null, report: null, windowSeen: 0, hwnd: 0, closes: 0, lastClose: 0, noted: false };
        this.live.set(k, e);
        this.fromParent(e, c, now);
      }
      if (c.h !== undefined && e.windowSeen === 0) {
        e.windowSeen = now;
        e.hwnd = c.h;
        this.setWindow(e, 'open');
      }
      // 헬퍼는 창마다 글을 읽은 관찰에 한 번만 보낸다.
      if (c.text && !e.report) this.fromReport(e, c, parseCrashReport(c.text), now);
      if (e.windowSeen > 0 && c.h === undefined) this.closed(e);
      else if (e.rec && e.report && c.h !== undefined) this.decide(e, e.rec, e.report, { hwnd: c.h, pid: c.pid }, now);
    }
    for (const [k, e] of this.live) {
      if (seen.has(k)) continue;
      this.live.delete(k);
      if (e.windowSeen > 0) this.closed(e);
    }
  }

  /** 헬퍼가 닫기를 게시한 결과. 창이 이미 닫혔으면(owner) 넘어간다. 그 밖의 실패는 남긴다. */
  onCloseResult(h: number, ok: boolean, why: unknown): void {
    if (ok || why === 'owner') return;
    const e = [...this.live.values()].find((x) => x.hwnd === h);
    this.warn(`Crash Reporter 창 닫기 실패: ${e?.rec ? e.rec.label : `창 ${h}`} (${String(why)})`);
  }

  private setWindow(e: Live, window: GameCrash['window']): void {
    if (!e.rec || e.rec.window === window) return;
    e.rec.window = window;
    this.opts.changed?.(e.rec.id);
  }

  private closed(e: Live): void {
    if (!e.rec || e.rec.window === 'closed' || e.rec.window === 'dismissed') return;
    this.setWindow(e, e.closes > 0 ? 'dismissed' : 'closed');
    this.log(`Crash Reporter 창 닫힘(${e.closes > 0 ? '데몬이 닫음' : '데몬이 닫지 않음'}): ${e.rec.label} pid ${e.rec.pid}`);
  }

  /** 부모가 데몬이 보던 게임이면 창을 기다리지 않고 기록한다. 덤프는 이미 다 써져 있다. */
  private fromParent(e: Live, c: AgentCrash, now: number): void {
    const g = c.ppid ? this.games.get(c.ppid) : undefined;
    if (!g || (c.start && (g.start > c.start || g.lastSeen < c.start - PARENT_GAP_MS))) return;
    e.rec = this.opts.record({
      stack: g.stack,
      label: g.label,
      role: g.server ? 'server' : 'client',
      pid: g.pid,
      crashedAt: c.start || now,
      window: 'none',
    });
    this.opts.analyze(e.rec.id, { cmd: g.cmd, dir: profilesDir(g.cmd) });
  }

  private fromReport(e: Live, c: AgentCrash, report: CrashReportText, now: number): void {
    e.report = report;
    if (!e.rec) {
      const owner = this.ownerOf(report);
      if (!owner) {
        this.log(`Crash Reporter 창을 그대로 둠: pid ${c.pid} (이 데몬이 맡은 시험 게임이 아님)`);
        return;
      }
      e.rec = this.opts.record({
        stack: owner.stack,
        label: owner.label ?? `pid ${c.ppid}`,
        role: report.server ? 'server' : 'client',
        pid: c.ppid,
        crashedAt: c.start || now,
        window: 'open',
      });
    }
    this.opts.analyze(e.rec.id, {
      cmd: report.cmd,
      dir: profilesDir(report.cmd),
      ...(report.rpt ? { rpt: report.rpt } : {}),
      ...(report.mdmp ? { mdmp: report.mdmp } : {}),
    });
  }

  private ownerOf(r: CrashReportText): { stack: string; label: string | null } | null {
    if (!r.cmd) return null;
    // 다른 게임도 같은 이름의 Crash Reporter 를 쓴다.
    if (!/^arma3/i.test(path.basename(splitCommandLine(r.cmd)[0] ?? ''))) return null;
    const log = r.rpt ?? r.mdmp;
    const dir = profilesDir(r.cmd) ?? (log ? path.dirname(log) : null);
    if (!dir || !path.isAbsolute(dir)) return null;
    if (underRoot(dir, this.opts.stacksRoot)) {
      const stack = stackOfProfiles(dir, this.opts.stacksRoot);
      return stackAllowed(stack, this.opts.stacks) ? { stack, label: nameArg(r.cmd) ?? stack } : null;
    }
    if (this.opts.roots.some((root) => underRoot(dir, root))) return { stack: EXTERNAL_STACK, label: nameArg(r.cmd) };
    return null;
  }

  private decide(e: Live, rec: GameCrash, report: CrashReportText, cmd: CloseCommand, now: number): void {
    if (rec.window === 'failed') return;
    const why = this.opts.dismiss === false
      ? 'windowTiler.dismissDialogs 가 false'
      : report.forced
        ? '닫아도 보고서를 보내는 창'
        : null;
    if (why) {
      if (!e.noted) this.warn(`Crash Reporter 창을 닫지 않음(${why}): ${rec.label}`);
      e.noted = true;
      return;
    }
    if (rec.stack === EXTERNAL_STACK && now - e.windowSeen < EXTERNAL_WAIT_MS) return;
    if (e.closes > 0 && now - e.lastClose < RETRY_MS) return;
    if (e.closes >= MAX_CLOSES) {
      this.setWindow(e, 'failed');
      this.warn(`Crash Reporter 창이 ${MAX_CLOSES}번 닫아도 안 닫힘: ${rec.label}`);
      return;
    }
    this.opts.send(cmd);
    e.closes++;
    e.lastClose = now;
    this.setWindow(e, 'dismissing');
  }
}
