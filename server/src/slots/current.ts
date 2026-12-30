// current.ts: 실행기가 게임을 띄울 때마다 pid 를 알리는 자리. 이 데몬의 관제와 시험 묶음이 듣는다.

import type { SlotControl } from './control.js';

export type GameRoleName = 'client' | 'server';
export type LaunchListener = (stack: string, pid: number, role: GameRoleName) => void;

let current: SlotControl | null = null;
const listeners = new Set<LaunchListener>();

export function setCurrentSlots(control: SlotControl | null): void {
  current = control;
}

/**
 * 프로세스를 띄우기 바로 전에 부른다. 자리를 받은 뒤 모드를 견주고 옮기는 사이 모두 멈췄을 수 있다. 멈췄으면 던진다.
 * 관제가 없거나 상태를 못 읽으면 막지 않는다.
 */
export async function refuseIfHeld(): Promise<void> {
  const why = await current?.heldBy().catch(() => null);
  if (why) throw new Error(`${why}. 게임을 띄우지 않았다`);
}

/** 데몬이 띄우는 게임을 듣는다. 돌려준 함수를 부르면 그만 듣는다. */
export function onSlotGame(listener: LaunchListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 데몬이 게임이나 전용 서버를 띄웠다. */
export function noteSlotGame(stack: string, pid: number | undefined, role: GameRoleName): void {
  if (pid === undefined) return;
  current?.noteLaunched(stack, pid, role);
  for (const listener of listeners) listener(stack, pid, role);
}
