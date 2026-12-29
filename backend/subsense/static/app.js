"use strict";
// SubSense web UI — vanilla, no build step.
const S = { status:null, types:[], events:[], contacts:[], view:"console", nodePub:null, _histNode:null,
            conn:{companion:{},mqtt:{}}, readings:{}, litAt:{}, history:{}, detailEvents:{} };
const $ = (s,r=document)=>r.querySelector(s);
const esc = s => (s==null?"":String(s)).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const cls = s => /^[a-z_]+$/i.test(s||"")?s:"";
const ago = t => { if(!t) return "—"; const d=Math.max(0,Date.now()/1000-t); return d<60?Math.round(d)+"s":d<3600?Math.round(d/60)+"m":Math.round(d/3600)+"h"; };
const NICE = {location:"Location (GPS)",voltage:"Battery voltage",temperature:"Temperature",humidity:"Humidity",pressure:"Barometric pressure",barometer:"Barometric pressure",illuminance:"Illuminance",luminosity:"Illuminance",current:"Current",power:"Power",altitude:"Altitude",presence:"Presence",switch:"Switch",percentage:"Percentage",digital:"Digital input",analog:"Analog input"};
function readingLabel(k){ const t=(S.types||[]).find(x=>x.key===k)||{}; return NICE[k] || (t.label? t.label[0].toUpperCase()+t.label.slice(1) : k); }
function fmtVal(v){ return (v&&typeof v==="object")?JSON.stringify(v):String(v); }
function parseEndpoint(detail){ const p=(detail||"").split(" · ").map(s=>s.trim()).filter(Boolean); return {name:p[0]||"", rest:p.slice(1).join(" · ")}; }
const samePub=(a,b)=>!!a&&!!b&&String(a).slice(0,8).toLowerCase()===String(b).slice(0,8).toLowerCase();
const IN_EVENTS=new Set(["subscribed","renewed","online","offline"]);   // replies/confirmations render as incoming (↓)
function applyHash(){ const h=location.hash.slice(1); if(h.indexOf("node/")===0){ S.view="node"; S.nodePub=decodeURIComponent(h.slice(5)); } else { S.view=h||"console"; S.nodePub=null; } }
async function ensureHistory(pub, force){
  if(!pub) return; const h=S.history[pub];
  if(!force && h && Date.now()-h._at < 60000) return;
  S.history[pub]={...(h||{}), _at:Date.now()};              // mark fetched now to avoid a refetch storm
  try{ const data=await GET(`/sensors/${encodeURIComponent(pub)}/history?hours=168`); S.history[pub]={...data,_at:Date.now()}; paint(); }catch(e){}
}
function sparkline(series,w,h){
  // Dependency-free SVG trend: monotone-cubic (Fritsch–Carlson) line, soft area fill, hairline baseline,
  // gaps split into segments (bridged by a faint dashed link), round last-point marker.
  let pts=(series||[]).filter(p=>Array.isArray(p)&&typeof p[1]==="number"&&isFinite(p[1])&&isFinite(p[0])).slice().sort((a,b)=>a[0]-b[0]);
  pts=pts.filter((p,i)=>i===0||p[0]!==pts[i-1][0]);   // strictly increasing x; no doubling back
  if(pts.length<2) return `<div class="sparkempty">collecting…</div>`;
  const big=h>=40, padX=big?3:2, padT=big?6:3, padB=big?7:3;
  const xs=pts.map(p=>p[0]), ys=pts.map(p=>p[1]);
  const x0=xs[0],x1=xs[xs.length-1];
  let y0=Math.min(...ys),y1=Math.max(...ys);
  const flat=y1===y0;
  const sx=x=>padX+((x-x0)/(x1-x0))*(w-2*padX);
  const sy=y=>flat?h/2:(h-padB)-((y-y0)/(y1-y0))*(h-padT-padB);
  const P=pts.map(p=>[sx(p[0]),sy(p[1])]);
  // split on large gaps (> 20x median interval and > 25% of the span)
  const dts=[];for(let i=1;i<xs.length;i++)dts.push(xs[i]-xs[i-1]);
  const med=dts.slice().sort((a,b)=>a-b)[dts.length>>1]||0;
  const gapT=Math.max(med*20,(x1-x0)*0.25);
  const segs=[[P[0]]];
  for(let i=1;i<P.length;i++){ if(dts[i-1]>gapT) segs.push([]); segs[segs.length-1].push(P[i]); }
  const f=n=>n.toFixed(1), base=h-(big?1.5:0.5);
  let area="",line="",link="";
  segs.forEach((S,k)=>{
    if(S.length<2){ line+=`M${f(S[0][0])},${f(S[0][1])}h0`; return; }
    const d=monoPath(S);
    line+=d;
    area+=`${d}L${f(S[S.length-1][0])},${f(base)}L${f(S[0][0])},${f(base)}Z`;
    if(k>0){ const a=segs[k-1][segs[k-1].length-1], b=S[0]; link+=`M${f(a[0])},${f(a[1])}L${f(b[0])},${f(b[1])}`; }
  });
  const last=P[P.length-1], sw=big?1.6:1.4, dot=big?6:4.5;
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">`
    +`<line x1="0" x2="${w}" y1="${f(base)}" y2="${f(base)}" stroke="currentColor" stroke-opacity=".18" stroke-width="1" vector-effect="non-scaling-stroke"/>`
    +`<path d="${area}" fill="currentColor" fill-opacity="${big?.14:.16}" stroke="none"/>`
    +(link?`<path d="${link}" fill="none" stroke="currentColor" stroke-opacity=".4" stroke-width="1" stroke-dasharray="2 3" vector-effect="non-scaling-stroke"/>`:"")
    +`<path d="${line}" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
    +`<path d="M${f(last[0])},${f(last[1])}h0" stroke="currentColor" stroke-width="${dot}" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
    +`</svg>`;
}
function monoPath(P){
  // Monotone cubic Hermite: never overshoots data, and control x stays within each interval.
  const n=P.length, dx=[], m=[], t=new Array(n);
  for(let i=0;i<n-1;i++){ dx[i]=P[i+1][0]-P[i][0]; m[i]=(P[i+1][1]-P[i][1])/dx[i]; }
  t[0]=m[0]; t[n-1]=m[n-2];
  for(let i=1;i<n-1;i++) t[i]=m[i-1]*m[i]<=0?0:(m[i-1]+m[i])/2;
  for(let i=0;i<n-1;i++){
    if(m[i]===0){ t[i]=0; t[i+1]=0; continue; }
    const a=t[i]/m[i], b=t[i+1]/m[i], s=a*a+b*b;
    if(s>9){ const k=3/Math.sqrt(s); t[i]=k*a*m[i]; t[i+1]=k*b*m[i]; }
  }
  const f=v=>v.toFixed(1);
  let d=`M${f(P[0][0])},${f(P[0][1])}`;
  for(let i=0;i<n-1;i++){
    const h=dx[i]/3;
    d+=`C${f(P[i][0]+h)},${f(P[i][1]+t[i]*h)} ${f(P[i+1][0]-h)},${f(P[i+1][1]-t[i+1]*h)} ${f(P[i+1][0])},${f(P[i+1][1])}`;
  }
  return d;
}
const SIG='<svg class="sig" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="11.4" r="1.7" fill="currentColor"/><path d="M4.6 8.6a4.8 4.8 0 0 1 6.8 0M2.4 6.4a8 8 0 0 1 11.2 0" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
const MOON='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
const SUN='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
function curTheme(){ return document.documentElement.getAttribute("data-theme")==="light"?"light":"dark"; }
function themeBtn(){ const light=curTheme()==="light"; return `<button type="button" class="themebtn" onclick="toggleTheme()" aria-label="Switch to ${light?'dark':'light'} mode">${light?MOON:SUN}${light?'Dark':'Light'}</button>`; }
function toggleTheme(){ const next=curTheme()==="light"?"dark":"light"; document.documentElement.setAttribute("data-theme",next); try{localStorage.setItem("subsense-theme",next);}catch(e){} renderApp(); }

