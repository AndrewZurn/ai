// Inline the Swarm Command mark and artwork so a saved report works offline.
export const brand = `<svg aria-hidden="true" viewBox="0 0 36 36">
  <path fill="#d7ccff" d="M1 10 18 1l17 9-6 3-11-6-11 6Z"/>
  <path fill="#ab8cff" d="M1 18 18 9l17 9-6 3-11-6-11 6Z"/>
  <path fill="#8052ff" d="M1 26 18 17l17 9-17 9Z"/>
</svg>`;

const paths = {
  folder: "M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18",
  layers: "m12 3 10 5-10 5L2 8ZM2 12l10 5 10-5M2 16l10 5 10-5",
  flag: "M5 21V5c5-4 9 4 15 0v10c-6 4-10-4-15 0",
  check: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM8 12l3 3 5-6",
  minus: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM8 12h8",
  risk: "M10.3 4a2 2 0 0 1 3.4 0L22 18a2 2 0 0 1-1.7 3H3.7A2 2 0 0 1 2 18ZM12 9v4m0 4h.01",
  arrow: "M3 12h17m-7-7 7 7-7 7",
  up: "M12 21V4m-7 7 7-7 7 7",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2",
};
export const icon = name => `<svg aria-hidden="true" class="icon ${name}" viewBox="0 0 24 24">
  <path d="${paths[name]}"/></svg>`;

export const illustration = `<svg class="stack" aria-hidden="true" viewBox="0 0 460 216" fill="none">
  <defs>
    <linearGradient id="glass" x2=".9" y2=".5">
      <stop stop-color="#b9b2ff"/><stop offset=".45" stop-color="#7755ff"/>
      <stop offset="1" stop-color="#42219e"/>
    </linearGradient>
    <linearGradient id="edge">
      <stop stop-color="#9c74ff"/><stop offset=".5" stop-color="#ebe9ff"/>
      <stop offset="1" stop-color="#68deff"/>
    </linearGradient>
    <radialGradient id="halo">
      <stop stop-color="#7949ff" stop-opacity=".75"/><stop offset="1" stop-color="#583af8" stop-opacity="0"/>
    </radialGradient>
    <g id="layer" stroke="url(#edge)" stroke-linejoin="round">
      <path d="M-96 0 0 49 96 0v7L0 56-96 7Z" fill="#4d31bc"/>
      <path d="M0-49 96 0 0 49-96 0Z" fill="url(#glass)"/>
      <path d="M0-42 82 0 0 42-82 0Z" opacity=".5"/>
    </g>
    <g id="node"><circle r="9" fill="url(#halo)"/><circle r="2.3" fill="#d7d4ff"/></g>
  </defs>
  <ellipse cx="246" cy="109" rx="197" ry="106" fill="url(#halo)"/>
  <g stroke="#9c8aff" stroke-width=".8">
    <path opacity=".38" d="m10 98 93-47 294 150M57 168 351 18l90 46M80 197 407 30M90 32l329 168"/>
    <path d="m40 138 69-35 134 67 128-65 58 29M93 46l55 28v35m195 9V76l47-24"/>
    <path d="m246 66 140 71-140 72-140-72Z" stroke-dasharray="3 5"/>
  </g>
  <use href="#node" x="40" y="138"/><use href="#node" x="109" y="103"/>
  <use href="#node" x="93" y="46"/><use href="#node" x="390" y="52"/>
  <use href="#node" x="371" y="105"/><use href="#node" x="429" y="134"/>
  <g transform="translate(246 68)">
    <use href="#layer" y="62" opacity=".5"/><use href="#layer" y="31" opacity=".8"/>
    <path d="M-96 0v62M0 49v62M96 0v62" stroke="#c4c2ff" stroke-dasharray="2 3"/>
    <use href="#layer"/>
    <path d="m-28 0 21 11 38-21" stroke="#f4faff" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
    <use href="#node" x="-96"/><use href="#node" x="96"/><use href="#node" y="49"/>
  </g>
</svg>`;

