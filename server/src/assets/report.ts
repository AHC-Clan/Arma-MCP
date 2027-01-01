import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Audit } from './analyze.js';

function cell(value: unknown) {
  if (value == null) return '';
  if (typeof value === 'number') return String(value);
  const raw = String(value);
  return '"' + (/^\s*[-+=@]/.test(raw) ? "'" : '') + raw.replaceAll('"', '""') + '"';
}

export async function writeReport(r: Audit, out: string) {
  const write = (name: string, text: string) => writeFile(path.join(out, name), text, { flag: 'wx' });
  const csv = (name: string, header: string, rows: unknown[][]) =>
    write(name + '.csv', '\uFEFF' + header + '\r\n' + rows.map((row) => row.map(cell).join(',')).join('\r\n'));
  const file = (id: number) => r.files[id]!;
  await write('audit.json', JSON.stringify(r, null, 2));
  await csv(
    'files',
    'id,package,path,virtualPath,extension,storedBytes,logicalBytes,width,height,issue',
    r.files.map((a) => [
      a.id,
      a.group,
      a.name,
      a.virtual,
      a.ext,
      a.stored,
      a.length,
      a.texture?.width ?? a.image?.width,
      a.texture?.height ?? a.image?.height,
      a.issue,
    ]),
  );
  await csv(
    'textures',
    'id,package,path,virtualPath,format,usage,width,height,layers,mips,storedBytes,topBytes,textureBytes,saved2048,saved1024,saved512,saved256,directRefs,models,duplicateOf,sha256,issue',
    r.files
      .filter((a) => ['paa', 'pac', 'dds'].includes(a.ext))
      .sort((a, b) => (b.texture?.bytes ?? 0) - (a.texture?.bytes ?? 0))
      .map((a) => {
        const t = a.texture;
        return [
          a.id,
          a.group,
          a.name,
          a.virtual,
          t?.format,
          a.usage,
          t?.width,
          t?.height,
          t?.layers,
          t?.levels.length,
          a.stored,
          t?.topBytes,
          t?.bytes,
          ...r.scenarios.map((s) => a.scenarios?.[s.limit]?.saved),
          a.referencedBy?.length ?? 0,
          a.models?.length ?? 0,
          a.duplicateOf,
          a.sha256,
          a.issue,
        ];
      }),
  );
  await csv(
    'models',
    'id,package,path,format,version,storedBytes,localTextureCount,localTextureBytes,issue',
    r.rankings.models.map((id) => {
      const a = file(id);
      return [
        id,
        a.group,
        a.name,
        a.model,
        a.version,
        a.stored,
        a.textureIds?.length,
        a.localTextureBytes,
        a.issue,
      ];
    }),
  );
  await csv(
    'references',
    'sourceId,sourcePath,path,status,targetId',
    r.edges.map((e) => [e.from, file(e.from).virtual, e.path, e.status, e.to]),
  );
  await csv(
    'packages',
    'package,prefix,files,diskBytes,overhead,models,textures,textureBytes,saved2048,saved1024,saved512,saved256',
    r.packages.map((p) => [
      p.name,
      p.prefix,
      p.entries,
      p.diskBytes,
      p.overhead,
      p.models,
      p.textures,
      p.textureBytes,
      ...r.scenarios.map((s) => p.savings[s.limit]),
    ]),
  );
  await csv(
    'mips',
    'textureId,path,level,width,height,storedBytes,textureBytes,lzo',
    r.rankings.memory.flatMap((id) =>
      file(id).texture!.levels.map((m, n) => [
        id,
        file(id).virtual,
        n,
        m.width,
        m.height,
        m.storedBytes,
        m.bytes,
        m.lzo,
      ]),
    ),
  );
  await write('index.html', auditHtml(r));
}

// Standalone HTML. Data is JSON, never executable markup.
function auditHtml(r: Audit) {
  const data = { ...r, edges: undefined, files: r.files.map(({ sha256, ...a }) => a) };
  return (
    '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Arma 3 애드온 파일 분석</title><script type="application/json" id="data">' +
    JSON.stringify(data).replaceAll('<', '\\u003c') +
    '</script>' +
    auditPage
  );
}

