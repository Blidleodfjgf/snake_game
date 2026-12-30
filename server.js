'use strict';

/**
 * 贪吃蛇联机房间服务器
 * - 提供 index.html
 * - 通过 WebSocket 同步同一房间内所有玩家的蛇、排行榜和苹果
 * - 不需要数据库：第一个进入的人的状态会实时保存在内存里，后来的人一进来就能看到
 *
 * 运行：node server.js   （默认端口 8787，可用环境变量 PORT 修改）
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('./node_modules/ws');

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const INDEX_PATH = path.join(__dirname, 'index.html');

const BOARD = 1000;                // 与前端画布逻辑尺寸一致（更大的可游动范围）
const GRID = 50;
const CELL = BOARD / GRID;         // 20
const BASE_FOOD = 16;              // 空闲时的基础小零食数量
const MAX_FOOD = 44;               // 小零食上限（随蛇的数量增多而增加）
const BODY_FOOD_STEP = 34;         // 蛇身零食沿身体每隔多少像素放一颗
const MAX_BODY_FOOD = 240;         // 场上蛇身零食数量上限
const MAX_SHIELD_MS = 10000;       // 出生保护罩时间上限
const MAX_PLAYERS = 16;
const MAX_PATH_POINTS = 3000;
const MAX_LEN = 30000;
const SNAKE_R = 9;                 // 与前端一致的蛇身半径
const SNAKE_HIT = SNAKE_R * 1.9;   // 与前端一致的撞蛇判定距离
const BOT_TICK_MS = 33;            // 蛇机模拟/上报间隔（约 30Hz）
const BOT_SHIELD_MS = 3000;        // 蛇机出生保护罩
const MAX_BOTS = 5;
const BOT_NAMES = ['蛇机·闪电', '蛇机·旋风', '蛇机·幽灵', '蛇机·利刃', '蛇机·烈焰', '蛇机·冰霜'];
const DEFAULT_AI_LEVEL = 'normal';
// 难度配置：数量、速度倍率（乘以存活玩家的平均当前速度）、反应、转向、避障、攻击倾向和失误率
// 所有等级都保留反应延迟/瞄准误差/失误，蛇机不会“完美操作”，玩家仍有攻击和生存机会
const AI_LEVELS = {
  easy: {
    bots1: 2, bots2: 3,
    speedFactorMin: 0.82, speedFactorMax: 0.95,
    thinkMs: 220, turnRadius: 36, lookahead: 88, avoidMargin: 14,
    huntChance: 0.10, huntRange: 220, huntMinMs: 700, huntMaxMs: 1300,
    huntCooldownMinMs: 3000, huntCooldownMaxMs: 5000,
    contestWeight: 0.88,
    aimNoise: 0.40, mistakeChance: 0.25, idleChance: 0.07,
  },
  normal: {
    bots1: 3, bots2: 4,
    speedFactorMin: 0.88, speedFactorMax: 1.00,
    thinkMs: 150, turnRadius: 30, lookahead: 110, avoidMargin: 22,
    huntChance: 0.20, huntRange: 280, huntMinMs: 1000, huntMaxMs: 1800,
    huntCooldownMinMs: 2500, huntCooldownMaxMs: 4000,
    contestWeight: 0.76,
    aimNoise: 0.25, mistakeChance: 0.14, idleChance: 0.03,
  },
  hard: {
    bots1: 4, bots2: 5,
    speedFactorMin: 0.98, speedFactorMax: 1.12,
    thinkMs: 100, turnRadius: 25, lookahead: 130, avoidMargin: 30,
    huntChance: 0.32, huntRange: 340, huntMinMs: 1300, huntMaxMs: 2200,
    huntCooldownMinMs: 1800, huntCooldownMaxMs: 3000,
    contestWeight: 0.66,
    aimNoise: 0.14, mistakeChance: 0.06, idleChance: 0,
  },
};
// 食物类型与前端一致：0 苹果、1 小浆果、2 金苹果、3 蛇身零食
const FOOD_STATS = [
  { r: 7.5, grow: 14, score: 10 },
  { r: 5.2, grow: 7, score: 5 },
  { r: 8.6, grow: 22, score: 20 },
  { r: 12.5, grow: 16, score: 15 },
];
const HUES = [150, 200, 35, 330, 270, 60, 0, 185, 95, 20, 300, 120];

// 食物类型与前端一致：0 苹果、1 小浆果、2 金苹果、3 蛇身零食（被撞死的蛇沿身体掉落）
const players = new Map();   // id -> 玩家状态（含 ws）
const foods = new Map();     // id -> { id, x, y, type }
let nextPlayerId = 1;
let nextPlayerNo = 1;
let nextFoodId = 1;
let roomDifficulty = DEFAULT_AI_LEVEL;

function round1(n) { return Math.round(n * 10) / 10; }
function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
function numberOr(v, fallback, lo, hi) {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return clamp(n, lo, hi);
}

// ---------- 食物 ----------
function pickHue() {
  const used = new Set();
  for (const p of players.values()) used.add(p.hue);
  for (const h of HUES) {
    if (!used.has(h)) return h;
  }
  return HUES[players.size % HUES.length];
}

function foodArray() {
  return [...foods.values()].map((f) => [f.id, round1(f.x), round1(f.y), f.type]);
}

function pickAmbientType() {
  const r = Math.random();
  if (r < 0.08) return 2; // 金苹果（少）
  if (r < 0.30) return 1; // 小浆果
  return 0;               // 苹果
}

function ambientCount() {
  let n = 0;
  for (const f of foods.values()) {
    if (f.type !== 3) n++;
  }
  return n;
}

function aliveCount(kind) {
  let n = 0;
  for (const p of players.values()) {
    if (!p.alive) continue;
    if (kind === 'human' && p.isBot) continue;
    if (kind === 'bot' && !p.isBot) continue;
    n++;
  }
  return n;
}

function ambientTarget() {
  return Math.min(MAX_FOOD, BASE_FOOD + aliveCount('all') * 4);
}

function pickFoodPos() {
  for (let attempt = 0; attempt < 80; attempt++) {
    const col = 2 + Math.floor(Math.random() * (GRID - 4));
    const row = 2 + Math.floor(Math.random() * (GRID - 4));
    const x = (col + 0.5) * CELL;
    const y = (row + 0.5) * CELL;

    let ok = true;
    for (const f of foods.values()) {
      const dx = f.x - x;
      const dy = f.y - y;
      if (dx * dx + dy * dy < 28 * 28) { ok = false; break; }
    }
    if (!ok) continue;

    for (const p of players.values()) {
      if (!p.alive) continue;
      const hx = p.x - x;
      const hy = p.y - y;
      if (hx * hx + hy * hy < 60 * 60) { ok = false; break; }
      for (let i = 0; i < p.path.length; i += 8) {
        const px = p.path[i][0] - x;
        const py = p.path[i][1] - y;
        if (px * px + py * py < 26 * 26) { ok = false; break; }
      }
      if (!ok) break;
    }
    if (ok) return { x, y };
  }
  // 极少数情况下找不到完美位置，退而求其次
  const col = 4 + Math.floor(Math.random() * (GRID - 8));
  const row = 4 + Math.floor(Math.random() * (GRID - 8));
  return { x: (col + 0.5) * CELL, y: (row + 0.5) * CELL };
}

function replenishFoods() {
  let added = 0;
  let guard = 0;
  while (ambientCount() < ambientTarget() && guard++ < 40) {
    let type = pickAmbientType();
    // 场上至少保证有一个普通苹果
    if (![...foods.values()].some((f) => f.type === 0)) type = 0;
    const pos = pickFoodPos();
    const id = nextFoodId++;
    foods.set(id, { id, x: pos.x, y: pos.y, type });
    added++;
  }
  return added;
}

// ---------- 路径 ----------
function cleanPath(arr) {
  if (!Array.isArray(arr) || arr.length < 2) return null;
  const out = [];
  for (const pt of arr) {
    if (!Array.isArray(pt) && !(pt && typeof pt === 'object')) continue;
    const x = Number(Array.isArray(pt) ? pt[0] : pt.x);
    const y = Number(Array.isArray(pt) ? pt[1] : pt.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out.push([round1(clamp(x, 0, BOARD)), round1(clamp(y, 0, BOARD))]);
    if (out.length >= MAX_PATH_POINTS) break;
  }
  return out.length >= 2 ? out : null;
}

/** 按长度裁剪折线尾部（与前端一致的算法） */
function trimPath(path, target) {
  let acc = 0;
  for (let i = 1; i < path.length; i++) {
    const dx = path[i][0] - path[i - 1][0];
    const dy = path[i][1] - path[i - 1][1];
    const d = Math.hypot(dx, dy);
    if (acc + d >= target) {
      const t = d > 0 ? (target - acc) / d : 0;
      const tx = path[i - 1][0] + dx * t;
      const ty = path[i - 1][1] + dy * t;
      path.length = i;
      path.push([round1(tx), round1(ty)]);
      return;
    }
    acc += d;
  }
}

