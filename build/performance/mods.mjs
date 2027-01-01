import { cp, lstat, mkdir, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

const key = s => resolve(s).toLowerCase();
async function list(folder) {
  const items = await readdir(join(folder,'addons'), {withFileTypes:true});
  return items.filter(e=>e.isFile() && /\.pbo$/i.test(e.name)).map(e=>e.name).sort();
}

// Only ever build new mod folders. Do not change or link files in a deployed mod.
export async function omitPbos(play, omit, out, preview) {
  const changes = [];
  if (!omit?.length) return changes;
  if (!play.mods?.length) throw Error('PBO를 빼려면 play.mods에 모드 폴더를 지정하세요.');
  play.mods = [...play.mods];
  for (const {mod, files} of omit) {
    const i = play.mods.findIndex(p => key(p) === key(mod));
    if (i < 0) throw Error('시험 목록에 없는 모드 ' + mod);
    if (!Array.isArray(files) || !files.length) throw Error('생략할 PBO가 없습니다.');
    const source = resolve(mod);
    const target = join(out, 'copies', String(i), basename(source));
    if (key(target).startsWith(key(source) + sep)) throw Error('모드 폴더 안에 시험 사본을 만들 수 없습니다.');
    const names = await list(source);
    const removed = new Set();
    for (const name of files) {
      if (!/^[^*\\/]+(?:\.pbo|\*)$/i.test(name)) throw Error('PBO 이름이나 접두어를 확인하세요. ' + name);
      const pattern = name.toLowerCase();
      const hits = names.filter(n => pattern.endsWith('*') ? n.toLowerCase().startsWith(pattern.slice(0,-1)) : n.toLowerCase() === pattern);
      if (!hits.length) throw Error('해당하는 PBO가 없습니다. ' + name);
      for (const hit of hits) removed.add(hit.toLowerCase());
    }
    if (names.some(n=>n.toLowerCase()==='arma_mcp.pbo')) throw Error('브리지 모드는 모든 구성에 유지하세요.');
    if (removed.size === names.length) throw Error('모드 전체를 제외하려면 play.mods에서 빼세요.');
    changes.push({source, target, files:[...removed]});
    if (preview) continue;
    await mkdir(dirname(target),{recursive:true});
    await cp(source,target,{recursive:true,force:false,errorOnExist:true,filter:async file=>{
      if (key(dirname(file))===key(join(source,'addons'))) {
        const name = basename(file).toLowerCase();
        if (removed.has(name.replace(/\.pbo\..*\.bisign$/,'.pbo'))) return false;
      }
      if (file!==source && (await lstat(file)).isSymbolicLink()) throw Error('모드 내부 링크를 확인하세요. ' + file);
      return true;
    },dereference:true});
    const copied = await list(target);
    const kept = names.filter(n=>!removed.has(n.toLowerCase()));
    if (JSON.stringify(copied)!==JSON.stringify(kept)) throw Error('시험 사본의 PBO 목록이 다릅니다.');
    play.mods[i] = target;
  }
  return changes;
}

// Record inputs before and after a run without reading multi-GB texture data during a trial.
export async function inventory(mods) {
  const entries = [];
  for (const folder of mods ?? []) {
    const files = (await list(folder)).map(f=>join('addons',f));
    files.push(...(await readdir(folder)).filter(n=>/\.dll$/i.test(n)).sort());
    for(const file of files) {
      const {size,mtimeMs} = await stat(join(folder,file));
      entries.push([folder,file,size,mtimeMs]);
    }
  }
  return entries;
}
