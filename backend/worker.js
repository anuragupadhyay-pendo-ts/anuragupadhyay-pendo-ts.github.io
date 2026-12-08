/**
 * PizzaCRM / Bazaar Demo backend: Cloudflare Worker + D1 (SQLite).
 *
 * Bindings and variables (set in the Cloudflare dashboard or wrangler.toml):
 *   DB               D1 database binding (required)
 *   MSG91_AUTHKEY    SECRET. Your MSG91 auth key. Never put it in the front end or in git.
 *   ADMIN_KEY        SECRET (optional). Enables GET /api/admin/export
 *   ALLOWED_ORIGINS  optional, comma separated, e.g. https://you.github.io  (default "*")
 *   SESSION_DAYS     optional, default 30
 *   MSG91_VERIFY_URL optional override, used only for local testing
 *
 * Tables are created automatically on the first request.
 */

const VERIFY_URL_DEFAULT = 'https://control.msg91.com/api/v5/widget/verifyAccessToken';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'verified',
    login_identifier TEXT UNIQUE,
    login_method TEXT,
    identifier_verified INTEGER DEFAULT 0,
    phone TEXT, phone_verified INTEGER DEFAULT 0,
    email TEXT, email_verified INTEGER DEFAULT 0,
    full_name TEXT, country TEXT, address_line TEXT, city TEXT, state TEXT, pincode TEXT,
    date_of_birth TEXT, gender TEXT, language TEXT,
    marketing_opt_in INTEGER DEFAULT 0,
    profile_complete INTEGER DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_login_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL,
    payment_method TEXT NOT NULL,
    payment_status TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    subtotal REAL, discount REAL, shipping REAL, gst REAL, total REAL,
    coupon TEXT, gift INTEGER DEFAULT 0,
    items_count INTEGER,
    delivery_name TEXT, delivery_phone TEXT, delivery_email TEXT,
    delivery_address TEXT, delivery_city TEXT, delivery_state TEXT, delivery_pincode TEXT, delivery_date TEXT,
    source TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL,
    product_id TEXT, product_name TEXT, category TEXT,
    unit_price REAL, quantity INTEGER, line_total REAL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id)`
];

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  schemaReady = true;
}

/* ---------------- helpers ---------------- */
class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}
const nowIso = () => new Date().toISOString();
const rand = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function corsHeaders(request, env) {
  const allowed = String(env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);
  const origin = request.headers.get('Origin');
  const h = {
    'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Admin-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  if (allowed.includes('*')) h['Access-Control-Allow-Origin'] = '*';
  else if (origin && allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}
function json(data, status, cors) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cors) });
}
async function readJson(request) {
  const text = await request.text();
  if (text.length > 200000) throw new HttpError(413, 'too_large', 'Request body too large');
  if (!text) return {};
  try { return JSON.parse(text); } catch (e) { throw new HttpError(400, 'bad_json', 'Body must be valid JSON'); }
}
const str = (v, max) => (v == null ? '' : String(v)).trim().slice(0, max);
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0; };
const normPhone = (v) => String(v || '').replace(/\D/g, '');
const normEmail = (v) => String(v || '').trim().toLowerCase();
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

/* ---------------- users / sessions ---------------- */
const USER_COLS = 'id,kind,login_method,identifier_verified,phone,phone_verified,email,email_verified,full_name,country,address_line,city,state,pincode,date_of_birth,gender,language,marketing_opt_in,profile_complete,created_at,updated_at,last_login_at';

async function userView(env, id) {
  const u = await env.DB.prepare(`SELECT ${USER_COLS} FROM users WHERE id=?`).bind(id).first();
  if (!u) return null;
  const s = await env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS ltv FROM orders WHERE user_id=?`).bind(id).first();
  u.orders_count = s ? s.n : 0;
  u.lifetime_value = s ? s.ltv : 0;
  return u;
}
async function createSession(env, userId) {
  const token = rand(32);
  const days = Number(env.SESSION_DAYS) > 0 ? Number(env.SESSION_DAYS) : 30;
  const exp = new Date(Date.now() + days * 864e5).toISOString();
  await env.DB.prepare('INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)').bind(await sha256(token), userId, nowIso(), exp).run();
  return token;
}
function bearer(request) {
  const h = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : '';
}
async function getAuth(request, env, required) {
  const token = bearer(request);
  if (token) {
    const row = await env.DB.prepare('SELECT user_id FROM sessions WHERE token_hash=? AND expires_at>?').bind(await sha256(token), nowIso()).first();
    if (row) return { userId: row.user_id, token };
  }
  if (required) throw new HttpError(401, 'unauthorized', 'Please log in again');
  return null;
}
function computeComplete(u) {
  return (u.full_name && u.country && u.address_line && u.city && (u.email || u.phone)) ? 1 : 0;
}