const auditPage = String.raw`<style>
*{box-sizing:border-box}body{margin:0;background:#10191c;color:#e8f1f2;font:14px/1.62 system-ui,"Malgun Gothic",sans-serif}
main{max-width:1480px;margin:auto;padding:36px 4% 80px}h1,h2,p{margin:0}h1{font-size:32px;letter-spacing:-.05em}h2{font-size:20px;margin-bottom:6px}
section{margin-top:32px;border-top:1px solid #334449;padding-top:23px}p,small{color:#a9bfc3;overflow-wrap:anywhere}
nav,.filters{display:flex;flex-wrap:wrap;gap:12px 20px;margin-top:16px;align-items:center}a,header small,strong{color:#8ee7be}
nav a{text-decoration:none}nav a:hover{text-decoration:underline}select,input,button{max-width:100%;padding:8px 12px;color:inherit;background:#1a2a2f;border:1px solid #496067;border-radius:6px;font:inherit}
button,select,input[type=checkbox],th{cursor:pointer}button:hover,button:focus{border-color:#8ee7be}
.metrics,.split{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));gap:12px;margin:20px 0}
.split{grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:24px}
.metrics div{background:#1a292d;padding:16px;border-radius:8px;min-width:0}.metrics b{display:block;font-size:24px;font-weight:620;color:#f9fffd}
.grid{max-height:490px;overflow:auto;border:1px solid #34484d;border-radius:8px;margin:12px 0;min-width:0}
table{width:100%;border-spacing:0;font-variant-numeric:tabular-nums;white-space:nowrap;background:#142125}
th,td{padding:9px 12px;text-align:right;border-bottom:1px solid #28383d}th:first-child,td:first-child{text-align:left}
th{position:sticky;top:0;background:#24353a;font-weight:600;color:#c0d4d5}tr:hover{background:#25383d}
td button{border:0;padding:0;background:none;color:#9ceac9;text-align:left}
.bar{height:7px;border-radius:4px;background:#26383e;overflow:hidden;margin:6px 0 12px}.bar div{background:#7cd5af;height:100%}
.amount{display:flex;justify-content:space-between;gap:12px;overflow-wrap:anywhere}.amount b{white-space:nowrap}
#change{background:#17332f;border-left:3px solid #82d6b1;padding:12px 14px;margin-top:16px;color:#cbffe7}
#warning{color:#ffbc8a}details{margin:16px 0}summary{cursor:pointer}dialog{max-width:min(850px,94vw);width:100%;background:#142125;color:inherit;max-height:85vh;border:1px solid #51686e;border-radius:10px;padding:20px}
dialog::backdrop{background:#000a}dialog h2,li{overflow-wrap:anywhere}dialog form{float:right}ul{padding-left:20px}#count{margin:12px 0}
@media(max-width:600px){main{padding-top:22px}.metrics{grid-template-columns:1fr 1fr}.metrics div{padding:10px}.metrics b{font-size:19px}h1{font-size:26px}}
</style><main><header><small>ARMA 3 &nbsp; ASSET AUDIT</small><h1>애드온 파일 분석</h1><p id="title"></p></header>
<nav><a href="#textures">텍스처</a><a href="#packages">구성별 용량</a><a href="#models">모델</a><a href="#duplicates">중복과 누락</a><a href="audit.json">전체 JSON</a><a href="textures.csv">텍스처 CSV</a></nav>
<div class="metrics" id="metrics"></div>
<p>예상 메모리는 경로별로 저장된 밉맵 전체를 같은 압축 형식으로 올린 경우입니다. 실제 VRAM 사용량은 게임 장면과 스트리밍에 따라 다릅니다.</p>
<p id="coverage"></p><p id="warning"></p>
<div class="split"><div><h2>해상도별 예상 메모리</h2><div id="resolution"></div></div><div><h2>용도별 예상 메모리</h2><div id="usage"></div><p>용도는 파일 이름과 폴더에서 추정했습니다.</p></div></div>
<section id="textures"><h2>해상도를 줄이면 얼마나 달라질까</h2><p>긴 변이 상한에 들어올 때까지 두 변을 절반씩 줄이는 계산입니다. 필터로 대상을 좁히면 선택한 파일만 계산합니다. 원본 파일은 그대로 유지됩니다.</p>
<div class="filters"><label>긴 변 상한 <select id="cap"><option>2048</option><option selected>1024</option><option>512</option><option>256</option></select></label>
<input type="search" id="query" placeholder="경로 또는 파일명" aria-label="경로 또는 파일명">
<select id="group" aria-label="구성"><option value="">전체 구성</option></select><select id="type" aria-label="용도"><option value="">전체 용도</option></select>
<label><input type="checkbox" id="affected">줄어드는 파일만</label></div>
<p id="change"></p><p id="count"></p><p>파일 이름을 누르면 밉맵과 참조 경로가 열립니다. 표 머리글을 누르면 정렬됩니다.</p><div id="tex"></div>
<nav><a href="mips.csv">밉맵 CSV</a><a href="references.csv">참조 CSV</a></nav></section>
<section id="originals" hidden><h2>원본 이미지</h2><p>게임용 텍스처와 중복될 수 있어 예상 메모리 합계에서 뺐습니다.</p><div id="images"></div></section>
<section id="packages"><h2>구성별 용량</h2><div id="pack"></div><h2>파일 종류</h2><div id="extensions"></div><h2>텍스처 형식</h2><div id="formats"></div>
<nav><a href="packages.csv">구성 CSV</a><a href="files.csv">파일 전체 CSV</a></nav></section>
<section id="models"><h2>P3D 모델</h2><p>모델과 재질 파일에서 경로를 찾은 내부 텍스처만 셉니다. 여러 모델이 같은 텍스처를 쓸 수 있어 모델별 메모리를 더하면 중복됩니다.</p>
<div id="model"></div><a href="models.csv">모델 CSV</a></section>
<section id="duplicates"><h2>중복과 누락</h2><p id="duplicateInfo"></p><div id="same"></div><p id="refInfo"></p><div id="problems"></div></section>
<dialog id="detail"><form method="dialog"><button>닫기</button></form><div id="content"></div></dialog>
</main><script>
const $=id=>document.getElementById(id),r=JSON.parse($('data').textContent),t=r.totals,files=r.files;
const order=new Intl.Collator('ko',{numeric:true});
const count=n=>n.toLocaleString('ko-KR'), mb=n=>(n/1048576).toLocaleString('ko-KR',{maximumFractionDigits:3})+' MiB';
function add(parent,tag,value){const el=document.createElement(tag);el.textContent=value??'';parent.append(el);return el}
const usage=u=>({normal:'노멀맵',ui:'화면과 아이콘',unknown:'분류 안 됨',co:'색상 (co)',ca:'색상과 알파 (ca)'})[u]??u;
function table(root,rows,cols,click){
 root.replaceChildren();if(!rows.length){add(root,'p','해당 항목이 없습니다.');return}
 const box=add(root,'div');box.className='grid';const tab=add(box,'table'),head=tab.createTHead().insertRow(),body=tab.createTBody();
 const draw=()=>{body.replaceChildren();for(const row of rows){const tr=body.insertRow();for(const [i,[label,key,fmt]] of cols.entries()){
 const td=tr.insertCell(),value=row[key],text=value==null?'':fmt?fmt(value):value;
 if(!i&&click){const b=add(td,'button',text);b.onclick=()=>click(row)}else td.textContent=text;
 }}};
 for(const [label,key] of cols){const h=add(head,'th',label);let dir=1;h.tabIndex=0;
 h.onclick=()=>{dir=-dir;rows.sort((a,b)=>dir*order.compare(String(a[key]??''),String(b[key]??'')));draw();box.scrollTop=0};
 h.onkeydown=e=>{if(e.key==='Enter')h.click()}}
 draw();
}
function bars(el,groups,fn){
 for(const g of groups.slice(0,7)){const line=add(el,'div');line.className='amount';add(line,'span',fn(g.name)+' ('+g.count+'개)');add(line,'b',mb(g.textureBytes));
 const bar=add(el,'div');bar.className='bar';add(bar,'div').style.width=100*g.textureBytes/Math.max(t.textureBytes,1)+'%'}
}
$('title').textContent=r.input+(r.match?'  ('+r.match+'*)':'')+'  |  '+new Date(r.created).toLocaleString('ko-KR');
for(const [label,value,note] of [['전체 파일 크기',mb(t.diskBytes),t.pbo?t.pbo+'개 PBO':'소스 폴더'],['텍스처',count(t.textures)+'개',mb(t.textureStoredBytes)+' 저장'],['예상 메모리',mb(t.textureBytes),'최상위 밉 '+mb(t.topBytes)],['가장 긴 변',t.maxSide?t.maxSide+' px':'미확인',t.maxSideCount+'개'],['P3D 모델',count(t.models)+'개',mb(t.modelStoredBytes)+' 저장']]){
 const card=add($('metrics'),'div');add(card,'small',label);add(card,'b',value);add(card,'small',note)}
$('coverage').textContent='전체 파일 '+count(t.files)+'개 중 재질 파일 '+t.materials+'개입니다. 텍스처 '+t.textures+'개 중 '+t.parsed+'개를 계산했습니다. 원본 이미지 '+t.images+'개와 외부 파일은 제외했습니다.';
if(t.issues)$('warning').textContent='확인이 필요한 항목 '+t.issues+'개가 있습니다. 아래 중복과 누락을 확인하세요.';
bars($('resolution'),r.dimensions,x=>x);bars($('usage'),r.usages,usage);
function details({id}){
 const a=files[id],box=$('content');box.replaceChildren();add(box,'h2',a.name);add(box,'p',a.group+'  |  '+a.virtual);
 if(a.texture){const tex=a.texture;add(box,'p',tex.format+'  |  '+usage(a.usage)+'  |  '+mb(tex.bytes)+'  |  '+count(tex.bytes)+' 바이트');
 if(a.usage==='normal')add(box,'p','노멀맵은 가까이에서 표면의 결이나 주름이 얼마나 달라지는지 확인하세요.');
 table(add(box,'div'),tex.levels.map((v,i)=>({...v,i})),[['밉','i'],['가로','width'],['세로','height'],['저장 B','storedBytes',count],['예상 B','bytes',count]]);
 table(add(box,'div'),Object.entries(a.scenarios).reverse().map(([cap,v])=>({...v,cap})),[['상한','cap'],['가로','width'],['세로','height'],['예상','bytes',mb],['절감','saved',mb]])}
 for(const [name,ids] of [['이 파일을 직접 참조한 파일',a.referencedBy],['연결된 모델',a.models],['연결된 텍스처',a.textureIds]]){
 if(!ids?.length)continue;const d=add(box,'details');add(d,'summary',name+' '+ids.length+'개');const ul=add(d,'ul');for(const n of ids)add(ul,'li',files[n].virtual)}
 if(!$('detail').open)$('detail').showModal();$('detail').scrollTop=0;
}
for(const p of r.packages)add($('group'),'option',p.name).value=p.name;
for(const u of r.usages)add($('type'),'option',usage(u.name)).value=u.name;
function render(){
 const cap=$('cap').value,q=$('query').value.toLowerCase(),g=$('group').value,u=$('type').value;
 const rows=[];let saved=0,changed=0;
 for(const id of r.rankings.resolution){const a=files[id],v=a.texture,c=a.scenarios[cap];
 if((g&&g!==a.group)||(u&&u!==a.usage)||!(a.name+' '+a.virtual).toLowerCase().includes(q))continue;
 if(c.saved){changed++;saved+=c.saved}else if($('affected').checked)continue;
 rows.push({id,name:a.name,group:a.group,format:v.format,use:usage(a.usage),size:v.width+'×'+v.height,side:Math.max(v.width,v.height),bytes:v.bytes,mips:v.levels.length,
 next:c.width+'×'+c.height,saved:c.saved,models:a.models?.length??0,refs:a.referencedBy?.length??0,stored:a.stored})}
 $('change').textContent=changed+'개 축소 시 '+mb(saved)+' 절감 예상  |  전체 '+mb(t.textureBytes)+' → '+mb(t.textureBytes-saved);
 $('count').textContent='표시한 텍스처 '+count(rows.length)+'개';
 table($('tex'),rows,[['파일','name'],['해상도','size'],['긴 변','side'],['형식','format'],['예상 메모리','bytes',mb],['변경 후','next'],['절감','saved',mb],['저장','stored',mb],['밉','mips'],['모델','models'],['직접 참조','refs'],['용도','use'],['구성','group']],details);
}
for(const id of ['query','group','type','cap','affected'])$(id).oninput=render;render();
if(t.images){
 $('originals').hidden=false;
 table($('images'),r.rankings.images.map(id=>({...files[id],...files[id].image})),[['파일','name'],['형식','ext'],['가로','width'],['세로','height'],['저장','stored',mb],['구성','group']]);
}
table($('pack'),r.packages.map(p=>({...p,saved512:p.savings[512]})).sort((a,b)=>b.textureBytes-a.textureBytes),[['구성','name'],['파일','entries'],['전체','diskBytes',mb],['모델','models'],['텍스처','textures'],['예상 메모리','textureBytes',mb],['1024 절감','saved1024',mb],['512 절감','saved512',mb]]);
for(const k of ['extensions','formats'])table($(k),r[k],[['종류','name'],['파일','count'],['저장','stored',mb],['원본','length',mb],['예상 메모리','textureBytes',mb]]);
table($('model'),r.rankings.models.map(id=>({...files[id],n:files[id].textureIds.length})),[['모델','name'],['형식','model'],['버전','version'],['저장','stored',mb],['내부 텍스처','n'],['연결된 메모리','localTextureBytes',mb],['구성','group']],details);
$('duplicateInfo').textContent='내용이 같은 텍스처 '+t.duplicateGroups+'그룹입니다. 한 벌씩만 계산하면 '+mb(t.uniqueTextureBytes)+'입니다. 실제로 메모리를 공유하는지는 알 수 없습니다.';
table($('same'),r.duplicates.map(g=>({paths:g.ids.map(i=>files[i].virtual).join('  |  '),n:g.ids.length,...g})),[['동일 파일 경로','paths'],['파일','n'],['중복 저장','extraStored',mb],['중복 추정','extraBytes',mb]]);
$('refInfo').textContent='내부 경로 참조 '+count(t.localReferences)+'건, 외부 또는 확인하지 못한 참조 '+count(t.unresolved)+'건입니다. 정적 참조가 보이지 않는 텍스처 '+t.noReferenceFound+'개는 실행 중에 쓰일 수도 있습니다.';
for(const s of r.warnings)add($('problems'),'p',s);for(const a of files)if(a.issue)add($('problems'),'p',a.virtual+'  '+a.issue);
</script></html>`;
