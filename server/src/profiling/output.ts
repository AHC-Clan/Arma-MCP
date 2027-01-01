import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ProfileData } from './inspect.js';

export async function profileFolder(out?: string) {
  if (!out) return mkdtemp(path.join(tmpdir(), 'arma-profile-'));
  if (!path.isAbsolute(out)) throw Error('out에 새 폴더의 절대 경로를 지정하세요.');
  await mkdir(path.dirname(out), { recursive: true });
  await mkdir(out);
  return out;
}

function csvValue(v: unknown) {
  if (v == null) return '';
  if (typeof v === 'number') return String(v);
  const s = String(v);
  return '"' + (/^\s*[-+=@]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"';
}

export async function writeProfile(folder: string, data: ProfileData, filter = '') {
  const write = (file: string, content: string) => writeFile(path.join(folder, file), content, { flag: 'wx' });
  const csv = (file: string, keys: string[], rows: Record<string, unknown>[]) =>
    write(
      file,
      '\uFEFF' + keys.join(',') + '\r\n' + rows.map((r) => keys.map((k) => csvValue(r[k])).join(',')).join('\r\n'),
    );
  const { roles } = data;
  await write('profile.json', JSON.stringify(data, null, 2));
  await csv(
    'frames.csv',
    ['role', 'file', 'world', 'mission', 'format', 'root', 'frameMs', 'events', 'pairDeltaMs'],
    roles.flatMap((r) => r.frames.map((f) => ({ role: r.role, ...f }))),
  );
  await csv(
    'scopes.csv',
    ['role', 'file', 'thread', 'kind', 'name', 'calls', 'ms', 'longestMs'],
    roles.flatMap((r) => r.frames.flatMap((f) => f.scopes.map((s) => ({ role: r.role, file: f.file, ...s })))),
  );
  await csv(
    'scripts.csv',
    ['role', 'fn', 'file', 'running', 'line'],
    roles.flatMap((r) => (r.state?.scripts ?? []).map((s) => ({ role: r.role, ...s }))),
  );
  await csv(
    'assets.csv',
    ['role', 'scope', 'path', 'events', 'matchedPath', 'modelOrTextureId', 'textureCount'],
    roles.flatMap((r) => r.observations.map((a) => ({ role: r.role, ...a }))),
  );
  await csv(
    'candidates.csv',
    ['role', 'id', 'path', 'bytes', 'saved1024'],
    roles.flatMap((r) => r.candidates.map((a) => ({ role: r.role, ...a }))),
  );
  const payload = JSON.stringify({ roles, warnings: data.warnings, filter }).replaceAll('<', '\\u003c');
  await write(
    'index.html',
    '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Arma 3 엔진 프로파일</title><script type="application/json" id="data">' +
      payload +
      '</script>' +
      profilePage,
  );
  return {
    ok: roles.some((r) => r.frames.length || r.state),
    complete: !data.warnings.length,
    report: path.join(folder, 'index.html'),
    json: path.join(folder, 'profile.json'),
    warnings: data.warnings,
    results: roles.map((r) => ({
      role: r.role,
      state: r.state ? { ...r.state, scripts: undefined, assets: undefined } : undefined,
      missions: [...new Set(r.frames.map((f) => [f.mission, f.world].filter(Boolean).join(' ')).filter(Boolean))],
      frames: r.frames.length,
      verifiedPairs: r.frames.filter((f) => f.pairDeltaMs != null).length,
      timesMs: r.frames.slice(0, 20).map((f) => f.frameMs),
      engine: r.summary.filter((s) => s.kind === 'engine').slice(0, 8),
      functions: r.summary
        .filter((s) => s.kind !== 'engine' && s.name.toLowerCase().includes(filter.toLowerCase()))
        .slice(0, 12),
      assetPaths: new Set(r.observations.map((a) => a.path)).size,
      matchedPaths: new Set(r.observations.map((a) => a.matchedPath).filter(Boolean)).size,
      candidateTextures: r.candidates.length,
      estimatedTextureBytes: r.estimatedBytes,
    })),
  };
}

const profilePage = String.raw`<style>
*{box-sizing:border-box}body{background:#10191c;color:#eaf1f2;margin:0;font:14px/1.62 system-ui,"Malgun Gothic",sans-serif}
main{max-width:1360px;margin:auto;padding:34px 4% 80px}header,nav,.controls{display:flex;gap:12px 20px;align-items:center;flex-wrap:wrap}
header{justify-content:space-between}h1,h2,p{margin:0}h1{letter-spacing:-.04em;font-size:29px}h2{font-size:19px}
section{margin:24px 0;padding-top:20px;border-top:1px solid #334549}p{color:#acc2c5;margin:6px 0 12px;overflow-wrap:anywhere}
small,a,b{color:#8ee7be}a{text-decoration:none}a:hover{text-decoration:underline}#warn{color:#ffb78a}
select,input,button{border:1px solid #456067;color:inherit;background:#1a2b30;font:inherit;padding:6px 10px;border-radius:6px;max-width:100%}
.scroller{overflow:auto;max-height:400px;border-radius:6px;margin-top:12px}table{width:100%;white-space:nowrap;font-variant-numeric:tabular-nums;border-spacing:0}
td,th{padding:7px 11px;text-align:right;border-bottom:1px solid #2c3f44}td:first-child,th:first-child{text-align:left}
th{position:sticky;top:0;background:#24383e;cursor:pointer;color:#ccdfdf}td{background:#17262a}tr:hover td{background:#21353a}
#timeline{display:flex;align-items:end;height:155px;gap:3px;overflow-x:auto;background:#122024;padding:8px}
#timeline button{border:0;flex:1;min-width:12px;border-radius:3px;background:#76caaa;cursor:pointer;padding:0}
#timeline button[data-slow=true]{background:#dd9e65}#timeline button:hover{background:white}#timeline button[aria-pressed=true]{outline:2px solid white}
#headline{font-size:17px;color:#b2eed8}#frame{min-width:0}input{width:245px}#focus{color:#c8e2e5}
</style><main><header><div><small>ARMA 3 &nbsp; ENGINE PROFILE</small><h1>엔진 프로파일</h1></div>
<select id="role" aria-label="측정 대상"></select></header><p id="headline"></p><p id="warn"></p>
<nav><a href="profile.json">전체 JSON</a><a href="frames.csv">프레임 CSV</a><a href="scopes.csv">구간 CSV</a><a href="scripts.csv">실행 중인 SQF</a><a href="assets.csv">관찰 경로</a><a href="candidates.csv">텍스처 후보</a></nav>
<section id="frameSection"><h2>캡처한 프레임</h2><p>막대 하나가 캡처 한 장입니다. 주황색은 50ms를 넘은 프레임입니다. 선택한 프레임만 아래 표에 표시할 수 있습니다.</p>
<div id="timeline"></div><p id="focus"></p><div class="controls"><select id="frame" aria-label="프레임 선택"></select><input type="search" id="query" placeholder="함수 이름 또는 엔진 구간 검색" aria-label="검색"></div>
<p>표는 해당 구간을 관찰한 프레임에서의 중앙값과 최댓값입니다. 같은 스레드에서 같은 이름의 구간이 겹치면 한 번만 셉니다. 부모 구간과 자식 구간은 서로 겹치므로 더하지 마세요.</p>
<h2>이름이 기록된 함수</h2><p>직접 호출은 gsEva, 예약 실행은 scrVM에서 이름을 확인했습니다. 시간에는 그 함수가 호출한 다른 작업도 포함됩니다.</p><div id="functions"></div>
<h2>엔진 구간</h2><div id="engine"></div></section>
<section id="sample"><h2>미션 상태</h2><p id="snapshot"></p><p>아래 목록은 조회 시점에 등록된 SQF입니다. 각 스크립트의 실행 시간은 이 목록에 없습니다.</p><div id="scripts"></div></section>
<section><h2>엔진 기록에서 확인한 경로</h2><p>object는 주변 객체에서 읽은 모델과 선택 영역의 경로입니다. 나머지는 프레임에 기록된 경로입니다. 파일 접근만으로 화면 표시나 메모리 상주를 확인할 수 없습니다.</p><div id="assets"></div>
<h2>애드온 분석 파일과 연결한 텍스처</h2><p id="note"></p><div id="candidate"></div></section></main>
<script>
const el=id=>document.getElementById(id),data=JSON.parse(el('data').textContent);
const current=()=>data.roles[el('role').selectedIndex];
function append(parent,tag,s){const e=document.createElement(tag);e.textContent=s??'';parent.append(e);return e}
function table(id,rows,cols){
 const root=el(id);root.replaceChildren();if(!rows.length){append(root,'p','표시할 결과가 없습니다.');return}
 const wrap=append(root,'div');wrap.className='scroller';const t=append(wrap,'table'),h=t.createTHead().insertRow(),b=t.createTBody();
 const fill=()=>{b.replaceChildren();for(const row of rows.slice(0,500)){const tr=b.insertRow();for(const key of Object.keys(cols)){append(tr,'td',row[key])}}};
 for(const [k,v] of Object.entries(cols)){const th=append(h,'th',v);let dir=1;th.tabIndex=0;
 th.onclick=()=>{dir*=-1;rows.sort((a,b)=>dir*(typeof a[k]==='number'?a[k]-b[k]:String(a[k]).localeCompare(String(b[k]))));fill()};
 th.onkeydown=e=>{if(e.key==='Enter')th.click()}}
 fill();if(rows.length>500)append(root,'p','처음 500행을 표시합니다. 전체 결과는 CSV에 있습니다.');
}
const labels={name:'이름',thread:'스레드',type:'유형',seen:'관찰 프레임',calls:'호출 수',medianMs:'중앙값 ms',peakMs:'최대 ms'};
function scopes(){
 const r=current(), f=r.frames[el('frame').selectedIndex-1],q=el('query').value.toLowerCase();
 const rows=(f?f.scopes.map(s=>({...s,seen:1,medianMs:s.ms,peakMs:s.ms})):r.summary)
 .filter(s=>s.name.toLowerCase().includes(q)).map(s=>({...s,type:({call:'직접 호출',scheduled:'예약 실행',engine:'엔진'})[s.kind]}));
 table('functions',rows.filter(s=>s.kind!=='engine'),labels);
 table('engine',rows.filter(s=>s.kind==='engine'),labels);
 el('focus').textContent=f?[f.mission,f.world,f.file,(f.frameMs??'미확인')+' ms'].filter(Boolean).join('  |  '):'막대 순서는 파일 이름을 따릅니다. 캡처하지 않은 프레임은 표시되지 않습니다.';
 [...el('timeline').children].forEach((b,i)=>b.setAttribute('aria-pressed',String(i===el('frame').selectedIndex-1)));
}
function draw(){
 const r=current(),s=r.state;el('headline').textContent='프레임 '+r.frames.length+'개  |  두 형식 대조 '+r.frames.filter(f=>f.pairDeltaMs!=null).length+'개  |  경로 기록 '+r.observations.length+'건';
 const names=[...new Set(r.frames.map(f=>[f.mission,f.world].filter(Boolean).join(' ')).filter(Boolean))];
 if(names.length)el('headline').textContent=names.join(', ')+'  |  '+el('headline').textContent;
 el('frameSection').hidden=!r.frames.length;el('timeline').replaceChildren();el('frame').replaceChildren();append(el('frame'),'option','전체 캡처');
 const max=Math.max(1,...r.frames.map(f=>f.frameMs??0));
 r.frames.forEach((f,i)=>{const title=(i+1)+'번  '+(f.frameMs??'미확인')+' ms';append(el('frame'),'option',title);
 const b=append(el('timeline'),'button');b.title=title;b.setAttribute('aria-label',title);b.style.height=Math.max(2,100*f.frameMs/max)+'%';b.dataset.slow=f.frameMs>50;b.onclick=()=>{el('frame').selectedIndex=i+1;scopes()}});
 scopes();el('sample').hidden=!s;
 if(s){el('snapshot').textContent=s.world+'  |  빌드 '+s.build+'  |  '+s.fps+' FPS  |  diag_fpsMin '+s.fpsMin+'  |  SQF '+s.sqfCount+'개  |  주변 '+s.nearby+'개 중 '+s.scanned+'개 확인';
 table('scripts',s.scripts.map(x=>({...x,status:x.running?'실행 중':'대기'})),{fn:'함수',file:'파일',line:'줄',status:'상태'})}
 table('assets',[...r.observations],{path:'관찰한 경로',scope:'구간',events:'횟수',matchedPath:'연결한 경로',textureCount:'관련 텍스처'});
 el('note').textContent='텍스처 '+r.candidates.length+'개  |  '+(r.estimatedBytes/1048576).toFixed(3)+' MiB 추정. 분석 파일의 경로를 기준으로 중복을 뺐습니다. 캡처 당시와 빌드가 다를 수 있습니다.';
 table('candidate',[...r.candidates],{path:'가상 경로',bytes:'추정 바이트',saved1024:'1024 상한 절감 바이트'});
}
for(const r of data.roles)append(el('role'),'option',({client:'클라이언트',server:'전용 서버',capture:'캡처 파일'})[r.role]??r.role);
el('warn').textContent=data.warnings.join(' ');el('query').value=data.filter;el('role').onchange=draw;el('frame').onchange=scopes;el('query').oninput=scopes;draw();
</script></html>`;
