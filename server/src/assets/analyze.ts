import { createHash } from 'node:crypto';
import path from 'node:path';
import { scanFiles, type Selection } from './archive.js';
import { capped, dds, imageDimensions, paa, type Texture } from './texture.js';

export const limits = [2048, 1024, 512, 256];
const assetKey = (s: string) => s.toLowerCase().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/');
const isTexture = (ext: string) => ['paa', 'pac', 'dds'].includes(ext);
const isSource = (ext: string) =>
  ['jpg', 'jpeg', 'png', 'tga', 'tif', 'tiff', 'bmp', 'psd', 'webp', 'exr'].includes(ext);
const withReferences = (ext: string) => ['p3d', 'rvmat', 'cpp', 'hpp', 'bin', 'sqf', 'ext', 'cfg'].includes(ext);
type Asset = {
  id: number;
  name: string;
  group: string;
  virtual: string;
  ext: string;
  stored: number;
  length: number;
  texture?: Texture;
  image?: ReturnType<typeof imageDimensions>;
  usage?: string;
  sha256?: string;
  duplicateOf?: number;
  scenarios?: Record<number, ReturnType<typeof capped>>;
  model?: string;
  version?: number;
  refs?: string[];
  referencedBy?: number[];
  models?: number[];
  textureIds?: number[];
  localTextureBytes?: number;
  issue?: string;
};
type Edge = { from: number; path: string; to?: number; status: 'local' | 'ambiguous' | 'externalOrMissing' };

function textureUsage(name: string) {
  const s = name.toLowerCase().replace(/\.[^.]+$/, '');
  const suffix = s.match(/_(nohq|nopx|no|dt|smdi|sm|as|co|ca|mco|mc|mask|lco|dtsmdi|detail|ti)$/);
  if (suffix && ['nohq', 'nopx', 'no'].includes(suffix[1]!)) return 'normal';
  if (/(^|[\\/])(icons?|ui|gui)[\\/]/.test(s)) return 'ui';
  return suffix?.[1] ?? 'unknown';
}

// Extract only path-shaped strings. Binary models and compiled materials may
// contain other data, and scripts may construct paths at runtime.
export function references(data: Buffer): string[] {
  const found = new Set<string>();
  const text = data.toString('latin1');
  const parts =
    /(?:^|[^%a-z0-9_@.\\/-])([a-z0-9_@.\\/-][a-z0-9_@. ()\\/-]{0,510}\.(?:paa|pac|dds|rvmat|p3d))(?=$|[^a-z0-9_])/gi;
  for (const m of text.matchAll(parts)) {
    const ref = assetKey(m[1]!);
    if (ref && !ref.includes('..') && !ref.startsWith('.')) found.add(ref);
    if (found.size > 50000) throw Error('파일 하나에서 참조가 5만 개를 넘었습니다.');
  }
  return [...found].sort();
}

function connectAssets(files: Asset[]) {
  const index = new Map<string, number[]>();
  const edges: Edge[] = [];
  for (const a of files) {
    const k = assetKey(a.virtual);
    if (!index.has(k)) index.set(k, []);
    index.get(k)!.push(a.id);
  }
  for (const a of files) {
    for (const name of a.refs ?? []) {
      const ids = index.get(name) ?? index.get(assetKey(path.posix.join(path.posix.dirname(a.virtual), name)));
      if (ids?.length === 1) {
        const to = ids[0]!;
        (files[to]!.referencedBy ??= []).push(a.id);
        edges.push({ from: a.id, path: name, to, status: 'local' });
      } else edges.push({ from: a.id, path: name, status: ids ? 'ambiguous' : 'externalOrMissing' });
    }
    delete a.refs;
  }
  const children = new Map<number, number[]>();
  for (const edge of edges)
    if (edge.to !== undefined) {
      if (!children.has(edge.from)) children.set(edge.from, []);
      children.get(edge.from)!.push(edge.to);
    }
  for (const model of files.filter((a) => a.ext === 'p3d')) {
    const ids = new Set<number>();
    const add = (id: number) => {
      if (isTexture(files[id]!.ext)) ids.add(id);
    };
    for (const id of children.get(model.id) ?? []) {
      add(id);
      if (files[id]!.ext === 'rvmat') for (const nested of children.get(id) ?? []) add(nested);
    }
    model.textureIds = [...ids];
    model.localTextureBytes = 0;
    for (const id of ids) {
      const a = files[id]!;
      (a.models ??= []).push(model.id);
      model.localTextureBytes += a.texture?.bytes ?? 0;
    }
  }
  return edges;
}

function sumAssets<T>(list: T[], fn: (item: T) => number) {
  return list.reduce((n, v) => n + fn(v), 0);
}

