"use strict";

const { addLog, getLogs } = require("./logger");
const express = require("express");
const http = require("http");
const https = require("https");
const config = require("./settings.json");
const { createInstance } = require("./botInstance");
const { createWorldTracker, createClaims } = require("./shared");

// ============================================================
// BOT LIST  (settings.json -> "bots": ["Name1", "Name2", ...])
// ============================================================
const botNames = (Array.isArray(config.bots) && config.bots.length
  ? config.bots
  : [config["bot-account"].username]
).map((b) => (typeof b === "string" ? b : b.username)).filter(Boolean);

const STAGGER_MS = Number(config.joinStaggerMs || 8000);

// ============================================================
// DISCORD WEBHOOK (optional, rate limited)
// ============================================================
let lastDiscordSend = 0;
function sendDiscordWebhook(content, color = 0x0099ff) {
  const d = config.discord;
  if (!d || !d.enabled || !d.webhookUrl || d.webhookUrl.includes("YOUR_DISCORD")) return;
  const now = Date.now();
  if (now - lastDiscordSend < 5000) return;
  lastDiscordSend = now;
  try {
    const u = new URL(d.webhookUrl);
    const payload = JSON.stringify({
      username: config.name,
      embeds: [{ description: content, color, timestamp: new Date().toISOString() }],
    });
    const req = (u.protocol === "https:" ? https : http).request(
      { hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: u.pathname + u.search, method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload, "utf8") } },
      () => {}
    );
    req.on("error", (e) => addLog(`[Discord] ${e.message}`));
    req.write(payload);
    req.end();
  } catch (e) { addLog(`[Discord] ${e.message}`); }
}

// ============================================================
// CREATE ALL BOTS (joined one after another, not all at once)
// ============================================================
const worlds = createWorldTracker(config, addLog);
const claims = createClaims();
let startupQueueActive = false;
let nextBotIndex = 0;
let startTimers = [];
const instances = botNames.map((name, i) =>
  createInstance(name, {
    addLog, sendDiscordWebhook, primary: i === 0, worlds, claims,
    onStartupReady: (readyName) => onInstanceStartupReady(readyName),
  })
);
instances.forEach((inst) => worlds.register(inst));

// Start exactly one bot at a time. The next connection is held until the
// current bot has spawned, authenticated, and completed its post-auth setup.
function onInstanceStartupReady(readyName) {
  if (!startupQueueActive) return;
  const expected = botNames[nextBotIndex];
  if (String(readyName).toLowerCase() !== String(expected || "").toLowerCase()) return;
  nextBotIndex++;
  if (nextBotIndex >= instances.length) {
    startupQueueActive = false;
    addLog("[Startup] All bots completed their sequential startup flow.");
    return;
  }
  const next = instances[nextBotIndex];
  addLog(`[Startup] ${readyName} is ready. Next bot ${next.name} will join in ${STAGGER_MS}ms.`);
  startTimers.push(setTimeout(() => {
    if (startupQueueActive) next.start();
  }, STAGGER_MS));
}

function startAll() {
  stopAll(true);
  startupQueueActive = true;
  nextBotIndex = 0;
  if (!instances.length) return;
  addLog(`[Startup] Sequential queue started: ${instances.length} bot(s).`);
  instances[0].start();
}
function stopAll(silent) {
  startupQueueActive = false;
  startTimers.forEach(clearTimeout);
  startTimers = [];
  instances.forEach((inst) => inst.stop());
  if (!silent) addLog("[Control] All bots stopped");
}
const find = (name) => instances.find((i) => i.name.toLowerCase() === String(name || "").toLowerCase());

// ============================================================
// WEB DASHBOARD
// ============================================================
const app = express();
app.use(express.json());
const PORT = Number(process.env.PORT || process.env.SERVER_PORT || 5000);

const esc = (s) => String(s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[m]);

