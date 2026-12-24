// 시작 중에 창이 뒤로 가면 Arma 가 다른 창에 친 키를 계속 받을 때가 있다.
// 이때 쓰는 비활성 알림은 게임 안에서 SendInput 을 부른다.
// 첫 호출이 끝나기 전에 같은 알림을 처리하다 멈춘 덤프가 있어 주기적으로 보내지 않는다.

import type { AgentSnapshot, AgentWindow } from './windowTiler.js';

/** 뒤에 있는 창이 빠르게 응답하는지 지켜보는 시간. */
export const FOCUS_SETTLE_MS = 1000;
/** 헬퍼가 비활성 알림의 결과를 기다리는 시간보다 빨리 응답해야 한다. */
const FOCUS_TIMEOUT_MS = 100;

const GAME_CLASS = 'Arma 3';

/** 창 타일러가 보는 게임 하나. key 는 pid 와 시작 시각이다. */
export interface FocusTarget {
  key: string;
  pid: number;
  label: string;
  win: AgentWindow | undefined;
  /** 데몬을 거치지 않고 띄운 시험 게임. 비활성 알림은 보내지 않는다. */
  external?: true;
}

/** 헬퍼에 보내는 비활성 알림 명령. */
export interface FocusCommand {
  hwnd: number;
  pid: number;
}

export interface FocusGuardOptions {
  send(cmd: FocusCommand): void;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  now?: () => number;
}

interface GuardState {
  hwnd: number;
  readySince: number | null;
  sent: boolean;
}

export class FocusGuard {
  private readonly state = new Map<string, GuardState>();
  // 시간 초과 뒤에도 게임이 SendInput 안에 있을 수 있다. 다른 게임에도 알리지 않는다.
  private pending: { key: string; hwnd: number; label: string } | null = null;

  constructor(private readonly opts: FocusGuardOptions) {}

  onSnapshot(snap: AgentSnapshot, targets: readonly FocusTarget[]): void {
    const live = new Set(targets.map((t) => t.key));
    for (const k of this.state.keys()) if (!live.has(k)) this.state.delete(k);
    if (this.pending && !live.has(this.pending.key)) this.pending = null;

    const now = (this.opts.now ?? Date.now)();
    for (const t of targets) {
      const w = t.win;
      if (snap.fgPid === t.pid) {
        this.state.delete(t.key);
        continue;
      }
      let s = this.state.get(t.key);
      if (!w || w.cls !== GAME_CLASS || !w.cap || w.min || w.mv || !snap.fgPid ||
          snap.btn || w.rsp === undefined || w.rsp < 0 || w.rsp >= FOCUS_TIMEOUT_MS) {
        if (s) s.readySince = null;
        continue;
      }
      if (!s || s.hwnd !== w.h) {
        s = { hwnd: w.h, readySince: now, sent: false };
        this.state.set(t.key, s);
      }
      s.readySince ??= now;
      if (s.sent || this.pending || now - s.readySince < FOCUS_SETTLE_MS) continue;
      s.sent = true;
      this.pending = { key: t.key, hwnd: w.h, label: t.label };
      this.opts.log?.(`포커스 가드가 뒤에 있는 ${t.label} 창에 비활성 알림을 요청함`);
      this.opts.send({ hwnd: w.h, pid: t.pid });
    }
  }

  onResult(hwnd: number, ok: boolean, why: unknown): void {
    const p = this.pending;
    if (!p || p.hwnd !== hwnd) return;
    if (!ok && why !== 'foreground' && why !== 'button' && why !== 'owner') {
      this.opts.warn?.(`${p.label} 창이 비활성 알림을 마쳤는지 확인할 수 없음(${String(why)}). 이 게임이 종료될 때까지 포커스 가드를 멈춤`);
      return;
    }
    this.pending = null;
    // 보내기 직전에 앞 창이나 마우스 상태가 바뀌어 헬퍼가 건너뛴 경우다.
    if (!ok) this.state.delete(p.key);
  }
}
