/**
 * 假期计划搭子 · 后端服务（V1.0，对齐《产品与实现方案书》）
 * - 零框架：仅用 Node 内置模块；有 DATABASE_URL 时加载 pg 连 Neon Postgres
 * - 本地零配置写 JSON 文件（原子写入），线上写 Postgres，绝不写 Render 临时磁盘当数据库
 * - 私有全量 privateBlob 与搭子公开切片 todayPublic 严格分离；搭子接口绝不返回私有字段
 * - 结构升级只做 CREATE TABLE IF NOT EXISTS / 字段补齐，绝不 DROP、绝不重置
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || (process.env.VERCEL ? path.join(require('os').tmpdir(), 'hpb-data') : path.join(__dirname, 'data'));
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'db.json');

const PRESET_PHRASES = new Set([
  '一起开工', '一起冲', '今天也开工啦', '玩得开心', '好好休息',
  '沾点动力', '厉害', '回来就好', '我也没做到，明天一起'
]);

function todayKey() {
  // 统一按北京时间（UTC+8）计算「今天」，避免服务器在 UTC 时区导致早 8 点前日期错位
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function parseDay(s) {
  const [y, m, d] = String(s).split('-').map(Number);
  return Date.UTC(y, (m || 1) - 1, d || 1);
}
function addDays(s, n) {
  const dt = new Date(parseDay(s) + n * 86400000);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}
function endDateOfHoliday(hp) {
  if (!hp || !hp.startDate) return todayKey();
  return addDays(hp.startDate, Math.max(1, Number(hp.totalDays) || 30) - 1);
}
function cleanNickname(s, fallback) {
  const v = String(s == null ? '' : s).trim().slice(0, 12);
  return v || fallback || '小 A';
}
function makeInviteCode() { return crypto.randomBytes(4).toString('hex').toUpperCase(); }
function makeRecoveryCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += chars[crypto.randomInt(chars.length)];
  return s.slice(0, 4) + '-' + s.slice(4);
}

/* ==================== 私有数据合并（只增不删） ==================== */
function mergeDayPair(a, b) {
  const out = {
    targets: [],
    extra: [],
    started: !!(a.started || b.started),
    leave: a.leave || b.leave || null,
    makeup: !!(a.makeup || b.makeup),
    makeupReturned: !!(a.makeupReturned || b.makeupReturned),
    buddyStartedTogether: !!(a.buddyStartedTogether || b.buddyStartedTogether)
  };
  const byKey = new Map();
  for (const t of [...(a.targets || []), ...(b.targets || [])]) {
    const title = String(t.title || '').trim();
    const floor = String(t.floor || '').trim();
    if (!title && !floor) continue;
    const key = title || floor;
    if (!byKey.has(key)) byKey.set(key, { id: t.id || key, title: title || floor, floor: floor || title, floorDone: false, goalDone: false });
    const cur = byKey.get(key);
    cur.floorDone = cur.floorDone || !!t.floorDone;
    cur.goalDone = cur.goalDone || !!t.goalDone;
    if (floor.length > cur.floor.length) cur.floor = floor;
  }
  out.targets = Array.from(byKey.values()).slice(0, 3);
  const texts = new Set();
  for (const e of [...(a.extra || []), ...(b.extra || [])]) {
    const text = String((e && e.text) || '').trim();
    if (text && !texts.has(text)) { texts.add(text); out.extra.push({ text }); }
  }
  return out;
}

