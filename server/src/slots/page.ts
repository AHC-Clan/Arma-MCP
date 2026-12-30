// page.ts: 시험 현황 화면. 파일 하나로 열리는 HTML 이다.
//
// 데몬의 웹 서버는 /slots 에 살아 있는 화면으로 내놓고, CLI(slot page)는 그 순간의 모습을 파일로 쓴다.
// 이름과 제목은 여러 세션이 적은 글이라 늘 글자로만 넣는다(esc).

import type { SlotsView } from './describe.js';

const STYLE = `
:root{color-scheme:light dark;--bg:light-dark(#fff,#0e1116);--ink:light-dark(#111418,#f1f3f5);--mute:light-dark(#5a626c,#a3acb6);--line:light-dark(#d9dde2,#2b323b);--soft:light-dark(#f3f4f6,#171c23);--blue:light-dark(#0a5cff,#5b8dff);--amber:light-dark(#e09a00,#ffc233);--red:light-dark(#d81f18,#ff6b61)}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 Pretendard,"Noto Sans KR","Malgun Gothic",system-ui,sans-serif;word-break:keep-all;overflow-wrap:anywhere}
main{max-width:860px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:24px;line-height:1.25;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}
small,.mute{color:var(--mute);font-size:14px}
.gauges{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:24px;margin-top:20px}
.gauges b{display:block;font-size:20px;line-height:1.3}
.bar{height:8px;border-radius:4px;background:var(--soft);margin-top:8px;overflow:hidden;display:flex}
.bar i{background:var(--blue)}.bar i+i{background:var(--amber)}
ul{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
li{display:grid;grid-template-columns:32px minmax(0,1fr) auto;gap:2px 12px;padding:12px 0;border-bottom:1px solid var(--line);align-items:center}
.dot{width:14px;height:14px;border-radius:50%;background:var(--blue);justify-self:center}.idle .dot{background:var(--amber)}.soon .dot{background:none;border:3px solid var(--blue)}
.no{font-weight:700;text-align:center}.t{font-weight:700}.when{font-weight:700;white-space:nowrap}
.why{grid-column:2/4;color:var(--mute);font-size:14.5px}
.track{grid-column:2/4;height:4px;border-radius:2px;background:var(--soft);overflow:hidden;margin-top:4px}.track i{display:block;height:100%;background:var(--blue)}.idle .track i{background:var(--amber)}
.note{margin-top:16px;padding:12px 14px;background:var(--soft);border-radius:8px}
.lost{color:var(--red)}
@media(max-width:560px){.gauges{grid-template-columns:minmax(0,1fr);gap:14px}}
`;