function breakdown(list: Asset[], field: (a: Asset) => string) {
  const data = new Map<string, Asset[]>();
  for (const a of list) {
    const k = field(a);
    if (!data.has(k)) data.set(k, []);
    data.get(k)!.push(a);
  }
  return [...data]
    .map(([name, items]) => ({
      name,
      count: items.length,
      stored: sumAssets(items, (a) => a.stored),
      length: sumAssets(items, (a) => a.length),
      textures: items.filter((a) => isTexture(a.ext)).length,
      models: items.filter((a) => a.ext === 'p3d').length,
      textureBytes: sumAssets(items, (a) => a.texture?.bytes ?? 0),
      saved1024: sumAssets(items, (a) => a.scenarios?.[1024]?.saved ?? 0),
    }))
    .sort((a, b) => b.textureBytes - a.textureBytes || b.stored - a.stored);
}

export async function analyze(options: Selection) {
  const files: Asset[] = [];
  const hashes = new Map<string, number[]>();
  const inventory = await scanFiles(options, async (item) => {
    const { name, group, virtual, stored, length } = item;
    const ext = path.posix.extname(name).slice(1).toLowerCase() || '(none)';
    const a: Asset = { id: files.length, name, group, virtual, ext, stored, length };
    files.push(a);
    // texHeaders.bin lists packed textures even when nothing uses them.
    if (
      /^texheaders\.bin$/i.test(path.posix.basename(name)) ||
      (!isTexture(ext) && !isSource(ext) && !withReferences(ext))
    )
      return;
    try {
      const data = await item.read();
      if (isSource(ext)) {
        a.image = imageDimensions(data, ext);
      } else if (isTexture(ext)) {
        a.usage = textureUsage(name);
        a.texture = ext === 'dds' ? dds(data) : paa(data);
        a.scenarios = Object.fromEntries(limits.map((cap) => [cap, capped(a.texture!, cap)]));
        const hash = createHash('sha256').update(data).digest('hex');
        a.sha256 = hash;
        const ids = hashes.get(hash) ?? [];
        if (ids.length) a.duplicateOf = ids[0];
        ids.push(a.id);
        hashes.set(hash, ids);
      } else {
        if (ext === 'p3d') {
          const type = data.toString('latin1', 0, 4);
          a.model = ['MLOD', 'ODOL'].includes(type) ? type : 'unknown';
          if (a.model !== 'unknown') a.version = data.readUInt32LE(4);
          else a.issue = 'P3D 형식을 확인하지 못했습니다.';
        }
        a.refs = references(data);
      }
    } catch (e) {
      a.issue = (e as Error).message;
    }
    if (files.length % 64 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  });
  const edges = connectAssets(files);
  const textures = files.filter((a) => isTexture(a.ext));
  const known = textures.filter((a) => a.texture);
  const models = files.filter((a) => a.ext === 'p3d');
  const images = files.filter((a) => isSource(a.ext));
  const imageSide = (a: Asset) => (a.image ? Math.max(a.image.width, a.image.height) : 0);
  const duplicates = [...hashes]
    .filter(([, ids]) => ids.length > 1)
    .map(([sha256, ids]) => ({
      sha256,
      ids,
      extraStored: sumAssets(ids.slice(1), (i) => files[i]!.stored),
      extraBytes: sumAssets(ids.slice(1), (i) => files[i]!.texture!.bytes),
    }))
    .sort((a, b) => b.extraBytes - a.extraBytes);
  const diskBytes = inventory.diskBytes;
  const textureBytes = sumAssets(known, (a) => a.texture!.bytes);
  const scenarios = limits.map((limit) => {
    const changes = known.filter((a) => a.scenarios![limit]!.saved > 0);
    const saved = sumAssets(changes, (a) => a.scenarios![limit]!.saved);
    return { limit, changed: changes.length, saved, remaining: textureBytes - saved };
  });
  const area = (a: Asset) => a.texture!.width * a.texture!.height;
  const dimension = (a: Asset) => Math.max(a.texture!.width, a.texture!.height);
  const byResolution = [...known].sort(
    (a, b) => dimension(b) - dimension(a) || area(b) - area(a) || b.texture!.bytes - a.texture!.bytes,
  );
  const byMemory = [...known].sort((a, b) => b.texture!.bytes - a.texture!.bytes);
  const maxSide = byResolution.length ? dimension(byResolution[0]!) : null;
  const totals = {
    diskBytes,
    storedBytes: sumAssets(files, (a) => a.stored),
    logicalBytes: sumAssets(files, (a) => a.length),
    pbo: inventory.mode === 'pbo' ? inventory.packages.length : 0,
    files: files.length,
    models: models.length,
    modelStoredBytes: sumAssets(models, (a) => a.stored),
    materials: files.filter((a) => a.ext === 'rvmat').length,
    textures: textures.length,
    parsed: known.length,
    images: images.length,
    imagesParsed: images.filter((a) => a.image).length,
    imageStoredBytes: sumAssets(images, (a) => a.stored),
    textureStoredBytes: sumAssets(textures, (a) => a.stored),
    textureBytes,
    topBytes: sumAssets(known, (a) => a.texture!.topBytes),
    maxSide,
    maxSideCount: known.filter((a) => dimension(a) === maxSide).length,
    uniqueTextures: hashes.size,
    uniqueTextureBytes: textureBytes - sumAssets(duplicates, (g) => g.extraBytes),
    extraStoredBytes: sumAssets(duplicates, (g) => g.extraStored),
    duplicateGroups: duplicates.length,
    localReferences: edges.filter((e) => e.status === 'local').length,
    unresolved: edges.filter((e) => e.status !== 'local').length,
    noReferenceFound: textures.filter((a) => !a.referencedBy?.length).length,
    issues: files.filter((a) => a.issue).length + inventory.warnings.length,
  };
  const packStats = new Map(breakdown(files, (a) => a.group).map((g) => [g.name, g]));
  const byGroup = new Map<string, Asset[]>();
  for (const a of known) {
    if (!byGroup.has(a.group)) byGroup.set(a.group, []);
    byGroup.get(a.group)!.push(a);
  }
  const packages = inventory.packages.map((p) => {
    const list = byGroup.get(p.name) ?? [];
    const savings = Object.fromEntries(limits.map((n) => [n, sumAssets(list, (a) => a.scenarios![n]!.saved)]));
    return { ...packStats.get(p.name), ...p, savings };
  });
  return {
    schema: 1,
    created: new Date().toISOString(),
    input: options.input,
    mode: inventory.mode,
    match: options.match,
    estimate:
      'stored mip levels, encoded bytes per path, excludes external assets, source images and GPU overhead',
    totals,
    scenarios,
    packages,
    extensions: breakdown(files, (a) => a.ext),
    formats: breakdown(known, (a) => a.texture!.format),
    dimensions: breakdown(known, (a) => a.texture!.width + '×' + a.texture!.height),
    usages: breakdown(known, (a) => a.usage!),
    modelTypes: breakdown(models, (a) => a.model ?? 'unknown'),
    rankings: {
      resolution: byResolution.map((a) => a.id),
      memory: byMemory.map((a) => a.id),
      images: images.sort((a, b) => imageSide(b) - imageSide(a) || b.stored - a.stored).map((a) => a.id),
      models: models.sort((a, b) => b.stored - a.stored).map((a) => a.id),
    },
    duplicates,
    files,
    edges,
    warnings: inventory.warnings,
  };
}
export type Audit = Awaited<ReturnType<typeof analyze>>;

export function summary(report: Audit, top: number) {
  const { totals, scenarios, rankings, files, mode, estimate } = report;
  const brief = (id: number) => {
    const a = files[id]!,
      t = a.texture!;
    return {
      id,
      group: a.group,
      name: a.name,
      usage: a.usage,
      format: t.format,
      width: t.width,
      height: t.height,
      mips: t.levels.length,
      bytes: t.bytes,
      stored: a.stored,
      models: a.models?.length ?? 0,
      saved1024: a.scenarios![1024]!.saved,
      saved512: a.scenarios![512]!.saved,
    };
  };
  return {
    schema: report.schema,
    input: report.input,
    match: report.match,
    mode,
    estimate,
    totals,
    scenarios,
    heaviestPackages: [...report.packages]
      .sort((a, b) => (b.textureBytes ?? 0) - (a.textureBytes ?? 0))
      .slice(0, top),
    highestResolution: rankings.resolution.slice(0, top).map(brief),
    highestMemory: rankings.memory.slice(0, top).map(brief),
    largestSourceImages: rankings.images.slice(0, top).map((id) => {
      const a = files[id]!;
      return { id, group: a.group, name: a.name, stored: a.stored, ...a.image, issue: a.issue };
    }),
    largestModels: rankings.models.slice(0, top).map((i) => {
      const a = files[i]!;
      return {
        id: i,
        group: a.group,
        name: a.name,
        stored: a.stored,
        model: a.model,
        localTextureBytes: a.localTextureBytes,
      };
    }),
    warnings: [
      ...report.warnings,
      ...files.filter((a) => a.issue).map((a) => a.group + ' ' + a.name + ' ' + a.issue),
    ].slice(0, top),
  };
}
