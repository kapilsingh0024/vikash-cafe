// Zaika Restaurant Software - hardened backend. Node 22.13+ with optional qrcode package.
// Load .env when dotenv is installed; keep the core server bootable for dependency-free smoke tests.
try { await import('dotenv/config'); } catch (e) { if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e; }
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createDatabase } from './database.js';
import { fileURLToPath } from 'node:url';
let QRCode; try { QRCode = (await import('qrcode')).default; } catch { QRCode = null; }

const __dir = path.dirname(fileURLToPath(import.meta.url));
const E = process.env;
const uploadDir = path.resolve(E.UPLOAD_DIR || path.join(__dir, 'public', 'uploads'));
if (!E.DATABASE_URL) {
  fs.mkdirSync(uploadDir, { recursive:true, mode:0o700 });
  for (const name of ['restaurant-background.png','restaurant-logo.png','staff-background.png']) { const bundled=path.join(__dir,'public','uploads',name), target=path.join(uploadDir,name); if(!fs.existsSync(target)&&fs.existsSync(bundled)) fs.copyFileSync(bundled,target); }
}
const POSTGRES = !!E.DATABASE_URL;
const HOST = E.HOST || (POSTGRES ? '0.0.0.0' : '127.0.0.1');
const PORT = +E.PORT || 3000;
// Secret admin entry path is defense-in-depth only; authentication remains mandatory.
if (POSTGRES && (!E.ADMIN_PATH_TOKEN || !E.ADMIN_PASSWORD || !E.APP_SECRET_KEY)) {
  throw new Error('PostgreSQL mode requires ADMIN_PATH_TOKEN, ADMIN_PASSWORD, and APP_SECRET_KEY environment variables');
}
const ADMIN_PATH_TOKEN = (E.ADMIN_PATH_TOKEN || crypto.randomBytes(24).toString('base64url')).trim();
if (!/^[A-Za-z0-9_-]{32,128}$/.test(ADMIN_PATH_TOKEN)) throw new Error('ADMIN_PATH_TOKEN must be 32-128 URL-safe random characters');
const ADMIN_PATH = `/admin/${ADMIN_PATH_TOKEN}`;
const TLS = !!(E.TLS_KEY && E.TLS_CERT);
const SECURE = TLS || E.COOKIE_SECURE === '1' || POSTGRES;
const TRUST_PROXY = E.TRUST_PROXY === '1';
const COOKIE = SECURE ? '__Host-zs' : 'zs';
const IDLE = 8 * 3600e3, ABS = 12 * 3600e3;