/* ---------------- MSG91 verification ---------------- */
function decodeJwtPayload(token) {
  try {
    const p = String(token).split('.')[1];
    if (!p) return null;
    const b64 = p.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(p.length / 4) * 4, '=');
    return JSON.parse(atob(b64));
  } catch (e) { return null; }
}
/* MSG91 does not document whether the verified identifier is returned, so look in the
   verify response and in the JWT payload. Returns null when it cannot be found. */
function findVerifiedIdentifier(data, accessToken) {
  const sources = [data, data && data.data, data && data.message && typeof data.message === 'object' ? data.message : null, decodeJwtPayload(accessToken)];
  const keys = ['identifier', 'mobile', 'mobile_number', 'phone', 'email', 'contact', 'user'];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const k of keys) {
      const v = src[k];
      if (typeof v === 'string' && v.length >= 5) return v;
    }
  }
  return null;
}
async function verifyWithMsg91(env, accessToken) {
  if (!env.MSG91_AUTHKEY) throw new HttpError(500, 'authkey_missing', 'MSG91_AUTHKEY secret is not configured on the server');
  let res, data = {};
  try {
    res = await fetch(env.MSG91_VERIFY_URL || VERIFY_URL_DEFAULT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authkey: env.MSG91_AUTHKEY, 'access-token': accessToken })
    });
    data = await res.json().catch(() => ({}));
  } catch (e) { throw new HttpError(502, 'msg91_unreachable', 'Could not reach MSG91'); }
  const ok = res.ok && String(data.type || '').toLowerCase() === 'success';
  if (!ok) throw new HttpError(401, 'otp_not_verified', 'OTP verification failed' + (data && data.message && typeof data.message === 'string' ? ': ' + data.message : ''));
  return data;
}