const STYLE = `
*{box-sizing:border-box}body{font-family:-apple-system,Inter,sans-serif;background:#0d1117;color:#e6edf3;margin:0;padding:20px}
main{max-width:520px;margin:0 auto}h1{font-size:22px;margin:0 0 4px}p.sub{color:#8b949e;font-size:13px;margin:0 0 18px}
.card{background:#161b22;border:1px solid #21262d;border-radius:12px;padding:14px 16px;margin-bottom:10px}
.row{display:flex;justify-content:space-between;align-items:center;gap:8px}.name{font-weight:700}
.badge{font-size:12px;font-weight:700;padding:3px 10px;border-radius:20px}.on{background:#0d2218;color:#3fb950;border:1px solid #238636}
.off{background:#200d0d;color:#f85149;border:1px solid #da3633}.mut{color:#8b949e;font-size:12px;margin-top:6px;line-height:1.5}
.btns{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:14px 0}button,a.b{min-height:46px;border-radius:10px;font-weight:700;font-size:15px;font-family:inherit;cursor:pointer;display:flex;align-items:center;justify-content:center;text-decoration:none}
.start{border:2px solid #238636;background:#0d2218;color:#3fb950}.stop{border:2px solid #da3633;background:#200d0d;color:#f85149}
a.b{border:1px solid #21262d;background:#161b22;color:#8b949e;font-size:13px;font-weight:500}
`;

app.get("/", (req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(config.name)}</title><style>${STYLE}</style></head><body><main>
<h1>${esc(config.name)}</h1><p class="sub">${esc(config.server.ip)} &middot; ${instances.length} bots</p>
<div id="list"></div>
<div class="btns"><button class="start" onclick="act('/start')">Start all</button><button class="stop" onclick="act('/stop')">Stop all</button></div>
<div class="btns"><a class="b" href="/logs">View logs</a><a class="b" href="/health">JSON status</a></div>
</main><script>
function fmt(s){var h=Math.floor(s/3600),m=Math.floor(s%3600/60);return h?h+"h "+m+"m":m?m+"m "+(s%60)+"s":s+"s"}
function esc(t){var d=document.createElement("div");d.textContent=t;return d.innerHTML}
async function load(){try{var d=await (await fetch("/health")).json();
document.getElementById("list").innerHTML=d.bots.map(function(b){
var c=b.coords?"X "+Math.floor(b.coords.x)+" Y "+Math.floor(b.coords.y)+" Z "+Math.floor(b.coords.z):"no position";
var st=!b.running?"Stopped":b.connected?(b.arena==="active"?"Arena":b.arena==="pending"?"Arena ready":b.fighting?"Fighting":"Online"):"Connecting";
return '<div class="card"><div class="row"><span class="name">'+esc(b.name)+'</span><span class="badge '+(b.connected?"on":"off")+'">'+st+'</span></div>'
+'<div class="mut">'+c+(b.health!=null?" &middot; HP "+Math.round(b.health):"")+(b.world?" &middot; world "+esc(b.world):"")+' &middot; up '+fmt(b.uptime)+' &middot; reconnects '+b.reconnectAttempts+'</div></div>'}).join("")
+'<div class="mut">Memory: '+d.memoryMB.toFixed(0)+' MB heap</div>'}catch(e){}}
async function act(u){var r=await (await fetch(u,{method:"POST"})).json();alert(r.msg||"OK");load()}
setInterval(load,3000);load();
</script></body></html>`);
});

app.get("/health", (req, res) => {
  const bots = instances.map((i) => i.status());
  res.json({
    status: bots.some((b) => b.connected) ? "connected" : "disconnected",
    online: bots.filter((b) => b.connected).length,
    total: bots.length,
    memoryMB: process.memoryUsage().heapUsed / 1024 / 1024,
    rssMB: process.memoryUsage().rss / 1024 / 1024,
    bots,
  });
});

app.get("/ping", (req, res) => res.send("pong"));
app.get("/api/logs", (req, res) => res.json(getLogs()));

app.get("/logs", (req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(config.name)} - Logs</title><style>${STYLE}
#log{background:#0d1117;border:1px solid #21262d;border-radius:10px;padding:12px;height:60vh;overflow-y:auto;font:12px/1.6 monospace;white-space:pre-wrap;word-break:break-all;color:#8b949e}
.e{color:#ff7b72}.w{color:#e3b341}.s{color:#3fb950}.c{color:#58a6ff}
.in{display:flex;gap:8px;margin-top:10px}input{flex:1;background:#161b22;border:1px solid #30363d;color:#e6edf3;border-radius:8px;padding:10px;font-size:14px}
.in button{padding:0 18px;min-height:42px;border:1px solid #238636;background:#0d2218;color:#3fb950}</style></head><body><main>
<a class="b" href="/" style="margin-bottom:12px;min-height:38px">&larr; Dashboard</a>
<h1>Logs</h1><p class="sub">Commands: <code>@Name text</code> = one bot, <code>@all text</code> = every bot, no prefix = first online bot. Also /pos, /status, /help.</p>
<div id="log"></div>
<div class="in"><input id="cmd" placeholder="@FrostViper /spawn" autocomplete="off" autocapitalize="off"><button id="send">Send</button></div>
</main><script>
var box=document.getElementById("log"),inp=document.getElementById("cmd"),typing=false;
function cls(l){var x=l.toLowerCase();return x.indexOf("error")>-1||x.indexOf("fail")>-1?"e":x.indexOf("warn")>-1?"w":x.indexOf("[control]")>-1||x.indexOf("[console]")>-1?"c":x.indexOf("spawn")>-1||x.indexOf("joined")>-1?"s":""}
function esc(t){var d=document.createElement("div");d.textContent=t;return d.innerHTML}
async function load(){try{var l=await (await fetch("/api/logs")).json();var atEnd=box.scrollTop+box.clientHeight>=box.scrollHeight-40;
box.innerHTML=l.map(function(x){return '<div class="'+cls(x)+'">'+esc(x)+'</div>'}).join("");if(atEnd)box.scrollTop=box.scrollHeight}catch(e){}}
async function send(){var c=inp.value.trim();if(!c)return;inp.value="";
try{await fetch("/command",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({command:c})})}catch(e){}load()}
document.getElementById("send").onclick=send;inp.onkeydown=function(e){if(e.key==="Enter")send()};
setInterval(load,3000);load();setTimeout(function(){box.scrollTop=box.scrollHeight},300);
</script></body></html>`);
});