async function api(method, path, body){
  const r = await fetch("/api"+path, {method, headers:{'Content-Type':'application/json'},
    body: body?JSON.stringify(body):undefined});
  if(r.status===401){ renderLogin(); throw new Error("auth"); }
  const t = await r.text(); let j={}; try{ j=t?JSON.parse(t):{}; }catch{}
  if(!r.ok) throw new Error(j.detail||r.statusText);
  return j;
}
function toast(msg, kind){
  let c=$("#toasts"); if(!c){ c=document.createElement("div"); c.id="toasts"; c.setAttribute("role","status"); c.setAttribute("aria-live","polite"); document.body.appendChild(c); }
  const t=document.createElement("div"); t.className="toast "+(kind==="err"?"err":"ok"); t.textContent=String(msg);
  c.appendChild(t); requestAnimationFrame(()=>t.classList.add("in"));
  const kill=()=>{ t.classList.remove("in"); setTimeout(()=>t.remove(),250); };
  t.onclick=kill; setTimeout(kill, kind==="err"?6000:3000);
}
const GET=p=>api("GET",p), POST=(p,b)=>api("POST",p,b), PUT=(p,b)=>api("PUT",p,b), DEL=p=>api("DELETE",p);

// ---------------- boot ---------------- //
async function boot(){
  try{ S.status = await GET("/status"); }
  catch(e){ if(e.message==="auth") return; S.status={companion:{},mqtt:{},sensors:[]}; }
  seedFromStatus();
  try{ S.types = (await GET("/lpp/types")).types; }catch{}
  try{ S.conn = await GET("/connections"); }catch{ S.conn={companion:{},mqtt:{}}; }
  applyHash();
  window.addEventListener("hashchange", ()=>{ applyHash(); renderApp(); if(S.view==="sensors"&&location.hash==="#add") openAdd(); });
  document.addEventListener("keydown", e=>{ if(e.key==="Escape"){ const m=$("#modal"); if(m&&m.innerHTML) closeAdd(); } });
  renderApp(); connectWS();
  if(location.hash==="#add") openAdd();
}
function seedFromStatus(){
  // Only hydrate the latest reading per node (for the cards). The event LOG is
  // built by eventLog() from persisted history + the live WS tail — not seeded
  // here, so there's never a lone orphan row in a different shape.
  (S.status.sensors||[]).forEach(s=>{ if(s.last_readings&&s.last_readings.length) S.readings[s.pubkey]=s.last_readings; });
}
let WS_SEEN=false, EVID=0, HID=0;
function connectWS(){
  const ws = new WebSocket((location.protocol==="https:"?"wss":"ws")+"://"+location.host+"/ws");
  ws.onopen = async () => {
    if(!WS_SEEN){ WS_SEEN=true; return; }
    try{ S.status = await GET("/status"); seedFromStatus(); paint(); }catch(e){}
  };
  ws.onmessage = e => {
    let ev; try{ ev = JSON.parse(e.data); }catch{ return; }
    if(!ev || !S.status) return;
    if(ev.kind==="status"){ S.status = {...S.status, companion:ev.companion||S.status.companion, mqtt:ev.mqtt||S.status.mqtt, sensors:ev.sensors||S.status.sensors, radio:ev.radio||S.status.radio}; }
    if(ev.kind==="sensor"||ev.kind==="reading"){ upsertSensor(ev.sensor||ev.status); }
    if(ev.kind==="reading" && ev.pubkey){ S.readings[ev.pubkey]=ev.readings; S.litAt[ev.pubkey]=Date.now(); }
    if(ev.kind==="reading"||ev.kind==="event"){ S.events.unshift({...ev, at:Date.now()/1000, _id:++EVID}); S.events=S.events.slice(0,60); }
    paint();
  };
  ws.onclose = () => setTimeout(connectWS, 3000);
}
function upsertSensor(s){ if(!s||!S.status) return; if(!S.status.sensors) S.status.sensors=[]; const i=S.status.sensors.findIndex(x=>x.pubkey===s.pubkey); if(i<0)S.status.sensors.push(s); else S.status.sensors[i]=s; if(s.last_readings&&s.last_readings.length) S.readings[s.pubkey]=s.last_readings; }

// ---------------- login ---------------- //
function renderLogin(){
  $("#app").innerHTML = `<div class="login"><div class="brand">${SIG}SubSense</div>
    <input class="inp" id="pw" type="password" placeholder="password" style="margin-bottom:12px">
    <button class="btn primary" style="width:100%;justify-content:center" onclick="doLogin()">Unlock</button>
    <div class="err hide" id="lerr"></div></div>`;
  $("#pw").addEventListener("keydown",e=>{if(e.key==="Enter")doLogin();});
}
async function doLogin(){
  try{ await POST("/login",{password:$("#pw").value}); boot(); }
  catch(e){ $("#lerr").textContent="Wrong password."; $("#lerr").classList.remove("hide"); }
}

// ---------------- shell ---------------- //
function renderApp(){
  const c=S.status.companion||{}, m=S.status.mqtt||{};
  $("#app").innerHTML = `<div class="app">
    <nav class="nav">
      <div class="brand">${SIG}SubSense</div>
      ${[["console","Console"],["sensors","Nodes"],["connections","Connections"],["live","Live"]].map(([x,label])=>`<a class="tab ${(x===S.view||(x==='sensors'&&S.view==='node'))?'on':''}" data-v="${x}" href="#${x}">${label}</a>`).join("")}
      <div class="foot">
        <div class="nl"><span class="dot ${c.connected?'ok':'off'}"></span>companion</div>
        <div class="nl"><span class="dot ${m.connected?'ok':'off'}"></span>mqtt</div>
        <div class="tagline">Push-driven. Nodes transmit on change — no background polling.</div>
        ${themeBtn()}
      </div>
    </nav>
    <main class="main" id="view"></main>
  </div>`;
  $("#app").querySelectorAll(".nav a").forEach(a=>a.onclick=()=>{ location.hash=a.dataset.v; });
  paint();
}
function paint(){ const v=$("#view"); if(!v) return; ({console:vConsole,sensors:vSensors,node:vNodeDetail,connections:vConnections,live:vLive}[S.view]||vConsole)(v); }

