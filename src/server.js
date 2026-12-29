'use strict';
/* HX喜欢游戏平台后端原型
 * 注册/登录(scrypt哈希+HMAC令牌) / 时长等级积分上报 / 平台成就 /
 * 注册用户排行榜 / 云存档 / WebSocket联机房间(房间号加入,状态同步)
 * 存储: 本地JSON文件(原子写). 正式上量可换SQLite/Postgres,接口不变.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1'; // 默认只绑本机,部署时设 HOST=0.0.0.0 并走反代HTTPS
const DATA_FILE = process.env.HX_DATA_FILE || path.join(__dirname, '..', 'data', 'db.json');
const SECRET = process.env.HX_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.HX_SECRET) console.warn('[hx] 未设 HX_SECRET: 令牌重启后失效,正式部署必须设置');
const CORS_ORIGINS = (process.env.HX_CORS_ORIGIN || '*').split(',').map((s) => s.trim()).filter(Boolean);
const TRUST_PROXY = process.env.HX_TRUST_PROXY === '1'; // Railway 等反代后取 X-Forwarded-For, 否则所有人共用一个限流桶
const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;

const ACHIEVEMENTS = [
  { id: 'first_login', name: '初到HX', desc: '注册并登录平台' },
  { id: 'play_10min', name: '小试身手', desc: '累计游玩10分钟' },
  { id: 'play_1h', name: '沉浸玩家', desc: '累计游玩1小时' },
  { id: 'first_win', name: '首胜', desc: '赢下第一场' },
  { id: 'win_10', name: '常胜将军', desc: '累计胜场10' },
  { id: 'score_1000', name: '千分达人', desc: '累计积分1000' },
  { id: 'level_5', name: '崭露头角', desc: '达到5级' },
  { id: 'duo_room', name: '双人同行', desc: '进入一次联机房间' },
  { id: 'cloud_save', name: '云端守护', desc: '使用一次云存档' },
];

// ---------- 存储 ----------
let db = { users: {}, saves: {} }; // users: id->user, saves: userId->{gameId:{data,updatedAt}}
function loadDb() {
  try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { db = { users: {}, saves: {} }; }
  db.users ||= {}; db.saves ||= {};
}
let saveTimer = null;
function persistNow() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DATA_FILE); // 原子替换,防写一半断电损坏
}
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persistNow, 50);
}
// 免费托管休眠/重启前会发 SIGTERM: 立刻落盘再退出, 防最后几笔数据丢
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { try { clearTimeout(saveTimer); persistNow(); } catch {} process.exit(0); });
}
loadDb();

// ---------- 工具 ----------
const now = () => Date.now();
const uid = () => crypto.randomBytes(9).toString('base64url');
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  const [, salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const calc = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(hash, 'hex'));
}
function signToken(userId) {
  const payload = Buffer.from(JSON.stringify({ sub: userId, exp: now() + TOKEN_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyToken(token) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return null;
  const expect = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!data.sub || data.exp < now()) return null;
    return db.users[data.sub] || null;
  } catch { return null; }
}
function levelOf(u) { return Math.floor(Math.sqrt((u.xp || 0) / 100)) + 1; }
function publicUser(u) {
  return {
    id: u.id, username: u.username, nickname: u.nickname,
    level: levelOf(u), xp: u.xp, score: u.score, wins: u.wins,
    playSeconds: u.playSeconds, achievementCount: Object.keys(u.achievements).length,
    createdAt: u.createdAt,
  };
}
function maybeAutoAchievements(u) {
  const give = (id, cond) => { if (cond && !u.achievements[id]) u.achievements[id] = now(); };
  give('first_login', true);
  give('play_10min', u.playSeconds >= 600);
  give('play_1h', u.playSeconds >= 3600);
  give('first_win', u.wins >= 1);
  give('win_10', u.wins >= 10);
  give('score_1000', u.score >= 1000);
  give('level_5', levelOf(u) >= 5);
}

// ---------- 限流(内存,单机够用) ----------
const buckets = new Map();
function rateLimited(key, limit, windowMs = 60000) {
  const t = now();
  const arr = (buckets.get(key) || []).filter((x) => t - x < windowMs);
  arr.push(t); buckets.set(key, arr);
  return arr.length > limit;
}

// ---------- HTTP ----------
function send(req, res, code, obj) {
  const body = JSON.stringify(obj);
  const origin = req.headers.origin || '';
  const allowOrigin = CORS_ORIGINS.includes('*') ? '*' : (CORS_ORIGINS.includes(origin) ? origin : CORS_ORIGINS[0]);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': allowOrigin,
    'Vary': 'Origin',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  });
  res.end(body);
}
function readBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > maxBytes) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}
const isIntIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';
  if (req.method === 'OPTIONS') return send(req, res, 204, {});
  if (rateLimited('all:' + ip, 300)) return send(req, res, 429, { error: 'rate_limited' });

  try {
    if (p === '/' && req.method === 'GET') {
      return send(req, res, 200, { ok: true, service: 'hx-server', hint: 'HX喜欢游戏平台服务器, 健康检查看 /health' });
    }
    if (p === '/health' && req.method === 'GET') {
      return send(req, res, 200, { ok: true, service: 'hx-server', users: Object.keys(db.users).length, rooms: rooms.size, time: new Date().toISOString() });
    }

    if ((p === '/api/auth/register' || p === '/api/auth/login') && req.method === 'POST') {
      if (rateLimited('auth:' + ip, 20)) return send(req, res, 429, { error: 'rate_limited' });
      const body = await readBody(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!/^[A-Za-z0-9_\u4e00-\u9fa5]{3,24}$/.test(username)) return send(req, res, 400, { error: 'username_invalid', hint: '3-24位字母数字下划线或中文' });
      if (password.length < 8 || password.length > 128) return send(req, res, 400, { error: 'password_invalid', hint: '密码至少8位' });
      const existing = Object.values(db.users).find((u) => u.username.toLowerCase() === username.toLowerCase());
      if (p.endsWith('register')) {
        if (existing) return send(req, res, 409, { error: 'username_taken' });
        const nickname = String(body.nickname || username).slice(0, 24);
        const u = { id: uid(), username, nickname, passwordHash: hashPassword(password),
          xp: 0, score: 0, wins: 0, playSeconds: 0, achievements: {}, createdAt: now() };
        maybeAutoAchievements(u);
        db.users[u.id] = u; persist();
        return send(req, res, 201, { token: signToken(u.id), user: publicUser(u) });
      }
      if (!existing || !verifyPassword(password, existing.passwordHash)) return send(req, res, 401, { error: 'bad_credentials' });
      maybeAutoAchievements(existing); persist();
      return send(req, res, 200, { token: signToken(existing.id), user: publicUser(existing) });
    }

    if (p === '/api/leaderboard' && req.method === 'GET') {
      const by = ['playSeconds', 'level', 'achievements', 'wins', 'score'].includes(url.searchParams.get('by')) ? url.searchParams.get('by') : 'score';
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50) || 50));
      const val = (u) => by === 'level' ? levelOf(u) : by === 'achievements' ? Object.keys(u.achievements).length : u[by];
      const rows = Object.values(db.users)
        .map((u) => ({ ...publicUser(u), value: val(u) }))
        .sort((a, b) => b.value - a.value || a.createdAt - b.createdAt)
        .slice(0, limit)
        .map((r, i) => ({ rank: i + 1, ...r }));
      return send(req, res, 200, { by, rows });
    }

    if (p === '/api/rooms' && req.method === 'GET') {
      const list = [...rooms.values()].map((r) => ({ code: r.code, gameId: r.gameId, players: r.players.size, maxPlayers: r.maxPlayers, createdAt: r.createdAt }));
      return send(req, res, 200, { rooms: list });
    }

    // 以下需登录
    const auth = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
    const me = auth ? verifyToken(auth[1]) : null;
    if (!me) return send(req, res, 401, { error: 'unauthorized' });

    if (p === '/api/me' && req.method === 'GET') return send(req, res, 200, { user: publicUser(me) });

    if (p === '/api/stats/report' && req.method === 'POST') {
      const body = await readBody(req);
      const play = body.playSecondsDelta ?? 0, score = body.scoreDelta ?? 0, wins = body.winsDelta ?? 0, xp = body.xpDelta ?? 0;
      // 单次上报设上限,防刷榜(正式版再加服务端对局校验)
      if (!isIntIn(play, 0, 3600) || !isIntIn(score, 0, 100000) || !isIntIn(wins, 0, 100) || !isIntIn(xp, 0, 100000)) {
        return send(req, res, 400, { error: 'stats_invalid' });
      }
      me.playSeconds += play; me.score += score; me.wins += wins; me.xp += xp + Math.floor(play / 60);
      maybeAutoAchievements(me); persist();
      return send(req, res, 200, { user: publicUser(me) });
    }

    if (p === '/api/achievements' && req.method === 'GET') {
      return send(req, res, 200, { achievements: ACHIEVEMENTS.map((a) => ({ ...a, unlockedAt: me.achievements[a.id] || null })) });
    }
    if (p === '/api/achievements/unlock' && req.method === 'POST') {
      const body = await readBody(req);
      const def = ACHIEVEMENTS.find((a) => a.id === body.id);
      if (!def) return send(req, res, 404, { error: 'achievement_not_found' });
      const already = !!me.achievements[def.id];
      if (!already) { me.achievements[def.id] = now(); persist(); }
      return send(req, res, 200, { id: def.id, already, unlockedAt: me.achievements[def.id] });
    }

    const saveMatch = /^\/api\/saves\/([A-Za-z0-9_-]{1,64})$/.exec(p);
    if (saveMatch && req.method === 'GET') {
      const entry = (db.saves[me.id] || {})[saveMatch[1]];
      if (!entry) return send(req, res, 404, { error: 'save_not_found' });
      return send(req, res, 200, entry);
    }
    if (saveMatch && req.method === 'PUT') {
      const body = await readBody(req, 512 * 1024);
      if (!('data' in body)) return send(req, res, 400, { error: 'data_required' });
      db.saves[me.id] ||= {};
      db.saves[me.id][saveMatch[1]] = { data: body.data, updatedAt: now() };
      if (!me.achievements.cloud_save) me.achievements.cloud_save = now();
      persist();
      return send(req, res, 200, { ok: true, updatedAt: db.saves[me.id][saveMatch[1]].updatedAt });
    }

    return send(req, res, 404, { error: 'not_found' });
  } catch (e) {
    if (e.message === 'too_large') return send(req, res, 413, { error: 'too_large' });
    if (e.message === 'bad_json') return send(req, res, 400, { error: 'bad_json' });
    console.error(e);
    return send(req, res, 500, { error: 'internal' });
  }
}

// ---------- 联机房间(WebSocket) ----------
const rooms = new Map(); // code -> {code,gameId,maxPlayers,createdAt,players:Map<ws,{userId,nickname,ready,state}>}
function roomCode() {
  let code;
  do { code = String(Math.floor(100000 + Math.random() * 900000)); } while (rooms.has(code));
  return code;
}
function broadcast(room, obj, except) {
  const msg = JSON.stringify(obj);
  for (const ws of room.players.keys()) if (ws !== except && ws.readyState === 1) ws.send(msg);
}
function roomSnapshot(room) {
  return { code: room.code, gameId: room.gameId, maxPlayers: room.maxPlayers,
    players: [...room.players.values()].map((pl) => ({ userId: pl.userId, nickname: pl.nickname, ready: pl.ready, state: pl.state })) };
}

const server = http.createServer(handler);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws') return socket.destroy();
  const user = verifyToken(url.searchParams.get('token'));
  if (!user) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, user));
});

wss.on('connection', (ws, user) => {
  let myRoom = null;
  const sendWs = (obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
  sendWs({ type: 'hello', user: publicUser(user) });

  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return sendWs({ type: 'error', error: 'bad_json' }); }
    if (msg.type === 'create_room') {
      if (myRoom) return sendWs({ type: 'error', error: 'already_in_room' });
      const maxPlayers = isIntIn(msg.maxPlayers, 2, 8) ? msg.maxPlayers : 2;
      myRoom = { code: roomCode(), gameId: String(msg.gameId || 'default').slice(0, 64), maxPlayers, createdAt: now(), players: new Map() };
      myRoom.players.set(ws, { userId: user.id, nickname: user.nickname, ready: false, state: {} });
      rooms.set(myRoom.code, myRoom);
      if (!user.achievements.duo_room) { user.achievements.duo_room = now(); persist(); }
      sendWs({ type: 'room_joined', room: roomSnapshot(myRoom) });
    } else if (msg.type === 'join_room') {
      if (myRoom) return sendWs({ type: 'error', error: 'already_in_room' });
      const room = rooms.get(String(msg.code || ''));
      if (!room) return sendWs({ type: 'error', error: 'room_not_found' });
      if (room.players.size >= room.maxPlayers) return sendWs({ type: 'error', error: 'room_full' });
      myRoom = room;
      room.players.set(ws, { userId: user.id, nickname: user.nickname, ready: false, state: {} });
      if (!user.achievements.duo_room) { user.achievements.duo_room = now(); persist(); }
      sendWs({ type: 'room_joined', room: roomSnapshot(room) });
      broadcast(room, { type: 'player_joined', room: roomSnapshot(room) }, ws);
    } else if (msg.type === 'ready' || msg.type === 'state') {
      if (!myRoom) return sendWs({ type: 'error', error: 'not_in_room' });
      const pl = myRoom.players.get(ws);
      if (msg.type === 'ready') pl.ready = !!msg.ready;
      else pl.state = (msg.state && typeof msg.state === 'object') ? msg.state : {};
      broadcast(myRoom, { type: 'room_update', room: roomSnapshot(myRoom) });
    } else if (msg.type === 'leave_room') {
      leave();
    } else if (msg.type === 'ping') {
      sendWs({ type: 'pong', t: msg.t || null });
    } else {
      sendWs({ type: 'error', error: 'unknown_type' });
    }
  });
  function leave() {
    if (!myRoom) return;
    myRoom.players.delete(ws);
    if (myRoom.players.size === 0) rooms.delete(myRoom.code);
    else broadcast(myRoom, { type: 'player_left', room: roomSnapshot(myRoom) });
    myRoom = null;
  }
  ws.on('close', leave);
  ws.on('error', leave);
});

server.listen(PORT, HOST, () => console.log(`[hx] listening http://${HOST}:${PORT} data=${DATA_FILE}`));
