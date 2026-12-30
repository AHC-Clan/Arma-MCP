// rptTail.ts: RPT 를 따라 읽으며 새 줄을 넘긴다.
//
// 엔진은 줄마다 바로 쓴다. 폴링으로 새 바이트만 읽고, 끝이 안 난 줄은 다음에 잇는다.

import { open, stat } from 'node:fs/promises';

const POLL_MS = 60;
const READ_MAX = 1024 * 1024;

export class RptTail {
  private pos: number;
  private carry = Buffer.alloc(0);
  private stopped = false;
  private loop: Promise<void> | null = null;
  private reading: Promise<void> = Promise.resolve();

  constructor(
    readonly file: string,
    from: number,
    private readonly onLine: (line: string) => void,
  ) {
    this.pos = from;
  }

  /** 지금까지 읽은 자리. 오류 블록을 시험마다 나눌 때 쓴다. */
  offset(): number {
    return this.pos;
  }

  start(): void {
    this.loop ??= this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.loop;
    await this.pull();
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      await this.pull();
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }

  /** 지금까지 쓰인 것을 모두 읽는다. 읽는 중이면 그것이 끝난 뒤에 읽는다. 겹쳐 읽으면 같은 줄이 두 번 나온다. */
  pull(): Promise<void> {
    const next = this.reading.then(() => this.read());
    this.reading = next;
    return next;
  }

  /** 파일이 잠깐 안 열리면 다음에 다시 본다. */
  private async read(): Promise<void> {
    try {
      for (;;) {
        const { size } = await stat(this.file);
        if (size <= this.pos) return;
        const fh = await open(this.file, 'r');
        try {
          const buf = Buffer.alloc(Math.min(READ_MAX, size - this.pos));
          const { bytesRead } = await fh.read(buf, 0, buf.length, this.pos);
          if (bytesRead === 0) return;
          this.pos += bytesRead;
          this.take(buf.subarray(0, bytesRead));
        } finally {
          await fh.close();
        }
      }
    } catch {
      /* 다음 폴에서 다시 본다 */
    }
  }

  private take(chunk: Buffer): void {
    let data = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk;
    for (;;) {
      const nl = data.indexOf(10);
      if (nl < 0) break;
      const end = nl > 0 && data[nl - 1] === 13 ? nl - 1 : nl;
      this.onLine(data.toString('utf8', 0, end));
      data = data.subarray(nl + 1);
    }
    this.carry = Buffer.from(data);
  }
}
