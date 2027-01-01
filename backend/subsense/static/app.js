"use strict";
// SubSense web UI — vanilla, no build step.
const S = { status:null, types:[], events:[], contacts:[], view:"console", nodePub:null, _histNode:null,
            defaults:null, conn:{companion:{},mqtt:{}}, readings:{}, litAt:{}, history:{}, detailEvents:{}, pending:{}, rx:[] };
const $ = (s,r=document)=>r.querySelector(s);
const esc = s => (s==null?"":String(s)).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const cls = s => /^[a-z_]+$/i.test(s||"")?s:"";
const ago = t => { if(!t) return "—"; const d=Math.max(0,Date.now()/1000-t); return d<60?Math.round(d)+"s":d<3600?Math.round(d/60)+"m":Math.round(d/3600)+"h"; };
const NICE = {location:"Location (GPS)",voltage:"Battery voltage",temperature:"Temperature",humidity:"Humidity",pressure:"Barometric pressure",barometer:"Barometric pressure",illuminance:"Illuminance",luminosity:"Illuminance",current:"Current",power:"Power",altitude:"Altitude",presence:"Presence",switch:"Switch",percentage:"Percentage",digital:"Digital input",analog:"Analog input"};
function readingLabel(k){ const t=(S.types||[]).find(x=>x.key===k)||{}; return NICE[k] || (t.label? t.label[0].toUpperCase()+t.label.slice(1) : k); }
function fmtVal(v){ return (v&&typeof v==="object")?JSON.stringify(v):String(v); }
function parseEndpoint(detail){ const p=(detail||"").split(" · ").map(s=>s.trim()).filter(Boolean); return {name:p[0]||"", rest:p.slice(1).join(" · ")}; }
const samePub=(a,b)=>!!a&&!!b&&String(a).slice(0,8).toLowerCase()===String(b).slice(0,8).toLowerCase();
const IN_EVENTS=new Set(["subscribed","renewed","unsubscribed","online","offline","advert","rx"]);   // replies/confirmations render as incoming (↓)
// The event column reads coherently across all kinds: a request and its reply share one
// verb (Subscribe ↑ / Subscribe ↓), the ↑/↓ carries direction. Not a push/poll-only tag.
const EV_LABEL={push:"Push",poll:"Poll",subscribe:"Subscribe",subscribed:"Subscribe",
  unsubscribe:"Unsubscribe",unsubscribed:"Unsubscribe",renewed:"Renew",paused:"Pause",
  resumed:"Resume",rx:"RX",advert:"Advert",region:"Region",threshold:"Threshold",path:"Path",online:"Online",offline:"Offline",recovering:"Recover"};
function evLabel(ev){ return EV_LABEL[ev] || (ev?ev.charAt(0).toUpperCase()+ev.slice(1):""); }
// Live-view log categories (persisted). Signal (raw RX firehose) is off by default.
const LOGCAT_TIPS={reading:"telemetry readings pushed or polled from nodes",control:"subscribe / renew / poll / path and other SubSense actions",
  signal:"raw RX log — every packet the companion hears (all mesh traffic), last-hop only."};
const LOGCATS=(function(){ let o={}; try{ o=JSON.parse(localStorage.getItem("subsense-logcats")||"{}")||{}; }catch(_){}
  return {reading:o.reading!==false, control:o.control!==false, signal:o.signal===true}; })();
function toggleLogCat(k){ LOGCATS[k]=!LOGCATS[k]; try{ localStorage.setItem("subsense-logcats",JSON.stringify(LOGCATS)); }catch(_){} paint(); }
const rowCat=e=>e.kind==="reading"?"reading":(e.cat||((e.event==="advert"||e.event==="rx")?"signal":"control"));
// Two confidence levels: an advert-matched last hop is EXACT (the node's key is in the
// advert packet); a push-matched one is a HEURISTIC (an encrypted push carries no sender
// id, so we take the packet heard within ~3 s — it may be a different one). Convey that.
const hopTipAdvert="Last hop from this node's own advert (its key is in the packet). The companion's ear, not end-to-end.";
const hopTipPush="Approximate (\u2248): time-matched to the push within ~3 s. An encrypted push carries no sender id, so this may be a different packet the companion heard. Last hop only, not end-to-end.";
const isApproxHop=h=>h&&h.src==='push';
// The last-hop of any activity row — persisted (e.last_hop) or a live WS event whose
// signal arrives flat (e.snr/e.rssi). hop_src marks exact (advert) vs approx (reply).
const evHop=e=>e.last_hop||((e.snr!=null||e.rssi!=null)?{snr:e.snr,rssi:e.rssi,route:e.route,hops:e.hops,src:e.hop_src||'advert',at:e.at}:null);
// The route/hops pill. hops shows on BOTH direct and flood (WI-1 — a flood push
// that rode N repeaters reads "flood · Nh", not just "flood"). path_src marks
// provenance: 'inferred' = cached contact path, no frame on this push (shown with
// a ~ and a dashed/muted chip); 'observed' or null = read off the push's own frame.
// The flood scope the NODE reports it uses (ground truth). WI-6: if a non-empty
// region was configured and the node reports a different one, flag it — the node
// floods with its own scope and the configured value is not taking effect on it.
function scopeChip(s){
  const cfg=(s.region||'').trim(), sc=s.scope;
  if(sc && cfg && cfg!==sc)
    return `<span class="sep">·</span><span class="pchip warn" title="${esc('Node reports it floods in scope "'+sc+'", but "'+cfg+'" was configured. The node uses its own scope — the configured value is not taking effect on it.')}">${esc(sc)} · set ${esc(cfg)}</span>`;
  return sc?`<span class="sep">·</span><span>${esc(sc)}</span>`:'';
}
function pathChip(route, hops, path_src, tip){
  if(!route) return '';
  const est = path_src==='inferred';
  const lbl = (route==='direct'?'direct':'flood') + (hops!=null?' · '+hops+'h':'');
  const title = est ? 'Cached path — no frame correlated to this reading, so this is the last known route, not measured on this one.' : (tip||TIPS.path);
  return `<span class="pchip ${route==='direct'?'dir':'fld'}${est?' est':''}" title="${esc(title)}">${esc(lbl)}${est?' ~':''}</span>`;
}
const fmtDbm=v=>(v<0?"\u2212":"")+Math.abs(Math.round(v))+" dBm";
function hopChip(h){ if(!h||(h.rssi==null&&h.snr==null)) return '';
  const approx=isApproxHop(h);
  const parts=[]; if(h.rssi!=null) parts.push(fmtDbm(+h.rssi)); if(h.snr!=null) parts.push('SNR '+(+h.snr).toFixed(1));
  return `<span class="pchip mut hop${approx?' approx':''}" title="${esc(approx?hopTipPush:hopTipAdvert)}">${approx?'\u2248 ':''}${esc(parts.join(' \u00b7 '))}</span>`; }
function hopLine(s){ const h=s.last_hop; if(!h||(h.rssi==null&&h.snr==null)) return '';
  const approx=isApproxHop(h);
  const bits=[]; if(h.rssi!=null) bits.push(fmtDbm(+h.rssi)); if(h.snr!=null) bits.push('SNR '+(+h.snr>0?'+':'')+(+h.snr).toFixed(1));
  if(h.route) bits.push(h.route+(h.hops!=null?' '+h.hops+'h':''));
  const srcTxt=approx?'time-matched · approx':'from advert · exact';
  return `<div class="s-hop${approx?' approx':''}" title="${esc(approx?hopTipPush:hopTipAdvert)}"><span class="hk">last hop</span> \u00b7 ${approx?'\u2248 ':''}${esc(bits.join(' \u00b7 '))} \u00b7 <span class="hsrc">${esc(srcTxt)}</span></div>`; }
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
  await loadDefaults();
  applyHash();
  window.addEventListener("hashchange", ()=>{ applyHash(); if(S.view!=="connections") DEF.fresh=false; renderApp(); if(S.view==="sensors"&&location.hash==="#add") openAdd(); });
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
    if(ev.kind==="event" && ev.cat==="signal" && ev.event==="rx"){   // live-only firehose: own ring, never in S.events
      S.rx.unshift({...ev, at:Date.now()/1000}); S.rx=S.rx.slice(0,120);
      if(S.view==="live" && LOGCATS.signal) paint();
      return;
    }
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
      ${[["console","Console"],["sensors","Nodes"],["map","Map"],["connections","Settings"],["live","Live"]].map(([x,label])=>`<a class="tab ${(x===S.view||(x==='sensors'&&S.view==='node'))?'on':''}" data-v="${x}" href="#${x}">${label}</a>`).join("")}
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
function paint(){ const v=$("#view"); if(!v) return;
  if(S.view!=="map") mapTeardown();       // free the WebGL map + its tile fetches when off the Map view
  if(S.view!=="node") nodeMapTeardown();  // and the per-node mini-map when off a node page
  ({console:vConsole,sensors:vSensors,node:vNodeDetail,connections:vConnections,live:vLive,map:vMap}[S.view]||vConsole)(v); }


// ---------------- teaching layer: lease timeline, silence resolver, provenance ---------------- //
const READ_CYCLE=60, QUIET_AFTER=2*READ_CYCLE;           // "quiet" = no reading for > ~2x the read cycle
const TIPS={
  loc:"Mesh grid resolution ~11 m — the ×10000 lat/lon encoding step, NOT a fix-accuracy estimate. The telemetry packet carries no HDOP or satellite count, so true accuracy is unknown.",
  path:"last-known path, not live reachability",
  alt:"GPS altitude drifts by tens of metres; treat it as a rough hint.",
  radio:"the mesh carries no per-push signal; this is companion-level, not per-sensor",
  trig:"A change threshold (min_delta), not a filter — the change that makes the node push. Every push carries the node's full telemetry regardless.",
  budget:"The change thresholds (min_deltas) are capped at 14 bytes. A GPS/location threshold costs 11 B, so it pairs with one small reading.",
  region:"The flood scope (region). Pushes flood to every node in it — pick the smallest scope that still reaches your companion to keep mesh airtime down.",
  window:"How long SubSense keeps the telemetry subscription alive before it auto-stops. Each subscription lasts at most ~18 h (the node's timeout), so longer windows chain renewals.",
  lease:"The renewal interval: how often SubSense re-subscribes. Shorter = more renewals and airtime, a shorter blind-spot if the node drops; one at least as long as the window needs none. Capped to the window."};
