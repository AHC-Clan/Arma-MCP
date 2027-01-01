// Standalone report. Only numbers and locally generated identifiers are embedded.
export function render(stats, timeline) {
  const payload = JSON.stringify({
    ...stats, timeline,
    rows:stats.rows.map(({ticks,...row})=>row),
    engine:stats.engine.filter(s=>s.ms >= 0.05),
  }).replaceAll('<','\\u003c');
  return '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Arma 3 애드온 성능</title><style>' + css + '</style>' +
    '<main><header><div><small>ARMA 3 &nbsp; PERFORMANCE</small><h1>애드온 성능</h1></div>' +
    '<label>측정 대상 <select id="role"><option value="client">클라이언트</option><option value="server">전용 서버</option></select></label></header>' +
    '<p id="info"></p><nav><a href="#compare">비교</a><a href="#overview">장면별 결과</a><a href="#detail">프레임</a><a href="#pfh">함수</a><a href="#log">검증</a><a href="runs.csv">CSV 저장</a></nav>' +
    '<section id="compare"><h2>구성에 따른 변화</h2><p>대상에서 기준을 뺀 값입니다. 시간이 늘어난 항목을 먼저 표시합니다. 오차는 두 구성의 반복 측정에서 관찰한 최대 편차의 합입니다.</p><div id="deltas"></div></section>' +
    '<section id="overview"><h2>장면별 결과</h2><p>반복별 값의 중앙값입니다. P95는 프레임의 95%가 이 시간 안에 끝났다는 뜻입니다. 끊김은 50ms를 넘은 프레임을 분당 횟수로 환산한 값입니다.</p><div id="groups"></div></section>' +
    '<section id="detail"><h2>초마다 가장 느린 프레임</h2><select aria-label="시험 선택" id="scene"></select><div id="plot"></div><p id="desc"></p><div id="trials"></div></section>' +
    '<section id="trend" hidden><h2>장기 측정 중 변화</h2><p>메모리와 프레임 시간은 첫 구간과의 차이입니다. 개수는 시험 시작부터 해당 구간 끝까지 늘거나 줄어든 수입니다. 값이 늘어난 원인은 별도로 확인해야 합니다.</p><div id="soak"></div><a href="soak.csv">장기 측정 CSV</a></section>' +
    '<section id="pfh"><h2>CBA 반복 실행 비용</h2><p>각 핸들러에 포함된 시간입니다. 명시한 함수 이름이 여러 개인 경우 첫 이름을 표시합니다. 짧은 호출은 시간 해상도에 따라 0으로 보일 수 있습니다.</p><div id="handlers"></div></section>' +
    '<section><h2>엔진 캡처</h2><nav id="profiles"></nav><p>같은 스레드에서 같은 구간이 겹치면 한 번만 셉니다. call 행은 gsEva에 포함됩니다. 두 행을 더하면 같은 시간을 중복 계산합니다. 0.05ms 미만인 행은 CSV에서 볼 수 있습니다.</p><div id="engine"></div></section>' +
    '<section id="log"><h2>검증 기록</h2><div id="issues"></div><div id="runs"></div><p>CPU는 논리 프로세서 전체 기준입니다. GPU는 클라이언트의 가장 바쁜 3D 엔진입니다. RAM은 작업 집합입니다. 빈칸은 수집할 수 없었던 값입니다.</p></section>' +
    '<footer><a href="summary.json">전체 요약</a><a href="comparison.csv">구성 비교</a><a href="groups.csv">장면별 결과</a><a href="frames.csv">프레임 원본</a><a href="hardware.csv">자원 표본</a><a href="handlers.csv">핸들러</a><a href="engine.csv">엔진</a></footer></main>' +
    '<script>(' + app.toString() + ')(' + payload + ')</script></html>';
}
const css = [
  '*{box-sizing:border-box}body{background:#101719;color:#e6efec;font:14px/1.65 system-ui,"Malgun Gothic",sans-serif;margin:0}',
  'main{max-width:1440px;margin:auto;padding:36px 4%}header,nav,footer{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:16px}',
  'nav,footer{justify-content:flex-start;gap:22px}small,a{color:#9ce6bf;text-decoration:none}small{font-weight:700;letter-spacing:.12em}a:hover{text-decoration:underline}',
  'h1{font-size:34px;margin:0;letter-spacing:-.04em}h2{font-size:20px;margin:0 0 10px}p{color:#adbfbe;margin:8px 0 16px}',
  'section{border-top:1px solid #324044;margin:30px 0;padding-top:22px}.scroll{overflow:auto;max-height:450px;border-radius:8px;border:1px solid #314348}',
  'table{border-spacing:0;width:100%;font-variant-numeric:tabular-nums;background:#162225;white-space:nowrap}td,th{padding:9px 13px;text-align:right;border-bottom:1px solid #273539}td:first-child,th:first-child{text-align:left}',
  'th{background:#243336;position:sticky;top:0;color:#b9cfcd;cursor:pointer}tr:hover{background:#243536}select{font:inherit;color:#fff;background:#203035;border:1px solid #435958;border-radius:5px;padding:8px;max-width:100%}',
  '.bad{color:#ffae83}.good{color:#91e5b1}svg{width:100%;height:190px;margin-top:15px;background:#162225;border-radius:7px}#issues p{color:#ffd197}footer{padding-bottom:30px}',
].join('');
function app(data) {
  const $ = id => document.getElementById(id);
  const byRole = item => item.role === $('role').value;
  function text(parent, tag, value) {
    const el=document.createElement(tag);
    el.textContent=value ?? '';
    parent.append(el);
    return el;
  }
  function table(id, rows, labels) {
    const root=$(id);
    root.replaceChildren();
    if (!rows.length) { text(root,'p','표시할 결과가 없습니다.'); return; }
    const wrapper=text(root,'div','');
    wrapper.className='scroll';
    const t=text(wrapper,'table','');
    const head=t.createTHead().insertRow(), body=t.createTBody();
    const fill = () => {
      body.replaceChildren();
      for(const r of rows.slice(0,500)) {
        const tr=body.insertRow();
        for (const k of Object.keys(labels)) {
          const td=text(tr,'td',r[k]);
          if(k==='reason') td.className=r[k]==='증가'?'bad':r[k]==='감소'?'good':'';
        }
      }
    };
    for(const [k,label] of Object.entries(labels)) {
      const th=text(head,'th',label);
      let dir=1;
      th.tabIndex=0;
      th.onclick=()=>{dir*=-1; rows.sort((a,b)=>dir*(typeof a[k]==='number'?a[k]-b[k]:String(a[k]).localeCompare(String(b[k]))));fill()};
      th.onkeydown=e=>{if(e.key==='Enter') th.click()};
    }
    fill();
    if(rows.length>500) text(root,'p','상위 500개만 표시합니다. 전체 결과는 CSV에 있습니다.');
  }
  function plot() {
    const item=data.timeline.filter(byRole)[$('scene').selectedIndex];
    $('plot').replaceChildren();
    if (!item) return;
    const row=data.rows.find(x=>byRole(x)&&x.variant===item.variant&&x.scene===item.scene&&x.run===item.run);
    const max=Math.max(60,...item.peaks);
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const line=(x,y,w,h,color,title)=>{
      const rect=document.createElementNS(svg.namespaceURI,'rect');
      for (const [key,value] of Object.entries({x:x+'%',y:y+'%',width:w+'%',height:h+'%',fill:color})) rect.setAttribute(key,value);
      const tip=document.createElementNS(svg.namespaceURI,'title');
      tip.textContent=title;
      rect.append(tip);
      svg.append(rect);
    };
    item.peaks.forEach((v,i)=>line(100*i/item.peaks.length,100-95*v/max,95/item.peaks.length,95*v/max,v>50?'#ffab79':'#69c999',i+'초  '+v+' ms'));
    line(0,100-95*50/max,100,0.6,'#d39b81','50 ms');
    $('plot').append(svg);
    $('desc').textContent=row.frames+'프레임   |   평균 '+row.fps+' FPS   |   최대 '+row.max+' ms   |   50ms 초과 '+row.over50+'회   |   100ms 초과 '+row.over100+'회';
  }
  const common={variant:'구성',scene:'장면'};
  function draw() {
    const g=data.groups.filter(byRole);
    const rows=data.rows.filter(byRole);
    $('info').textContent='구성 '+data.runs.length+'개  |  유효 구간 '+rows.length+'개  |  '+rows.reduce((a,r)=>a+r.frames,0).toLocaleString()+'프레임' +
      (data.pending.length ? '  |  결과 대기 '+data.pending.length+'개' : '');
    table('deltas',data.comparisons.filter(byRole),{name:'비교',scene:'장면',base:'기준',active:'대상',avg:'평균 ms',noise:'오차 ms',p95:'P95 ms',fps:'FPS',stalls:'끊김',ram:'RAM MiB',reason:'판정'});
    table('groups',g,{...common,runs:'회',fps:'FPS',avg:'평균 ms',p50:'P50',p95:'P95',p99:'P99',worst:'최대 ms',stalls:'끊김',cpu:'CPU %',gpu:'GPU %',ram:'RAM MiB',vram:'VRAM MiB'});
    table('trials',rows,{...common,run:'회차',otherClients:'다른 게임 수',fps:'FPS',avg:'평균 ms',p95:'P95',p99:'P99',over33:'>33 ms',over50:'>50 ms',over100:'>100 ms',units:'인원',objectsEnd:'객체',scriptsEnd:'스크립트',handlersEnd:'핸들러',shots:'발사',privateMB:'전용 메모리 MiB',counterSamples:'자원 표본',...($('role').value==='server'?{ping:'핑 ms',desync:'비동기화',sentKBs:'송신 KB/s',receivedKBs:'수신 KB/s'}:{})});
    const soak=data.soak.filter(byRole);
    $('trend').hidden=!soak.length;
    table('soak',soak,{...common,run:'구간',minutes:'경과 분',privateMB:'전용 메모리 MiB',ram:'RAM MiB',vram:'VRAM MiB',avg:'평균 ms',p95:'P95 ms',objects:'객체',scripts:'스크립트',handlers:'핸들러'});
    table('handlers',data.functions.filter(byRole),{name:'첫 함수 또는 번호',variant:'구성',scene:'장면',handle:'번호',calls:'호출',hz:'초당 호출',meanUs:'평균 µs',maxMs:'최대 ms',msPerFrame:'프레임당 ms',msPerSecond:'초당 ms'});
    table('engine',data.engine.filter(byRole).sort((a,b)=>b.ms-a.ms),{name:'구간',variant:'구성',track:'스레드',calls:'횟수',ms:'합계 ms',maxMs:'최대 ms',file:'파일'});
    $('scene').replaceChildren();
    for (const row of rows) text($('scene'),'option',[row.variant,row.scene,row.run+'회차'].join('  '));
    plot();
  }
  for (const r of data.runs) if (r.profile) text($('profiles'),'a',r.variant+' 엔진 상세 보고서').href=r.profile;
  for (const i of data.issues) text($('issues'),'p',[i.variant,i.test,i.issue].filter(Boolean).join('  '));
  if (data.pending.length) text($('issues'),'p','결과 대기 중인 구성은 ' + data.pending.join(', ') + '입니다.');
  table('runs',data.runs.map(r=>({...r,status:r.ok?'완료':'일부 실패',type:r.profiling?'분석용':'일반'})),{variant:'구성',id:'시험 번호',type:'종류',status:'상태',knownErrors:'시작 전 오류 종류',conflicts:'중복 선언 수 (클라이언트, 서버)',skipped:'건너뜀'});
  $('role').onchange=draw;
  $('scene').onchange=plot;
  draw();
}