/* ---------------- handlers ---------------- */
async function authVerify(request, env) {
  const body = await readJson(request);
  const accessToken = str(body.accessToken, 4000);
  if (!accessToken) throw new HttpError(400, 'missing_token', 'accessToken is required');
  const data = await verifyWithMsg91(env, accessToken);

  const claimedRaw = str(body.identifier, 160);
  const claimed = claimedRaw.includes('@') ? normEmail(claimedRaw) : normPhone(claimedRaw);
  const found = findVerifiedIdentifier(data, accessToken);
  let identifier = claimed, bound = false;
  if (found) {
    const f = found.includes('@') ? normEmail(found) : normPhone(found);
    if (claimed && f !== claimed) throw new HttpError(400, 'identifier_mismatch', 'Verified identifier does not match');
    identifier = f; bound = true;
  }
  if (!identifier) throw new HttpError(400, 'missing_identifier', 'identifier is required');
  if (String(env.REQUIRE_BOUND_IDENTIFIER || '') === 'true' && !bound) throw new HttpError(403, 'identifier_not_bound', 'MSG91 did not return the verified identifier');
  const viaEmail = identifier.includes('@');
  if (viaEmail ? !isEmail(identifier) : identifier.length < 8 || identifier.length > 15) throw new HttpError(400, 'bad_identifier', 'Invalid phone number or email');

  const t = nowIso();
  let user = await env.DB.prepare('SELECT id FROM users WHERE login_identifier=?').bind(identifier).first();
  let isNew = false;
  if (!user) {
    isNew = true;
    const id = 'usr_' + rand(6);
    await env.DB.prepare(`INSERT INTO users(id,kind,login_identifier,login_method,identifier_verified,phone,phone_verified,email,email_verified,language,created_at,updated_at,last_login_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
      id, 'verified', identifier, viaEmail ? 'email' : 'sms', bound ? 1 : 0,
      viaEmail ? null : identifier, viaEmail ? 0 : 1, viaEmail ? identifier : null, viaEmail ? 1 : 0, 'en-IN', t, t, t).run();
    user = { id };
  } else {
    await env.DB.prepare('UPDATE users SET last_login_at=?, updated_at=? WHERE id=?').bind(t, t, user.id).run();
  }

  /* merge an in-progress guest session (and its orders) into this account */
  const guest = await getAuth(request, env, false);
  if (guest && guest.userId !== user.id) {
    const g = await env.DB.prepare("SELECT id FROM users WHERE id=? AND kind='guest'").bind(guest.userId).first();
    if (g) {
      await env.DB.batch([
        env.DB.prepare('UPDATE orders SET user_id=? WHERE user_id=?').bind(user.id, g.id),
        env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(g.id),
        env.DB.prepare('DELETE FROM users WHERE id=?').bind(g.id)
      ]);
    }
  }
  const token = await createSession(env, user.id);
  return { token, user: await userView(env, user.id), is_new: isNew, identifier_bound: bound };
}

async function authGuest(request, env) {
  const id = 'guest_' + rand(5);
  const t = nowIso();
  await env.DB.prepare(`INSERT INTO users(id,kind,login_method,full_name,country,language,created_at,updated_at,last_login_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).bind(id, 'guest', 'guest', 'Guest', 'Unknown', 'en-IN', t, t, t).run();
  const token = await createSession(env, id);
  return { token, user: await userView(env, id), is_new: true };
}

const PROFILE_TEXT = { full_name: 100, country: 60, address_line: 300, city: 80, state: 80, pincode: 12, language: 12 };
const GENDERS = ['', 'female', 'male', 'other', 'prefer_not_to_say'];
async function updateProfile(env, userId, input) {
  const cur = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(userId).first();
  if (!cur) throw new HttpError(404, 'not_found', 'User not found');
  const next = Object.assign({}, cur);
  for (const [k, max] of Object.entries(PROFILE_TEXT)) if (input[k] !== undefined) next[k] = str(input[k], max);
  if (input.email !== undefined && !cur.email_verified) {
    const e = normEmail(input.email);
    if (e && !isEmail(e)) throw new HttpError(400, 'bad_email', 'Invalid email address');
    next.email = e || null;
  }
  if (input.phone !== undefined && !cur.phone_verified) {
    const p = normPhone(input.phone);
    if (p && (p.length < 8 || p.length > 15)) throw new HttpError(400, 'bad_phone', 'Invalid phone number');
    next.phone = p || null;
  }
  if (input.date_of_birth !== undefined) {
    const d = str(input.date_of_birth, 10);
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new HttpError(400, 'bad_dob', 'Date of birth must be YYYY-MM-DD');
    next.date_of_birth = d;
  }
  if (input.gender !== undefined) { const g = str(input.gender, 20); next.gender = GENDERS.includes(g) ? g : ''; }
  if (input.marketing_opt_in !== undefined) next.marketing_opt_in = input.marketing_opt_in ? 1 : 0;
  next.profile_complete = computeComplete(next);
  await env.DB.prepare(`UPDATE users SET full_name=?,country=?,address_line=?,city=?,state=?,pincode=?,language=?,email=?,phone=?,date_of_birth=?,gender=?,marketing_opt_in=?,profile_complete=?,updated_at=? WHERE id=?`)
    .bind(next.full_name || null, next.country || null, next.address_line || null, next.city || null, next.state || null, next.pincode || null, next.language || null,
      next.email || null, next.phone || null, next.date_of_birth || null, next.gender || null, next.marketing_opt_in ? 1 : 0, next.profile_complete, nowIso(), userId).run();
  return userView(env, userId);
}

const PAYMENT_METHODS = ['COD', 'UPI', 'Card', 'NetBanking'];
async function createOrder(env, userId, body) {
  const items = Array.isArray(body.items) ? body.items.slice(0, 50) : [];
  if (!items.length) throw new HttpError(400, 'empty_order', 'Order has no items');
  const method = str(body.payment_method, 20);
  if (!PAYMENT_METHODS.includes(method)) throw new HttpError(400, 'bad_payment', 'Unsupported payment method');
  const clean = items.map(i => {
    const price = num(i.price), qty = Math.min(99, Math.max(1, parseInt(i.quantity, 10) || 1));
    return { product_id: str(i.product_id, 40), product_name: str(i.product_name, 160), category: str(i.category, 60), unit_price: price, quantity: qty, line_total: Math.round(price * qty * 100) / 100 };
  });
  const subtotal = Math.round(clean.reduce((a, i) => a + i.line_total, 0) * 100) / 100;
  const d = body.delivery || {};
  const id = 'ORD-' + Date.now().toString(36).toUpperCase().slice(-5) + rand(2).toUpperCase();
  const t = nowIso();
  const paymentStatus = method === 'COD' ? 'pending_cod' : 'paid_demo';
  const stmts = [env.DB.prepare(`INSERT INTO orders(id,user_id,created_at,status,payment_method,payment_status,currency,subtotal,discount,shipping,gst,total,coupon,gift,items_count,
      delivery_name,delivery_phone,delivery_email,delivery_address,delivery_city,delivery_state,delivery_pincode,delivery_date,source)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
    id, userId, t, 'placed', method, paymentStatus, 'INR', subtotal, num(body.discount), num(body.shipping), num(body.gst), num(body.total),
    str(body.coupon, 30) || null, body.gift ? 1 : 0, clean.reduce((a, i) => a + i.quantity, 0),
    str(d.name, 100), str(d.phone, 20), str(d.email, 120), str(d.address, 300), str(d.city, 80), str(d.state, 80), str(d.pincode, 12), str(d.date, 10), str(body.source, 30) || 'web')];
  for (const i of clean) {
    stmts.push(env.DB.prepare('INSERT INTO order_items(order_id,product_id,product_name,category,unit_price,quantity,line_total) VALUES(?,?,?,?,?,?,?)')
      .bind(id, i.product_id, i.product_name, i.category, i.unit_price, i.quantity, i.line_total));
  }
  await env.DB.batch(stmts);

  /* fill empty profile fields from the delivery details (never overwrites existing data) */
  const u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(userId).first();
  const fill = {};
  if (!u.full_name || u.full_name === 'Guest') fill.full_name = str(d.name, 100);
  if (!u.address_line) fill.address_line = str(d.address, 300);
  if (!u.city) fill.city = str(d.city, 80);
  if (!u.state) fill.state = str(d.state, 80);
  if (!u.pincode) fill.pincode = str(d.pincode, 12);
  if (!u.country || u.country === 'Unknown') fill.country = 'India';
  if (!u.email && !u.email_verified && isEmail(normEmail(d.email))) fill.email = normEmail(d.email);
  if (!u.phone && !u.phone_verified && normPhone(d.phone).length >= 8) fill.phone = normPhone(d.phone);
  const fk = Object.keys(fill).filter(k => fill[k]);
  if (fk.length) await updateProfile(env, userId, fill);
  return getOrder(env, userId, id);
}
async function getOrder(env, userId, id) {
  const o = await env.DB.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').bind(id, userId).first();
  if (!o) return null;
  const items = await env.DB.prepare('SELECT product_id,product_name,category,unit_price,quantity,line_total FROM order_items WHERE order_id=? ORDER BY id').bind(id).all();
  o.items = items.results || [];
  return o;
}
async function listOrders(env, userId) {
  const orders = (await env.DB.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 100').bind(userId).all()).results || [];
  const items = (await env.DB.prepare(`SELECT order_id,product_id,product_name,category,unit_price,quantity,line_total FROM order_items
    WHERE order_id IN (SELECT id FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 100) ORDER BY id`).bind(userId).all()).results || [];
  const by = {};
  items.forEach(i => { (by[i.order_id] = by[i.order_id] || []).push(i); });
  orders.forEach(o => { o.items = by[o.id] || []; });
  return orders;
}

/* ---------------- CSV export ---------------- */
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;   // neutralise spreadsheet formula injection
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows, cols) { return [cols.join(',')].concat(rows.map(r => cols.map(c => csvCell(r[c])).join(','))).join('\n'); }
const ORDER_COLS = ['order_id', 'created_at', 'status', 'payment_method', 'payment_status', 'currency', 'subtotal', 'discount', 'shipping', 'gst', 'total', 'coupon', 'gift', 'delivery_city', 'delivery_state', 'delivery_pincode', 'product_id', 'product_name', 'category', 'unit_price', 'quantity', 'line_total'];
function flattenOrders(orders, extra) {
  const rows = [];
  for (const o of orders) {
    const base = Object.assign({}, extra ? extra(o) : {}, { order_id: o.id, created_at: o.created_at, status: o.status, payment_method: o.payment_method, payment_status: o.payment_status, currency: o.currency, subtotal: o.subtotal, discount: o.discount, shipping: o.shipping, gst: o.gst, total: o.total, coupon: o.coupon, gift: o.gift, delivery_city: o.delivery_city, delivery_state: o.delivery_state, delivery_pincode: o.delivery_pincode });
    const items = o.items && o.items.length ? o.items : [{}];
    items.forEach(i => rows.push(Object.assign({}, base, i)));
  }
  return rows;
}
function csvResponse(text, name, cors) {
  return new Response(text, { status: 200, headers: Object.assign({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + name + '"', 'Cache-Control': 'no-store' }, cors) });
}
function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  let r = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return r === 0;
}

/* ---------------- router ---------------- */
export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (!env.DB) throw new HttpError(500, 'db_missing', 'D1 binding "DB" is not configured');
      await ensureSchema(env);

      if (path === '/' || path === '/api/health') {
        return json({ ok: true, service: 'pizzacrm-backend', msg91_authkey_configured: !!env.MSG91_AUTHKEY, admin_export_enabled: !!env.ADMIN_KEY, time: nowIso() }, 200, cors);
      }
      if (path === '/api/auth/verify' && request.method === 'POST') return json(await authVerify(request, env), 200, cors);
      if (path === '/api/auth/guest' && request.method === 'POST') return json(await authGuest(request, env), 200, cors);
      if (path === '/api/auth/logout' && request.method === 'POST') {
        const a = await getAuth(request, env, false);
        if (a) await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256(a.token)).run();
        return json({ ok: true }, 200, cors);
      }
      if (path === '/api/me') {
        const a = await getAuth(request, env, true);
        if (request.method === 'GET') return json({ user: await userView(env, a.userId) }, 200, cors);
        if (request.method === 'PUT') return json({ user: await updateProfile(env, a.userId, await readJson(request)) }, 200, cors);
      }
      if (path === '/api/orders') {
        const a = await getAuth(request, env, true);
        if (request.method === 'POST') return json({ order: await createOrder(env, a.userId, await readJson(request)), user: await userView(env, a.userId) }, 201, cors);
        if (request.method === 'GET') return json({ orders: await listOrders(env, a.userId) }, 200, cors);
      }
      if (path === '/api/orders/export' && request.method === 'GET') {
        const a = await getAuth(request, env, true);
        const orders = await listOrders(env, a.userId);
        if (url.searchParams.get('format') === 'json') return json({ orders }, 200, cors);
        return csvResponse(toCsv(flattenOrders(orders), ORDER_COLS), 'my-orders.csv', cors);
      }
      if (path === '/api/admin/export' && request.method === 'GET') {
        if (!env.ADMIN_KEY) throw new HttpError(404, 'not_found', 'Not found');
        if (!safeEqual(request.headers.get('X-Admin-Key'), env.ADMIN_KEY)) throw new HttpError(401, 'unauthorized', 'Bad admin key');
        const users = (await env.DB.prepare(`SELECT ${USER_COLS} FROM users ORDER BY created_at`).all()).results || [];
        const orders = (await env.DB.prepare('SELECT * FROM orders ORDER BY created_at').all()).results || [];
        const items = (await env.DB.prepare('SELECT order_id,product_id,product_name,category,unit_price,quantity,line_total FROM order_items ORDER BY id').all()).results || [];
        const by = {}; items.forEach(i => { (by[i.order_id] = by[i.order_id] || []).push(i); });
        orders.forEach(o => { o.items = by[o.id] || []; });
        if (url.searchParams.get('format') === 'json') return json({ users, orders }, 200, cors);
        const um = {}; users.forEach(u => { um[u.id] = u; });
        const cols = ['user_id', 'user_kind', 'login_method', 'full_name', 'email', 'phone', 'country'].concat(ORDER_COLS);
        const rows = flattenOrders(orders, o => { const u = um[o.user_id] || {}; return { user_id: o.user_id, user_kind: u.kind, login_method: u.login_method, full_name: u.full_name, email: u.email, phone: u.phone, country: u.country }; });
        return csvResponse(toCsv(rows, cols), 'all-orders.csv', cors);
      }
      throw new HttpError(404, 'not_found', 'Not found');
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status, cors);
      console.error('Unhandled error', e && e.stack || e);
      return json({ error: 'server_error', message: 'Something went wrong' }, 500, cors);
    }
  }
};
