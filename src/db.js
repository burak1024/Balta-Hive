// Balta - SQLite veritabanı (Node'un yerleşik node:sqlite modülü, derleme gerektirmez)
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.BALTA_DATA_DIR || path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'balta.db'));
db.exec(`
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS groups (
  jid TEXT PRIMARY KEY,
  name TEXT,
  selected INTEGER NOT NULL DEFAULT 0,
  allowed INTEGER NOT NULL DEFAULT 0  -- hesap sahibinin izni; 0 ise bu gruptan hiçbir şey kaydedilmez
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  group_jid TEXT NOT NULL,
  sender TEXT,
  text TEXT NOT NULL,
  ts INTEGER NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_msg_unprocessed ON messages(processed, group_jid);

CREATE TABLE IF NOT EXISTS emergencies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT,
  title TEXT NOT NULL,
  detail TEXT,
  severity TEXT NOT NULL DEFAULT 'orta',
  status TEXT NOT NULL DEFAULT 'acik',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolve_note TEXT
);

CREATE TABLE IF NOT EXISTS statuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT,
  subject TEXT NOT NULL,
  state TEXT NOT NULL,
  detail TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(group_jid, subject)
);

CREATE TABLE IF NOT EXISTS stock (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item TEXT NOT NULL UNIQUE COLLATE NOCASE,
  quantity REAL,
  unit TEXT,
  note TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT,
  item TEXT NOT NULL,
  quantity TEXT,
  status TEXT NOT NULL DEFAULT 'alinacak',
  person TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  done_at INTEGER
);

CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT,
  text TEXT NOT NULL,
  person TEXT,
  status TEXT NOT NULL DEFAULT 'acik',   -- acik | yapildi
  created_at INTEGER NOT NULL,
  done_at INTEGER,
  done_note TEXT
);

CREATE TABLE IF NOT EXISTS log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  ts INTEGER NOT NULL
);
`);
// Eski kurulumlar için: groups.allowed sütunu yoksa ekle
const gcols = db.prepare('PRAGMA table_info(groups)').all().map((c) => c.name);
if (!gcols.includes('allowed')) db.exec('ALTER TABLE groups ADD COLUMN allowed INTEGER NOT NULL DEFAULT 0');
if (!gcols.includes('allowed_at')) db.exec('ALTER TABLE groups ADD COLUMN allowed_at INTEGER');
// Mesajı kimin yazdığı (yetki kontrolü için): WhatsApp kimliği ve varsa telefon numarası kimliği
const mcols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
if (!mcols.includes('sender_jid')) db.exec('ALTER TABLE messages ADD COLUMN sender_jid TEXT');
if (!mcols.includes('sender_alt')) db.exec('ALTER TABLE messages ADD COLUMN sender_alt TEXT');
// Yapılacaklara son tarih: 'YYYY-MM-DD' veya 'YYYY-MM-DDTHH:MM'
const tcols = db.prepare('PRAGMA table_info(todos)').all().map((c) => c.name);
if (!tcols.includes('due')) db.exec('ALTER TABLE todos ADD COLUMN due TEXT');
// Öğrenme: modelin her mesaj için verdiği yanıt ve ekibin onayladığı/düzelttiği örnekler
const scols = db.prepare('PRAGMA table_info(stock)').all().map((c) => c.name);
if (!scols.includes('min_qty')) db.exec('ALTER TABLE stock ADD COLUMN min_qty REAL');
if (!mcols.includes('ai_ctx')) db.exec('ALTER TABLE messages ADD COLUMN ai_ctx TEXT');
if (!mcols.includes('ai_out')) db.exec('ALTER TABLE messages ADD COLUMN ai_out TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS examples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT UNIQUE,
  text TEXT NOT NULL,          -- mesajın kendisi (benzer mesaj aramak için)
  ctx TEXT NOT NULL,           -- modele verilen bağlam (kayıtlar + önceki mesajlar + yeni mesaj)
  output TEXT NOT NULL,        -- doğru yanıt (JSON: { anlam, kayitlar })
  kind TEXT NOT NULL,          -- onay | duzeltme
  author TEXT,
  created_at INTEGER NOT NULL
)`);
db.exec(`
-- Panel kullanıcıları. Rütbeler: admin, workshop_admin (ikisi aynı yetkide), izleyici (sadece görür)
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- WhatsApp'ta yönetim komutu verebilecek kişiler (admin / workshop_admin)
CREATE TABLE IF NOT EXISTS wa_admins (
  jid TEXT PRIMARY KEY,
  alt TEXT,
  name TEXT,
  role TEXT NOT NULL,
  added_at INTEGER NOT NULL
);
`);

const now = () => Date.now();

// ---------- Gruplar ----------
export function upsertGroup(jid, name) {
  db.prepare(`INSERT INTO groups (jid, name) VALUES (?, ?)
              ON CONFLICT(jid) DO UPDATE SET name = excluded.name`).run(jid, name || jid);
}
// Yönetici sadece hesap sahibinin izin verdiği grupları görür ve açıp kapatabilir
export const listGroups = () => db.prepare('SELECT * FROM groups WHERE allowed = 1 ORDER BY selected DESC, name').all();
// Hesap sahibi tüm grupları görür (sadece grup adları, mesaj değil)
export const listAllGroups = () => db.prepare('SELECT jid, name, allowed FROM groups ORDER BY allowed DESC, name').all();
export const isSelected = (jid) =>
  !!db.prepare('SELECT 1 FROM groups WHERE jid = ? AND selected = 1 AND allowed = 1').get(jid);
// Mesaj kaydedilebilir mi? Grup izinli + açık olmalı ve mesaj izin verildikten SONRA atılmış olmalı
export function acceptsMessage(jid, ts) {
  const g = db.prepare('SELECT allowed_at FROM groups WHERE jid = ? AND selected = 1 AND allowed = 1').get(jid);
  return !!g && (!g.allowed_at || ts >= g.allowed_at);
}
export const setSelected = (jid, on) =>
  db.prepare('UPDATE groups SET selected = ? WHERE jid = ? AND allowed = 1').run(on ? 1 : 0, jid);
export function setAllowed(jid, on) {
  if (on) {
    db.prepare('UPDATE groups SET allowed = 1, selected = 1, allowed_at = COALESCE(allowed_at, ?) WHERE jid = ?').run(Date.now(), jid);
  } else {
    // İzin geri alınınca o grubun ham mesajları da silinir
    db.prepare('UPDATE groups SET allowed = 0, selected = 0, allowed_at = NULL WHERE jid = ?').run(jid);
    db.prepare('DELETE FROM messages WHERE group_jid = ?').run(jid);
  }
}

// ---------- Ayarlar / hesap sahibi PIN'i ----------
export const getSetting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? null;
export const setSetting = (k, v) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
// WhatsApp oturumu kapanınca: PIN ve tüm izinler sıfırlanır, ham mesajlar silinir
export function resetOwner() {
  db.prepare("DELETE FROM settings WHERE key = 'owner_pin'").run();
  db.prepare('UPDATE groups SET allowed = 0, selected = 0, allowed_at = NULL').run();
  db.prepare('DELETE FROM messages').run();
}
export const groupName = (jid) => db.prepare('SELECT name FROM groups WHERE jid = ?').get(jid)?.name || jid;

// ---------- Mesajlar ----------
export function saveMessage({ id, groupJid, sender, senderJid, senderAlt, text, ts }) {
  return db.prepare(`INSERT OR IGNORE INTO messages (id, group_jid, sender, sender_jid, sender_alt, text, ts) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, groupJid, sender, senderJid || null, senderAlt || null, text, ts).changes > 0;
}
export const unprocessedGroups = () =>
  db.prepare('SELECT DISTINCT group_jid FROM messages WHERE processed = 0').all().map((r) => r.group_jid);