// ---------------- console ---------------- //
function vConsole(v){
  const c=S.status.companion||{}, m=S.status.mqtt||{}, r=S.status.radio, sensors=S.status.sensors||[];
  const subN=sensors.filter(s=>s.subscribed).length;
  const lastHeard=Math.max(0,...sensors.map(s=>s.last_heard||0));
  const comp=parseEndpoint(c.detail);
  const rhas = r && r.noise_floor!=null;
  const prefix=(S.conn&&S.conn.mqtt&&S.conn.mqtt.discovery_prefix)||"homeassistant";
  v.innerHTML = `
   <div class="head"><div>
     <div class="h1">${c.connected?'Listening':'Not listening'}</div>
     <div class="sub">${c.connected
        ? (subN? `Watching ${subN} subscription${subN>1?'s':''} over the mesh — each node pushes its full telemetry when a watched value changes.`
               : 'Companion connected. Add a node to start receiving pushes.')
        : 'No companion radio. Connect one from Connections to start listening.'}</div>
   </div></div>
   <div class="strip">
     <div class="stat ${c.connected?'':'bad'}">
       <div class="lbl">Companion radio</div>
       <div class="val"><span class="dot ${c.connected?'ok pulse':'bad'}"></span><span class="nm">${esc(comp.name||(c.connected?'connected':'offline'))}</span></div>
       <div class="meta">${esc(comp.rest||(c.connected?'':'not configured'))}</div>
     </div>
     <div class="stat ${m.connected?'':'bad'}">
       <div class="lbl">MQTT → Home Assistant</div>
       <div class="val"><span class="dot ${m.connected?'ok':'bad'}"></span><span class="nm">${esc(m.connected?(m.detail||'connected'):'offline')}</span></div>
       <div class="meta">discovery ${esc(prefix)}/</div>
     </div>
     <div class="stat">
       <div class="lbl">Nodes</div>
       <div class="val"><span class="num">${sensors.length}</span></div>
       <div class="meta">${subN} subscribed${lastHeard?` · last heard ${ago(lastHeard)} ago`:''}</div>
     </div>
     <div class="stat">
       <div class="lbl">Companion signal</div>
       ${rhas
         ? `<div class="val"><span class="num" style="font-size:18px">${esc(r.last_rssi)}</span><span style="font-size:11.5px;color:var(--dim);font-weight:400">dBm&nbsp;RSSI</span></div><div class="meta rf">noise ${esc(r.noise_floor)} · SNR ${(+r.last_snr).toFixed(1)} dB</div>`
         : `<div class="val" style="font-size:14px;color:var(--faint)">—</div><div class="meta">companion-reported; unavailable</div>`}
     </div>
   </div>

   <div class="sechead"><h2>Nodes</h2><a href="#sensors">Manage</a></div>
   ${sensors.length? `<div class="nodes">${sensors.map(consoleNode).join("")}</div>`
     : '<div class="empty">No nodes yet. Add one from the Nodes tab once the companion is connected.</div>'}

   <div class="sechead"><h2>Recent activity</h2><a href="#live">Open live</a></div>
   ${(function(){const recent=eventLog(sensors.map(s=>s.pubkey),7); return recent.length? `<div class="log feed">${recent.map(feedRow).join("")}</div>` : '<div class="empty">Quiet — waiting for the nodes to push.</div>';})()}`;
}
function nodeSparks(pub, metrics){
  const h=S.history[pub]||{};
  const items=(metrics||[]).map(r=>r.type_key).filter(k=>k!=='location' && Array.isArray(h[k]) && h[k].filter(p=>typeof p[1]==='number').length>=2);
  if(!items.length) return '';
  return `<div class="nc-sparks">${items.slice(0,3).map(k=>`<span class="nc-spark"><span class="nc-spark-l">${esc(readingLabel(k))}</span>${sparkline(h[k],112,22)}</span>`).join("")}</div>`;
}
function consoleNode(s){
  ensureHistory(s.pubkey);
  const rs=S.readings[s.pubkey]||[];
  const loc=rs.find(r=>r.type_key==='location'&&r.value&&r.value.latitude!=null);
  const metrics=rs.filter(r=>r!==loc&&r.value!=null);
  const paused=s.paused, unreach=!paused&&s.reachable===false;
  const dotc=paused?'off':(unreach?'warn':(s.subscribed?'ok':'warn'));
  const path=s.route?`<span class="pchip ${s.route==='direct'?'dir':'fld'}">${s.route==='direct'?'direct'+(s.hops!=null?' · '+s.hops+'h':''):'flood'}</span>`:'';
  const lit=(Date.now()-(S.litAt[s.pubkey]||0))<1500?' lit':'';
  let body, side;
  if(loc){
    body=`<div class="nc-coords">${(+loc.value.latitude).toFixed(4)}, ${(+loc.value.longitude).toFixed(4)}</div>
      ${(loc.value.altitude!=null||s.scope)?`<div class="nc-sub">${loc.value.altitude!=null?'alt '+(+loc.value.altitude).toFixed(0)+' m':''}${(loc.value.altitude!=null&&s.scope)?' · ':''}${s.scope?esc(s.scope):''}</div>`:''}`;
    side=metrics;
  } else if(metrics.length){
    const r0=metrics[0], t=S.types.find(x=>x.key===r0.type_key)||{};
    body=`<div class="nc-primary">${esc(fmtVal(r0.value))}<span class="u"> ${esc(t.unit||'')}</span></div><div class="nc-sub">${esc(readingLabel(r0.type_key))}</div>`;
    side=metrics.slice(1);
  } else {
    body=`<div class="nc-wait">${paused?'Paused — request a reading from the Nodes tab.':'Waiting for the first push. Request a reading from the Nodes tab to pull one now.'}</div>`;
    side=[];
  }
  const sideHtml=side.map(r=>{const t=S.types.find(x=>x.key===r.type_key)||{};return `<div class="nc-metric">${esc(readingLabel(r.type_key))} <b>${esc(fmtVal(r.value))}${t.unit?' '+esc(t.unit):''}</b></div>`;}).join("");
  const when=s.last_heard?`<span class="prov ${s.last_source==='poll'?'poll':''}"><span class="pd"></span>${esc(s.last_source||'push')}</span> ${ago(s.last_heard)} ago`:'no reading yet';
  const watchTxt=(s.watches||[]).map(w=>w.type_key==='location'?`moves ≥ ${esc(w.threshold)} m`:`${esc(readingLabel(w.type_key).toLowerCase())} Δ ≥ ${esc(w.threshold)}`).join(' · ')||'no trigger set';
  return `<a class="ncard${lit}" href="#node/${encodeURIComponent(s.pubkey)}">
    <div class="nc-id"><span class="dot ${dotc}"></span><span class="nm">${esc(s.name||s.pubkey.slice(0,8))}</span>${path}</div>
    ${body}
    ${nodeSparks(s.pubkey, side)}
    <div class="nc-side">${sideHtml}<div class="nc-when">${when}</div></div>
    <div class="nc-foot"><span class="trigline"><span class="trig">push</span> ${watchTxt}</span><span>${unreach?'<span style="color:var(--amber)">likely out of range</span>':(paused?'paused':'')}</span></div>
  </a>`;
}
function feedRow(e){
  const t=new Date((e.at||Date.now()/1000)*1000).toTimeString().slice(0,8);
  const name=(S.status.sensors.find(s=>samePub(s.pubkey,e.pubkey))||{}).name || (e.pubkey||'').slice(0,10);
  if(e.kind==="reading"){ const rs=e.readings||[]; const r0=rs[0]||{}, st=e.status||{};
    const detail=rs.map(x=>x.type_key==='location'&&x.value?`${x.value.latitude}, ${x.value.longitude}`:`${x.type_key} ${fmtVal(x.value)}`).join('   ·   ');
    const scope=e.scope!=null?e.scope:st.scope;
    const route=e.route!=null?e.route:(st.route||r0.route);
    const hops=e.hops!=null?e.hops:st.hops;
    const pathTxt=route?(route==='direct'?('direct'+(hops!=null?` ${hops}h`:'')):'flood'):'';
    const meta2=`${scope?`<span class="m-scope">${esc(scope)}</span>`:''}${pathTxt?`<span class="pchip ${route==='direct'?'dir':'fld'}">${esc(pathTxt)}</span>`:''}`;
    return `<div class="lr" ${rowAtt(e)}><span class="t">${t}</span><span class="pay"><b style="color:var(--text);font-weight:500">${esc(name)}</b> &nbsp;${esc(detail)}</span><span class="meta2">${meta2}</span><span class="ev ${r0.source==='poll'?'poll':'push'}"><span class="ar in">↓</span>${esc(r0.source||'push')}</span></div>`; }
  const inc=IN_EVENTS.has(e.event);
  return `<div class="lr" ${rowAtt(e)}><span class="t">${t}</span><span class="pay"><b style="color:var(--text);font-weight:500">${esc(name)}</b> &nbsp;${esc(e.detail||'')}</span><span class="meta2"></span><span class="ev ${cls(e.event)}"><span class="ar ${inc?'in':'out'}">${inc?'↓':'↑'}</span>${esc(e.event||'')}</span></div>`;
}
// ---------------- live event details modal ---------------- //
function readingDetail(r){
  const t=S.types.find(x=>x.key===r.type_key)||{};
  let val;
  if(r.type_key==='location' && r.value && r.value.latitude!=null){
    val=`${r.value.latitude}, ${r.value.longitude}`+(r.value.altitude!=null?`  ·  alt ${r.value.altitude} m`:'');
  } else { val=fmtVal(r.value)+(t.unit?' '+t.unit:''); }
  return `<div class="evrow"><span class="evk">${esc(readingLabel(r.type_key))}</span><span class="evv mono">${esc(val)}</span></div>`;
}
function showEvent(id){
  const e=S.events.find(x=>String(x._id)===String(id)) || (S.detailEvents||{})[id]; if(!e) return;
  const sname=(S.status.sensors.find(s=>samePub(s.pubkey,e.pubkey))||{}).name;
  const name=sname || (e.pubkey||'').slice(0,12) || 'event';
  const whenStr=new Date((e.at||Date.now()/1000)*1000).toLocaleString();
  const isReading=e.kind==='reading';
  const inc=isReading||IN_EVENTS.has(e.event);
  const rs=e.readings||[], st=e.status||{};
  const src=(rs[0]||{}).source||'push';
  const scope=e.scope!=null?e.scope:st.scope;
  const route=e.route!=null?e.route:(st.route||(rs[0]||{}).route);
  const hops=e.hops!=null?e.hops:st.hops;
  const facts=[['Direction', inc?'↓ received from the node':'↑ sent by SubSense']];
  if(isReading) facts.push(['Received via', src==='poll'?'poll — reply to an on-demand request':'push — a watched value changed']);
  else facts.push(['Event', e.event||'—']);
  if(isReading && scope) facts.push(['Flood scope', scope]);
  if(isReading && route) facts.push(['Path', route==='direct'?('direct'+(hops!=null?` · ${hops} hop${hops===1?'':'s'}`:'')):'flood']);
  if(sname) facts.push(['Node', sname]);
  if(e.pubkey) facts.push(['Public key', e.pubkey]);
  const {_id, ...raw}=e;
  $("#modal").innerHTML=`<div class="backdrop" onclick="if(event.target===this)closeAdd()"><div class="modal" role="dialog" aria-modal="true" aria-label="Event details">
   <div class="mhead"><h1>${esc(name)} <span class="evdir ${inc?'in':'out'}">${inc?'↓ received':'↑ sent'}</span></h1><button type="button" class="close" onclick="closeAdd()" aria-label="Close">✕</button></div>
   <div class="msub">${esc(whenStr)}</div>
   <div class="evfacts">${facts.map(([k,v])=>`<div class="evrow"><span class="evk">${esc(k)}</span><span class="evv${k==='Public key'?' mono':''}">${esc(v)}</span></div>`).join("")}</div>
   ${isReading&&rs.length?`<div class="step">Readings <span class="bz">${rs.length}</span></div><div class="evfacts">${rs.map(readingDetail).join("")}</div>`:''}
   ${!isReading&&e.detail?`<div class="step">Detail</div><div class="evdetail">${esc(e.detail)}</div>`:''}
   <div class="step">Raw event</div>
   <pre class="evpre">${esc(JSON.stringify(raw,null,2))}</pre>
   <div class="mfoot"><button type="button" class="btn primary" onclick="closeAdd()">Close</button></div>
  </div></div>`;
}