const tip=t=>`<i class="tipi" title="${esc(t)}" aria-label="${esc(t)}">i</i>`;
const hhmm=t=>new Date(t*1000).toTimeString().slice(0,5);
function leaseOf(s){
  // state: live | renewing | risk | lapsed — null when there is no lease to show.
  if(s.paused||!s.subscribed_at||!s.expires_at||!(s.expires_at>s.subscribed_at)) return null;
  const now=Date.now()/1000, a=+s.subscribed_at, e=+s.expires_at, nr=s.next_renewal_at?+s.next_renewal_at:null;
  const pct=x=>Math.max(0,Math.min(100,(x-a)/(e-a)*100));
  const inWin=nr!=null&&now>=nr&&now<e, unreach=s.reachable===false;
  const state=now>=e?'lapsed':(inWin&&unreach?'risk':(inWin?'renewing':'live'));
  return {state,a,e,nr,now:pct(now),win:nr!=null?pct(nr):null,left:Math.max(0,e-now),
          heard:s.last_heard?ago(s.last_heard)+' ago':null};
}
function dur(sec){ sec=Math.max(0,Math.round(sec)); return sec<60?sec+'s':sec<3600?Math.round(sec/60)+'m':(sec/3600).toFixed(1)+'h'; }
function leaseBar(s, compact){
  const L=leaseOf(s); if(!L) return '';
  const lab={live:'Live',renewing:'Renewing',risk:'Renewal at risk',lapsed:'Lapsed'}[L.state];
  const text=L.state==='lapsed'?`subscription · expired ${hhmm(L.e)}`
    :`subscription · ${L.nr?`renews ${hhmm(L.nr)} · `:''}expires ${hhmm(L.e)}`;
  const track=`<div class="ls-track"><div class="ls-steady" style="width:${(L.win!=null&&L.state!=='lapsed'?L.win:100).toFixed(1)}%"></div>${L.win!=null&&L.state!=='lapsed'?`<div class="ls-win" style="left:${L.win.toFixed(1)}%;width:${(100-L.win).toFixed(1)}%"></div>`:''}<div class="ls-now" style="left:${L.now.toFixed(1)}%"></div></div>`;
  if(compact) return `<div class="lease ${L.state} compact" title="${esc(lab+' — '+text)}">${track}<div class="ls-text">${esc(text)}</div></div>`;
  const cap={live:`renews in ${dur(L.nr?L.nr-Date.now()/1000:L.left)}${L.heard?' · heard '+L.heard:''}`,
    renewing:'in the renewal window · SubSense re-subscribes and the bar resets on success',
    risk:`node not answering inside the renewal window · ~${dur(L.left)} to lapse`,
    lapsed:'the node stopped pushing · SubSense re-subscribes when it is next heard'}[L.state];
  return `<div class="lease ${L.state}"><div class="ls-state">${lab}</div>${track}
    <div class="ls-ticks"><span class="l">${hhmm(L.a)} subscribed</span>${L.win!=null&&L.state!=='lapsed'?`<span style="left:${L.win.toFixed(1)}%">renews ${hhmm(L.nr)}</span>`:''}<span class="r">${L.state==='lapsed'?'expired':'expires'} ${hhmm(L.e)}</span></div>
    <div class="ls-cap">${esc(text)} <span class="ls-sub">· ${esc(cap)}</span> ${tip('A subscription is a lease: the node pushes only until it expires. The hatched band is the renewal window where SubSense re-subscribes.')}</div></div>`;
}
function leaseStrip(s){
  const L=leaseOf(s); if(!L) return {strip:'',label:''};
  const lapsed=L.state==='lapsed', win=L.win!=null&&!lapsed;
  const text=lapsed?`expired ${hhmm(L.e)}`:`${L.nr?`renews ${hhmm(L.nr)} · `:''}expires ${hhmm(L.e)}`;
  const strip=`<div class="lease-strip ${cls(L.state)}" title="${esc('subscription · '+text)}" aria-hidden="true"><div class="ls-steady" style="width:${(win?L.win:100).toFixed(1)}%"></div>${win?`<div class="ls-win" style="left:${L.win.toFixed(1)}%;width:${(100-L.win).toFixed(1)}%"></div>`:''}<div class="ls-now" style="left:${L.now.toFixed(1)}%"></div></div>`;
  const word={risk:'at risk',lapsed:'lapsed'}[L.state];
  const lab=word?word:(L.nr?`renews ${hhmm(L.nr)}`:'');
  const label=lab?`<span class="nc-lease ${cls(L.state)}" title="${esc('subscription · '+text)}">${esc(lab)}</span>`:'';
  return {strip,label};
}
function quietOf(s){
  // Silence is normal in push mode, so a healthy quiet node shows NOTHING. Only
  // surface the two exceptions worth knowing — never call it "offline".
  if(s.paused||!s.subscribed) return null;
  if(s.reachable===false)
    return {msg:'not answering commands',
      note:'Our recent commands (poll / subscribe) got no reply — an uplink fact only. The node may still be alive and heard (see "last heard"); SubSense does not guess why. Request a reading to re-test.'};
  const ws=s.watches||[], locOnly=ws.length>0&&ws.every(w=>w.type_key==='location');
  if(s.gps_fix===false&&locOnly)
    return {msg:"no GPS fix — location watch can't fire",
      note:"A location-only watch triggers on movement, but with no fix the position reads 0,0 so the distance is always 0 m. Battery/temperature still come back on a reading request."};
  return null;
}
function quietBlock(s, compact){
  const q=quietOf(s); if(!q) return '';
  return `<div class="quiet warn${compact?' compact':''}" title="${esc(q.note)}"><span class="q-dot"></span><span class="q-head">${esc(q.msg)}</span></div>`;
}
function locProv(s){
  const path=pathChip(s.route, s.hops, s.path_src, TIPS.path);
  return path;
}
const altChip=()=>`<span class="pchip warn" title="${esc(TIPS.alt)}">low-confidence</span>`;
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
        : 'No companion radio. Connect one from Settings to start listening.'}</div>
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
       <div class="lbl">Companion radio — last packet (any node) ${tip(TIPS.radio)}</div>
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
  const path=pathChip(s.route, s.hops, s.path_src);
  const lit=(Date.now()-(S.litAt[s.pubkey]||0))<1500?' lit':'';
  let body, side;
  if(loc){
    body=`<div class="nc-coords">${(+loc.value.latitude).toFixed(4)}, ${(+loc.value.longitude).toFixed(4)}</div>
      ${(loc.value.altitude!=null||s.scope)?`<div class="nc-sub">${loc.value.altitude!=null?'alt '+(+loc.value.altitude).toFixed(0)+' m':''}${(loc.value.altitude!=null&&s.scope)?' · ':''}${s.scope?esc(s.scope):''}</div>`:''}
      <div class="nc-prov">${locProv(s)}${loc.value.altitude!=null?altChip():''}</div>`;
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
  const LS=leaseStrip(s);
  return `<a class="ncard${lit}" href="#node/${encodeURIComponent(s.pubkey)}">${LS.strip}
    <div class="nc-id"><span class="dot ${dotc}"></span><span class="nm">${esc(s.name||s.pubkey.slice(0,8))}</span>${path}${LS.label}</div>
    ${body}
    ${quietBlock(s,true)}
    <div class="nc-side">${sideHtml}<div class="nc-when">${when}</div></div>
    <div class="nc-foot"><span class="trigline"><span class="trig">push</span> ${watchTxt}</span><span>${unreach?'<span style="color:var(--amber)">not answering commands</span>':(paused?'paused':'')}</span></div>
  </a>`;
}
function feedRow(e){
  const t=new Date((e.at||Date.now()/1000)*1000).toTimeString().slice(0,8);
  const name=(S.status.sensors.find(s=>samePub(s.pubkey,e.pubkey))||{}).name || (e.pubkey||'').slice(0,10) || (e.event==='rx'?'mesh':'');
  if(e.kind==="reading"){ const rs=e.readings||[]; const r0=rs[0]||{}, st=e.status||{};
    const detail=rs.map(x=>x.type_key==='location'&&x.value?`${x.value.latitude}, ${x.value.longitude}`:`${x.type_key} ${fmtVal(x.value)}`).join('   ·   ');
    const scope=e.scope!=null?e.scope:st.scope;
    const route=e.route!=null?e.route:(st.route||r0.route);
    const hops=e.hops!=null?e.hops:st.hops;
    const lh=e.last_hop||(e.status&&e.status.last_hop)||null;   // signal rides on the row itself
    const meta2=`${hopChip(lh)}${scope?`<span class="m-scope">${esc(scope)}</span>`:''}${pathChip(route, hops, e.path_src)}`;
    return `<div class="lr" ${rowAtt(e)}><span class="t">${t}</span><span class="pay"><b style="color:var(--text);font-weight:500">${esc(name)}</b> &nbsp;${esc(detail)}</span><span class="meta2">${meta2}</span><span class="ev ${r0.source==='poll'?'poll':'push'}"><span class="ar in">↓</span>${esc(evLabel(r0.source||'push'))}</span></div>`; }
  const inc=IN_EVENTS.has(e.event);
  const sig=rowCat(e)==="signal"?" sig":"";
  return `<div class="lr${sig}" ${rowAtt(e)}><span class="t">${t}</span><span class="pay"><b style="color:var(--text);font-weight:500">${esc(name)}</b> &nbsp;${esc(e.detail||'')}</span><span class="meta2">${hopChip(evHop(e))}</span><span class="ev ${cls(e.event)}"><span class="ar ${inc?'in':'out'}">${inc?'↓':'↑'}</span>${esc(evLabel(e.event))}</span></div>`;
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
  const lh=evHop(e)||st.last_hop||null;
  if(lh && (lh.rssi!=null||lh.snr!=null)){
    const ap=lh.src==='push', p=[];
    if(lh.rssi!=null) p.push(fmtDbm(+lh.rssi));
    if(lh.snr!=null) p.push('SNR '+(+lh.snr>0?'+':'')+(+lh.snr).toFixed(1));
    if(lh.route) p.push(lh.route+(lh.hops!=null?` · ${lh.hops} hop${lh.hops===1?'':'s'}`:''));
    facts.push(['Last hop', (ap?'\u2248 ':'')+p.join(' · ')+(ap?"  — time-matched to the push (\u00b13 s, approximate)":"  — from the node's advert (exact)")]);
  }
  if(e.cat==='signal') facts.push(['Category', "Signal — radio observation (companion's ear, last hop only)"]);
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
  const path=pathChip(s.route, s.hops, s.path_src);
  let sum;
  if(loc) sum=`<span class="mono">${(+loc.value.latitude).toFixed(4)}, ${(+loc.value.longitude).toFixed(4)}</span>`;
  else if(metric){ const t=S.types.find(x=>x.key===metric.type_key)||{}; sum=`<span class="mono">${esc(fmtVal(metric.value))}${t.unit?' '+esc(t.unit):''}</span> <span class="nr-k">${esc(readingLabel(metric.type_key))}</span>`; }
  else sum=`<span class="nr-k">${paused?'paused':'waiting for a reading'}</span>`;
  const bz=S.pending[pendKey(s.pubkey,"sub")];
  if(bz) sum=`<span class="nr-pending"><span class="spin"></span>${esc(bz)}</span>`;   // subscribing… / pausing… / re-subscribing…
  const go=`location.hash='node/'+encodeURIComponent('${s.pubkey}')`;
  return `<div class="nrow" role="button" tabindex="0" onclick="${go}" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();${go}}">
    <span class="dot ${dotc}"></span>
    <span class="nr-name">${esc(s.name||s.pubkey.slice(0,8))}</span>
    ${path}
    <span class="nr-sum">${sum}</span>
    <span class="nr-heard">${s.last_heard?ago(s.last_heard)+' ago':'—'}</span>
    ${actBtn(s,'poll','Request','Pull a reading now','small')}
    ${subswHtml(s,true)}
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
    Object.values(byTs).forEach(g=>{ const m=meta[String(Math.round(g.at))]||[];
      // m = [scope,route,hops,snr,rssi,hop_src]: the last-hop signal rides with
      // the row, so each activity carries its own measurement (no load-time match).
      const snr=m[3], rssi=m[4];
      const last_hop=(snr!=null||rssi!=null)?{snr,rssi,route:m[1],hops:m[2],src:m[5]||'push',at:g.at}:null;
      const e={kind:'reading',pubkey:pub,at:g.at,readings:g.readings,scope:m[0],route:m[1],hops:m[2],path_src:m[6],last_hop};
      seen.add(keyOf(e)); out.push(e); });
    (h._events||[]).forEach(row=>{
      // row = [ts,event,detail,snr,rssi,route,hops,hop_src]: an over-the-air event
      // (advert = exact, subscribe/renew reply = approx) carries its own last-hop
      // signal; control events have the trailing fields null.
      const snr=row[3], rssi=row[4];
      const last_hop=(snr!=null||rssi!=null)?{snr,rssi,route:row[5],hops:row[6],src:row[7]||'advert',at:row[0]}:null;
      const e={kind:'event',pubkey:pub,at:row[0],event:row[1],detail:row[2],last_hop};
      seen.add(keyOf(e)); out.push(e); });
  });
  S.events.forEach(e=>{ if(!(pubs||[]).some(p=>samePub(p,e.pubkey))) return; const k=keyOf(e); if(!seen.has(k)){ seen.add(k); out.push(e); } });
  out.sort((a,b)=>(b.at||0)-(a.at||0));
  const top=out.slice(0, limit||120);
  top.forEach(e=>{ if(e._id==null) e._id='h_'+Math.round((e.at||0)*1000)+'_'+(e.kind==='event'?(e.event||'ev'):'r'); S.detailEvents[e._id]=e; });
  return top;
}
function ndSec(label, body, extra){ return `<section class="nd-sec"><div class="nd-sec-h"><span>${label}</span>${extra||''}</div>${body}</section>`; }
function fmtMin(m){ m=Math.round(m); return m>=120&&m%60===0?(m/60)+" h":m+" min"; }
function fmtUntil(ts){ const d=new Date(ts*1000), M=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return d.getDate()+" "+M[d.getMonth()]+" "+String(d.getHours()).padStart(2,"0")+":"+String(d.getMinutes()).padStart(2,"0"); }
function vNodeDetail(v){
  const s=(S.status.sensors||[]).find(x=>samePub(x.pubkey,S.nodePub));
  if(!s){ nodeMapTeardown(); v.innerHTML=`<a class="back" href="#sensors">← Nodes</a><div class="empty">Node not found — it may have been removed.</div>`; return; }
  if(S._histNode!==s.pubkey){ S._histNode=s.pubkey; ensureHistory(s.pubkey,true); } else { ensureHistory(s.pubkey); }
  const evs=eventLog([s.pubkey], 20);
  const rs=S.readings[s.pubkey]||[];
  const loc=rs.find(r=>r.type_key==='location'&&r.value&&r.value.latitude!=null);
  const pos=sensorPos(s);   // live reading or last-known history fix — gates the mini-map
  const metrics=rs.filter(r=>r!==loc&&r.value!=null);
  const paused=s.paused, unreach=!paused&&s.reachable===false;
  const dotc=paused?'off':(unreach?'warn':(s.subscribed?'ok':'warn'));
  const watchedKeys=(s.watches||[]).map(w=>w.type_key);
  const rideAlong=metrics.filter(r=>!watchedKeys.includes(r.type_key)).map(r=>readingLabel(r.type_key).toLowerCase());
  const heard=s.last_heard?`<span class="prov ${s.last_source==='poll'?'poll':''}"><span class="pd"></span>${esc(s.last_source||'push')}</span><span class="sep">·</span>${ago(s.last_heard)} ago`:'waiting for a change';
  const state=paused?'paused':(unreach?'not answering commands':(s.subscribed?(s.confirmed?'subscribed · reachable':'subscribed · awaiting first push'):'connecting…'));
  const ident=`<div class="s-top"><div class="s-name"><span class="dot ${dotc}"></span>${esc(s.name||s.pubkey.slice(0,8))}</div></div>
    <div class="s-meta"><span class="key">${esc(s.pubkey.slice(0,12))}</span><span class="role">${esc(s.role||'admin')}</span><span class="sep">·</span><span>${esc(state)}</span>${unreach?`<span class="oor">since ${ago(s.unreachable_since)} ago</span>`:''}<span class="sep">·</span>${heard}${pathChip(s.route, s.hops, s.path_src, TIPS.path)}${scopeChip(s)}</div>${hopLine(s)}`;
  const LS=leaseStrip(s), LL=leaseOf(s);
  // WI-3: a lease we believe is active but that no push has confirmed reads "Assumed",
  // not "Live" — our bookkeeping is not the node's state until a push backs it up.
  const assumed=s.subscribed&&!s.confirmed&&LL&&LL.state!=='lapsed';
  const lcap=LL?(LL.state==='lapsed'?`expired ${hhmm(LL.e)}`:`${assumed?'no push yet · ':''}${LL.nr?`renews ${hhmm(LL.nr)} · `:''}expires ${hhmm(LL.e)}`):'';
  const lstate=LL?(assumed?'Assumed':{live:'Live',renewing:'Renewing',risk:'Renewal at risk',lapsed:'Lapsed'}[LL.state]):'';
  const capline=lcap?`<div class="nd-lcap ${cls(LL.state)}"><b>${esc(lstate)}</b><span>${esc(lcap)}</span>${tip('A subscription is a lease: the node pushes only until it expires. The hatched band along the top edge is the renewal window where SubSense re-subscribes.')}</div>`:'';
  const readout=`<div class="s-readout nd-readout">
      ${loc?`<div class="coords">${(+loc.value.latitude).toFixed(4)}, ${(+loc.value.longitude).toFixed(4)}${loc.value.altitude!=null?`<span class="alt">alt ${(+loc.value.altitude).toFixed(0)} m</span>`:''}${watchedKeys.includes('location')?'<span class="trig">triggers push</span>':''} ${tip(TIPS.loc)}</div><div class="s-prov">${loc.value.altitude!=null?altChip():''}</div>`:''}
      ${pos?'<div id="nodemap-slot" class="nodemap"></div>':''}
      ${metrics.length?`<div class="metrics">${metrics.map(r=>{const t=S.types.find(x=>x.key===r.type_key)||{};const trg=watchedKeys.includes(r.type_key)?' <span class="trig">triggers push</span>':'';return `<span>${esc(r.type_key)} <b>${esc(fmtVal(r.value))}${t.unit?' '+esc(t.unit):''}</b>${trg}</span>`;}).join('')}</div>`:''}
      ${rs.length&&rideAlong.length?`<div class="s-ride">${rideAlong.join(' &amp; ')} carry no trigger of their own — they refresh with the last push or poll.</div>`:''}
      ${!rs.length?"<div class=\"s-nodata\">No reading yet — it arrives when a watched value crosses its threshold, or when you request one.</div>":''}
    </div>`;
  const cfgline=s.duration_secs?`<div class="nd-cfg">renews every ${esc(fmtMin(s.duration_secs/60))}<span class="sep">·</span>${s.track_until?`tracking until ${esc(fmtUntil(s.track_until))}`:'tracking indefinitely'}</div>`:'';
  const sub=`<div class="nd-subhead">${subswHtml(s,false)}${capline}</div>${cfgline}
    ${quietBlock(s,false)}
    ${airtimeMeter(s)}
    ${(function(){const al=airtimeLoad(s);return al?`<div class="airt-load" title="Measured from the pushes actually received over a sliding window — not a guess about the node. Says only that the observed rate is high for the radio; a high-duty node may be fine.">${esc(al)}</div>`:'';})()}
    <div class="s-watchhead">Push trigger <span class="bz">${s.budget_used||0}/14 B</span></div>
    <div class="s-watches">${(s.watches||[]).map(w=>`<div class="watch"><span class="wn">${esc(readingLabel(w.type_key))}</span><span class="wt">${w.type_key==='location'?'moves ≥ '+esc(w.threshold):'Δ ≥ '+esc(w.threshold)}</span><span class="wto">→ ${esc(watchTarget(w.type_key))}</span></div>`).join("")||'<div class="empty plain">no watches</div>'}</div>
    <div class="s-foot">
      ${actBtn(s,'poll','Request reading <span class="tag poll">poll</span>',"Pull the node's full telemetry now")}
      ${(unreach || (!paused && !s.subscribed))
        ? actBtn(s,'discover_path','Re-discover path','Reset the stored route so the next exchange re-learns a path') : ''}
      ${paused ? '<span class="s-recover paused">Paused — no live pushes. Pull a value on demand with Request reading.</span>'
        : unreach ? '<span class="s-recover">No reply to recent commands. Try Request reading, or reset the route; SubSense keeps retrying.</span>'
        : !s.subscribed ? '<span class="s-recover">Not subscribed yet — SubSense is (re)connecting. You can still Request a reading now.</span>'
        : ''}
      <span class="s-foot-r">
        <button type="button" class="lnk" onclick="openEdit('${s.pubkey}')">Edit</button>
        <span class="dvdr">·</span>
        <button type="button" class="lnk del" onclick="removeSensor('${s.pubkey}')">Remove</button>
      </span>
    </div>`;
  v.innerHTML=`<a class="back" href="#sensors">← Nodes</a>
   <section class="nd-sec nd-top${LS.strip?' has-lease':''}">${LS.strip}${ident}${sub}</section>
   ${ndSec('Readout', readout)}
   ${ndSec('Trends <span class="bz">last 7 days</span>', trendsSection(s.pubkey))}
   ${ndSec(`Events <span class="bz">${evs.length}</span>`, evs.length?`<div class="log feed">${evs.map(feedRow).join("")}</div>`:'<div class="empty">No events yet — they appear here as the node pushes, or when you request a reading.</div>', '<a href="#live">Open live</a>')}`;
  if(pos) mountNodeMap(s.pubkey); else nodeMapTeardown();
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
      <button class="subsw ${paused?'off':'on'}" role="switch" aria-checked="${!paused}" onclick="toggleSub('${s.pubkey}',${paused?1:0},this)" title="${paused?'Subscription off — turn on to receive pushes':'Subscription on — turn off to stop the push'}">
        <span class="track"><span class="knob"></span></span><span class="swlbl">${paused?'paused':(s.subscribed?'subscribed':'connecting…')}</span>
      </button>
    </div>
    <div class="s-meta"><span class="key">${esc(s.pubkey.slice(0,12))}</span><span class="role">${esc(s.role||'admin')}</span>${scopeChip(s)}${pathChip(s.route, s.hops, s.path_src, TIPS.path)}<span class="sep">·</span>${heard}${unreach?`<span class="sep">·</span><span class="oor">not answering commands · ${ago(s.unreachable_since)}</span>`:''}</div>
    ${leaseBar(s,false)}${quietBlock(s,false)}
    <div class="s-readout">
      ${loc?`<div class="coords">${(+loc.value.latitude).toFixed(4)}, ${(+loc.value.longitude).toFixed(4)}${loc.value.altitude!=null?`<span class="alt">alt ${(+loc.value.altitude).toFixed(0)} m</span>`:''}${watchedKeys.includes('location')?'<span class="trig">triggers push</span>':''}</div><div class="s-prov">${locProv(s)}${loc.value.altitude!=null?altChip():''}</div>`:''}
      ${metrics.length?`<div class="metrics">${metrics.map(r=>{const t=S.types.find(x=>x.key===r.type_key)||{};const trg=watchedKeys.includes(r.type_key)?' <span class="trig">triggers push</span>':'';return `<span>${esc(r.type_key)} <b>${esc(fmtVal(r.value))}${t.unit?' '+esc(t.unit):''}</b>${trg}</span>`;}).join('')}</div>`:''}
      ${rs.length&&rideAlong.length?`<div class="s-ride">The node sends all of these on every push; ${rideAlong.join(' &amp; ')} carry no trigger of their own, so they refresh only with the last push or poll.</div>`:''}
      ${!rs.length?"<div class=\"s-nodata\">No reading yet — it arrives when a watched value crosses its threshold, or when you request one. Each push then carries the node's full telemetry.</div>":''}
    </div>
    <div class="s-watchhead">Push trigger <span class="bz">${s.budget_used||0}/14 B</span></div>
    <div class="s-watchnote">What makes the node send. Each push carries its full telemetry, so you receive every reading above — you only choose which change triggers a send.</div>
    <div class="s-watches">${(s.watches||[]).map(w=>`<div class="watch"><span class="wn">${esc(readingLabel(w.type_key))}</span><span class="wt">${w.type_key==='location'?'moved ≥ '+esc(w.threshold):'Δ ≥ '+esc(w.threshold)}</span><span class="wto">→ ${esc(watchTarget(w.type_key))}</span></div>`).join("")||'<div class="empty plain">no watches</div>'}</div>
    <div class="s-foot">
      ${actBtn(s,'poll','Request reading <span class="tag poll">poll</span>',"Pull the node's full telemetry now")}
      ${(unreach || (!paused && !s.subscribed))
        ? actBtn(s,'discover_path','Re-discover path','Reset the stored route so the next exchange re-learns a path') : ''}
      ${paused ? '<span class="s-recover paused">Paused — no live pushes. Pull a value on demand with Request reading.</span>'
        : unreach ? '<span class="s-recover">No reply to recent commands. Try Request reading, or reset the route; SubSense keeps retrying.</span>'
        : !s.subscribed ? '<span class="s-recover">Not subscribed yet — SubSense is (re)connecting. You can still Request a reading now.</span>'
        : ''}
      <span class="s-foot-r">
        <button type="button" class="lnk" onclick="openEdit('${s.pubkey}')">Edit</button>
        <span class="dvdr">·</span>
        <button type="button" class="lnk del" onclick="removeSensor('${s.pubkey}')">Remove</button>
      </span>
    </div>
  </div>`;
}