export const unprocessedMessages = (groupJid, limit = 200) =>
  db.prepare('SELECT * FROM messages WHERE processed = 0 AND group_jid = ? ORDER BY ts LIMIT ?').all(groupJid, limit);
export function markProcessed(ids) {
  const st = db.prepare('UPDATE messages SET processed = 1 WHERE id = ?');
  for (const id of ids) st.run(id);
}
export const saveAiResult = (id, ctx, out) => db.prepare('UPDATE messages SET ai_ctx = ?, ai_out = ? WHERE id = ?').run(ctx, JSON.stringify(out), id);
export const getMessage = (id) => db.prepare('SELECT m.*, g.name AS group_name FROM messages m LEFT JOIN groups g ON g.jid = m.group_jid WHERE m.id = ?').get(id);
export function saveExample({ messageId, text, ctx, output, kind, author }) {
  db.prepare(`INSERT INTO examples (message_id, text, ctx, output, kind, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET output = excluded.output, kind = excluded.kind, author = excluded.author, created_at = excluded.created_at`)
    .run(messageId, text, ctx, JSON.stringify(output), kind, author || null, now());
}
export const listExamples = () => db.prepare('SELECT * FROM examples ORDER BY created_at DESC').all();
export const deleteExample = (id) => db.prepare('DELETE FROM examples WHERE id = ?').run(id);
export const exampleStats = () => db.prepare("SELECT COUNT(*) n, COALESCE(SUM(kind = 'duzeltme'), 0) duzeltme, COALESCE(SUM(kind = 'onay'), 0) onay FROM examples").get();
// Bir mesajdan önceki son mesajlar (yapay zekâ "bunu", "onu" gibi atıfları anlasın diye)
export const messagesBefore = (groupJid, ts, limit = 6) =>
  db.prepare('SELECT sender, text, ts FROM messages WHERE group_jid = ? AND ts < ? ORDER BY ts DESC LIMIT ?').all(groupJid, ts, limit).reverse();
