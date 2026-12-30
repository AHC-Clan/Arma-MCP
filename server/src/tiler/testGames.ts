// testGames.ts: 사람이 치는 키를 가로채면 안 되는 시험 게임을 고른다.
//
// 앞 창 되돌리기(startupFocus.ts)와 뒤에 있는 게임의 키 놓기(focusGuard.ts)가 이 목록을 쓴다. 칸에 놓을 게임(windowTiler.ts)보다 넓다.
//   창 타일러가 보는 게임과 전용 서버(데몬이 띄운 것, 직접 띄운 시험 게임).
//   roots(Windows 임시 폴더) 아래 -profiles 를 준 전용 서버와, 거기에 -window 까지 준 클라. 프로파일링 exe 도 본다.
//   다른 데몬이 임시 폴더에 띄운 클라도 넣는다. 창은 그 데몬이 놓지만, 앞 창을 되돌리는 일은 둘이 함께 해도 같은 창으로 간다.
// 사람이 즐기려고 켠 게임은 프로필을 임시 폴더에 두지 않아 들어가지 않는다.

import path from 'node:path';
import { splitCommandLine } from '../cmdline.js';
import { profilesArg } from '../stack/processIndex.js';
import { underRoot, type AgentProc, type AgentSnapshot, type AgentWindow } from './windowTiler.js';

const GAME_CLASS = 'Arma 3';

/** 시험 게임 하나. key 는 pid 와 시작 시각이다. */
export interface TestGame {
  key: string;
  pid: number;
  /** 시작 시각(epoch ms). 못 읽으면 0. */
  start: number;
  label: string;
  server: boolean;
  /** 명령줄. 못 읽었으면 null. */
  cmd: string | null;
  /** 게임 창. 시작 화면만 떠 있거나 서버면 없다. */
  win: AgentWindow | undefined;
}

export interface TestGamesOptions {
  /** 직접 띄운 시험 게임의 -profiles 가 놓이는 상위 폴더들. 비면 창 타일러가 보는 게임만 고른다. */
  roots: readonly string[];
  /** 창 타일러가 대상으로 보는 게임이나 서버면 그 이름. */
  known(p: AgentProc): string | null;
}

/** 명령줄로 본 시험 게임인가. 클라는 창 모드(-window)여야 한다. */
export function isTestGameCommand(cmd: string, server: boolean, roots: readonly string[]): boolean {
  const profiles = profilesArg(cmd);
  if (!profiles || !path.isAbsolute(profiles) || !roots.some((root) => underRoot(profiles, root))) return false;
  return server || splitCommandLine(cmd).some((arg) => arg.toLowerCase() === '-window');
}

export class TestGames {
  // 헬퍼는 명령줄을 프로세스마다 한 번만 보낸다. 판정을 남겨 둔다.
  private readonly verdicts = new Map<string, string | null>();
  private readonly cmds = new Map<string, string>();

  constructor(private readonly opts: TestGamesOptions) {}

  /** 관찰 하나에서 시험 게임을 고른다. 창 타일러가 같은 관찰을 받은 뒤에 부른다. */
  list(snap: AgentSnapshot): TestGame[] {
    const procs = [...snap.procs, ...(snap.aux ?? [])];
    const live = new Set(procs.map((p) => `${p.pid}:${p.start}`));
    for (const k of this.verdicts.keys()) if (!live.has(k)) this.verdicts.delete(k);
    for (const k of this.cmds.keys()) if (!live.has(k)) this.cmds.delete(k);

    const out: TestGame[] = [];
    for (const p of procs) {
      const key = `${p.pid}:${p.start}`;
      if (p.cmd !== undefined) {
        this.cmds.set(key, p.cmd);
        const test = isTestGameCommand(p.cmd, p.srv === true, this.opts.roots);
        this.verdicts.set(key, test ? `${nameOf(p.cmd) ?? (p.srv ? '서버' : '게임')}` : null);
      }
      const label = this.opts.known(p) ?? this.verdicts.get(key) ?? null;
      if (label === null) continue;
      out.push({
        key,
        pid: p.pid,
        start: p.start,
        label,
        server: p.srv === true,
        cmd: this.cmds.get(key) ?? null,
        win: p.srv ? undefined : p.wins.find((w) => w.cls === GAME_CLASS),
      });
    }
    return out;
  }
}

function nameOf(cmd: string): string | null {
  for (const arg of splitCommandLine(cmd)) {
    const m = /^-name=(.+)$/i.exec(arg);
    if (m) return m[1]!.trim() || null;
  }
  return null;
}
