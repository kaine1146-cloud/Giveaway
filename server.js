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