export const styles = `
:root {
  color-scheme:dark;
  --base:#0a0b14; --panel:#121421; --line:#2d3044; --ink:#f5f5ff; --text:#d2d5e6; --muted:#a9aec9;
  --violet:#b99aff; --cyan:#77deff; --mint:#65e5bb; --amber:#ffca83; --red:#ff94aa;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  font:100%/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;
  background:var(--base); color:var(--text);
}
* { box-sizing:border-box }
body,h1,h2,h3,h4,h5,p,dl,dd,pre,ul { margin:0 }
body { overflow-wrap:anywhere; background:radial-gradient(ellipse 68% 32rem at 73% 0,#30225d80,transparent) }
.wrap { width:min(90%,73rem); margin-inline:auto }
h1,h2,h3,h4,h5,strong,dt { color:var(--ink); font-weight:650; line-height:1.3 }
h1 { font-size:clamp(2rem,4vw,3.25rem); letter-spacing:-.032em; line-height:1.1; margin:.7rem 0 1rem; text-wrap:balance }
h2,#rounds h3 { font-size:clamp(1.35rem,2.25vw,1.65rem); letter-spacing:-.022em }
h3,h4,h5 { font-size:1.05rem; margin-bottom:.6rem }
p+p,pre+pre,pre+p,ul,li+li { margin-top:.55rem }
ul { padding-left:1.25rem }
li::marker { color:var(--violet) }
pre { white-space:pre-wrap; font:inherit }
code,#run dd,#plan dd,#selection h3,#triage h3,#history>details>summary,#exclusions pre {
  font:.9rem/1.65 var(--mono); color:var(--cyan);
}
.icon { width:1.2rem; height:1.2rem; fill:none; stroke:currentColor; stroke-width:1.8;
  stroke-linecap:round; stroke-linejoin:round; flex:none }
.mast { border-bottom:1px solid var(--line); background:#0d0e19c9 }
.mast .wrap,.mast strong,.mast span,.approval,.heading,.heading span,nav a,.top,.takeaways dt {
  display:flex; align-items:center; gap:.6rem;
}
.mast .wrap { min-height:4.4rem; padding:.8rem 0; gap:1.35rem; color:var(--muted) }
.mast strong { font-size:1.15rem; letter-spacing:-.025em; flex:none }
.mast strong svg { width:2rem }
.mast span { border-left:1px solid var(--line); padding-left:1.35rem; font-size:.9rem; min-width:0 }
time,.eyebrow,nav a::before { font:.78rem/1.5 var(--mono) }
time { margin-left:auto; flex:none }
.hero { position:relative; display:grid; grid-template-columns:minmax(0,1fr) 38%; align-items:center; padding:1rem 0 }
.hero::before { content:""; position:absolute; inset:0 0 0 52%;
  background:radial-gradient(#aa96ff55 .85px,transparent 1px) center/16px 16px;
  mask-image:radial-gradient(ellipse,black,transparent 74%); pointer-events:none }
.hero>div { padding:1.2rem 0 }
.stack { width:100%; position:relative }
.eyebrow { color:var(--violet); text-transform:uppercase; letter-spacing:.14em; font-weight:600 }
.hero .eyebrow::before { content:""; display:inline-block; width:20px; height:10px; margin:0 .7rem 0 3px;
  background:repeating-linear-gradient(90deg,currentColor 0 4px,transparent 4px 8px); transform:skew(-26deg) }
.approval { font-weight:550; font-size:.97rem; color:var(--mint); line-height:1.45 }
.metrics { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); padding:1.25rem 0;
  background:linear-gradient(115deg,#1b1b30,var(--panel)); border:1px solid #36344e; border-radius:1rem }
.metrics div { display:grid; grid-template-columns:auto 1fr; align-items:center; column-gap:1rem; padding:0 clamp(1rem,3.25vw,3.5rem) }
.metrics div+div { border-left:1px solid #373850 }
.metrics strong { font-size:2rem; line-height:1.1; font-variant-numeric:tabular-nums }
.metrics span { font-size:.9rem; color:var(--text) }
.metrics .icon { grid-row:span 2; width:2.8rem; height:2.8rem; padding:.66rem; border-radius:.8rem;
  background:color-mix(in srgb,currentColor 11%,transparent) }
.layers,.arrow { color:var(--violet) }
.flag,.minus { color:var(--cyan) }
.metrics .flag,.risk,.changes_requested { color:var(--amber) }
.check,.approve { color:var(--mint) }
.blocked { color:var(--red) }
.layout { display:grid; grid-template-columns:14rem minmax(0,1fr); gap:2rem; align-items:start; padding:2rem 0 4rem }
nav { position:sticky; top:1.25rem; max-height:calc(100vh - 2.5rem); overflow:auto; padding:.75rem .3rem; counter-reset:section }
nav details { display:none }
nav p { margin:0 .65rem .85rem }
nav a,.top { padding:.5rem .65rem; color:var(--muted); text-decoration:none; border-radius:.45rem; font-weight:500; font-size:.9rem }
nav a:not(.top)::before { counter-increment:section; content:counter(section,decimal-leading-zero); color:var(--violet); margin-right:.25rem }
.top { margin-top:1rem; width:fit-content; color:var(--violet) }
nav a:hover,.top:hover,summary:hover { color:var(--ink); background:#a08cff16 }
:focus-visible { outline:2px solid var(--cyan); outline-offset:2px }
section,#rounds { scroll-margin-top:1rem }
section { padding:clamp(1.25rem,3vw,2.25rem); background:var(--panel); border:1px solid var(--line); border-radius:1rem }
section+section { margin-top:1.5rem }
section:target { border-color:#7861ad }
section>h2,.heading { margin-bottom:1.25rem }
.heading { justify-content:space-between; flex-wrap:wrap }
.heading span,.credit { color:var(--muted); font-size:.85rem }
.heading .icon { width:1rem; height:1rem }
.outcome { font-size:1.1rem; color:var(--ink); max-width:75ch }
.takeaways { margin:1.45rem 0 .8rem; border-bottom:1px solid var(--line) }
.takeaways>div { display:grid; grid-template-columns:11.5rem minmax(0,1fr); padding:1.1rem 0; border-top:1px solid var(--line) }
.takeaways dt { align-self:start; font-size:.95rem; line-height:1.65 }
#rounds { margin-top:2.5rem }
.round { border-left:1px solid #54417e; margin-left:.4rem; padding:0 0 2rem 1.6rem }
.round:last-child { padding-bottom:0; border-color:transparent }
.round h4 { position:relative; color:var(--violet); font-size:1.2rem }
.round h4::before { content:""; position:absolute; left:calc(-1.6rem - 6px); top:.45rem; width:11px; height:11px;
  border-radius:50%; background:var(--violet); box-shadow:0 0 0 5px #30264d }
.reviewer-summary,section>article+article,#history h4,#evidence pre+h3 {
  margin-top:1.25rem; padding-top:1.25rem; border-top:1px solid var(--line);
}
h5,#verdicts h3,#history h4 { display:flex; align-items:center; gap:.5rem 1rem; flex-wrap:wrap; justify-content:space-between }
.verdict { display:inline-flex; align-items:center; gap:.45rem; padding:.28rem .65rem; font:600 .8rem/1.45 system-ui,sans-serif;
  background:color-mix(in srgb,currentColor 9%,transparent); border-radius:2rem }
.verdict::before { content:""; width:.42rem; height:.42rem; background:currentColor; border-radius:50% }
.missing { color:var(--muted) }
.reviewer-summary ul { color:#bbc0d9; font-size:.95rem }
dl:not(.takeaways) { display:grid; grid-template-columns:minmax(8rem,24%) minmax(0,1fr); gap:.7rem 1.25rem }
dl:not(.takeaways) dt { font-size:.92rem; line-height:1.65; color:var(--muted) }
dl:not(.takeaways) dd { white-space:pre-wrap }
*+dl:not(.takeaways),dl+pre,details+article { margin-top:1rem }
details { background:#0c0e19; border:1px solid var(--line); border-radius:.65rem; margin-top:1rem; padding:0 1rem }
details[open] { padding-bottom:1rem }
summary { cursor:pointer; padding:.75rem 1rem; margin:0 -1rem; font-weight:550; border-radius:.65rem }
summary::marker { color:var(--violet) }
details[open]>summary { border-bottom:1px solid var(--line); margin-bottom:1rem }
@media (max-width:62rem) {
  .layout { grid-template-columns:minmax(0,1fr); gap:1rem; padding-top:1rem }
  nav { position:static; max-height:none; overflow:visible; padding:0 }
  nav>div { display:none }
  nav details { display:block; margin:0 }
  .metrics div { padding:0 .8rem; column-gap:.6rem }
  .metrics .icon { width:2.2rem; height:2.2rem; padding:.5rem }
  .metrics span { font-size:.85rem }
  .mast span { display:none }
}
@media (max-width:46rem) {
  .wrap { width:calc(100% - 2rem) }
  .mast .wrap { flex-wrap:wrap; gap:.5rem; padding:1rem 0 }
  time { margin:0 }
  .hero { grid-template-columns:minmax(0,1fr); padding:.8rem 0 }
  .stack,.hero::before { display:none }
  .metrics { grid-template-columns:repeat(2,minmax(0,1fr)); row-gap:1rem; padding:1rem 0 }
  .metrics div { padding:0 .75rem; column-gap:.6rem }
  .metrics div:nth-child(3) { border:0 }
  .metrics .icon { width:2rem; height:2rem; padding:.4rem; border-radius:.55rem }
  .metrics strong { font-size:1.5rem }
  .metrics span { font-size:.8rem; line-height:1.4 }
  .takeaways>div,dl:not(.takeaways) { grid-template-columns:1fr; gap:.45rem }
  dd+dt { margin-top:.5rem }
  .heading { gap:.45rem }
  .outcome { font-size:1.03rem }
  .round { padding-left:1rem }
  .round h4::before { left:calc(-1rem - 6px) }
  details { padding-inline:.75rem }
  summary { margin-inline:-.75rem; padding-inline:.75rem }
}
@media print {
  :root { color-scheme:light; font-size:10pt; --line:#bbb }
  *,*::before { background:none !important; color:black !important; box-shadow:none !important }
  .wrap { width:100% }
  .layout,.hero { display:block; padding:0 }
  nav,.stack,.top,.hero::before,.mast svg,.round h4::before { display:none }
  section,.metrics,.round { border:0; padding:0; margin:1rem 0 }
  .metrics { grid-template-columns:repeat(4,1fr) }
  .metrics div { border:0 !important }
  h1,h2,h3,h4,h5,summary { break-after:avoid }
  .takeaways>div,.reviewer-summary { break-inside:avoid }
  details::details-content { content-visibility:visible; display:block }
}`;
