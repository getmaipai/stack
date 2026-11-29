// Install progress placeholder. An installer starts one of these on a port the real service normally holds, while that service is
// down, and stops it right before the real service starts again. It serves one self-contained page and the status file the installer
// writes, and nothing else. Run it with bun:
//
//   bun server.ts --port 3000 --dir /path/to/progress-dir [--host 127.0.0.1] [--title "MaiPai Home"] [--max-seconds 3600]
//
// Every request except the status route answers 503 with the page, so a health check (curl -f) never mistakes the placeholder for
// the real service, and a bookmarked deep link still shows progress. The page polls the status route and reloads itself when the
// route stops answering JSON (the real service is back) or the state is "done". The same file lives in getmaipai/stack and
// getmaipai/home (scripts/lib/install-progress/); keep them identical.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const STATUS_ROUTE = "/__install-progress.json";

export function readStatus(dir: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    if (parsed && typeof parsed === "object") return { ...parsed, installProgress: true };
  } catch { /* not written yet, or caught mid-swap: show a plain starting state */ }
  return { installProgress: true, state: "running", step: "", percent: 2, message: "Getting ready." };
}

export function pageHtml(title: string): string {
  const safe = title.replace(/[<>&"]/g, "");
  return PAGE.replaceAll("__TITLE__", safe);
}

export function handle(req: Request, dir: string, title: string): Response {
  const url = new URL(req.url);
  const headers = { "cache-control": "no-store", "x-maipai-install-progress": "1" };
  if (url.pathname === STATUS_ROUTE) {
    return new Response(JSON.stringify(readStatus(dir)), { status: 200, headers: { ...headers, "content-type": "application/json" } });
  }
  const body = req.method === "HEAD" ? null : pageHtml(readTitle(dir, title));
  return new Response(body, { status: 503, headers: { ...headers, "content-type": "text/html; charset=utf-8", "retry-after": "5" } });
}

function readTitle(dir: string, fallback: string): string {
  const status = readStatus(dir);
  return typeof status.title === "string" && status.title ? status.title : fallback;
}

// Binds with retries: the real service may still be shutting down when the installer starts this.
export async function serve(port: number, host: string, dir: string, title: string, waitMs = 120_000) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return Bun.serve({ port, hostname: host, fetch: (req) => handle(req, dir, title) });
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await Bun.sleep(250);
    }
  }
}

if (import.meta.main) {
  const arg = (name: string, fallback = "") => { const i = Bun.argv.indexOf(`--${name}`); return i > 0 ? (Bun.argv[i + 1] ?? fallback) : fallback; };
  const port = Number(arg("port"));
  const dir = arg("dir");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !dir || !existsSync(dir)) {
    console.error("usage: bun server.ts --port N --dir <existing folder> [--host H] [--title T] [--max-seconds N]");
    process.exit(2);
  }
  // A placeholder left behind by a dead installer ends itself.
  const maxSeconds = Number(arg("max-seconds", "3600"));
  if (maxSeconds > 0) setTimeout(() => process.exit(0), maxSeconds * 1000).unref?.();
  await serve(port, arg("host", "127.0.0.1"), dir, arg("title", "MaiPai"));
}