function mergePrivate(baseBlob, incomingBlob) {
  if (!incomingBlob || typeof incomingBlob !== 'object') return baseBlob || null;
  if (!baseBlob || typeof baseBlob !== 'object') return incomingBlob;
  const bh = baseBlob.holiday || {}, ih = incomingBlob.holiday || {};
  const out = {
    holiday: { startDate: ih.startDate || bh.startDate || '', totalDays: ih.totalDays || bh.totalDays || 30, antiVision: ih.antiVision || bh.antiVision || null },
    days: {},
    reviews: Array.isArray(baseBlob.reviews) ? baseBlob.reviews.slice() : [],
    reviewedHolidayEnds: Array.from(new Set([...(baseBlob.reviewedHolidayEnds || []), ...(incomingBlob.reviewedHolidayEnds || [])]))
  };
  const allKeys = new Set([...Object.keys(baseBlob.days || {}), ...Object.keys(incomingBlob.days || {})]);
  for (const k of allKeys) {
    const a = (baseBlob.days || {})[k];
    const b = (incomingBlob.days || {})[k];
    if (a && b) out.days[k] = mergeDayPair(a, b);
    else out.days[k] = b || a;
  }
  for (const r of (incomingBlob.reviews || [])) {
    if (!out.reviews.some(x => x.endDate === r.endDate)) out.reviews.push(r);
  }
  out.reviews.sort((x, y) => String(x.endDate).localeCompare(String(y.endDate)));
  return out;
}

/* ==================== 输入裁剪：只收允许字段 ==================== */
function sanitizeHolidayPublic(h) {
  return {
    startDate: String((h && h.startDate) || todayKey()),
    totalDays: Math.max(1, Math.min(365, Number((h && h.totalDays) || 30)))
  };
}
function sanitizeTodayPublic(t) {
  if (!t || typeof t !== 'object') return null;
  return {
    started: !!t.started,
    leave: t.leave ? { reason: String(t.leave.reason || '').slice(0, 10) } : null,
    targets: Array.isArray(t.targets) ? t.targets.filter(x => x && (x.title || x.floor)).slice(0, 3).map(x => ({
      title: String(x.title || '').slice(0, 60),
      floor: String(x.floor || '').slice(0, 50)
    })) : [],
    extra: Array.isArray(t.extra) ? t.extra.slice(0, 30).map(e => ({ text: String((e && e.text) || '').slice(0, 40) })).filter(e => e.text) : [],
    makeupReturned: !!t.makeupReturned
  };
}
function sanitizePrivateBlob(p) {
  if (!p || typeof p !== 'object') return null;
  return {
    holiday: p.holiday ? { startDate: String(p.holiday.startDate || ''), totalDays: Number(p.holiday.totalDays) || 30, antiVision: p.holiday.antiVision || null } : null,
    days: p.days && typeof p.days === 'object' ? p.days : {},
    reviews: Array.isArray(p.reviews) ? p.reviews : [],
    reviewedHolidayEnds: Array.isArray(p.reviewedHolidayEnds) ? p.reviewedHolidayEnds : []
  };
}

class FileStore {
  constructor(file) { this.file = file; this.db = { users: {}, invites: {}, relations: {} }; this.timer = null; }
  async init() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (fs.existsSync(this.file)) {
      try { this.db = Object.assign({ users: {}, invites: {}, relations: {} }, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch (e) { console.error('读取本地库失败', e.message); }
    }
  }
  flush() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(this.db, null, 2));
        fs.renameSync(tmp, this.file);
      } catch (e) { console.error('写盘失败', e.message); }
    }, 80);
  }
  async getUser(uid) { return this.db.users[uid] || null; }
  async saveUser(u) { this.db.users[u.uid] = u; this.flush(); }
  async findUserByRecovery(code) { return Object.values(this.db.users).find(u => u.recovery_code === code) || null; }
  async getInvite(code) { return this.db.invites[code] || null; }
  async saveInvite(inv) { this.db.invites[inv.code] = inv; this.flush(); }
  async getRelation(id) { return this.db.relations[id] || null; }
  async saveRelation(r) { this.db.relations[r.id] = r; this.flush(); }
  async activeRelationsFor(uid) {
    return Object.values(this.db.relations).filter(r => r.status === 'active' && (r.a_uid === uid || r.b_uid === uid));
  }
  async openTargetedInviteFor(uid) {
    return Object.values(this.db.invites).filter(i => i.to_uid === uid && i.status === 'open').sort((a, b) => b.created_at - a.created_at)[0] || null;
  }
  async findOpenInviteByFrom(fromUid, toUid) {
    return Object.values(this.db.invites).find(i => i.from_uid === fromUid && (i.to_uid || null) === (toUid || null) && i.status === 'open') || null;
  }
  async findPeers(uid, startDate, minD, maxD, excludeIds) {
    return Object.values(this.db.users).filter(u => {
      if (u.uid === uid || excludeIds.includes(u.uid) || !u.holiday_public) return false;
      const diff = Math.round(Math.abs(parseDay(u.holiday_public.startDate) - parseDay(startDate)) / 86400000);
      return diff >= minD && diff <= maxD;
    }).slice(0, 5);
  }
  mode() { return 'file'; }
}

