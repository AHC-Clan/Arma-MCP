// resolutionGuard.ts: 로딩 중에 크기가 바뀐 게임 창이 로딩 뒤 그 크기로 렌더 해상도를 맞추게 한다.
//
// Arma 3(2.22) 창 모드는 시작 중(로딩 화면)에 받은 창 크기 변경을 렌더 해상도에 반영하지 않는다.
// 그 창은 Arma3.cfg 크기로 그린 화면을 창에 줄여 보이고, 마우스 커서와 게임이 클릭으로 받는 자리가 어긋난다.
// 메인 화면과 인게임에서 받은 WM_SIZE 는 바로 반영한다. 크기가 그대로인 WM_SIZE 를 게시해도 그때 클라이언트 크기로 맞춘다(실측).
// 창 타일러는 창이 처음 보일 때 칸에 놓으므로, 다른 세션이 거의 같은 때 게임을 띄우면 로딩 중인 창이 줄어든다.
// 그래서 게임이 바쁜 동안 크기가 바뀐 창에, 게임이 다시 바로 답하게 된 뒤 지금 클라이언트 크기의 WM_SIZE 를 게시한다.
//
// 규칙
//   대상은 창 타일러가 보는 게임(데몬이 띄운 클라) 중 제목 표시줄이 있고 최소화되지 않은 게임 창이다. 전체 화면 창은 보지 않는다.
//   헬퍼가 게임 창에 WM_NULL 을 보내 답한 시간(rsp)을 잰다. 로딩 중에는 수백 ms 에서 몇 초가 걸리고, 메인 화면과 인게임에서는
//   한 프레임 안에 답한다. 답이 FAST_MS 안인 상태가 READY_MS 이어지면 준비된 것으로 본다.
//   준비되지 않은 때 클라이언트 크기가 바뀌면 맞출 일을 남긴다. 준비된 때 바뀐 크기는 게임이 스스로 맞춘다.
//   맞출 일이 남은 창이 준비되면 WM_SIZE 를 한 번 게시한다. 마우스 단추가 눌려 있거나 창을 끄는 중이면 미룬다.
//   게시하고 SEND_GRACE_MS 가 지난 뒤 CONFIRM_MS 안에 답이 늦어지면(로딩 화면이 이어졌다) 맞출 일을 다시 남긴다.
//   크기가 그대로인 WM_SIZE 도 게임이 화면을 다시 만들어 한 프레임쯤 늦어진다. 그래서 한 창에 LIMIT_WINDOW_MS 동안 SEND_LIMIT 번까지만 보낸다.
//   처음 본 창의 크기는 게임이 그 크기로 화면을 만든 것으로 본다. 응답 시간을 보내지 않는 이전 헬퍼면 준비되지 않아 보내지 않는다.

import type { FocusTarget } from './focusGuard.js';
import type { AgentSnapshot, AgentWindow } from './windowTiler.js';

/** 이 시간 안에 WM_NULL 에 답하면 게임이 메시지를 바로 처리하고 있다. */
export const FAST_MS = 200;
/** 바로 답하는 상태가 이만큼 이어지면 로딩이 끝난 것으로 본다. */
export const READY_MS = 3000;
/** 게시 뒤 이만큼은 늦은 답을 로딩으로 보지 않는다. 게임이 화면을 다시 만드는 동안 답이 늦을 수 있다. */
export const SEND_GRACE_MS = 1000;
/** 게시 뒤 이 시간 안에 답이 늦어지면 로딩이 이어진 것으로 보고 맞출 일을 다시 남긴다. */
export const CONFIRM_MS = 15_000;
/** 한 창에 LIMIT_WINDOW_MS 동안 보내는 횟수의 상한. */
export const SEND_LIMIT = 6;
export const LIMIT_WINDOW_MS = 10 * 60_000;

const GAME_CLASS = 'Arma 3';

