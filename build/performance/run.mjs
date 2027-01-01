// Run a sequence of isolated, single-client MP trials through the normal CLI.
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { captureFiles } from './engine.mjs';
import { inventory, omitPbos } from './mods.mjs';
import { report } from './report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const bundle = resolve(here, '../../server/bundle/index.mjs');
const read = file => readFile(file, 'utf8');
const save = (file, data) => writeFile(file, JSON.stringify(data, null, 2));

async function nativeProfiler(args) {
  try {
    const r=await promisify(execFile)(process.execPath,[bundle,'profile',...args],{windowsHide:true,maxBuffer:2*1024*1024});
    return r.stdout;
  } catch(e) {
    if(e.code===2 && e.stdout?.trim().startsWith('{')) return e.stdout;
    throw Error(e.stderr||e.message);
  }
}

async function cli(...args) {
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [bundle, 'cli', ...args, '--json'], {
      windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (error.stdout?.trim().startsWith('{')) return JSON.parse(error.stdout);
    throw new Error(error.stderr || error.message);
  }
}

function counters(out, client, server) {
  const file = createWriteStream(join(out, 'hardware.jsonl'));
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    join(here, 'counters.ps1'), client, server, process.pid].map(String), { windowsHide: true });
  child.stdout.pipe(file);
  child.stderr.pipe(process.stderr);
  child.on('error', error => console.error(error.message));
  return child;
}

async function follow(status, stack, out) {
  let monitor;
  let last;
  try {
    while (!status.over) {
      if (!status.id) throw new Error(status.error || '시험 번호가 없습니다.');
      const state = [status.id, status.state, status.test].filter(Boolean).join(' ');
      if (last !== state) console.log(new Date().toISOString(), state);
      last = state;
      if (!monitor && ['launching', 'running'].includes(status.state)) {
        const current = await cli('status', '--stack', stack);
        const procs = current.stacks.find(s => s.id === stack)?.processes ?? [];
        const client = procs.find(p => p.role === 'client');
        const server = procs.find(p => p.role === 'server');
        if (client && server) monitor = counters(out, client.pid, server.pid);
      }
      await delay(monitor ? 15000 : status.state === 'waiting' ? 12000 : 5000);
      status = await cli('batch', 'result', status.id);
    }
  } finally {
    if (monitor && monitor.exitCode === null) monitor.kill();
  }
  await save(join(out, 'status.json'), status);
  console.log(status.id, status.state, status.passed, status.error ?? status.tests?.find(t => !t.ok)?.why ?? '');
  return status.ok;
}

