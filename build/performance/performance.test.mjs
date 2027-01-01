import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, mkdir, readFile, writeFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {frameStats, decode, compare, handlerName, soakChanges} from './stats.mjs';
import {scopes, traffic, captureNames} from './engine.mjs';
import {csvValue, report} from './report.mjs';
import {omitPbos, inventory} from './mods.mjs';

function trial() {
  const start = [2027,1,1,0,0,0,0], end = [2027,1,1,0,0,2,0];
  const state=[1,0,1,[1,0,0,1],4,8,7,0];
  return {ok:true, name:'idle#1',checks:[],errors:[],logs:['client','server'].flatMap(role=>[
    {label:'sample', value:[role,'Stratis',start,end,2,state,state,role==='server'?[]:[[1,2,3],0,'internal',[1280,720]],
      [[0,0,50,45,[1,0,0,1],role==='server'?[[5,2500,0]]:[]]],[[10,[100,8000,300,0,[]]]],100,['Arma','Arma3',222,154258]]},
    {label:'frames',value:[role,0,Array(60).fill(20000)]},
    {label:'frames',value:[role,60,Array(40).fill(20000)]},
  ])};
}
async function scratch(t) {
  const dir=await mkdtemp(join(tmpdir(),'arma-cost-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}

test('프레임 시간의 백분위수와 끊김 경계를 구분한다',()=>{
  const dt=[...Array(95).fill(10000),33000,50000,51000,100000,101000];
  const r=frameStats(dt,1.285);
  assert.equal(r.p95,10);
  assert.equal(r.p99,100);
  assert.equal(r.over33,4);
  assert.equal(r.over50,3);
  assert.equal(r.over100,1);
  assert.throws(()=>frameStats(dt,3));
  assert.throws(()=>frameStats([0,1000],0.001));
});

test('양쪽 프레임과 측정 구간 안에 있는 자원 표본만 합친다',()=>{
  const at=Date.UTC(2027,0,1);
  const [c,s]=decode(trial(),'base',[{role:'client',from:at-10,at:at+10,cpu:98},
    {role:'client',from:at+30,at:at+1000,cpu:1.8,ram:500,gpu:20,vram:40}]);
  assert.equal(c.row.cpu,1.8);
  assert.equal(s.row.cpu,null);
  assert.equal(s.row.bandwidth,2500);
  assert.equal(c.row.stalls,0);
  assert.equal(s.functions[0].msPerSecond,4);
  assert.equal(c.row.handlers,15);
  assert.equal(c.frames.length,100);
});

test('측정에 실패하거나 서버 기록이 누락되면 양쪽 표본을 뺀다',()=>{
  for (const fail of [
    t=>t.logs.pop(),t=>t.logs.shift(),t=>t.logs[1].value[1]=1,t=>t.logs[3].value[2][5]=25,
    t=>t.errors.push('RPT'),t=>t.checks.push({ok:false}),t=>t.ok=false,
  ]) { const t=trial(); fail(t); assert.throws(()=>decode(t,'broken')); }
});

test('측정 구간에 다른 게임이 뜨면 실행 수를 남기고 애드온 부하 증감을 판정하지 않는다',()=>{
  const at=Date.UTC(2027,0,1);
  const [c,s]=decode(trial(),'base',[
    {role:'client',from:at-2000,at:at-100,otherClients:3},
    {role:'client',from:at,at:at+1000,otherClients:1},
    {role:'client',from:at+1000,at:at+2000,otherClients:0},
  ]);
  assert.equal(c.row.otherClients,1);
  assert.equal(s.row.otherClients,null);
  const rows=[c.row,s.row].flatMap(row=>[row,{...row,variant:'full',otherClients:0}]);
  const result=compare(rows,[{name:'extra',base:'base',active:'full'}]);
  assert.deepEqual(result.map(r=>r.reason),['다른 게임 동시 실행','다른 게임 동시 실행']);
});

test('오차 안의 차이와 구성 차이를 별개로 판정한다',()=>{
  const input=[{name:'extra',base:'base',active:'full'}];
  const base=decode(trial(),'base')[0].row;
  const rows=[0,1,2].flatMap(i=>[{...base,avg:20+i},{...base,variant:'full',avg:21+i}]);
  assert.equal(compare(rows.slice(0,4),input)[0].reason,'3회 미만');
  assert.equal(compare(rows,input)[0].reason,'변동 범위 안');
  for (const r of rows) if (r.variant==='full') r.avg+=4;
  assert.equal(compare(rows,input)[0].reason,'증가');
  rows[1].world='Altis';
  assert.equal(compare(rows,input)[0].reason,'장면 조건 불일치');
});

test('중첩된 엔진 구간과 별개 스레드를 구분한다',()=>{
  const r=scopes('Thread: A\nsim; 1; 4; "a"\nsim; 2; 1; "b"\nsim; 6; 1; ""\nThread: B\nsim; 1; 2; ""\nbroken; bad; 7; x');
  assert.deepEqual(r.map(x=>[x.track,x.calls,x.ms]),[['A',3,5],['B',1,2]]);
});

test('RPT에 기록된 파일과 완성된 함수 호출만 골라낸다',()=>{
  const rpt=['-- Capture Frame saved to file C:\\test\\captureFrame-12.1.log --',
    'captureFrame-12.2.log','-- Capture Frame saved to file captureFrame-12.1.trace --'].join('\n');
  assert.deepEqual(captureNames(rpt),['captureFrame-12.1.log','captureFrame-12.1.trace']);
  const rows=scopes('* Thread Main Thread\n gsEva; 1; 2;"call a_fnc_draw;"\n gsEva; 4; 2;"call b_fnc_draw..."');
  assert.deepEqual(rows.map(x=>[x.name,x.ms]),[['gsEva',4],['call a_fnc_draw',2]]);
});

test('장기 측정은 첫 구간과 비교하고 빈 구간에서 멈춘다',()=>{
  const row = {...decode(trial(),'long')[0].row,kind:'soak',privateMB:250,ram:700};
  const later = {...row,run:2,start:row.end+500,end:row.start+120000,privateMB:275,ram:680,objectsEnd:11};
  const changes=soakChanges([later,row,{...later,role:'server'},{...later,run:4,start:later.end+500}]);
  assert.equal(changes.length,1);
  assert.equal(changes[0].minutes,2);
  assert.equal(changes[0].privateMB,25);
  assert.equal(changes[0].ram,-20);
  assert.equal(changes[0].vram,null);
  assert.equal(changes[0].objects,7);
});

test('네트워크 전송량에서 서버 내부 메시지와 합계 행을 뺀다',()=>{
  const text=['Raw statistics 38.5','__SERVER__(2) | 0 | 0 | 0 | 100 | 80 | 16 | 975 | 195 |',
    'test(123) | 1 | 0.2 | 7150 | 1430 | 10 | 2 | 3200 | 640 |',
    'Total (2) | 1 | 0.2 | 7150 | 1530 | 90 | 18 | 4175 | 835 |',
  ].map(s=>'2027/01/01, 10:00:05   '+s).join('\n');
  const rows=traffic(text);
  assert.equal(rows.length,1);
  assert.equal(rows[0].sentKBs,1.43);
  assert.equal(rows[0].receivedKBs,0.64);
  assert.equal(rows[0].clients,1);
});

test('코드 전체 대신 함수 이름을 보이고 CSV 수식은 차단한다',()=>{
  assert.equal(handlerName([...Buffer.from('call test_fnc_draw; 50')],1),'test_fnc_draw');
  assert.equal(handlerName([],2),'PFH 2');
  assert.equal(csvValue('=HI'),'"\'=HI"');
  assert.equal(csvValue(-5),'-5');
});

test('시험 사본에서만 지정한 PBO와 서명을 뺀다',async t=>{
  const dir=await scratch(t),mod=join(dir,'mod'),addons=join(mod,'addons');
  await mkdir(addons,{recursive:true});
  for(const n of ['a.pbo','a.pbo.tag.bisign','b.pbo','aa.pbo']) await writeFile(join(addons,n),n);
  const play={mods:[mod]};
  await assert.rejects(omitPbos(play,[{mod,files:['absent.pbo']}],dir,true));
  const omit=[{mod,files:['a*']}];
  const [change]=await omitPbos(play,omit,dir,true);
  assert.equal(play.mods[0],mod);
  assert.deepEqual(change.files,['a.pbo','aa.pbo']);
  const before=await inventory(play.mods);
  await omitPbos(play,omit,dir,false);
  assert.deepEqual(await readdir(join(play.mods[0],'addons')),['b.pbo']);
  assert.deepEqual(await inventory([mod]),before);
  await assert.rejects(omitPbos({mods:[mod]},omit,dir,false));
});

test('보고서는 원본 프레임을 모두 내보내고 실패한 회차와 분석용 실행을 비교에서 뺀다',async t=>{
  const root=await scratch(t);
  for (const id of ['base','profile','broken']) {
    const dir=join(root,id);
    await mkdir(dir);
    const s=trial();
    if (id==='broken') s.logs.pop();
    await writeFile(join(dir,'result.json'),JSON.stringify({id,ok:true,tests:[s]}));
    await writeFile(join(dir,'scenes.json'),JSON.stringify({profiling:id==='profile'}));
  }
  const stats=await report(root,[{base:'base',active:'profile'}]);
  assert.equal(stats.rows.length,4);
  assert.equal(stats.comparisons.length,0);
  assert.ok(stats.issues.find(i=>i.variant==='broken'));
  assert.equal((await readFile(join(root,'frames.csv'),'utf8')).trim().split('\n').length,401);
  assert.match(await readFile(join(root,'index.html'),'utf8'),/프레임/);
});

test('진행 보고서는 지정한 구성만 표시하고 양쪽 시험이 끝나기 전에는 비교를 보류한다',async t=>{
  const root=await scratch(t), output=join(root,'report');
  const targets=['base','full'], pairs=[{base:'base',active:'full',name:'extra'}];
  for (const id of [...targets,'older']) {
    const dir=join(root,id);
    await mkdir(dir);
    const s=trial();
    for (const log of s.logs) if (log.label==='sample') log.value[9]=[];
    await writeFile(join(dir,'result.json'),JSON.stringify({id,ok:true,tests:[s]}));
    if (id!=='full') await writeFile(join(dir,'status.json'),JSON.stringify({over:true}));
  }
  const first=await report(root,pairs,output,targets);
  assert.deepEqual(first.pending,['full']);
  assert.deepEqual(first.runs.map(r=>r.variant),['base']);
  assert.ok(!first.issues.some(i=>i.variant==='extra'));
  await writeFile(join(root,'full','status.json'),JSON.stringify({over:true}));
  const both=await report(root,pairs,output,targets);
  assert.deepEqual(both.pending,[]);
  assert.equal(both.comparisons.length,2);
  assert.equal(both.comparisons[0].reason,'3회 미만');
  await writeFile(join(root,'full','inventory.json'),JSON.stringify({changed:true}));
  const mismatch=await report(root,pairs,output,targets);
  assert.equal(mismatch.rows.length,2);
  assert.equal(mismatch.comparisons.length,0);
});
