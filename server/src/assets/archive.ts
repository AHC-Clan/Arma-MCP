import { open, lstat, readdir, readFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

const MiB = 1024 * 1024;
const maxEntry = 128 * MiB;
const slash = (s: string) => s.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
const ignored = new Set(['.git', '.svn', '.hemttout', '.hemtt', 'node_modules', '.idea', '.vscode']);
interface Entry {
  name: string;
  method: number;
  original: number;
  length: number;
  offset: number;
}
export interface InputFile {
  group: string;
  name: string;
  virtual: string;
  stored: number;
  length: number;
  read: () => Promise<Buffer>;
}
export interface Package {
  name: string;
  prefix: string;
  diskBytes: number;
  entries: number;
  overhead: number;
}
export interface Selection {
  input: string;
  mode: 'auto' | 'pbo' | 'source';
  match?: string;
  signal?: AbortSignal;
}
export interface Inventory {
  mode: 'pbo' | 'source';
  packages: Package[];
  warnings: string[];
  diskBytes: number;
}

// PBO names are labels only. They never become local file paths.
export function directory(b: Buffer, fileSize: number) {
  let i = 0,
    prefix = '',
    total = 0;
  const entries: Entry[] = [];
  function str() {
    const end = b.indexOf(0, i);
    if (end < 0) throw new RangeError('PBO 헤더가 잘렸습니다.');
    const s = b.toString('utf8', i, end);
    i = end + 1;
    return s;
  }
  while (true) {
    const name = str(),
      method = b.readUInt32LE(i),
      original = b.readUInt32LE(i + 4),
      length = b.readUInt32LE(i + 16);
    i += 20;
    if (!name && method === 0x56657273 && !entries.length) {
      let k;
      while ((k = str())) {
        const v = str();
        if (k.toLowerCase() === 'prefix') prefix = slash(v);
      }
    } else if (!name) {
      if (method || length) throw Error('PBO 헤더 종료 표시를 확인하세요.');
      break;
    } else {
      entries.push({ name: slash(name), method, original, length, offset: total });
      total += length;
      if (entries.length > 250000) throw Error('PBO에 파일이 25만 개를 넘습니다.');
    }
  }
  if (i + total > fileSize) throw Error('PBO의 파일 목록과 실제 크기가 다릅니다.');
  for (const e of entries) e.offset += i;
  return { entries, prefix, overhead: fileSize - total };
}

async function region(f: FileHandle, offset: number, length: number) {
  const b = Buffer.allocUnsafe(length);
  let pos = 0;
  while (pos < length) {
    const { bytesRead } = await f.read(b, pos, length - pos, offset + pos);
    if (!bytesRead) throw Error('파일을 끝까지 읽지 못했습니다.');
    pos += bytesRead;
  }
  return b;
}

async function readPboDirectory(f: FileHandle, size: number) {
  const limit = Math.min(size, 32 * MiB);
  for (let n = Math.min(65536, limit); ; n = Math.min(n * 2, limit)) {
    const b = await region(f, 0, n);
    try {
      return directory(b, size);
    } catch (e) {
      if (!(e instanceof RangeError) || n === limit) throw e;
    }
  }
}

// Cprs uses relative offsets with an initial space-filled window and an additive checksum.
export function expand(src: Buffer, size: number): Buffer {
  if (size > maxEntry || size < 1 || size > src.length * 9) throw Error('Cprs 원본 크기가 잘못됐습니다.');
  const dst = Buffer.alloc(size);
  let ip = 0,
    op = 0,
    sum = 0;
  const take = () => {
    if (ip >= src.length - 4) throw Error('Cprs 데이터가 잘렸습니다.');
    return src[ip++]!;
  };
  const put = (v: number) => {
    dst[op++] = v;
    sum = (sum + v) >>> 0;
  };
  while (op < size) {
    const flags = take();
    for (let bit = 1; bit <= 128 && op < size; bit *= 2) {
      if (flags & bit) put(take());
      else {
        const a = take(),
          b = take(),
          back = a + ((b & 240) << 4),
          len = (b & 15) + 3;
        if (!back || op + len > size) throw Error('잘못된 Cprs 참조입니다.');
        for (let j = 0; j < len; j++) put(op < back ? 32 : dst[op - back]!);
      }
    }
  }
  if (ip !== src.length - 4 || src.readUInt32LE(ip) !== sum) throw Error('Cprs 검사값이 다릅니다.');
  return dst;
}

export async function scanFiles(
  options: Selection,
  visit: (item: InputFile) => Promise<void>,
): Promise<Inventory> {
  const { input, match, signal } = options;
  const root = await lstat(input);
  if (!root.isFile() && !root.isDirectory()) throw Error('일반 파일이나 폴더를 지정하세요.');
  const list: { file: string; relative: string; prefix: string; name: string; group: string }[] = [];
  const warnings: string[] = [];
  const walk = async (dir: string, prefix = '', base = input, group = '.') => {
    signal?.throwIfAborted();
    const all = await readdir(dir, { withFileTypes: true });
    const marker = all.find((d) => d.isFile() && /^\$pboprefix\$(?:\.txt)?$/i.test(d.name));
    if (marker) {
      const file = path.join(dir, marker.name);
      if ((await lstat(file)).size > 8192) throw Error('PBO 경로 파일이 너무 큽니다.');
      prefix = slash((await readFile(file, 'utf8')).trim().split(/\r?\n/)[0] ?? '');
      base = dir;
      group = slash(path.relative(input, dir)) || '.';
    }
    for (const entry of all) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name.toLowerCase())) await walk(file, prefix, base, group);
      } else if (entry.isFile()) {
        list.push({
          file,
          relative: slash(path.relative(input, file)),
          name: slash(path.relative(base, file)),
          prefix,
          group,
        });
        if (list.length > 250000) throw Error('대상 파일 수가 많습니다. 애드온 폴더를 좁혀 주세요.');
      } else warnings.push('링크나 특수 파일 생략 ' + slash(path.relative(input, file)));
    }
  };
  if (root.isDirectory()) await walk(input);
  else
    list.push({ file: input, relative: path.basename(input), prefix: '', name: path.basename(input), group: '.' });
  list.sort((a, b) => a.relative.localeCompare(b.relative, 'en'));
  const mode =
    options.mode === 'auto' ? (list.some((f) => /\.pbo$/i.test(f.name)) ? 'pbo' : 'source') : options.mode;
  if (match && mode !== 'pbo')
    throw Error('match는 PBO 파일 이름의 앞부분입니다. PBO 모드에서만 사용할 수 있습니다.');
  const selected = list.filter((x) =>
    mode === 'pbo'
      ? /\.pbo$/i.test(x.name) &&
        path
          .basename(x.name)
          .toLowerCase()
          .startsWith((match ?? '').toLowerCase())
      : !/\.(pbo|bisign|bikey)$/i.test(x.name),
  );
  if (!selected.length) throw Error('조건에 맞는 파일이 없습니다.');
  const packages: Package[] = [],
    sources = new Map<string, Package>();
  let diskBytes = 0,
    count = 0;
  const emit = async (info: InputFile) => {
    signal?.throwIfAborted();
    if (++count > 250000) throw Error('내부 파일 수가 25만 개를 넘습니다. 대상을 좁혀 주세요.');
    await visit(info);
  };
  for (const { file, relative, prefix, name, group } of selected) {
    signal?.throwIfAborted();
    const stat = await lstat(file);
    if (!stat.isFile()) throw Error('검사 중 파일이 바뀌었습니다. ' + relative);
    diskBytes += stat.size;
    if (mode === 'source') {
      let item = sources.get(group);
      if (!item) {
        item = { name: group, prefix, entries: 0, diskBytes: 0, overhead: 0 };
        sources.set(group, item);
        packages.push(item);
      }
      item.entries++;
      item.diskBytes += stat.size;
      await emit({
        group,
        name: relative,
        virtual: slash(prefix + '/' + name),
        stored: stat.size,
        length: stat.size,
        read: async () => {
          if (stat.size > maxEntry) throw Error('128 MiB 초과 파일의 세부 분석을 생략했습니다.');
          return readFile(file);
        },
      });
      continue;
    }
    const f = await open(file, 'r');
    try {
      const h = await readPboDirectory(f, stat.size);
      packages.push({
        name: relative,
        prefix: h.prefix,
        diskBytes: stat.size,
        entries: h.entries.length,
        overhead: h.overhead,
      });
      for (const e of h.entries) {
        const size = e.method ? e.original : e.length;
        await emit({
          group: relative,
          name: e.name,
          virtual: slash(h.prefix + '/' + e.name),
          length: size,
          stored: e.length,
          read: async () => {
            if (e.length > maxEntry || size > maxEntry)
              throw Error('128 MiB 초과 파일의 세부 분석을 생략했습니다.');
            if (e.method && e.method !== 0x43707273) throw Error('지원하지 않는 PBO 저장 형식입니다.');
            const b = await region(f, e.offset, e.length);
            return e.method ? expand(b, size) : b;
          },
        });
      }
      const end = await f.stat();
      if (end.size !== stat.size || end.mtimeMs !== stat.mtimeMs)
        throw Error('검사 중 PBO가 바뀌었습니다. ' + relative);
    } finally {
      await f.close();
    }
  }
  return { mode, packages, warnings, diskBytes };
}