// ---------------- live ---------------- //
function rowAtt(e){ return e._id==null?'':`role="button" tabindex="0" onclick="showEvent('${e._id}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();showEvent('${e._id}')}"`; }

// ================= Map view — MapLibre GL, themed vector basemap ================= //
// The map is a persistent WebGL instance that must outlive the periodic paint() and the
// WS-driven re-renders (which do NOT rebuild #view). It is rebuilt only when #view is torn
// down (theme toggle / nav) or the theme changes; mapTeardown() frees it when the user
// leaves the Map view. Markers, track and liveness colours are ours — only the basemap
// tiles load from the configured provider. The library is loaded lazily on first open.
const MAPLIBRE_JS="https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl.js";
const MAPLIBRE_CSS="https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl.css";
const MAP_STYLE_FALLBACK={light:"https://basemaps.cartocdn.com/gl/positron-gl-style/style.json",
                         dark:"https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json"};
let MAP=null, MARKERS={}, MAP_THEME=null, _mlibP=null;
function mapStyleUrl(){ const d=S.defaults||{}, t=curTheme();
  return (t==="light"?d.map_style_light:d.map_style_dark) || MAP_STYLE_FALLBACK[t]; }
function loadMapLibre(){ if(window.maplibregl) return Promise.resolve();
  if(_mlibP) return _mlibP;
  _mlibP=new Promise((res,rej)=>{
    const css=document.createElement("link"); css.rel="stylesheet"; css.href=MAPLIBRE_CSS; document.head.appendChild(css);
    const s=document.createElement("script"); s.src=MAPLIBRE_JS; s.async=true;
    s.onload=()=>res(); s.onerror=()=>{ _mlibP=null; rej(new Error("map library failed to load")); };
    document.head.appendChild(s); });
  return _mlibP; }