// ---------- database (private dir, owner-only permissions) ----------
const dataDir = path.dirname(path.resolve(E.DB_PATH || path.join(__dir, 'data', 'zaika.db')));
const dbFile = path.resolve(E.DB_PATH || path.join(__dir, 'data', 'zaika.db'));
if (!POSTGRES) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const db = await createDatabase({ databaseUrl:E.DATABASE_URL, dbFile, ssl:E.PGSSL !== '0' });
const settingsContext = new AsyncLocalStorage();
await db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN('admin','staff')), role_key TEXT NOT NULL DEFAULT 'waiter', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created BIGINT, expires BIGINT, last_seen BIGINT);
CREATE TABLE IF NOT EXISTS push_tokens(id INTEGER PRIMARY KEY, fcm_token TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at TEXT DEFAULT CURRENT_TIMESTAMP, user TEXT, action TEXT, detail TEXT, ip TEXT);
CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT UNIQUE, email TEXT, notes TEXT DEFAULT '', visits INTEGER DEFAULT 0, total_spent REAL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS ix_c_name ON customers(lower(name));
CREATE INDEX IF NOT EXISTS ix_c_spent ON customers(total_spent);
CREATE INDEX IF NOT EXISTS ix_c_created ON customers(created_at);
CREATE TABLE IF NOT EXISTS tables_(id INTEGER PRIMARY KEY, label TEXT UNIQUE, token TEXT NOT NULL, session_open INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS menu(id INTEGER PRIMARY KEY, name TEXT, category TEXT, price REAL, allergens TEXT DEFAULT '', spice INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, table_id INTEGER, customer_id INTEGER, customer_name TEXT DEFAULT '', token TEXT, status TEXT DEFAULT 'new', pay_method TEXT, total REAL DEFAULT 0, void_reason TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS ix_o_status ON orders(status);
CREATE INDEX IF NOT EXISTS ix_o_cust ON orders(customer_id);
CREATE TABLE IF NOT EXISTS order_items(id INTEGER PRIMARY KEY, order_id INTEGER, item_id INTEGER, name TEXT, price REAL, qty INTEGER);
CREATE INDEX IF NOT EXISTS ix_oi_order ON order_items(order_id);
CREATE TABLE IF NOT EXISTS calls(id INTEGER PRIMARY KEY, table_id INTEGER, kind TEXT, resolved INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, order_id INTEGER, method TEXT, amount REAL, tip REAL DEFAULT 0, confirmed_by TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS reviews(id INTEGER PRIMARY KEY, order_id INTEGER UNIQUE, rating INTEGER, comment TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS consents(id INTEGER PRIMARY KEY, customer_id INTEGER, phone TEXT, purpose TEXT NOT NULL, granted INTEGER NOT NULL, notice_version TEXT NOT NULL, ip TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS ix_consent_phone ON consents(phone,purpose,id);
CREATE TABLE IF NOT EXISTS inventory(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, unit TEXT NOT NULL, quantity REAL NOT NULL DEFAULT 0, reorder_level REAL NOT NULL DEFAULT 0, cost_per_unit REAL NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS recipes(id INTEGER PRIMARY KEY, menu_id INTEGER NOT NULL REFERENCES menu(id) ON DELETE CASCADE, inventory_id INTEGER NOT NULL REFERENCES inventory(id), quantity REAL NOT NULL, UNIQUE(menu_id,inventory_id));
CREATE TABLE IF NOT EXISTS stock_moves(id INTEGER PRIMARY KEY, inventory_id INTEGER NOT NULL REFERENCES inventory(id), change_qty REAL NOT NULL, reason TEXT NOT NULL, reference TEXT, user TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS refunds(id INTEGER PRIMARY KEY, payment_id INTEGER NOT NULL REFERENCES payments(id), amount REAL NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'requested', created_by TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS invoices(id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id), invoice_no TEXT NOT NULL UNIQUE, subtotal REAL NOT NULL, cgst REAL NOT NULL, sgst REAL NOT NULL, igst REAL NOT NULL, total REAL NOT NULL, gstin TEXT, snapshot TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS credit_notes(id INTEGER PRIMARY KEY, refund_id INTEGER NOT NULL UNIQUE REFERENCES refunds(id), credit_note_no TEXT NOT NULL UNIQUE, amount REAL NOT NULL, cgst REAL NOT NULL DEFAULT 0, sgst REAL NOT NULL DEFAULT 0, igst REAL NOT NULL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS payment_links(id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), provider TEXT NOT NULL, provider_id TEXT UNIQUE, short_url TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'created', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS expenses(id INTEGER PRIMARY KEY, category TEXT NOT NULL, description TEXT NOT NULL, amount REAL NOT NULL, expense_date TEXT NOT NULL DEFAULT (date('now','+5 hours','+30 minutes')), created_by TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS loyalty_ledger(id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), order_id INTEGER, points INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS loyalty_rewards(id INTEGER PRIMARY KEY, name TEXT NOT NULL, points_cost INTEGER NOT NULL, discount REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS loyalty_redemption_requests(id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), order_id INTEGER NOT NULL REFERENCES orders(id), points INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','approved','rejected')), discount REAL NOT NULL DEFAULT 0, requested_at TEXT DEFAULT CURRENT_TIMESTAMP, decided_at TEXT, decided_by TEXT, UNIQUE(order_id));
`);
await db.exec('CREATE TABLE IF NOT EXISTS assets(name TEXT PRIMARY KEY,mime TEXT NOT NULL,body BYTEA NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
const tx = fn => db.transaction(fn);
let firebaseMessaging = null;
const fcmCredentials = {
  projectId: E.FCM_PROJECT_ID,
  clientEmail: E.FCM_CLIENT_EMAIL,
  privateKey: E.FCM_PRIVATE_KEY?.replace(/\\n/g, '\n')
};
if (Object.values(fcmCredentials).some(Boolean)) {
  if (!Object.values(fcmCredentials).every(Boolean)) {
    throw new Error('FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY must all be configured');
  }
  const [{ cert, initializeApp }, { getMessaging }] = await Promise.all([
    import('firebase-admin/app'),
    import('firebase-admin/messaging')
  ]);
  const app = initializeApp({ credential: cert(fcmCredentials) }, 'zaika-staff-push');
  firebaseMessaging = getMessaging(app);
}
// Owner-managed integration secrets are encrypted at rest with AES-256-GCM.
// The private key is generated once in the protected data directory (0600).
const secretKeyFile = path.join(dataDir, '.zaika-secrets.key');
let secretKey;
if (POSTGRES) {
  if (Buffer.byteLength(E.APP_SECRET_KEY, 'utf8') < 32) throw new Error('APP_SECRET_KEY must contain at least 32 bytes of random data');
  secretKey = crypto.createHash('sha256').update(E.APP_SECRET_KEY, 'utf8').digest();
} else try { secretKey = fs.readFileSync(secretKeyFile); } catch {
  secretKey = crypto.randomBytes(32);
  const fd = fs.openSync(secretKeyFile, 'wx', 0o600);
  try { fs.writeFileSync(fd, secretKey); } finally { fs.closeSync(fd); }
}
if (secretKey.length !== 32) throw new Error('Invalid local secrets encryption key');
if (!POSTGRES) try { fs.chmodSync(secretKeyFile, 0o600); } catch {}
const encryptSecret = value => {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', secretKey, iv);
  const data = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return 'enc:v1:' + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
};
const decryptSecret = value => {
  if (!String(value).startsWith('enc:v1:')) throw new Error('Stored secret format is unsupported');
  const raw = Buffer.from(String(value).slice(7), 'base64');
  const iv = raw.subarray(0,12), tag = raw.subarray(12,28), data = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey, iv); decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
};
const secretGet = async key => {
  const value = await setting('secret:'+key);
  if (value) { try { return decryptSecret(value); } catch { return ''; } }
  return E[key] || '';
};
const secretSet = async (key, value) => await setSetting('secret:'+key, encryptSecret(value));
const credentialSections = {
  payment: { title:'Payment gateway', fields:{RAZORPAY_KEY_ID:120,RAZORPAY_KEY_SECRET:240,RAZORPAY_WEBHOOK_SECRET:240} },
  email: { title:'Email / SMTP', fields:{SMTP_HOST:200,SMTP_PORT:8,SMTP_USER:160,SMTP_PASSWORD:240,SMTP_FROM:160} },
  messaging: { title:'SMS / WhatsApp', fields:{SMS_PROVIDER:60,SMS_API_KEY:240,SMS_SENDER_ID:40,WHATSAPP_TOKEN:400,WHATSAPP_PHONE_NUMBER_ID:80} },
  domain: { title:'Domain & callbacks', fields:{PUBLIC_URL:240} }
};
// Backward-compatible schema upgrades for existing databases.
const ensureColumn = (table, name, def) => db.ensureColumn(table,name,def);
await ensureColumn('users', 'role_key', "TEXT NOT NULL DEFAULT 'waiter'");
await ensureColumn('users', 'can_redeem_loyalty', 'INTEGER NOT NULL DEFAULT 0');
// Map legacy roles once; role_key is the authoritative fine-grained role.
await db.prepare("UPDATE users SET role_key=CASE role WHEN 'admin' THEN 'owner' ELSE 'waiter' END WHERE role_key IS NULL OR role_key='' OR role_key='waiter' AND role='admin'").run();
await ensureColumn('tables_', 'session_open', 'INTEGER NOT NULL DEFAULT 1');
await ensureColumn('orders', 'customer_name', "TEXT DEFAULT ''");
await ensureColumn('orders', 'timer_expires_at', 'TEXT');
await ensureColumn('orders', 'void_reason', "TEXT DEFAULT ''");
await ensureColumn('orders', 'picked_by', "TEXT DEFAULT ''");
await ensureColumn('orders', 'picked_at', 'TEXT');
await ensureColumn('orders', 'served_at', 'TEXT');
await ensureColumn('orders', 'history_archived', 'INTEGER NOT NULL DEFAULT 0');
await ensureColumn('menu', 'gst_rate', 'REAL NOT NULL DEFAULT 5');
await ensureColumn('menu', 'hsn_code', "TEXT NOT NULL DEFAULT ''");
await ensureColumn('menu', 'food_type', "TEXT NOT NULL DEFAULT 'veg'");
await ensureColumn('orders', 'discount', 'REAL NOT NULL DEFAULT 0');
await ensureColumn('orders', 'stock_deducted', 'INTEGER NOT NULL DEFAULT 0');
await ensureColumn('customers', 'loyalty_points', 'INTEGER NOT NULL DEFAULT 0');
await ensureColumn('orders', 'loyalty_earned', 'INTEGER NOT NULL DEFAULT 0');
await ensureColumn('orders', 'loyalty_redeemed', 'INTEGER NOT NULL DEFAULT 0');
await ensureColumn('orders', 'loyalty_discount', 'REAL NOT NULL DEFAULT 0');
await ensureColumn('payments', 'provider_payment_id', 'TEXT');
await ensureColumn('order_items', 'gst_rate', 'REAL NOT NULL DEFAULT 5');
await ensureColumn('order_items', 'hsn_code', "TEXT NOT NULL DEFAULT ''");

// ---------- crypto / validation helpers ----------
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const rnd = (n = 32) => crypto.randomBytes(n).toString('base64url');
const hashPw = pw => { const salt = crypto.randomBytes(16); return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
const checkPw = (pw, stored) => { const [s, h] = stored.split(':'); return crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64), Buffer.from(h, 'hex')); };
const DUMMY = hashPw('dummy-password-for-timing');
const safeEq = (a, b) => { a = Buffer.from(String(a ?? '')); b = Buffer.from(String(b ?? '')); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const err = (code, msg) => Object.assign(new Error(msg), { code });
const bad = m => err(400, m);
const str = (v, max, req) => { if (v == null || v === '') { if (req) throw bad('Missing field'); return null; } if (typeof v !== 'string' || v.length > max) throw bad('Invalid field'); return v.replace(/[\u0000-\u001f\u007f]/g, '').trim(); };
const phoneOf = v => { const s = str(v, 24); if (!s) return null; let d = s.replace(/[\s().-]/g, ''); if (!/^\+?\d{7,15}$/.test(d)) throw bad('Invalid phone number'); if (d.startsWith('+91')) d = d.slice(3); else if (d.startsWith('0091')) d = d.slice(4); else if (d.startsWith('0') && d.length === 11) d = d.slice(1); if (d.length === 10 && /^[6-9]\d{9}$/.test(d)) return '+91' + d; return d.startsWith('+') ? d : '+' + d; };
const emailOf = v => { const s = str(v, 120); if (s && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) throw bad('Invalid email'); return s; };
// Normalize legacy Indian phone formats and merge duplicate customer records safely.
{ const groups = new Map(); for (const c of await db.prepare('SELECT id,phone FROM customers WHERE phone IS NOT NULL').all()) { try { const normalized = phoneOf(c.phone); if (normalized) { const a = groups.get(normalized) || []; a.push(c.id); groups.set(normalized,a); } } catch {} }
  for (const [phone, ids] of groups) { const keep = Math.min(...ids), drop = ids.filter(id => id !== keep); await tx(async () => { if (drop.length) { const marks = drop.map(() => '?').join(','); await db.prepare(`UPDATE orders SET customer_id=? WHERE customer_id IN (${marks})`).run(keep,...drop); await db.prepare(`UPDATE customers SET visits=visits+(SELECT COALESCE(SUM(visits),0) FROM customers WHERE id IN (${marks})), total_spent=total_spent+(SELECT COALESCE(SUM(total_spent),0) FROM customers WHERE id IN (${marks})) WHERE id=?`).run(...drop,keep); await db.prepare(`DELETE FROM customers WHERE id IN (${marks})`).run(...drop); } await db.prepare('UPDATE customers SET phone=? WHERE id=?').run(phone,keep); }); } }
const int = (v, min, max) => { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw bad('Invalid number'); return n; };
const oneOf = (v, list) => { if (!list.includes(v)) throw bad('Invalid option'); return v; };
const strongPw = p => { if (typeof p !== 'string' || p.length < 12 || p.length > 200) throw bad('Password must be 12-200 characters'); return p; };
const audit = async (user, action, detail, ip) => db.prepare('INSERT INTO audit(user,action,detail,ip) VALUES(?,?,?,?)').run(user || '-', action, String(detail ?? '').slice(0, 300), ip || '');
const setting = async (k, fallback='') => {
  const context = settingsContext.getStore();
  if (context) {
    if (!context.loaded) {
      context.values = new Map((await db.prepare('SELECT key,value FROM settings').all()).map(row => [row.key,row.value]));
      context.loaded = true;
    }
    return context.values.get(k) ?? fallback;
  }
  return (await db.prepare('SELECT value FROM settings WHERE key=?').get(k))?.value ?? fallback;
};
const setSetting = async (k,v) => {
  const value=String(v), result=await db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,value);
  const context=settingsContext.getStore(); if(context?.loaded) context.values.set(k,value);
  return result;
};
const storeImage = async (name,mime,ext,raw) => {
  if (POSTGRES) {
    await db.prepare('INSERT INTO assets(name,mime,body,updated_at) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET mime=excluded.mime,body=excluded.body,updated_at=excluded.updated_at').run(name,mime,raw,new Date().toISOString());
  } else {
    fs.mkdirSync(uploadDir,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(uploadDir,`${name}.${ext}`),raw,{mode:0o600});
    for (const other of ['jpg','png','webp']) if (other !== ext) try { fs.unlinkSync(path.join(uploadDir,`${name}.${other}`)); } catch {}
  }
};
const money = n => Math.round((Number(n)||0)*100)/100;
const nonneg = (v,label='value',max=1e9) => { const n=Number(v??0); if(!Number.isFinite(n)||n<0||n>max) throw bad('Invalid '+label); return money(n); };
const gstRateOf = v => { const n=Number(v??5); if(![0,5,12,18,28].includes(n)) throw bad('GST rate must be 0, 5, 12, 18 or 28'); return n; };
const sendHttpsJson = (url, method, headers, payload) => new Promise((resolve,reject)=>{ const u=new URL(url); const body=payload?JSON.stringify(payload):''; const req=https.request({hostname:u.hostname,path:u.pathname+u.search,method,headers:{...headers,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},res=>{let raw='';res.setEncoding('utf8');res.on('data',c=>raw+=c);res.on('end',()=>{let data={};try{data=JSON.parse(raw)}catch{} if(res.statusCode<200||res.statusCode>=300)return reject(new Error(data.error?.description||data.error||`Gateway HTTP ${res.statusCode}`));resolve(data);});});req.on('error',reject);req.setTimeout(15000,()=>req.destroy(new Error('Gateway timeout')));if(body)req.write(body);req.end();});

// ---------- rate limiting (in-memory sliding window) ----------
const hits = new Map();
const recent = (k, win) => { const now = Date.now(); const a = (hits.get(k) || []).filter(t => now - t < win); hits.set(k, a); return a; };
const limited = (k, max, win) => { const a = recent(k, win); if (a.length >= max) return true; a.push(Date.now()); return false; };
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.length || now - a[a.length - 1] > 900e3) hits.delete(k); }, 60e3).unref();
const clientIp = req => { if (TRUST_PROXY) { const x = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim(); if (x) return x; } return req.socket.remoteAddress || ''; };

// ---------- bootstrap: first admin + tables + menu ----------
if (!(await db.prepare('SELECT COUNT(*) n FROM users').get()).n) {
  const pw = E.ADMIN_PASSWORD ? strongPw(E.ADMIN_PASSWORD) : rnd(12);
  await db.prepare('INSERT INTO users(username,pass_hash,role,role_key) VALUES(?,?,?,?)').run('admin', hashPw(pw), 'admin', 'owner');
  console.log(E.ADMIN_PASSWORD
    ? `\n=== FIRST RUN: admin account created ===\n username: admin\n password: supplied via environment\n${POSTGRES ? ' admin entry path supplied via environment' : ` admin entry path: ${ADMIN_PATH}`}\n`
    : `\n=== FIRST RUN: admin account created ===\n username: admin\n password: ${pw}\n Admin entry path: ${ADMIN_PATH}\n (shown once - save it securely; change the password after login)\n`);
}
if (!(await db.prepare('SELECT COUNT(*) n FROM menu').get()).n) await tx(async () => {
  const m = db.prepare('INSERT INTO menu(name,category,price,allergens,spice) VALUES(?,?,?,?,?)');
  for (const r of [['Paneer Makhani','Mains',320,'Dairy,Nuts',2],['Dal Makhani','Mains',280,'Dairy',1],['Veg Biryani','Mains',300,'',2],['Garlic Naan','Breads',70,'Gluten,Dairy',0],
   ['Butter Roti','Breads',40,'Gluten,Dairy',0],['Paneer Tikka','Starters',260,'Dairy',2],['Hara Bhara Kebab','Starters',220,'',1],['Mango Lassi','Drinks',130,'Dairy',0],
   ['Masala Chai','Drinks',60,'Dairy',0],['Gulab Jamun','Desserts',90,'Dairy,Gluten',0]]) await m.run(...r);
  const t = db.prepare('INSERT INTO tables_(label,token) VALUES(?,?)'); for (let i = 1; i <= 10; i++) await t.run('T' + i, rnd(16));
});
if (E.SEED && !(await db.prepare('SELECT COUNT(*) n FROM customers').get()).n) {
  const F = ['Aarav','Priya','Rohan','Sneha','Vikram','Ananya','Karan','Isha','Rahul','Neha','Aman','Riya','Arjun','Pooja','Dev','Kavya','Manish','Simran','Yash','Meera'];
  const L = ['Sharma','Verma','Gupta','Singh','Kumar','Jain','Mehta','Patel','Reddy','Nair','Khan','Bansal','Malhotra','Chopra','Joshi'];
  await tx(async () => { const s = db.prepare(`INSERT INTO customers(name,phone,email,visits,total_spent,created_at) VALUES(?,?,?,?,?,datetime('now',?))`);
    for (let i = 0; i < 10000; i++) { const n = F[i % 20] + ' ' + L[(i * 7) % 15]; const v = 1 + (i * 13) % 30;
      await s.run(n, String(9000000000 + i * 37), `${n.toLowerCase().replace(' ', '.')}${i}@example.com`, v, v * (250 + (i * 17) % 900), `-${(i * 3) % 700} days`); } });
  console.log('Seeded 10,000 demo customers');
}
if (POSTGRES) await db.finishStartup();

// ---------- sessions ----------
async function sessionUser(req) {
  const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='));
  if (!c) return null;
  const th = sha(c.slice(COOKIE.length + 1));
  const r = await db.prepare('SELECT s.expires,s.last_seen,u.id,u.username,u.role_key AS role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?').get(th);
  if (!r) return null;
  const now = Date.now();
  if (r.expires < now || now - r.last_seen > IDLE) { await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(th); return null; }
  if (now - r.last_seen > 60e3) await db.prepare('UPDATE sessions SET last_seen=? WHERE token_hash=?').run(now, th);
  const u = await db.prepare('SELECT can_redeem_loyalty FROM users WHERE id=?').get(r.id);
  return { id: r.id, username: r.username, role: r.role, can_redeem_loyalty: !!u?.can_redeem_loyalty, th };
}
const setCookie = (res, tok, maxAge) => res.setHeader('Set-Cookie', `${COOKIE}=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${SECURE ? '; Secure' : ''}`);

// ---------- routes ----------
const routes = [];
const R = (method, p, access, handler, opts = {}) => routes.push({ method, re: new RegExp('^' + p + '$'), access, handler, opts });
const ROLE_ACCESS = {
  authenticated: ['owner','manager','waiter','kitchen'], owner: ['owner'], manager: ['owner','manager'],
  floor: ['owner','manager','waiter'], orders: ['owner','manager','waiter','kitchen'],
  kitchen: ['owner','manager','kitchen'], waiter: ['owner','manager','waiter']
};
async function sendStaffPush(event, title, body, roles, data = {}) {
  if (!firebaseMessaging) return;
  try {
    const roleMarks = roles.map(() => '?').join(',');
    const rows = await db.prepare(
      `SELECT p.id,p.fcm_token FROM push_tokens p JOIN users u ON u.id=p.user_id WHERE u.role_key IN (${roleMarks})`
    ).all(...roles);
    for (let start = 0; start < rows.length; start += 500) {
      const batch = rows.slice(start, start + 500);
      const response = await firebaseMessaging.sendEachForMulticast({
        tokens: batch.map(row => row.fcm_token),
        notification: { title, body },
        data: Object.fromEntries(Object.entries({ event, ...data }).map(([key, value]) => [key, String(value)])),
        android: {
          priority: 'high',
          notification: { channelId: 'zaika_alerts', sound: 'default' }
        }
      });
      for (let index = 0; index < response.responses.length; index++) {
        const result = response.responses[index];
        if (result.success) continue;
        const code = result.error?.code || 'unknown';
        if (['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(code)) {
          await db.prepare('DELETE FROM push_tokens WHERE id=?').run(batch[index].id);
        } else {
          console.error('FCM notification delivery failed:', code);
        }
      }
    }
  } catch (error) {
    console.error('FCM notification delivery failed:', error);
  }
}
const orderItems = async id => await db.prepare('SELECT name,price,qty,gst_rate,hsn_code FROM order_items WHERE order_id=?').all(id);
const csvEsc = v => { v = String(v ?? ''); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
function parseCSV(t) { const rows = []; let r = [], f = '', q = false;
  for (let i = 0; i < t.length; i++) { const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ',') { r.push(f); f = ''; } else if (c === '\n') { r.push(f); rows.push(r); r = []; f = ''; } else if (c !== '\r') f += c; }
  if (f || r.length) { r.push(f); rows.push(r); } return rows; }

// auth
R('POST', '/api/login', 'public', async ({ b, ip, res }) => {
  const u = str(b.username, 40, true).toLowerCase(), pw = typeof b.password === 'string' && b.password.length <= 200 ? b.password : '';
  const kU = 'lf:' + ip + ':' + u, kI = 'lf:' + ip;
  if (recent(kU, 900e3).length >= 5 || recent(kI, 900e3).length >= 20) throw err(429, 'Too many failed attempts. Try again in 15 minutes.');
  const row = await db.prepare('SELECT * FROM users WHERE username=?').get(u);
  const ok = checkPw(pw, row ? row.pass_hash : DUMMY) && row;   // always hashes -> no user enumeration by timing
  if (!ok) { recent(kU, 900e3).push(Date.now()); recent(kI, 900e3).push(Date.now()); await audit(u, 'login_failed', '', ip); throw err(401, 'Invalid username or password'); }
  hits.delete(kU);
  const tok = rnd(32), now = Date.now();
  await db.prepare('INSERT INTO sessions(token_hash,user_id,created,expires,last_seen) VALUES(?,?,?,?,?)').run(sha(tok), row.id, now, now + ABS, now);
  setCookie(res, tok, ABS / 1000); await audit(u, 'login', '', ip);
  const permissions = await db.prepare('SELECT can_redeem_loyalty FROM users WHERE id=?').get(row.id);
  return { username: row.username, role: row.role_key, staff_theme:await setting('staff_theme','amber'), can_redeem_loyalty: !!permissions?.can_redeem_loyalty };
});
R('POST', '/api/logout', 'authenticated', async ({ user, res, ip }) => { await db.prepare('DELETE FROM push_tokens WHERE session_hash=?').run(user.th); await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(user.th); setCookie(res, '', 0); await audit(user.username, 'logout', '', ip); return { ok: true }; });
R('POST', '/api/push/register', 'authenticated', async ({ b, user }) => {
  const token = str(b.token, 4096, true);
  if (token.length < 20) throw bad('Invalid FCM token');
  await db.prepare(`INSERT INTO push_tokens(fcm_token,user_id,session_hash,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(fcm_token) DO UPDATE SET user_id=excluded.user_id,session_hash=excluded.session_hash,updated_at=CURRENT_TIMESTAMP`)
    .run(token, user.id, user.th);
  return { ok: true };
});
R('POST', '/api/push/unregister', 'authenticated', async ({ b, user }) => {
  const token = str(b.token, 4096, true);
  if (token.length < 20) throw bad('Invalid FCM token');
  await db.prepare('DELETE FROM push_tokens WHERE fcm_token=? AND session_hash=?').run(token, user.th);
  return { ok: true };
});
R('GET', '/api/me', 'authenticated', async ({ user }) => ({ username: user.username, role: user.role, kitchen_enabled: await setting('kitchen_enabled','1') === '1', inventory_enabled: await setting('inventory_enabled','1') === '1', staff_background_image: await setting('staff_background_visible','1') === '1' ? await setting('staff_background_image','') : '', staff_background_visibility:Number(await setting('staff_background_visibility','70')), staff_theme:await setting('staff_theme','amber'), can_redeem_loyalty: !!user.can_redeem_loyalty }));
R('POST', '/api/me/password', 'authenticated', async ({ b, user, ip, res }) => {
  const row = await db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
  if (typeof b.old !== 'string' || !checkPw(b.old, row.pass_hash)) throw err(403, 'Current password is wrong');
  strongPw(b.new); if (b.new === b.old) throw bad('New password must differ');
  const tok = rnd(32), now = Date.now();
  await tx(async () => {
    await db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(hashPw(b.new), user.id);
    await db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
    await db.prepare('INSERT INTO sessions(token_hash,user_id,created,expires,last_seen) VALUES(?,?,?,?,?)').run(sha(tok), user.id, now, now + ABS, now);
    await audit(user.username, 'password_changed', '', ip);
  });
  setCookie(res, tok, ABS / 1000);
  return { ok: true };
});

// admin: users, audit, QR links
R('GET', '/api/users', 'owner', async () => await db.prepare('SELECT id,username,role_key AS role,can_redeem_loyalty,created_at FROM users ORDER BY id').all());
R('PATCH', '/api/users/(\\d+)/loyalty-permission', 'owner', async ({m,b,user,ip}) => { const enabled=int(b.enabled,0,1); const target=await db.prepare('SELECT role_key FROM users WHERE id=?').get(+m[1]); if(!target) throw err(404,'Staff user not found'); if(target.role_key==='owner') throw bad('Owner permissions are managed separately'); await db.prepare('UPDATE users SET can_redeem_loyalty=? WHERE id=?').run(enabled,+m[1]); await audit(user.username,'loyalty_approval_permission',`${m[1]}:${enabled}`,ip); return {ok:true}; });
R('POST', '/api/users', 'owner', async ({ b, user, ip }) => {
  const u = str(b.username, 40, true).toLowerCase(); if (!/^[a-z0-9._-]{3,40}$/.test(u)) throw bad('Username: 3-40 letters/digits/._-');
  const role = oneOf(b.role, ['owner','manager','waiter','kitchen']);
  if (role === 'owner' && user.role !== 'owner') throw err(403, 'Only an owner can create another owner');
  await db.prepare('INSERT INTO users(username,pass_hash,role,role_key) VALUES(?,?,?,?)').run(u, hashPw(strongPw(b.password)), role === 'owner' ? 'admin' : 'staff', role);
  await audit(user.username, 'user_created', u + ':' + role, ip); return { ok: true };
});
R('DELETE', '/api/users/(\\d+)', 'owner', async ({ m, user, ip }) => { if (+m[1] === user.id) throw bad('You cannot delete yourself'); await db.prepare('DELETE FROM users WHERE id=?').run(+m[1]); await audit(user.username, 'user_deleted', m[1], ip); return { ok: true }; });
R('GET', '/api/audit', 'owner', async () => await db.prepare('SELECT at,user,action,detail,ip FROM audit ORDER BY id DESC LIMIT 100').all());
R('GET', '/api/tables/links', 'owner', async () => {
  const restaurant_name=await setting('restaurant_name','Zaika Restaurant');
  return (await db.prepare('SELECT id,label,token,session_open FROM tables_ ORDER BY id').all()).map(t => ({ id:t.id,label:t.label,session_open:t.session_open,path:`/menu.html?table=${t.id}#k=${encodeURIComponent(t.token)}`,restaurant_name }));
});
R('GET', '/api/tables/(\\d+)/qr', 'owner', async ({m,req}) => { const t=await db.prepare('SELECT id,label,token FROM tables_ WHERE id=?').get(+m[1]); if(!t) throw err(404,'Table not found'); const origin=await secretGet('PUBLIC_URL')||`${req.headers['x-forwarded-proto']||'https'}://${req.headers.host}`; const link=`${origin}/menu.html?table=${t.id}#k=${encodeURIComponent(t.token)}`; if(!QRCode) throw err(503,'QR generator dependency missing. Run npm install.'); const dataUrl=await QRCode.toDataURL(link,{errorCorrectionLevel:'H',margin:2,width:640,color:{dark:'#17120f',light:'#ffffff'}}); return {dataUrl,link,table:t.label,restaurant_name:await setting('restaurant_name','Zaika Restaurant')}; });
R('POST', '/api/tables/(\\d+)/rotate', 'owner', async ({ m, user, ip }) => { await db.prepare('UPDATE tables_ SET token=? WHERE id=?').run(rnd(16), +m[1]); await audit(user.username, 'qr_rotated', m[1], ip); return { ok: true }; });
R('POST', '/api/tables', 'owner', async ({ b, user, ip }) => { const label = str(b.label, 30, true); const r = await db.prepare('INSERT INTO tables_(label,token,session_open) VALUES(?,?,0)').run(label, rnd(16)); await audit(user.username, 'table_added', label, ip); return { id: Number(r.lastInsertRowid) }; });
R('PATCH', '/api/tables/(\\d+)/session', 'owner', async ({ m, b, user, ip }) => { const v = int(b.open,0,1); await db.prepare('UPDATE tables_ SET session_open=? WHERE id=?').run(v,+m[1]); await audit(user.username, v ? 'table_opened' : 'table_closed', m[1], ip); return {ok:true}; });

// customers (10k+): server-side search / sort / pagination
R('GET', '/api/customers', 'manager', async ({ q }) => {
  const page = Math.min(100000, Math.max(1, Math.trunc(+q.get('page')) || 1)), limit = Math.min(100, Math.max(1, Math.trunc(+q.get('limit')) || 50));
  const order = { name: 'lower(name)', spent: 'total_spent DESC', visits: 'visits DESC', recent: 'created_at DESC' }[q.get('sort')] || 'id DESC';
  const s = (q.get('q') || '').trim().slice(0, 60).replace(/[\\%_]/g, '\\$&');
  const where = s ? `WHERE name LIKE ?1 ESCAPE '\\' OR phone LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\'` : '';
  const args = s ? [`%${s}%`] : [];
  const total = (await db.prepare(`SELECT COUNT(*) n FROM customers ${where}`).get(...args)).n;
  const rows = await db.prepare(`SELECT * FROM customers ${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${(page - 1) * limit}`).all(...args);
  return { rows, total, page, pages: Math.ceil(total / limit) };
});
R('POST', '/api/customers', 'manager', async ({ b, user, ip }) => { const r = await db.prepare('INSERT INTO customers(name,phone,email,notes) VALUES(?,?,?,?)').run(str(b.name, 80, true), phoneOf(b.phone), emailOf(b.email), str(b.notes, 500) || ''); await audit(user.username, 'customer_added', r.lastInsertRowid, ip); return { id: Number(r.lastInsertRowid) }; });
R('PUT', '/api/customers/(\\d+)', 'manager', async ({ m, b, user, ip }) => { await db.prepare('UPDATE customers SET name=?,phone=?,email=?,notes=? WHERE id=?').run(str(b.name, 80, true), phoneOf(b.phone), emailOf(b.email), str(b.notes, 500) || '', +m[1]); await audit(user.username, 'customer_edited', m[1], ip); return { ok: true }; });
R('DELETE', '/api/customers/(\\d+)', 'owner', async ({ m, user, ip }) => { await db.prepare('DELETE FROM customers WHERE id=?').run(+m[1]); await audit(user.username, 'customer_deleted', m[1], ip); return { ok: true }; });
R('POST', '/api/customers/reset', 'owner', async ({ b, user, ip }) => {
  const password=typeof b.current_password==='string'?b.current_password:'';
  const confirmation=typeof b.confirmation==='string'?b.confirmation:'';
  const row=await db.prepare('SELECT pass_hash FROM users WHERE id=?').get(user.id);
  if(!row || !checkPw(password,row.pass_hash)) throw err(403,'Owner password verification failed');
  if(confirmation!=='DELETE ALL CUSTOMER DATA') throw bad('Typed confirmation does not match');
  const count=(await db.prepare('SELECT COUNT(*) n FROM customers').get()).n;
  await tx(async () =>{
    await db.prepare('DELETE FROM loyalty_redemption_requests').run();
    await db.prepare('DELETE FROM loyalty_ledger').run();
    await db.prepare('DELETE FROM consents').run();
    await db.prepare('UPDATE orders SET customer_id=NULL').run();
    await db.prepare('DELETE FROM customers').run();
  });
  await audit(user.username,'customers_reset',`deleted ${count} customer records`,ip);
  return {ok:true,deleted:count};
});
R('GET', '/api/customers/(\\d+)/orders', 'manager', async ({ m }) => await db.prepare('SELECT id,table_id,status,total,created_at FROM orders WHERE customer_id=? ORDER BY id DESC LIMIT 50').all(+m[1]));
R('POST', '/api/customers/import', 'owner', async ({ b, user, ip }) => {
  if (typeof b.csv !== 'string') throw bad('csv required');
  const rows = parseCSV(b.csv); const head = (rows.shift() || []).map(h => h.trim().toLowerCase()); const ix = k => head.indexOf(k);
  if (ix('name') < 0) throw bad('CSV needs a "name" column'); if (rows.length > 50000) throw bad('Max 50,000 rows per import');
  let added = 0, updated = 0, skipped = 0;
  const findPhone = db.prepare('SELECT id FROM customers WHERE phone=?');
  const findEmail = db.prepare('SELECT id FROM customers WHERE email=? AND email IS NOT NULL');
  const findName = db.prepare('SELECT id FROM customers WHERE phone IS NULL AND email IS NULL AND lower(name)=lower(?) LIMIT 1');
  const insert = db.prepare('INSERT INTO customers(name,phone,email,visits,total_spent,created_at) VALUES(?,?,?,?,?,COALESCE(?,CURRENT_TIMESTAMP))');
  const update = db.prepare('UPDATE customers SET name=?,email=COALESCE(?,email),visits=COALESCE(?,visits),total_spent=COALESCE(?,total_spent),created_at=COALESCE(?,created_at) WHERE id=?');
  await tx(async () => { for (const r of rows) { try { const name = str(r[ix('name')], 80, true); let rawPhone = r[ix('phone')]; if (typeof rawPhone === 'string') rawPhone = rawPhone.replace(/^\s*'/, ''); const ph = phoneOf(rawPhone), em = emailOf(r[ix('email')]);
    const visits = ix('visits') >= 0 && r[ix('visits')] !== '' ? Math.max(0, int(Number(r[ix('visits')]), 0, 10000000)) : null;
    const spent = ix('total_spent') >= 0 && r[ix('total_spent')] !== '' ? Number(r[ix('total_spent')]) : null; if (spent !== null && (!Number.isFinite(spent) || spent < 0 || spent > 1e12)) throw bad('Invalid total_spent');
    const created = ix('created_at') >= 0 ? str(r[ix('created_at')], 40) : null;
    const ex = (ph && await findPhone.get(ph)) || (em && await findEmail.get(em)) || (!ph && !em && await findName.get(name));
    if (ex) { await update.run(name, em, visits, spent, created, ex.id); updated++; } else { await insert.run(name, ph, em, visits, spent, created); added++; } } catch { skipped++; } } });
  await audit(user.username, 'customers_imported', `${added}+${updated} (skipped ${skipped})`, ip); return { added, updated, skipped };
}, { maxBody: 8e6 });
R('GET', '/api/customers/export', 'owner', async ({ res, user, ip }) => {
  await audit(user.username, 'customers_exported', '', ip);
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=customers.csv' });
  res.write('name,phone,email,visits,total_spent,created_at\n');
  for (const c of await db.prepare('SELECT * FROM customers ORDER BY id').all()) res.write([c.name, c.phone, c.email, c.visits, c.total_spent, c.created_at].map(csvEsc).join(',') + '\n');
  res.end(); return null;
});

// staff: menu, floor, kitchen, billing
R('GET', '/api/menu', 'authenticated', async () => await db.prepare('SELECT id,name,category,price,allergens,spice,active,gst_rate,food_type,hsn_code FROM menu ORDER BY lower(category),lower(name)').all());
R('POST', '/api/menu', 'manager', async ({ b, user, ip }) => { const r = await db.prepare('INSERT INTO menu(name,category,price,allergens,spice,active,gst_rate,food_type,hsn_code) VALUES(?,?,?,?,?,1,?,?,?)').run(str(b.name, 80, true), str(b.category, 40, true), int(b.price, 0, 100000), str(b.allergens, 100) || '', int(b.spice ?? 0, 0, 3), gstRateOf(b.gst_rate), oneOf(b.food_type ?? 'veg',['veg','nonveg']), str(b.hsn_code||'',20)||''); await audit(user.username, 'menu_added', r.lastInsertRowid, ip); return { id: Number(r.lastInsertRowid) }; });
R('PUT', '/api/menu/(\\d+)', 'manager', async ({ m, b, user, ip }) => { const id = +m[1]; const r = await db.prepare('UPDATE menu SET name=?,category=?,price=?,allergens=?,spice=?,gst_rate=?,food_type=?,hsn_code=? WHERE id=?').run(str(b.name, 80, true), str(b.category, 40, true), int(b.price, 0, 100000), str(b.allergens, 100) || '', int(b.spice ?? 0, 0, 3), gstRateOf(b.gst_rate), oneOf(b.food_type ?? 'veg',['veg','nonveg']), str(b.hsn_code||'',20)||'', id); if (!r.changes) throw err(404, 'Menu item not found'); await audit(user.username, 'menu_edited', id, ip); return { ok: true }; });
R('PATCH', '/api/menu/(\\d+)/active', 'manager', async ({ m, b, user, ip }) => { const active = int(b.active, 0, 1); const r = await db.prepare('UPDATE menu SET active=? WHERE id=?').run(active, +m[1]); if (!r.changes) throw err(404, 'Menu item not found'); await audit(user.username, active ? 'menu_enabled' : 'menu_hidden', m[1], ip); return { ok: true }; });
R('DELETE', '/api/menu/(\\d+)', 'manager', async ({ m, user, ip }) => { const r = await db.prepare('DELETE FROM menu WHERE id=?').run(+m[1]); if (!r.changes) throw err(404, 'Menu item not found'); await audit(user.username, 'menu_deleted', m[1], ip); return { ok: true }; });
R('GET', '/api/tables', 'floor', async () => await db.prepare(`SELECT t.id,t.label,t.session_open,
  (SELECT COUNT(*) FROM calls c WHERE c.table_id=t.id AND c.resolved=0) calls,
  (SELECT status FROM orders o WHERE o.table_id=t.id AND o.status!='void' AND (o.status!='paid' OR o.served_at IS NULL) ORDER BY id DESC LIMIT 1) order_status,
  (SELECT SUM(total) FROM orders o WHERE o.table_id=t.id AND o.status NOT IN ('paid','void')) open_total,
  (SELECT COUNT(*) FROM orders o WHERE o.table_id=t.id AND o.status='paid' AND o.served_at IS NOT NULL AND o.history_archived=0) history_count FROM tables_ t`).all());
R('GET', '/api/orders', 'orders', async ({ user }) => { if(await setting('kitchen_enabled','1')!=='1' && user.role==='kitchen') throw err(403,'Kitchen operations are disabled by the owner'); return Promise.all((await db.prepare("SELECT o.id,o.table_id,t.label AS table_label,o.status,o.pay_method,o.total,o.created_at,o.picked_by,o.picked_at,o.served_at,o.timer_expires_at FROM orders o JOIN tables_ t ON t.id=o.table_id WHERE o.status!='void' AND (o.status!='paid' OR o.served_at IS NULL) ORDER BY o.id").all()).map(async o => ({ ...o, items: await orderItems(o.id) }))); });
R('POST', '/api/orders/(\\d+)/pick', 'waiter', async ({ m, user, ip }) => await tx(async () => {
  const id=+m[1], order=await db.prepare("SELECT status,picked_by FROM orders WHERE id=?").get(id);
  if(!order||order.status!=='new') throw err(409,'Only new orders can be picked');
  if(order.picked_by) {
    if(order.picked_by!==user.username) throw err(409,`Already picked by ${order.picked_by}`);
    return {ok:true,picked_by:order.picked_by};
  }
  const r=await db.prepare("UPDATE orders SET picked_by=?,picked_at=CURRENT_TIMESTAMP,timer_expires_at=? WHERE id=? AND status='new' AND picked_at IS NULL").run(user.username,new Date(Date.now()+15*60*1000).toISOString(),id);
  if(!r.changes) throw err(409,'Order was picked by another staff member');
  await audit(user.username,'order_picked',id,ip);
  return {ok:true,picked_by:user.username};
}));
R('PATCH', '/api/orders/(\\d+)', 'kitchen', async ({ m, b, user, ip }) => {
  if(await setting('kitchen_enabled','1')!=='1') throw err(403,'Kitchen operations are disabled by the owner');
  const id = +m[1], status = oneOf(b.status,['new','cooking','ready','served']);
  const result = await tx(async () => {
    const order=await db.prepare("SELECT * FROM orders WHERE id=? AND status!='void' FOR UPDATE").get(id);
    if(!order) throw err(404,'Open order not found');
    if(order.status==='paid') {
      if(status!=='served') throw err(409,'Paid orders can only be marked delivered');
      await db.prepare('UPDATE orders SET served_at=COALESCE(served_at,CURRENT_TIMESTAMP) WHERE id=?').run(id);
      await audit(user.username,'order_delivered',id,ip);
      return {ok:true};
    }
    const nextStatus={new:'cooking',cooking:'ready',ready:'served',served:null};
    if(nextStatus[order.status]!==status) throw err(409,'Invalid order status transition');
    if(await setting('inventory_enabled','1')==='1' && status==='cooking'&&!order.stock_deducted){ const lines=await db.prepare('SELECT oi.item_id,oi.qty,r.inventory_id,r.quantity,i.name,i.quantity AS stock FROM order_items oi JOIN recipes r ON r.menu_id=oi.item_id JOIN inventory i ON i.id=r.inventory_id WHERE oi.order_id=? ORDER BY i.id FOR UPDATE OF i').all(id); for(const x of lines) if(x.stock < x.quantity * (await db.prepare('SELECT qty FROM order_items WHERE order_id=? AND item_id=?').get(id,x.item_id)).qty) throw bad(`Insufficient stock: ${x.name}`); for(const x of lines){const q=x.quantity*(await db.prepare('SELECT qty FROM order_items WHERE order_id=? AND item_id=?').get(id,x.item_id)).qty; await db.prepare('UPDATE inventory SET quantity=quantity-?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(q,x.inventory_id); await db.prepare('INSERT INTO stock_moves(inventory_id,change_qty,reason,reference,user) VALUES(?,?,?,?,?)').run(x.inventory_id,-q,'Order consumption',String(id),user.username);} await db.prepare('UPDATE orders SET stock_deducted=1 WHERE id=?').run(id); }
    await db.prepare("UPDATE orders SET status=?,served_at=CASE WHEN ?='served' THEN COALESCE(served_at,CURRENT_TIMESTAMP) ELSE served_at END WHERE id=?").run(status,status,id); await audit(user.username,'order_status',`${id}:${status}`,ip); return {ok:true};
  });
  await sendStaffPush('kitchen_update', 'Kitchen update', `Order #${id} is now ${status}`,
    ['owner','manager','waiter','kitchen'], { orderId:id, status });
  return result;
});
R('POST', '/api/tables/(\\d+)/history/clear', 'waiter', async ({ m, user, ip }) => await tx(async () => {
  const id=+m[1], table=await db.prepare('SELECT session_open FROM tables_ WHERE id=?').get(id);
  if(!table) throw err(404,'Table not found');
  const pending=(await db.prepare("SELECT COUNT(*) n FROM orders WHERE table_id=? AND status!='void' AND (status!='paid' OR served_at IS NULL)").get(id)).n;
  if(pending) throw err(409,'All table orders must be served and paid before clearing history');
  const result=await db.prepare("UPDATE orders SET history_archived=1 WHERE table_id=? AND status='paid' AND served_at IS NOT NULL AND history_archived=0").run(id);
  await audit(user.username,'table_history_archived',`${id}:${result.changes}`,ip);
  return {archived:result.changes,ready:!!table.session_open};
}));
R('POST', '/api/orders/(\\d+)/void', 'waiter', async ({ m, b, user, ip }) => await tx(async () => { const reason = str(b.reason || 'Cancelled by staff', 200); const r = await db.prepare("UPDATE orders SET status='void',void_reason=? WHERE id=? AND status!='paid' AND status!='void'").run(reason,+m[1]); if (!r.changes) throw err(409,'Order already paid, voided, or not found'); await db.prepare('UPDATE calls SET resolved=1 WHERE table_id=(SELECT table_id FROM orders WHERE id=?)').run(+m[1]); await audit(user.username,'order_voided',`${m[1]}:${reason}`,ip); return {ok:true}; }));
R('GET', '/api/calls', 'floor', async () => await db.prepare('SELECT id,table_id,kind,created_at FROM calls WHERE resolved=0 ORDER BY id').all());
R('PATCH', '/api/calls/(\\d+)', 'floor', async ({ m }) => { await db.prepare('UPDATE calls SET resolved=1 WHERE id=?').run(+m[1]); return { ok: true }; });
R('GET', '/api/bill/(\\d+)', 'floor', async ({ m }) => { const os = await db.prepare("SELECT id,total,pay_method FROM orders WHERE table_id=? AND status NOT IN ('paid','void')").all(+m[1]); return { total: os.reduce((s, o) => s + o.total, 0), requested: os.find(o => o.pay_method)?.pay_method || null }; });
R('POST', '/api/tables/(\\d+)/pay', 'floor', async ({ m, b, user, ip }) => await tx(async () => {   // ONLY staff can confirm payment
  const method = oneOf(b.method, ['cash']), tip = b.tip == null ? 0 : int(b.tip, 0, 100000);
  const os = await db.prepare("SELECT * FROM orders WHERE table_id=? AND status NOT IN ('paid','void') ORDER BY id FOR UPDATE").all(+m[1]); let sum = 0, first = true;
  for (const o of os) { await db.prepare("UPDATE orders SET status='paid' WHERE id=?").run(o.id); sum += o.total;
    const pay=await db.prepare('INSERT INTO payments(order_id,method,amount,tip,confirmed_by) VALUES(?,?,?,?,?)').run(o.id, method, o.total, first ? tip : 0, user.username);
    const gstEnabled=await setting('gst_enabled','0')==='1'; const gstRows=await db.prepare('SELECT oi.price,oi.qty,oi.gst_rate FROM order_items oi WHERE oi.order_id=?').all(o.id); const gross=o.total+(o.discount||0); const rawTax=gstRows.reduce((sum,x)=>sum+(x.price*x.qty)*(x.gst_rate/(100+x.gst_rate)),0); const gst=gstEnabled?money(rawTax*(gross?o.total/gross:1)):0; const half=money(gst/2); const invno=`${await setting('invoice_prefix','ZK')}-${new Date().getFullYear()}-${String(o.id).padStart(6,'0')}`; const snapshot=JSON.stringify({invoice_type:gstEnabled?'GST':'NON_GST',restaurant_name:await setting('restaurant_name','Zaika Restaurant'),address:await setting('address',''),phone:await setting('restaurant_phone',''),email:await setting('restaurant_email',''),logo:await setting('restaurant_logo',''),invoice_footer:await setting('invoice_footer','Thank you for dining with us!'),gstin:gstEnabled?await setting('gstin',''):'',state:await setting('state','Uttar Pradesh'),state_code:await setting('state_code','09'),table_id:o.table_id,customer_name:o.customer_name,discount:o.discount||0,loyalty_points_redeemed:o.loyalty_redeemed||0,loyalty_discount:o.loyalty_discount||0}); await db.prepare('INSERT OR IGNORE INTO invoices(order_id,invoice_no,subtotal,cgst,sgst,igst,total,gstin,snapshot) VALUES(?,?,?,?,?,?,?,?,?)').run(o.id,invno,money(o.total-gst),half,half,0,o.total,gstEnabled?await setting('gstin',''):'',snapshot);
    first = false;
    if (o.customer_id) { await db.prepare('UPDATE customers SET visits=visits+1,total_spent=total_spent+? WHERE id=?').run(o.total, o.customer_id); const pts=Math.floor(o.total/Math.max(1,Number(await setting('loyalty_earn_per_rupees','100')))); if(pts>0){await db.prepare('UPDATE customers SET loyalty_points=loyalty_points+? WHERE id=?').run(pts,o.customer_id);await db.prepare('INSERT INTO loyalty_ledger(customer_id,order_id,points,reason) VALUES(?,?,?,?)').run(o.customer_id,o.id,pts,'Earned on paid order');await db.prepare('UPDATE orders SET loyalty_earned=? WHERE id=?').run(pts,o.id);} } }
  await db.prepare('UPDATE calls SET resolved=1 WHERE table_id=?').run(+m[1]); await audit(user.username, 'payment_confirmed', `table ${m[1]} ${method} ${sum}`, ip); return { paid: sum };
}));
const bestsellerRows = async (days=30) => {
  const recent = await db.prepare(`SELECT oi.item_id AS id, oi.name, SUM(oi.qty) AS quantity, COUNT(DISTINCT oi.order_id) AS order_count
    FROM order_items oi JOIN orders o ON o.id=oi.order_id
    WHERE o.status='paid' AND o.created_at >= datetime('now', ?)
    GROUP BY oi.item_id,oi.name ORDER BY quantity DESC,order_count DESC,oi.name LIMIT 5`).all(`-${days} days`);
  if (recent.length) return recent;
  return await db.prepare(`SELECT oi.item_id AS id, oi.name, SUM(oi.qty) AS quantity, COUNT(DISTINCT oi.order_id) AS order_count
    FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.status='paid'
    GROUP BY oi.item_id,oi.name ORDER BY quantity DESC,order_count DESC,oi.name LIMIT 5`).all();
};
R('GET', '/api/bestsellers', 'authenticated', async ({user}) => { if(user.role==='kitchen' && await setting('kitchen_enabled','1')!=='1') throw err(403,'Kitchen operations are disabled by the owner'); return await bestsellerRows(); });
R('GET', '/api/c/bestsellers', 'public', async () => (await Promise.all((await bestsellerRows()).map(x => db.prepare('SELECT id,name,category,price,food_type FROM menu WHERE id=? AND active=1').get(x.id)))).filter(Boolean));

R('GET', '/api/stats', 'manager', async () => ({
  customers: (await db.prepare('SELECT COUNT(*) n FROM customers').get()).n,
  today_orders: (await db.prepare("SELECT COUNT(*) n FROM orders WHERE status!='void' AND date(created_at,'+5 hours','+30 minutes')=date('now','+5 hours','+30 minutes')").get()).n,
  today_sales: money((await db.prepare("SELECT COALESCE((SELECT SUM(amount) FROM payments WHERE date(created_at,'+5 hours','+30 minutes')=date('now','+5 hours','+30 minutes')),0)-COALESCE((SELECT SUM(amount) FROM refunds WHERE status='processed' AND date(created_at,'+5 hours','+30 minutes')=date('now','+5 hours','+30 minutes')),0) n").get()).n),
  open_tables: (await db.prepare("SELECT COUNT(DISTINCT table_id) n FROM orders WHERE status NOT IN ('paid','void')").get()).n,
  avg_rating: (await db.prepare('SELECT ROUND(AVG(rating),1) n FROM reviews').get()).n,
  top_customers: await db.prepare('SELECT name,phone,total_spent FROM customers ORDER BY total_spent DESC LIMIT 5').all(),
  best_sellers: await bestsellerRows() }));

// ---------- restaurant configuration, privacy, inventory, invoices and payments ----------
R('GET', '/api/credentials', 'owner', async () => Object.fromEntries(await Promise.all(Object.entries(credentialSections).map(async ([id,section])=>[id,{title:section.title,fields:Object.fromEntries(await Promise.all(Object.keys(section.fields).map(async k=>[k,{configured:!!await secretGet(k)}])))}]))));
R('PUT', '/api/credentials/(payment|email|messaging|domain)', 'owner', async ({m,b,user,ip}) => {
  const section=m[1], spec=credentialSections[section];
  const password=typeof b.current_password==='string'?b.current_password:'';
  const row=await db.prepare('SELECT pass_hash FROM users WHERE id=?').get(user.id);
  if(!row || !checkPw(password,row.pass_hash)) throw err(403,'Owner password verification failed');
  const updated=[];
  for(const [key,max] of Object.entries(spec.fields)) if(Object.prototype.hasOwnProperty.call(b,key)) {
    const value=str(b[key],max)||'';
    if(key==='PUBLIC_URL' && value && !/^https:\/\//i.test(value)) throw bad('Public URL must use HTTPS');
    if(key==='SMTP_PORT' && value && !/^\d{1,5}$/.test(value)) throw bad('SMTP port must be numeric');
    await secretSet(key,value); updated.push(key);
  }
  if(section==='payment' && updated.length) await setSetting('upi_enabled','0');
  await audit(user.username,'credentials_updated',section+': '+updated.join(', '),ip);
  return {ok:true,updated};
});
R('POST', '/api/credentials/(payment|email|messaging|domain)/reset', 'owner', async ({m,b,user,ip}) => {
  const section=m[1], password=typeof b.current_password==='string'?b.current_password:'';
  const row=await db.prepare('SELECT pass_hash FROM users WHERE id=?').get(user.id);
  if(!row || !checkPw(password,row.pass_hash)) throw err(403,'Owner password verification failed');
  for(const key of Object.keys(credentialSections[section].fields)) await db.prepare('DELETE FROM settings WHERE key=?').run('secret:'+key);
  if(section==='payment') await setSetting('upi_enabled','0');
  await audit(user.username,'credentials_reset',section,ip); return {ok:true};
});
R('POST', '/api/settings/reset', 'owner', async ({b,user,ip}) => {
  const password=typeof b.current_password==='string'?b.current_password:'';
  const row=await db.prepare('SELECT pass_hash FROM users WHERE id=?').get(user.id);
  if(!row || !checkPw(password,row.pass_hash)) throw err(403,'Owner password verification failed');
  const defaults={background_image:'',staff_background_image:'',restaurant_logo:'',background_visible:'1',staff_background_visible:'1',background_visibility:'70',staff_background_visibility:'70',staff_theme:'amber',customer_theme:'amber',restaurant_name:'Zaika Restaurant',address:'',restaurant_phone:'',restaurant_email:'',invoice_footer:'Thank you for dining with us!',gstin:'',state:'Uttar Pradesh',state_code:'09',invoice_prefix:'ZK',upi_id:'',privacy_notice:'We use your details only to manage your order and provide requested service.',gst_enabled:'0',upi_enabled:'0',kitchen_enabled:'1',inventory_enabled:'1',loyalty_min_redeem_points:'100',loyalty_point_value:'0.50',loyalty_earn_per_rupees:'100'};
  await tx(async () =>{for(const [k,v] of Object.entries(defaults))await setSetting(k,v);});
  await audit(user.username,'settings_reset','restaurant settings restored to defaults',ip); return {ok:true};
});
R('GET', '/api/settings', 'manager', async () => ({
  restaurant_name: await setting('restaurant_name','Zaika Restaurant'), address: await setting('address',''), phone: await setting('restaurant_phone',''),
  gstin: await setting('gstin',''), state: await setting('state','Uttar Pradesh'), state_code: await setting('state_code','09'), invoice_prefix: await setting('invoice_prefix','ZK'),
  gst_enabled: await setting('gst_enabled','0') === '1', upi_enabled: await setting('upi_enabled','0') === '1', upi_id: await setting('upi_id',''),
  razorpay_ready: !!(await secretGet('RAZORPAY_KEY_ID') && await secretGet('RAZORPAY_KEY_SECRET') && await secretGet('RAZORPAY_WEBHOOK_SECRET')), privacy_notice: await setting('privacy_notice','We use your details only to manage your order and provide requested service.'),
  background_image:await setting('background_image',''), staff_background_image:await setting('staff_background_image',''), restaurant_logo:await setting('restaurant_logo',''), restaurant_email:await setting('restaurant_email',''), invoice_footer:await setting('invoice_footer','Thank you for dining with us!'), background_visible:await setting('background_visible','1')==='1', staff_background_visible:await setting('staff_background_visible','1')==='1', background_visibility:Number(await setting('background_visibility','70')), staff_background_visibility:Number(await setting('staff_background_visibility','70')), staff_theme:await setting('staff_theme','amber'), customer_theme:await setting('customer_theme','amber'), kitchen_enabled:await setting('kitchen_enabled','1')==='1', inventory_enabled:await setting('inventory_enabled','1')==='1', loyalty_min_redeem_points:Number(await setting('loyalty_min_redeem_points','100')), loyalty_point_value:Number(await setting('loyalty_point_value','0.50')), loyalty_earn_per_rupees:Number(await setting('loyalty_earn_per_rupees','100')), currency: 'INR'
}));
R('PUT', '/api/settings', 'owner', async ({b,user,ip}) => await tx(async () => {
  const gstin=String(b.gstin!==undefined?b.gstin:await setting('gstin','')).trim().toUpperCase();
  if(gstin && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) throw bad('GSTIN format is invalid');
  if(b.gst_enabled && !gstin) throw bad('Enter the restaurant GSTIN before enabling GST invoices');
  if(b.upi_enabled && (!await secretGet('RAZORPAY_KEY_ID')||!await secretGet('RAZORPAY_KEY_SECRET')||!await secretGet('RAZORPAY_WEBHOOK_SECRET'))) throw bad('Configure RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET in hosting environment first');
  const fields={restaurant_name:80,address:300,restaurant_phone:24,restaurant_email:120,invoice_footer:300,state:60,state_code:2,invoice_prefix:8,upi_id:100,privacy_notice:1000,background_image:300,staff_background_image:300,restaurant_logo:300};
  for(const [k,max] of Object.entries(fields)) if(b[k]!==undefined) await setSetting(k,str(b[k],max)||'');
  if(b.gstin!==undefined) await setSetting('gstin',gstin);
  if(b.loyalty_min_redeem_points!==undefined) await setSetting('loyalty_min_redeem_points',String(int(b.loyalty_min_redeem_points,1,1000000)));
  if(b.loyalty_point_value!==undefined) { const v=Number(b.loyalty_point_value); if(!Number.isFinite(v)||v<=0||v>1000) throw bad('Point value must be between ₹0.01 and ₹1000'); await setSetting('loyalty_point_value',String(money(v))); }
  if(b.loyalty_earn_per_rupees!==undefined) await setSetting('loyalty_earn_per_rupees',String(int(b.loyalty_earn_per_rupees,1,1000000)));
  for(const k of ['gst_enabled','upi_enabled','kitchen_enabled','inventory_enabled','background_visible','staff_background_visible']) if(b[k]!==undefined) { if(typeof b[k] !== 'boolean') throw bad(k+' must be true or false'); await setSetting(k,b[k]?'1':'0'); }
  for(const k of ['background_visibility','staff_background_visibility']) if(b[k]!==undefined) await setSetting(k,String(int(b[k],0,100)));
  for(const k of ['staff_theme','customer_theme']) if(b[k]!==undefined) await setSetting(k,oneOf(String(b[k]),['amber','ocean','forest','rose','midnight']));
  await audit(user.username,'settings_updated','restaurant configuration',ip); return {ok:true};
}));
R('POST', '/api/settings/background', 'owner', async ({b,user,ip}) => {
  const mime=String(b.mime||''); const allowed={'image/jpeg':'jpg','image/png':'png','image/webp':'webp'}; if(!allowed[mime]) throw bad('Use JPG, PNG or WebP image');
  const data=String(b.data||''); if(!/^data:image\/(jpeg|png|webp);base64,/.test(data) || data.length>5_000_000) throw bad('Image must be smaller than 3.5 MB');
  const raw=Buffer.from(data.split(',')[1]||'','base64'); if(raw.length>3_500_000) throw bad('Image must be smaller than 3.5 MB');
  const sig=raw.subarray(0,12); const valid=mime==='image/jpeg'?sig[0]===0xff&&sig[1]===0xd8&&sig[2]===0xff:mime==='image/png'?sig.toString('hex').startsWith('89504e470d0a1a0a'):sig.toString().includes('WEBP',8); if(!valid) throw bad('Image content does not match file type');
  const ext=allowed[mime], name='restaurant-background.'+ext; await storeImage('restaurant-background',mime,ext,raw);
  const url='/uploads/'+name+'?v='+Date.now(); await setSetting('background_image',url); await setSetting('background_visible','1'); await audit(user.username,'background_updated',name,ip); return {ok:true,url};
}, {maxBody:5_000_000});
R('POST', '/api/settings/staff-background', 'owner', async ({b,user,ip}) => {
  const mime=String(b.mime||''); const allowed={'image/jpeg':'jpg','image/png':'png','image/webp':'webp'}; if(!allowed[mime]) throw bad('Use JPG, PNG or WebP image');
  const data=String(b.data||''); if(!/^data:image\/(jpeg|png|webp);base64,/.test(data) || data.length>5_000_000) throw bad('Image must be smaller than 3.5 MB');
  const raw=Buffer.from(data.split(',')[1]||'','base64'); if(raw.length>3_500_000) throw bad('Image must be smaller than 3.5 MB');
  const sig=raw.subarray(0,12); const valid=mime==='image/jpeg'?sig[0]===0xff&&sig[1]===0xd8&&sig[2]===0xff:mime==='image/png'?sig.toString('hex').startsWith('89504e470d0a1a0a'):sig.toString().includes('WEBP',8); if(!valid) throw bad('Image content does not match file type');
  const ext=allowed[mime], name='staff-background.'+ext; await storeImage('staff-background',mime,ext,raw);
  const url='/uploads/'+name+'?v='+Date.now(); await setSetting('staff_background_image',url); await setSetting('staff_background_visible','1'); await audit(user.username,'staff_background_updated',name,ip); return {ok:true,url};
}, {maxBody:5_000_000});
R('POST', '/api/settings/logo', 'owner', async ({b,user,ip}) => {
  const mime=String(b.mime||''), allowed={'image/jpeg':'jpg','image/png':'png','image/webp':'webp'};
  if(!allowed[mime]) throw bad('Use JPG, PNG or WebP logo');
  const data=String(b.data||''); if(!/^data:image\/(jpeg|png|webp);base64,/.test(data)||data.length>2_000_000) throw bad('Logo must be smaller than 2 MB');
  const raw=Buffer.from(data.split(',')[1]||'','base64'); if(raw.length>2_000_000) throw bad('Logo must be smaller than 2 MB');
  const sig=raw.subarray(0,12); const valid=mime==='image/jpeg'?sig[0]===0xff&&sig[1]===0xd8&&sig[2]===0xff:mime==='image/png'?sig.toString('hex').startsWith('89504e470d0a1a0a'):sig.toString().includes('WEBP',8);
  if(!valid) throw bad('Logo content does not match file type');
  const ext=allowed[mime], name='restaurant-logo.'+ext; await storeImage('restaurant-logo',mime,ext,raw);
  const url='/uploads/'+name+'?v='+Date.now(); await setSetting('restaurant_logo',url); await audit(user.username,'restaurant_logo_updated',name,ip); return {ok:true,url};
}, {maxBody:2_000_000});
R('POST', '/api/expenses', 'manager', async ({b,user,ip}) => { const amount=nonneg(b.amount,'expense amount'); if(amount<=0) throw bad('Expense amount must be positive'); const date=String(b.date||'').slice(0,10); if(date&&!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw bad('Invalid expense date'); const r=await db.prepare('INSERT INTO expenses(category,description,amount,expense_date,created_by) VALUES(?,?,?,?,?)').run(str(b.category,40,true),str(b.description,160,true),amount,date||new Date(Date.now()+330*60e3).toISOString().slice(0,10),user.username); await audit(user.username,'expense_added',`${r.lastInsertRowid}:${amount}`,ip); return {id:Number(r.lastInsertRowid)}; });
R('GET', '/api/expenses', 'manager', async ({q}) => await db.prepare('SELECT * FROM expenses WHERE expense_date>=? AND expense_date<=? ORDER BY expense_date DESC,id DESC LIMIT 500').all(q.get('from')||new Date(Date.now()+330*60e3).toISOString().slice(0,7)+'-01',q.get('to')||new Date(Date.now()+330*60e3).toISOString().slice(0,10)));
R('GET', '/api/reports/daily', 'manager', async ({q}) => { const day=q.get('date')||new Date(Date.now()+330*60e3).toISOString().slice(0,10); if(!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw bad('Invalid date'); const sales=(await db.prepare("SELECT COALESCE(SUM(amount),0) n FROM payments WHERE date(created_at,'+5 hours','+30 minutes')=?").get(day)).n; const refunds=(await db.prepare("SELECT COALESCE(SUM(amount),0) n FROM refunds WHERE status='processed' AND date(created_at,'+5 hours','+30 minutes')=?").get(day)).n; const expenses=(await db.prepare('SELECT COALESCE(SUM(amount),0) n FROM expenses WHERE expense_date=?').get(day)).n; const cogs=(await db.prepare("SELECT COALESCE(SUM(ABS(sm.change_qty)*i.cost_per_unit),0) n FROM stock_moves sm JOIN inventory i ON i.id=sm.inventory_id WHERE sm.reason='Order consumption' AND date(sm.created_at,'+5 hours','+30 minutes')=?").get(day)).n; const orders=(await db.prepare("SELECT COUNT(*) n FROM orders WHERE date(created_at,'+5 hours','+30 minutes')=? AND status!='void'").get(day)).n; return {date:day,sales:money(sales),refunds:money(refunds),expenses:money(expenses),net_sales:money(sales-refunds),cogs:money(cogs),estimated_profit:money(sales-refunds-expenses-cogs),orders}; });
R('GET', '/api/loyalty/redemptions', 'floor', async ({user}) => {
  const canApprove=user.role==='owner'||!!user.can_redeem_loyalty;
  const pending=(await db.prepare(`SELECT r.id,r.order_id,r.points,r.status,r.requested_at,c.name,c.phone,t.label AS table_label,o.total AS order_total FROM loyalty_redemption_requests r JOIN customers c ON c.id=r.customer_id JOIN orders o ON o.id=r.order_id JOIN tables_ t ON t.id=o.table_id WHERE r.status='pending' ORDER BY r.id`).all()).map(x=>({...x,phone:canApprove?x.phone:(x.phone||'').replace(/.(?=.{4})/g,'•')}));
  const day=new Date(Date.now()+330*60e3).toISOString().slice(0,10);
  const daily=await db.prepare("SELECT COALESCE(SUM(points),0) points,COUNT(*) requests,COALESCE(SUM(discount),0) discount FROM loyalty_redemption_requests WHERE status='approved' AND date(decided_at,'+5 hours','+30 minutes')=?").get(day);
  return {can_approve:canApprove,pending,daily,date:day};
});
R('POST', '/api/loyalty/redemptions/(\\d+)/approve', 'floor', async ({m,user,ip}) => await tx(async () => {
  if(user.role!=='owner'&&!user.can_redeem_loyalty) throw err(403,'Owner has not authorized your account to approve loyalty redemptions');
  const r=await db.prepare("SELECT * FROM loyalty_redemption_requests WHERE id=? AND status='pending' FOR UPDATE").get(+m[1]); if(!r) throw err(404,'Pending redemption request not found');
  const o=await db.prepare("SELECT * FROM orders WHERE id=? AND status NOT IN ('paid','void') FOR UPDATE").get(r.order_id); if(!o) throw err(409,'Order is already closed');
  const min=Number(await setting('loyalty_min_redeem_points','100')); if(r.points<min) throw err(409,'Request is below the current minimum');
  const c=await db.prepare('SELECT loyalty_points FROM customers WHERE id=? FOR UPDATE').get(r.customer_id); if(!c||c.loyalty_points<r.points) throw err(409,'Customer no longer has enough points');
  const pointValue=Number(await setting('loyalty_point_value','0.50')); const discount=money(Math.min(o.total,r.points*pointValue)); if(discount<=0) throw err(409,'This order cannot accept a redemption discount');
  // Do not consume more points than the discountable order value supports.
  const used=Math.min(r.points,Math.floor((o.total+0.00001)/pointValue)); if(used<min) throw err(409,'Order total is too low for the minimum redemption'); const finalDiscount=money(used*pointValue);
  await db.prepare('UPDATE customers SET loyalty_points=loyalty_points-? WHERE id=?').run(used,r.customer_id);
  await db.prepare('INSERT INTO loyalty_ledger(customer_id,order_id,points,reason) VALUES(?,?,?,?)').run(r.customer_id,o.id,-used,'Staff-approved redemption');
  await db.prepare('UPDATE orders SET total=?,discount=discount+?,loyalty_redeemed=loyalty_redeemed+?,loyalty_discount=loyalty_discount+? WHERE id=?').run(money(Math.max(0,o.total-finalDiscount)),finalDiscount,used,finalDiscount,o.id);
  await db.prepare("UPDATE loyalty_redemption_requests SET status='approved',points=?,discount=?,decided_at=CURRENT_TIMESTAMP,decided_by=? WHERE id=?").run(used,finalDiscount,user.username,r.id);
  await audit(user.username,'loyalty_redemption_approved',`${r.id}:${used}:₹${finalDiscount}`,ip); return {ok:true,points:used,discount:finalDiscount};
}));
R('POST', '/api/loyalty/redemptions/(\\d+)/reject', 'floor', async ({m,user,ip}) => { if(user.role!=='owner'&&!user.can_redeem_loyalty) throw err(403,'Owner has not authorized your account to approve loyalty redemptions'); const r=await db.prepare("UPDATE loyalty_redemption_requests SET status='rejected',decided_at=CURRENT_TIMESTAMP,decided_by=? WHERE id=? AND status='pending'").run(user.username,+m[1]); if(!r.changes) throw err(404,'Pending request not found'); await audit(user.username,'loyalty_redemption_rejected',m[1],ip); return {ok:true}; });
R('GET', '/api/loyalty', 'manager', async () => await db.prepare('SELECT id,name,phone,visits,total_spent,loyalty_points FROM customers WHERE loyalty_points>0 ORDER BY loyalty_points DESC LIMIT 200').all());
R('POST', '/api/c/consent', 'public', async () => { throw err(403, 'Marketing opt-in is unavailable until phone ownership can be verified'); });
R('GET', '/api/consents', 'owner', async () => await db.prepare('SELECT phone,purpose,granted,notice_version,created_at FROM consents ORDER BY id DESC LIMIT 500').all());
R('POST', '/api/c/consent/withdraw', 'public', async () => { throw err(403,'Phone ownership verification is required to change marketing consent'); });
R('GET', '/api/inventory', 'manager', async () => { if(await setting('inventory_enabled','1')!=='1') throw err(403,'Inventory is disabled by the owner'); return await db.prepare('SELECT * FROM inventory WHERE active=1 ORDER BY name').all(); });
R('POST', '/api/inventory', 'manager', async ({b,user,ip}) => { if(await setting('inventory_enabled','1')!=='1') throw err(403,'Inventory is disabled by the owner'); const r=await db.prepare('INSERT INTO inventory(name,unit,quantity,reorder_level,cost_per_unit) VALUES(?,?,?,?,?)').run(str(b.name,80,true),str(b.unit,20,true),nonneg(b.quantity,'quantity'),nonneg(b.reorder_level,'reorder level'),nonneg(b.cost_per_unit,'cost')); await audit(user.username,'inventory_added',r.lastInsertRowid,ip); return {id:Number(r.lastInsertRowid)}; });
R('PATCH', '/api/inventory/(\\d+)', 'manager', async ({m,b,user,ip}) => { if(await setting('inventory_enabled','1')!=='1') throw err(403,'Inventory is disabled by the owner'); return await tx(async () =>{ const id=+m[1], qty=nonneg(b.quantity,'stock quantity'); const r=await db.prepare('UPDATE inventory SET quantity=?,reorder_level=?,cost_per_unit=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(qty,nonneg(b.reorder_level??0,'reorder level'),nonneg(b.cost_per_unit??0,'cost'),id); if(!r.changes) throw err(404,'Inventory item not found'); await db.prepare('INSERT INTO stock_moves(inventory_id,change_qty,reason,user) VALUES(?,?,?,?)').run(id,0,str(b.reason||'Stock count adjusted',120),user.username); await audit(user.username,'inventory_adjusted',id,ip); return {ok:true}; }); });
R('POST', '/api/inventory/(\\d+)/movement', 'manager', async ({m,b,user,ip}) => { if(await setting('inventory_enabled','1')!=='1') throw err(403,'Inventory is disabled by the owner'); return await tx(async () =>{ const id=+m[1], delta=Number(b.change_qty); if(!Number.isFinite(delta)||delta===0||Math.abs(delta)>1e7) throw bad('Invalid stock movement'); const row=await db.prepare('SELECT quantity FROM inventory WHERE id=? FOR UPDATE').get(id); if(!row) throw err(404,'Inventory item not found'); if(row.quantity+delta<0) throw bad('Stock cannot become negative'); await db.prepare('UPDATE inventory SET quantity=quantity+?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(delta,id); await db.prepare('INSERT INTO stock_moves(inventory_id,change_qty,reason,user) VALUES(?,?,?,?)').run(id,delta,str(b.reason,120,true),user.username); await audit(user.username,'stock_movement',`${id}:${delta}`,ip); return {ok:true}; }); });
R('GET', '/api/inventory/low', 'manager', async () => { if(await setting('inventory_enabled','1')!=='1') throw err(403,'Inventory is disabled by the owner'); return await db.prepare('SELECT * FROM inventory WHERE active=1 AND quantity<=reorder_level ORDER BY quantity').all(); });
R('POST', '/api/recipes', 'manager', async ({b,user,ip}) => { if(await setting('inventory_enabled','1')!=='1') throw err(403,'Inventory is disabled by the owner'); const mid=int(b.menu_id,1,1e9), iid=int(b.inventory_id,1,1e9), qty=Number(b.quantity); if(!await db.prepare('SELECT 1 FROM menu WHERE id=?').get(mid)||!await db.prepare('SELECT 1 FROM inventory WHERE id=?').get(iid)) throw bad('Menu item or ingredient not found'); if(!Number.isFinite(qty)||qty<=0||qty>1e6) throw bad('Recipe quantity must be positive'); const r=await db.prepare('INSERT INTO recipes(menu_id,inventory_id,quantity) VALUES(?,?,?) ON CONFLICT(menu_id,inventory_id) DO UPDATE SET quantity=excluded.quantity').run(mid,iid,qty); await audit(user.username,'recipe_saved',`${b.menu_id}:${b.inventory_id}`,ip); return {ok:true}; });
R('GET', '/api/recipes/(\\d+)', 'manager', async ({m}) => { if(await setting('inventory_enabled','1')!=='1') throw err(403,'Inventory is disabled by the owner'); return await db.prepare('SELECT r.*,i.name AS ingredient,i.unit FROM recipes r JOIN inventory i ON i.id=r.inventory_id WHERE r.menu_id=?').all(+m[1]); });
R('POST', '/api/refunds', 'manager', async ({b,user,ip}) => { const payment=await db.prepare('SELECT * FROM payments WHERE id=?').get(int(b.payment_id,1,1e9)); if(!payment) throw err(404,'Payment not found'); const refunded=(await db.prepare("SELECT COALESCE(SUM(amount),0) n FROM refunds WHERE payment_id=? AND status IN ('requested','processed')").get(payment.id)).n; const amount=money(b.amount); if(amount<=0||amount>payment.amount-refunded) throw bad('Refund amount exceeds refundable balance'); const r=await db.prepare('INSERT INTO refunds(payment_id,amount,reason,created_by) VALUES(?,?,?,?)').run(payment.id,amount,str(b.reason,200,true),user.username); await audit(user.username,'refund_requested',`${r.lastInsertRowid}:${amount}`,ip); return {id:Number(r.lastInsertRowid),status:'requested'}; });
R('PATCH', '/api/refunds/(\\d+)', 'owner', async ({m,b,user,ip}) => {
  const id=+m[1], status=oneOf(b.status,['processed','rejected']);
  const rf=await db.prepare("SELECT r.*,p.method,p.provider_payment_id FROM refunds r JOIN payments p ON p.id=r.payment_id WHERE r.id=? AND r.status IN ('requested','processing')").get(id);
  if(!rf) throw err(409,'Refund is not pending');
  if(status==='rejected') {
    const r=await db.prepare("UPDATE refunds SET status='rejected' WHERE id=? AND status='requested'").run(id);
    if(!r.changes) throw err(409,'Refund status changed');
    await audit(user.username,'refund_rejected',m[1],ip);
    return {ok:true,status:'rejected'};
  }
  if(rf.method==='upi' && (!rf.provider_payment_id||!await secretGet('RAZORPAY_KEY_ID')||!await secretGet('RAZORPAY_KEY_SECRET'))) throw err(503,'Gateway payment reference or credentials missing; cannot auto-refund');
  if(rf.status==='requested') {
    const claimed=await db.prepare("UPDATE refunds SET status='processing' WHERE id=? AND status='requested'").run(id);
    if(!claimed.changes) throw err(409,'Refund status changed');
  }
  if(rf.method==='upi') {
    const auth=Buffer.from(await secretGet('RAZORPAY_KEY_ID')+':'+await secretGet('RAZORPAY_KEY_SECRET')).toString('base64');
    try {
      await sendHttpsJson(`https://api.razorpay.com/v1/payments/${encodeURIComponent(rf.provider_payment_id)}/refund`,'POST',{
        Authorization:'Basic '+auth,'X-Refund-Idempotency':`zaika-refund-${id}`
      },{amount:Math.round(rf.amount*100),notes:{zaika_refund_id:String(id)}});
    } catch(e) {
      console.error(`Razorpay refund ${id} is still processing; retrying uses the same idempotency key:`,e.message);
      throw err(503,'Gateway refund is not confirmed. Retry processing to safely reconcile the same refund.');
    }
  }
  await tx(async () => {
    const r=await db.prepare("UPDATE refunds SET status='processed' WHERE id=? AND status='processing'").run(id);
    if(!r.changes && await db.prepare("SELECT 1 FROM refunds WHERE id=? AND status='processed'").get(id)) return;
    if(!r.changes) throw err(409,'Refund status changed');
    const inv=await db.prepare('SELECT i.* FROM invoices i JOIN payments p ON p.order_id=i.order_id WHERE p.id=?').get(rf.payment_id);
    if(inv){const ratio=rf.amount/inv.total;const cn=`CN-${new Date().getFullYear()}-${String(id).padStart(6,'0')}`;await db.prepare('INSERT OR IGNORE INTO credit_notes(refund_id,credit_note_no,amount,cgst,sgst,igst) VALUES(?,?,?,?,?,?)').run(id,cn,rf.amount,money(inv.cgst*ratio),money(inv.sgst*ratio),money(inv.igst*ratio));}
    await audit(user.username,'refund_processed',m[1],ip);
  });
  return {ok:true,status:'processed'};
});
R('GET', '/api/invoices', 'manager', async () => await db.prepare('SELECT id,order_id,invoice_no,total,created_at FROM invoices ORDER BY id DESC LIMIT 100').all());
R('GET', '/api/refunds', 'manager', async () => await db.prepare('SELECT r.*,p.order_id,p.method FROM refunds r JOIN payments p ON p.id=r.payment_id ORDER BY r.id DESC LIMIT 100').all());
R('GET', '/api/credit-notes', 'manager', async () => await db.prepare('SELECT * FROM credit_notes ORDER BY id DESC LIMIT 100').all());
R('GET', '/api/payments', 'manager', async () => await db.prepare('SELECT id,order_id,method,amount,tip,created_at FROM payments ORDER BY id DESC LIMIT 100').all());
R('GET', '/api/invoices/(\\d+)', 'manager', async ({m}) => { const inv=await db.prepare('SELECT i.*,o.customer_name,o.table_id FROM invoices i JOIN orders o ON o.id=i.order_id WHERE i.order_id=?').get(+m[1]); if(!inv) throw err(404,'Invoice not generated'); return {...inv,items:await orderItems(+m[1])}; });
R('GET', '/api/backups', 'owner', async () => POSTGRES
  ? {supported:false,backend:'PostgreSQL',message:'In-app backups are disabled for PostgreSQL. Configure provider-managed backups before storing production data.'}
  : {supported:true,backend:'SQLite',enabled:await setting('backup_enabled','1')==='1',last:await setting('backup_last','Never'),files:fs.existsSync(backupDir)?fs.readdirSync(backupDir).filter(x=>x.endsWith('.db')).length:0,error:await setting('backup_error',''),path:'backups/ (server-local)'});
R('POST', '/api/backups/run', 'owner', async ({user,ip}) => { if(POSTGRES) throw err(503,'In-app backups are disabled for PostgreSQL. Configure provider-managed backups.'); const ok=await createBackup(); if(!ok) throw err(503,'Backup failed: '+await setting('backup_error','unknown error')); await audit(user.username,'backup_manual','database backup',ip); return {ok:true}; });
R('POST', '/api/c/upi-link', 'public', async ({b,req}) => {
  if(await setting('upi_enabled','0')!=='1') throw err(403,'Online Pay (Razorpay) is not enabled by restaurant');
  if(!await secretGet('RAZORPAY_KEY_ID')||!await secretGet('RAZORPAY_KEY_SECRET')) throw err(503,'Gateway setup is incomplete. Ask restaurant owner.');
  const o=await orderOf(b.order_id,b.t); if(['paid','void'].includes(o.status)) throw err(409,'Order is already closed');
  const existing=await db.prepare("SELECT * FROM payment_links WHERE order_id=? AND status='created' ORDER BY id DESC LIMIT 1").get(o.id); if(existing) { await db.prepare("UPDATE orders SET pay_method='online' WHERE id=?").run(o.id); return {url:existing.short_url}; }
  const auth=Buffer.from(await secretGet('RAZORPAY_KEY_ID')+':'+await secretGet('RAZORPAY_KEY_SECRET')).toString('base64');
  const table=await db.prepare('SELECT token FROM tables_ WHERE id=?').get(o.table_id); const origin=await secretGet('PUBLIC_URL')||`${req.headers['x-forwarded-proto']||'https'}://${req.headers.host}`; const callback=`${origin}/menu.html?table=${o.table_id}#k=${encodeURIComponent(table.token)}`; const link=await sendHttpsJson('https://api.razorpay.com/v1/payment_links','POST',{Authorization:'Basic '+auth},{amount:Math.round(o.total*100),currency:'INR',accept_partial:false,description:`Zaika order #${o.id}`,reference_id:`zaika-order-${o.id}`,customer:{name:o.customer_name||'Guest'},notify:{sms:false,email:false},reminder_enable:false,callback_url:callback,callback_method:'get',notes:{order_id:String(o.id)}});
  await db.prepare('INSERT INTO payment_links(order_id,provider,provider_id,short_url) VALUES(?,?,?,?)').run(o.id,'razorpay',link.id,link.short_url); await db.prepare("UPDATE orders SET pay_method='online' WHERE id=?").run(o.id); return {url:link.short_url};
});
R('POST', '/api/razorpay/webhook', 'public', async ({req,rawBody}) => {
  const secret=await secretGet('RAZORPAY_WEBHOOK_SECRET'); if(!secret) throw err(503,'Webhook secret is not configured');
  const raw=rawBody; const sig=String(req.headers['x-razorpay-signature']||''); const expected=crypto.createHmac('sha256',secret).update(raw).digest('hex'); if(!safeEq(sig,expected)) throw err(403,'Invalid webhook signature');
  const event=JSON.parse(raw); if(event.event==='payment_link.paid') { const ent=event.payload?.payment_link?.entity; const ref=ent?.reference_id||''; const id=Number(ref.replace('zaika-order-','')); if(id){ await tx(async () =>{ const o=await db.prepare('SELECT * FROM orders WHERE id=? FOR UPDATE').get(id); const saved=await db.prepare('SELECT * FROM payment_links WHERE provider_id=? AND order_id=?').get(ent?.id,id); if(o&&saved&&Number(ent.amount_paid)>=Math.round(o.total*100)&&ent.currency==='INR'&&o.status!=='paid'&&o.status!=='void'){  await db.prepare("UPDATE orders SET status='paid' WHERE id=?").run(id); await db.prepare("UPDATE payment_links SET status='paid' WHERE provider_id=?").run(ent.id); const pe=event.payload?.payment?.entity; await db.prepare('INSERT INTO payments(order_id,method,amount,tip,confirmed_by,provider_payment_id) VALUES(?,?,?,?,?,?)').run(id,'upi',o.total,0,'razorpay-webhook',pe?.id||null); if(o.customer_id) { await db.prepare('UPDATE customers SET visits=visits+1,total_spent=total_spent+? WHERE id=?').run(o.total,o.customer_id); const pts=Math.floor(o.total/Math.max(1,Number(await setting('loyalty_earn_per_rupees','100')))); if(pts>0){await db.prepare('UPDATE customers SET loyalty_points=loyalty_points+? WHERE id=?').run(pts,o.customer_id);await db.prepare('INSERT INTO loyalty_ledger(customer_id,order_id,points,reason) VALUES(?,?,?,?)').run(o.customer_id,o.id,pts,'Earned on paid order');await db.prepare('UPDATE orders SET loyalty_earned=? WHERE id=?').run(pts,o.id);} } {const gstEnabled=await setting('gst_enabled','0')==='1';const rows=await db.prepare('SELECT oi.price,oi.qty,oi.gst_rate FROM order_items oi WHERE oi.order_id=?').all(id);const gross=o.total+(o.discount||0); const rawTax=rows.reduce((a,x)=>a+(x.price*x.qty)*(x.gst_rate/(100+x.gst_rate)),0); const tax=gstEnabled?money(rawTax*(gross?o.total/gross:1)):0;const half=money(tax/2);const invno=`${await setting('invoice_prefix','ZK')}-${new Date().getFullYear()}-${String(id).padStart(6,'0')}`;  const snap=JSON.stringify({invoice_type:gstEnabled?'GST':'NON_GST',restaurant_name:await setting('restaurant_name','Zaika Restaurant'),address:await setting('address',''),phone:await setting('restaurant_phone',''),email:await setting('restaurant_email',''),logo:await setting('restaurant_logo',''),invoice_footer:await setting('invoice_footer','Thank you for dining with us!'),gstin:gstEnabled?await setting('gstin',''):'',state:await setting('state','Uttar Pradesh'),discount:o.discount||0,loyalty_points_redeemed:o.loyalty_redeemed||0,loyalty_discount:o.loyalty_discount||0});await db.prepare('INSERT OR IGNORE INTO invoices(order_id,invoice_no,subtotal,cgst,sgst,igst,total,gstin,snapshot) VALUES(?,?,?,?,?,?,?,?,?)').run(id,invno,money(o.total-tax),half,half,0,o.total,gstEnabled?await setting('gstin',''):'',snap);} } }); } }
  return {received:true};
}, {maxBody:256e3});

// customer-facing (public, but every action is bound to the table's secret QR key or the order's secret token)
const orderOf = async (id, t) => { const o = await db.prepare('SELECT * FROM orders WHERE id=?').get(+id); if (!o || !safeEq(o.token, t)) throw err(404, 'Order not found'); return o; };
const tableOf = async (id, token) => {
  const table=await db.prepare('SELECT * FROM tables_ WHERE id=? FOR UPDATE').get(int(id,1,100000));
  if(!table||!safeEq(table.token,token)) throw err(403,'Invalid or expired table QR');
  return table;
};
R('GET', '/api/c/menu', 'public', async () => await db.prepare('SELECT id,name,category,price,allergens,spice,food_type FROM menu WHERE active=1').all());
R('GET', '/api/c/settings', 'public', async () => ({restaurant_name:await setting('restaurant_name','Zaika Restaurant'),privacy_notice:await setting('privacy_notice','Your details are used to manage your order.'),upi_enabled:await setting('upi_enabled','0')==='1',background_image:await setting('background_visible','1')==='1'?await setting('background_image',''):'',background_visibility:Number(await setting('background_visibility','70')),customer_theme:await setting('customer_theme','amber'),loyalty_min_redeem_points:Number(await setting('loyalty_min_redeem_points','100')),loyalty_point_value:Number(await setting('loyalty_point_value','0.50')) }));
// Table-wide paid-order history is intentionally not exposed: a printed QR is shared by every guest at the table.
R('POST', '/api/c/orders', 'public', async ({ b }) => {
  const result = await tx(async () => {
    const t = await tableOf(b.table,b.k);
    if (!t.session_open) throw err(403,'This table is not open yet. Please ask staff to open it.');
    if(limited('table-order:'+t.id,20,60e3)) throw err(429,'Too many order attempts for this table. Please wait a minute.');
    const openCount=(await db.prepare("SELECT COUNT(*) n FROM orders WHERE table_id=? AND status NOT IN ('paid','void')").get(t.id)).n;
    if (openCount >= 6) throw err(429, 'Too many open orders on this table');
    if(openCount&&!await db.prepare("SELECT 1 FROM orders WHERE table_id=? AND picked_at IS NOT NULL AND status NOT IN ('paid','void') LIMIT 1").get(t.id)) throw err(409,'Please wait for a waiter to accept the current order before adding more');
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 30) throw bad('Invalid order');
    const name = str(b.name, 80) || 'Guest';
    // Never bind a guest-supplied phone number to a CRM identity. OTP verification is not implemented.
    const cid = null;
    const tok = rnd(24), id = Number((await db.prepare('INSERT INTO orders(table_id,customer_id,customer_name,token) VALUES(?,?,?,?)').run(t.id, cid, name, tok)).lastInsertRowid);
    let total = 0; const seen = new Set();
    for (const it of b.items) { const mid = int(it?.id, 1, 1e9), q = int(it?.qty, 1, 20); if (seen.has(mid)) throw bad('Duplicate item'); seen.add(mid);
      const mi = await db.prepare('SELECT * FROM menu WHERE id=? AND active=1').get(mid); if (!mi) throw bad('Unknown item');
      await db.prepare('INSERT INTO order_items(order_id,item_id,name,price,qty,gst_rate,hsn_code) VALUES(?,?,?,?,?,?,?)').run(id, mi.id, mi.name, mi.price, q, mi.gst_rate, mi.hsn_code||''); total += mi.price * q; }
    await db.prepare('UPDATE orders SET total=? WHERE id=?').run(money(total),id);
    return { id, token: tok, total:money(total), discount:0, timer_expires_at:null, timer_duration_seconds:900, table_label:t.label };
  });
  await sendStaffPush('new_order', 'New order', `${result.table_label} · Order #${result.id}`,
    ['owner','manager','waiter','kitchen'], { orderId:result.id, table:result.table_label });
  const { table_label, ...response } = result;
  return response;
});
R('GET', '/api/c/orders/(\\d+)', 'public', async ({ m, q, req }) => { const o = await orderOf(m[1], req.headers['x-order-token']); const rr=await db.prepare('SELECT status,points,discount FROM loyalty_redemption_requests WHERE order_id=?').get(o.id); const customer=o.customer_id?await db.prepare('SELECT name,phone FROM customers WHERE id=?').get(o.customer_id):null; return { id: o.id, status: o.status, total: o.total, discount:o.discount||0, loyalty_redeemed:o.loyalty_redeemed||0, loyalty_discount:o.loyalty_discount||0, loyalty_request:null, loyalty_eligible:false, customer_name:o.customer_name||'Guest', pay_method: o.pay_method, picked_at:o.picked_at, served_at:o.served_at, timer_expires_at:o.timer_expires_at, timer_remaining_seconds:o.picked_at && o.status!=='paid' ? Math.max(0,Math.ceil((Date.parse(o.timer_expires_at||'')-Date.now())/1000)) : null, items: await orderItems(o.id) }; });
R('POST', '/api/c/history', 'public', async ({b}) => {
  const table=await tableOf(b.table,b.k);
  if(!Array.isArray(b.orders)||b.orders.length>20) throw bad('Invalid history request');
  const own=[];
  for(const saved of b.orders){
    try{
      // A per-order high-entropy bearer token is the identity proof; never trust a typed phone/name.
      const o=await orderOf(saved.id,saved.t);
      if(o.table_id!==table.id) continue;
      if(o.status==='served'||(o.status==='paid'&&o.served_at)) own.push({...o,token:saved.t,items:await orderItems(o.id)});
    }catch{}
  }
  return {orders:own};
});
R('GET', '/api/c/table-bill', 'public', async ({ q, req }) => { const table = await tableOf(q.get('table'),req.headers['x-table-token'] || q.get('k')); const orders = await db.prepare("SELECT id,status,total,created_at FROM orders WHERE table_id=? AND status NOT IN ('paid','void') ORDER BY id").all(table.id); return { orders, total: orders.reduce((n,o)=>n+o.total,0) }; });
R('GET', '/api/c/invoice/(\\d+)', 'public', async ({m,q,req}) => { const o=await orderOf(m[1],req.headers['x-order-token']); if(o.status!=='paid') throw err(409,'Invoice is available after payment confirmation'); const inv=await db.prepare('SELECT * FROM invoices WHERE order_id=?').get(o.id); if(!inv) throw err(404,'Invoice not available'); return {...inv,items:await orderItems(o.id),customer_name:o.customer_name,table_id:o.table_id}; });
R('POST', '/api/c/loyalty/redeem-request', 'public', async () => { throw err(403, 'Loyalty redemption is disabled until phone ownership verification (OTP) is implemented'); });
R('POST', '/api/c/pay-request', 'public', async ({ b }) => { const o = await orderOf(b.order_id, b.t); if (o.status === 'paid' || o.status === 'void') throw err(409,'Order is already closed'); if(limited('payreq:'+o.id,30,10*60e3)) throw err(429,'Payment request limit reached for this order'); const method = oneOf(b.method, ['cash']);
  await db.prepare('UPDATE orders SET pay_method=? WHERE id=?').run(method, o.id);
  const callExists = await db.prepare('SELECT 1 x FROM calls WHERE table_id=? AND kind=? AND resolved=0').get(o.table_id, 'pay:' + method);
  if (!callExists) {
    await db.prepare('INSERT INTO calls(table_id,kind) VALUES(?,?)').run(o.table_id, 'pay:' + method);
    await sendStaffPush('table_call', 'Payment requested', `Table ${o.table_id} requested ${method} payment`,
      ['owner','manager','waiter'], { orderId:o.id, tableId:o.table_id });
  }
  return { ok: true }; });
R('POST', '/api/c/reviews', 'public', async ({ b }) => { const o = await orderOf(b.order_id, b.t); if (o.status !== 'paid') throw bad('You can review after payment');
  await db.prepare('INSERT INTO reviews(order_id,rating,comment) VALUES(?,?,?)').run(o.id, int(b.rating, 1, 5), str(b.comment, 500) || ''); return { ok: true }; });

// ---------- automated SQLite backups ----------
const backupDir=path.resolve(E.BACKUP_DIR || path.join(__dir,'backups'));
async function createBackup(){
  if (POSTGRES) return false;
  fs.mkdirSync(backupDir,{recursive:true,mode:0o700});
  const stamp=new Date().toISOString().replace(/[:.]/g,'-'); const dest=path.join(backupDir,`zaika-${stamp}.db`); const tmp=dest+'.tmp';
  try { await db.exec(`VACUUM INTO '${tmp.replace(/'/g,"''")}'`); fs.chmodSync(tmp,0o600); fs.renameSync(tmp,dest); fs.copyFileSync(secretKeyFile,dest+'.key'); fs.chmodSync(dest+'.key',0o600); await setSetting('backup_last',new Date().toISOString()); await setSetting('backup_error','');
    const old=fs.readdirSync(backupDir).filter(x=>/^zaika-.*\\.db$/.test(x)).map(x=>({x,t:fs.statSync(path.join(backupDir,x)).mtimeMs})).sort((a,b)=>b.t-a.t); for(const f of old.slice(30)) { fs.unlinkSync(path.join(backupDir,f.x)); try{fs.unlinkSync(path.join(backupDir,f.x+'.key'))}catch{} } return true;
  } catch(e){ try{fs.unlinkSync(tmp)}catch{} await setSetting('backup_error',String(e.message).slice(0,200)); console.error('Backup failed:',e.message); return false; }
}
if (!POSTGRES) {
  setInterval(async ()=>{ const last=Date.parse(await setting('backup_last','')); if(!Number.isFinite(last)||Date.now()-last>23*3600e3) await createBackup(); },30*60e3).unref();
  setTimeout(async ()=>{const last=Date.parse(await setting('backup_last',''));if(!Number.isFinite(last)||Date.now()-last>23*3600e3) await createBackup();},5000).unref();
}

// ---------- HTTP layer ----------
const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/menu.html': 'menu.html', '/app.js': 'app.js', '/menu.js': 'menu.js', '/admin.css': 'admin.css', '/menu.css': 'menu.css', '/jspdf.umd.min.js':'jspdf.umd.min.js', '/manifest.webmanifest':'manifest.webmanifest', '/sw.js':'sw.js', '/offline.html':'offline.html', '/icon.svg':'icon.svg', '/privacy.html':'privacy.html', '/privacy.js':'privacy.js' };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest':'application/manifest+json', '.svg':'image/svg+xml' };
const files = Object.fromEntries([...new Set([...Object.values(STATIC), 'dashboard.html'])].map(f => [f, fs.readFileSync(path.join(__dir, 'public', f))]));
const secHeaders = res => {
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin'); res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (SECURE) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
};
const json = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };
const readBody = (req, max) => new Promise((ok, no) => {
  if (+req.headers['content-length'] > max) return no(err(413, 'Request too large'));   // reject early by declared size
  let n = 0, over = false; const c = [];
  req.on('data', d => { n += d.length; if (over) return; if (n > max) { over = true; c.length = 0; return; } c.push(d); });
  req.on('end', () => over ? no(err(413, 'Request too large')) : ok(Buffer.concat(c).toString('utf8'))); req.on('error', no); });

async function handle(req, res) {
  secHeaders(res);
  const ip = clientIp(req);
  if (limited('g:' + ip, 12000, 60e3)) return json(res, 429, { error: 'Too many requests' });
  let url; try { url = new URL(req.url, 'http://x'); } catch { return json(res, 400, { error: 'Bad request' }); }
  const rawPath=String(req.url||'').split('?')[0];
  if(rawPath.includes('%')||rawPath.includes('\\')||rawPath.split('/').some(part=>part==='.'||part==='..')) {
    if(url.pathname.startsWith('/api/')) return json(res,404,{error:'Not found'});
    res.writeHead(404); return res.end('Not found');
  }
  if (!url.pathname.startsWith('/api/')) {
    if (url.pathname === '/' || url.pathname === '/index.html') { res.writeHead(302, { Location: '/menu.html', 'Cache-Control':'no-store' }); return res.end(); }
    if (url.pathname === ADMIN_PATH || url.pathname === `${ADMIN_PATH}/dashboard`) {
      if (!['GET','HEAD'].includes(req.method)) { res.writeHead(405); return res.end('Method not allowed'); }
      const adminUser = await sessionUser(req);
      const page = adminUser ? 'dashboard.html' : 'index.html';
      res.writeHead(200, { 'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store', 'Vary':'Cookie' });
      return res.end(req.method === 'HEAD' ? undefined : files[page]);
    }
    if (/^\/uploads\/((restaurant|staff)-background|restaurant-logo)\.(jpg|png|webp)$/.test(url.pathname)) {
      const file=path.join(uploadDir,path.basename(url.pathname));
      if (POSTGRES) {
        const base=path.parse(file).name;
        const asset=await db.prepare('SELECT mime,body FROM assets WHERE name=?').get(base);
        if(!asset){res.writeHead(404);return res.end('Not found');}
        res.writeHead(200,{'Content-Type':asset.mime,'Cache-Control':'public, max-age=3600'});
        return res.end(asset.body);
      }
      if(!fs.existsSync(file)){res.writeHead(404);return res.end('Not found');}
      const ext=path.extname(file);
      res.writeHead(200,{'Content-Type':ext==='.jpg'?'image/jpeg':ext==='.png'?'image/png':'image/webp','Cache-Control':'public, max-age=3600'});
      return res.end(fs.readFileSync(file));
    }
    const f = STATIC[url.pathname]; if (!f || !['GET', 'HEAD'].includes(req.method)) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)], 'Cache-Control': 'no-cache' }); return res.end(req.method === 'HEAD' ? undefined : files[f]);
  }
  res.setHeader('Cache-Control', 'no-store');
  const route = routes.map(r => ({ r, m: req.method === r.method && url.pathname.match(r.re) })).find(x => x.m);
  if (!route) return json(res, 404, { error: 'Not found' });
  const { r, m } = route;
  try {
    const mutating = req.method !== 'GET';
    if (mutating && url.pathname !== '/api/razorpay/webhook') { // CSRF: custom header (cannot be sent cross-site without CORS) + same-origin check
      if (req.headers['x-requested-with'] !== 'zaika') throw err(403, 'Forbidden');
      const origin = req.headers.origin; if (origin) { let h; try { h = new URL(origin).host; } catch {} if (h !== req.headers.host) throw err(403, 'Forbidden'); }
    }
    let user = null;
    if (r.access !== 'public') { user = await sessionUser(req); if (!user) throw err(401, 'Please log in'); const allowed = ROLE_ACCESS[r.access]; if (!allowed || !allowed.includes(user.role)) throw err(403, 'Your role does not have permission for this action'); }
    else if (mutating && r.re.source !== '^/api/login$' && limited('pw:' + ip, 1800, 60e3)) throw err(429, 'Too many requests');
    else if (r.re.source === '^/api/login$' && limited('lg:' + ip, 30, 900e3)) throw err(429, 'Too many requests');
    let b = {}, rawBody='';
    if (mutating) { const raw = rawBody = await readBody(req, r.opts.maxBody || 32e3); if (raw && !String(req.headers['content-type'] || '').startsWith('application/json')) throw bad('JSON required'); if (raw) { try { b = JSON.parse(raw); } catch { throw bad('Bad JSON'); } if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('Bad JSON'); } }
    const out = await settingsContext.run({ loaded:false, values:null }, () => r.handler({ m, b, rawBody, q: url.searchParams, res, req, user, ip }));
    if (out !== null) json(res, 200, out);
  } catch (e) {
    if (res.headersSent) return res.end();
    if ([400, 401, 403, 404, 409, 413, 429, 503].includes(e.code)) { if (e.code === 413) { res.setHeader('Connection', 'close'); res.on('finish', () => req.destroy()); } return json(res, e.code, { error: e.message }); }
    if (e.code === '23505' || /UNIQUE/i.test(e.message || '')) return json(res, 409, { error: 'Already exists (duplicate phone or username)' });
    console.error('ERR', req.method, url.pathname, e.message); json(res, 500, { error: 'Server error' });   // never leak internals
  }
}
const handler = (req, res) => handle(req, res).catch(e => { console.error(e); if (!res.headersSent) json(res, 500, { error: 'Server error' }); else res.end(); });
const server = TLS ? https.createServer({ key: fs.readFileSync(E.TLS_KEY), cert: fs.readFileSync(E.TLS_CERT), minVersion: 'TLSv1.2' }, handler) : http.createServer(handler);
server.requestTimeout = 30e3; server.headersTimeout = 15e3; server.keepAliveTimeout = 5e3; server.maxHeadersCount = 50;
let shuttingDown = false;
const shutdown = code => {
  if (shuttingDown) return;
  shuttingDown = true;
  const force = setTimeout(() => process.exit(code), 10_000).unref();
  server.close(() => db.close().then(() => { clearTimeout(force); process.exit(code); }).catch(() => process.exit(1)));
  server.closeIdleConnections?.();
};
process.once('SIGTERM', () => shutdown(0));
process.once('SIGINT', () => shutdown(0));
process.on('uncaughtException', e => { console.error('FATAL uncaughtException; shutting down for supervisor restart', e); shutdown(1); });
process.on('unhandledRejection', e => { console.error('FATAL unhandledRejection; shutting down', e); shutdown(1); });
server.listen(PORT, HOST, () => {
  console.log(`Zaika listening on ${TLS ? 'https' : 'http'}://${HOST}:${PORT}`);
  if (HOST !== '127.0.0.1' && HOST !== 'localhost' && !SECURE) console.warn('WARNING: exposed beyond localhost without HTTPS. Use TLS_KEY/TLS_CERT or an HTTPS reverse proxy (see README).');
});