app.post("/start", (req, res) => {
  const one = req.body && req.body.bot ? find(req.body.bot) : null;
  if (one) { one.start(); addLog(`[Control] Started ${one.name}`); return res.json({ success: true, msg: `${one.name} started` }); }
  addLog("[Control] Starting all bots");
  startAll();
  res.json({ success: true, msg: "All bots starting (staggered)" });
});

app.post("/stop", (req, res) => {
  const one = req.body && req.body.bot ? find(req.body.bot) : null;
  if (one) { one.stop(); return res.json({ success: true, msg: `${one.name} stopped` }); }
  stopAll();
  res.json({ success: true, msg: "All bots stopped" });
});

app.post("/command", (req, res) => {
  let cmd = String((req.body && req.body.command) || "").trim();
  if (!cmd) return res.json({ success: false, msg: "Empty command." });
  addLog(`[Console] > ${cmd}`);

  if (cmd === "/help") {
    const msg = [
      "/help            - this help",
      "/pos             - positions of all bots",
      "/status          - status of all bots",
      "@Name <text>     - send text/command as one bot",
      "@all <text>      - send as every bot",
      "<text>           - send as the first online bot",
    ].join("\n");
    msg.split("\n").forEach((l) => addLog(`[Console] ${l}`));
    return res.json({ success: true, msg });
  }
  if (cmd === "/pos" || cmd === "/coords") {
    const msg = instances.map((i) => {
      const c = i.status().coords;
      return c ? `${i.name}: X=${Math.floor(c.x)} Y=${Math.floor(c.y)} Z=${Math.floor(c.z)}` : `${i.name}: unavailable`;
    }).join("\n");
    msg.split("\n").forEach((l) => addLog(`[Console] ${l}`));
    return res.json({ success: true, msg });
  }
  if (cmd === "/status") {
    const msg = instances.map((i) => {
      const s = i.status();
      return `${i.name}: ${s.connected ? "online" : s.running ? "connecting" : "stopped"} | up ${s.uptime}s | reconnects ${s.reconnectAttempts}`;
    }).join("\n");
    msg.split("\n").forEach((l) => addLog(`[Console] ${l}`));
    return res.json({ success: true, msg });
  }

  let targets;
  const m = cmd.match(/^@(\S+)\s+([\s\S]+)$/);
  if (m) {
    cmd = m[2];
    if (m[1].toLowerCase() === "all") targets = instances;
    else {
      const one = find(m[1]);
      if (!one) return res.json({ success: false, msg: `No bot named ${m[1]}` });
      targets = [one];
    }
  } else {
    const first = instances.find((i) => i.status().connected);
    targets = first ? [first] : [];
  }
  if (!targets.length) return res.json({ success: false, msg: "No connected bot." });

  const sent = [];
  for (const t of targets) {
    try { if (t.chat(cmd)) sent.push(t.name); } catch (e) { addLog(`[Console] ${t.name} error: ${e.message}`); }
  }
  const msg = sent.length ? `Sent as ${sent.join(", ")}: ${cmd}` : "Bot not connected yet.";
  addLog(`[Console] ${msg}`);
  res.json({ success: sent.length > 0, msg });
});