function mapTeardown(){ if(MAP){ try{MAP.remove();}catch(_){} } MAP=null; MARKERS={}; MAP_THEME=null; }
// A node's position: the live location reading if we have one, else the last fix in
// its loaded history (marked stale — "last seen", never shown as live). Push-first honest:
// a quiet tracker still shows where it was, clearly aged.
function sensorPos(s){
  const rs=S.readings[s.pubkey]||s.last_readings||[];
  const live=rs.find(r=>r.type_key==="location"&&r.value&&r.value.latitude!=null&&r.value.longitude!=null);
  if(live){ const lat=+live.value.latitude, lon=+live.value.longitude;
    if(isFinite(lat)&&isFinite(lon)&&!(lat===0&&lon===0)) return {lat,lon,ts:live.at||s.last_heard,stale:false}; }
  const ll=s.last_location;   // {lat,lon,ts} from status — seeded from history, no per-node fetch
  if(ll&&ll.lat!=null&&ll.lon!=null){ const lat=+ll.lat, lon=+ll.lon;
    if(isFinite(lat)&&isFinite(lon)&&!(lat===0&&lon===0)) return {lat,lon,ts:ll.ts,stale:true}; }
  const rows=(S.history[s.pubkey]||{}).location||[];   // tertiary: already-loaded history (node page)
  for(let i=rows.length-1;i>=0;i--){ const lat=+rows[i][1], lon=+rows[i][2];   // [ts,lat,lon,alt,source]
    if(isFinite(lat)&&isFinite(lon)&&!(lat===0&&lon===0)) return {lat,lon,ts:rows[i][0],stale:true}; }
  return null; }
function gpsNodes(){ const out=[]; ((S.status&&S.status.sensors)||[]).forEach(s=>{
    const p=sensorPos(s); if(!p) return;
    out.push({pub:s.pubkey, s, lat:p.lat, lon:p.lon, ts:p.ts, stale:p.stale, name:s.name||s.pubkey.slice(0,8)}); });
  return out; }
function nodeState(s){ const paused=s.paused, unreach=!paused&&s.reachable===false;
  return paused?"off":(unreach?"warn":(s.subscribed?"ok":"warn")); }
function markerEl(g, bare){ const el=document.createElement("div");
  el.className="mapmk "+nodeState(g.s)+(g.stale?" stale":"");
  const age=g.ts?ago(g.ts)+" ago":"";
  el.title=g.stale?`${g.name} — last seen ${age}`
    :`${g.name} — ${g.s.last_heard?(g.s.last_source||"push")+" "+age:"no reading yet"}`;
  if(!bare) el.innerHTML=`<span class="mk-nm">${esc(g.name)}</span>`;   // named chip on the global map; bare dot on the node's own map
  el.onclick=()=>{ location.hash="node/"+encodeURIComponent(g.pub); };
  return el; }
function vMap(v){
  const haveWrap=!!v.querySelector("#mapwrap"), themeChanged=MAP_THEME&&MAP_THEME!==curTheme();
  if(!haveWrap || themeChanged){
    mapTeardown();
    v.innerHTML=`<div class="mapview">
      <div class="vhead"><h2>Map</h2><span class="vsub">GPS nodes at their latest position · click a marker to open the node</span></div>
      <div id="mapwrap"><div id="map"></div>
        <div class="maplegend"><span class="lg"><i class="d ok"></i>live</span><span class="lg"><i class="d warn"></i>awaiting / unreachable</span><span class="lg"><i class="d off"></i>paused</span></div>
        <div id="mapmsg" class="mapmsg hide"></div>
      </div>
      <div class="mapfoot">Basemap tiles load from the provider set in <a href="#connections">Settings</a> — everything else stays local.</div>
    </div>`;
  }
  // quiet nodes place from status.last_location (seeded from history backend-side) — no per-node history fetch here
  const gps=gpsNodes();
  loadMapLibre().then(()=>{ ensureMap(); updateMapData(gps); })
    .catch(e=>mapMsg("Couldn’t load the map library (offline?). "+esc(e.message)));
}
function mapMsg(html){ const m=$("#mapmsg"); if(!m) return; if(html){ m.innerHTML=html; m.classList.remove("hide"); } else m.classList.add("hide"); }
function ensureMap(){ const el=$("#map"); if(!el||!window.maplibregl) return;
  if(MAP && MAP.getContainer()===el) return;
  mapTeardown();
  MAP_THEME=curTheme();
  MAP=new maplibregl.Map({container:el, style:mapStyleUrl(), attributionControl:true, dragRotate:false, pitchWithRotate:false});
  MAP.addControl(new maplibregl.NavigationControl({showCompass:false}), "top-right");
  MAP._fitted=false;
  MAP.on("load", ()=>updateMapData(gpsNodes()));
  MAP.on("error", ()=>{});   // a bad tile/style URL shouldn't spam the console; markers still show
}
function updateMapData(gps){ if(!MAP) return; gps=gps||gpsNodes();
  mapMsg(gps.length?"":"No GPS nodes yet — a node appears here once it pushes a location fix.");
  const seen={};
  gps.forEach(g=>{ seen[g.pub]=1; let m=MARKERS[g.pub];
    if(!m){ m=new maplibregl.Marker({element:markerEl(g)}).setLngLat([g.lon,g.lat]).addTo(MAP); MARKERS[g.pub]=m; }
    else { m.setLngLat([g.lon,g.lat]); const ne=markerEl(g); const old=m.getElement(); old.className=ne.className; old.title=ne.title; } });
  Object.keys(MARKERS).forEach(p=>{ if(!seen[p]){ MARKERS[p].remove(); delete MARKERS[p]; } });
  if(!MAP._fitted && gps.length){ fitMap(gps); MAP._fitted=true; }
}
function fitMap(gps){ if(!MAP) return;
  if(gps.length===1){ MAP.jumpTo({center:[gps[0].lon,gps[0].lat], zoom:13}); return; }
  const b=new maplibregl.LngLatBounds(); gps.forEach(g=>b.extend([g.lon,g.lat]));
  MAP.fitBounds(b,{padding:70, maxZoom:15, duration:0}); }

// ----- Per-node mini-map + track (node-detail page). A SEPARATE persistent map from the
// global one; vNodeDetail replaces #view wholesale on every paint, so the map element is kept
// in a JS var and re-attached (not rebuilt) to the fresh slot, preserving the WebGL context,
// the user's pan/zoom, and avoiding a tile re-fetch every 30 s. -----
let NODEMAP=null, NODEMAP_EL=null, NODEMAP_PUB=null, NODEMAP_THEME=null, NODEMARK=null;
function cssVar(n){ return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }
function nodeMapTeardown(){ if(NODEMAP){ try{NODEMAP.remove();}catch(_){} } NODEMAP=null; NODEMAP_EL=null; NODEMAP_PUB=null; NODEMAP_THEME=null; NODEMARK=null; }
const TRACK_WIN_S=24*3600, TRACK_MAX=400, TRACK_MIN_M=8;   // drawn track: last 24 h, ≤400 pts, drop <8 m jitter
function metresBetween(aLat,aLon,bLat,bLon){ const R=6371000, d=Math.PI/180;
  const s=Math.sin((bLat-aLat)*d/2)**2 + Math.cos(aLat*d)*Math.cos(bLat*d)*Math.sin((bLon-aLon)*d/2)**2;
  return 2*R*Math.asin(Math.min(1,Math.sqrt(s))); }