// Colours are the values the default Neutral look resolves to in the kit (commons/ui src/tokens.css, body.style-neutral), light and dark.
// Light or dark follows what the person chose in the app: Home keeps it in localStorage "maipai.shell.palette", the Stack admin in
// "maipai.stack.admin.theme" (the placeholder shares the real service's origin, so it can read them); otherwise the system setting.
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>__TITLE__ is updating</title>
<script>(function(){var d=null;try{var h=JSON.parse(localStorage.getItem("maipai.shell.palette")||"null");if(h&&typeof h.dark==="boolean")d=h.dark;else{var t=localStorage.getItem("maipai.stack.admin.theme");if(t==="dark"||t==="light")d=t==="dark"}}catch(e){}if(d===null)d=matchMedia("(prefers-color-scheme:dark)").matches;document.documentElement.className=d?"dark":"light"})()</script>
<style>
:root{--background:oklch(0.985 0.004 285);--foreground:oklch(0.145 0.004 285);--card:oklch(1 0 0);--border:oklch(0.89 0.004 285);--muted:oklch(0.955 0.004 285);--muted-foreground:oklch(0.45 0.004 285);--primary:rgb(23,23,23);--primary-foreground:oklch(0.985 0 0);--status-ok:rgb(22,126,60);--status-error:#c91f39;--radius:12px;color-scheme:light}
:root.dark{--background:oklch(0.15 0.004 285);--foreground:oklch(0.96 0.004 285);--card:oklch(0.2 0.004 285);--border:oklch(1 0.004 285 / 0.12);--muted:oklch(0.24 0.004 285);--muted-foreground:oklch(0.74 0.004 285);--primary:rgb(237,237,237);--primary-foreground:oklch(0.15 0 0);--status-ok:rgb(66,215,120);--status-error:#ff4b62;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:var(--background);color:var(--foreground);font:16px/1.5 "Inter Variable",Inter,ui-sans-serif,system-ui,sans-serif}
main{width:100%;max-width:30rem;background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:28px 24px}
.eyebrow{font-size:.6875rem;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:var(--muted-foreground)}
h1{font-size:1.5rem;line-height:1.2;font-weight:500;letter-spacing:-.03em;margin:.5rem 0 .25rem}
p{margin:.25rem 0;color:var(--muted-foreground)}
.bar{height:10px;border-radius:99px;background:var(--muted);overflow:hidden;margin:22px 0 6px}
.bar i{display:block;height:100%;width:2%;background:var(--primary);border-radius:99px;transition:width .8s ease}
.meta{display:flex;justify-content:space-between;font-size:.8125rem;color:var(--muted-foreground)}
ol{list-style:none;margin:20px 0 0;padding:0;display:grid;gap:10px}
li{display:flex;gap:10px;align-items:center;color:var(--muted-foreground)}
li b{width:18px;height:18px;border-radius:50%;border:2px solid var(--border);flex:none;display:grid;place-items:center;font-size:11px;color:#fff;line-height:1}
li.done{color:var(--foreground)} li.done b{background:var(--status-ok);border-color:var(--status-ok)}
li.now{color:var(--foreground);font-weight:600} li.now b{border-color:var(--primary);border-top-color:transparent;animation:spin 1s linear infinite}
.fail h1{color:var(--status-error)} .fail .bar i{background:var(--status-error)}
@keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){li.now b{animation:none}.bar i{transition:none}}
</style></head><body>
<main id="m" aria-live="polite">
<div class="eyebrow" id="eyebrow">Update in progress</div>
<h1 id="h">Updating __TITLE__</h1>
<p id="msg">Getting ready.</p>
<div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" id="pb"><i id="fill"></i></div>
<div class="meta"><span id="pct">0%</span><span id="time"></span></div>
<ol id="steps"></ol>
<p style="margin-top:20px;font-size:.875rem" id="foot">This page reloads by itself when the update is ready. Nothing to do.</p>
</main>
<script>
(function(){
  var ROUTE="/__install-progress.json",shown=0,lastPct=0,stepSince=Date.now(),lastStep="",fails=0;
  function $(i){return document.getElementById(i)}
  function render(s){
    var steps=s.steps||[],idx=-1;
    for(var i=0;i<steps.length;i++)if(steps[i].id===s.step)idx=i;
    var html="";
    for(var j=0;j<steps.length;j++){var c=s.state==="done"||j<idx?"done":j===idx?"now":"";html+='<li class="'+c+'"><b>'+(c==="done"?"&#10003;":"")+'</b>'+steps[j].label+'</li>'}
    $("steps").innerHTML=html;
    if(s.step!==lastStep){lastStep=s.step;stepSince=Date.now()}
    var pct=Math.max(0,Math.min(100,Number(s.percent)||0)),next=Math.max(pct,Number(s.nextPercent)||pct);
    if(s.state==="running"&&next>pct)pct=Math.min(next-1,pct+(Date.now()-stepSince)/1000*((next-pct)/Number(s.stepSeconds||90)));
    if(s.state==="done")pct=100;
    shown=Math.max(shown,pct);if(s.state==="failed")shown=pct;
    $("fill").style.width=Math.max(2,shown)+"%";$("pct").textContent=Math.round(shown)+"%";$("pb").setAttribute("aria-valuenow",Math.round(shown));
    if(s.title)$("h").textContent=s.state==="failed"?"The update did not finish":"Updating "+s.title;
    $("msg").textContent=s.message||"";
    var el=Math.floor((Date.now()-(Number(s.startedAt)||Date.now()))/1000);$("time").textContent=s.startedAt?(Math.floor(el/60)+":"+("0"+el%60).slice(-2)+" so far"):"";
    $("m").className=s.state==="failed"?"fail":"";
    if(s.state==="failed"){$("eyebrow").textContent="Needs attention";$("foot").textContent=s.hint||"Run the installer again; it picks up where it stopped."}
    if(s.state==="done"){$("msg").textContent="Ready. Opening it now.";setTimeout(function(){location.reload()},900)}
  }
  function tick(){
    fetch(ROUTE,{cache:"no-store"}).then(function(r){return r.text()}).then(function(t){
      var s;try{s=JSON.parse(t)}catch(e){s=null}
      if(!s||!s.installProgress){location.reload();return}
      fails=0;render(s)
    }).catch(function(){fails++;if(fails>2)$("msg").textContent="Restarting. Still waiting."})
  }
  tick();setInterval(tick,1500);
})();
</script></body></html>`;