// ---------------- sensors ---------------- //
function vSensors(v){
  const list=S.status.sensors||[];
  v.innerHTML = `<div class="head"><div>
      <div class="h1">Nodes</div>
      <div class="sub">Each node is one Home Assistant device. Open a node for its full readout, history, controls and events.</div>
    </div><button type="button" class="btn primary" onclick="openAdd()">Add node</button></div>
   ${list.length? `<div class="nlist">${list.map(nodeRow).join("")}</div>` : '<div class="empty">No nodes yet. Add one once the companion is connected.</div>'}`;
}
function nodeRow(s){
  const rs=S.readings[s.pubkey]||[];
  const loc=rs.find(r=>r.type_key==='location'&&r.value&&r.value.latitude!=null);
  const metric=rs.find(r=>r!==loc&&r.value!=null);
  const paused=s.paused, unreach=!paused&&s.reachable===false;
  const dotc=paused?'off':(unreach?'warn':(s.subscribed?'ok':'warn'));
  const path=s.route?`<span class="pchip ${s.route==='direct'?'dir':'fld'}">${s.route==='direct'?'direct':'flood'}</span>`:'';
  let sum;
  if(loc) sum=`<span class="mono">${(+loc.value.latitude).toFixed(4)}, ${(+loc.value.longitude).toFixed(4)}</span>`;
  else if(metric){ const t=S.types.find(x=>x.key===metric.type_key)||{}; sum=`<span class="mono">${esc(fmtVal(metric.value))}${t.unit?' '+esc(t.unit):''}</span> <span class="nr-k">${esc(readingLabel(metric.type_key))}</span>`; }
  else sum=`<span class="nr-k">${paused?'paused':'waiting for a reading'}</span>`;
  const go=`location.hash='node/'+encodeURIComponent('${s.pubkey}')`;
  return `<div class="nrow" role="button" tabindex="0" onclick="${go}" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();${go}}">
    <span class="dot ${dotc}"></span>
    <span class="nr-name">${esc(s.name||s.pubkey.slice(0,8))}</span>
    ${path}
    <span class="nr-sum">${sum}</span>
    <span class="nr-heard">${s.last_heard?ago(s.last_heard)+' ago':'—'}</span>
    <button type="button" class="btn ghost small" title="Pull a reading now" onclick="event.stopPropagation();act('${s.pubkey}','poll',this)">Request</button>
    <button type="button" class="subsw small ${paused?'off':'on'}" role="switch" aria-checked="${!paused}" title="${paused?'Subscription off — turn on':'Subscription on — turn off'}" onclick="event.stopPropagation();toggleSub('${s.pubkey}',${paused?1:0})"><span class="track"><span class="knob"></span></span></button>
    <span class="nr-chev" aria-hidden="true">›</span>
  </div>`;
}

