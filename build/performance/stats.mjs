export const round = n => Number.isFinite(n) ? Number(n.toFixed(3)) : null;
export const sum = values => values.reduce((a, b) => a + b, 0);
export function median(values) {
  const a = values.filter(Number.isFinite).sort((a, b) => a - b);
  return a.length ? (a[(a.length - 1) >> 1] + a[a.length >> 1]) / 2 : null;
}
function utc([year, month, ...rest]) { return Date.UTC(year, month - 1, ...rest); }

export function frameStats(values, elapsed) {
  if (values.length < 2 || values.some(x => !Number.isFinite(x) || x <= 0)) throw Error('잘못된 프레임 시간');
  const a = values.map(x => x / 1000).sort((x, y) => x - y);
  const total = sum(a);
  if (!(elapsed > 0) || Math.abs(total / 1000 - elapsed) > Math.max(0.25, elapsed * 0.02)) {
    throw Error('프레임 시간 합계와 측정 시간이 다릅니다.');
  }
  const at = p => a[Math.ceil(a.length * p) - 1];
  const count = threshold => a.filter(t => t > threshold).length;
  return {
    frames: a.length, seconds: elapsed, fps: round(a.length / elapsed), minFps: round(1000 / a.at(-1)),
    avg: round(total / a.length), p50: at(0.50), p95: at(0.95), p99: at(0.99), max: a.at(-1),
    over33: count(33), over50: count(50), over100: count(100), stalls: round(count(50) * 60 / elapsed),
  };
}

function processStats(counters, role, start, end) {
  const a = counters.filter(x => x.role === role && x.from >= start && x.at <= end).sort((x, y) => x.at - y.at);
  const counts = a.map(x => x.otherClients).filter(Number.isFinite);
  const hardware = { counterSamples: a.length, otherClients: counts.length ? Math.max(...counts) : null };
  for (const key of ['cpu', 'ram', 'privateMB', 'vram', 'gpu']) {
    hardware[key] = round(median(a.map(x => x[key])));
  }
  hardware.privateChange = a.length > 1 ? round(a.at(-1).privateMB - a[0].privateMB) : null;
  return hardware;
}

// Keep function names only. Script previews may include dynamic data.
export function handlerName(chars, handle) {
  const preview = String.fromCharCode(...chars.slice(0, 160));
  const name = preview.match(/\b\w+_fnc_\w+/i)?.[0];
  return name ?? 'PFH ' + handle;
}

export function decode(test, variant, hardware = []) {
  if (!test.ok || test.checks.some(c => !c.ok) || test.errors.length) throw Error(test.why || '시험 실패');
  const [scene, run = 1] = test.name.split('#');
  const clients = test.logs.filter(l => l.label === 'sample');
  if (clients.length !== 2) throw Error('서버와 클라이언트 표본이 모두 필요합니다.');
  const pair = ['client', 'server'].map(role => {
    const sample = clients.find(l => l.value[0] === role)?.value;
    if (!sample) throw Error(role + ' 표본 누락');
    const [, world, from, until, elapsed, before, after, view, ticks, calls, count, version] = sample;
    const start = utc(from), end = utc(until);
    if (!Number.isFinite(start) || !(end > start) || Math.abs((end-start)/1000 - elapsed) > 1) throw Error('측정 시각 오류');
    const chunks = test.logs.filter(l => l.label === 'frames' && l.value[0] === role);
    const frames = [];
    for (const {value: [, offset, values]} of chunks) {
      if (offset !== frames.length) throw Error('프레임 누락 또는 중복');
      frames.push(...values);
    }
    if (count !== frames.length) throw Error('마지막 프레임 누락');
    const id = { variant, scene, run: Number(run), role };
    const network = ticks.flatMap(t => t[5] ?? []).filter(x => x.length >= 3);
    const row = { ...id, world, build: version[3], start, end, ...frameStats(frames,elapsed),
      units: before[0], unitsEnd: after[0], vehicles: before[1], players: before[2],
      objects: before[4], objectsEnd: after[4], scripts: sum(before[3]), scriptsEnd: sum(after[3]),
      handlers: round(before[5] + before[6]), handlersEnd: round(after[5] + after[6]),
      shots: round(after[7] - before[7]), ...processStats(hardware,role,start,end),
      ping: median(network.map(n=>n[0])), bandwidth: median(network.map(n=>n[1])),
      desync: median(network.map(n=>n[2])), view };
    const functions = calls.filter(([, stats]) => stats[0] > 0).map(([handle, [n, us, max, interval, chars]]) => ({
      ...id, handle, name: handlerName(chars, handle), interval, calls: n, hz: round(n / elapsed),
      totalMs: round(us / 1000), meanUs: round(us / n), maxMs: round(max / 1000),
      msPerFrame: round(us / (count * 1000)), msPerSecond: round(us / (elapsed * 1000)),
    }));
    return { row, functions, frames, ticks };
  });
  const [c, s] = pair.map(x => x.row);
  if (c.world !== s.world || c.build !== s.build || Math.abs(c.start - s.start) > 2000 ||
      Math.abs(c.end - s.end) > 2000 || c.players !== 1 || s.players !== 1) throw Error('양쪽 측정 조건이 다릅니다.');
  return pair;
}

