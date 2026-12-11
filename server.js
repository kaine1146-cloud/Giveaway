'use strict';

// TikTok LIVE giveaway server.
// - Reads TikTok chat (via the tiktok-live-connector package) and turns matching comments into entries.
// - Serves the stream overlay (/overlay.html) and the control panel (/panel.html).
// - Everything the pages show is pushed live over Server-Sent Events (/events).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const os = require('os');

// When other devices (your phone) are allowed in, the panel needs a password.
// It comes from PANEL_KEY, or is generated once and saved in panel-key.txt so it stays the same.
const LAN = HOST === '0.0.0.0' || HOST === '::';
function loadPanelKey() {
  if (process.env.PANEL_KEY) return process.env.PANEL_KEY;
  if (!LAN) return '';
  const file = path.join(__dirname, 'panel-key.txt');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved) return saved;
  } catch (e) {
    /* no saved key yet */
  }
  const fresh = crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(file, fresh + '\n');
  } catch (e) {
    /* keep it in memory only */
  }
  return fresh;
}
const PANEL_KEY = loadPanelKey();

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out;
}

// ---------------------------------------------------------------- state

const state = {
  phase: 'idle', // idle | open | closed | drawing | winner
  config: {
    prize: 'Giveaway',
    keyword: '!join',
    exact: true,
    durationSec: 0,
    autoDraw: false,
    excludePastWinners: true,
    spinSec: 6
  },
  entries: new Map(), // id -> { id, nickname, pic, at }
  roundWinnerIds: new Set(),
  winners: [], // history, oldest first: { id, nickname, pic, prize, at }
  winner: null,
  draw: null,
  endsAt: null,
  conn: { status: 'disconnected', username: '', message: '' },
  log: []
};

let phaseTimer = null;
let drawTimer = null;
let drawToken = 0;

function addLog(msg) {
  state.log.push({ t: Date.now(), msg: String(msg).slice(0, 300) });
  if (state.log.length > 100) state.log.shift();
  broadcast();
}

function pastWinnerIds() {
  return new Set(state.winners.map((w) => w.id));
}

function eligibleEntries() {
  const past = state.config.excludePastWinners ? pastWinnerIds() : new Set();
  const out = [];
  for (const e of state.entries.values()) {
    if (state.roundWinnerIds.has(e.id) || past.has(e.id)) continue;
    out.push(e);
  }
  return out;
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function publicState(full) {
  const all = Array.from(state.entries.values());
  const s = {
    now: Date.now(),
    phase: state.phase,
    config: state.config,
    count: all.length,
    eligible: eligibleEntries().length,
    recent: all.slice(-8).reverse().map((e) => ({ id: e.id, nickname: e.nickname, pic: e.pic })),
    endsAt: state.endsAt,
    draw: state.draw,
    winner: state.phase === 'winner' ? state.winner : null,
    winners: state.winners.slice(-50).reverse(),
    conn: state.conn,
    log: state.log.slice(-30)
  };
  if (full) s.entries = all.map((e) => ({ id: e.id, nickname: e.nickname }));
  return s;
}

// ---------------------------------------------------------------- live updates (SSE)

const clients = new Set();
let broadcastTimer = null;

function broadcast() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    let lite = null;
    let full = null;
    for (const c of clients) {
      let payload;
      if (c.full) payload = full || (full = JSON.stringify(publicState(true)));
      else payload = lite || (lite = JSON.stringify(publicState(false)));
      c.res.write('data: ' + payload + '\n\n');
    }
  }, 150);
}

setInterval(() => {
  for (const c of clients) c.res.write(': ping\n\n');
}, 20000).unref();

// ---------------------------------------------------------------- giveaway logic

function normalizeId(id) {
  return String(id).trim().toLowerCase();
}

function matches(comment) {
  const kw = state.config.keyword.trim().toLowerCase();
  const c = String(comment || '').trim().toLowerCase();
  if (!kw) return true;
  return state.config.exact ? c === kw : c.includes(kw);
}

function addEntry({ id, nickname, pic }) {
  if (state.phase !== 'open') return false;
  const key = normalizeId(id);
  if (!key || state.entries.has(key)) return false;
  state.entries.set(key, {
    id: key,
    nickname: String(nickname || id).slice(0, 40),
    pic: pic || '',
    at: Date.now()
  });
  broadcast();
  return true;
}

function handleComment({ id, nickname, pic, comment }) {
  if (state.phase !== 'open') return;
  if (!matches(comment)) return;
  addEntry({ id, nickname, pic });
}

function clearTimers() {
  clearTimeout(phaseTimer);
  phaseTimer = null;
  clearTimeout(drawTimer);
  drawTimer = null;
  drawToken++;
}

function startRound() {
  clearTimers();
  state.entries.clear();
  state.roundWinnerIds.clear();
  state.winner = null;
  state.draw = null;
  state.phase = 'open';
  const d = state.config.durationSec;
  state.endsAt = d > 0 ? Date.now() + d * 1000 : null;
  if (d > 0) {
    phaseTimer = setTimeout(() => {
      phaseTimer = null;
      if (state.phase !== 'open') return;
      closeEntries();
      if (state.config.autoDraw && eligibleEntries().length > 0) drawWinner();
    }, d * 1000);
  }
  addLog('Round started: "' + state.config.prize + '", keyword "' + state.config.keyword + '"');
}

function closeEntries() {
  if (state.phase !== 'open') throw new Error('Entries are not open.');
  clearTimeout(phaseTimer);
  phaseTimer = null;
  state.phase = 'closed';
  state.endsAt = null;
  addLog('Entries closed with ' + state.entries.size + ' entered');
}

function drawWinner() {
  if (!['open', 'closed', 'winner'].includes(state.phase)) throw new Error('Start a round first.');
  const pool = eligibleEntries();
  if (pool.length === 0) throw new Error('No eligible entries to draw from.');
  clearTimeout(phaseTimer);
  phaseTimer = null;
  clearTimeout(drawTimer);
  const token = ++drawToken;
  const w = pool[crypto.randomInt(pool.length)];
  const names = shuffle(Array.from(state.entries.values()).map((e) => e.nickname)).slice(0, 40);
  const spinMs = state.config.spinSec * 1000;
  state.endsAt = null;
  state.winner = null;
  state.draw = { startedAt: Date.now(), spinMs, names, landOn: w.nickname };
  state.phase = 'drawing';
  broadcast();
  drawTimer = setTimeout(() => {
    drawTimer = null;
    if (token !== drawToken || state.phase !== 'drawing') return;
    const record = { id: w.id, nickname: w.nickname, pic: w.pic, prize: state.config.prize, at: Date.now() };
    state.roundWinnerIds.add(w.id);
    state.winners.push(record);
    state.winner = record;
    state.phase = 'winner';
    addLog('Winner: ' + w.nickname + ' (@' + w.id + ')');
  }, spinMs + 300);
}