/** 헬퍼에 보내는 WM_SIZE 게시 명령. */
export interface ResizeCommand {
  hwnd: number;
  pid: number;
}

export interface ResolutionGuardOptions {
  send(cmd: ResizeCommand): void;
  log?: (msg: string) => void;
  now?: () => number;
}

interface GuardState {
  h: number;
  /** 지난 관찰의 클라이언트 크기("가로x세로"). */
  size: string | null;
  /** 답이 FAST_MS 안으로 이어지기 시작한 시각. 늦은 답을 보면 null. */
  fastSince: number | null;
  /** 게임이 바쁠 때 크기가 바뀌어 WM_SIZE 를 보내야 한다. */
  pending: boolean;
  /** 마지막으로 보낸 시각. CONFIRM_MS 가 지나면 null. */
  sentAt: number | null;
  sends: number[];
  gaveUp: boolean;
}

function clientSize(w: AgentWindow): string | null {
  if (!w.c) return null;
  const width = w.c[2] - w.c[0];
  const height = w.c[3] - w.c[1];
  return width > 0 && height > 0 ? `${width}x${height}` : null;
}

export class ResolutionGuard {
  private readonly state = new Map<string, GuardState>();
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: ResolutionGuardOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  onSnapshot(snap: AgentSnapshot, targets: readonly FocusTarget[]): void {
    const live = new Set(targets.map((t) => t.key));
    for (const k of this.state.keys()) if (!live.has(k)) this.state.delete(k);
    const now = this.now();
    for (const t of targets) {
      const w = t.win;
      if (!w || w.cls !== GAME_CLASS || !w.cap || w.min) continue;
      let s = this.state.get(t.key);
      if (!s || s.h !== w.h) {
        s = { h: w.h, size: null, fastSince: null, pending: false, sentAt: null, sends: [], gaveUp: false };
        this.state.set(t.key, s);
      }
      const wasReady = s.fastSince !== null && now - s.fastSince >= READY_MS;
      const fast = typeof w.rsp === 'number' && w.rsp >= 0 && w.rsp < FAST_MS;
      if (!fast) s.fastSince = null;
      else if (s.fastSince === null) s.fastSince = now;

      const size = clientSize(w);
      if (size !== null) {
        if (s.size !== null && size !== s.size && !(wasReady && fast) && !s.pending) {
          s.pending = true;
          s.sentAt = null;
          this.log(`렌더 해상도: ${t.label} 창이 게임이 바쁠 때 ${s.size} 에서 ${size} 로 바뀜, 로딩이 끝나면 맞춘다`);
        }
        s.size = size;
      }

      if (s.sentAt !== null) {
        const since = now - s.sentAt;
        if (since >= CONFIRM_MS) {
          s.sentAt = null;
        } else if (!fast && since >= SEND_GRACE_MS) {
          s.sentAt = null;
          s.pending = true;
          this.log(`렌더 해상도: ${t.label} 가 맞춘 뒤 다시 바빠짐(로딩이 이어짐), 로딩이 끝나면 한 번 더 맞춘다`);
        }
      }

      if (!s.pending || s.gaveUp || size === null) continue;
      if (s.fastSince === null || now - s.fastSince < READY_MS) continue;
      if (snap.btn || w.mv) continue;
      s.sends = s.sends.filter((at) => now - at < LIMIT_WINDOW_MS);
      if (s.sends.length >= SEND_LIMIT) {
        s.gaveUp = true;
        this.log(`렌더 해상도: ${t.label} 에 ${LIMIT_WINDOW_MS / 60_000}분에 ${SEND_LIMIT}번 보내 더 안 보낸다`);
        continue;
      }
      this.opts.send({ hwnd: w.h, pid: t.pid });
      s.sends.push(now);
      s.pending = false;
      s.sentAt = now;
      this.log(`렌더 해상도: ${t.label} 에 지금 창 크기 ${size} 를 알림(WM_SIZE)`);
    }
  }
}