class PgStore {
  constructor(connStr) {
    let Pool;
    try { Pool = require('pg').Pool; } catch (e) { throw new Error('设置了 DATABASE_URL 但未安装 pg，请先执行 npm install'); }
    this.pool = new Pool({
      connectionString: connStr,
      ssl: connStr.includes('localhost') ? false : { rejectUnauthorized: false },
      max: 3,
      connectionTimeoutMillis: 20000,
      idleTimeoutMillis: 20000,
      keepAlive: true
    });
    this.pool.on('error', err => console.error('pg pool idle error:', err.message));
  }
  async query(text, params, attempt = 1) {
    try {
      return await this.pool.query(text, params);
    } catch (e) {
      const msg = String((e && e.message) || '');
      const transient = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|Connection terminated|timeout|connect ECONN/i.test(msg);
      if (attempt < 2 && transient) {
        await new Promise(r => setTimeout(r, 1200));
        return this.query(text, params, attempt + 1);
      }
      throw e;
    }
  }
  async init() {
    await this.query(`
      CREATE TABLE IF NOT EXISTS users (
        uid TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        name TEXT NOT NULL,
        holiday_public JSONB NOT NULL,
        day_key TEXT NOT NULL,
        today_public JSONB,
        private_blob JSONB,
        recovery_code TEXT UNIQUE,
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invites (
        code TEXT PRIMARY KEY,
        from_uid TEXT NOT NULL,
        to_uid TEXT,
        status TEXT NOT NULL,
        created_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS relations (
        id TEXT PRIMARY KEY,
        a_uid TEXT NOT NULL,
        b_uid TEXT NOT NULL,
        status TEXT NOT NULL,
        shared_end_date TEXT NOT NULL,
        cheers JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_relations_status ON relations (status);
    `);
  }
  rowToUser(r) {
    if (!r) return null;
    return { uid: r.uid, token: r.token, name: r.name, holiday_public: r.holiday_public, day_key: r.day_key, today_public: r.today_public, private_blob: r.private_blob, recovery_code: r.recovery_code, updated_at: Number(r.updated_at) };
  }
  rowToInvite(r) { return r ? { code: r.code, from_uid: r.from_uid, to_uid: r.to_uid, status: r.status, created_at: Number(r.created_at) } : null; }
  rowToRel(r) { return r ? { id: r.id, a_uid: r.a_uid, b_uid: r.b_uid, status: r.status, shared_end_date: r.shared_end_date, cheers: r.cheers || {}, created_at: Number(r.created_at) } : null; }
  async getUser(uid) { const r = await this.query('SELECT * FROM users WHERE uid=$1', [uid]); return this.rowToUser(r.rows[0]); }
  async saveUser(u) {
    await this.query(
      `INSERT INTO users (uid, token, name, holiday_public, day_key, today_public, private_blob, recovery_code, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (uid) DO UPDATE SET token=EXCLUDED.token, name=EXCLUDED.name, holiday_public=EXCLUDED.holiday_public,
         day_key=EXCLUDED.day_key, today_public=EXCLUDED.today_public, private_blob=EXCLUDED.private_blob,
         recovery_code=EXCLUDED.recovery_code, updated_at=EXCLUDED.updated_at`,
      [u.uid, u.token, u.name, JSON.stringify(u.holiday_public), u.day_key, u.today_public ? JSON.stringify(u.today_public) : null,
        u.private_blob ? JSON.stringify(u.private_blob) : null, u.recovery_code || null, u.updated_at]
    );
  }
  async findUserByRecovery(code) { const r = await this.query('SELECT * FROM users WHERE recovery_code=$1', [code]); return this.rowToUser(r.rows[0]); }
  async getInvite(code) { const r = await this.query('SELECT * FROM invites WHERE code=$1', [code]); return this.rowToInvite(r.rows[0]); }
  async saveInvite(inv) {
    await this.query(
      `INSERT INTO invites (code, from_uid, to_uid, status, created_at) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (code) DO UPDATE SET status=EXCLUDED.status, to_uid=EXCLUDED.to_uid`,
      [inv.code, inv.from_uid, inv.to_uid || null, inv.status, inv.created_at]
    );
  }
  async getRelation(id) { const r = await this.query('SELECT * FROM relations WHERE id=$1', [id]); return this.rowToRel(r.rows[0]); }
  async saveRelation(rel) {
    await this.query(
      `INSERT INTO relations (id, a_uid, b_uid, status, shared_end_date, cheers, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, cheers=EXCLUDED.cheers, shared_end_date=EXCLUDED.shared_end_date`,
      [rel.id, rel.a_uid, rel.b_uid, rel.status, rel.shared_end_date, JSON.stringify(rel.cheers || {}), rel.created_at]
    );
  }
  async activeRelationsFor(uid) {
    const r = await this.query("SELECT * FROM relations WHERE status='active' AND (a_uid=$1 OR b_uid=$1) ORDER BY created_at", [uid]);
    return r.rows.map(x => this.rowToRel(x));
  }
  async openTargetedInviteFor(uid) {
    const r = await this.query("SELECT * FROM invites WHERE to_uid=$1 AND status='open' ORDER BY created_at DESC LIMIT 1", [uid]);
    return this.rowToInvite(r.rows[0]);
  }
  async findOpenInviteByFrom(fromUid, toUid) {
    const r = await this.query("SELECT * FROM invites WHERE from_uid=$1 AND COALESCE(to_uid,'')=COALESCE($2,'') AND status='open' ORDER BY created_at DESC LIMIT 1", [fromUid, toUid || null]);
    return this.rowToInvite(r.rows[0]);
  }
  async findPeers(uid, startDate, minD, maxD, excludeIds) {
    const minDate = addDays(startDate, -minD);
    const maxDate = addDays(startDate, maxD);
    const exclude = excludeIds.length ? excludeIds : ['__none__'];
    const r = await this.query(
      "SELECT uid, name, holiday_public FROM users WHERE uid<>$1 AND holiday_public->>'startDate' BETWEEN $2 AND $3 AND NOT (uid = ANY($4::text[])) LIMIT 5",
      [uid, minDate, maxDate, exclude]
    );
    return r.rows.map(row => ({ uid: row.uid, name: row.name, holiday_public: row.holiday_public }));
  }
  mode() { return 'postgres'; }
}

