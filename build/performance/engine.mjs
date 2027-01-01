import { readFile, copyFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, basename } from 'node:path';
import { round } from './stats.mjs';

// A .trace and .log from the same capture represent one frame. Read the text
// file only. Nested sections can overlap, so never add different scopes.
export function scopes(text) {
  let thread = 'main';
  const rows = new Map();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim().match(/^\*?\s*Thread\s*:?\s+(.+)$/i);
    if (t) { thread = t[1]; continue; }
    const m = /^\s*([^\s;]+);\s*([^;]+);\s*([^;]+);/.exec(line);
    if (!m) continue;
    const start = Number(m[2]), duration = Number(m[3]);
    if (!Number.isFinite(start) || !(duration > 0 && Number.isFinite(duration))) continue;
    // The text after the third semicolon may be truncated or contain arguments.
    // Keep only a complete, direct call. Never export the source text.
    const call = m[1] === 'gsEva' && /^\s*"\s*call\s+(\w+_fnc_\w+)\s*;?\s*"\s*$/i.exec(line.slice(m[0].length));
    const names = call ? [m[1], 'call ' + call[1]] : [m[1]];
    for (const name of names) {
      const key = JSON.stringify([thread, name]);
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push([start, start + duration]);
    }
  }
  const result = [];
  for (const [key, intervals] of rows) {
    const [track, name] = JSON.parse(key);
    let total = 0, last = -Infinity, max = 0;
    for (const [start, end] of intervals.sort((a,b) => a[0]-b[0])) {
      total += Math.max(0, end - Math.max(start, last));
      max = Math.max(max, end - start);
      last = Math.max(last, end);
    }
    result.push({track, name, calls: intervals.length, ms:round(total), maxMs:round(max)});
  }
  return result.sort((a,b) => b.ms-a.ms);
}

export function captureNames(rpt) {
  const names = new Set();
  for (const line of rpt.split(/\r?\n/)) {
    const name = /Capture Frame saved to file (?:.*[\\/])?(captureFrame-[\w.-]+\.(?:log|trace))\s*--/i.exec(line);
    if (name) names.add(name[1]);
  }
  return [...names].sort();
}

// Raw statistics also contain server-local messages. Only count remote clients.
export function traffic(text) {
  const samples = [];
  let current;
  for (const line of text.split(/\r?\n/)) {
    const stamp = /^(\d{4})\/(\d+)\/(\d+), (\d+):(\d+):(\d+)\s+(.*)/.exec(line);
    if (!stamp) continue;
    const [,year,mo,day,h,m,s,value] = stamp;
    if (value.startsWith('Raw statistics')) {
      const at = new Date(+year, +mo-1, +day, +h, +m, +s).getTime();
      current = {at, sentKBs:0, receivedKBs:0, clients:0};
      continue;
    }
    if (!current) continue;
    const columns = value.split('|').map(v=>v.trim());
    if (/^Total\s*\(/.test(columns[0])) {
      if (current.clients) samples.push(current);
      current = null;
    } else if (/\(\d+\)$/.test(columns[0]) && !columns[0].startsWith('__SERVER__') &&
        columns[4] && columns[8] && [columns[4],columns[8]].every(x=>Number.isFinite(+x))) {
      current.sentKBs += +columns[4]/1000;
      current.receivedKBs += +columns[8]/1000;
      current.clients++;
    }
  }
  return samples;
}

export async function captureFiles(out, sources) {
  for (const [i, role] of ['client1','server'].entries()) {
    if (!sources[i]) continue;
    const rpt = await readFile(join(out, role + '.rpt'), 'utf8');
    const folder = dirname(sources[i]);
    const names = await readdir(folder);
    if (role === 'server') {
      const pid = (await readFile(join(out,'hardware.jsonl'),'utf8').catch(()=>'' )).split(/\r?\n/)
        .filter(Boolean).map(JSON.parse).find(h=>h.role==='server')?.pid;
      const net = names.filter(n=>n.startsWith('networkDiagIntervalServer-' + pid + '-') && n.endsWith('.txt'));
      if (net.length === 1) {
        const records = traffic(await readFile(join(folder,net[0]),'utf8'));
        await writeFile(join(out,'traffic.json'), JSON.stringify(records));
      }
    }
    for (const name of captureNames(rpt)) {
      if (!names.includes(name)) continue;
      const target = join(out, 'engine', role);
      await mkdir(target, {recursive:true});
      await copyFile(join(folder, basename(name)), join(target, name));
    }
  }
}

export async function engineRows(out, variant) {
  const rows = [];
  const profile=await readFile(join(out,'profile','profile.json'),'utf8')
    .catch(e=>{if(e.code!=='ENOENT')throw e;return '';});
  if(profile) {
    for (const {role,frames} of JSON.parse(profile).roles) for (const f of frames) {
      for(const s of f.scopes) rows.push({variant,role,file:f.file,track:s.thread,
        name:s.kind==='engine'?s.name:s.kind+' '+s.name,calls:s.calls,ms:s.ms,maxMs:s.longestMs});
    }
    return rows;
  }
  for (const role of ['client1','server']) {
    const dir = join(out, 'engine', role);
    const files = await readdir(dir).catch(e => { if (e.code !== 'ENOENT') throw e; return []; });
    for (const file of files.filter(f => /\.log$/i.test(f))) {
      const items = scopes(await readFile(join(dir,file), 'utf8'));
      for (const item of items) rows.push({variant, role:role === 'client1' ? 'client' : 'server', file, ...item});
    }
  }
  return rows;
}
