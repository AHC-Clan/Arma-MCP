import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compare, decode, groups, median, round, soakChanges } from './stats.mjs';
import { engineRows } from './engine.mjs';
import { render } from './view.mjs';

async function optional(file) {
  try { return await readFile(file,'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
}
export function csvValue(value) {
  if (value == null) return '';
  if (typeof value === 'number') return String(value);
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  if (/^\s*[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"','""') + '"';
}
export async function csv(file, data) {
  const keys = [...new Set(data.flatMap(row => Object.keys(row)))];
  await writeFile(file, '\uFEFF' + [keys.join(','), ...data.map(row => keys.map(k => csvValue(row[k])).join(','))].join('\r\n'));
}

function buckets(frames) {
  const bins = [];
  let time = 0;
  for (const value of frames) {
    const n = Math.floor(time/1000000);
    bins[n] = Math.max(bins[n] ?? 0, value/1000);
    time += value;
  }
  return bins;
}

export async function report(root, comparisons = [], output = root, targets = []) {
  const rows = [], functions = [], issues = [], engine = [], runs = [], timeline = [], samples = [];
  const pending = new Set(targets);
  await mkdir(output, {recursive:true});
  const stream = createWriteStream(join(output,'frames.csv'));
  stream.write('variant,scene,run,role,frame,elapsed_ms,frame_us\r\n');
  try {
    for (const entry of await readdir(root,{withFileTypes:true})) {
      if (!entry.isDirectory() || !/^[a-z0-9_-]+$/i.test(entry.name)) continue;
      const variant = entry.name, dir = join(root, variant);
      if (targets.length && !pending.has(variant)) continue;
      const read = async file => JSON.parse(await optional(join(dir,file)) || 'null');
      const status = await read('status.json');
      if (targets.length && !status?.over) continue;
      pending.delete(variant);
      const result = await read('result.json');
      const meta = await read('scenes.json');
      if (!result) {
        if (await read('launch.json')) issues.push({variant, issue:status?.error ?? '결과 파일이 없습니다.'});
        continue;
      }
      const hardware = (await optional(join(dir,'hardware.jsonl'))).split(/\r?\n/).filter(Boolean).map(JSON.parse);
      const files = await engineRows(dir,variant);
      const traffic = await read('traffic.json') ?? [];
      engine.push(...files);
      if (meta?.profiling) {
        for (const role of ['client','server']) {
          const captures = new Set(files.filter(f => f.role === role).map(f => f.file));
          const expected=meta.profileFrames??3;
          if (captures.size < expected) issues.push({variant, issue:role + ' 엔진 캡처 '+expected+'개 중 ' + captures.size + '개를 읽었습니다.'});
        }
      }
      const logs = await Promise.all(['client1','server'].map(r => optional(join(dir,r+'.rpt'))));
      const problems = logs.flatMap(s => s.split(/\r?\n/).filter(line => /requires addon|Missing addons detected|Cannot load mission, missing/i.test(line)));
      const conflicts = logs.map(s => (s.match(/Conflicting addon/gi) ?? []).length);
      const nativeReport=meta?.profiling && await stat(join(dir,'profile','index.html')).then(()=>true,e=>{
        if(e.code==='ENOENT')return false;
        throw e;
      });
      const profile=nativeReport ? (output===root?'':'../')+variant+'/profile/index.html' : undefined;
      runs.push({variant,id:result.id,ok:result.ok,profiling:!!meta?.profiling,profile,conflicts,knownErrors:result.knownErrors,skipped:result.skipped});
      if (!result.ok) issues.push({variant, issue:result.error ?? '일부 시험 실패', skipped:result.skipped});
      const inventory = await read('inventory.json');
      if (inventory && inventory.changed !== false) {
        issues.push({variant,issue:'실행 전후 모드 파일이 같은지 확인하지 못했습니다.'});
        continue;
      }
      if (status?.warnings?.length) {
        issues.push({variant,issue:status.warnings.join(' ')});
        continue;
      }
      if (problems.length) {
        issues.push({variant,issue:'필요한 애드온 누락. 비교에서 제외했습니다.', detail:problems.slice(0,3)});
        continue;
      }
      for (const test of result.tests) {
        if (test.name === 'capture' && test.ok) continue;
        try {
          const pair = decode(test,variant,hardware);
          const sceneInfo = meta?.scenes?.find(s => s.name === pair[0].row.scene);
          if (sceneInfo && pair.some(({row})=>Math.abs(row.seconds - (sceneInfo.seconds ?? 60)) > 1)) {
            throw Error('요청한 측정 시간과 실제 구간이 다릅니다.');
          }
          if (pair.some(({row}) => !row.counterSamples)) issues.push({variant, test:test.name,issue:'일부 자원 표본 누락'});
          for (const {row, frames, functions:cost, ticks} of pair) {
            const {scene, run, role} = row;
            row.instrumented = !!sceneInfo?.pfh || cost.length > 0;
            row.kind = sceneInfo?.kind ?? scene;
            if (meta?.profiling && role === 'server') {
              const bins = traffic.filter(b => b.at >= row.start + 6000 && b.at + 1000 <= row.end);
              row.sentKBs = round(median(bins.map(b=>b.sentKBs)));
              row.receivedKBs = round(median(bins.map(b=>b.receivedKBs)));
              if (!bins.length) issues.push({variant, test:test.name,issue:'네트워크 전송량 표본 없음'});
            }
            rows.push(row);
            functions.push(...cost);
            const id = {variant, scene, run, role};
            timeline.push({...id, peaks:buckets(frames)});
            for (const h of hardware.filter(h => h.role === role && h.from >= row.start && h.at <= row.end)) {
              samples.push({...id, at:h.at, cpu:h.cpu, ram:h.ram, privateMB:h.privateMB, gpu:h.gpu, vram:h.vram, otherClients:h.otherClients});
            }
            let us = 0;
            for (let i=0; i<frames.length; i+=2000) {
              const lines = frames.slice(i,i+2000).map((dt,j) => {
                us += dt;
                return [variant,scene,run,role,i+j+1,round(us/1000),dt].map(csvValue).join(',');
              });
              if (!stream.write(lines.join('\r\n') + '\r\n')) await once(stream,'drain');
            }
            row.ticks = ticks;
          }
        } catch (e) { issues.push({variant, test:test.name, issue:e.message}); }
      }
    }
  } finally { stream.end(); await once(stream,'finish'); }
  functions.sort((a,b) => b.msPerSecond - a.msPerSecond);
  const normal = rows.filter(r => !r.instrumented && !runs.some(x => x.variant === r.variant && x.profiling));
  const comparisonsOut = compare(normal,comparisons);
  for (const c of comparisons) {
    if (!pending.has(c.base) && !pending.has(c.active) && !comparisonsOut.some(x=>x.base===c.base && x.active===c.active)) issues.push({variant:c.name,issue:'같은 장면의 비교 표본이 없습니다.'});
  }
  const stats = {runs, pending:[...pending], issues, groups:groups(rows), comparisons:comparisonsOut, rows, functions, engine, soak:soakChanges(rows)};
  for (const [name, data] of Object.entries({
    runs:rows.map(({ticks,view,...row})=>({...row,view})), groups:stats.groups,
    comparison:stats.comparisons, hardware:samples, handlers:functions, engine, soak:stats.soak,
  })) await csv(join(output,name+'.csv'),data);
  await writeFile(join(output,'summary.json'),JSON.stringify(stats,null,2));
  await writeFile(join(output,'index.html'),render(stats,timeline));
  return stats;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder, spec, watch] = process.argv.slice(2);
  if (!folder || (watch && watch !== '--watch')) throw Error('node build/performance/report.mjs OUTPUT [SPEC.json] [--watch]');
  const cfg = spec ? JSON.parse((await readFile(spec,'utf8')).replace(/^\uFEFF/,'')) : {};
  const targets = watch ? cfg.variants?.map(v=>v.id) : [];
  if (watch && (!targets?.length || targets.some(n=>!/^[a-z0-9_-]+$/i.test(n)))) throw Error('기다릴 시험 이름이 필요합니다.');
  const root = resolve(folder), output = watch ? join(root,'report') : root;
  let previous;
  const modified = async file => {
    try { return (await stat(file)).mtimeMs; }
    catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
  };
  do {
    const state = await Promise.all(targets.map(async id => {
      const dir=join(root,id);
      return [await modified(join(dir,'status.json')), await modified(join(dir,'inventory.json')), await modified(join(dir,'traffic.json'))];
    }));
    const signature = JSON.stringify(state);
    if (signature !== previous) {
      if (watch) await wait(1500);
      const result = await report(root, cfg.comparisons, output, targets);
      console.log(result.rows.length,'측정 결과',result.issues.length,'주의 항목',join(output,'index.html'));
      if (!watch || !result.pending.length && state.every(([finished,inv])=>!inv || inv >= finished)) {
        if (!result.rows.length || result.runs.some(r=>!r.ok) || result.issues.some(i=>!i.issue.includes('자원 표본'))) process.exitCode=1;
        break;
      }
      previous = signature;
    }
    await wait(15000);
  } while (watch);
}
