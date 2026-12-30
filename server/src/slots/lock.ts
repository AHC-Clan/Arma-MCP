// lock.ts: 이 컴퓨터의 모든 데몬이 함께 쓰는 잠금.
//
// 이름 있는 파이프를 여는 것으로 잠근다. 파이프의 첫 인스턴스는 하나만 열 수 있고, 쥔 프로세스가 죽으면
// Windows 가 바로 풀어 준다. 잠금 파일과 달리 죽은 프로세스가 남긴 잠금을 치울 일이 없다.
// 게임 파이프의 단독 소유(ipc/gateway.ts)와 같은 성질을 쓴다.
//
// 파이프로는 아무것도 주고받지 않는다. 붙어 오는 연결은 바로 끊는다.

import { createHash } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';

const RETRY_MIN_MS = 10;
const RETRY_MAX_MS = 60;

export class LockTimeoutError extends Error {
  constructor(ms: number) {
    super(`시험 자리 잠금을 ${ms}ms 안에 얻지 못했다`);
    this.name = 'LockTimeoutError';
  }
}

/** 자리 폴더마다 잠금이 따로다. 시험은 다른 폴더를 써서 실제 줄을 건드리지 않는다. */
export function lockNameFor(dir: string): string {
  const key = createHash('sha256').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 16);
  return process.platform === 'win32' ? `\\\\.\\pipe\\arma_mcp_slots_${key}` : path.join(dir, `.lock-${key}`);
}

function tryOpen(name: string): Promise<net.Server | null> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.destroy();
    });
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES' || error.code === 'EPERM') resolve(null);
      else reject(error);
    });
    server.listen({ path: name, exclusive: true }, () => {
      server.removeAllListeners('error');
      server.on('error', () => {});
      resolve(server);
    });
  });
}

/** 잠그고 푸는 함수를 돌려준다. timeoutMs 안에 못 얻으면 LockTimeoutError 다. */
export async function acquireLock(name: string, timeoutMs: number): Promise<() => Promise<void>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const server = await tryOpen(name);
    if (server) return () => new Promise((resolve) => server.close(() => resolve()));
    const left = deadline - Date.now();
    if (left <= 0) throw new LockTimeoutError(timeoutMs);
    const wait = RETRY_MIN_MS + Math.random() * (RETRY_MAX_MS - RETRY_MIN_MS);
    await new Promise((resolve) => setTimeout(resolve, Math.min(wait, left)));
  }
}