// 被撞死的蛇：沿死亡时的身体路径撒下一串“蛇身零食”（类型 3）
// 蛇越长，零食越多；总成长量与蛇身长度大致成正比
function dropBodyFood(path, deathX, deathY) {
  const margin = 16;
  const px = clamp(numberOr(deathX, 0, margin, BOARD - margin), margin, BOARD - margin);
  const py = clamp(numberOr(deathY, 0, margin, BOARD - margin), margin, BOARD - margin);
  const pts = [[px, py]];
  if (Array.isArray(path)) {
    for (const pt of path) {
      if (!Array.isArray(pt)) continue;
      const x = Number(pt[0]);
      const y = Number(pt[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      pts.push([clamp(x, margin, BOARD - margin), clamp(y, margin, BOARD - margin)]);
    }
  }

  const samples = [[pts[0][0], pts[0][1]]];
  let acc = 0;
  let next = BODY_FOOD_STEP;
  for (let i = 1; i < pts.length && samples.length < 200; i++) {
    const x0 = pts[i - 1][0];
    const y0 = pts[i - 1][1];
    const x1 = pts[i][0];
    const y1 = pts[i][1];
    const d = Math.hypot(x1 - x0, y1 - y0);
    if (d < 0.001) continue;
    while (acc + d >= next && samples.length < 200) {
      const t = (next - acc) / d;
      samples.push([round1(x0 + (x1 - x0) * t), round1(y0 + (y1 - y0) * t)]);
      next += BODY_FOOD_STEP;
    }
    acc += d;
  }

  for (const pos of samples) {
    const id = nextFoodId++;
    foods.set(id, { id, x: pos[0], y: pos[1], type: 3 });
  }

  const bodyFoods = [...foods.values()].filter((f) => f.type === 3);
  if (bodyFoods.length > MAX_BODY_FOOD) {
    bodyFoods.sort((a, b) => a.id - b.id);
    const removeCount = bodyFoods.length - MAX_BODY_FOOD;
    for (let i = 0; i < removeCount; i++) foods.delete(bodyFoods[i].id);
  }
  return samples.length;
}

// ---------- 广播 ----------
function broadcast(obj, exceptId) {
  const data = JSON.stringify(obj);
  for (const p of players.values()) {
    if (p.id === exceptId) continue;
    if (!p.ws || p.ws.readyState !== 1) continue;
    try { p.ws.send(data); } catch (err) { /* 忽略单个连接错误 */ }
  }
}

function serializePlayer(p) {
  return {
    id: p.id,
    name: p.name,
    hue: p.hue,
    isBot: p.isBot === true,
    alive: p.alive,
    x: round1(p.x),
    y: round1(p.y),
    h: Number(p.heading.toFixed(3)),
    l: round1(p.len),
    s: p.score,
    sp: round1(p.speed || 0),
    sh: Math.max(0, Math.round(p.shieldUntil - Date.now())),
    p: p.path,
  };
}

// ---------- 消息处理 ----------
function handleMessage(p, msg) {
  switch (msg.t) {
    case 'spawn': {
      const path = cleanPath(msg.p);
      if (!path) return;
      p.x = numberOr(msg.x, path[0][0], 0, BOARD);
      p.y = numberOr(msg.y, path[0][1], 0, BOARD);
      p.heading = numberOr(msg.h, 0, -1000, 1000);
      p.len = numberOr(msg.l, 84, 20, MAX_LEN);
      p.score = Math.max(0, Math.round(numberOr(msg.s, 0, 0, 10000000)));
      p.path = path;
      trimPath(p.path, p.len);
      p.alive = true;
      p.speed = numberOr(msg.sp, 0, 0, 1000);
      const spawnShield = Math.round(numberOr(msg.sh, 0, 0, MAX_SHIELD_MS));
      p.shieldUntil = Date.now() + spawnShield;
      broadcast({
        t: 'spawn', id: p.id, name: p.name, hue: p.hue, isBot: false,
        x: round1(p.x), y: round1(p.y), h: Number(p.heading.toFixed(3)),
        l: round1(p.len), s: p.score, sp: round1(p.speed), sh: spawnShield, p: p.path,
      }, p.id);
      // 有玩家出生后目标零食数量可能增加
      if (replenishFoods() > 0) broadcast({ t: 'foods', f: foodArray() });
      break;
    }

    case 'h': {
      if (!p.alive) return;
      p.x = numberOr(msg.x, p.x, 0, BOARD);
      p.y = numberOr(msg.y, p.y, 0, BOARD);
      p.heading = numberOr(msg.h, p.heading, -1000, 1000);
      p.len = numberOr(msg.l, p.len, 20, MAX_LEN);
      p.score = Math.max(0, Math.round(numberOr(msg.s, p.score, 0, 10000000)));
      const speed = numberOr(msg.sp, p.speed || 0, 0, 1000);
      p.speed = speed;
      const nx = round1(p.x);
      const ny = round1(p.y);
      if (!p.path.length || Math.hypot(nx - p.path[0][0], ny - p.path[0][1]) > 0.2) {
        p.path.unshift([nx, ny]);
        if (p.path.length > MAX_PATH_POINTS) p.path.length = MAX_PATH_POINTS;
        trimPath(p.path, p.len);
      }
      const shield = Math.round(numberOr(msg.sh, 0, 0, MAX_SHIELD_MS));
      p.shieldUntil = Date.now() + shield;
      broadcast({
        t: 'h', id: p.id, x: nx, y: ny,
        h: Number(p.heading.toFixed(3)), l: round1(p.len), s: p.score,
        sp: round1(speed), sh: shield,
      }, p.id);
      break;
    }

    case 'botHit': {
      // 玩家客户端用本机画面在本地确认「蛇机的头撞到了蛇身」后上报。
      // 公网/手机延迟时服务器手里的蛇身位置会滞后，单靠服务器判定会让蛇机
      // 看起来直接穿过蛇身；这里让目击的玩家客户端触发蛇机死亡，服务器负责
      // 广播死亡、掉落蛇身零食和刷新蛇机数量。
      // 手机/公网有延迟，等消息到时服务器里的蛇机已经继续往前跑了一截。
      // 客户端会把撞击瞬间看到的蛇身快照一起发来，掉落食物按这个快照计算，
      // 否则手机上会看到蛇机在 A 点消失、过一会儿食物出现在 B 点。
      if (!p.alive || p.isBot) return;
      const bot = players.get(Number(msg.id));
      if (!bot || !bot.isBot || !bot.alive) return;
      const now = Date.now();
      const reportedPath = Array.isArray(msg.path) ? msg.path.slice(0, 320) : msg.path;
      const bodyPath = cleanPath(reportedPath) || bot.path;
      const bx = numberOr(msg.x, bot.x, 0, BOARD);
      const by = numberOr(msg.y, bot.y, 0, BOARD);
      bot.alive = false;
      bot.shieldUntil = 0;
      bot.path = [];
      players.delete(bot.id);
      broadcast({ t: 'dead', id: bot.id, s: bot.score, cause: 'hit' });
      dropBodyFood(bodyPath, bx, by);
      replenishFoods();
      broadcast({ t: 'foods', f: foodArray() });
      broadcast({ t: 'leave', id: bot.id });
      nextBotSpawnAt = Math.max(nextBotSpawnAt, now + 900 + Math.random() * 1600);
      break;
    }

    case 'dead': {
      if (!p.alive) return;
      const cause = msg.cause === 'hit' ? 'hit' : 'wall';
      const deathX = numberOr(msg.x, p.x, 0, BOARD);
      const deathY = numberOr(msg.y, p.y, 0, BOARD);
      const bodyPath = p.path; // 死亡时的身体路径（头部最新）
      p.alive = false;
      p.path = [];
      p.shieldUntil = 0;
      broadcast({ t: 'dead', id: p.id, s: p.score, cause }, p.id);
      if (cause === 'hit') {
        // 被别的蛇撞死：把整条蛇沿身体变成蛇身零食，越长掉得越多
        dropBodyFood(bodyPath, deathX, deathY);
        broadcast({ t: 'foods', f: foodArray() });
      }
      break;
    }

    case 'ai': {
      const level = String(msg.level || '');
      if (!Object.prototype.hasOwnProperty.call(AI_LEVELS, level)) return;
      if (level === roomDifficulty) return;
      roomDifficulty = level;
      const cfg = AI_LEVELS[level];
      const ref = botAverageHumanSpeed();
      for (const b of players.values()) {
        if (b.isBot) b.speed = botSpeedFor(b, cfg, ref);
      }
      // 提升/降低难度后，后续新蛇机尽快按新数量目标补充
      nextBotSpawnAt = Math.min(nextBotSpawnAt, Date.now() + 500 + Math.random() * 800);
      broadcast({ t: 'ai', level });
      break;
    }

    case 'eat': {
      const fid = Number(msg.id);
      if (!foods.has(fid)) {
        // 可能是这个客户端慢了一步；把最新苹果列表发回给它校正
        try { p.ws.send(JSON.stringify({ t: 'foods', f: foodArray() })); } catch (err) { /* 忽略 */ }
        return;
      }
      foods.delete(fid);
      replenishFoods();
      broadcast({ t: 'foods', f: foodArray() });
      break;
    }

    default:
      break;
  }
}

// ---------- AI 蛇机 ----------
let lastBotTick = 0;
let nextBotSpawnAt = 0;
let lastRosterAt = 0;

function botWrapAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function makeBotPath(x, y, heading) {
  const pts = [];
  const dx = Math.cos(heading);
  const dy = Math.sin(heading);
  for (let d = 0; d <= 84; d += 4) pts.push([round1(x - dx * d), round1(y - dy * d)]);
  return pts;
}

function pickBotSpawn() {
  const margin = 110;
  for (let attempt = 0; attempt < 120; attempt++) {
    const x = margin + Math.random() * (BOARD - margin * 2);
    const y = margin + Math.random() * (BOARD - margin * 2);
    const toCenter = Math.atan2(BOARD / 2 - y, BOARD / 2 - x);
    const heading = toCenter + (Math.random() - 0.5) * 1.4;
    const tailX = x - Math.cos(heading) * 84;
    const tailY = y - Math.sin(heading) * 84;
    const pad = SNAKE_R + 8;
    if (tailX < pad || tailX > BOARD - pad || tailY < pad || tailY > BOARD - pad) continue;

    let safe = true;
    for (const p of players.values()) {
      if (!p.alive) continue;
      const hx = p.x - x;
      const hy = p.y - y;
      if (hx * hx + hy * hy < 190 * 190) { safe = false; break; }
      if (Array.isArray(p.path)) {
        for (let i = 0; i < p.path.length; i += 8) {
          const dx = p.path[i][0] - x;
          const dy = p.path[i][1] - y;
          if (dx * dx + dy * dy < 80 * 80) { safe = false; break; }
        }
      }
      if (!safe) break;
    }
    if (safe) return { x, y, heading };
  }
  return { x: BOARD / 2, y: BOARD / 2, heading: 0 };
}

function pickBotName() {
  const used = new Set();
  for (const p of players.values()) {
    if (p.isBot && p.alive) used.add(p.name);
  }
  const free = BOT_NAMES.filter((n) => !used.has(n));
  if (!free.length) return '蛇机·' + nextPlayerId;
  return free[Math.floor(Math.random() * free.length)];
}

// 蛇机速度基准：按房间里存活玩家的平均当前速度实时缩放
function botAverageHumanSpeed() {
  let sum = 0;
  let n = 0;
  for (const p of players.values()) {
    if (p.isBot || !p.alive) continue;
    const s = Number(p.speed) || 0;
    if (s > 0) {
      sum += s;
      n += 1;
    }
  }
  return n > 0 ? sum / n : 125;
}

function botSpeedFor(bot, cfg, ref) {
  const factor = cfg.speedFactorMin + (bot.speedFactor || 0) * (cfg.speedFactorMax - cfg.speedFactorMin);
  return Math.max(40, Math.min(420, ref * factor));
}

function spawnBot(now) {
  if (players.size >= MAX_PLAYERS) return null;
  const cfg = AI_LEVELS[roomDifficulty];
  const sp = pickBotSpawn();
  const speedFactor = Math.random();
  const refSpeed = botAverageHumanSpeed();
  const bot = {
    id: nextPlayerId++,
    name: pickBotName(),
    hue: pickHue(),
    ws: null,
    isBot: true,
    alive: true,
    x: sp.x,
    y: sp.y,
    heading: sp.heading,
    targetHeading: sp.heading,
    len: 84,
    score: 0,
    speedFactor,
    speed: refSpeed * (cfg.speedFactorMin + speedFactor * (cfg.speedFactorMax - cfg.speedFactorMin)),
    shieldUntil: now + BOT_SHIELD_MS,
    path: makeBotPath(sp.x, sp.y, sp.heading),
    nextThinkAt: now + Math.random() * cfg.thinkMs,
    huntUntil: 0,
    huntTargetId: 0,
    huntCooldownUntil: 0,
    courage: 0.65 + Math.random() * 0.7,
    isAlive: true,
  };
  players.set(bot.id, bot);
  broadcast({
    t: 'spawn', id: bot.id, name: bot.name, hue: bot.hue, isBot: true,
    x: round1(bot.x), y: round1(bot.y), h: Number(bot.heading.toFixed(3)),
    l: bot.len, s: bot.score, sp: round1(bot.speed), sh: BOT_SHIELD_MS, p: bot.path,
  });
  if (replenishFoods() > 0) broadcast({ t: 'foods', f: foodArray() });
  return bot;
}

// 判断能不能抢在目标前面到达拦截点；到达不了就不打，避免无意义的死追
function botInterceptPoint(bot, target, now) {
  if (!target || !target.alive || target === bot) return null;
  if ((target.speed || 0) < 20) return null;   // 静止/暂停的目标不追
  if (target.shieldUntil > now) return null;   // 保护罩期间撞了也没效果
  const lead = 60 + (target.speed || 0) * 0.5;
  const x = clamp(target.x + Math.cos(target.heading || 0) * lead, 35, BOARD - 35);
  const y = clamp(target.y + Math.sin(target.heading || 0) * lead, 35, BOARD - 35);
  const botTime = Math.hypot(x - bot.x, y - bot.y) / Math.max(1, bot.speed);
  const targetTime = lead / Math.max(1, target.speed || 1);
  if (botTime <= targetTime * 1.25 + 0.45) return { x, y };
  return null;
}

// 决定当前目标：抢食 / 评估后拦截或撞蛇 / 缠斗不成就回身找食物
function pickBotGoal(bot, cfg, now) {
  const others = [];
  for (const p of players.values()) {
    if (p !== bot && p.alive) others.push(p);
  }

  // 如果正在缠斗：持续评估还能不能截住；对方开盾、走远或截不住就立刻撤退
  if (bot.huntTargetId && now < bot.huntUntil) {
    const target = players.get(bot.huntTargetId);
    const far = !target || !target.alive || Math.hypot(target.x - bot.x, target.y - bot.y) > cfg.huntRange * 1.5;
    const iv = far ? null : botInterceptPoint(bot, target, now);
    if (iv) return { x: iv.x, y: iv.y, hunting: true };
    bot.huntTargetId = 0;
    bot.huntUntil = 0;
  } else if (now >= bot.huntUntil) {
    bot.huntTargetId = 0;
  }

  // 发起新的攻击：只挑能先到拦截点的对手，并留出冷却时间，不会一直追着撞
  if (now >= bot.huntCooldownUntil) {
    let bestTarget = null;
    let bestIntercept = null;
    let bestScore = Infinity;
    for (const p of others) {
      if ((p.speed || 0) < 20 || p.shieldUntil > now) continue;
      const dx = p.x - bot.x;
      const dy = p.y - bot.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > cfg.huntRange * cfg.huntRange) continue;
      const iv = botInterceptPoint(bot, p, now);
      if (!iv) continue;
      const humanBias = p.isBot ? 1.18 : 0.85; // 优先找玩家，也会和别的蛇机缠斗
      const score = d2 * humanBias;
      if (score < bestScore) { bestScore = score; bestTarget = p; bestIntercept = iv; }
    }
    if (bestTarget && Math.random() < cfg.huntChance * (bot.courage || 1)) {
      bot.huntTargetId = bestTarget.id;
      bot.huntUntil = now + cfg.huntMinMs + Math.random() * (cfg.huntMaxMs - cfg.huntMinMs);
      bot.huntCooldownUntil = bot.huntUntil + cfg.huntCooldownMinMs +
        Math.random() * (cfg.huntCooldownMaxMs - cfg.huntCooldownMinMs);
      return { x: bestIntercept.x, y: bestIntercept.y, hunting: true };
    }
  }

  // 抢食：优先竞争靠近其他蛇的零食（金苹果/蛇身零食权重更高），也继续自己的觅食
  let food = null;
  let best = Infinity;
  for (const f of foods.values()) {
    let contested = false;
    for (const o of others) {
      const ox = o.x - f.x;
      const oy = o.y - f.y;
      if (ox * ox + oy * oy < 150 * 150) { contested = true; break; }
    }
    const dx = f.x - bot.x;
    const dy = f.y - bot.y;
    const typeWeight = f.type === 3 ? 0.65 : f.type === 2 ? 0.8 : 1;
    const d2 = (dx * dx + dy * dy) * typeWeight * (contested ? cfg.contestWeight : 1);
    if (d2 < best) { best = d2; food = f; }
  }
  if (food) return { x: food.x, y: food.y, hunting: false };

  const wander = bot.heading + (Math.random() - 0.5) * 1.6;
  return {
    x: clamp(bot.x + Math.cos(wander) * 260, 60, BOARD - 60),
    y: clamp(bot.y + Math.sin(wander) * 260, 60, BOARD - 60),
    hunting: false,
  };
}

// 候选方向规划：看前方每条候选路线的净空，兼顾目标；有反应延迟、瞄准误差和失误
function chooseBotHeading(bot, cfg, now) {
  const goal = pickBotGoal(bot, cfg, now);
  const gx = goal.x - bot.x;
  const gy = goal.y - bot.y;
  const glen = Math.hypot(gx, gy) || 1;

  const scanR = cfg.lookahead + SNAKE_HIT + 40;
  const threatPoints = [];
  for (const o of players.values()) {
    if (o === bot || !o.alive || !Array.isArray(o.path)) continue;
    for (let i = 0; i < o.path.length; i += 4) {
      const dx = o.path[i][0] - bot.x;
      const dy = o.path[i][1] - bot.y;
      if (dx * dx + dy * dy < scanR * scanR) threatPoints.push([o.path[i][0], o.path[i][1]]);
    }
  }

  const samples = [];
  const sampleStep = Math.max(16, cfg.lookahead / 5);
  for (let d = sampleStep; d <= cfg.lookahead + 0.01; d += sampleStep) samples.push(d);

  const N = 16;
  const stepA = (Math.PI * 2) / N;
  let best = null;
  let bestScore = -Infinity;
  let blind = null;
  let blindScore = -Infinity;
  let escape = null;
  let escapeClear = -Infinity;

  for (let i = 0; i < N; i++) {
    const offset = -Math.PI + i * stepA;
    const ang = bot.heading + offset;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    let minClear = Infinity;
    let hits = 0;
    let clearancePenalty = 0;

    for (const dist of samples) {
      const px = bot.x + ca * dist;
      const py = bot.y + sa * dist;
      const wallClear = Math.min(px, BOARD - px, py, BOARD - py) - SNAKE_R;
      let nearest2 = Infinity;
      for (let t = 0; t < threatPoints.length; t++) {
        const dx = threatPoints[t][0] - px;
        const dy = threatPoints[t][1] - py;
        const d2 = dx * dx + dy * dy;
        if (d2 < nearest2) nearest2 = d2;
      }
      const bodyClear = Math.sqrt(nearest2) - SNAKE_HIT;
      const clear = Math.min(wallClear, bodyClear);
      if (clear < 0) hits++;
      if (clear < minClear) minClear = clear;
      if (clear < cfg.avoidMargin) {
        clearancePenalty += ((cfg.avoidMargin - clear) / cfg.avoidMargin) * 3.6;
      }
    }

    const goalCos = (ca * gx + sa * gy) / glen;
    const turnPenalty = (Math.abs(offset) / Math.PI) * 0.45;
    const noise = (Math.random() - 0.5) * 0.35;
    const base = goalCos * 2.0 - turnPenalty + noise;
    let score = base - clearancePenalty;
    if (hits > 0) score -= 30 + hits * 10;

    if (!best || score > bestScore) { best = ang; bestScore = score; }
    if (!blind || base > blindScore) { blind = ang; blindScore = base; }
    if (!escape || minClear > escapeClear) { escape = ang; escapeClear = minClear; }
  }

  // 失误：这一拍没有认真看障碍，只是朝目标方向走（给玩家攻击机会）
  if (Math.random() < cfg.mistakeChance) {
    return botWrapAngle((blind || bot.targetHeading) + (Math.random() * 2 - 1) * cfg.aimNoise);
  }

  // 找不到有余量的路线：优先选最空的缺口脱困，而不是围着绕圈
  if (escapeClear < cfg.avoidMargin) {
    return botWrapAngle((escape || bot.targetHeading) + (Math.random() * 2 - 1) * cfg.aimNoise * 0.6);
  }

  return botWrapAngle((best || bot.targetHeading) + (Math.random() * 2 - 1) * cfg.aimNoise);
}

function botTick() {
  const now = Date.now();
  const dt = Math.min(0.05, Math.max(0, (now - (lastBotTick || now)) / 1000));
  lastBotTick = now;
  const cfg = AI_LEVELS[roomDifficulty];
  const humans = aliveCount('human');

  // 没有活人时蛇机只是暂停活动，不会消失、不会退出
  if (humans <= 0) {
    nextBotSpawnAt = now + 800 + Math.random() * 1500;
    return;
  }

  const target = Math.min(MAX_BOTS, humans >= 2 ? cfg.bots2 : cfg.bots1);
  if (aliveCount('bot') < target && now >= nextBotSpawnAt) {
    spawnBot(now);
    nextBotSpawnAt = now + 700 + Math.random() * 1500;
  }

  // 每秒给客户端一份存活名单，客户端据此清掉本地的过期/僵尸蛇。
  // 即使某条 dead/leave 消息因为页面隐藏、卡顿或网络原因没处理，最多一秒也会被回收。
  if (now - lastRosterAt >= 1000) {
    lastRosterAt = now;
    broadcast({
      t: 'roster',
      ids: [...players.values()].filter((p) => p.alive).map((p) => p.id),
    });
  }

  const bots = [...players.values()].filter((p) => p.isBot && p.alive);
  if (!bots.length) return;
  const refSpeed = botAverageHumanSpeed();
  for (const bot of bots) bot.speed = botSpeedFor(bot, cfg, refSpeed);

  // 每只蛇机按自己的反应间隔重新规划路线，其余时间只按当前目标转向
  for (const bot of bots) {
    if (now >= bot.nextThinkAt) {
      if (!(cfg.idleChance > 0 && Math.random() < cfg.idleChance)) {
        bot.targetHeading = chooseBotHeading(bot, cfg, now);
      }
      bot.nextThinkAt = now + cfg.thinkMs * (0.7 + Math.random() * 0.6);
    }

    const diff = botWrapAngle(bot.targetHeading - bot.heading);
    const maxTurn = (bot.speed / cfg.turnRadius) * dt;
    bot.heading = botWrapAngle(bot.heading + Math.max(-maxTurn, Math.min(maxTurn, diff)));
    bot.x += Math.cos(bot.heading) * bot.speed * dt;
    bot.y += Math.sin(bot.heading) * bot.speed * dt;

    const nx = round1(bot.x);
    const ny = round1(bot.y);
    const head = bot.path[0];
    if (!head || Math.hypot(nx - head[0], ny - head[1]) > 0.2) {
      bot.path.unshift([nx, ny]);
      if (bot.path.length > MAX_PATH_POINTS) bot.path.length = MAX_PATH_POINTS;
      trimPath(bot.path, bot.len);
    }
  }

  // 蛇机吃零食（成长/得分与玩家一致）
  let ateAny = false;
  for (const bot of bots) {
    if (!players.has(bot.id) || !bot.alive) continue;
    for (const f of [...foods.values()]) {
      const def = FOOD_STATS[f.type] || FOOD_STATS[0];
      const eatDist = SNAKE_R + def.r + 2;
      const dx = f.x - bot.x;
      const dy = f.y - bot.y;
      if (dx * dx + dy * dy <= eatDist * eatDist) {
        foods.delete(f.id);
        bot.score += def.score;
        bot.len = Math.min(MAX_LEN, bot.len + def.grow);
        ateAny = true;
      }
    }
  }

  // 蛇机只有撞墙或蛇头碰到别的蛇才会死；保护罩期间不会被蛇撞死（撞墙仍会死）
  const dead = [];
  for (const bot of bots) {
    if (!players.has(bot.id) || !bot.alive) continue;
    let cause = null;
    if (bot.x < SNAKE_R || bot.x > BOARD - SNAKE_R || bot.y < SNAKE_R || bot.y > BOARD - SNAKE_R) {
      cause = 'wall';
    }
    if (!cause && bot.shieldUntil <= now) {
      for (const o of players.values()) {
        if (o === bot || !o.alive || o.shieldUntil > now || !Array.isArray(o.path)) continue;
        for (let i = 0; i < o.path.length; i++) {
          const dx = o.path[i][0] - bot.x;
          const dy = o.path[i][1] - bot.y;
          if (dx * dx + dy * dy < SNAKE_HIT * SNAKE_HIT) { cause = 'hit'; break; }
        }
        if (cause) break;
      }
    }
    if (cause) dead.push({ bot, cause });
  }

  let foodsChanged = ateAny;
  for (const item of dead) {
    const bot = item.bot;
    const bodyPath = bot.path;
    const bx = bot.x;
    const by = bot.y;
    bot.alive = false;
    bot.shieldUntil = 0;
    bot.path = [];
    broadcast({ t: 'dead', id: bot.id, s: bot.score, cause: item.cause });
    if (item.cause === 'hit') {
      dropBodyFood(bodyPath, bx, by);
      foodsChanged = true;
    }
    players.delete(bot.id);
    broadcast({ t: 'leave', id: bot.id });
    nextBotSpawnAt = Math.max(nextBotSpawnAt, now + 900 + Math.random() * 1600);
  }
  if (ateAny) replenishFoods();
  if (foodsChanged) broadcast({ t: 'foods', f: foodArray() });

  for (const bot of bots) {
    if (!players.has(bot.id) || !bot.alive) continue;
    broadcast({
      t: 'h', id: bot.id, x: round1(bot.x), y: round1(bot.y),
      h: Number(bot.heading.toFixed(3)), l: round1(bot.len), s: bot.score,
      sp: round1(bot.speed), sh: Math.max(0, Math.round(bot.shieldUntil - now)),
    });
  }
}

// ---------- HTTP 静态页面 ----------
const server = http.createServer((req, res) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (err) { /* 保持默认 */ }

  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('ok');
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    fs.readFile(INDEX_PATH, (err, buf) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('无法读取游戏页面，请确认 index.html 与 server.js 在同一目录');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: 256 * 1024, perMessageDeflate: false });

wss.on('connection', (ws) => {
  if (players.size >= MAX_PLAYERS) {
    try { ws.send(JSON.stringify({ t: 'full' })); } catch (err) { /* 忽略 */ }
    ws.close(1013, 'room full');
    return;
  }

  const id = nextPlayerId++;
  const player = {
    id,
    name: '玩家' + nextPlayerNo++,
    hue: pickHue(),
    ws,
    alive: false,
    x: BOARD / 2,
    y: BOARD / 2,
    heading: 0,
    len: 84,
    score: 0,
    speed: 0,
    shieldUntil: 0,
    path: [],
    isAlive: true,
    isBot: false,
  };
  players.set(id, player);

  // 把当前房间里已经活着的蛇 + 当前苹果一次性发给新加入者（后加入也能同步进度）
  try {
    ws.send(JSON.stringify({
      t: 'welcome',
      id: player.id,
      name: player.name,
      hue: player.hue,
      players: [...players.values()].filter((p) => p.id !== id && p.alive).map(serializePlayer),
      foods: foodArray(),
      ai: roomDifficulty,
    }));
  } catch (err) { /* 忽略 */ }

  ws.on('pong', () => { player.isAlive = true; });

  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (err) { return; }
    if (!msg || typeof msg !== 'object') return;
    handleMessage(player, msg);
  });

  ws.on('close', () => {
    if (!players.has(id)) return;
    players.delete(id);
    broadcast({ t: 'leave', id });
  });

  ws.on('error', () => { /* 避免未处理错误导致服务器退出 */ });
});

