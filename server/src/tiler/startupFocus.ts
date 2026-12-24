// startupFocus.ts: 켜지는 시험 게임이 앞 창을 빼앗지 못하게 한다.
//
// Arma 와 전용 서버는 켜진 지 0~2초에 시작 화면 창을 앞에 띄운다. 게임 창이 뜰 때도 앞으로 나온다. -noSplash 로는 막히지 않는다.
// 그때 다른 창에 글을 치던 사람의 키가 게임으로 들어간다. Windows 의 앞 창 잠금(ForegroundLockTimeout)도 새 프로세스의 첫 창은 막지 않는다.
// 데몬은 켜지는 시험 게임을 헬퍼에 한 번씩 알리기만 한다(quiet). 되돌리는 일과 사람이 고른 것인지 가르는 일은
// 늦으면 키가 새므로 헬퍼(agentSource.ts)가 바로 한다.

import type { TestGame } from './testGames.js';

/** 켜진 뒤 이만큼 동안만 되돌린다. 헬퍼의 QuietMs 와 같다. */
export const STARTUP_MS = 180_000;

/** 헬퍼에 보내는 알림. start 는 프로세스 시작 시각(epoch ms)이다. */
export interface QuietCommand {
  pid: number;
  start: number;
}

export interface StartupFocusOptions {
  send(cmd: QuietCommand): void;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  now?: () => number;
}

export class StartupFocus {
  private readonly sent = new Map<string, TestGame>();

  constructor(private readonly opts: StartupFocusOptions) {}

  onSnapshot(games: readonly TestGame[]): void {
    const live = new Set(games.map((g) => g.key));
    for (const k of this.sent.keys()) if (!live.has(k)) this.sent.delete(k);
    const now = (this.opts.now ?? Date.now)();
    for (const g of games) {
      if (g.start === 0 || now - g.start >= STARTUP_MS || this.sent.has(g.key)) continue;
      this.sent.set(g.key, g);
      this.opts.send({ pid: g.pid, start: g.start });
    }
  }

  /** 헬퍼가 새로 떴다. 켜지는 중인 게임을 다시 알린다. */
  reset(): void {
    this.sent.clear();
  }

  onRefocus(pid: number, ok: boolean, ms: number, why: unknown): void {
    const name = this.nameOf(pid);
    if (ok) this.opts.log?.(`켜지면서 앞으로 나온 ${name} 창 대신 쓰던 창을 앞으로 되돌림(${ms} ms)`);
    // none: 돌아갈 창이 없다. moved: 그 사이 사람이 다른 창으로 옮겼다.
    else if (why !== 'none' && why !== 'moved') this.opts.warn?.(`앞으로 나온 ${name} 창을 되돌리지 못함(${String(why)})`);
  }

  onPicked(pid: number): void {
    this.opts.log?.(`사람이 고른 ${this.nameOf(pid)} 창은 앞에 둔다`);
  }

  private nameOf(pid: number): string {
    const g = [...this.sent.values()].find((x) => x.pid === pid);
    return g ? `${g.label} pid ${pid}` : `pid ${pid}`;
  }
}
