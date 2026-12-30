// peImage.ts: 디스크의 DLL 과 exe 에서 스택 풀기에 쓰는 표만 읽는다.
//
// x64 실행 파일에는 함수마다 스택을 되돌리는 방법이 적힌 표(.pdata, .xdata)가 있다. 심볼 파일 없이도 호출 스택을 정확히 풀 수 있다.
// 내보낸 함수 이름은 그 함수의 시작 주소와 정확히 맞을 때만 쓴다. 가장 가까운 이름을 쓰면 다른 함수를 가리키게 된다.

import { open, type FileHandle } from 'node:fs/promises';

const PE32_PLUS = 0x20b;
const SECTION_EXECUTE = 0x20000000;
const MAX_TABLE = 32 * 1024 * 1024;
const MAX_EXPORTS = 65536;

interface Section {
  rva: number;
  size: number;
  raw: number;
  rawSize: number;
  exec: boolean;
}

export interface FunctionEntry {
  begin: number;
  end: number;
  unwind: number;
}

export class PeImage {
  private exportNames: Map<number, string> | null = null;

  private constructor(
    private readonly fh: FileHandle,
    private readonly sections: readonly Section[],
    private readonly functions: Buffer,
    private readonly exportDir: { rva: number; size: number },
  ) {}

  /** 파일이 없거나, x64 가 아니거나, 덤프에 적힌 것과 다른 빌드면 null. */
  static async open(file: string, expect: { timestamp: number; size: number }): Promise<PeImage | null> {
    let fh: FileHandle | null = null;
    try {
      fh = await open(file, 'r');
      const image = await PeImage.read(fh, expect);
      if (image) {
        fh = null;
        return image;
      }
      return null;
    } catch {
      return null;
    } finally {
      await fh?.close();
    }
  }

  private static async read(fh: FileHandle, expect: { timestamp: number; size: number }): Promise<PeImage | null> {
    const head = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    const h = head.subarray(0, bytesRead);
    const pe = h.readUInt32LE(0x3c);
    if (h.toString('latin1', pe, pe + 4) !== 'PE\0\0') return null;
    const opt = pe + 24;
    if (h.readUInt32LE(pe + 8) !== expect.timestamp || h.readUInt16LE(opt) !== PE32_PLUS) return null;
    if (h.readUInt32LE(opt + 56) !== expect.size) return null;
    const table = opt + h.readUInt16LE(pe + 20);
    const sections: Section[] = [];
    for (let i = 0; i < h.readUInt16LE(pe + 6); i++) {
      const at = table + i * 40;
      sections.push({
        size: h.readUInt32LE(at + 8),
        rva: h.readUInt32LE(at + 12),
        rawSize: h.readUInt32LE(at + 16),
        raw: h.readUInt32LE(at + 20),
        exec: (h.readUInt32LE(at + 36) & SECTION_EXECUTE) !== 0,
      });
    }
    const dir = (i: number): { rva: number; size: number } => ({ rva: h.readUInt32LE(opt + 112 + i * 8), size: h.readUInt32LE(opt + 116 + i * 8) });
    const pdata = dir(3);
    const functions = pdata.size > 0 && pdata.size <= MAX_TABLE ? await readRva(fh, sections, pdata.rva, pdata.size) : null;
    return new PeImage(fh, sections, functions ?? Buffer.alloc(0), dir(0));
  }

  close(): Promise<void> {
    return this.fh.close();
  }

  isCode(rva: number): boolean {
    return this.sections.some((s) => s.exec && rva >= s.rva && rva < s.rva + s.size);
  }

  /** rva 부터 len 바이트. 파일에 없는 자리면 null. */
  bytes(rva: number, len: number): Promise<Buffer | null> {
    return readRva(this.fh, this.sections, rva, len);
  }

  /** rva 가 든 함수의 항목. 표에 없으면(스택을 안 쓰는 끝 함수) null. */
  functionAt(rva: number): FunctionEntry | null {
    let lo = 0;
    let hi = Math.floor(this.functions.length / 12) - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const at = mid * 12;
      const begin = this.functions.readUInt32LE(at);
      const end = this.functions.readUInt32LE(at + 4);
      if (rva < begin) hi = mid - 1;
      else if (rva >= end) lo = mid + 1;
      else return { begin, end, unwind: this.functions.readUInt32LE(at + 8) };
    }
    return null;
  }

  /** rva 에서 시작하는 내보낸 함수의 이름. */
  async exportAt(rva: number): Promise<string | null> {
    this.exportNames ??= await this.readExports().catch(() => new Map<number, string>());
    return this.exportNames.get(rva) ?? null;
  }

  private async readExports(): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    const { rva, size } = this.exportDir;
    if (size < 40 || size > MAX_TABLE) return out;
    const d = await this.bytes(rva, size);
    if (!d) return out;
    const count = Math.min(d.readUInt32LE(24), MAX_EXPORTS);
    const [functions, names, ordinals] = [d.readUInt32LE(28) - rva, d.readUInt32LE(32) - rva, d.readUInt32LE(36) - rva];
    for (let i = 0; i < count; i++) {
      const nameAt = d.readUInt32LE(names + i * 4) - rva;
      const target = d.readUInt32LE(functions + d.readUInt16LE(ordinals + i * 2) * 4);
      const end = d.indexOf(0, nameAt);
      // 이름이 여럿이면 처음 것을 쓴다.
      if (end > nameAt && !out.has(target)) out.set(target, d.toString('latin1', nameAt, end));
    }
    return out;
  }
}

async function readRva(fh: FileHandle, sections: readonly Section[], rva: number, len: number): Promise<Buffer | null> {
  const s = sections.find((x) => rva >= x.rva && rva + len <= x.rva + x.rawSize);
  if (!s) return null;
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, s.raw + (rva - s.rva));
  return bytesRead === len ? buf : null;
}