const server = app.listen(PORT, "0.0.0.0", () => addLog(`[Server] Dashboard on port ${server.address().port}`));
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") { addLog(`[Server] Port ${PORT} in use - trying ${PORT + 1}`); server.listen(PORT + 1, "0.0.0.0"); }
  else addLog(`[Server] HTTP error: ${err.message}`);
});

// Optional keep-alive for Render-style hosts
if (process.env.RENDER_EXTERNAL_URL) {
  const url = process.env.RENDER_EXTERNAL_URL;
  setInterval(() => {
    (url.startsWith("https") ? https : http).get(`${url}/ping`, () => {}).on("error", () => {});
  }, 10 * 60 * 1000);
}

// Memory log every 5 minutes (watch this on a 1 GiB server)
setInterval(() => {
  const m = process.memoryUsage();
  addLog(`[Memory] RSS ${(m.rss / 1048576).toFixed(0)} MB | Heap ${(m.heapUsed / 1048576).toFixed(0)} MB | online ${instances.filter((i) => i.status().connected).length}/${instances.length}`);
}, 5 * 60 * 1000);

// ============================================================
// CRASH SAFETY - one bot's crash must not take the others down
// ============================================================
process.on("uncaughtException", (err) => {
  addLog(`[FATAL] Uncaught Exception: ${err && err.message}`);
  setTimeout(() => instances.forEach((i) => i.recover()), 5000);
});
process.on("unhandledRejection", (reason) => {
  addLog(`[FATAL] Unhandled Rejection: ${reason}`);
  setTimeout(() => instances.forEach((i) => i.recover()), 5000);
});
// Let the hosting panel's Stop/Restart button actually stop the process.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => { addLog(`[System] ${sig} received - shutting down.`); stopAll(true); setTimeout(() => process.exit(0), 500); });
}

// ============================================================
// START
// ============================================================
addLog("=".repeat(44));
addLog(`  Scarlet multi-bot: ${instances.length} bots -> ${config.server.ip}:${config.server.port}`);
addLog(`  Bots: ${botNames.join(", ")}`);
addLog("=".repeat(44));
startAll();
