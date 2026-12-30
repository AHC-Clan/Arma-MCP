// ports.ts: 게임을 직접 띄우는 쪽에 나눠 줄 빈 포트 묶음을 찾는다.
//
// 자리를 받고도 디버깅 포트나 제 데몬의 포트가 남과 겹쳐 못 띄우는 일이 있다. 자리마다 겹치지 않는 묶음을 준다.
// 자리가 살아 있는 동안 다른 자리에는 주지 않는다. 자리 밖의 프로그램이 쓰는 것은 찾을 때 한 번 본다.

import net from 'node:net';
import { udpPortsFree } from '../stack/stackRegistry.js';
import { PORTS_EACH } from './types.js';

/** Windows 가 나가는 연결에 저절로 쓰는 49152 위를 비켜 간다. */
const FIRST = 24_000;
const BLOCKS = 100;

/** 누가 듣고 있으면 이어진다. 모든 주소에 연 것도 이것으로 안다. */
function answers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (used: boolean): void => {
      socket.destroy();
      resolve(used);
    };
    socket.setTimeout(500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function blockFree(first: number): Promise<boolean> {
  const ports = Array.from({ length: PORTS_EACH }, (_, i) => first + i);
  const [used, udp] = await Promise.all([Promise.all(ports.map(answers)), udpPortsFree(first, PORTS_EACH)]);
  return udp && !used.includes(true);
}

/** taken 과 skip 을 뺀 빈 묶음의 첫 포트를 want 개까지 찾는다. */
export async function freePortBlocks(taken: ReadonlySet<number>, want = 4, skip: (first: number) => boolean = () => false): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < BLOCKS && out.length < want; i += want) {
    const some = Array.from({ length: want }, (_, k) => FIRST + (i + k) * PORTS_EACH).filter((p) => !taken.has(p) && !skip(p));
    const ok = await Promise.all(some.map(blockFree));
    out.push(...some.filter((_, k) => ok[k]));
  }
  return out.slice(0, want);
}
