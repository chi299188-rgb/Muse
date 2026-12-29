'use strict';
/* 全链路实测: 健康→注册→登录→上报时长→成就→排行榜→云存档→联机双人房间
 * 用法: 先启动服务器(或设 HX_BASE), 再 node test/smoke.js
 */
const WebSocket = require('ws');
const BASE = process.env.HX_BASE || 'http://127.0.0.1:8787';
const suffix = Date.now().toString(36);
let pass = 0;
function ok(cond, label, extra = '') {
  if (!cond) throw new Error(`FAIL ${label} ${extra}`);
  pass++; console.log(`OK ${label}${extra ? ' ' + extra : ''}`);
}
async function api(method, path, body, token) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
function wsClient(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws?token=${token}`);
    const waiters = [];
    const queue = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const idx = waiters.findIndex((w) => w.type === msg.type);
      if (idx >= 0) waiters.splice(idx, 1)[0].resolve(msg);
      else queue.push(msg);
    });
    ws.on('error', reject);
    ws.waitFor = (type, timeout = 5000) => new Promise((res2, rej2) => {
      const q = queue.findIndex((m) => m.type === type);
      if (q >= 0) return res2(queue.splice(q, 1)[0]);
      const w = { type, resolve: res2 };
      waiters.push(w);
      setTimeout(() => rej2(new Error(`timeout waiting ${type}`)), timeout);
    });
    ws.on('open', () => resolve(ws));
  });
}

(async () => {
  const health = await api('GET', '/health');
  ok(health.status === 200 && health.json.ok, 'health', JSON.stringify(health.json));

  const u1 = `hx_${suffix}_a`, u2 = `hx_${suffix}_b`;
  const r1 = await api('POST', '/api/auth/register', { username: u1, password: 'test-pass-123', nickname: '张欢喜测试' });
  ok(r1.status === 201 && r1.json.token, 'register user1');
  const r2 = await api('POST', '/api/auth/register', { username: u2, password: 'test-pass-456', nickname: '杨志远测试' });
  ok(r2.status === 201 && r2.json.token, 'register user2');
  const dup = await api('POST', '/api/auth/register', { username: u1, password: 'test-pass-123' });
  ok(dup.status === 409, 'duplicate username rejected');
  const bad = await api('POST', '/api/auth/login', { username: u1, password: 'wrong-pass' });
  ok(bad.status === 401, 'wrong password rejected');
  const login = await api('POST', '/api/auth/login', { username: u1, password: 'test-pass-123' });
  ok(login.status === 200 && login.json.token, 'login user1');
  const t1 = login.json.token, t2 = r2.json.token;

  const noAuth = await api('GET', '/api/me');
  ok(noAuth.status === 401, 'unauthorized rejected');

  const stats = await api('POST', '/api/stats/report', { gameId: 'wangyun', playSecondsDelta: 900, scoreDelta: 1200, winsDelta: 3, xpDelta: 500 }, t1);
  ok(stats.status === 200 && stats.json.user.playSeconds === 900 && stats.json.user.wins === 3, 'report stats', `level=${stats.json.user.level}`);
  await api('POST', '/api/stats/report', { playSecondsDelta: 300, scoreDelta: 100, winsDelta: 1, xpDelta: 50 }, t2);
  const cheat = await api('POST', '/api/stats/report', { playSecondsDelta: 999999 }, t1);
  ok(cheat.status === 400, 'oversized stats rejected');

  const ach = await api('GET', '/api/achievements', null, t1);
  const unlocked = ach.json.achievements.filter((a) => a.unlockedAt).map((a) => a.id);
  ok(unlocked.includes('play_10min') && unlocked.includes('first_win') && unlocked.includes('score_1000'), 'auto achievements', unlocked.join(','));
  const manual = await api('POST', '/api/achievements/unlock', { id: 'duo_room' }, t1);
  ok(manual.status === 200, 'manual unlock achievement');

  for (const by of ['playSeconds', 'level', 'achievements', 'wins', 'score']) {
    const lb = await api('GET', `/api/leaderboard?by=${by}`);
    ok(lb.status === 200 && lb.json.rows.length >= 2 && lb.json.rows[0].username === u1, `leaderboard by ${by}`, `top=${lb.json.rows[0].username} value=${lb.json.rows[0].value}`);
  }

  const put = await api('PUT', '/api/saves/wangyun', { data: { chapter: 3, hp: 88, items: ['剑'] } }, t1);
  ok(put.status === 200, 'cloud save put');
  const got = await api('GET', '/api/saves/wangyun', null, t1);
  ok(got.status === 200 && got.json.data.chapter === 3, 'cloud save get');
  const other = await api('GET', '/api/saves/wangyun', null, t2);
  ok(other.status === 404, 'cloud save isolated per user');

  const ws1 = await wsClient(t1); await ws1.waitFor('hello');
  ws1.send(JSON.stringify({ type: 'create_room', gameId: 'wangyun', maxPlayers: 2 }));
  const joined1 = await ws1.waitFor('room_joined');
  ok(/^\d{6}$/.test(joined1.room.code), 'create room', `code=${joined1.room.code}`);
  const ws2 = await wsClient(t2); await ws2.waitFor('hello');
  ws2.send(JSON.stringify({ type: 'join_room', code: joined1.room.code }));
  const joined2 = await ws2.waitFor('room_joined');
  ok(joined2.room.players.length === 2, 'second player joins by code');
  const seenByHost = await ws1.waitFor('player_joined');
  ok(seenByHost.room.players.length === 2, 'host sees player_joined');
  ws2.send(JSON.stringify({ type: 'state', state: { x: 10, y: 20, hp: 100 } }));
  const upd = await ws1.waitFor('room_update');
  const p2 = upd.room.players.find((p) => p.nickname === '杨志远测试');
  ok(p2 && p2.state.x === 10, 'state sync to host');
  ws1.send(JSON.stringify({ type: 'ready', ready: true }));
  let upd2;
  for (let i = 0; i < 5; i++) { upd2 = await ws2.waitFor('room_update'); if (upd2.room.players.some((p) => p.ready)) break; }
  ok(upd2.room.players.some((p) => p.ready), 'ready sync');
  const rooms = await api('GET', '/api/rooms');
  ok(rooms.json.rooms.some((r) => r.code === joined1.room.code && r.players === 2), 'room list');
  ws1.close(); ws2.close();

  console.log(`\nALL PASS (${pass} checks)`);
})().catch((e) => { console.error(e.message); process.exit(1); });