// ---------------- node detail page ---------------- //
function trendsSection(pub){
  const h=S.history[pub]||{};
  const keys=Object.keys(h).filter(k=>k[0]!=='_' && k!=='location' && Array.isArray(h[k]) && h[k].filter(p=>typeof p[1]==='number').length>=2);
  if(!keys.length) return `<div class="empty">No trend data yet. Readings are recorded as they arrive — charts appear here as history builds up (kept for 7 days). Use <b>Request reading</b> to pull a few now.</div>`;
  return `<div class="trends">${keys.map(k=>{
    const t=S.types.find(x=>x.key===k)||{}, ser=h[k].filter(p=>typeof p[1]==='number');
    const ys=ser.map(p=>p[1]), mn=Math.min(...ys), mx=Math.max(...ys), last=ys[ys.length-1];
    const u=t.unit?' '+t.unit:'';
    return `<div class="trend"><div class="trend-h"><span class="trend-n">${esc(readingLabel(k))}</span><span class="trend-v mono">${esc(String(last))}${esc(u)}</span></div>
      <div class="trend-chart">${sparkline(ser,320,56)}</div>
      <div class="trend-r mono">${esc(String(mn))}–${esc(String(mx))}${esc(u)} · ${ser.length} pts</div></div>`;
  }).join("")}</div>`;
}
function eventLog(pubs, limit){
  // THE single event-log builder, used by Console / Live / node detail alike.
  // One normalized shape: reading events reconstructed from persisted history
  // (grouped per push/poll by the server second) + control events (persisted
  // `_events`) + the live WS tail not yet in history — merged, deduped, sorted.
  S.detailEvents={};
  const out=[], seen=new Set();
  const keyOf=e=>String(e.pubkey||'').slice(0,8).toLowerCase()+'|'+Math.round(e.at||0)+'|'+(e.kind==='reading'?'r':(e.event||'ev'));
  (pubs||[]).forEach(pub=>{
    ensureHistory(pub);
    const h=S.history[pub]||{}, byTs={};
    Object.keys(h).forEach(k=>{ if(k[0]==='_'||!Array.isArray(h[k])) return;
      h[k].forEach(row=>{ const ts=row[0], tk=Math.round(ts);
        const g=(byTs[tk]=byTs[tk]||{at:ts,readings:[]});
        if(k==='location') g.readings.push({type_key:'location',value:{latitude:row[1],longitude:row[2],altitude:row[3]},source:row[4]||'push'});
        else g.readings.push({type_key:k,value:row[1],source:row[2]||'push'});
      });
    });
    const meta=h._meta||{};
    Object.values(byTs).forEach(g=>{ const m=meta[String(Math.round(g.at))]||[]; const e={kind:'reading',pubkey:pub,at:g.at,readings:g.readings,scope:m[0],route:m[1],hops:m[2]}; seen.add(keyOf(e)); out.push(e); });
    (h._events||[]).forEach(row=>{ const e={kind:'event',pubkey:pub,at:row[0],event:row[1],detail:row[2]}; seen.add(keyOf(e)); out.push(e); });
  });
  S.events.forEach(e=>{ if(!(pubs||[]).some(p=>samePub(p,e.pubkey))) return; const k=keyOf(e); if(!seen.has(k)){ seen.add(k); out.push(e); } });
  out.sort((a,b)=>(b.at||0)-(a.at||0));
  const top=out.slice(0, limit||120);
  top.forEach(e=>{ if(e._id==null) e._id='h_'+Math.round((e.at||0)*1000)+'_'+(e.kind==='event'?(e.event||'ev'):'r'); S.detailEvents[e._id]=e; });
  return top;
}
function vNodeDetail(v){
  const s=(S.status.sensors||[]).find(x=>samePub(x.pubkey,S.nodePub));
  if(!s){ v.innerHTML=`<a class="back" href="#sensors">← Nodes</a><div class="empty">Node not found — it may have been removed.</div>`; return; }
  if(S._histNode!==s.pubkey){ S._histNode=s.pubkey; ensureHistory(s.pubkey,true); } else { ensureHistory(s.pubkey); }
  const evs=eventLog([s.pubkey], 20);
  v.innerHTML=`<a class="back" href="#sensors">← Nodes</a>
   ${sensorCard(s)}
   <div class="sechead"><h2>Trends <span class="bz">last 7 days</span></h2></div>
   ${trendsSection(s.pubkey)}
   <div class="sechead"><h2>Events <span class="bz">${evs.length}</span></h2><a href="#live">Open live</a></div>
   ${evs.length?`<div class="log feed">${evs.map(feedRow).join("")}</div>`:'<div class="empty">No events yet — they appear here as the node pushes, or when you request a reading.</div>'}`;
}
function watchTarget(k){ const t=S.types.find(x=>x.key===k); return t?(t.platform==='device_tracker'?'device_tracker':t.platform+(t.unit?' · '+t.unit:'')):k; }
function sensorCard(s){
  const rs=S.readings[s.pubkey]||[];
  const loc=rs.find(r=>r.type_key==='location'&&r.value&&r.value.latitude!=null);
  const metrics=rs.filter(r=>r!==loc&&r.value!=null);
  const paused=s.paused, unreach=!paused&&s.reachable===false;
  const dotc=paused?'off':(unreach?'warn':(s.subscribed?'ok':'warn'));
  const heard=s.last_heard?`<span class="prov ${s.last_source==='poll'?'poll':''}"><span class="pd"></span>${esc(s.last_source||'push')}</span><span class="sep">·</span>${ago(s.last_heard)} ago`:'waiting for a change';
  const watchedKeys=(s.watches||[]).map(w=>w.type_key);
  const rideAlong=metrics.filter(r=>!watchedKeys.includes(r.type_key)).map(r=>readingLabel(r.type_key).toLowerCase());
  return `<div class="sensor">
    <div class="s-top">
      <div class="s-name"><span class="dot ${dotc}"></span>${esc(s.name||s.pubkey.slice(0,8))}</div>
      <button class="subsw ${paused?'off':'on'}" role="switch" aria-checked="${!paused}" onclick="toggleSub('${s.pubkey}',${paused?1:0})" title="${paused?'Subscription off — turn on to receive pushes':'Subscription on — turn off to stop the push'}">
        <span class="track"><span class="knob"></span></span><span class="swlbl">${paused?'paused':(s.subscribed?'subscribed':'connecting…')}</span>
      </button>
    </div>
    <div class="s-meta"><span class="key">${esc(s.pubkey.slice(0,12))}</span><span class="role">${esc(s.role||'admin')}</span>${s.scope?`<span class="sep">·</span><span>${esc(s.scope)}</span>`:''}${s.route?`<span class="pchip ${s.route==='direct'?'dir':'fld'}">${s.route==='direct'?'direct · '+(s.hops||0)+'h':'flood'}</span>`:''}<span class="sep">·</span>${heard}${unreach?`<span class="sep">·</span><span class="oor">likely out of range · ${ago(s.unreachable_since)}</span>`:''}</div>
    <div class="s-readout">
      ${loc?`<div class="coords">${(+loc.value.latitude).toFixed(4)}, ${(+loc.value.longitude).toFixed(4)}${loc.value.altitude!=null?`<span class="alt">alt ${(+loc.value.altitude).toFixed(0)} m</span>`:''}${watchedKeys.includes('location')?'<span class="trig">triggers push</span>':''}</div>`:''}
      ${metrics.length?`<div class="metrics">${metrics.map(r=>{const t=S.types.find(x=>x.key===r.type_key)||{};const trg=watchedKeys.includes(r.type_key)?' <span class="trig">triggers push</span>':'';return `<span>${esc(r.type_key)} <b>${esc(fmtVal(r.value))}${t.unit?' '+esc(t.unit):''}</b>${trg}</span>`;}).join('')}</div>`:''}
      ${rs.length&&rideAlong.length?`<div class="s-ride">The node sends all of these on every push; ${rideAlong.join(' &amp; ')} carry no trigger of their own, so they refresh only with the last push or poll.</div>`:''}
      ${!rs.length?"<div class=\"s-nodata\">No reading yet — it arrives when a watched value crosses its threshold, or when you request one. Each push then carries the node's full telemetry.</div>":''}
    </div>
    <div class="s-watchhead">Push trigger <span class="bz">${s.budget_used||0}/14 B</span></div>
    <div class="s-watchnote">What makes the node send. Each push carries its full telemetry, so you receive every reading above — you only choose which change triggers a send.</div>
    <div class="s-watches">${(s.watches||[]).map(w=>`<div class="watch"><span class="wn">${esc(readingLabel(w.type_key))}</span><span class="wt">${w.type_key==='location'?'moved ≥ '+esc(w.threshold):'Δ ≥ '+esc(w.threshold)}</span><span class="wto">→ ${esc(watchTarget(w.type_key))}</span></div>`).join("")||'<div class="empty plain">no watches</div>'}</div>
    <div class="s-foot">
      <button class="btn ghost" title="Pull the node's full telemetry now" onclick="act('${s.pubkey}','poll',this)">Request reading <span class="tag poll">poll</span></button>
      ${(unreach || (!paused && !s.subscribed))
        ? `<button class="btn ghost" title="Reset the stored route so the next exchange re-learns a path" onclick="act('${s.pubkey}','discover_path',this)">Re-discover path</button>` : ''}
      ${paused ? '<span class="s-recover paused">Paused — no live pushes. Pull a value on demand with Request reading.</span>'
        : unreach ? '<span class="s-recover">No reply lately — likely out of range. Try Request reading, or reset the route; SubSense keeps retrying.</span>'
        : !s.subscribed ? '<span class="s-recover">Not subscribed yet — SubSense is (re)connecting. You can still Request a reading now.</span>'
        : ''}
      <span class="s-foot-r">
        <button type="button" class="lnk" onclick="openEditWatches('${s.pubkey}')">Edit watches</button>
        <span class="dvdr">·</span>
        <button type="button" class="lnk del" onclick="removeSensor('${s.pubkey}')">Remove</button>
      </span>
    </div>
  </div>`;
}