function nodeTrack(pub){ const h=S.history[pub], rows=(h&&h.location)||[];   // [ts,lat,lon,alt,source] → [lon,lat]
  const cutoff=Date.now()/1000 - TRACK_WIN_S;
  let pts=[];
  for(const r of rows){ if(r[0]<cutoff) continue;
    const lat=+r[1], lon=+r[2];
    if(!isFinite(lat)||!isFinite(lon)||(lat===0&&lon===0)) continue;
    if(pts.length){ const p=pts[pts.length-1]; if(metresBetween(p[1],p[0],lat,lon)<TRACK_MIN_M) continue; }   // skip GPS jitter
    pts.push([lon,lat]); }
  if(pts.length>TRACK_MAX){ const stride=Math.ceil(pts.length/TRACK_MAX), out=[];   // decimate, keep the last fix
    for(let i=0;i<pts.length;i+=stride) out.push(pts[i]);
    if(out[out.length-1]!==pts[pts.length-1]) out.push(pts[pts.length-1]);
    pts=out; }
  return pts; }
function mountNodeMap(pub){
  const slot=$("#nodemap-slot"); if(!slot) return;
  loadMapLibre().then(()=>{
    const slot2=$("#nodemap-slot"); if(!slot2) return;               // view changed while loading
    const g=gpsNodes().find(x=>x.pub===pub); if(!g){ nodeMapTeardown(); return; }
    const theme=curTheme();
    if(NODEMAP && (NODEMAP_PUB!==pub || NODEMAP_THEME!==theme)) nodeMapTeardown();
    if(!NODEMAP){
      NODEMAP_EL=document.createElement("div"); NODEMAP_EL.className="nodemap-canvas";
      slot2.appendChild(NODEMAP_EL); NODEMAP_PUB=pub; NODEMAP_THEME=theme;
      NODEMAP=new maplibregl.Map({container:NODEMAP_EL, style:mapStyleUrl(), attributionControl:true, dragRotate:false, pitchWithRotate:false, scrollZoom:false});
      NODEMAP.addControl(new maplibregl.NavigationControl({showCompass:false}), "top-right");
      NODEMAP._fit=0;
      NODEMAP.on("load", ()=>updateNodeMap(pub));
      NODEMAP.on("error", ()=>{});
    } else if(NODEMAP_EL.parentNode!==slot2){
      slot2.appendChild(NODEMAP_EL); NODEMAP.resize();   // re-attach the surviving map to the rebuilt slot
    }
    if(NODEMAP.isStyleLoaded()) updateNodeMap(pub);
  }).catch(()=>{ const s=$("#nodemap-slot"); if(s&&!s.querySelector(".nodemap-canvas")) s.innerHTML='<div class="nodemap-msg">Map unavailable offline.</div>'; });
}
function updateNodeMap(pub){ if(!NODEMAP) return;
  const g=gpsNodes().find(x=>x.pub===pub); if(!g) return;
  if(!NODEMARK){ NODEMARK=new maplibregl.Marker({element:markerEl(g,true)}).setLngLat([g.lon,g.lat]).addTo(NODEMAP); }
  else { NODEMARK.setLngLat([g.lon,g.lat]); const ne=markerEl(g,true), old=NODEMARK.getElement(); old.className=ne.className; old.title=ne.title; }
  const track=nodeTrack(pub); setNodeTrack(track);
  if(!NODEMAP._fit){ fitNode(g,track); NODEMAP._fit=(track.length>1?2:1); }
  else if(NODEMAP._fit===1 && track.length>1){ fitNode(g,track); NODEMAP._fit=2; }   // re-fit once history arrives
}
function setNodeTrack(pts){ if(!NODEMAP) return;
  if(!NODEMAP.isStyleLoaded()){ NODEMAP.once("idle", ()=>setNodeTrack(pts)); return; }
  const data={type:"Feature",geometry:{type:"LineString",coordinates:pts.length>1?pts:[]}};
  const src=NODEMAP.getSource("track");
  if(src){ src.setData(data); return; }
  NODEMAP.addSource("track",{type:"geojson",data});
  NODEMAP.addLayer({id:"track-line",type:"line",source:"track",
    layout:{"line-cap":"round","line-join":"round"},
    paint:{"line-color":cssVar("--accent")||"#4788e6","line-width":2.5,"line-opacity":.85}}); }
function fitNode(g,track){ if(!NODEMAP) return;
  if(track&&track.length>1){ const b=new maplibregl.LngLatBounds(); track.forEach(p=>b.extend(p)); b.extend([g.lon,g.lat]); NODEMAP.fitBounds(b,{padding:{top:40,right:54,bottom:34,left:34},maxZoom:16,duration:0}); }
  else NODEMAP.jumpTo({center:[g.lon,g.lat],zoom:14}); }

function vLive(v){
  let evs=eventLog((S.status.sensors||[]).map(s=>s.pubkey), 150).filter(e=>LOGCATS[rowCat(e)]);
  if(LOGCATS.signal) evs=evs.concat(S.rx).sort((x,y)=>(y.at||0)-(x.at||0)).slice(0,200);
  const chips=[["reading","Readings"],["control","Control"],["signal","Signal"]].map(([k,l])=>`<button type="button" class="catchip${LOGCATS[k]?' on':''}" aria-pressed="${LOGCATS[k]?'true':'false'}" title="${esc(LOGCAT_TIPS[k])}" onclick="toggleLogCat('${k}')">${esc(l)}</button>`).join("");
  v.innerHTML = `<div class="head"><div>
      <div class="h1">Live</div>
      <div class="sub">Everything on the mesh \u2014 <span style="color:var(--ok)">\u2193 received from a node</span> (a push, or a reply to a poll/subscribe), <span style="color:var(--faint)">\u2191 sent by SubSense</span> (your requests). Backed by the last 7 days of recorded history.</div>
    </div></div>
   <div class="catrow" role="group" aria-label="Log categories">${chips}</div>
   ${evs.length?`<div class="log feed">${evs.map(feedRow).join("")}</div>`:'<div class="empty">Nothing to show for the selected categories \u2014 events appear here as nodes push and SubSense acts.</div>'}`;
}

// ---------------- connections ---------------- //
function radioBlock(){ const r=S.status&&S.status.radio; if(!r||r.noise_floor==null) return '';
  return `<div class="radioblk"><div class="rk">Companion radio — last packet (any node) ${tip(TIPS.radio)}</div>
    <div class="rv"><span>noise floor <b>${esc(r.noise_floor)} dBm</b></span><span>last RSSI <b>${esc(r.last_rssi)} dBm</b></span><span>last SNR <b>${(+r.last_snr).toFixed(1)} dB</b></span></div>
    <div class="rnote">The companion's own last received packet — telemetry pushes carry no per-packet signal, so this is the radio reading SubSense can show (not per-node).</div></div>`;
}
function vConnections(v){
  const c=S.status.companion, m=S.status.mqtt;
  const cc=(S.conn&&S.conn.companion)||{}, mm=(S.conn&&S.conn.mqtt)||{};
  const tr=cc.transport||'tcp';
  const chost = tr==='serial'?(cc.serial_port||''):(tr==='ble'?(cc.ble_address||''):(cc.host||''));
  v.innerHTML = `<div class="head"><div>
      <div class="h1">Settings</div>
      <div class="sub">Point SubSense at a MeshCore companion and your Home Assistant MQTT broker, and set tracking defaults.</div>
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
   <div style="display:flex;gap:10px;align-items:center"><button class="btn primary" onclick="saveConn(this)">Save &amp; reconnect</button><span class="status hide" id="save_status"></span></div>
   <div class="card" id="defcard" style="margin-top:16px"></div>`;
  renderDefCard();
  if(!DEF.fresh){ DEF.fresh=true; loadDefaults().then(()=>{ if(S.view==="connections"&&$("#defcard")){ sfInit(DEF,null); renderDefCard(); } }); }
}
function compBody(){ const t=["serial","ble","tcp"].find(x=>$("#t_"+x).checked)||"tcp";
  const b={transport:t}; if(t==="tcp"){b.host=$("#c_host").value;b.port=parseInt($("#c_port").value)||5051;} if(t==="serial"){b.serial_port=$("#c_host").value;} if(t==="ble"){b.ble_address=$("#c_host").value;} return b; }
function mqttBody(){ return {host:$("#m_host").value,port:parseInt($("#m_port").value)||1883,username:$("#m_user").value,tls:false,discovery_prefix:$("#m_prefix").value,
   password:$("#m_pass").value||undefined}; }
async function testCompanion(btn){ const done=busy(btn,"Testing…"); try{const r=await POST("/connections/test/companion",compBody()); $("#c_status").innerHTML=r.ok?'<span class="dot ok"></span>'+esc(r.detail):'<span style="color:var(--rose)">'+esc(r.detail)+'</span>';}catch(e){$("#c_status").textContent=e.message;} finally{ done(); } }
async function testMqtt(btn){ const done=busy(btn,"Testing…"); try{const r=await POST("/connections/test/mqtt",mqttBody()); $("#m_status").innerHTML=r.ok?'<span class="dot ok"></span>connected':'<span style="color:var(--rose)">'+esc(r.detail)+'</span>';}catch(e){$("#m_status").textContent=e.message;} finally{ done(); } }
async function saveConn(btn){ const done=busy(btn,"Saving…"); try{ const mb=mqttBody(); const pw=mb.password; delete mb.password;
   const r=await PUT("/connections",{companion:compBody(),mqtt:mb,mqtt_password:pw}); S.status=r.status; try{S.conn=await GET("/connections");}catch{} renderApp(); toast("Connections saved","ok"); }catch(e){ $("#save_status").textContent=e.message; $("#save_status").classList.remove("hide"); toast("Save failed: "+e.message,"err"); } finally{ done(); } }

// ---------------- actions ---------------- //
const ACT_LABEL={poll:"Reading requested",discover_path:"Path reset requested"};
// Put a button into a disabled "working…" state (spinner + label) while an async
// mesh op is in flight, so a press is visibly acknowledged even when the round-trip
// takes tens of seconds. Returns a restore closure; call it in a finally.
function busy(el, label){
  if(!el) return function(){};
  const html=el.innerHTML, dis=!!el.disabled;
  el.disabled=true; el.classList.add("busy"); el.setAttribute("aria-busy","true");
  el.innerHTML=`<span class="spin" aria-hidden="true"></span>${label?esc(label):""}`;
  return function(){ el.classList.remove("busy"); el.disabled=dis; el.removeAttribute("aria-busy"); el.innerHTML=html; };
}
const ACT_BUSY={poll:"Requesting…",discover_path:"Resetting path…"};
// A mesh op can take tens of seconds, and any repaint rebuilds its button — so keep the
// pending op in S.pending and let the renderer redraw the working state (otherwise the
// spinner just flashes before a repaint wipes it). Key: pub|action ("sub" for the toggle).
function pendKey(pub, action){ return pub+"|"+action; }
async function act(pub, action){ const k=pendKey(pub,action); if(S.pending[k]) return;
  S.pending[k]=ACT_BUSY[action]||"Working…"; paint();
  if(ACT_LABEL[action]) toast(ACT_LABEL[action]);   // fire now, on press — not when the slow round-trip returns
  try{ await POST(`/sensors/${pub}/${action}`,{}); }   // reply shows via the card/log update + the button clearing busy
  catch(e){ if(e.message!=="auth") toast((ACT_LABEL[action]||action)+" failed: "+e.message,"err"); }
  finally{ delete S.pending[k]; paint(); } }