const SCRIPT = `
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pct=(a,b)=>b>0?Math.max(0,Math.min(100,a/b*100)):0;
const P={urgent:'급함',high:'높음',low:'낮음'};
function gauge(name,m,unit){if(!m)return'<div><small>'+name+'</small><b>알 수 없음</b></div>';
 const g=pct(m.gamesGB,m.totalGB),r=pct(m.usedGB,m.totalGB)-g;
 return'<div><small>'+name+'</small><b>'+m.usedGB+' / '+m.totalGB+' GB</b><div class="bar" title="파랑은 게임, 노랑은 그 밖"><i style="width:'+g+'%"></i><i style="width:'+Math.max(0,r)+'%"></i></div></div>'}
function running(r){const idle=r.asked||r.idleMin>=3;const over=r.leftMin<0;
 const when=r.state==='granted'?'곧 띄움':r.state==='starting'?'띄우는 중':r.state==='closing'?'끄는 중':r.asked||(over&&r.closesInMin!==undefined)?'곧 끔':over?-r.leftMin+'분 지남':r.leftMin+'분 남음';
 const bits=[r.who,r.games,r.minutes+'분 가운데 '+r.elapsedMin+'분'];
 if(r.editing)bits.push('켠 채 고치는 중');else if(r.idleMin>=3)bits.push(r.idleMin+'분째 아무것도 안 시킴');
 return'<li class="'+(idle&&!r.editing?'idle':r.state==='granted'||r.state==='starting'?'soon':'')+'"><span class="dot"></span><span class="t">'+esc(r.title)+'</span><span class="when">'+when+'</span><span class="why">'+esc(bits.join(', '))+'</span>'+(r.state==='running'?'<span class="track"><i style="width:'+pct(r.elapsedMin,r.minutes)+'%"></i></span>':'')+'</li>'}
function waiting(w){const when=w.startsInMin===null?'모름':w.startsInMin<=1?'곧':'약 '+w.startsInMin+'분 뒤';
 const bits=[w.who,w.games,w.minutes+'분'];if(P[w.priority])bits.push(P[w.priority]);if(w.blocking)bits.push('다른 일이 기다림');if(w.exclusive)bits.push('혼자 돎');
 return'<li><span class="no">'+w.rank+'</span><span class="t">'+esc(w.title)+'</span><span class="when">'+when+'</span><span class="why">'+esc(bits.join(', '))+'<br>'+esc(w.why)+'</span></li>'}
function draw(v){const c=v.computer,n=v.running.length,o={person:'사람이 하는 게임',test:'자리 없이 뜬 시험 게임',server:'그 밖의 서버'};
 const others=Object.keys(o).map(k=>[o[k],v.others.filter(x=>x.kind===k).length]).filter(x=>x[1]).map(x=>x[0]+' '+x[1]+'개').join(', ');
 document.getElementById('head').textContent=n?'시험 '+n+'개가 돌고 '+v.waiting.length+'개가 기다린다':v.waiting.length?v.waiting.length+'개가 기다린다':'도는 시험이 없다';
 document.getElementById('at').textContent=new Date(v.at).toLocaleString('ko-KR',{dateStyle:'medium',timeStyle:'short'})+' 기준';
 document.getElementById('gauges').innerHTML=gauge('그래픽 메모리',c&&c.vram)+gauge('램',c&&c.ram)+'<div><small>CPU</small><b>'+(c?c.cpuPercent+'%':'알 수 없음')+'</b><div class="bar"><i></i><i style="width:'+(c?c.cpuPercent:0)+'%"></i></div></div>';
 let h='';if(n)h+='<h2>도는 시험</h2><ul>'+v.running.map(running).join('')+'</ul>';
 if(v.waiting.length)h+='<h2>기다리는 시험</h2><ul>'+v.waiting.map(waiting).join('')+'</ul>';
 if(v.hold)h+='<p class="note">'+esc(v.hold.who)+' 이 모든 시험을 멈춰 두었다'+(v.hold.reason?': '+esc(v.hold.reason):'')+'. 새 게임이 뜨지 않는다.</p>';
 if(v.quiet)h+='<p class="note">'+esc(v.quiet.who)+' 의 입력 시험으로 '+v.quiet.leftMin+'분 동안 새 게임을 미룬다.</p>';
 if(others)h+='<p class="note">그 밖에 떠 있는 것: '+esc(others)+'</p>';
 if(v.recent.length)h+='<h2>방금 끝난 시험</h2><ul>'+v.recent.map(r=>'<li><span></span><span>'+esc(r.title)+'</span><small>'+r.agoMin+'분 전</small><span class="why">'+esc(r.who)+', '+r.ranMin+'분 돎, '+esc(r.end)+'</span></li>').join('')+'</ul>';
 document.getElementById('list').innerHTML=h}
`;

/** view 를 담은 화면. live 면 3초마다 새로 읽는다. */
export function slotsPage(view: SlotsView, live: boolean): string {
  const data = JSON.stringify(view).replace(/</g, '\\u003c');
  const poll = live
    ? `setInterval(async()=>{const l=document.getElementById('lost');try{const r=await fetch('/slots.json',{cache:'no-store'});if(!r.ok)throw 0;draw(await r.json());l.textContent=''}catch{l.textContent='새 값을 못 읽고 있다. Arma-MCP 가 다시 뜨면 이어진다.'}},3000);`
    : '';
  return (
    `<!DOCTYPE html>\n<html lang="ko"><head><meta charset="utf-8"><title>시험 게임 현황</title>` +
    `<meta name="claude:search" content="여러 세션이 함께 쓰는 Arma 3 시험 게임의 현황. 도는 시험과 남은 시간, 기다리는 시험의 차례와 까닭, 그래픽 메모리와 램을 보인다.">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><style>${STYLE}</style></head><body><main>` +
    `<h1 id="head"></h1><small id="at"></small> <small id="lost" class="lost"></small>` +
    `<div class="gauges" id="gauges"></div><div id="list"></div></main>` +
    `<script>{${SCRIPT}draw(${data});${poll}}</script></body></html>\n`
  );
}
