// dialogGuard.ts: 데몬이 띄운 게임에 뜬 Windows 메시지 창을 알아보고, 버튼이 하나뿐이면 눌러 닫는다.
//
// Arma 는 시작 화면(애드온 초기화)에서 경고를 Windows 메시지 창으로 띄운다. 예: Addon 'a' requires addon 'b'.
// 그 창이 닫힐 때까지 게임 로딩이 멈춘다. 에이전트는 화면을 보지 않으면 멈춘 까닭을 모른다.
// 창 헬퍼(agentSource.ts)가 게임 프로세스의 대화 상자 창(#32770)에서 제목, 본문, 버튼을 읽어 보내고,
// 여기서 그 창을 기록하고 누를지 정한다. 누르는 일은 헬퍼가 한다.
// Arma 의 시작 화면 창도 대화 상자 클래스다. 헬퍼가 메시지 창 모양(mb)이라고 본 창만 다룬다.
//
// 규칙
//   대상은 창 타일러가 보는 게임(데몬이 띄운 클라)이다. 사람이 직접 띄운 게임의 창은 건드리지 않는다.
//   버튼이 하나뿐인 창만 누른다. 그 버튼을 누른 것과 같은 WM_COMMAND 를 창에 게시한다. 앞 창과 포커스는 바꾸지 않는다.
//   버튼이 둘 이상이면 고르는 일이라 누르지 않고 열린 채로 알린다. dismiss 가 false 여도 알리기만 한다.
//   본문을 읽을 때까지 최대 TEXT_WAIT_MS 기다린 뒤 누른다. 안 닫히면 RETRY_MS 마다 다시 눌러 MAX_PRESSES 번까지 한다.
//   한 게임에서 PER_GAME_LIMIT 개를 넘게 누르면 그 뒤로는 누르지 않는다(끝없이 뜨는 창).
//   본 창은 최근 HISTORY_MAX 개를 남긴다. arma_status 와 실행 결과가 이것을 보인다.

import { DIALOG_CLASS, type AgentWindow } from './windowTiler.js';

export const TEXT_WAIT_MS = 1000;
export const RETRY_MS = 1500;
export const MAX_PRESSES = 4;
export const PER_GAME_LIMIT = 100;
export const HISTORY_MAX = 50;

/** 창 타일러가 보는 게임 하나와 그 프로세스의 보이는 최상위 창. key 는 pid 와 시작 시각이다. */
export interface DialogTarget {
  key: string;
  pid: number;
  stack: string;
  label: string;
  wins: readonly AgentWindow[];
}

/** 헬퍼에 보내는 누르기 명령. button 은 버튼의 컨트롤 id 다. */
export interface DismissCommand {
  hwnd: number;
  pid: number;
  button: number;
}

/**
 * open: 열려 있고 데몬이 누르지 않는다(버튼이 여럿, 설정으로 끔, 한도). 게임이 멈춰 있다.
 * dismissing: 데몬이 누르는 중이다.
 * dismissed: 데몬이 누른 뒤 닫혔다.
 * closed: 데몬이 누르지 않았는데 닫혔다(사람이 눌렀거나 게임이 꺼짐).
 * failed: 데몬이 MAX_PRESSES 번 눌렀는데 안 닫혔다. 게임이 멈춰 있다.
 */
export type DialogState = 'open' | 'dismissing' | 'dismissed' | 'closed' | 'failed';

export interface GameDialog {
  stack: string;
  label: string;
  pid: number;
  title: string;
  text: string;
  buttons: string[];
  state: DialogState;
  /** 처음 본 시각(epoch ms). */
  seenAt: number;
  /** 닫힌 것을 본 시각. 열려 있으면 null. */
  closedAt: number | null;
  /** 데몬이 누른 버튼 이름. */
  pressed?: string;
  /** 본문이 Addon 'a' requires addon 'b' 면 b. 이 애드온이 든 모드가 모드 목록에 없다. */
  missingAddon?: string;
}

export interface DialogGuardOptions {
  /** 버튼이 하나뿐인 창을 누른다(windowTiler.dismissDialogs). 기본 true. */
  dismiss?: boolean;
  send(cmd: DismissCommand): void;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  now?: () => number;
}

interface Live {
  rec: GameDialog;
  gameKey: string;
  firstSeen: number;
  presses: number;
  lastPress: number;
  /** 누르지 않는 까닭을 남겼다. */
  noted: boolean;
}