let store = null;
let storeInitPromise = null;
async function initStore() {
  const conn = process.env.DATABASE_URL || '';
  if (conn) { store = new PgStore(conn); await store.init(); }
  else { store = new FileStore(DB_FILE); await store.init(); }
}
function ensureStore() {
  if (store) return Promise.resolve(store);
  if (!storeInitPromise) {
    storeInitPromise = initStore().catch(err => { storeInitPromise = null; throw err; });
  }
  return storeInitPromise.then(() => store);
}

/* ==================== 领域规则 ==================== */
async function getAuthedUser(uid, token) {
  if (!uid || !token) return null;
  const u = await store.getUser(String(uid));
  if (!u || u.token !== token) return null;
  return u;
}

async function activeRelationsChecked(uid) {
  const rels = await store.activeRelationsFor(uid);
  const t = todayKey();
  const alive = [];
  for (const r of rels) {
    if (r.shared_end_date && t > r.shared_end_date) {
      r.status = 'archived';
      r.cheers = {};
      await store.saveRelation(r);
    } else {
      alive.push(r);
    }
  }
  return alive;
}

function publicBuddyView(rel, viewerUid, otherUser) {
  const t = todayKey();
  const today = otherUser && otherUser.day_key === t ? otherUser.today_public : null;
  const cheer = rel.cheers && rel.cheers[viewerUid];
  return {
    relationId: rel.id,
    uid: otherUser ? otherUser.uid : null,
    name: otherUser ? otherUser.name : '搭子',
    today,
    cheersForMe: cheer && cheer.date === t ? { text: cheer.text } : null
  };
}