async function toggleSub(pub, resume){ const k=pendKey(pub,"sub"); if(S.pending[k]) return;
  if(resume){ return openResume(pub); }   // OFF -> ON asks for region / window / lease first
  S.pending[k]="pausing…"; paint();
  try{ await POST(`/sensors/${pub}/pause`,{}); toast("Subscription paused","ok"); }
  catch(e){ toast("Could not change subscription: "+e.message,"err"); }
  finally{ delete S.pending[k]; paint(); } }
// Pending-aware renderers — both survive repaints by reading S.pending.
function subswHtml(s, small){
  const paused=s.paused, bz=S.pending[pendKey(s.pubkey,"sub")];
  const lbl=small?"":`<span class="swlbl">${bz?`<span class="spin"></span>${esc(bz)}`:(paused?'paused':(s.subscribed?'subscribed':'connecting…'))}</span>`;
  const title=paused?'Subscription off — turn on to receive pushes':'Subscription on — turn off to stop the push';
  return `<button type="button" class="subsw ${small?'small ':''}${paused?'off':'on'}${bz?' busy':''}" role="switch" aria-checked="${!paused}" ${bz?'disabled':''} title="${title}" onclick="event.stopPropagation();toggleSub('${s.pubkey}',${paused?1:0})"><span class="track"><span class="knob"></span></span>${lbl}</button>`;
}
function actBtn(s, action, inner, title, extraCls){
  const bz=S.pending[pendKey(s.pubkey,action)];
  return `<button type="button" class="btn ghost ${extraCls||''}${bz?' busy':''}" ${bz?'disabled':''} title="${esc(title)}" onclick="event.stopPropagation();act('${s.pubkey}','${action}')">${bz?`<span class="spin"></span>${esc(bz)}`:inner}</button>`;
}
async function removeSensor(pub){ if(!confirm("Remove this node and its Home Assistant entities?"))return; try{ await DEL(`/sensors/${pub}`); S.status.sensors=S.status.sensors.filter(s=>s.pubkey!==pub); if(S.view==="node"){ location.hash="sensors"; } else { paint(); } toast("Node removed","ok"); }catch(e){ toast("Remove failed: "+e.message,"err"); } }

// ---------------- shared subscription settings (Add / Edit / Resume) ---------------- //
const WIN_OPTS=[["indef","Until I stop it",null],["1","1 hour",1],["6","6 hours",6],["12","12 hours",12],["24","1 day",24],["72","3 days",72],["168","7 days",168],["custom","Custom…",null]];
function SF(k){ return k==="ADD"?ADD:(k==="DEF"?DEF:RES); }
const LEASE_MIN=10, LEASE_MAX=1092;
const LEASE_PRESETS=[10,15,30,60,120,240,480,720,1092];
const leaseLbl=m=>m>=60?Math.round(m/60)+" h":m+" min";
function winHours(o){ if(o.win==="indef") return null; if(o.win==="custom"){ const h=Number(o.customH); return h>0?h:null; }
  const w=WIN_OPTS.find(x=>x[0]===o.win); return w&&w[2]?w[2]:null; }
// The renewal interval can NEVER exceed the tracking window. leaseCap is that ceiling (indefinite -> the max);
// the dropdown only offers presets <= it, and the value is snapped to one on open, on window change, and on pick.
function leaseCap(o){ const h=winHours(o); return h==null?LEASE_MAX:Math.max(LEASE_MIN,Math.min(LEASE_MAX,Math.round(h*60))); }
function leasePresets(o){ const c=leaseCap(o), l=LEASE_PRESETS.filter(m=>m<=c); return l.length?l:[LEASE_MIN]; }
function sfAuto(o){ if(o.leaseTouched) return; const l=leasePresets(o); o.leaseMin=l[l.length-1]; }   // auto = largest preset that fits the window
function sfClampLease(o){ const l=leasePresets(o), v=Number(o.leaseMin)||LEASE_MIN; let b=l[0];
  for(const m of l) if(Math.abs(m-v)<Math.abs(b-v)) b=m; o.leaseMin=b; }   // nearest preset <= cap (ties -> shorter)
function winFromHours(o,h){ if(h==null||!(h>0)){ o.win="indef"; o.customH=""; return; }
  const m=WIN_OPTS.find(w=>w[2]&&Math.abs(w[2]-h)<0.01); o.win=m?m[0]:"custom"; o.customH=Math.round(h*10)/10; }
const clampLease=m=>Math.max(LEASE_MIN,Math.min(LEASE_MAX,Math.round(m)));
async function loadDefaults(){ try{ S.defaults=await GET("/settings"); }catch{ if(!S.defaults) S.defaults=null; } return S.defaults; }
// Seed a field group. A node's own config wins; the saved defaults fill only what the node leaves unset.
// Edit mode never takes defaults (the node's config is the truth there).
function sfInit(o,s){ const d=(o.mode!=="edit"&&o!==DEF&&S.defaults)||null; o.leaseTouched=false;
  o.region=(s&&s.region)||(d&&d.default_region)||"";
  o.leaseMin = s&&s.duration_secs ? clampLease(s.duration_secs/60) : (d&&d.default_duration_secs ? clampLease(d.default_duration_secs/60) : 60);
  const tu=s&&s.track_until, now=Date.now()/1000;
  if(o===DEF){ winFromHours(o, S.defaults&&S.defaults.default_track_window_hours); o.leaseMin = S.defaults&&S.defaults.default_duration_secs ? clampLease(S.defaults.default_duration_secs/60) : 60; o.region=(S.defaults&&S.defaults.default_region)||""; sfClampLease(o); return; }
  // a stale (past) window must not survive into a resume — it would auto-pause at once
  if(tu&&tu>now) winFromHours(o,(tu-now)/3600);
  else if(tu||!d) { o.win="indef"; o.customH=""; }          // stale -> indefinite; no node window and no defaults -> indefinite
  else winFromHours(o,d.default_track_window_hours);
  sfClampLease(o); }        // a node's stored lease can exceed the window -> clamp it down on open
function sfRegions(){ const seen=[]; for(const s of (S.status&&S.status.sensors)||[]){ const r=(s.region||"").trim(); if(r&&!seen.includes(r)) seen.push(r); } return seen; }
function sfVals(o){   // -> {err, region, duration_secs, track_until, hours}
  const region=(o.region||"").trim(); let err="";
  const lm=Number(o.leaseMin);
  if(!region&&o!==DEF) err="Region is required.";
  else if(!Number.isFinite(lm)||lm<LEASE_MIN||lm>LEASE_MAX) err="Renewal length must be 10–1092 minutes.";
  let track_until=null;
  if(o.win==="custom"){ const h=Number(o.customH); if(!(h>0)){ if(!err) err="Custom window must be more than 0 hours."; } else track_until=Math.floor(Date.now()/1000)+Math.round(h*3600); }
  else if(o.win!=="indef"){ const w=WIN_OPTS.find(x=>x[0]===o.win); if(w&&w[2]) track_until=Math.floor(Date.now()/1000)+w[2]*3600; }
  return { err, region, duration_secs:Math.round(lm*60), track_until, hours:winHours(o) }; }
function sfErrText(o){ const v=sfVals(o); return v.err==="Region is required."?"":v.err; }
function winText(h){ if(h==null) return "ongoing"; if(h<1) return Math.round(h*60)+" min";
  if(h<24) return (+h.toFixed(1))+(h===1?" hour":" hours"); const d=h/24; return (+d.toFixed(1))+(d===1?" day":" days"); }
function sfSet(k,f,val){ const o=SF(k); o[f]=val; if(f==="customH"){ sfAuto(o); sfClampLease(o); } sfSync(k); }
function sfLease(k,val){ const o=SF(k); o.leaseMin=Number(val); sfClampLease(o); o.leaseTouched=true; rerender(k); }
function sfPickRegion(k,r){ const o=SF(k); o.region=r; const i=$("#sf_region"); if(i) i.value=r; sfSync(k); }
function leaseOpts(o){ return leasePresets(o).map(m=>`<option value="${m}" ${m===Number(o.leaseMin)?'selected':''}>every ${leaseLbl(m)}</option>`).join(""); }
// Renewal timeline: a bar for the tracking window, tick marks (↻) at each renewal; indefinite = repeating, fading ticks.
function tlHtml(o){ const lease=Number(o.leaseMin), h=winHours(o), w=h==null?null:Math.round(h*60), indef=w==null;
  const span=indef?lease*6:w, none=!indef&&lease>=w; let n=Math.max(1,Math.min(Math.round(span/lease),48)), ticks="";
  if(!none) for(let i=1;i<=n;i++){ const pos=i*lease/span*100; if(pos>100.5) break;
    ticks+=`<div class="tick" style="left:${Math.min(100,pos).toFixed(2)}%;opacity:${indef?Math.max(.25,1-i/(n+1)).toFixed(2):.9}">${(n<=8||i===n)?'<span class="lab">↻</span>':''}</div>`; }
  const wt=winText(h), every=`every ${leaseLbl(lease)}`;
  const cap=indef?`Tracks <b>until you stop it</b>, re-subscribing <b>${every}</b>.`
    :none?`One subscription covers the whole <b>${esc(wt)}</b> — <b>no renewal needed</b>.`
    :`Renews <b>${every}</b> for <b>${esc(wt)}</b> (${n} renewal${n===1?"":"s"}), then auto-stops.`;
  return `<div class="tl-top"><b>now</b><b>${indef?'until you stop it':'stops in '+esc(wt)}</b></div>
   <div class="track" aria-hidden="true"><div class="rail${indef?' indef':''}"><div class="fill"></div></div><div class="tick start" style="left:0"></div>${ticks}</div>
   <div class="cap" aria-live="polite"><span class="dot"></span><span>${cap}</span></div>`; }
function sfSync(k){ const o=SF(k), v=sfVals(o), ok=$("#sf_ok"), e=$("#sf_err"), ls=$("#sf_lease"), tl=$("#sf_tl");
  if(ls){ ls.innerHTML=leaseOpts(o); } if(tl) tl.innerHTML=tlHtml(o);
  document.querySelectorAll("#sf_chips .rchip").forEach(c=>{ const on=c.dataset.r===v.region; c.classList.toggle("on",on); c.setAttribute("aria-pressed",on?"true":"false"); });
  if(ok) ok.disabled=!!v.err||(!!o.watches&&trigUsed(o)>BUDGET); if(e){ const m=sfErrText(o); e.textContent=m; e.classList.toggle("hide",!m); } }