function redraw() {
  if (state.phase !== 'winner' || !state.winner) throw new Error('There is no winner to replace.');
  const skipped = state.winner;
  // Remove the skipped winner from history but keep them out of this round's draws.
  const idx = state.winners.lastIndexOf(skipped);
  if (idx >= 0) state.winners.splice(idx, 1);
  state.roundWinnerIds.add(skipped.id);
  addLog('Skipped winner ' + skipped.nickname + ', drawing again');
  drawWinner();
}

function resetRound() {
  clearTimers();
  state.entries.clear();
  state.roundWinnerIds.clear();
  state.winner = null;
  state.draw = null;
  state.endsAt = null;
  state.phase = 'idle';
  addLog('Round reset');
}

// ---------------------------------------------------------------- TikTok connection

let tiktok = null;
let wantConnected = false;
let reconnectTimer = null;
let reconnectTries = 0;

function setConn(status, username, message) {
  state.conn = { status, username: username || '', message: message || '' };
  broadcast();
}

function pickPic(u) {
  const p = u && u.profilePicture;
  if (p && Array.isArray(p.url) && p.url[0]) return p.url[0];
  if (p && typeof p.url === 'string') return p.url;
  if (u && u.profilePictureUrl) return u.profilePictureUrl;
  return '';
}

function onChat(data) {
  const u = (data && data.user) || data || {};
  const id = u.uniqueId || (data && data.uniqueId);
  if (!id) return;
  handleComment({
    id,
    nickname: u.nickname || (data && data.nickname) || id,
    pic: pickPic(u),
    comment: data && data.comment
  });
}

function teardownTikTok() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const c = tiktok;
  tiktok = null;
  if (c) {
    try {
      c.removeAllListeners();
      c.on('error', () => {});
      c.disconnect();
    } catch (e) {
      /* ignore */
    }
  }
}

async function connectTikTok(username) {
  teardownTikTok();
  let lib;
  try {
    // The package is an ES module, so it has to be loaded with import() from this file.
    lib = await import('tiktok-live-connector');
  } catch (e) {
    wantConnected = false;
    if (e && e.code === 'ERR_MODULE_NOT_FOUND') {
      setConn('error', username, 'The TikTok chat package is not installed. Run "npm install" in the giveaway folder, then restart.');
      addLog('tiktok-live-connector is missing. Run npm install.');
    } else {
      const msg = String((e && e.message) || e).slice(0, 200);
      setConn('error', username, 'Could not load the TikTok chat package: ' + msg);
      addLog('Could not load tiktok-live-connector: ' + msg);
    }
    return;
  }
  setConn('connecting', username, '');
  const conn = new lib.TikTokLiveConnection(username);
  tiktok = conn;
  conn.on('chat', onChat);
  conn.on('error', (err) => {
    addLog('TikTok error: ' + ((err && err.message) || err));
  });
  conn.on('disconnected', () => {
    if (tiktok !== conn) return;
    if (!wantConnected) return;
    reconnectTries++;
    if (reconnectTries > 5) {
      wantConnected = false;
      setConn('error', username, 'Lost connection to the live and could not reconnect.');
      return;
    }
    setConn('connecting', username, 'Reconnecting (try ' + reconnectTries + ')');
    reconnectTimer = setTimeout(() => {
      if (wantConnected) connectTikTok(username);
    }, 4000 * reconnectTries);
  });
  conn.on('streamEnd', () => {
    wantConnected = false;
    setConn('error', username, 'The live stream ended.');
    addLog('The live stream ended');
  });
  try {
    await conn.connect();
    if (tiktok !== conn) return;
    reconnectTries = 0;
    setConn('connected', username, '');
    addLog('Connected to @' + username + ' chat');
  } catch (err) {
    if (tiktok !== conn) return;
    const msg = String((err && err.message) || err).slice(0, 240);
    wantConnected = false;
    setConn('error', username, msg);
    addLog('Could not connect: ' + msg);
  }
}

// ---------------------------------------------------------------- API

const NAMES = ['Brainrot Bob', 'tung_tung', 'sahur_fan', 'LaVaca', 'noobmaster', 'cappuccino', 'bombardiro', 'ballerina', 'sigma_sam', 'skibidi_sue', 'frogger', 'glorbo', 'mango_man', 'steal_king', 'lucky_lou', 'pixelpete'];