// ---------------- live ---------------- //
function rowAtt(e){ return e._id==null?'':`role="button" tabindex="0" onclick="showEvent('${e._id}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();showEvent('${e._id}')}"`; }
function vLive(v){
  const evs=eventLog((S.status.sensors||[]).map(s=>s.pubkey), 150);
  v.innerHTML = `<div class="head"><div>
      <div class="h1">Live</div>
      <div class="sub">Everything on the mesh — <span style="color:var(--ok)">↓ received from a node</span> (a push, or a reply to a poll/subscribe), <span style="color:var(--faint)">↑ sent by SubSense</span> (your requests). Backed by the last 7 days of recorded history.</div>
    </div></div>
   ${evs.length?`<div class="log feed">${evs.map(feedRow).join("")}</div>`:'<div class="empty">No activity yet — events appear here as nodes push and SubSense acts.</div>'}`;
}

// ---------------- connections ---------------- //
function radioBlock(){ const r=S.status&&S.status.radio; if(!r||r.noise_floor==null) return '';
  return `<div class="radioblk"><div class="rk">Radio health <span class="rh">companion</span></div>
    <div class="rv"><span>noise floor <b>${esc(r.noise_floor)} dBm</b></span><span>last RSSI <b>${esc(r.last_rssi)} dBm</b></span><span>last SNR <b>${(+r.last_snr).toFixed(1)} dB</b></span></div>
    <div class="rnote">The companion's own last received packet — telemetry pushes carry no per-packet signal, so this is the radio reading SubSense can show (not per-node).</div></div>`;
}
function vConnections(v){
  const c=S.status.companion, m=S.status.mqtt;
  const cc=(S.conn&&S.conn.companion)||{}, mm=(S.conn&&S.conn.mqtt)||{};
  const tr=cc.transport||'tcp';
  const chost = tr==='serial'?(cc.serial_port||''):(tr==='ble'?(cc.ble_address||''):(cc.host||''));
  v.innerHTML = `<div class="head"><div>
      <div class="h1">Connections</div>
      <div class="sub">Point SubSense at a MeshCore companion and your Home Assistant MQTT broker.</div>
    </div></div>
   <div class="card"><h2>Companion</h2><div class="cdesc">A MeshCore companion over USB, Bluetooth, or network.</div>
     <div class="seg">${["serial","ble","tcp"].map(x=>`<input type="radio" name="t" id="t_${x}" ${x===tr?"checked":""}><label for="t_${x}">${x.toUpperCase()}</label>`).join("")}</div>
     <div class="row2"><div class="field"><label>Host</label><input class="inp" id="c_host" value="${esc(chost)}"></div><div class="field"><label>Port</label><input class="inp" id="c_port" value="${esc(cc.port||5051)}"></div></div>
     <div class="testline"><button class="btn primary" onclick="testCompanion(this)">Test connection</button><span class="status ${c.connected?'':'bad'}" id="c_status">${c.connected?'<span class="dot ok"></span>connected':''}</span></div>
     ${c.detail?`<div class="info">${esc(c.detail)}</div>`:""}
     <div class="note">One client per companion — give SubSense its own port and keep other apps off it.</div>
     ${radioBlock()}</div>
   <div class="card"><h2>MQTT broker</h2><div class="cdesc">Where Home Assistant discovers the nodes SubSense publishes.</div>
     <div class="row2"><div class="field"><label>Host</label><input class="inp" id="m_host" value="${esc(mm.host||'')}"></div><div class="field"><label>Port</label><input class="inp" id="m_port" value="${esc(mm.port||1883)}"></div></div>
     <div class="row2"><div class="field"><label>Username</label><input class="inp" id="m_user" value="${esc(mm.username||'')}"></div><div class="field"><label>Password</label><input class="inp" id="m_pass" type="password" placeholder="unchanged"></div></div>
     <div class="field"><label>Discovery prefix</label><input class="inp" id="m_prefix" value="${esc(mm.discovery_prefix||'homeassistant')}"></div>
     <div class="testline"><button class="btn primary" onclick="testMqtt(this)">Test connection</button><span class="status" id="m_status">${m.connected?'<span class="dot ok"></span>connected':''}</span></div>
     <div class="note">For HA buttons, allow the MQTT user to subscribe on <span class="mono">subsense/+/cmd/#</span>.</div></div>
   <div style="display:flex;gap:10px;align-items:center"><button class="btn primary" onclick="saveConn(this)">Save &amp; reconnect</button><span class="status hide" id="save_status"></span></div>`;
}
function compBody(){ const t=["serial","ble","tcp"].find(x=>$("#t_"+x).checked)||"tcp";
  const b={transport:t}; if(t==="tcp"){b.host=$("#c_host").value;b.port=parseInt($("#c_port").value)||5051;} if(t==="serial"){b.serial_port=$("#c_host").value;} if(t==="ble"){b.ble_address=$("#c_host").value;} return b; }