export const recentMessages = (limit = 100) =>
  db.prepare(`SELECT m.id, m.group_jid, m.sender, m.text, m.ts, m.processed, m.ai_out, e.kind AS ex_kind, g.name AS group_name
              FROM messages m LEFT JOIN groups g ON g.jid = m.group_jid LEFT JOIN examples e ON e.message_id = m.id
              ORDER BY ts DESC LIMIT ?`).all(limit);

// ---------- Kayıtlar ----------
export const openEmergencies = () =>
  db.prepare(`SELECT e.*, g.name AS group_name FROM emergencies e LEFT JOIN groups g ON g.jid = e.group_jid
              WHERE status = 'acik' ORDER BY created_at DESC`).all();
export const closedEmergencies = (limit = 30) =>
  db.prepare(`SELECT e.*, g.name AS group_name FROM emergencies e LEFT JOIN groups g ON g.jid = e.group_jid
              WHERE status != 'acik' ORDER BY resolved_at DESC LIMIT ?`).all(limit);
export function addEmergency(groupJid, { title, detail, severity }) {
  return db.prepare(`INSERT INTO emergencies (group_jid, title, detail, severity, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(groupJid, title, detail, severity, now()).lastInsertRowid;
}
export function resolveEmergency(id, note) {
  db.prepare(`UPDATE emergencies SET status = 'cozuldu', resolved_at = ?, resolve_note = ? WHERE id = ? AND status = 'acik'`)
    .run(now(), note || null, id);
}

export const listStatuses = () =>
  db.prepare(`SELECT s.*, g.name AS group_name FROM statuses s LEFT JOIN groups g ON g.jid = s.group_jid
              ORDER BY updated_at DESC`).all();
export function upsertStatus(groupJid, { subject, state, detail }) {
  db.prepare(`INSERT INTO statuses (group_jid, subject, state, detail, updated_at) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(group_jid, subject) DO UPDATE SET state = excluded.state, detail = excluded.detail,
              updated_at = excluded.updated_at`).run(groupJid, subject, state, detail, now());
}
export const deleteStatus = (id) => db.prepare('DELETE FROM statuses WHERE id = ?').run(id);

export const listStock = () => db.prepare('SELECT * FROM stock ORDER BY item').all();
export function applyStock({ item, change, quantity, unit, note }) {
  const cur = db.prepare('SELECT * FROM stock WHERE item = ?').get(item);
  let q = cur?.quantity ?? null;
  if (change === 'out') q = 0;
  else if (change === 'set') q = quantity;
  else if (change === 'add') q = quantity == null ? q : (q ?? 0) + quantity;
  else if (change === 'remove') q = Math.max(0, (q ?? 0) - (quantity ?? 0));
  db.prepare(`INSERT INTO stock (item, quantity, unit, note, updated_at) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(item) DO UPDATE SET quantity = excluded.quantity,
              unit = COALESCE(excluded.unit, stock.unit), note = COALESCE(excluded.note, stock.note),
              updated_at = excluded.updated_at`).run(item, q, unit || null, note || null, now());
}
export const getStock = (item) => db.prepare('SELECT * FROM stock WHERE item = ? COLLATE NOCASE').get(item);
export const setStockMin = (id, min) => db.prepare('UPDATE stock SET min_qty = ? WHERE id = ?').run(min ?? null, id);
// Minimumun altına düşen ürünü alınacaklara ekler (zaten listedeyse eklemez). Eklendiyse true döner.
export function lowStockToBuy(groupJid, item) {
  const s = getStock(item);
  if (!s || s.min_qty == null || s.quantity == null || s.quantity > s.min_qty) return false;
  if (db.prepare("SELECT 1 FROM purchases WHERE status = 'alinacak' AND item = ? COLLATE NOCASE").get(s.item)) return false;
  addToBuy(groupJid, { item: s.item, note: `otomatik: stokta ${s.quantity} ${s.unit || ''} kaldı (en az ${s.min_qty})`.replace(/\s+/g, ' ') });
  return true;
}
// Günün özeti (İstanbul saatiyle bugün)
export function daySummary() {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Istanbul' }));
  const start = Date.now() - ((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds()) * 1000;
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Istanbul' }).format(new Date());
  const q = (sql, ...a) => db.prepare(sql).all(...a);
  return {
    acil_yeni: q('SELECT id, title FROM emergencies WHERE created_at >= ?', start),
    acil_cozulen: q("SELECT id, title FROM emergencies WHERE resolved_at >= ?", start),
    is_yapilan: q("SELECT id, text FROM todos WHERE status = 'yapildi' AND done_at >= ?", start),
    is_bugun: q("SELECT id, text, due FROM todos WHERE status = 'acik' AND substr(due, 1, 10) = ?", today),
    is_geciken: q("SELECT id, text, due FROM todos WHERE status = 'acik' AND due IS NOT NULL AND substr(due, 1, 10) < ?", today),
    alinan: q("SELECT id, item, quantity FROM purchases WHERE status = 'alindi' AND done_at >= ?", start),
    az_stok: q('SELECT id, item, quantity, unit, min_qty FROM stock WHERE quantity = 0 OR (min_qty IS NOT NULL AND quantity IS NOT NULL AND quantity <= min_qty)'),
    mesaj: db.prepare('SELECT COUNT(*) n FROM messages WHERE ts >= ?').get(start).n,
  };
}
export const deleteStock = (id) => db.prepare('DELETE FROM stock WHERE id = ?').run(id);

export const listPurchases = () =>
  db.prepare(`SELECT p.*, g.name AS group_name FROM purchases p LEFT JOIN groups g ON g.jid = p.group_jid
              ORDER BY CASE status WHEN 'alinacak' THEN 0 ELSE 1 END, COALESCE(done_at, created_at) DESC LIMIT 200`).all();
export function addToBuy(groupJid, { item, quantity, person, note }) {
  const exists = db.prepare(`SELECT id FROM purchases WHERE status = 'alinacak' AND item = ? COLLATE NOCASE`).get(item);
  if (exists) return;
  db.prepare(`INSERT INTO purchases (group_jid, item, quantity, status, person, note, created_at) VALUES (?, ?, ?, 'alinacak', ?, ?, ?)`)
    .run(groupJid, item, quantity || null, person || null, note || null, now());
}
export function markBought(groupJid, { item, quantity, person, note }) {
  const open = db.prepare(`SELECT id FROM purchases WHERE status = 'alinacak' AND item = ? COLLATE NOCASE`).get(item);
  if (open) {
    db.prepare(`UPDATE purchases SET status = 'alindi', done_at = ?, person = COALESCE(?, person),
                quantity = COALESCE(?, quantity) WHERE id = ?`).run(now(), person || null, quantity || null, open.id);
  } else {
    db.prepare(`INSERT INTO purchases (group_jid, item, quantity, status, person, note, created_at, done_at)
                VALUES (?, ?, ?, 'alindi', ?, ?, ?, ?)`).run(groupJid, item, quantity || null, person || null, note || null, now(), now());
  }
}
export const setPurchaseStatus = (id, status) =>
  db.prepare('UPDATE purchases SET status = ?, done_at = ? WHERE id = ?').run(status, status === 'alindi' ? now() : null, id);
export const deletePurchase = (id) => db.prepare('DELETE FROM purchases WHERE id = ?').run(id);

// ---------- Yapılacaklar ----------
export const listTodos = () =>
  db.prepare(`SELECT t.*, g.name AS group_name FROM todos t LEFT JOIN groups g ON g.jid = t.group_jid
              ORDER BY (t.status = 'yapildi'), CASE WHEN t.status = 'yapildi' THEN -t.done_at END, (t.due IS NULL), t.due, t.created_at LIMIT 200`).all();
export const openTodos = () => db.prepare(`SELECT * FROM todos WHERE status = 'acik' ORDER BY created_at`).all();
export function addTodo(groupJid, { text, person, due }) {
  const t = String(text || '').trim();
  if (!t) return null;
  const dup = db.prepare(`SELECT id, due FROM todos WHERE status = 'acik' AND text = ? COLLATE NOCASE`).get(t);
  if (dup) { if (due && !dup.due) setTodoDue(dup.id, due); return null; }
  return db.prepare(`INSERT INTO todos (group_jid, text, person, created_at, due) VALUES (?, ?, ?, ?, ?)`)
    .run(groupJid || null, t, person || null, now(), due || null).lastInsertRowid;
}
export const setTodoDue = (id, due) => db.prepare('UPDATE todos SET due = ? WHERE id = ?').run(due || null, id);
export const setTodoDone = (id, done, note) => db.prepare(
  `UPDATE todos SET status = ?, done_at = ?, done_note = ? WHERE id = ?`).run(done ? 'yapildi' : 'acik', done ? now() : null, done ? (note || null) : null, id);
export const deleteTodo = (id) => db.prepare('DELETE FROM todos WHERE id = ?').run(id);

export function addLog(groupJid, kind, text) {
  db.prepare('INSERT INTO log (group_jid, kind, text, ts) VALUES (?, ?, ?, ?)').run(groupJid, kind, text, now());
}
export const listLog = (limit = 60) =>
  db.prepare(`SELECT l.*, g.name AS group_name FROM log l LEFT JOIN groups g ON g.jid = l.group_jid
              ORDER BY ts DESC LIMIT ?`).all(limit);

// ---------- Rütbeler ----------
export const ROLES = { admin: 'Admin', workshop_admin: 'Workshop Admin', izleyici: 'İzleyici' };
export const CONTROL_ROLES = ['admin', 'workshop_admin']; // ikisi aynı yetkide

// Panel kullanıcıları (şifre özeti asla dışarı verilmez)
export const listUsers = () => db.prepare('SELECT id, username, role, created_at FROM users ORDER BY username').all();
export const getUser = (username) => db.prepare('SELECT * FROM users WHERE username = ?').get(username);
export const addUser = (username, passHash, role) =>
  db.prepare('INSERT INTO users (username, pass_hash, role, created_at) VALUES (?, ?, ?, ?)').run(username, passHash, role, now());
export const setUserRole = (id, role) => db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
export const setUserPassword = (id, passHash) => db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(passHash, id);
export const deleteUser = (id) => db.prepare('DELETE FROM users WHERE id = ?').run(id);

// WhatsApp yetkilileri
export const listWaAdmins = () => db.prepare('SELECT * FROM wa_admins ORDER BY name').all();
export function setWaAdmin({ jid, alt, name, role }) {
  if (!role) return db.prepare('DELETE FROM wa_admins WHERE jid = ?').run(jid);
  db.prepare(`INSERT INTO wa_admins (jid, alt, name, role, added_at) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(jid) DO UPDATE SET alt = COALESCE(excluded.alt, wa_admins.alt), name = excluded.name, role = excluded.role`)
    .run(jid, alt || null, name || null, role, now());
}
// Bu kişinin WhatsApp rütbesi (yoksa null). Hesap sahibinin kendisi her zaman yetkilidir.
export function waRoleOf(senderJid, senderAlt) {
  if (senderJid === 'owner') return 'admin';
  const ids = [senderJid, senderAlt].filter(Boolean);
  if (!ids.length) return null;
  const q = db.prepare('SELECT role FROM wa_admins WHERE jid = ? OR alt = ?');
  for (const id of ids) { const r = q.get(id, id); if (r) return r.role; }
  return null;
}
// İzinli gruplarda yazmış kişiler (yetkili seçmek için): kimlik + son kullandığı isim
export const knownSenders = () => db.prepare(`
  SELECT sender_jid AS jid, MAX(sender_alt) AS alt, sender AS name, MAX(ts) AS last_ts, COUNT(*) AS n
  FROM messages WHERE sender_jid IS NOT NULL AND sender_jid != 'owner'
  GROUP BY sender_jid ORDER BY last_ts DESC LIMIT 100`).all();