// 心跳：清理已经断开但没有正常关闭的连接
const heartbeat = setInterval(() => {
  for (const p of players.values()) {
    if (p.isBot) continue;
    if (p.isAlive === false) {
      try { p.ws.terminate(); } catch (err) { /* 忽略 */ }
      continue;
    }
    p.isAlive = false;
    try { p.ws.ping(); } catch (err) { /* 忽略 */ }
  }
}, 20000);
wss.on('close', () => clearInterval(heartbeat));

// ---------- 启动 ----------
replenishFoods();
const botTimer = setInterval(botTick, BOT_TICK_MS);
wss.on('close', () => clearInterval(botTimer));

server.listen(PORT, HOST, () => {
  console.log('贪吃蛇联机服务器已启动');
  console.log('本机访问:   http://localhost:' + PORT);
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) {
        console.log('局域网访问: http://' + ni.address + ':' + PORT);
      }
    }
  }
  console.log('把朋友能访问到的网址发给她即可在同一房间一起玩；先进入者的状态会保留。');
  console.log('棋盘 ' + BOARD + '×' + BOARD + '；有玩家开始后会随机出现最多 ' + MAX_BOTS + ' 条 AI 蛇机（难度可在页面下方选择）。');
  console.log('规则：出生有 3 秒保护罩；撞墙或撞到别的蛇会死；被撞死的蛇会沿身体变成蛇身零食。');
});

server.on('error', (err) => {
  console.error('服务器启动失败: ' + err.message);
  process.exit(1);
});