export function groups(rows) {
  const by = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.variant, row.scene, row.role]);
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(row);
  }
  return [...by.values()].map(items => {
    const {variant, scene, role} = items[0];
    const data = {variant, scene, role, runs: items.length};
    for (const key of ['fps','avg','p50','p95','p99','stalls','cpu','ram','privateMB','vram','gpu','objects','scripts','handlers']) {
      data[key] = round(median(items.map(r => r[key])));
    }
    data.worst = Math.max(...items.map(r => r.max));
    data.noise = round(Math.max(...items.map(r => Math.abs(data.avg - r.avg))));
    data.p95Noise = round(Math.max(...items.map(r => Math.abs(data.p95 - r.p95))));
    return data;
  });
}

// Compare consecutive windows only if every interval is present in the same game.
export function soakChanges(rows) {
  const changes = [];
  for (const first of rows.filter(r => r.kind === 'soak' && r.run === 1)) {
    const {variant, scene, role} = first;
    const trials = rows.filter(r => r.variant === variant && r.scene === scene && r.role === role)
      .sort((a,b) => a.run - b.run);
    let previous = first;
    for (const current of trials.slice(1)) {
      if (current.run !== previous.run + 1 || current.start < previous.end) break;
      const delta = (key, startKey = key) => {
        if (!Number.isFinite(first[startKey]) || !Number.isFinite(current[key])) return null;
        return round(current[key] - first[startKey]);
      };
      changes.push({variant, scene, role, run:current.run,
        minutes:round((current.end - first.start) / 60000), privateMB:delta('privateMB'),
        ram:delta('ram'), vram:delta('vram'), avg:delta('avg'), p95:delta('p95'),
        objects:delta('objectsEnd','objects'), scripts:delta('scriptsEnd','scripts'),
        handlers:delta('handlersEnd','handlers')});
      previous = current;
    }
  }
  return changes;
}

export function compare(rows, comparisons) {
  const results = [];
  const data = groups(rows);
  for (const {name, base, active} of comparisons) {
    for (const a of data.filter(g => g.variant === active)) {
      const b = data.find(g => g.variant === base && g.role === a.role && g.scene === a.scene);
      if (!b) continue;
      const samples = rows.filter(r => [base, active].includes(r.variant) && r.scene === a.scene);
      const env = new Set(samples.filter(r => r.role === 'client').map(r => JSON.stringify([
        r.world, r.build, r.kind, Math.round(r.seconds), r.players, r.units, r.unitsEnd, r.view[0].map(Math.round), Math.round(r.view[1]), ...r.view.slice(2),
      ])));
      const avg = round(a.avg - b.avg), p95 = round(a.p95 - b.p95);
      const noise = round(a.noise + b.noise), p95Noise = round(a.p95Noise + b.p95Noise);
      const reason = samples.some(r => r.otherClients > 0) ? '다른 게임 동시 실행' :
        env.size !== 1 ? '장면 조건 불일치' : Math.min(a.runs,b.runs) < 3 ? '3회 미만' :
        Math.abs(avg) <= noise && Math.abs(p95) <= p95Noise ? '변동 범위 안' :
        (avg > noise && p95 < -p95Noise || avg < -noise && p95 > p95Noise) ? '지표 불일치' :
        avg > noise || p95 > p95Noise ? '증가' : '감소';
      results.push({ name, base, active, scene:a.scene, role:a.role, avg, noise, p95, p95Noise,
        fps:round(a.fps - b.fps), stalls:round(a.stalls - b.stalls),
        ram:a.ram == null || b.ram == null ? null : round(a.ram-b.ram), reason });
    }
  }
  return results.sort((a,b) => Number(b.reason === '증가') - Number(a.reason === '증가') || b.avg - a.avg);
}