function mqttBody(){ return {host:$("#m_host").value,port:parseInt($("#m_port").value)||1883,username:$("#m_user").value,tls:false,discovery_prefix:$("#m_prefix").value,
   password:$("#m_pass").value||undefined}; }
async function testCompanion(btn){ btn.textContent="Testing…"; try{const r=await POST("/connections/test/companion",compBody()); $("#c_status").innerHTML=r.ok?'<span class="dot ok"></span>'+esc(r.detail):'<span style="color:var(--rose)">'+esc(r.detail)+'</span>';}catch(e){$("#c_status").textContent=e.message;} btn.textContent="Test connection"; }
async function testMqtt(btn){ btn.textContent="Testing…"; try{const r=await POST("/connections/test/mqtt",mqttBody()); $("#m_status").innerHTML=r.ok?'<span class="dot ok"></span>connected':'<span style="color:var(--rose)">'+esc(r.detail)+'</span>';}catch(e){$("#m_status").textContent=e.message;} btn.textContent="Test connection"; }
async function saveConn(btn){ btn.textContent="Saving…"; try{ const mb=mqttBody(); const pw=mb.password; delete mb.password;
   const r=await PUT("/connections",{companion:compBody(),mqtt:mb,mqtt_password:pw}); S.status=r.status; try{S.conn=await GET("/connections");}catch{} renderApp(); toast("Connections saved","ok"); }catch(e){ $("#save_status").textContent=e.message; $("#save_status").classList.remove("hide"); toast("Save failed: "+e.message,"err"); } btn.textContent="Save & reconnect"; }

// ---------------- actions ---------------- //
const ACT_LABEL={poll:"Reading requested",discover_path:"Path reset requested"};
async function act(pub, action, btn){ btn.style.opacity=.6; btn.disabled=true;
  try{ await POST(`/sensors/${pub}/${action}`,{}); toast(ACT_LABEL[action]||("Done: "+action),"ok"); }
  catch(e){ if(e.message!=="auth") toast((ACT_LABEL[action]||action)+" failed: "+e.message,"err"); }
  btn.style.opacity=1; btn.disabled=false; }
async function toggleSub(pub, resume){ try{ await POST(`/sensors/${pub}/${resume?'resume':'pause'}`,{}); toast(resume?"Subscription resumed":"Subscription paused","ok"); }catch(e){ toast("Could not change subscription: "+e.message,"err"); } }
async function removeSensor(pub){ if(!confirm("Remove this node and its Home Assistant entities?"))return; try{ await DEL(`/sensors/${pub}`); S.status.sensors=S.status.sensors.filter(s=>s.pubkey!==pub); if(S.view==="node"){ location.hash="sensors"; } else { paint(); } toast("Node removed","ok"); }catch(e){ toast("Remove failed: "+e.message,"err"); } }

// ---------------- add sensor modal ---------------- //
let ADD = { contact:null, role:"admin", region:"", pw:"", key:"", watches:[{type_key:"location",threshold:10}], err:"" };
async function openAdd(){
  ADD = { contact:null, role:"admin", region:"", pw:"", key:"", watches:[{type_key:"location",threshold:10}], err:"" };
  try{ S.contacts = await GET("/contacts"); }catch{ S.contacts=[]; }
  renderAdd();
}
function closeAdd(){ $("#modal").innerHTML=""; }
function budgetUsed(){ return ADD.watches.reduce((a,w)=>{const t=S.types.find(x=>x.key===w.type_key);return a+(t?t.bytes:0);},0); }
function renderAdd(){
  const used=budgetUsed(), over=used>14;
  const sensors=S.contacts.filter(c=>c.type===4||c.type===undefined);
  $("#modal").innerHTML=`<div class="backdrop" onclick="if(event.target===this)closeAdd()"><div class="modal" role="dialog" aria-modal="true" aria-label="Add node">
   <div class="mhead"><h1>Add node</h1><button type="button" class="close" onclick="closeAdd()" aria-label="Close">✕</button></div>
   <div class="msub">Pick a node the companion has heard, log in, and choose what to watch.</div>
   <div class="step">Node</div>
   <div class="pick">${sensors.length?sensors.map((c,i)=>`<div class="opt ${ADD.contact&&ADD.contact.pubkey===c.pubkey?'sel':''}" onclick="pickContact(${i})"><span class="radio"></span><span><span class="pn">${esc(c.name||'(unnamed)')}</span> <span class="pid">${esc(c.pubkey.slice(0,12))}</span></span><span class="pmeta"><span class="kind">node</span> ${c.path_known?'· direct':''}</span></div>`).join(""):'<div class="empty plain" style="padding:12px 14px">No nodes heard yet.</div>'}</div>
   <div class="orkey" style="display:flex;gap:10px;align-items:center;margin-top:10px"><span style="font-size:12px;color:var(--faint)">or</span><input class="inpsm" id="add_key" placeholder="paste a public key…" value="${esc(ADD.key||'')}" oninput="ADD.key=this.value.trim();ADD.contact=ADD.key?{pubkey:ADD.key,name:'',type:4}:null"></div>
   <div class="step">Log in</div>
   <div class="seg">${["admin","readonly"].map(r=>`<input type="radio" name="r" id="r_${r}" ${r===ADD.role?'checked':''} onclick="ADD.role='${r}';renderAdd()"><label for="r_${r}">${r==='admin'?'Admin':'Read-only'}</label>`).join("")}</div>
   <div class="note" style="margin-top:-6px">Admin receives location. Read-only receives telemetry with location withheld by the node.</div>
   <input class="inpsm" id="add_pw" type="password" placeholder="password" autocomplete="off" aria-label="Node login password" value="${esc(ADD.pw||'')}" oninput="ADD.pw=this.value" style="margin-top:10px">
   <div class="step">Flood region</div>
   <input class="inpsm" id="add_region" placeholder="e.g. eu-west — blank for the companion default" value="${esc(ADD.region||'')}" oninput="ADD.region=this.value">
   <div class="note" style="margin-top:-6px">The scope this node's traffic floods under — must match the node's region.</div>
   <div class="step" style="display:flex;justify-content:space-between"><span>Push trigger</span><span class="budget" style="color:${over?'var(--rose)':'var(--dim)'}">${used} / 14 bytes</span></div>
   <div class="note" style="margin-top:-6px">A trigger, not a filter — pick the change that should make the node send. Every push carries its full telemetry, so you'll receive all its readings regardless of what you pick here.</div>
   <div class="meter"><i class="${over?'over':''}" style="width:${Math.min(100,used/14*100)}%"></i></div>
   ${ADD.watches.map((w,i)=>watchRow(w,i)).join("")}
   <div style="margin-top:8px">${addReadingSelect()}</div>
   <div class="err ${ADD.err?'':'hide'}">${esc(ADD.err||'')}</div>
   <div class="mfoot"><button class="btn ghost" onclick="closeAdd()">Cancel</button><button class="btn primary" onclick="submitAdd(this)">Add &amp; subscribe</button></div>
   </div></div>`;
}
function watchRow(w,i){ const t=S.types.find(x=>x.key===w.type_key)||{}; return `<div class="wrow"><span class="wn">${esc(readingLabel(w.type_key))}</span><span class="wt">${w.type_key==='location'?'moved ≥':'Δ ≥'}</span><input class="inpsm" value="${esc(w.threshold)}" onchange="ADD.watches[${i}].threshold=parseFloat(this.value)"><span class="wto">to ${t.platform==='device_tracker'?'device_tracker':(t.platform||'sensor')} <span class="bz">${t.bytes||0} B</span> <span class="x" onclick="ADD.watches.splice(${i},1);renderAdd()">✕</span></span></div>`; }
function readingOption(t,left){ const fits=t.bytes<=left;
  const note=t.unreliable?' · unreliable':''; const over=fits?'':` — needs ${t.bytes} B, ${left} left`;
  return `<option value="${esc(t.key)}" ${fits?'':'disabled'}>${esc(readingLabel(t.key))} · ${t.bytes} B${note}${over}</option>`;
}
function addReadingSelect(){ const have=ADD.watches.map(w=>w.type_key); const left=14-budgetUsed();
  const opts=S.types.filter(t=>!have.includes(t.key)&&!(ADD.role==='readonly'&&t.key==='location'));
  if(!opts.length) return `<span style="font-size:11.5px;color:var(--faint)">Every reading is already in the watch set.</span>`;
  return `<select class="inpsm" style="width:auto;display:inline-block" onchange="if(this.value){ADD.watches.push({type_key:this.value,threshold:this.value==='location'?10:1});renderAdd();}"><option value="">+ add reading…</option>${opts.map(t=>readingOption(t,left)).join("")}</select>`;
}
function pickContact(i){ ADD.contact=S.contacts.filter(c=>c.type===4||c.type===undefined)[i]; ADD.key=""; renderAdd(); }
async function submitAdd(btn){
  if(!ADD.contact){ ADD.err="Pick a node or paste a key."; return renderAdd(); }
  const pub=(ADD.contact.pubkey||"").trim();
  if(!/^[0-9a-f]{64}$/i.test(pub)){ ADD.err="A public key must be 64 hex characters."; return renderAdd(); }
  if(budgetUsed()>14){ ADD.err="Watch set is over 14 bytes."; return renderAdd(); }
  btn.disabled=true; btn.textContent="Subscribing…";
  try{ await POST("/sensors",{pubkey:pub,name:ADD.contact.name,role:ADD.role,password:ADD.pw||"",watches:ADD.watches,region:(ADD.region||"").trim()}); closeAdd(); toast("Node added — subscribing","ok"); }
  catch(e){ ADD.err=e.message; toast("Add failed: "+e.message,"err"); renderAdd(); }
}

