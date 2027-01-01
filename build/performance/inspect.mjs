// Read saved captures from one game session, independently of live benchmarks.
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { captureNames, scopes } from './engine.mjs';
import { csv } from './report.mjs';
import { median, round } from './stats.mjs';

const [rpt, output] = process.argv.slice(2);
if (!rpt || !output) throw Error('node build/performance/inspect.mjs GAME.rpt OUTPUT');
const files = captureNames(await readFile(rpt,'utf8')).filter(f => /\.log$/i.test(f));
if (!files.length) throw Error('RPT에 프레임 캡처가 없습니다.');
const rows = [], groups = new Map();
let count = 0;
for (const file of files) {
  let items;
  try {
    items = scopes(await readFile(join(dirname(rpt),file),'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!items?.length) {
    console.error('캡처를 읽을 수 없습니다.',file);
    process.exitCode = 1;
    continue;
  }
  count++;
  for (const item of items) {
    rows.push({file,...item});
    const id = JSON.stringify([item.track,item.name]);
    if (!groups.has(id)) groups.set(id,[]);
    groups.get(id).push(item);
  }
}
if (!count) throw Error('읽을 수 있는 캡처가 없습니다.');
const summary = [...groups.values()].map(items => ({
  track:items[0].track, name:items[0].name, seen:items.length, captures:count,
  medianMsWhenSeen:round(median(items.map(i=>i.ms))), maxMs:Math.max(...items.map(i=>i.ms)),
})).sort((a,b)=>b.medianMsWhenSeen-a.medianMsWhenSeen);
await mkdir(output,{recursive:true});
await csv(join(output,'captures.csv'),rows);
await csv(join(output,'scopes.csv'),summary);
console.log('읽은 캡처',count,'전체 캡처',files.length,resolve(output));