function sfWin(k,val){ const o=SF(k); o.win=val; sfAuto(o); sfClampLease(o); rerender(k); setTimeout(()=>{ const c=$("#sf_custom"); if(val==="custom"&&c) c.focus(); },0); }
function rerender(k){ ({ADD:renderAdd,RES:renderRes,DEF:renderDefCard})[k](); }
const SECI={trig:'<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',reg:'<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="8" opacity=".55"/>',dur:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'};
const secIcon=n=>`<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">${SECI[n]}</svg>`;
// ⓘ help: hover shows the native title; click/tap/Enter toggles an inline note (works on touch)
const mtip=t=>`<button type="button" class="tipi mt" data-t="${esc(t)}" title="${esc(t)}" aria-label="Help: ${esc(t)}" onclick="tipToggle(this)">i</button>`;
function tipToggle(b){ const sec=b.closest(".sec"); if(!sec) return; const t=b.dataset.t; let box=sec.querySelector(".tipbox");
  if(box&&box.textContent===t){ box.remove(); return; }
  if(!box){ box=document.createElement("div"); box.className="tipbox"; box.setAttribute("role","note"); sec.querySelector(".slbl").after(box); }
  box.textContent=t; }
function sfHtml(k){ const o=SF(k), m=sfErrText(o), isDef=k==="DEF", K=cls(k), v=sfVals(o);
  const regs=sfRegions(); const dr=S.defaults&&S.defaults.default_region; if(dr&&!regs.includes(dr)) regs.push(dr);
  return `<div class="sec"><div class="slbl">${secIcon('reg')}<label for="sf_region">${isDef?'Default flood scope (region)':'Flood scope (region)'}</label>${isDef?'':'<span class="req">required</span>'}${mtip(TIPS.region)}</div>
   <input class="inpsm rin" id="sf_region" ${isDef?'':'required'} placeholder="e.g. eu-west" autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(o.region||'')}" oninput="sfSet('${K}','region',this.value)">
   ${regs.length?`<div class="chips" id="sf_chips" role="group" aria-label="Known regions">${regs.map(r=>`<button type="button" class="rchip${r===v.region?' on':''}" data-r="${esc(r)}" aria-pressed="${r===v.region}" onclick="sfPickRegion('${K}',this.dataset.r)">${esc(r)}</button>`).join("")}</div>`:''}</div>
  <div class="sec dur"><div class="slbl">${secIcon('dur')}${isDef?'Default tracking':'How long to track'}${mtip(TIPS.window+' '+TIPS.lease)}</div>
   <div class="sent"><label for="sf_win">Track for</label>
    <span class="selw"><select id="sf_win" onchange="sfWin('${K}',this.value)">${WIN_OPTS.map(w=>`<option value="${esc(w[0])}" ${o.win===w[0]?'selected':''}>${esc(w[1])}</option>`).join("")}</select></span>
    ${o.win==='custom'?`<span class="pill"><input id="sf_custom" type="number" min="0.1" step="any" inputmode="decimal" aria-label="Custom window in hours" value="${esc(o.customH)}" oninput="sfSet('${K}','customH',this.value)"><span class="u">hours</span></span>`:''}
    <span class="sg"><label for="sf_lease">renewing</label>
    <span class="selw g"><select id="sf_lease" aria-label="Renewal interval" onchange="sfLease('${K}',this.value)">${leaseOpts(o)}</select></span></span></div>
   <div class="tl" id="sf_tl">${tlHtml(o)}</div>
   <div class="err ${m?'':'hide'}" id="sf_err" role="alert">${esc(m)}</div></div>`; }

// ---------------- tracking defaults (Settings page) ---------------- //
let DEF = { region:'', leaseMin:60, win:'indef', customH:'', leaseTouched:false, fresh:false, err:'' };
function renderDefCard(){ const el=$("#defcard"); if(!el) return;
  if(!DEF.init){ DEF.init=true; sfInit(DEF,null); }
  const d=S.defaults||{};
  el.innerHTML=`<h2>Tracking defaults</h2><div class="cdesc">Pre-fill the region, tracking window and lease whenever you add or turn on a node.</div>
   ${sfHtml('DEF')}
   <h2 style="margin-top:22px">Map basemap</h2><div class="cdesc">MapLibre GL style URLs for the <a href="#map">Map</a> view. Defaults to Carto (no API key, dark + light); point these at your own provider to change it. Tiles load from the provider you set.</div>
   <div class="mapstyle">
     <label>Light theme<input id="map_l" type="url" inputmode="url" placeholder="${esc(MAP_STYLE_FALLBACK.light)}" value="${esc(d.map_style_light||'')}"></label>
     <label>Dark theme<input id="map_d" type="url" inputmode="url" placeholder="${esc(MAP_STYLE_FALLBACK.dark)}" value="${esc(d.map_style_dark||'')}"></label>
   </div>
   <div class="testline"><button type="button" class="btn primary" id="sf_ok" ${sfVals(DEF).err?'disabled':''} onclick="saveDefaults(this)">Save defaults</button><span class="status" id="def_status"></span></div>`; }
async function saveDefaults(btn){ const v=sfVals(DEF); if(v.err) return; const done=busy(btn,"Saving…"); const st=$("#def_status");
  const body={default_region:v.region,default_duration_secs:v.duration_secs,default_track_window_hours:v.hours};
  const ml=$("#map_l"), md=$("#map_d"); if(ml) body.map_style_light=ml.value.trim(); if(md) body.map_style_dark=md.value.trim();
  try{ S.defaults=await PUT("/settings",body);
    if(st){ st.textContent=""; } toast("Defaults saved","ok"); }
  catch(e){ if(e.message!=="auth"){ const m=$("#sf_err"); if(m){ m.textContent=e.message; m.classList.remove("hide"); } toast("Save failed: "+e.message,"err"); } }
  finally{ done(); } }

// ---------------- shared push-trigger editor (Add + Turn on + Edit) ---------------- //
const BUDGET=14;
function trigUsed(o){ return o.watches.reduce((a,w)=>{const t=S.types.find(x=>x.key===w.type_key);return a+(t?t.bytes:0);},0); }
const LOCP=[10,25,50,100,200,500,1000], LOCCUST={};
// WI-9: a DESIGN-TIME airtime estimate (fixed radio params, not a runtime guess).
// A push at SF8 / BW 62.5 kHz / CR 4/8 costs a known airtime; the fastest speed a
// move-threshold D can keep up with is v = D x duty / airtime. We assume a 10% duty
// ceiling (the conservative EU operating limit) and report the speed in km/h.
const DUTY_MAX=0.10;
function pushAirtimeS(payloadB){ const SF=8,BW=62500,CR=4,Tsym=Math.pow(2,SF)/BW;
  const Tpre=(8+4.25)*Tsym, npay=8+Math.max(Math.ceil((8*payloadB-4*SF+28+16)/(4*SF))*(CR+4),0);
  return Tpre+npay*Tsym; }
function airtimeHint(D){ if(!(D>0)) return ''; const A=pushAirtimeS(30);
  const kmh=D*DUTY_MAX/A*3.6, f=x=>x>=10?Math.round(x):x.toFixed(1);
  return `Best for nodes travelling slower than ~${f(kmh)} km/h. Faster movers push more often than the radio's airtime allows (≈${A.toFixed(2)} s per push, 10% duty), so the track thins out — widen the distance for a faster node.`; }
// WI-10: a MEASURED sliding-window load from the pushes we actually received (not a
// guess about node state). Window W seconds; if the observed push airtime exceeds a
// conservative 10% duty reference, report the measured fraction. Says nothing about
// WHY — only that the rate we are seeing is high for the radio.
const RATE_WIN_S=600, RATE_REF=0.10, RATE_SCALE=0.15; // bar spans 0→15% airtime; 10% ceiling at 2/3
// Measured push load over the window: airtime of the location pushes we actually received.
// Null until ≥4 pushes make a rate mean anything. Never a guess about node state.
function airtimeFrac(s){ const h=s&&S.history[s.pubkey]; if(!h) return null;
  const now=Date.now()/1000, A=pushAirtimeS(30);
  const ts=(h.location||[]).filter(r=>r[0]>=now-RATE_WIN_S&&(r[4]||'push')==='push').map(r=>r[0]);
  if(ts.length<4) return null;
  const span=Math.max(60, now-Math.min(...ts));
  return {n:ts.length, min:Math.round(span/60), frac:ts.length*A/span}; }
const airPct=x=>x>=10?Math.round(x)+'%':x.toFixed(1)+'%';
function airtimeLoad(s){ const m=airtimeFrac(s); if(!m||m.frac<RATE_REF) return null;
  return `Pushing fast — ~${m.n} pushes in the last ${m.min} min (≈${Math.round(m.frac*100)}% airtime). That's above a 10% radio budget, so on a low-duty node some pushes may be delayed — a wider trigger distance would ease it.`;
}
// A minimal always-on meter of that same fraction against the 10% duty reference. Muted
// until it nears the ceiling, so a quiet node draws no eye; the over-budget sentence
// (airtimeLoad) still renders below it when the rate is high.
function airtimeMeter(s){ const m=airtimeFrac(s); if(!m) return '';
  const ofB=m.frac/RATE_REF, over=ofB>=1, warn=ofB>=0.7&&!over;
  const w=Math.min(m.frac/RATE_SCALE,1)*100;
  return `<div class="airt-meter ${over?'over':warn?'warn':''}" title="Measured from the ~${m.n} pushes actually received in the last ${m.min} min — not a guess about the node. The bar fills toward a 10% duty-cycle reference (the conservative EU limit); a high-duty node has more headroom.">`
    +`<span class="am-l">Push airtime</span>`
    +`<span class="am-track"><span class="am-over"></span><span class="am-fill" style="width:${w.toFixed(1)}%"></span><span class="am-ceil"></span></span>`
    +`<span class="am-v"><b>${airPct(m.frac*100)}</b> ${over?'of 10% · over':'of 10% duty'}</span>`
    +`</div>`;
}
const locLbl=m=>m>=1000?(m/1000)+' km':m+' m';
const UNITS={temperature:'°C',voltage:'V',humidity:'%',pressure:'hPa'};
function locCtl(K,i,w){ const th=+w.threshold, preset=LOCP.includes(th), cust=!!LOCCUST[K+i]||!preset;
  return `<span class="pill"><select aria-label="Movement distance" onchange="locPick('${K}',${i},this.value)">${LOCP.map(m=>`<option value="${m}" ${!cust&&th===m?'selected':''}>${locLbl(m)}</option>`).join("")}<option value="custom" ${cust?'selected':''}>Custom…</option></select>${cust?`<input class="cm" type="number" min="1" max="4294967" step="1" inputmode="numeric" aria-label="Custom distance in metres" value="${esc(isFinite(th)?th:'')}" onchange="trigSet('${K}',${i},this.value)"><span class="u">m</span>`:''}</span>`; }
function locPick(k,i,v){ const K=k+i; if(v==='custom'){ LOCCUST[K]=true; rerender(k); } else { LOCCUST[K]=false; trigSet(k,i,v); } }
function trigRow(k,w,i){ const t=S.types.find(x=>x.key===w.type_key)||{}, K=cls(k), loc=w.type_key==='location', lbl=readingLabel(w.type_key), u=UNITS[w.type_key]||'';
  const ctl=loc?locCtl(K,i,w):`<span class="pill"><input type="text" inputmode="decimal" aria-label="${esc(lbl)} change threshold" value="${esc(w.threshold)}" onchange="trigSet('${K}',${i},this.value)">${u?`<span class="u">${esc(u)}</span>`:''}</span>`;
  return `<div class="trow"><span class="pre">${loc?'it moves ≥':esc(lbl.toLowerCase())+' changes ≥'}</span>${ctl}<span class="tbz" title="Counts toward the ${BUDGET} B budget">${t.bytes||0} B</span><button type="button" class="tdel" aria-label="Remove ${esc(lbl)} trigger" onclick="trigDel('${K}',${i})">✕</button></div>${loc&&(+w.threshold<25)?'<div class="jit">Below ~25 m, GPS jitter alone can trigger pushes.</div>':''}${loc?`<div class="airt">${esc(airtimeHint(+w.threshold))}</div>`:''}`; }
function trigSelect(k){ const o=SF(k), have=o.watches.map(w=>w.type_key), left=BUDGET-trigUsed(o), K=cls(k);
  const opts=S.types.filter(t=>!have.includes(t.key)&&!(o.role==='readonly'&&t.key==='location'));
  if(!opts.length) return `<span class="faintnote">Every reading is already a trigger.</span>`;
  return `<select class="addsel" aria-label="Add a trigger" onchange="trigAdd('${K}',this.value)"><option value="">+ add a trigger…</option>${opts.map(t=>readingOption(t,left)).join("")}</select>`; }
function trigHtml(k){ const o=SF(k), used=trigUsed(o), over=used>BUDGET;
  return `<div class="sec"><div class="slbl">${secIcon('trig')}Trigger a push when…${mtip(TIPS.trig)}</div>
   <div class="trg">${o.watches.map((w,i)=>trigRow(k,w,i)).join("")||'<div class="empty plain">no triggers — add one below</div>'}</div>
   <div class="tadd">${trigSelect(k)}<span class="budget${over?' over':''}" role="img" aria-label="${used} of ${BUDGET} bytes used"><span class="meter"><i style="width:${Math.min(100,used/BUDGET*100)}%"></i></span><span>${used} / ${BUDGET} B</span>${mtip(TIPS.budget)}</span></div>
   <div class="err ${over?'':'hide'}" role="alert">${over?`Triggers use ${used} B — over the ${BUDGET} B cap. Remove one.`:''}</div></div>`; }
function trigSet(k,i,v){ const o=SF(k); o.watches[i].threshold=parseFloat(v); rerender(k); }
function trigDel(k,i){ const o=SF(k); o.watches.splice(i,1); rerender(k); }
function trigAdd(k,key){ if(!key) return; const o=SF(k); o.watches.push({type_key:key,threshold:key==='location'?25:1}); rerender(k); }

// ---------------- subscription modal (Turn on / Edit) — one modal, two modes ---------------- //
// A node holds ONE subscription per client, so changing trigger / region / window / lease is always the
// same op: a fresh subscribe that overwrites the old one (PUT /watches re-subscribes live, stores when paused).
let RES = { pub:null, name:'', mode:'on', role:'admin', watches:[], region:'', leaseMin:60, win:'indef', customH:'', leaseTouched:false };
function openSub(pub, mode){
  const s=S.status.sensors.find(x=>x.pubkey===pub); if(!s) return;
  for(const x in LOCCUST) delete LOCCUST[x];   // reset transient custom-distance flags each open
  RES={ pub, name:s.name, mode, role:s.role||'admin', watches:(s.watches||[]).map(w=>({...w})) }; sfInit(RES,s);
  if(RES.role==='readonly') RES.watches=RES.watches.filter(w=>w.type_key!=='location');
  renderRes();
}
function openResume(pub){ openSub(pub,'on'); }
function openEdit(pub){ openSub(pub,'edit'); }
function resBad(){ return !!sfVals(RES).err||trigUsed(RES)>BUDGET; }
function renderRes(){ const on=RES.mode==='on', nm=esc(RES.name||'node');
  $("#modal").innerHTML=`<div class="backdrop" onclick="if(event.target===this)closeAdd()"><div class="modal" role="dialog" aria-modal="true" aria-label="${on?'Turn on subscription':'Edit subscription'}">
   <div class="mhead"><h1>${on?`Turn on ${nm}`:`Edit subscription · ${nm}`}</h1><button type="button" class="close" onclick="closeAdd()" aria-label="Close">✕</button></div>
   <div class="msub">${on?'Subscribe this node over the mesh.':'Re-subscribes in place — no stop; a fresh reading follows.'}</div>
   ${trigHtml('RES')}
   ${sfHtml('RES')}
   <div class="mfoot"><button type="button" class="btn ghost" onclick="closeAdd()">Cancel</button><button type="button" class="btn primary" id="sf_ok" ${resBad()?'disabled':''} onclick="submitRes()">${on?'Turn on':'Save'}</button></div>
   </div></div>`;
}
async function submitRes(){
  const v=sfVals(RES); if(v.err||trigUsed(RES)>BUDGET) return renderRes();
  const pub=RES.pub, on=RES.mode==='on', k=pendKey(pub,"sub"); if(S.pending[k]) return;
  const body={watches:RES.watches,region:v.region,duration_secs:v.duration_secs,track_until:v.track_until};
  closeAdd(); S.pending[k]=on?"subscribing…":"re-subscribing…"; paint();   // working-state spans the PUT (+resume)
  try{ await PUT(`/sensors/${pub}/watches`,body);
    if(on){ await POST(`/sensors/${pub}/resume`,{}); toast("Subscription resumed","ok"); } else toast("Subscription saved — re-subscribing","ok"); }
  catch(e){ if(e.message!=="auth") toast((on?"Could not turn on: ":"Save failed: ")+e.message,"err"); }
  finally{ delete S.pending[k]; paint(); } }

// ---------------- add sensor modal ---------------- //
let ADD = { contact:null, role:"admin", region:"", leaseMin:60, win:"indef", customH:"", pw:"", key:"", watches:[{type_key:"location",threshold:25}], err:"" };
async function openAdd(){
  for(const x in LOCCUST) delete LOCCUST[x];
  ADD = { contact:null, role:"admin", region:"", leaseMin:60, win:"indef", customH:"", leaseTouched:false, pw:"", key:"", watches:[{type_key:"location",threshold:25}], err:"" };
  await loadDefaults(); sfInit(ADD,null);
  try{ S.contacts = await GET("/contacts"); }catch{ S.contacts=[]; }
  renderAdd();
}
function closeAdd(){ $("#modal").innerHTML=""; }
function renderAdd(){
  const sensors=S.contacts.filter(c=>c.type===4||c.type===undefined);
  $("#modal").innerHTML=`<div class="backdrop" onclick="if(event.target===this)closeAdd()"><div class="modal" role="dialog" aria-modal="true" aria-label="Add node">
   <div class="mhead"><h1>Add node</h1><button type="button" class="close" onclick="closeAdd()" aria-label="Close">✕</button></div>
   <div class="msub">Pick a node the companion has heard, log in, and choose what to watch.</div>
   <div class="step">Node</div>
   <div class="pick">${sensors.length?sensors.map((c,i)=>`<div class="opt ${ADD.contact&&ADD.contact.pubkey===c.pubkey?'sel':''}" onclick="pickContact(${i})"><span class="radio"></span><span><span class="pn">${esc(c.name||'(unnamed)')}</span> <span class="pid">${esc(c.pubkey.slice(0,12))}</span></span><span class="pmeta"><span class="kind">node</span> ${c.path_known?'· direct':''}</span></div>`).join(""):'<div class="empty plain" style="padding:12px 14px">No nodes heard yet.</div>'}</div>
   <div class="orkey" style="display:flex;gap:10px;align-items:center;margin-top:10px"><span style="font-size:12px;color:var(--faint)">or</span><input class="inpsm" id="add_key" placeholder="paste a public key…" value="${esc(ADD.key||'')}" oninput="ADD.key=this.value.trim();ADD.contact=ADD.key?{pubkey:ADD.key,name:'',type:4}:null"></div>
   <div class="step">Log in</div>
   <div class="seg">${["admin","readonly"].map(r=>`<input type="radio" name="r" id="r_${r}" ${r===ADD.role?'checked':''} onclick="ADD.role='${r}';if(ADD.role==='readonly')ADD.watches=ADD.watches.filter(w=>w.type_key!=='location');renderAdd()"><label for="r_${r}">${r==='admin'?'Admin':'Read-only'}</label>`).join("")}</div>
   <div class="note" style="margin-top:-6px">Admin receives location. Read-only receives telemetry with location withheld by the node.</div>
   <input class="inpsm" id="add_pw" type="password" placeholder="password" autocomplete="off" aria-label="Node login password" value="${esc(ADD.pw||'')}" oninput="ADD.pw=this.value" style="margin-top:10px">
   ${trigHtml('ADD')}
   ${sfHtml('ADD')}
   <div class="err ${ADD.err?'':'hide'}">${esc(ADD.err||'')}</div>
   <div class="mfoot"><button class="btn ghost" onclick="closeAdd()">Cancel</button><button type="button" class="btn primary" id="sf_ok" ${(sfVals(ADD).err||trigUsed(ADD)>BUDGET)?'disabled':''} onclick="submitAdd(this)">Add &amp; subscribe</button></div>
   </div></div>`;
}
function readingOption(t,left){ const fits=t.bytes<=left;
  const note=t.unreliable?' · unreliable':''; const over=fits?'':` — needs ${t.bytes} B, ${left} left`;
  return `<option value="${esc(t.key)}" ${fits?'':'disabled'}>${esc(readingLabel(t.key))} · ${t.bytes} B${note}${over}</option>`;
}
function pickContact(i){ ADD.contact=S.contacts.filter(c=>c.type===4||c.type===undefined)[i]; ADD.key=""; renderAdd(); }
async function submitAdd(btn){
  if(!ADD.contact){ ADD.err="Pick a node or paste a key."; return renderAdd(); }
  const pub=(ADD.contact.pubkey||"").trim();
  if(!/^[0-9a-f]{64}$/i.test(pub)){ ADD.err="A public key must be 64 hex characters."; return renderAdd(); }
  if(trigUsed(ADD)>BUDGET){ ADD.err="Watch set is over 14 bytes."; return renderAdd(); }
  const sv=sfVals(ADD); if(sv.err){ ADD.err=sv.err; return renderAdd(); }
  const done=busy(btn,"Subscribing…");
  try{ await POST("/sensors",{pubkey:pub,name:ADD.contact.name,role:ADD.role,password:ADD.pw||"",watches:ADD.watches,region:sv.region,duration_secs:sv.duration_secs,track_until:sv.track_until}); closeAdd(); toast("Node added — subscribing","ok"); }
  catch(e){ ADD.err=e.message; toast("Add failed: "+e.message,"err"); renderAdd(); }
  finally{ done(); }
}

setInterval(()=>{ if($("#view") && S.status && S.view!=="connections" && !$("#modal").innerHTML && !document.hidden) paint(); }, 30000);
boot();