// ---------------- edit watches modal ---------------- //
let EDIT = { pub:null, name:'', watches:[], region:'', err:'' };
function openEditWatches(pub){
  const s=S.status.sensors.find(x=>x.pubkey===pub); if(!s) return;
  EDIT={ pub, name:s.name, region:s.region||'', watches:(s.watches||[]).map(w=>({...w})), err:'' };
  renderEdit();
}
function editBudget(){ return EDIT.watches.reduce((a,w)=>{const t=S.types.find(x=>x.key===w.type_key);return a+(t?t.bytes:0);},0); }
function renderEdit(){
  const used=editBudget(), over=used>14;
  $("#modal").innerHTML=`<div class="backdrop" onclick="if(event.target===this)closeAdd()"><div class="modal" role="dialog" aria-modal="true" aria-label="Edit node">
   <div class="mhead"><h1>Edit ${esc(EDIT.name||'node')}</h1><button type="button" class="close" onclick="closeAdd()" aria-label="Close">✕</button></div>
   <div class="msub">A push trigger re-subscribes over the mesh — the threshold lives in the subscription, not on the device. Every push carries the node's full telemetry, so you receive all its readings; you only choose which change triggers a send.</div>
   <div class="step">Flood region</div>
   <input class="inpsm" id="edit_region" placeholder="e.g. eu-west — blank for the companion default" value="${esc(EDIT.region||'')}" oninput="EDIT.region=this.value">
   <div class="step" style="display:flex;justify-content:space-between"><span>Push trigger</span><span class="budget" style="color:${over?'var(--rose)':'var(--dim)'}">${used} / 14 bytes</span></div>
   <div class="meter"><i class="${over?'over':''}" style="width:${Math.min(100,used/14*100)}%"></i></div>
   ${EDIT.watches.map((w,i)=>editWatchRow(w,i)).join("")||'<div class="empty plain">no watches — add one below</div>'}
   <div style="margin-top:8px">${editAddSelect()}</div>
   <div class="err ${EDIT.err?'':'hide'}">${esc(EDIT.err||'')}</div>
   <div class="mfoot"><button class="btn ghost" onclick="closeAdd()">Cancel</button><button class="btn primary" onclick="submitEdit(this)">Save &amp; re-subscribe</button></div>
   </div></div>`;
}
function editWatchRow(w,i){ const t=S.types.find(x=>x.key===w.type_key)||{}; return `<div class="wrow"><span class="wn">${esc(readingLabel(w.type_key))}</span><span class="wt">${w.type_key==='location'?'moved ≥':'Δ ≥'}</span><input class="inpsm" value="${esc(w.threshold)}" onchange="EDIT.watches[${i}].threshold=parseFloat(this.value)"><span class="wto">to ${t.platform==='device_tracker'?'device_tracker':(t.platform||'sensor')} <span class="bz">${t.bytes||0} B</span> <span class="x" onclick="EDIT.watches.splice(${i},1);renderEdit()">✕</span></span></div>`; }
function editAddSelect(){ const have=EDIT.watches.map(w=>w.type_key); const left=14-editBudget();
  const opts=S.types.filter(t=>!have.includes(t.key));
  if(!opts.length) return `<span style="font-size:11.5px;color:var(--faint)">Every reading is already in the watch set.</span>`;
  return `<select class="inpsm" style="width:auto;display:inline-block" onchange="if(this.value){EDIT.watches.push({type_key:this.value,threshold:this.value==='location'?10:1});renderEdit();}"><option value="">+ add reading…</option>${opts.map(t=>readingOption(t,left)).join("")}</select>`;
}
async function submitEdit(btn){
  if(editBudget()>14){ EDIT.err="Watch set is over 14 bytes."; return renderEdit(); }
  btn.textContent="Re-subscribing…";
  try{ await PUT(`/sensors/${EDIT.pub}/watches`,{watches:EDIT.watches,region:(EDIT.region||'').trim()}); closeAdd(); toast("Watches saved — re-subscribing","ok"); }
  catch(e){ EDIT.err=e.message; toast("Save failed: "+e.message,"err"); btn.textContent="Save & re-subscribe"; renderEdit(); }
}

setInterval(()=>{ if($("#view") && S.status && S.view!=="connections" && !$("#modal").innerHTML && !document.hidden) paint(); }, 30000);
boot();
