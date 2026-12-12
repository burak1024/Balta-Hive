// Balta - web paneli (aynı ağdan telefon/bilgisayarla http://<pi-ip>:8080)
import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import * as store from './db.js';
import { parseDeadline, dueString, cleanDue, dueLabel } from './tarih.js';
import { wa, refreshGroups } from './whatsapp.js';
import { validateOutput, trainingRecord, askBalta } from './ai.js';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function startWeb({ processPending, live = {} }) {
  const app = express();
  app.use(express.json());

  // Basit şifre koruması (kullanıcı adı: balta, şifre: PANEL_PASSWORD)
  const pass = process.env.PANEL_PASSWORD;
  // Ekran anahtarı: Raspberry Pi ekranı şifre sormadan açılsın diye (?ekran=1&anahtar=...)
  // Doğru anahtarla bir kez gelinince tarayıcıya çerez bırakılır.
  const screenKey = process.env.EKRAN_ANAHTARI || '';
  const keyOk = (k) => !!screenKey && typeof k === 'string' && k.length === screenKey.length &&
    crypto.timingSafeEqual(Buffer.from(k), Buffer.from(screenKey));
  const cookieKey = (req) => (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('balta_ekran='))?.slice(12);
  // Şifre özeti (panel kullanıcıları ve hesap sahibi PIN'i için)
  const hashSecret = (s, salt = crypto.randomBytes(16).toString('hex')) =>
    `${salt}:${crypto.scryptSync(String(s), salt, 32).toString('hex')}`;
  const checkSecret = (s, saved) => {
    const [salt, hash] = String(saved || '').split(':');
    if (!salt || !hash) return false;
    return crypto.timingSafeEqual(crypto.scryptSync(String(s), salt, 32), Buffer.from(hash, 'hex'));
  };
  const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

  // ---------- Giriş sayfası ve oturum çerezi ----------
  // Tarayıcının açılır şifre penceresi yerine normal bir giriş sayfası. Böylece şifre penceresi
  // göstermeyen tarayıcılarda (ör. uygulama içi tarayıcılar) da panel açılır.
  // Çerez imzalıdır; içinde şifre yoktur. Şifre değişirse veya kullanıcı silinirse oturum geçersiz olur.
  let sessionSecret = store.getSetting('oturum_gizli');
  if (!sessionSecret) { sessionSecret = crypto.randomBytes(32).toString('hex'); store.setSetting('oturum_gizli', sessionSecret); }
  const SESSION_DAYS = 30;
  const b64u = (s) => Buffer.from(s).toString('base64url');
  const sign = (data) => crypto.createHmac('sha256', sessionSecret).update(data).digest('base64url');
  const fingerprint = (secret) => crypto.createHash('sha256').update(String(secret)).digest('hex').slice(0, 16);
  const getCookie = (req, name) => (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(name + '='))?.slice(name.length + 1);
  function makeSession(user) {
    const data = b64u(JSON.stringify({ u: user.name, m: user.main ? 1 : 0, e: Date.now() + SESSION_DAYS * 864e5, f: fingerprint(user.main ? pass : store.getUser(user.name)?.pass_hash) }));
    return `${data}.${sign(data)}`;
  }
  function readSession(req) {
    const c = getCookie(req, 'balta_oturum');
    if (!c || !c.includes('.')) return null;
    const [data, sig] = c.split('.');
    const want = sign(data);
    if (!sig || sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
    let s; try { s = JSON.parse(Buffer.from(data, 'base64url').toString()); } catch { return null; }
    if (!s || s.e < Date.now()) return null;
    if (s.m) return pass && s.f === fingerprint(pass) ? { name: s.u, role: 'admin', main: true } : null;
    const dbUser = store.getUser(s.u);
    if (!dbUser || s.f !== fingerprint(dbUser.pass_hash)) return null;
    return { id: dbUser.id, name: dbUser.username, role: dbUser.role }; // rol her istekte güncel okunur
  }
  function checkLogin(u, p) {
    const dbUser = u && store.getUser(u);
    if (dbUser && checkSecret(p, dbUser.pass_hash)) return { id: dbUser.id, name: dbUser.username, role: dbUser.role };
    // Ana şifre her zaman Admin girişi sağlar (aynı adda bir panel kullanıcısı olsa bile)
    if (pass && safeEq(String(p), pass)) return { name: u || 'balta', role: 'admin', main: true };
    return null;
  }
  const loginPage = (err = '', u = '') => `<!doctype html><html lang="tr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Balta Hive · Giriş</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e8e8e8;font:16px system-ui,sans-serif}
form{width:min(340px,90vw);background:#181b22;border:1px solid #2a2f3a;border-top:3px solid #f5a623;border-radius:12px;padding:26px}
h1{margin:0 0 4px;font-size:22px;display:flex;align-items:center;gap:10px}h1 img{height:34px}p.s{margin:0 0 18px;color:#9aa0aa;font-size:13px}
label{display:block;font-size:13px;color:#9aa0aa;margin:12px 0 4px}input{width:100%;box-sizing:border-box;padding:11px 12px;border-radius:8px;border:1px solid #2a2f3a;background:#0f1115;color:#e8e8e8;font-size:16px}
button{margin-top:18px;width:100%;padding:12px;border:0;border-radius:8px;background:#f5a623;color:#111;font-weight:700;font-size:16px;cursor:pointer}
.e{margin-top:12px;color:#ff6b6b;font-size:14px}</style></head><body>
<form method="post" action="/giris"><h1><img src="/img/balta-simge.png" alt="">Balta Hive</h1><p class="s">Balta Robotics · FRC 10213</p>
<label for="u">Kullanıcı adı</label><input id="u" name="u" autocomplete="username" value="${String(u).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])}" autofocus>
<label for="p">Şifre</label><input id="p" name="p" type="password" autocomplete="current-password">
<button>Giriş yap</button>${err ? `<div class="e">${err}</div>` : ''}</form></body></html>`;

  // Yanlış şifre denemelerini sınırla (IP başına 10 deneme, sonra 5 dakika bekleme)
  const loginFails = new Map();
  app.get('/giris', (req, res) => res.type('html').send(loginPage()));
  app.post('/giris', express.urlencoded({ extended: false }), (req, res) => {
    const ip = req.socket.remoteAddress || '?';
    const f = loginFails.get(ip) || { n: 0, until: 0 };
    if (Date.now() < f.until) return res.status(429).type('html').send(loginPage('Çok fazla hatalı deneme. 5 dakika sonra tekrar deneyin.', req.body?.u));
    const user = pass ? checkLogin(String(req.body?.u || '').trim(), String(req.body?.p || '')) : null;
    if (!user) {
      if (++f.n >= 10) { f.n = 0; f.until = Date.now() + 5 * 60_000; }
      loginFails.set(ip, f);
      return res.status(401).type('html').send(loginPage('Kullanıcı adı veya şifre yanlış.', req.body?.u));
    }
    loginFails.delete(ip);
    res.setHeader('Set-Cookie', `balta_oturum=${makeSession(user)}; Max-Age=${SESSION_DAYS * 86400}; Path=/; HttpOnly; SameSite=Strict`);
    res.redirect(303, '/');
  });
  app.post('/cikis', (req, res) => {
    res.setHeader('Set-Cookie', 'balta_oturum=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict');
    res.json({ ok: true });
  });
  // Giriş sayfasındaki logo şifresiz görünsün
  app.use('/img', express.static(path.join(__dirname, '..', 'public', 'img')));

  // Kim giriş yaptı? req.user = { name, role }
  //  - Ana hesap (.env'deki PANEL_PASSWORD): admin
  //  - Panel kullanıcıları: admin / workshop_admin / izleyici
  //  - Pi ekranı (ekran anahtarı): 'ekran' (sadece çözüldü / alındı / yapıldı işaretleyebilir)
  app.use((req, res, next) => {
    if (keyOk(req.query.anahtar)) {
      res.setHeader('Set-Cookie', `balta_ekran=${screenKey}; Max-Age=315360000; Path=/; HttpOnly; SameSite=Strict`);
      req.user = { name: 'Ekran', role: 'ekran' };
      return next();
    }
    // Giriş yapılmışsa o geçerli (aynı tarayıcıda eski bir ekran çerezi olsa bile)
    const sess = pass && readSession(req);
    if (sess) { req.user = sess; return next(); }
    if (keyOk(cookieKey(req))) { req.user = { name: 'Ekran', role: 'ekran' }; return next(); }
    if (!pass) { req.user = { name: 'balta', role: 'admin' }; return next(); }
    // Eski yöntem (Authorization: Basic) de çalışmaya devam eder
    const [type, b64] = (req.headers.authorization || '').split(' ');
    if (type === 'Basic') {
      const cred = Buffer.from(b64 || '', 'base64').toString();
      const user = checkLogin(cred.slice(0, cred.indexOf(':')), cred.slice(cred.indexOf(':') + 1));
      if (user) { req.user = user; return next(); }
    }
    if (req.method === 'GET' && !req.path.startsWith('/api')) return res.redirect(302, '/giris');
    res.status(401).json({ error: 'Giriş gerekli', giris: '/giris' });
  });
  if (!pass) console.warn('[UYARI] PANEL_PASSWORD tanımlı değil, panel şifresiz açık.');

  // Yetki kontrolü: okuma herkese açık; değişiklik sadece admin ve workshop admin.
  // Pi ekranı sadece çözüldü / alındı / yapıldı işaretleyebilir. İzleyici hiçbir şeyi değiştiremez.
  const SCREEN_OK = [/^\/api\/emergencies\/\d+\/resolve$/, /^\/api\/purchases\/\d+\/status$/, /^\/api\/todos\/\d+\/done$/];
  const OWNER_OK = /^\/api\/owner\//; // hesap sahibi PIN'i ile korunur; ekran hariç herkes deneyebilir
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET') return next();
    const role = req.user?.role;
    if (store.CONTROL_ROLES.includes(role)) return next();
    if (role === 'ekran' && SCREEN_OK.some((r) => r.test(req.originalUrl.split('?')[0]))) return next();
    if (role !== 'ekran' && OWNER_OK.test(req.originalUrl)) return next();
    if (role && role !== 'ekran' && req.originalUrl.split('?')[0] === '/api/sor') return next(); // soru sormak bir şey değiştirmez
    res.status(403).json({ error: 'Bu işlem için Admin veya Workshop Admin yetkisi gerekiyor.' });
  });

  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.get('/api/state', (req, res) => {
    res.json({
      me: { name: req.user?.name, role: req.user?.role, main: !!req.user?.main },
      wa: { status: wa.status, qr: wa.qr, pairingCode: wa.pairingCode, me: wa.me },
      ownerReady: !!store.getSetting('owner_pin'),
      live: { lastRun: live.lastRun, pending: store.recentMessages(80).filter((m) => !m.processed).length },
      emergencies: store.openEmergencies(),
      closedEmergencies: store.closedEmergencies(),
      statuses: store.listStatuses(),
      stock: store.listStock(),
      purchases: store.listPurchases(),
      todos: store.listTodos(),
      log: store.listLog(),
      groups: store.listGroups(),
      messages: store.recentMessages(80),
      learn: store.exampleStats(),
      ozet: store.daySummary(),
    });
  });

  // ---------- Hesap sahibi: hangi gruplara izin verildiğini SADECE o belirler ----------
  // İlk bağlantıdan hemen sonra hesap sahibi kendi PIN'ini belirler. İzin değişikliği bu PIN'i ister.
  let fails = 0, lockedUntil = 0;
  const hashPin = (pin) => hashSecret(pin);
  function checkPin(req, res) {
    if (Date.now() < lockedUntil) { res.status(429).json({ error: 'Çok fazla hatalı deneme. 5 dakika bekleyin.' }); return false; }
    const saved = store.getSetting('owner_pin');
    if (!saved) { res.status(400).json({ error: 'Hesap sahibi PIN\'i henüz belirlenmedi.' }); return false; }
    const [salt, hash] = saved.split(':');
    const given = crypto.scryptSync(String(req.body?.pin ?? ''), salt, 32);
    if (crypto.timingSafeEqual(given, Buffer.from(hash, 'hex'))) { fails = 0; return true; }
    if (++fails >= 5) { lockedUntil = Date.now() + 5 * 60_000; fails = 0; }
    res.status(403).json({ error: 'PIN yanlış.' });
    return false;
  }
  app.post('/api/owner/setup', (req, res) => {
    if (wa.status !== 'bagli') return res.status(400).json({ error: 'Önce WhatsApp bağlanmalı.' });
    if (store.getSetting('owner_pin')) return res.status(400).json({ error: 'PIN zaten belirlenmiş.' });
    const pin = String(req.body?.pin ?? '');
    if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: 'PIN 4-8 haneli rakam olmalı.' });
    store.setSetting('owner_pin', hashPin(pin));
    res.json({ ok: true });
  });
  app.post('/api/owner/groups', async (req, res) => {
    if (!checkPin(req, res)) return;
    await refreshGroups().catch(() => {});
    res.json({ groups: store.listAllGroups() });
  });
  app.post('/api/owner/allow', (req, res) => {
    if (!checkPin(req, res)) return;
    store.setAllowed(String(req.body.jid), !!req.body.allowed);
    res.json({ groups: store.listAllGroups() });
  });

  // ---------- Yönetici işlemleri ----------
  const id = (req) => Number(req.params.id);
  app.post('/api/groups/refresh', async (req, res) => { await refreshGroups().catch(() => {}); res.json({ ok: true }); });
  app.post('/api/groups/:jid/select', (req, res) => { store.setSelected(req.params.jid, !!req.body.selected); res.json({ ok: true }); });
  app.post('/api/emergencies/:id/resolve', (req, res) => { store.resolveEmergency(id(req), 'Panelden kapatıldı'); res.json({ ok: true }); });
  app.post('/api/purchases/:id/status', (req, res) => { store.setPurchaseStatus(id(req), req.body.status === 'alindi' ? 'alindi' : 'alinacak'); res.json({ ok: true }); });
  app.delete('/api/purchases/:id', (req, res) => { store.deletePurchase(id(req)); res.json({ ok: true }); });
  // Minimum stok: altına düşünce ürün alınacaklara kendiliğinden girer
  app.post('/api/stock/:id/min', (req, res) => {
    const raw = req.body?.min;
    const min = raw === '' || raw == null ? null : Number(String(raw).replace(',', '.'));
    if (min != null && (!Number.isFinite(min) || min < 0)) return res.status(400).json({ error: 'Geçerli bir sayı girin (boş bırakırsanız sınır kalkar).' });
    store.setStockMin(id(req), min);
    const s = store.listStock().find((x) => x.id === id(req));
    if (s && store.lowStockToBuy(null, s.item)) store.addLog(null, 'alinacak', `🛒 ${s.item} (stok azaldı, otomatik)`);
    res.json({ ok: true });
  });
  // Balta'ya sor: kayıtlara bakarak cevap verir, hiçbir şeyi değiştirmez
  let asking = false;
  app.post('/api/sor', async (req, res) => {
    const soru = String(req.body?.soru || '').trim();
    if (!soru) return res.status(400).json({ error: 'Bir soru yazın.' });
    if (asking) return res.status(429).json({ error: 'Balta başka bir soruyu yanıtlıyor, birkaç saniye sonra tekrar deneyin.' });
    asking = true;
    try { res.json({ cevap: await askBalta(soru) }); } catch (e) { res.status(500).json({ error: e.message }); } finally { asking = false; }
  });
  app.delete('/api/stock/:id', (req, res) => { store.deleteStock(id(req)); res.json({ ok: true }); });
  // Yapılacaklar: elle ekle (bilgisayardan), yapıldı işaretle (bilgisayar veya Pi ekranı), sil
  app.post('/api/todos', (req, res) => {
    const text = String(req.body?.text || '').trim().slice(0, 200);
    if (!text) return res.status(400).json({ error: 'Boş olamaz' });
    // Son tarih: seçilen tarih/saat ya da yazının içinden ("cumaya kadar ...")
    const due = cleanDue(req.body?.due) || dueString(parseDeadline(text));
    store.addTodo(null, { text, person: 'Panel', due });
    store.addLog(null, 'gorev', `📝 Yapılacak (panelden): ${text}${due ? ' — son tarih: ' + dueLabel(due) : ''}`);
    res.json({ ok: true });
  });
  // ---------- Öğretme: mesajın doğru yorumunu kaydet (Admin / Workshop Admin) ----------
  app.post('/api/ogren/:mid', (req, res) => {
    const m = store.getMessage(req.params.mid);
    if (!m || !m.ai_ctx) return res.status(404).json({ error: 'Bu mesajın yapay zekâ sonucu yok (anlama modundan önce işlenmiş olabilir).' });
    let output, kind;
    if (req.body?.output) {
      output = validateOutput(req.body.output);
      if (!output) return res.status(400).json({ error: 'Düzeltme geçersiz: her satırda tür ve konu olmalı.' });
      kind = 'duzeltme';
    } else { output = JSON.parse(m.ai_out); kind = 'onay'; }
    store.saveExample({ messageId: m.id, text: m.text, ctx: m.ai_ctx, output, kind, author: req.user?.name });
    store.addLog(m.group_jid, 'ogrenme', `🎓 ${req.user?.name || 'Panel'} öğretti (${kind === 'onay' ? 'doğru' : 'düzeltme'}): "${m.text.slice(0, 80)}"`);
    res.json({ ok: true, stats: store.exampleStats() });
  });
  app.delete('/api/ogren/:mid', (req, res) => {
    const ex = store.listExamples().find((e) => e.message_id === req.params.mid);
    if (ex) store.deleteExample(ex.id);
    res.json({ ok: true });
  });
  app.get('/api/ogren/:mid', (req, res) => {
    const m = store.getMessage(req.params.mid);
    if (!m) return res.status(404).json({ error: 'Mesaj yok' });
    const ex = store.listExamples().find((e) => e.message_id === m.id);
    res.json({ text: m.text, sender: m.sender, ai: m.ai_out ? JSON.parse(m.ai_out) : null, example: ex ? JSON.parse(ex.output) : null, kind: ex?.kind || null });
  });
  // Eğitim verisi: başlangıç seti + ekibin örnekleri (LoRA ince ayarı için)
  app.get('/api/egitim/veri.jsonl', (req, res) => {
    if (!store.CONTROL_ROLES.includes(req.user?.role)) return res.status(403).json({ error: 'Sadece Admin / Workshop Admin indirebilir.' });
    const seedPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'egitim', 'baslangic.jsonl');
    const seed = fs.existsSync(seedPath) ? fs.readFileSync(seedPath, 'utf8').trim() : '';
    const team = store.listExamples().map((e) => trainingRecord(e.ctx, e.output)).join('\n');
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="balta-hive-egitim.jsonl"');
    res.send([seed, team].filter(Boolean).join('\n') + '\n');
  });
  app.get('/api/egitim/durum', (req, res) => res.json(store.exampleStats()));
  // Son tarihi değiştir: { due: '2026-12-14T17:00' } ya da { text: 'cuma 17:00' }; boş = kaldır
  app.post('/api/todos/:id/due', (req, res) => {
    const raw = String(req.body?.due ?? req.body?.text ?? '').trim();
    const due = raw ? cleanDue(raw) || dueString(parseDeadline(raw)) : null;
    if (raw && !due) return res.status(400).json({ error: 'Tarih anlaşılamadı. Örnek: 14.12 17:00, yarın, cuma, haftaya salı' });
    store.setTodoDue(id(req), due);
    store.addLog(null, 'gorev', `⏰ Son tarih ${due ? dueLabel(due) : 'kaldırıldı'} (#${id(req)}, ${req.user?.name || 'panel'})`);
    res.json({ ok: true, due });
  });
  app.post('/api/todos/:id/done', (req, res) => { store.setTodoDone(id(req), !!req.body?.done, req.body?.done ? 'Panelden işaretlendi' : null); res.json({ ok: true }); });
  app.delete('/api/todos/:id', (req, res) => { store.deleteTodo(id(req)); res.json({ ok: true }); });
  app.delete('/api/statuses/:id', (req, res) => { store.deleteStatus(id(req)); res.json({ ok: true }); });
  // ---------- Rütbeler: panel kullanıcıları ----------
  const ROLE_OK = (r) => Object.keys(store.ROLES).includes(r);
  app.get('/api/users', (req, res) => res.json({ users: store.listUsers(), roles: store.ROLES }));
  app.post('/api/users', (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const role = String(req.body?.role || '');
    if (!/^[\p{L}\d._-]{2,32}$/u.test(username)) return res.status(400).json({ error: 'Kullanıcı adı 2-32 karakter olmalı (harf, rakam, . _ -).' });
    if (password.length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı.' });
    if (!ROLE_OK(role)) return res.status(400).json({ error: 'Geçersiz rütbe.' });
    if (store.getUser(username)) return res.status(400).json({ error: 'Bu kullanıcı adı zaten var.' });
    store.addUser(username, hashSecret(password), role);
    store.addLog(null, 'yetki', `👤 ${req.user.name}: "${username}" kullanıcısını ekledi (${store.ROLES[role]})`);
    res.json({ users: store.listUsers() });
  });
  app.post('/api/users/:id', (req, res) => {
    const u = store.listUsers().find((x) => x.id === id(req));
    if (!u) return res.status(404).json({ error: 'Kullanıcı yok.' });
    if (req.body?.role != null) {
      if (!ROLE_OK(req.body.role)) return res.status(400).json({ error: 'Geçersiz rütbe.' });
      if (u.id === req.user.id && !store.CONTROL_ROLES.includes(req.body.role)) return res.status(400).json({ error: 'Kendi yetkinizi düşüremezsiniz.' });
      store.setUserRole(u.id, req.body.role);
      store.addLog(null, 'yetki', `👤 ${req.user.name}: "${u.username}" rütbesi → ${store.ROLES[req.body.role]}`);
    }
    if (req.body?.password != null) {
      if (String(req.body.password).length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı.' });
      store.setUserPassword(u.id, hashSecret(req.body.password));
      store.addLog(null, 'yetki', `👤 ${req.user.name}: "${u.username}" şifresini değiştirdi`);
    }
    res.json({ users: store.listUsers() });
  });
  app.delete('/api/users/:id', (req, res) => {
    const u = store.listUsers().find((x) => x.id === id(req));
    if (!u) return res.status(404).json({ error: 'Kullanıcı yok.' });
    if (u.id === req.user.id) return res.status(400).json({ error: 'Kendinizi silemezsiniz.' });
    store.deleteUser(u.id);
    store.addLog(null, 'yetki', `👤 ${req.user.name}: "${u.username}" kullanıcısını sildi`);
    res.json({ users: store.listUsers() });
  });

  // ---------- Rütbeler: WhatsApp'ta komut verebilecek kişiler ----------
  app.get('/api/wa-admins', (req, res) => res.json({ admins: store.listWaAdmins(), senders: store.knownSenders(), roles: store.ROLES }));
  app.post('/api/wa-admins', (req, res) => {
    let jid = String(req.body?.jid || '').trim();
    const phone = String(req.body?.phone || '').replace(/\D/g, '');
    const role = req.body?.role || null;
    if (role && !store.CONTROL_ROLES.includes(role)) return res.status(400).json({ error: 'Rütbe Admin veya Workshop Admin olmalı.' });
    if (!jid && phone) {
      if (phone.length < 10) return res.status(400).json({ error: 'Numarayı ülke koduyla yazın (örn. 905xxxxxxxxx).' });
      jid = `${phone}@s.whatsapp.net`;
    }
    if (!/@(s\.whatsapp\.net|lid)$/.test(jid)) return res.status(400).json({ error: 'Kişi seçin veya numara yazın.' });
    const known = store.knownSenders().find((s) => s.jid === jid);
    const existing = store.listWaAdmins().find((a) => a.jid === jid);
    const name = String(req.body?.name || existing?.name || known?.name || jid.split('@')[0]).slice(0, 60);
    store.setWaAdmin({ jid, alt: known?.alt, name, role });
    store.addLog(null, 'yetki', role ? `🛡 ${req.user.name}: ${name} → WhatsApp ${store.ROLES[role]}` : `🛡 ${req.user.name}: ${name} WhatsApp yetkisi kaldırıldı`);
    res.json({ admins: store.listWaAdmins(), senders: store.knownSenders() });
  });

  app.post('/api/process-now', async (req, res) => { await processPending(); res.json({ ok: true }); });

  const port = Number(process.env.PORT || 8080);
  app.listen(port, '0.0.0.0', () => {
    const ips = Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
      .map((i) => `http://${i.address}:${port}`);
    console.log(`[Web] Panel: http://localhost:${port}  |  ağdan: ${ips.join(', ') || '-'}`);
  });
}