async function main() {
  const [action, input, output] = process.argv.slice(2);
  if (!['plan', 'run'].includes(action) || !input || !output) throw new Error('node build/performance/run.mjs plan|run SPEC.json OUTPUT');
  const cfg = JSON.parse((await read(input)).replace(/^\uFEFF/, ''));
  const stack = cfg.stack ?? 'perftest';
  if (!/^[a-z][a-z0-9_]{0,15}$/.test(stack) || stack === 'default') throw new Error('시험 전용 스택 이름이 필요합니다.');
  const root = resolve(output);
  await mkdir(root, { recursive: true });
  const sample = await read(join(here, 'sample.sqf'));
  const fixture = await read(join(here, 'scene.sqf'));
  const handlers = await read(join(here, 'handlers.sqf'));
  if (!Array.isArray(cfg.variants) || !cfg.variants.length) throw Error('측정할 구성이 없습니다.');
  const names = new Set();
  for (const variant of cfg.variants) {
    if (typeof variant.id !== 'string' || !/^[a-z0-9_-]+$/i.test(variant.id) || names.has(variant.id.toLowerCase())) throw new Error('잘못되거나 중복된 시험 이름');
    names.add(variant.id.toLowerCase());
    const out = join(root, variant.id);
    await mkdir(out, { recursive: true });
    const spec = join(out, action === 'plan' ? 'preview.json' : 'batch.json');
    const tests = [];
    for (const scene of variant.scenes ?? cfg.scenes) {
      const { seconds = 60, warmup = 30, repeat = 3, units = 0, kind = 'idle', pfh = false } = scene;
      if (typeof scene.name !== 'string' || !/^[\w-]{1,50}$/.test(scene.name) || !['idle','ai','combat','crowd','map','cycle','soak'].includes(kind) ||
          typeof pfh !== 'boolean' || !Number.isInteger(units) || units < 0 || units > 120 ||
          (kind === 'combat' && (units < 2 || units % 2)) ||
          (kind === 'cycle' && seconds < 45)) throw new Error('장면과 인원 수를 확인하세요.');
      const expected = units;
      if (![seconds, warmup, repeat, expected].every(Number.isInteger) || seconds < 1 || warmup < 0 ||
          repeat < 1 || repeat > 100 || seconds + warmup > 810) throw new Error('시험 시간을 확인하세요.');
      const setup = scene.setup ? await read(resolve(dirname(input), scene.setup)) : '';
      for (let i = 1; i <= repeat; i++) {
        const prepare = kind === 'soak' && i > 1 ? '' :
          JSON.stringify([kind, units, scene.name + i]) + ' call {\n' + fixture + '\n};\n';
        tests.push({ name: scene.name + '#' + i, on: 'all', required: true, timeoutSec: warmup + seconds + 90,
          code: prepare + (pfh ? handlers + ';\n' : '') + setup + '\n' +
            JSON.stringify([seconds, kind === 'soak' && i > 1 ? 0 : warmup, expected, kind, pfh]) +
            ' call {\n' + sample + '\n}' });
      }
    }
    const play = { ...cfg.play, ...variant.play, mode: 'mp', clients: 1 };
    const copies = await omitPbos(play,variant.omit,out,action === 'plan');
    if (copies.length) console.log('제외하는 PBO',copies.flatMap(c => c.files).join(', '));
    const profileFrames=variant.profileFrames??3;
    const audit=variant.audit?resolve(dirname(input),variant.audit):null;
    if (variant.profiling) {
      if (!Number.isInteger(profileFrames)||profileFrames<1||profileFrames>6) throw Error('캡처 수는 1개부터 6개까지입니다.');
      if (audit && JSON.parse(await read(audit)).schema!==1) throw Error('audit.json을 확인하세요.');
      const capture=await nativeProfiler(['--probe','--frames',String(profileFrames),
        '--radius',String(variant.radius??30),'--slow-ms',String(variant.slowMs??0)]);
      for (const key of ['serverExtraArgs', 'clientExtraArgs']) {
        play[key] = [...(play[key] ?? []), '-networkDiagInterval=5'];
      }
      tests.push({name:'capture', on:'all', code:capture, timeoutSec:60});
    }
    const min = Math.ceil(tests.reduce((sum, t) => sum + Math.max(20, t.timeoutSec - 75), 0) / 60) + 6;
    const request = { stack, out, title: '애드온 성능 ' + variant.id, who: '성능 측정', minutes: min,
      exclusive: true, all: true, cleanProfile: true, play, tests };
    await writeFile(spec, JSON.stringify(request, null, 2), { flag: action === 'plan' ? 'w' : 'wx' });
    const preview = await cli('batch', 'plan', spec);
    if (!preview.ok || preview.run?.length !== tests.length) throw new Error(JSON.stringify(preview));
    console.log(variant.id, preview.run.map(t => t.name).join(' '));
    if (action === 'plan') continue;
    const before = await inventory(play.mods);
    await save(join(out,'inventory.json'), {before, copies});
    await save(join(out,'scenes.json'), {profiling:!!variant.profiling,profileFrames, scenes:variant.scenes ?? cfg.scenes});
    const status = await cli('batch', 'run', spec);
    await save(join(out, 'launch.json'), status);
    if (!await follow(status, stack, out)) process.exitCode = 1;
    else if (variant.profiling) {
      try {
        const result=join(out,'result.json');
        await captureFiles(out, JSON.parse(await read(result)).rpt);
        const native=JSON.parse(await nativeProfiler([result,'--out',join(out,'profile'),...(audit?['--audit',audit]:[])]));
        console.log(native.report);
        if (!native.complete) {console.error(native.warnings);process.exitCode=1;}
      } catch(e) {console.error(e.message);process.exitCode=1;}
    }
    const changed = JSON.stringify(before) !== JSON.stringify(await inventory(play.mods));
    await save(join(out,'inventory.json'), {before,copies,changed});
    if (changed) process.exitCode = 1;
  }
  if (action === 'run') {
    const stats = await report(root, cfg.comparisons);
    console.log(join(root,'index.html'),stats.rows.length,'측정 결과');
    if (!stats.rows.length || stats.issues.some(i => cfg.variants.some(v=>v.id===i.variant) && !i.issue.includes('자원 표본'))) process.exitCode = 1;
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