const REQUIRES_RE = /Addon\s+'([^']+)'\s+requires\s+addon\s+'([^']+)'/i;

/** 버튼 글의 단축키 표시(&)를 뺀다. && 는 & 하나다. */
function buttonLabel(s: string): string {
  return s.replace(/&(&?)/g, '$1').trim();
}

function oneLine(s: string): string {
  return s.replace(/\s*\r?\n\s*/g, ' ').trim();
}

export class DialogGuard {
  private readonly live = new Map<string, Live>();
  private readonly history: GameDialog[] = [];
  private readonly pressedPerGame = new Map<string, number>();
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private readonly warn: (msg: string) => void;

  constructor(private readonly opts: DialogGuardOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.warn = opts.warn ?? this.log;
  }

  onSnapshot(targets: readonly DialogTarget[]): void {
    const now = this.now();
    const seen = new Set<string>();
    for (const t of targets) {
      for (const w of t.wins) {
        if (w.cls !== DIALOG_CLASS || w.dlg?.mb !== true) continue;
        const k = `${t.key}:${w.h}`;
        seen.add(k);
        let e = this.live.get(k);
        if (!e) {
          e = { rec: this.record(t, w, now), gameKey: t.key, firstSeen: now, presses: 0, lastPress: 0, noted: false };
          this.live.set(k, e);
          this.remember(e.rec);
          this.log(`메시지 창: ${t.label}(스택 ${t.stack}, pid ${t.pid}) "${e.rec.title}" ${oneLine(e.rec.text) || '(본문을 아직 못 읽음)'}`);
        } else if (w.dlg && !e.rec.text && w.dlg.text) {
          // 처음에 못 읽은 본문을 나중에 읽었다.
          this.fill(e.rec, w);
          this.log(`메시지 창 본문: ${t.label} ${oneLine(e.rec.text)}`);
        }
        this.decide(e, t, w, now);
      }
    }
    for (const [k, e] of this.live) {
      if (seen.has(k)) continue;
      e.rec.closedAt = now;
      e.rec.state = e.presses > 0 ? 'dismissed' : 'closed';
      this.live.delete(k);
      if (e.presses > 0) this.log(`메시지 창 닫힘(데몬이 '${e.rec.pressed ?? '?'}' 버튼을 누름): ${e.rec.label} ${oneLine(e.rec.text)}`);
      else this.log(`메시지 창 닫힘(데몬이 누르지 않음): ${e.rec.label} ${oneLine(e.rec.text)}`);
    }
    const games = new Set(targets.map((t) => t.key));
    for (const k of this.pressedPerGame.keys()) if (!games.has(k)) this.pressedPerGame.delete(k);
  }

  /** 헬퍼가 누른 결과. 창이 이미 닫혔으면(owner) 넘어간다. 그 밖의 실패는 남긴다. */
  onDismissResult(h: number, ok: boolean, why: unknown): void {
    if (ok || why === 'owner') return;
    const e = [...this.live.entries()].find(([k]) => k.endsWith(`:${h}`))?.[1];
    this.warn(`메시지 창 누르기 실패: ${e ? e.rec.label : `창 ${h}`} (${String(why)})`);
  }

  /** 본 창(최근 것이 뒤). stack 을 주면 그 스택만, since 를 주면 그 뒤에 본 것만이다. 열린 창은 늘 들어간다. */
  list(filter: { stack?: string; since?: number } = {}): GameDialog[] {
    const all = [...this.history];
    for (const e of this.live.values()) if (!all.includes(e.rec)) all.push(e.rec);
    return all
      .filter((d) => filter.stack === undefined || d.stack === filter.stack)
      .filter((d) => filter.since === undefined || d.seenAt >= filter.since || d.closedAt === null)
      .sort((a, b) => a.seenAt - b.seenAt)
      .map((d) => ({ ...d, buttons: [...d.buttons] }));
  }

  /** 그 스택에서 게임을 멈춰 세운 채 열려 있는 창(open, failed). 없으면 null. */
  blocking(stack: string): GameDialog | null {
    for (const e of this.live.values()) {
      const d = e.rec;
      if (d.stack === stack && d.closedAt === null && (d.state === 'open' || d.state === 'failed')) {
        return { ...d, buttons: [...d.buttons] };
      }
    }
    return null;
  }

  private record(t: DialogTarget, w: AgentWindow, now: number): GameDialog {
    const rec: GameDialog = {
      stack: t.stack,
      label: t.label,
      pid: t.pid,
      title: '',
      text: '',
      buttons: [],
      state: 'open',
      seenAt: now,
      closedAt: null,
    };
    this.fill(rec, w);
    return rec;
  }

  private fill(rec: GameDialog, w: AgentWindow): void {
    if (!w.dlg) return;
    rec.title = w.dlg.title.trim();
    rec.text = w.dlg.text.trim();
    rec.buttons = w.dlg.btns.map(([, label]) => buttonLabel(label));
    const m = REQUIRES_RE.exec(rec.text);
    if (m) rec.missingAddon = m[2];
  }

  private remember(rec: GameDialog): void {
    this.history.push(rec);
    while (this.history.length > HISTORY_MAX) this.history.shift();
  }

  private decide(e: Live, t: DialogTarget, w: AgentWindow, now: number): void {
    const rec = e.rec;
    if (rec.state === 'failed') return;
    const btns = w.dlg?.btns ?? [];
    const notPressing = (why: string): void => {
      rec.state = e.presses > 0 ? 'failed' : 'open';
      if (e.noted) return;
      e.noted = true;
      this.warn(`메시지 창을 누르지 않음(${why}): ${t.label} "${rec.title}" ${oneLine(rec.text)}`);
    };
    if (this.opts.dismiss === false) return notPressing('windowTiler.dismissDialogs 가 false');
    if (btns.length !== 1) return notPressing(btns.length === 0 ? '버튼을 못 읽음' : `버튼 ${btns.length}개라 고르는 일`);
    const pressed = this.pressedPerGame.get(e.gameKey) ?? 0;
    if (e.presses === 0 && pressed >= PER_GAME_LIMIT) return notPressing(`이 게임에서 ${PER_GAME_LIMIT}개를 넘게 누름`);
    rec.state = 'dismissing';
    if (!rec.text && now - e.firstSeen < TEXT_WAIT_MS) return;
    if (e.presses > 0 && now - e.lastPress < RETRY_MS) return;
    if (e.presses >= MAX_PRESSES) {
      rec.state = 'failed';
      this.warn(`메시지 창이 ${MAX_PRESSES}번 눌러도 안 닫힘: ${t.label} "${rec.title}" ${oneLine(rec.text)}`);
      return;
    }
    const [id, label] = btns[0]!;
    this.opts.send({ hwnd: w.h, pid: t.pid, button: id });
    if (e.presses === 0) this.pressedPerGame.set(e.gameKey, pressed + 1);
    e.presses++;
    e.lastPress = now;
    rec.pressed = buttonLabel(label) || String(id);
  }
}