const actions = {
  connect(body) {
    const username = String(body.username || '').replace(/^@/, '').trim();
    if (!/^[A-Za-z0-9._]{1,40}$/.test(username)) throw new Error('Enter your TikTok username (letters, numbers, dots, underscores).');
    wantConnected = true;
    reconnectTries = 0;
    connectTikTok(username);
  },
  disconnect() {
    wantConnected = false;
    teardownTikTok();
    setConn('disconnected', state.conn.username, '');
    addLog('Disconnected from TikTok chat');
  },
  config(body) {
    const c = state.config;
    if (typeof body.prize === 'string') c.prize = body.prize.slice(0, 60);
    if (typeof body.keyword === 'string') c.keyword = body.keyword.slice(0, 40);
    if (typeof body.exact === 'boolean') c.exact = body.exact;
    if (body.durationSec !== undefined) c.durationSec = Math.max(0, Math.min(3600, Math.floor(Number(body.durationSec) || 0)));
    if (typeof body.autoDraw === 'boolean') c.autoDraw = body.autoDraw;
    if (typeof body.excludePastWinners === 'boolean') c.excludePastWinners = body.excludePastWinners;
    if (body.spinSec !== undefined) c.spinSec = Math.max(2, Math.min(15, Math.floor(Number(body.spinSec) || 6)));
    broadcast();
  },
  start() {
    startRound();
  },
  close() {
    closeEntries();
  },
  draw() {
    drawWinner();
  },
  redraw() {
    redraw();
  },
  reset() {
    resetRound();
  },
  clearWinners() {
    state.winners.length = 0;
    broadcast();
  },
  remove(body) {
    const id = normalizeId(body.id || '');
    if (!state.entries.delete(id)) throw new Error('That entry is not in the list.');
    broadcast();
  },
  testAdd(body) {
    if (state.phase !== 'open') throw new Error('Start a round first, then add test entries.');
    const n = Math.max(1, Math.min(200, Math.floor(Number(body.n) || 5)));
    for (let i = 0; i < n; i++) {
      const base = NAMES[crypto.randomInt(NAMES.length)];
      const suffix = crypto.randomInt(10000);
      addEntry({ id: 'test_' + base + suffix, nickname: base + ' ' + suffix, pic: '' });
    }
  },
  testChat(body) {
    const user = String(body.user || 'test_viewer').slice(0, 30);
    handleComment({ id: user, nickname: user, pic: '', comment: String(body.comment || '') });
  }
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 100000) {
        reject(new Error('Request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error('Bad JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch (e) {
    res.writeHead(400);
    return res.end('Bad request');
  }
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      // If the public folder didn't make it into the install, fall back to the built-in copies.
      const name = rel.replace(/^[\\/]+/, '');
      if (Object.prototype.hasOwnProperty.call(EMBEDDED, name)) {
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
        return res.end(EMBEDDED[name]);
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store'
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    const client = { res, full: url.searchParams.get('full') === '1' };
    clients.add(client);
    res.write('retry: 2000\n\n');
    res.write('data: ' + JSON.stringify(publicState(client.full)) + '\n\n');
    req.on('close', () => clients.delete(client));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, publicState(url.searchParams.get('full') === '1'));
  }

  if (req.method === 'POST' && pathname.startsWith('/api/')) {
    if (PANEL_KEY && req.headers['x-key'] !== PANEL_KEY) {
      return sendJson(res, 401, { ok: false, error: 'Wrong or missing panel key. Open the panel with ?key=YOUR_KEY at the end of the address.' });
    }
    const name = pathname.slice(5);
    const fn = Object.prototype.hasOwnProperty.call(actions, name) ? actions[name] : null;
    if (!fn) return sendJson(res, 404, { ok: false, error: 'Unknown action' });
    try {
      const body = await readBody(req);
      fn(body);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const redirects = { '/': '/panel.html', '/panel': '/panel.html', '/overlay': '/overlay.html' };
    if (redirects[pathname]) {
      res.writeHead(302, { location: redirects[pathname] + url.search });
      return res.end();
    }
    return serveStatic(req, res, pathname);
  }

  res.writeHead(405);
  res.end('Method not allowed');
});

process.on('unhandledRejection', (err) => {
  addLog('Unexpected error: ' + ((err && err.message) || err));
});

server.on('error', (err) => {
  if (require.main !== module) return; // when embedded in the desktop app, main.js shows the error
  if (err && err.code === 'EADDRINUSE') {
    console.error('\n  Port ' + PORT + ' is already in use. Is the giveaway already running? Close it, or start with PORT=4000.\n');
  } else {
    console.error('\n  Could not start: ' + ((err && err.message) || err) + '\n');
  }
  process.exit(1);
});

module.exports = server;

server.listen(PORT, HOST, () => {
  const shown = LAN ? 'localhost' : HOST;
  console.log('');
  console.log('  TikTok giveaway is running');
  console.log('  Stream overlay (put this in your streaming software):');
  console.log('    http://' + shown + ':' + PORT + '/overlay.html');
  console.log('  Control panel on this computer:');
  console.log('    http://' + shown + ':' + PORT + '/panel.html' + (PANEL_KEY ? '?key=' + PANEL_KEY : ''));
  if (LAN) {
    const ips = lanAddresses();
    console.log('  Control panel on your phone (same Wi-Fi as this computer):');
    if (ips.length === 0) console.log('    (no network address found, is this computer on Wi-Fi?)');
    ips.forEach((ip) => console.log('    http://' + ip + ':' + PORT + '/panel.html?key=' + PANEL_KEY));
  }
  console.log('');
});

// <<EMBEDDED-PAGES-START>>
// Copies of the pages in /public, used only if that folder is missing from the install.
// Generated: do not edit by hand.
const EMBEDDED = {"panel.html":"<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Giveaway control panel</title>\n<style>\n:root{\n  --bg:#0e0a1a;\n  --panel:#181129;\n  --panel2:#211838;\n  --line:#33274f;\n  --text:#f4f0ff;\n  --muted:#b9add9;\n  --lime:#b6ff3b;\n  --purple:#8b5cf6;\n  --red:#ff6b7a;\n  --amber:#ffc53d;\n}\n*{box-sizing:border-box}\nhtml,body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;font-size:15px}\n.wrap{max-width:1100px;margin:0 auto;padding:16px}\nheader{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px}\nh1{margin:0;font-size:22px}\nh2{margin:0 0 10px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}\n.pills{display:flex;flex-wrap:wrap;gap:8px}\n.pill{padding:6px 12px;border-radius:99px;background:var(--panel2);border:1px solid var(--line);font-size:13px;font-weight:600}\n.pill.ok{border-color:var(--lime);color:var(--lime)}\n.pill.warn{border-color:var(--amber);color:var(--amber)}\n.pill.bad{border-color:var(--red);color:var(--red)}\n.grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:14px}\n@media (max-width:780px){.grid{grid-template-columns:minmax(0,1fr)}}\n.col{display:flex;flex-direction:column;gap:14px;min-width:0}\n.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px}\nlabel{display:block;margin:10px 0 4px;font-size:13px;color:var(--muted)}\nlabel:first-of-type{margin-top:0}\ninput[type=text],input[type=number],select{\n  width:100%;height:40px;padding:0 10px;border-radius:10px;border:1px solid var(--line);\n  background:var(--bg);color:var(--text);font-size:15px;font-family:inherit}\ninput:focus,select:focus,button:focus-visible{outline:2px solid var(--purple);outline-offset:1px}\n.row{display:flex;gap:8px;align-items:center}\n.row>*{min-width:0}\n.two{display:grid;grid-template-columns:1fr 1fr;gap:10px}\n.check{display:flex;align-items:center;gap:10px;margin:10px 0 0;color:var(--text);font-size:14px}\n.check input{width:20px;height:20px;accent-color:var(--purple)}\nbutton{\n  height:44px;padding:0 16px;border-radius:10px;border:1px solid var(--line);\n  background:var(--panel2);color:var(--text);font-size:14px;font-weight:700;font-family:inherit;cursor:pointer}\nbutton:hover:not(:disabled){border-color:var(--purple)}\nbutton:disabled{opacity:.4;cursor:not-allowed}\nbutton.go{background:var(--lime);border-color:var(--lime);color:#10081f}\nbutton.hot{background:var(--purple);border-color:var(--purple);color:#fff}\nbutton.danger{color:var(--red)}\nbutton.small{height:30px;padding:0 10px;font-size:12px}\n.btns{display:grid;grid-template-columns:1fr 1fr;gap:10px}\n.btns .wide{grid-column:1 / -1}\n.big{height:54px;font-size:16px}\n.status{margin-top:8px;font-size:13px;color:var(--muted);min-height:18px}\n.stat{display:flex;gap:18px;margin-bottom:12px}\n.stat div b{display:block;font-size:30px;line-height:1.1;font-variant-numeric:tabular-nums}\n.stat div span{font-size:12px;color:var(--muted)}\n.list{list-style:none;margin:8px 0 0;padding:0;max-height:260px;overflow:auto;border:1px solid var(--line);border-radius:10px}\n.list li{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-bottom:1px solid var(--line);font-size:14px}\n.list li:last-child{border-bottom:0}\n.list .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.list .sub{color:var(--muted);font-size:12px}\n.empty{padding:12px;color:var(--muted);font-size:13px}\n.log{font-size:12px;color:var(--muted);max-height:150px;overflow:auto;margin:0;padding:0;list-style:none}\n.log li{padding:3px 0;border-bottom:1px dashed var(--line)}\n.link{display:flex;gap:8px;margin-top:6px}\n.link input{flex:1}\n.hint{margin:8px 0 0;font-size:12px;color:var(--muted);line-height:1.45}\n#toast{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);max-width:92vw;padding:10px 16px;border-radius:10px;\n  background:#3a1220;border:1px solid var(--red);color:#fff;font-size:14px;opacity:0;pointer-events:none;transition:opacity .2s}\n#toast.show{opacity:1}\n</style>\n</head>\n<body>\n<div class=\"wrap\">\n  <header>\n    <h1>Giveaway control panel</h1>\n    <div class=\"pills\">\n      <span class=\"pill\" id=\"connPill\">Not connected</span>\n      <span class=\"pill\" id=\"phasePill\">Idle</span>\n    </div>\n  </header>\n\n  <div class=\"grid\">\n    <div class=\"col\">\n      <section class=\"card\" aria-labelledby=\"hConn\">\n        <h2 id=\"hConn\">1 · TikTok chat</h2>\n        <label for=\"username\">Your TikTok username (you must be live)</label>\n        <div class=\"row\">\n          <input type=\"text\" id=\"username\" placeholder=\"@yourname\" autocomplete=\"off\" autocapitalize=\"off\" spellcheck=\"false\">\n          <button class=\"hot\" id=\"btnConnect\">Connect</button>\n          <button id=\"btnDisconnect\">Stop</button>\n        </div>\n        <div class=\"status\" id=\"connMsg\"></div>\n      </section>\n\n      <section class=\"card\" aria-labelledby=\"hSetup\">\n        <h2 id=\"hSetup\">2 · Giveaway setup</h2>\n        <label for=\"prize\">Prize (shown on stream)</label>\n        <input type=\"text\" id=\"prize\" maxlength=\"60\" placeholder=\"e.g. Secret brainrot\">\n        <div class=\"two\">\n          <div>\n            <label for=\"keyword\">Chat keyword</label>\n            <input type=\"text\" id=\"keyword\" maxlength=\"40\" placeholder=\"!join\">\n          </div>\n          <div>\n            <label for=\"match\">Match</label>\n            <select id=\"match\">\n              <option value=\"exact\">Exact message</option>\n              <option value=\"contains\">Message contains it</option>\n            </select>\n          </div>\n        </div>\n        <div class=\"two\">\n          <div>\n            <label for=\"duration\">Entry time (seconds, 0 = manual)</label>\n            <input type=\"number\" id=\"duration\" min=\"0\" max=\"3600\" step=\"10\">\n          </div>\n          <div>\n            <label for=\"spin\">Winner spin (seconds)</label>\n            <input type=\"number\" id=\"spin\" min=\"2\" max=\"15\">\n          </div>\n        </div>\n        <label class=\"check\"><input type=\"checkbox\" id=\"autoDraw\"> Draw a winner automatically when the timer ends</label>\n        <label class=\"check\"><input type=\"checkbox\" id=\"noRepeat\"> Past winners can't win again</label>\n        <p class=\"hint\">One entry per person. Leave the keyword empty to let any chat message count as an entry.</p>\n      </section>\n\n      <section class=\"card\" aria-labelledby=\"hLinks\">\n        <h2 id=\"hLinks\">Overlay for your stream</h2>\n        <div class=\"link\">\n          <input type=\"text\" id=\"overlayUrl\" readonly aria-label=\"Overlay address\">\n          <button id=\"btnCopy\">Copy</button>\n        </div>\n        <p class=\"hint\">Add this address as a browser/web source in your streaming software and size it to your screen. The background is see-through. Add <b>?pos=center</b> or <b>?pos=bottom</b> to move the card, or <b>?bg=%2300ff00</b> if you need a green screen background.</p>\n      </section>\n    </div>\n\n    <div class=\"col\">\n      <section class=\"card\" aria-labelledby=\"hRound\">\n        <h2 id=\"hRound\">3 · Run it</h2>\n        <div class=\"stat\">\n          <div><b id=\"statCount\">0</b><span>entered</span></div>\n          <div><b id=\"statElig\">0</b><span>can win</span></div>\n          <div><b id=\"statTimer\">–</b><span>time left</span></div>\n        </div>\n        <div class=\"btns\">\n          <button class=\"go big wide\" id=\"btnStart\">Start giveaway</button>\n          <button id=\"btnClose\">Close entries</button>\n          <button class=\"hot\" id=\"btnDraw\">Draw winner</button>\n          <button id=\"btnRedraw\">Winner not here? Redraw</button>\n          <button class=\"danger\" id=\"btnReset\">End and clear</button>\n        </div>\n        <div class=\"status\" id=\"winnerMsg\"></div>\n      </section>\n\n      <section class=\"card\" aria-labelledby=\"hEntries\">\n        <h2 id=\"hEntries\">Entries</h2>\n        <label for=\"search\" style=\"margin-top:0\">Search</label>\n        <input type=\"text\" id=\"search\" placeholder=\"Find a name\" autocomplete=\"off\">\n        <ul class=\"list\" id=\"entries\"></ul>\n      </section>\n\n      <section class=\"card\" aria-labelledby=\"hWinners\">\n        <h2 id=\"hWinners\">Winners so far</h2>\n        <ul class=\"list\" id=\"winners\"></ul>\n        <div class=\"row\" style=\"margin-top:8px\"><button class=\"small\" id=\"btnClearWinners\">Clear winner history</button></div>\n      </section>\n\n      <section class=\"card\" aria-labelledby=\"hTest\">\n        <h2 id=\"hTest\">Test it without going live</h2>\n        <div class=\"row\">\n          <button class=\"small\" id=\"btnTest5\">Add 5 fake entries</button>\n          <button class=\"small\" id=\"btnTest50\">Add 50</button>\n          <button class=\"small\" id=\"btnTestChat\">Send a fake chat message</button>\n        </div>\n        <p class=\"hint\">Start a giveaway first. The fake chat message uses the keyword you set above.</p>\n        <h2 style=\"margin-top:14px\">Activity</h2>\n        <ul class=\"log\" id=\"log\"></ul>\n      </section>\n    </div>\n  </div>\n</div>\n<div id=\"toast\" role=\"status\" aria-live=\"polite\"></div>\n\n<script>\n(function () {\n  var $ = function (id) { return document.getElementById(id); };\n  var KEY = new URLSearchParams(location.search).get('key') || '';\n  var state = null;\n  var clockOffset = 0;\n  var cfgTimer = null;\n\n  // ---- helpers\n  function toast(msg) {\n    var t = $('toast');\n    t.textContent = msg;\n    t.classList.add('show');\n    clearTimeout(toast._t);\n    toast._t = setTimeout(function () { t.classList.remove('show'); }, 4000);\n  }\n  function api(action, body) {\n    return fetch('/api/' + action, {\n      method: 'POST',\n      headers: { 'content-type': 'application/json', 'x-key': KEY },\n      body: JSON.stringify(body || {})\n    }).then(function (r) {\n      return r.json().catch(function () { return { ok: false, error: 'Bad response from server' }; });\n    }).then(function (j) {\n      if (!j.ok) toast(j.error || 'Something went wrong');\n      return j;\n    }).catch(function () {\n      toast('Cannot reach the server. Is it still running?');\n      return { ok: false };\n    });\n  }\n  function fmt(ms) {\n    var s = Math.max(0, Math.ceil(ms / 1000));\n    var m = Math.floor(s / 60), r = s % 60;\n    return m + ':' + (r < 10 ? '0' : '') + r;\n  }\n  function setIfIdle(el, value) {\n    if (document.activeElement === el) return;\n    if (el.type === 'checkbox') el.checked = !!value;\n    else el.value = value;\n  }\n\n  // ---- settings -> server\n  function sendConfig() {\n    clearTimeout(cfgTimer);\n    cfgTimer = setTimeout(function () {\n      api('config', {\n        prize: $('prize').value,\n        keyword: $('keyword').value,\n        exact: $('match').value === 'exact',\n        durationSec: Number($('duration').value) || 0,\n        spinSec: Number($('spin').value) || 6,\n        autoDraw: $('autoDraw').checked,\n        excludePastWinners: $('noRepeat').checked\n      });\n    }, 350);\n  }\n  ['prize', 'keyword', 'duration', 'spin'].forEach(function (id) { $(id).addEventListener('input', sendConfig); });\n  ['match', 'autoDraw', 'noRepeat'].forEach(function (id) { $(id).addEventListener('change', sendConfig); });\n\n  // ---- buttons\n  $('btnConnect').onclick = function () {\n    try { localStorage.setItem('giveaway.user', $('username').value); } catch (e) { /* ignore */ }\n    api('connect', { username: $('username').value });\n  };\n  $('username').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('btnConnect').click(); });\n  $('btnDisconnect').onclick = function () { api('disconnect'); };\n  $('btnStart').onclick = function () {\n    if (state && state.count > 0 && !confirm('Start a new giveaway? This clears the ' + state.count + ' current entries.')) return;\n    clearTimeout(cfgTimer);\n    // make sure the latest settings are saved before the round starts\n    api('config', {\n      prize: $('prize').value, keyword: $('keyword').value, exact: $('match').value === 'exact',\n      durationSec: Number($('duration').value) || 0, spinSec: Number($('spin').value) || 6,\n      autoDraw: $('autoDraw').checked, excludePastWinners: $('noRepeat').checked\n    }).then(function () { return api('start'); });\n  };\n  $('btnClose').onclick = function () { api('close'); };\n  $('btnDraw').onclick = function () { api('draw'); };\n  $('btnRedraw').onclick = function () { api('redraw'); };\n  $('btnReset').onclick = function () {\n    if (state && state.count > 0 && !confirm('End the giveaway and clear ' + state.count + ' entries?')) return;\n    api('reset');\n  };\n  $('btnClearWinners').onclick = function () { api('clearWinners'); };\n  $('btnTest5').onclick = function () { api('testAdd', { n: 5 }); };\n  $('btnTest50').onclick = function () { api('testAdd', { n: 50 }); };\n  $('btnTestChat').onclick = function () {\n    api('testChat', { user: 'viewer' + Math.floor(Math.random() * 100000), comment: $('keyword').value });\n  };\n  $('btnCopy').onclick = function () {\n    var el = $('overlayUrl');\n    el.select();\n    var done = function () { toast('Overlay address copied'); };\n    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(el.value).then(done, function () { document.execCommand('copy'); done(); });\n    else { document.execCommand('copy'); done(); }\n  };\n  $('search').addEventListener('input', function () { if (state) renderEntries(state); });\n\n  // ---- render\n  var PHASES = { idle: 'Idle', open: 'Entries open', closed: 'Entries closed', drawing: 'Drawing…', winner: 'Winner picked' };\n\n  function render(s) {\n    state = s;\n    clockOffset = s.now - Date.now();\n\n    // connection\n    var cp = $('connPill');\n    var map = {\n      connected: ['Connected to @' + s.conn.username, 'ok'],\n      connecting: ['Connecting…', 'warn'],\n      error: ['Connection problem', 'bad'],\n      disconnected: ['Not connected', '']\n    };\n    var m = map[s.conn.status] || map.disconnected;\n    cp.textContent = m[0];\n    cp.className = 'pill ' + m[1];\n    $('connMsg').textContent = s.conn.message || (s.conn.status === 'connected' ? 'Chat is live. Entries will appear below once you start the giveaway.' : '');\n    $('phasePill').textContent = PHASES[s.phase] || s.phase;\n    $('phasePill').className = 'pill ' + (s.phase === 'open' ? 'ok' : s.phase === 'winner' ? 'ok' : '');\n\n    // settings inputs (don't fight the user while typing)\n    var c = s.config;\n    setIfIdle($('username'), $('username').value || s.conn.username || '');\n    setIfIdle($('prize'), c.prize);\n    setIfIdle($('keyword'), c.keyword);\n    setIfIdle($('match'), c.exact ? 'exact' : 'contains');\n    setIfIdle($('duration'), c.durationSec);\n    setIfIdle($('spin'), c.spinSec);\n    setIfIdle($('autoDraw'), c.autoDraw);\n    setIfIdle($('noRepeat'), c.excludePastWinners);\n\n    // buttons\n    var p = s.phase;\n    $('btnStart').disabled = p === 'drawing';\n    $('btnStart').textContent = p === 'idle' ? 'Start giveaway' : 'Start a new giveaway';\n    $('btnClose').disabled = p !== 'open';\n    $('btnDraw').disabled = !((p === 'open' || p === 'closed' || p === 'winner') && s.eligible > 0);\n    $('btnDraw').textContent = p === 'winner' ? 'Draw another winner' : 'Draw winner';\n    $('btnRedraw').disabled = p !== 'winner';\n    $('btnReset').disabled = p === 'idle' && s.count === 0;\n    $('btnTest5').disabled = $('btnTest50').disabled = $('btnTestChat').disabled = p !== 'open';\n\n    $('statCount').textContent = s.count;\n    $('statElig').textContent = s.eligible;\n    tickTimer();\n\n    $('winnerMsg').textContent = s.winner ? 'Winner: ' + s.winner.nickname + ' (@' + s.winner.id + ')' :\n      (p === 'drawing' ? 'Spinning…' : '');\n\n    renderEntries(s);\n    renderWinners(s);\n    renderLog(s);\n  }\n\n  function li(parent, name, sub, onRemove) {\n    var item = document.createElement('li');\n    var left = document.createElement('span');\n    left.className = 'nm';\n    left.textContent = name;\n    if (sub) {\n      var sp = document.createElement('span');\n      sp.className = 'sub';\n      sp.textContent = ' ' + sub;\n      left.appendChild(sp);\n    }\n    item.appendChild(left);\n    if (onRemove) {\n      var b = document.createElement('button');\n      b.className = 'small';\n      b.textContent = 'Remove';\n      b.setAttribute('aria-label', 'Remove ' + name);\n      b.onclick = onRemove;\n      item.appendChild(b);\n    }\n    parent.appendChild(item);\n  }\n  function emptyNote(ul, text) {\n    var li2 = document.createElement('li');\n    li2.className = 'empty';\n    li2.textContent = text;\n    ul.appendChild(li2);\n  }\n\n  function renderEntries(s) {\n    var ul = $('entries');\n    ul.textContent = '';\n    var q = $('search').value.trim().toLowerCase();\n    var list = (s.entries || []).slice().reverse();\n    if (q) list = list.filter(function (e) { return e.nickname.toLowerCase().indexOf(q) >= 0 || e.id.indexOf(q) >= 0; });\n    if (!list.length) {\n      emptyNote(ul, s.count ? 'No match for that search.' : 'No entries yet.');\n      return;\n    }\n    list.slice(0, 300).forEach(function (e) {\n      li(ul, e.nickname, '@' + e.id, function () { api('remove', { id: e.id }); });\n    });\n    if (list.length > 300) emptyNote(ul, 'Showing the newest 300 of ' + list.length + '. Use search to find others.');\n  }\n\n  function renderWinners(s) {\n    var ul = $('winners');\n    ul.textContent = '';\n    if (!s.winners.length) { emptyNote(ul, 'No winners yet.'); return; }\n    s.winners.forEach(function (w) {\n      li(ul, w.nickname, '@' + w.id + ' · ' + w.prize, null);\n    });\n  }\n\n  function renderLog(s) {\n    var ul = $('log');\n    ul.textContent = '';\n    s.log.slice().reverse().forEach(function (l) {\n      var item = document.createElement('li');\n      var d = new Date(l.t);\n      item.textContent = d.toLocaleTimeString() + '  ' + l.msg;\n      ul.appendChild(item);\n    });\n  }\n\n  function tickTimer() {\n    var el = $('statTimer');\n    if (state && state.phase === 'open' && state.endsAt) el.textContent = fmt(state.endsAt - (Date.now() + clockOffset));\n    else el.textContent = '–';\n  }\n  setInterval(tickTimer, 250);\n\n  // ---- startup\n  $('overlayUrl').value = location.origin + '/overlay.html';\n  try {\n    var saved = localStorage.getItem('giveaway.user');\n    if (saved) $('username').value = saved;\n  } catch (e) { /* ignore */ }\n\n  var es = new EventSource('/events?full=1');\n  es.onmessage = function (e) {\n    try { render(JSON.parse(e.data)); } catch (err) { /* ignore bad frame */ }\n  };\n  es.onerror = function () {\n    var cp = $('connPill');\n    cp.textContent = 'Panel lost the server. Retrying…';\n    cp.className = 'pill bad';\n  };\n})();\n</script>\n</body>\n</html>\n","overlay.html":"<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Giveaway overlay</title>\n<style>\n:root{\n  --lime:#b6ff3b;\n  --purple:#8b5cf6;\n  --card:rgba(15,10,31,0.93);\n  --text:#ffffff;\n  --muted:#d6cdf5;\n}\n*{box-sizing:border-box}\nhtml,body{margin:0;height:100%;overflow:hidden;background:transparent;color:var(--text);\n  font-family:\"Arial Black\",\"Segoe UI Black\",Impact,system-ui,sans-serif}\n#stage{position:fixed;inset:0;display:flex;justify-content:center;pointer-events:none}\n#stage.pos-top{align-items:flex-start;padding-top:4vmin}\n#stage.pos-center{align-items:center}\n#stage.pos-bottom{align-items:flex-end;padding-bottom:4vmin}\n\n.card{\n  width:min(88vw,115vmin);\n  padding:4vmin 4.5vmin;\n  border-radius:4vmin;\n  background:var(--card);\n  border:0.7vmin solid var(--lime);\n  box-shadow:0 0 5vmin rgba(139,92,246,.55), inset 0 0 4vmin rgba(139,92,246,.25);\n  text-align:center;\n  transition:opacity .35s, transform .35s;\n}\n.card.hidden{opacity:0;transform:translateY(3vmin) scale(.96)}\n\n.tag{\n  display:inline-block;\n  padding:.9vmin 3vmin;\n  border-radius:99vmin;\n  background:var(--lime);\n  color:#10081f;\n  font-size:2.8vmin;\n  letter-spacing:.35vmin;\n}\n.prize{\n  margin-top:2vmin;\n  font-size:6.4vmin;\n  line-height:1.1;\n  overflow-wrap:anywhere;\n  text-shadow:0 0 3vmin rgba(139,92,246,.8);\n}\n.view{display:none;margin-top:3vmin}\n.view.on{display:block}\n\n.how{font-size:3.6vmin;color:var(--muted);line-height:1.3}\n.kw{\n  display:inline-block;\n  margin:0 .8vmin;\n  padding:.4vmin 2vmin;\n  border-radius:2vmin;\n  background:var(--purple);\n  color:#fff;\n  font-size:4.6vmin;\n  overflow-wrap:anywhere;\n}\n.stats{display:flex;justify-content:center;gap:5vmin;margin-top:3vmin}\n.stat b{display:block;font-size:8vmin;line-height:1;color:var(--lime);font-variant-numeric:tabular-nums}\n.stat span{display:block;margin-top:.8vmin;font-size:2.6vmin;color:var(--muted);letter-spacing:.3vmin}\n.bump{animation:bump .3s ease-out}\n@keyframes bump{0%{transform:scale(1)}40%{transform:scale(1.18)}100%{transform:scale(1)}}\n\n.ticker{display:flex;flex-wrap:wrap;justify-content:center;gap:1.2vmin;margin-top:3vmin;min-height:5vmin}\n.chip{\n  max-width:100%;\n  padding:.8vmin 2vmin;\n  border-radius:99vmin;\n  background:rgba(255,255,255,.12);\n  font-size:2.6vmin;\n  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;\n  animation:pop .35s ease-out;\n}\n@keyframes pop{from{opacity:0;transform:scale(.7)}to{opacity:1;transform:scale(1)}}\n\n.reel{\n  margin:0 auto;\n  padding:3vmin 2vmin;\n  border-radius:3vmin;\n  background:rgba(139,92,246,.22);\n  border:.5vmin dashed var(--lime);\n}\n.reel .name{font-size:7vmin;line-height:1.15;overflow-wrap:anywhere}\n.spinlabel{margin-bottom:2vmin;font-size:3vmin;color:var(--muted);letter-spacing:.4vmin}\n\n.winpic{\n  display:block;margin:0 auto 2vmin;\n  width:18vmin;height:18vmin;border-radius:50%;object-fit:cover;\n  border:.7vmin solid var(--lime);background:#2a1d4d;\n}\n.winpic.none{display:none}\n.winlabel{font-size:3.6vmin;color:var(--lime);letter-spacing:.8vmin}\n.winname{margin-top:1.2vmin;font-size:8vmin;line-height:1.1;overflow-wrap:anywhere;text-shadow:0 0 3vmin rgba(182,255,59,.6)}\n.winid{margin-top:1.2vmin;font-size:3vmin;color:var(--muted)}\n.closed{font-size:4vmin;color:var(--muted)}\n\n#confetti{position:fixed;inset:0;width:100%;height:100%;pointer-events:none}\n</style>\n</head>\n<body>\n<div id=\"stage\" class=\"pos-top\">\n  <div id=\"card\" class=\"card hidden\">\n    <div class=\"tag\" id=\"tag\">GIVEAWAY</div>\n    <div class=\"prize\" id=\"prize\"></div>\n\n    <div class=\"view\" id=\"vOpen\">\n      <div class=\"how\">Type <span class=\"kw\" id=\"kw\"></span> in chat to enter</div>\n      <div class=\"stats\">\n        <div class=\"stat\"><b id=\"count\">0</b><span>ENTERED</span></div>\n        <div class=\"stat\" id=\"timerBox\"><b id=\"timer\">0:00</b><span>LEFT</span></div>\n      </div>\n      <div class=\"ticker\" id=\"ticker\"></div>\n    </div>\n\n    <div class=\"view\" id=\"vClosed\">\n      <div class=\"closed\">Entries closed</div>\n      <div class=\"stats\"><div class=\"stat\"><b id=\"count2\">0</b><span>ENTERED</span></div></div>\n    </div>\n\n    <div class=\"view\" id=\"vSpin\">\n      <div class=\"spinlabel\">PICKING A WINNER</div>\n      <div class=\"reel\"><div class=\"name\" id=\"reel\">&nbsp;</div></div>\n    </div>\n\n    <div class=\"view\" id=\"vWin\">\n      <img class=\"winpic none\" id=\"winPic\" alt=\"\">\n      <div class=\"winlabel\">WINNER</div>\n      <div class=\"winname\" id=\"winName\"></div>\n      <div class=\"winid\" id=\"winId\"></div>\n    </div>\n  </div>\n  <canvas id=\"confetti\"></canvas>\n</div>\n\n<script>\n(function () {\n  var params = new URLSearchParams(location.search);\n  var pos = params.get('pos');\n  if (pos === 'center' || pos === 'bottom') document.getElementById('stage').className = 'pos-' + pos;\n  var bg = params.get('bg');\n  if (bg && /^[#a-zA-Z0-9(),. %]{1,40}$/.test(bg)) document.body.style.background = bg;\n\n  var $ = function (id) { return document.getElementById(id); };\n  var card = $('card');\n  var views = { open: $('vOpen'), closed: $('vClosed'), drawing: $('vSpin'), winner: $('vWin') };\n\n  var state = null;\n  var clockOffset = 0; // server time minus local time\n  var lastCount = -1;\n  var spinKey = null;\n  var spinRaf = 0;\n  var winKey = null;\n\n  function serverNow() { return Date.now() + clockOffset; }\n\n  function fmt(ms) {\n    var s = Math.max(0, Math.ceil(ms / 1000));\n    var m = Math.floor(s / 60);\n    var r = s % 60;\n    return m + ':' + (r < 10 ? '0' : '') + r;\n  }\n\n  function showView(name) {\n    for (var k in views) views[k].classList.toggle('on', k === name);\n  }\n\n  function render(s) {\n    state = s;\n    clockOffset = s.now - Date.now();\n    var visible = s.phase !== 'idle';\n    card.classList.toggle('hidden', !visible);\n    if (!visible) {\n      spinKey = null;\n      winKey = null;\n      cancelAnimationFrame(spinRaf);\n      lastCount = -1;\n      return;\n    }\n    $('prize').textContent = s.config.prize || 'Giveaway';\n    showView(s.phase);\n\n    if (s.phase === 'open') {\n      $('kw').textContent = s.config.keyword || 'any message';\n      var c = $('count');\n      if (lastCount !== s.count) {\n        c.textContent = s.count;\n        if (lastCount >= 0) { c.classList.remove('bump'); void c.offsetWidth; c.classList.add('bump'); }\n        lastCount = s.count;\n      }\n      var t = $('ticker');\n      t.textContent = '';\n      s.recent.slice(0, 5).forEach(function (r) {\n        var chip = document.createElement('div');\n        chip.className = 'chip';\n        chip.textContent = r.nickname;\n        t.appendChild(chip);\n      });\n      $('timerBox').style.display = s.endsAt ? '' : 'none';\n      tickTimer();\n    } else if (s.phase === 'closed') {\n      $('count2').textContent = s.count;\n    } else if (s.phase === 'drawing' && s.draw) {\n      startSpin(s.draw);\n    } else if (s.phase === 'winner' && s.winner) {\n      showWinner(s.winner);\n    }\n  }\n\n  function tickTimer() {\n    if (state && state.phase === 'open' && state.endsAt) {\n      $('timer').textContent = fmt(state.endsAt - serverNow());\n    }\n  }\n  setInterval(tickTimer, 250);\n\n  // --- spin\n  function startSpin(d) {\n    var key = d.startedAt + ':' + d.landOn;\n    if (key === spinKey) return;\n    spinKey = key;\n    winKey = null;\n    cancelAnimationFrame(spinRaf);\n    var seq = [];\n    var base = d.names && d.names.length ? d.names : [d.landOn];\n    while (seq.length < 36) seq = seq.concat(base);\n    seq.push(d.landOn);\n    var reel = $('reel');\n    function frame() {\n      var t = (serverNow() - d.startedAt) / d.spinMs;\n      if (t >= 1) { reel.textContent = d.landOn; return; }\n      if (t < 0) t = 0;\n      var eased = 1 - Math.pow(1 - t, 4);\n      reel.textContent = seq[Math.floor(eased * (seq.length - 1))];\n      spinRaf = requestAnimationFrame(frame);\n    }\n    frame();\n  }\n\n  // --- winner\n  function showWinner(w) {\n    var key = w.id + ':' + w.at;\n    if (key === winKey) return;\n    winKey = key;\n    cancelAnimationFrame(spinRaf);\n    $('winName').textContent = w.nickname;\n    $('winId').textContent = '@' + w.id;\n    var img = $('winPic');\n    img.classList.add('none');\n    if (w.pic) {\n      img.onload = function () { img.classList.remove('none'); };\n      img.onerror = function () { img.classList.add('none'); };\n      img.src = w.pic;\n    }\n    burst();\n  }\n\n  // --- confetti\n  var cv = $('confetti');\n  var ctx = cv.getContext('2d');\n  var parts = [];\n  var confettiRaf = 0;\n  function resize() { cv.width = innerWidth; cv.height = innerHeight; }\n  addEventListener('resize', resize);\n  resize();\n  function burst() {\n    var colors = ['#b6ff3b', '#8b5cf6', '#ffffff', '#ff4fd8', '#37d6ff'];\n    for (var i = 0; i < 160; i++) {\n      parts.push({\n        x: cv.width / 2 + (Math.random() - 0.5) * cv.width * 0.3,\n        y: cv.height * 0.35,\n        vx: (Math.random() - 0.5) * 16,\n        vy: -Math.random() * 16 - 4,\n        s: Math.random() * 10 + 6,\n        r: Math.random() * 6,\n        vr: (Math.random() - 0.5) * 0.4,\n        c: colors[Math.floor(Math.random() * colors.length)],\n        life: 140 + Math.random() * 60\n      });\n    }\n    if (!confettiRaf) confettiRaf = requestAnimationFrame(stepConfetti);\n  }\n  function stepConfetti() {\n    ctx.clearRect(0, 0, cv.width, cv.height);\n    parts = parts.filter(function (p) { return p.life > 0 && p.y < cv.height + 40; });\n    parts.forEach(function (p) {\n      p.vy += 0.35; p.x += p.vx; p.y += p.vy; p.r += p.vr; p.life--;\n      ctx.save();\n      ctx.translate(p.x, p.y);\n      ctx.rotate(p.r);\n      ctx.fillStyle = p.c;\n      ctx.fillRect(-p.s / 2, -p.s / 4, p.s, p.s / 2);\n      ctx.restore();\n    });\n    if (parts.length) confettiRaf = requestAnimationFrame(stepConfetti);\n    else { confettiRaf = 0; ctx.clearRect(0, 0, cv.width, cv.height); }\n  }\n\n  // --- live connection\n  function connect() {\n    var es = new EventSource('/events');\n    es.onmessage = function (e) {\n      try { render(JSON.parse(e.data)); } catch (err) { /* ignore bad frame */ }\n    };\n  }\n  connect();\n})();\n</script>\n</body>\n</html>\n"};
// <<EMBEDDED-PAGES-END>>