const rateBuckets = new Map();
function rateLimitOk(key, max, windowMs) {
  const now = Date.now();
  const arr = (rateBuckets.get(key) || []).filter(ts => now - ts < windowMs);
  if (arr.length >= max) return false;
  arr.push(now);
  rateBuckets.set(key, arr);
  return true;
}

function readBody(req) {
  // Vercel Serverless 会预先把 JSON 解析到 req.body
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'function') {
    if (typeof req.body === 'string') {
      try { return Promise.resolve(req.body ? JSON.parse(req.body) : {}); } catch (e) { return Promise.reject(e); }
    }
    if (typeof req.body === 'object') return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 2 * 1024 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function sendJson(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(obj));
}

async function handleApi(req, res, url) {
  await ensureStore();
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    return res.end();
  }

  if (url.pathname === '/api/ping') {
    return sendJson(res, 200, { ok: true, today: todayKey(), storage: store.mode() });
  }

  if (req.method === 'POST' && url.pathname === '/api/me') {
    const b = await readBody(req);
    const uid = String(b.uid || '').slice(0, 64);
    const token = String(b.token || '').slice(0, 128);
    if (!uid || !token) return sendJson(res, 400, { ok: false, error: '缺少身份凭证' });
    let u = await store.getUser(uid);
    if (u && u.token !== token) return sendJson(res, 403, { ok: false, error: '身份凭证不匹配' });
    const prevBlob = u ? u.private_blob : null;
    const inBlob = sanitizePrivateBlob(b.privateBlob);
    const merged = inBlob ? mergePrivate(prevBlob, inBlob) : prevBlob;
    u = {
      uid, token,
      name: cleanNickname(b.name, u ? u.name : '小满'),
      holiday_public: sanitizeHolidayPublic(b.holidayPublic || (u && u.holiday_public)),
      day_key: String(b.dayKey || todayKey()),
      today_public: sanitizeTodayPublic(b.todayPublic),
      private_blob: merged,
      recovery_code: (u && u.recovery_code) || null,
      updated_at: Date.now()
    };
    await store.saveUser(u);
    await activeRelationsChecked(uid);
    return sendJson(res, 200, { ok: true, privateBlob: u.private_blob });
  }

  if (url.pathname === '/api/bootstrap') {
    const u = await getAuthedUser(url.searchParams.get('uid'), url.searchParams.get('token'));
    if (!u) return sendJson(res, 403, { ok: false, error: '未授权' });
    return sendJson(res, 200, { ok: true, privateBlob: u.private_blob, name: u.name });
  }

  if (req.method === 'POST' && url.pathname === '/api/recovery/code') {
    const b = await readBody(req);
    const u = await getAuthedUser(b.uid, b.token);
    if (!u) return sendJson(res, 403, { ok: false, error: '未授权' });
    if (!u.recovery_code) {
      let code = makeRecoveryCode();
      for (let i = 0; i < 10 && (await store.findUserByRecovery(code)); i++) code = makeRecoveryCode();
      u.recovery_code = code;
      await store.saveUser(u);
    }
    return sendJson(res, 200, { ok: true, code: u.recovery_code });
  }

  if (req.method === 'POST' && url.pathname === '/api/recovery/claim') {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'ip';
    if (!rateLimitOk('rec:' + ip, 20, 10 * 60 * 1000)) return sendJson(res, 429, { ok: false, error: '试得有点频繁，稍后再试' });
    const b = await readBody(req);
    const code = String(b.code || '').trim().toUpperCase();
    const src = await store.findUserByRecovery(code);
    if (!src) return sendJson(res, 200, { ok: false, error: '没找到这个找回码，请核对一下' });
    const localBlob = sanitizePrivateBlob(b.localBlob);
    const merged = localBlob ? mergePrivate(src.private_blob, localBlob) : src.private_blob;
    src.private_blob = merged;
    src.updated_at = Date.now();
    await store.saveUser(src);
    return sendJson(res, 200, { ok: true, uid: src.uid, token: src.token, privateBlob: src.private_blob, name: src.name });
  }

  if (req.method === 'POST' && url.pathname === '/api/invite/create') {
    const b = await readBody(req);
    const u = await getAuthedUser(b.uid, b.token);
    if (!u) return sendJson(res, 403, { ok: false, error: '请先同步你的身份' });
    const myActive = await activeRelationsChecked(u.uid);
    if (myActive.length >= 2) return sendJson(res, 200, { ok: false, error: '搭子最多两人，已经满啦' });
    let toUid = b.toUid ? String(b.toUid).slice(0, 64) : null;
    if (toUid) {
      if (toUid === u.uid) return sendJson(res, 200, { ok: false, error: '不能邀请自己哦' });
      const target = await store.getUser(toUid);
      if (!target) return sendJson(res, 200, { ok: false, error: '对方暂时不在' });
      if (myActive.some(r => r.a_uid === toUid || r.b_uid === toUid)) return sendJson(res, 200, { ok: false, error: '你们已经是搭子啦' });
    }
    const exist = await store.findOpenInviteByFrom(u.uid, toUid);
    if (exist && Date.now() - exist.created_at < 7 * 86400000) return sendJson(res, 200, { ok: true, code: exist.code });
    let code = makeInviteCode();
    while (await store.getInvite(code)) code = makeInviteCode();
    await store.saveInvite({ code, from_uid: u.uid, to_uid: toUid, status: 'open', created_at: Date.now() });
    return sendJson(res, 200, { ok: true, code });
  }

  if (url.pathname === '/api/invite/get') {
    const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
    const inv = await store.getInvite(code);
    if (!inv) return sendJson(res, 200, { ok: false, error: '这个邀请不存在或已失效' });
    const from = await store.getUser(inv.from_uid);
    return sendJson(res, 200, {
      ok: true,
      invite: { code: inv.code, fromUid: inv.from_uid, fromName: (from && from.name) || '你的同学', status: inv.status }
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/invite/respond') {
    const b = await readBody(req);
    const code = String(b.code || '').trim().toUpperCase();
    const me = await getAuthedUser(b.uid, b.token);
    if (!me) return sendJson(res, 403, { ok: false, error: '未授权，请先同步身份' });
    const inv = await store.getInvite(code);
    if (!inv) return sendJson(res, 200, { ok: false, error: '这个邀请不存在或已失效' });

    if (b.action === 'decline') {
      if (inv.to_uid) { inv.status = 'declined'; await store.saveInvite(inv); }
      return sendJson(res, 200, { ok: true });
    }
    if (inv.from_uid === me.uid) return sendJson(res, 200, { ok: false, error: '这是你自己发出的邀请哦' });
    if (inv.status !== 'open') return sendJson(res, 200, { ok: false, error: '这个邀请已经被接住啦' });
    if (inv.to_uid && inv.to_uid !== me.uid) return sendJson(res, 200, { ok: false, error: '这是发给别人的定向邀请' });

    const myActive = await activeRelationsChecked(me.uid);
    const fromActive = await activeRelationsChecked(inv.from_uid);
    const already = myActive.find(r => r.a_uid === inv.from_uid || r.b_uid === inv.from_uid);
    if (already) {
      if (inv.to_uid) { inv.status = 'accepted'; await store.saveInvite(inv); }
      return sendJson(res, 200, { ok: true, relationId: already.id, already: true });
    }
    if (myActive.length >= 2 || fromActive.length >= 2) return sendJson(res, 200, { ok: false, error: '有一方搭子已经满两人啦' });
    const fromUser = await store.getUser(inv.from_uid);
    const sharedEndDate = [endDateOfHoliday(fromUser && fromUser.holiday_public), endDateOfHoliday(me.holiday_public)].sort()[0];
    const id = 'rel_' + crypto.randomBytes(10).toString('hex');
    await store.saveRelation({ id, a_uid: inv.from_uid, b_uid: me.uid, status: 'active', shared_end_date: sharedEndDate, cheers: {}, created_at: Date.now() });
    inv.status = 'accepted';
    await store.saveInvite(inv);
    return sendJson(res, 200, { ok: true, relationId: id });
  }

  if (url.pathname === '/api/poll') {
    const uid = String(url.searchParams.get('uid') || '');
    if (!uid) return sendJson(res, 400, { ok: false });
    const rels = await activeRelationsChecked(uid);
    const buddies = [];
    for (const r of rels) {
      const otherUid = r.a_uid === uid ? r.b_uid : r.a_uid;
      const other = await store.getUser(otherUid);
      if (other) buddies.push(publicBuddyView(r, uid, other));
    }
    const inc = await store.openTargetedInviteFor(uid);
    let incoming = [];
    if (inc) {
      const from = await store.getUser(inc.from_uid);
      incoming = [{ code: inc.code, fromName: (from && from.name) || '一位同学' }];
    }
    return sendJson(res, 200, { ok: true, today: todayKey(), buddies, incoming });
  }

  if (req.method === 'POST' && url.pathname === '/api/buddy/cheer') {
    const b = await readBody(req);
    const rel = await store.getRelation(String(b.relationId || ''));
    if (!rel || rel.status !== 'active' || (rel.a_uid !== b.fromUid && rel.b_uid !== b.fromUid)) return sendJson(res, 200, { ok: false });
    if (!PRESET_PHRASES.has(b.text)) return sendJson(res, 200, { ok: false, error: '只能发送预设短句' });
    const recipient = rel.a_uid === b.fromUid ? rel.b_uid : rel.a_uid;
    rel.cheers = rel.cheers || {};
    rel.cheers[recipient] = { text: b.text, date: todayKey(), ts: Date.now() };
    await store.saveRelation(rel);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/buddy/remove') {
    const b = await readBody(req);
    const rel = await store.getRelation(String(b.relationId || ''));
    if (rel && rel.status === 'active' && (rel.a_uid === b.uid || rel.b_uid === b.uid)) {
      rel.status = 'dissolved';
      rel.cheers = {};
      await store.saveRelation(rel);
    }
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/peers') {
    const uid = String(url.searchParams.get('uid') || '');
    const startDate = String(url.searchParams.get('startDate') || '');
    if (!startDate) return sendJson(res, 200, { ok: true, peers: [] });
    const active = await activeRelationsChecked(uid);
    const ex = [];
    for (const r of active) ex.push(r.a_uid === uid ? r.b_uid : r.a_uid);
    const rows = await store.findPeers(uid, startDate, 0, 7, ex);
    return sendJson(res, 200, {
      ok: true,
      peers: rows.map(u => ({ uid: u.uid, name: u.name, startDate: u.holiday_public.startDate, totalDays: u.holiday_public.totalDays }))
    });
  }

  return sendJson(res, 404, { ok: false, error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    let filePath = decodeURIComponent(url.pathname);
    if (filePath === '/') filePath = '/index.html';
    const safeRel = path.normalize(filePath).replace(/^([/\\]*\.\.[/\\]*)+/, '');
    const abs = path.resolve(__dirname, '.' + path.sep + safeRel);
    if (!abs.startsWith(__dirname + path.sep)) { res.writeHead(403); return res.end(); }
    if (abs.includes(`${path.sep}data${path.sep}`) || abs.endsWith('package.json') || abs.endsWith('server.js')) {
      res.writeHead(404); return res.end('Not found');
    }
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(abs).toLowerCase();
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(abs).pipe(res);
  } catch (e) {
    console.error('请求处理异常:', e.message);
    sendJson(res, 500, { ok: false, error: '服务器开小差了，本机记录不受影响' });
  }
});

if (require.main === module) {
  ensureStore().then(s => {
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`假期计划搭子 running at http://localhost:${PORT} (storage: ${s.mode()})`);
    });
  }).catch(e => {
    console.error('存储初始化失败：', e.message);
    process.exit(1);
  });
}

module.exports = { handleApi, ensureStore, todayKey };
