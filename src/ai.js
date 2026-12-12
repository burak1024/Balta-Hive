// Balta - Mesajları yapay zekâ ile analiz edip yapılandırılmış güncellemeler çıkarır
// Varsayılan: Pi üzerinde ÜCRETSİZ yerel model (Ollama). İsteğe bağlı: Claude API (AI_PROVIDER=claude).
import { fixTypos, fold, lev } from './yazim.js';
import { calendarText, parseDeadline, dueString, cleanDue, dueLabel, nowParts } from './tarih.js';
import { z } from 'zod';
import * as store from './db.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROVIDER = (process.env.AI_PROVIDER || 'ollama').toLowerCase();
let client; // sadece AI_PROVIDER=claude iken kullanılır
const MODEL = process.env.BALTA_MODEL || 'claude-opus-5-5';
const EFFORT = process.env.BALTA_EFFORT || 'low';

const Update = z.object({
  emergencies_new: z.array(z.object({
    title: z.string().describe('Kısa başlık, örn. "Depoda su kaçağı"'),
    detail: z.string(),
    severity: z.enum(['kritik', 'yuksek', 'orta']),
  })),
  emergencies_resolved: z.array(z.object({
    id: z.number().describe('Mevcut açık acil durumun id değeri'),
    note: z.string(),
  })),
  status_updates: z.array(z.object({
    subject: z.string().describe('Takip edilen konu/iş/ekipman, örn. "Jeneratör", "B blok inşaatı"'),
    state: z.string().describe('Kısa durum, örn. "Çalışıyor", "Arızalı", "Devam ediyor", "Tamamlandı"'),
    detail: z.string(),
  })),
  stock_updates: z.array(z.object({
    item: z.string(),
    change: z.enum(['set', 'add', 'remove', 'out']).describe('set=miktar bildirildi, add=geldi/eklendi, remove=kullanıldı, out=bitti'),
    quantity: z.number().nullable(),
    unit: z.string().nullable(),
    note: z.string().nullable(),
  })),
  to_buy: z.array(z.object({
    item: z.string(),
    quantity: z.string().nullable(),
    person: z.string().nullable().describe('İsteyen kişi'),
    note: z.string().nullable(),
  })),
  bought: z.array(z.object({
    item: z.string(),
    quantity: z.string().nullable(),
    person: z.string().nullable().describe('Alan kişi'),
    note: z.string().nullable(),
  })),
  summary: z.string().describe('Bu mesaj grubunda olanların 1-2 cümlelik Türkçe özeti; önemli bir şey yoksa boş'),
});

const SYSTEM = `Sen "Balta" adlı bir takip asistanısın. Bir WhatsApp grubundan gelen yeni mesajları okuyup kayıt sistemine işlenecek güncellemeleri çıkarırsın.

Çıkaracakların:
- emergencies_new: Gerçek acil durumlar (kaza, yaralanma, yangın, su/gaz kaçağı, arıza nedeniyle iş durması, güvenlik sorunu, acil ihtiyaç). Mevcut açık bir acil durumla aynıysa tekrar ekleme.
- emergencies_resolved: Mesajlarda çözüldüğü anlaşılan MEVCUT açık acil durumların id'leri.
- status_updates: İşlerin, yerlerin, ekipmanların güncel durumu ("jeneratör tamir edildi", "beton döküldü"). Aynı konu için mevcut listedeki konu adını aynen kullan.
- stock_updates: Stok bilgisi ("10 torba çimento kaldı" -> set 10, "5 koli su geldi" -> add 5, "eldiven bitti" -> out). Mevcut stoktaki ürün adını aynen kullan.
- to_buy: Alınması istenen / eksik olan şeyler.
- bought: Alındığı/satın alındığı söylenen şeyler. Alınacaklar listesindeki adı aynen kullan.

Kurallar: Sadece mesajlarda açıkça geçen bilgileri işle, tahmin etme. Sohbet, selamlaşma, şaka gibi şeyleri yok say. Hiçbir güncelleme yoksa tüm listeleri boş bırak. Tüm metinler Türkçe olsun.`;

function currentStateText(groupJid) {
  const em = store.openEmergencies().map((e) => `#${e.id} [${e.severity}] ${e.title}`).join('\n') || '(yok)';
  const st = store.listStatuses().filter((s) => s.group_jid === groupJid)
    .map((s) => `${s.subject}: ${s.state}`).join('\n') || '(yok)';
  const sk = store.listStock().map((s) => `${s.item}: ${s.quantity ?? '?'} ${s.unit || ''}`).join('\n') || '(yok)';
  const tb = store.listPurchases().filter((p) => p.status === 'alinacak').map((p) => p.item).join(', ') || '(yok)';
  return `AÇIK ACİL DURUMLAR:\n${em}\n\nBU GRUBUN DURUM KAYITLARI:\n${st}\n\nSTOK:\n${sk}\n\nALINACAKLAR: ${tb}`;
}

// Bir seferde analiz edilecek en fazla mesaj
export const BATCH_LIMIT = Number(process.env.AI_BATCH_LIMIT || (PROVIDER === 'ollama' ? 20 : 200));

export async function analyze(groupJid, all) {
  // Önce yönetim komutları ayıklanır: sadece WhatsApp Admin / Workshop Admin verebilir
  const { rest: messages, ops, notes } = adminPrepass(all);
  const u = await analyzeMessages(groupJid, messages);
  u.admin_ops = ops;
  u.notes = [...(u.notes || []), ...notes];
  return u;
}

async function analyzeMessages(groupJid, messages) {
  if (!messages.length) return { emergencies_new: [], emergencies_resolved: [], status_updates: [], stock_updates: [], to_buy: [], bought: [], summary: '', notes: [], todos_new: [], todos_done: [] };
  if (PROVIDER !== 'claude') return SMART ? analyzeSmart(groupJid, messages) : analyzeLocal(groupJid, messages);
  const lines = messages.map((m) => {
    const t = new Date(m.ts).toLocaleString('tr-TR', { timeZone: process.env.TZ || 'Europe/Istanbul' });
    return `[${t}] ${m.sender}: ${m.text}`;
  }).join('\n');
  const prompt = `GRUP: ${store.groupName(groupJid)}\n\n--- MEVCUT KAYITLAR ---\n${currentStateText(groupJid)}\n\n--- YENİ MESAJLAR ---\n${lines}`;
  return analyzeClaude(prompt);
}

// ---------- Ücretsiz: Pi üzerinde yerel model (Ollama) ----------
// Mesajlar Pi'den hiç çıkmaz, API ücreti yoktur.
// Küçük modeller karmaşık işte hata yaptığı için her mesaj TEK TEK ve basit bir soruyla sınıflandırılır.
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'qwen2.5:3b';
// Anlama modu: 7B ve üstü modeller mesajı kendisi anlar, nereye yazılacağına kendisi karar verir.
// Kural modu: Pi gibi zayıf cihazlarda küçük model + Türkçe kalıp kuralları. ANLAMA=akilli|kural ile zorlanabilir.
export const SMART = process.env.ANLAMA ? process.env.ANLAMA.toLowerCase() === 'akilli' : !/[:-](0\.5|1|1\.5|2|3)b\b/i.test(OLLAMA_MODEL);

const Item = z.object({
  tur: z.enum(['acil', 'acil_cozuldu', 'durum', 'gorev', 'stok_miktar', 'stok_geldi', 'stok_kullanildi', 'stok_bitti', 'alinacak', 'alindi']),
  konu: z.string(),
  durum: z.string().nullable(),
  miktar: z.number().nullable(),
  birim: z.string().nullable(),
  acil_no: z.number().nullable(),
});
const Classified = z.object({ bilgiler: z.array(Item) });
const LOCAL_SCHEMA = z.toJSONSchema(Classified);

const LOCAL_SYSTEM = `Bir iş yeri WhatsApp grubundaki TEK bir mesajı okuyup içindeki bilgileri listelersin. Türler:
- acil: şu an olan tehlikeli/acil olay (kaza, yaralanma, yangın, su/gaz kaçağı, boru patlaması, iş durduran arıza). Bir şeyin bitmesi veya tamir edilmesi ACİL DEĞİLDİR.
- acil_cozuldu: listedeki açık bir acil durumun çözüldüğü söyleniyor. acil_no alanına listedeki numarayı yaz.
- durum: bir iş/ekipman/yerin durumu (örn. jeneratör çalışıyor, beton döküldü). "durum" alanına kısa durumu yaz.
- gorev: yapılması gereken bir iş / hatırlatma (örn. "yarın kalıplar sökülsün", "Ali jeneratöre baksın", "cuma toplantı var unutmayın"). Satın alma ise "alinacak" kullan.
- stok_miktar: elde ne kadar KALDIĞI söyleniyor (örn. "12 torba kaldı").
- stok_geldi: depoya mal geldi/kondu.
- stok_kullanildi: maldan kullanıldı.
- stok_bitti: bir şey bitti/kalmadı.
- alinacak: bir şeyin alınması/sipariş edilmesi gerekiyor.
- alindi: bir şey satın alındı.
Mesajda "acil" veya "durum" kelimesinin geçmesi GEREKMEZ; anlamdan çıkar. Örn. "atölyeyi su bastı girmeyin" bir acil durumdur,
"robot bitti" / "kalıp söküldü" bir iş/ekipmanın durumudur (stok değildir). Stok sadece sayılabilen malzeme/sarf malzemesi içindir.
"konu" alanı kısa ad olsun (örn. "Çimento", "Jeneratör", "Su borusu"). Bilinmeyen alanlara null yaz.
Selamlaşma, şaka, sohbet gibi bilgi içermeyen mesajlar için boş liste döndür. Mesajda olmayan bir şey uydurma.`;

// Küçük modeller örnekleri en iyi gerçek soru-cevap çiftleri olarak öğrenir
const n = null;
const FEW_SHOT = [
  ['Çimento 12 torba kaldı, 20 torba daha sipariş etmek lazım', [
    { tur: 'stok_miktar', konu: 'Çimento', durum: n, miktar: 12, birim: 'torba', acil_no: n },
    { tur: 'alinacak', konu: 'Çimento', durum: n, miktar: 20, birim: 'torba', acil_no: n }]],
  ['Eldiven bitti, yarın 5 paket alınsın', [
    { tur: 'stok_bitti', konu: 'Eldiven', durum: n, miktar: n, birim: n, acil_no: n },
    { tur: 'alinacak', konu: 'Eldiven', durum: n, miktar: 5, birim: 'paket', acil_no: n }]],
  ['Jeneratör tamir edildi, şu an çalışıyor', [
    { tur: 'durum', konu: 'Jeneratör', durum: 'Çalışıyor', miktar: n, birim: n, acil_no: n }]],
  ['Depoda yangın çıktı itfaiye çağırın!', [
    { tur: 'acil', konu: 'Depoda yangın', durum: n, miktar: n, birim: n, acil_no: n }]],
  ['Bugün 6 kutu vida kullandık', [
    { tur: 'stok_kullanildi', konu: 'Vida', durum: n, miktar: 6, birim: 'kutu', acil_no: n }]],
  ['Boyaları aldım, 3 koli su da aldım depoya koydum', [
    { tur: 'alindi', konu: 'Boya', durum: n, miktar: n, birim: n, acil_no: n },
    { tur: 'alindi', konu: 'Su', durum: n, miktar: 3, birim: 'koli', acil_no: n },
    { tur: 'stok_geldi', konu: 'Su', durum: n, miktar: 3, birim: 'koli', acil_no: n }]],
  ['Atölyeyi su bastı kimse girmesin', [
    { tur: 'acil', konu: 'Atölyeyi su bastı', durum: n, miktar: n, birim: n, acil_no: n }]],
  ['Robot bitti', [
    { tur: 'durum', konu: 'Robot', durum: 'Tamamlandı', miktar: n, birim: n, acil_no: n }]],
  ['Forklift yine bozuldu çalışmıyor', [
    { tur: 'durum', konu: 'Forklift', durum: 'Arızalı', miktar: n, birim: n, acil_no: n }]],
  ['Ali merdivenden düştü bacağı kanıyor', [
    { tur: 'acil', konu: 'Ali merdivenden düştü, yaralı', durum: n, miktar: n, birim: n, acil_no: n }]],
  ['Yarın sabah kalıplar sökülsün unutmayın', [
    { tur: 'gorev', konu: 'Kalıplar sökülecek', durum: n, miktar: n, birim: n, acil_no: n }]],
  ['Ali jeneratörün yağına baksın', [
    { tur: 'gorev', konu: 'Jeneratörün yağına bakılacak', durum: n, miktar: n, birim: n, acil_no: n }]],
  ['Akşam maç var mı?', []],
].flatMap(([q, a]) => [
  { role: 'user', content: `AÇIK ACİL DURUMLAR:\n(yok)\n\nMESAJ (Örnek): ${q}` },
  { role: 'assistant', content: JSON.stringify({ bilgiler: a }) },
]);

// Bilgi içermediği kesin olan çok kısa mesajları modele hiç göndermeden atla
const TRIVIAL = /^(?:(?:g[üu]nayd[ıi]n|iyi (geceler|ak[şs]amlar|g[üu]nler)|merhaba|selam(un aleyk[üu]m)?|tamam(d[ıi]r)?|ok(ey)?|tm|eyvallah|te[şs]ekk[üu]rler|sa[ğg] ?ol|evet|hay[ıi]r|(ha)+|[\p{Extended_Pictographic}\s]+)[.!\s]*)+$/iu;

// Ollama çalışmıyorsa (ör. bilgisayar yeni açıldıysa) kendimiz başlatırız
let lastSpawn = 0;
function findOllama() {
  const cands = process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Ollama', 'ollama.exe'), 'ollama.exe']
    : ['/usr/local/bin/ollama', '/usr/bin/ollama', 'ollama'];
  return cands.find((p) => !path.isAbsolute(p) || fs.existsSync(p));
}
async function ensureOllama() {
  const up = await fetch(`${OLLAMA_URL}/api/version`).then((r) => r.ok).catch(() => false);
  if (up || Date.now() - lastSpawn < 60_000) return;
  lastSpawn = Date.now();
  const exe = findOllama();
  console.log('[AI] Ollama çalışmıyor, başlatılıyor:', exe);
  try {
    spawn(exe, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
  } catch { return; }
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await fetch(`${OLLAMA_URL}/api/version`).then((r) => r.ok).catch(() => false)) return;
  }
}

async function ollamaChat(system, user, schema, shots = FEW_SHOT, ctx = null) {
  await ensureOllama();
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      stream: true, // Pi'de yanıt uzun sürebilir; akış sayesinde zaman aşımı olmaz
      format: schema,
      keep_alive: '30m',
      options: { temperature: 0, num_ctx: ctx || Number(process.env.OLLAMA_CTX || 4096) },
      messages: [{ role: 'system', content: system }, ...shots, { role: 'user', content: user }],
    }),
  }).catch((e) => { throw new Error(`Ollama'ya ulaşılamadı (${OLLAMA_URL}): ${e.message}`); });
  if (!res.ok) throw new Error(`Ollama hatası ${res.status}: ${await res.text()}`);
  let out = '', buf = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      if (ev.error) throw new Error(`Ollama: ${ev.error}`);
      out += ev.message?.content || '';
    }
  }
  try { return JSON.parse(out); } catch { throw new Error('Yerel model geçerli JSON döndürmedi'); }
}

// ---------- Türkçe kalıp kuralları: küçük modelin kaçırdıklarını yakalar ----------
const lc = (s) => (s || '').toLocaleLowerCase('tr-TR');
const cap = (s) => (s ? s.charAt(0).toLocaleUpperCase('tr-TR') + s.slice(1) : s);
const letters = (w) => lc(w).replace(/[^\p{L}]/gu, '');
// Kök: 'borusu'->'boru', 'gazı'->'gaz', 'su'->'su'
const stem = (w) => { const x = letters(w); return x.length > 4 ? x.slice(0, 4) : x.length === 4 ? x.slice(0, 3) : x; };
// Aynı ürün mü? ('Boy' ~ 'Boya' ~ 'Boyalar', 'Eldiven' ~ 'Eldivenler')
const sameItem = (a, b) => {
  const A = letters(a), B = letters(b);
  if (!A || !B) return false;
  if (A === B) return true;
  // Yazım hatası toleransı: "tornavda" ~ "tornavida", "cimento" ~ "çimento"
  const fA = fold(A), fB = fold(B);
  if (fA === fB) return true;
  if (Math.min(fA.length, fB.length) >= 5 && fA[0] === fB[0] && lev(fA, fB, 2) <= (Math.min(fA.length, fB.length) >= 8 ? 2 : 1)) return true;
  if (Math.min(A.length, B.length) >= 3 && (A.startsWith(B) || B.startsWith(A))) return true;
  return A.length > 4 && B.length > 4 && A.slice(0, 4) === B.slice(0, 4);
};
// Çoğul eki at: 'Boyalar'->'Boya', 'Demir çubuklar'->'Demir çubuk'
const singular = (name) => { const w = name.trim().split(/\s+/); const last = w.pop(); w.push(last.length > 5 ? last.replace(/(ler|lar)$/u, '') : last); return cap(w.join(' ')); };
const UNIT = '(kamyon|t[ıi]r|araba|torba|koli|paket|adet|kg|kilo|gram|litre|lt|metre|mt|kutu|[çc]uval|ton|top|rulo|[şs]i[şs]e|bidon|palet|teneke|kova|tane|metrek[üu]p|m3|m2)';
const NUM = '(\\d+(?:[.,]\\d+)?)';
const STOCK_VERB = '(kald[ıi]|kulland[ıi]k|kullan[ıi]ld[ıi]|harcand[ıi]|harcad[ıi]k|geldi)';
const NOT_ITEM = new Set(['iş', 'işler', 'mesai', 'toplantı', 'maç', 'gün', 'ders', 'vardiya', 'çalışma', 'tatil', 'süre', 'hafta', 'zaman', 'saat', 'bugün', 'yarın', 'şimdi', 'daha', 'sadece', 'ancak', 'artık', 'hepsi', 'her', 'şey', 'sorun', 'mesele', 'olay', 'kavga', 'çay']);
const RESOLVED = /(çözüldü|halloldu|hallettik|tamir edildi|düzeldi|giderildi|söndürüldü|kontrol alt[ıi]na|sorun kalmad[ıi]|sorun yok|hastaneye (götürüldü|kald[ıi]r[ıi]ld[ıi])|toparland[ıi])/u;
const BOUGHT = /(ald[ıi]m|ald[ıi]k|al[ıi]nd[ıi]|getirdim|getirdik|sat[ıi]n ald)/u;
// Komut: "stoğa ekle(nsin)", "stok kaydına ekle", "listeye yaz", "alınacaklara ekle"...
const CMD_VERB = /(ekle|ekleyin|eklensin|eklenmeli|kaydet|kaydedin|kaydedilsin|yaz|yaz[ıi]n|yaz[ıi]ls[ıi]n|gir|girin|girilsin|i[şs]le|i[şs]lensin|d[üu][şs]|d[üu][şs][üu]n|d[üu][şs][üu]ls[üu]n)(?!\p{L})/u;
const CMD_STOCK = /(sto[kğg]\p{L}*|depo\p{L}*|envanter\p{L}*)/u;
const CMD_TODO = /(yap[ıi]lacak(?:lar|lara|lar[ıi]n|lar listesine)\p{L}*|to ?do|g[öo]revlere|g[öo]rev listesine)/u;
// Yapılacak iş bildiren ifadeler ("sökülsün", "yapılacak", "unutmayın", "baksın"...)
const TODO = /(yap[ıi]lacak|yap[ıi]ls[ıi]n|yap[ıi]lmal[ıi]|unutmay[ıi]n|unutma(?!\p{L})|hat[ıi]rlat|\p{L}{2,}(?:[ıiuü]ls[ıiuü]n|[ıiuü]lmal[ıi]|[ıiuü]lecek|[ıiuü]lacak|[ıiuü]ns[ıiuü]n)(?!\p{L})|baks[ıi]n|bak[ıi]ls[ıi]n|halledin|halletsin|ilgilensin|ara(?:s[ıi]n|y[ıi]n)(?!\p{L}))/u;
// Bir işin yapıldığını bildiren ifadeler ("söküldü", "yapıldı", "hallettik"...)
const TODO_DONE = /(yap[ıi]ld[ıi]|yapt[ıi]k|yapt[ıi]m|bitti|bitirdi|tamamland|tamamlad|halloldu|hallettik|hallettim|\p{L}{2,}[ıiuü]ld[ıiuü](?!\p{L})|bakt[ıi]m|bakt[ıi]k|bak[ıi]ld[ıi]|arand[ıi]|arad[ıi]m)/u;
const TODO_STOP = new Set(['yarın', 'bugün', 'sabah', 'akşam', 'öğle', 'unutmayın', 'unutma', 'lütfen', 'hemen', 'yapılacak', 'yapılsın', 'gerek', 'gerekiyor', 'olarak', 'için', 'kadar', 'sonra', 'önce']);
const todoText = (text) => cap(text.trim()
  .replace(/^(yap[ıi]lacak(lar)?|g[öo]rev|not|hat[ıi]rlatma|to ?do)\s*[:,-]\s*/iu, '')
  .replace(/\s*(unutmay[ıi]n|unutma|l[üu]tfen)[.!]*\s*$/iu, '')
  .replace(/[.!]+$/, '')).slice(0, 140);
const sigWords = (t) => lc(t).split(/[^\p{L}]+/u).filter((w) => w.length >= 4 && !TODO_STOP.has(w));
const COMMON_ITEMS = ['Çimento', 'Çivi', 'Çekiç', 'Çakıl', 'Çuval', 'Eldiven', 'Kürek', 'Matkap', 'Matkap ucu', 'Tornavida', 'Vida', 'Dübel', 'Boya', 'Fırça',
  'Rulo', 'Kablo', 'Priz', 'Sigorta', 'Ampul', 'Kum', 'Demir', 'Tuğla', 'Briket', 'Alçı', 'Sıva', 'Silikon', 'Köpük', 'Bant', 'Somun', 'Cıvata', 'Pense',
  'Testere', 'Baret', 'Yelek', 'Gözlük', 'Maske', 'Şerit metre', 'Su', 'Mazot', 'Benzin', 'Yağ', 'Kereste', 'Tahta', 'Kontrplak', 'Seramik', 'Fayans', 'Derz', 'Yapıştırıcı'];
const CMD_BUY = /(al[ıi]nacak\p{L}*|al[ıi][şs]veri[şs]\p{L}*|listey?\p{L}*|sipari[şs]\p{L}*)/u;
const CMD_REMOVE = /(d[üu][şs]|[çc][ıi]kar|[çc][ıi]kart)/u;
const CMD_FILLER = new Set(['stok', 'stoğa', 'stoga', 'stoka', 'stoktan', 'stoğun', 'kaydına', 'kaydına', 'kayda', 'kayıt', 'kaydı', 'listeye', 'liste', 'listesine', 'alınacaklara', 'alınacak', 'alınacaklar', 'depoya', 'depo', 'envantere', 'bunu', 'bunları', 'şunu', 'onu', 'onları', 'de', 'da', 'lütfen', 'balta', 'hepsini', 'hepsi', 'olarak', 'diye', 've', 'ile', 'bu', 'şu', 'o']);
// Mesaj sadece komuttan mı ibaret? (ürün adı yok -> önceki mesaja atıf yapıyor)
const onlyCommand = (t) => t.split(/[^\p{L}\d]+/u).filter(Boolean).every((w) => CMD_FILLER.has(w) || CMD_VERB.test(w) || /^(ekle|kaydet|yaz|gir|işle|düş)/u.test(w));
// Miktar metninden sayı + birim: "1 tane" -> {1, tane}
const parseQty = (q) => { const m = String(q ?? '').match(/(\d+(?:[.,]\d+)?)\s*(\p{L}+)?/u); return m ? { quantity: Number(m[1].replace(',', '.')), unit: m[2] || null } : { quantity: null, unit: null }; };
// Her grubun son bahsettiği ürünler ("stoğa eklensin" gibi komutlar bunlara uygulanır)
const lastText = new Map();  // groupJid -> { ts, text } (komutlar önceki mesaja atıf yapabilsin)
const lastItems = new Map(); // groupJid -> { ts, sender, items: [{ item, quantity, unit, stocked }] }
// "acil" denmese de tehlike bildiren ifadeler
const DANGER = /(su bast|sular? (bas|akıyor)|yang[ıi]n|duman (var|ç[ıi]k)|alev|patlad|patlama|ka[çc]a[kğg]|gaz koku|s[ıi]z[ıi]nt[ıi]|yaraland|yaral[ıi]|kan[ıi]yor|d[üu][şs]t[üu]|bay[ıi]ld|bayg[ıi]n|elektrik [çc]arp|[çc][öo]kt[üu]|[çc][öo]k[üu]yor|tehlike|girmeyin|girmesin|yakla[şs]may[ıi]n|ambulans|itfaiye|kaza (oldu|ge[çc]ir)|s[ıi]k[ıi][şs]t[ıi])/u;
// Başlık: baştaki "acil durum:", "durum" gibi etiketleri at, ilk 8 kelimeyi al
const titleFrom = (text) => cap(text.trim().replace(/^(acil( durum)?|durum|bilgi|not)\s*[:,!.-]*\s*/iu, '').split(/\s+/).slice(0, 8).join(' ').replace(/[.,!]+$/, ''));
// Durum ifadesini mesajın kendisinden çıkar (küçük model sık yanılıyor)
function stateFrom(t, modelState) {
  if (/(bitti|bitirdi|tamamland|tamamlad|haz[ıi]r)/u.test(t)) return 'Tamamlandı';
  if (/([çc]al[ıi][şs]m[ıi]yor|bozul|ar[ıi]za|[çc]al[ıi][şs]m[ıi]yo)/u.test(t)) return 'Arızalı';
  if (/(tamir edildi|d[üu]zeldi|[çc]al[ıi][şs][ıi]yor|devrede)/u.test(t)) return 'Çalışıyor';
  if (/(ba[şs]lad[ıi]|ba[şs]land[ıi])/u.test(t)) return 'Başladı';
  if (/(bekliyor|beklemede|durdu|duruyor)/u.test(t)) return 'Bekliyor';
  const verb = t.split(/\s+/).reverse().find((w) => /(d[ıiuü]|t[ıiuü]|ld[ıiuü]|nd[ıiuü])$/u.test(w) && w.length > 3);
  return verb ? cap(verb.replace(/[.,!]+$/, '')) : cap(modelState || 'Güncellendi');
}
// Alınacak sayılması için mesajda gerçekten "alma" isteği olmalı
const NEED = /(laz[ıi]m|gerek|al[ıi]ns[ıi]n|al[ıi]nacak|al[ıi]nmal[ıi]|sipari[şs]|alal[ıi]m|al[ıi]r m[ıi]s[ıi]n|eksik|ihtiya[çc]|getirin|getirsin|almam[ıi]z|al[ıi]n\b|almak)/u;
const CRITICAL = /(d[üu][şs]t[üu]|gaz|duman|su bast|yaral|k[ıi]r[ıi]l|bay[ıi]l|bayg[ıi]n|yang[ıi]n|patlama|ambulans|nefes|kan[ıi]yor|elektrik çarp|gaz ka[çc])/u;
const cleanItem = (w) => { let x = lc(w); if (x.length > 5) x = x.replace(/(leri|lar[ıi]|ler|lar|y[ıi]|y[iu]|[ıiuü])$/u, ''); return cap(x); };
// Model bir stok/alım türü söylediğinde, mesajda ilgili fiil gerçekten geçmeli (uydurmayı engeller)
const GATE = {
  set: /(kald[ıi]|var|mevcut|duruyor|elimizde)/u,
  add: /(geldi|gelen|koy|getir|ald[ıi]|al[ıi]nd[ıi]|teslim|indirildi|eklendi|depoya)/u,
  remove: /(kulland|kullan[ıi]l|harca|sarf|t[üu]ketti)/u,
  out: /(bitti|kalmad[ıi]|t[üu]kendi|s[ıi]f[ıi]r|yok)/u,
};
const qtyFromBought = (konu, items) => items.find((x) => x.tur === 'alindi' && stem(x.konu) === stem(konu) && x.miktar != null)?.miktar ?? null;
const verbToChange = (v) => (/kald/.test(v) ? 'set' : /geldi/.test(v) ? 'add' : 'remove');

function ruleStock(text) {
  const t = lc(text), out = [];
  for (const m of t.matchAll(new RegExp(`(\\p{L}+)\\s+${NUM}\\s*${UNIT}?\\s+${STOCK_VERB}`, 'gu'))) {
    if (!NOT_ITEM.has(m[1])) out.push({ item: cleanItem(m[1]), change: verbToChange(m[4]), quantity: Number(m[2].replace(',', '.')), unit: m[3] || null });
  }
  for (const m of t.matchAll(new RegExp(`${NUM}\\s*${UNIT}\\s+(\\p{L}+)\\s+${STOCK_VERB}`, 'gu'))) {
    if (!NOT_ITEM.has(m[3])) out.push({ item: cleanItem(m[3]), change: verbToChange(m[4]), quantity: Number(m[1].replace(',', '.')), unit: m[2] });
  }
  for (const m of t.matchAll(/(\p{L}+)\s+(bitti|kalmad[ıi]|t[üu]kendi)/gu)) {
    if (!NOT_ITEM.has(m[1])) out.push({ item: cleanItem(m[1]), change: 'out', quantity: null, unit: null });
  }
  return out;
}

async function analyzeLocal(groupJid, messages) {
  const u = { emergencies_new: [], emergencies_resolved: [], status_updates: [], stock_updates: [], to_buy: [], bought: [], summary: '', notes: [], todos_new: [], todos_done: [] };
  const open = store.openEmergencies();
  const openText = open.length ? open.map((e) => `${e.id}) ${e.title}`).join('\n') : '(yok)';
  const openIds = new Set(open.map((e) => e.id));
  const toBuyOpen = store.listPurchases().filter((p) => p.status === 'alinacak');
  const todosOpen = store.openTodos();
  const same = sameItem;
  // Ürün adlarını mevcut kayıtlarla birleştir (aynı ürün tek satırda kalsın)
  const known = [...store.listStock().map((x) => x.item), ...store.listPurchases().map((x) => x.item)];
  const knownStock = new Set(known);
  known.push(...COMMON_ITEMS);
  const canon = (name) => {
    const nm = singular(name);
    const k = known.find((x) => sameItem(x, nm));
    if (k) return k;
    known.push(nm);
    return nm;
  };
  const pushStock = (s) => {
    const i = u.stock_updates.findIndex((x) => same(x.item, s.item) && x.change === s.change);
    if (i < 0) u.stock_updates.push({ ...s, note: null });
    else if (u.stock_updates[i].quantity == null) u.stock_updates[i] = { ...s, note: null };
  };
  const resolve = (id, m) => { if (openIds.has(id) && !u.emergencies_resolved.some((r) => r.id === id)) u.emergencies_resolved.push({ id, note: `${m.sender}: ${m.text}` }); };

  for (const orig of messages) {
    const m = { ...orig, text: fixTypos(orig.text) };
    if (TRIVIAL.test(m.text.trim())) continue;
    const t = lc(m.text);
    // "yapılacaklara ekle: iskele kontrol edilsin" / sadece "yapılacaklara ekle" (önceki mesaj)
    if (CMD_TODO.test(t) && CMD_VERB.test(t)) {
      const rest = m.text.replace(new RegExp(CMD_TODO.source, 'giu'), ' ').replace(new RegExp(CMD_VERB.source, 'giu'), ' ')
        .split(/\s+/).filter((w) => w && !['lütfen', 'balta', 'bunu', 'şunu', 'de', 'da'].includes(lc(w).replace(/[^\p{L}\d]/gu, ''))).join(' ').replace(/^[\s:,-]+|[\s:,.!-]+$/g, '');
      const prev = lastText.get(groupJid);
      const text = rest.length >= 3 ? todoText(rest) : (prev && m.ts - prev.ts < 30 * 60_000 ? todoText(prev.text) : null);
      if (text) u.todos_new.push({ text, person: m.sender, due: dueString(parseDeadline(m.text)) });
      else u.notes.push(`${m.sender}: "${m.text}" — neyin ekleneceği anlaşılamadı`);
      continue;
    }
    const isCmd = CMD_VERB.test(t) && (CMD_STOCK.test(t) || CMD_BUY.test(t));
    const cmdTarget = isCmd ? (CMD_STOCK.test(t) ? 'stok' : 'liste') : null;
    if (isCmd && onlyCommand(t)) {
      // "stoğa eklensin": ürün adı yok -> bu gruptaki son bahsedilen ürünlere uygula
      const last = lastItems.get(groupJid);
      if (!last || m.ts - last.ts > 30 * 60_000) { u.notes.push(`${m.sender}: "${m.text}" — neyin ekleneceği anlaşılamadı (son 30 dk'da ürün geçmedi)`); continue; }
      for (const x of last.items) {
        if (cmdTarget === 'stok') {
          if (x.stocked) { u.notes.push(`${x.item} zaten stoğa işlenmişti`); continue; }
          pushStock({ item: x.item, change: CMD_REMOVE.test(t) ? 'remove' : 'add', quantity: x.quantity, unit: x.unit });
          x.stocked = true;
        } else if (!u.to_buy.some((y) => same(y.item, x.item))) {
          u.to_buy.push({ item: x.item, quantity: x.quantity != null ? `${x.quantity}${x.unit ? ' ' + x.unit : ''}` : null, person: m.sender, note: null });
        }
      }
      continue;
    }
    const before = { emergencies: u.emergencies_new.length, stock: u.stock_updates.length, buy: u.to_buy.length, bought: u.bought.length };
    const resolvedMsg = RESOLVED.test(t);
    const raw = await ollamaChat(LOCAL_SYSTEM, `AÇIK ACİL DURUMLAR:\n${openText}\n\nMESAJ (${m.sender}): ${m.text}`, LOCAL_SCHEMA);
    if (process.env.BALTA_DEBUG) console.log('[AI-DEBUG]', m.text.slice(0, 40), '=>', JSON.stringify(raw));
    const parsed = Classified.safeParse(raw);
    const items = parsed.success ? parsed.data.bilgiler : [];
    if (!parsed.success) console.warn('[AI] Yerel model yanıtı atlandı:', parsed.error.issues[0]?.message);

    for (const it of items) {
      const lead = (it.konu || '').trim().match(new RegExp(`^${NUM}\\s*${UNIT}?\\s+(.+)$`, 'iu'));
      if (lead) { it.konu = lead[3]; it.miktar ??= Number(lead[1].replace(',', '.')); it.birim ??= lead[2] ? lc(lead[2]) : null; }
      const unitLead = (it.konu || '').trim().match(new RegExp('^' + UNIT + '\\s+(.+)', 'iu'));
      if (unitLead) { it.konu = unitLead[2]; if (!it.birim || !new RegExp('^' + UNIT + '$', 'iu').test(it.birim)) it.birim = lc(unitLead[1]); }
      if (it.birim && /^(piece|pieces|pcs|unit|units|item|items|pc)$/i.test(it.birim)) it.birim = 'adet';
    }
    for (const it of items) {
      let konu = cap((it.konu || '').trim());
      if (!konu) continue;
      if (it.tur.startsWith('stok') || it.tur.startsWith('alin')) konu = canon(konu);
      const qty = it.miktar != null ? `${it.miktar}${it.birim ? ' ' + it.birim : ''}` : null;
      switch (it.tur) {
        case 'acil': {
          if (resolvedMsg) break; // "çözüldü" geçen mesaj yeni acil açmaz
          // Model uydurmasın: mesajda gerçekten tehlike/aciliyet bildiren bir ifade olmalı
          if (!DANGER.test(t) && !CRITICAL.test(t) && !/(acil|imdat|hemen gel|yeti[şs]in|tehlike)/u.test(t)) break;
          if (u.emergencies_new.length > before.emergencies) break; // bir mesajdan en fazla bir acil
          if (konu.length < 4 || lc(konu) === lc(m.sender) || !/\s/.test(konu)) konu = titleFrom(m.text);
          if (open.some((e) => same(e.title, konu))) break; // zaten açık
          if (u.emergencies_new.some((e) => same(e.title, konu))) break;
          u.emergencies_new.push({ title: konu, detail: `${m.sender}: ${m.text}`, severity: CRITICAL.test(t) ? 'kritik' : 'yuksek' });
          break;
        }
        case 'acil_cozuldu': if (resolvedMsg || openIds.has(it.acil_no)) resolve(it.acil_no, m); break;
        case 'durum': {
          // Konu mesajda geçmiyorsa (model uydurduysa) mesajın ilk kelimesini al
          const words = t.split(/[^\p{L}]+/u).filter((w) => w.length >= 2 && !['durum', 'acil', 'bilgi'].includes(w));
          const first = lc(konu.split(/\s+/)[0]);
          if (!words.some((w) => w === first || sameItem(w, first))) { const w3 = words.filter((w) => w.length >= 3); if (!w3.length) break; konu = cleanItem(w3[0]); }
          if (u.status_updates.some((x) => same(x.subject, konu))) break;
          u.status_updates.push({ subject: konu, state: stateFrom(t, it.durum), detail: `${m.sender}: ${m.text}` }); break;
        }
        case 'stok_miktar': if (!GATE.set.test(t)) break; pushStock({ item: konu, change: 'set', quantity: it.miktar, unit: it.birim }); break;
        case 'stok_geldi': if (!GATE.add.test(t)) break; pushStock({ item: konu, change: 'add', quantity: it.miktar ?? qtyFromBought(konu, items), unit: it.birim }); break;
        case 'stok_kullanildi': if (!GATE.remove.test(t)) break; pushStock({ item: konu, change: 'remove', quantity: it.miktar, unit: it.birim }); break;
        case 'stok_bitti': if (!GATE.out.test(t)) break;
          if (/^durum\b/u.test(t) || !known.some((k) => sameItem(k, konu) && knownStock.has(k))) {
            if (/^durum\b/u.test(t)) { if (!u.status_updates.some((x) => same(x.subject, konu))) u.status_updates.push({ subject: konu, state: 'Tamamlandı', detail: `${m.sender}: ${m.text}` }); break; }
          } pushStock({ item: konu, change: 'out', quantity: null, unit: it.birim }); break;
        case 'alinacak': if (!NEED.test(t)) break; if (!u.to_buy.some((x) => same(x.item, konu))) u.to_buy.push({ item: konu, quantity: qty, person: m.sender, note: null }); break;
        case 'alindi': if (!BOUGHT.test(t)) break; if (!u.bought.some((x) => same(x.item, konu))) u.bought.push({ item: konu, quantity: qty, person: m.sender, note: null }); break;
      }
    }

    // Kurallar: stok kalıpları
    for (const r of ruleStock(m.text)) {
      if (r.change === 'out') {
        const isKnown = store.listStock().some((x) => sameItem(x.item, r.item)) || store.listPurchases().some((x) => sameItem(x.item, r.item));
        const modelSaysStock = items.some((it) => (it.tur.startsWith('stok') || it.tur.startsWith('alin')) && sameItem(it.konu || '', r.item)) || NEED.test(t);
        if (/^durum\b/u.test(t) || (!isKnown && !modelSaysStock)) {
          u.stock_updates = u.stock_updates.filter((x) => !(same(x.item, r.item) && x.change === 'out'));
          if (!u.status_updates.some((x) => same(x.subject, r.item))) u.status_updates.push({ subject: r.item, state: 'Tamamlandı', detail: `${m.sender}: ${m.text}` });
          continue;
        }
      }
      pushStock({ ...r, item: canon(r.item) });
    }
    // Tehlike bildiren ama model "acil" demediyse: yine de acil aç
    if (DANGER.test(t) && !resolvedMsg && u.emergencies_new.length === before.emergencies && !open.some((e) => sameItem(e.title.split(/\s+/)[0], titleFrom(m.text).split(/\s+/)[0]))) {
      u.emergencies_new.push({ title: titleFrom(m.text), detail: `${m.sender}: ${m.text}`, severity: CRITICAL.test(t) ? 'kritik' : 'yuksek' });
    }

    // Komut + ürün adı aynı mesajda ("5 torba çimentoyu stoğa ekle", "eldiveni listeye yaz")
    if (isCmd) {
      let found = items.filter((it) => it.konu && (it.tur.startsWith('stok') || it.tur.startsWith('alin')) && !CMD_FILLER.has(lc(it.konu)));
      if (!found.length) {
        const words = t.split(/[^\p{L}\d]+/u).filter((w) => w && !CMD_FILLER.has(w) && !CMD_VERB.test(w) && !/^\d/.test(w) && !new RegExp(`^${UNIT}$`, 'u').test(w));
        const q = t.match(new RegExp(`${NUM}\\s*${UNIT}?`, 'u'));
        if (words.length) found = [{ konu: cleanItem(words.join(' ')), miktar: q ? Number(q[1].replace(',', '.')) : null, birim: q?.[2] || null }];
      }
      // Komut hedefi dışındaki çıkarımları geri al (stoğa ekle -> alınacağa düşmesin, listeye yaz -> stok değişmesin)
      if (cmdTarget === 'stok') { u.to_buy.length = before.buy; u.bought.length = before.bought; }
      if (cmdTarget === 'liste') { u.stock_updates.length = before.stock; u.bought.length = before.bought; }
      for (const it of found) {
        const konu = canon(cap(it.konu.trim()));
        if (cmdTarget === 'stok') pushStock({ item: konu, change: CMD_REMOVE.test(t) ? 'remove' : 'add', quantity: it.miktar, unit: it.birim });
        else if (!u.to_buy.some((y) => same(y.item, konu))) u.to_buy.push({ item: konu, quantity: it.miktar != null ? `${it.miktar}${it.birim ? ' ' + it.birim : ''}` : null, person: m.sender, note: null });
      }
    }

    // Bu mesajda geçen ürünleri hatırla (sonraki "stoğa eklensin" komutu için)
    const mentioned = [
      ...u.stock_updates.slice(before.stock).map((x) => ({ item: x.item, quantity: x.quantity, unit: x.unit, stocked: true })),
      ...u.bought.slice(before.bought).map((x) => ({ item: x.item, ...parseQty(x.quantity), stocked: false })),
      ...u.to_buy.slice(before.buy).map((x) => ({ item: x.item, ...parseQty(x.quantity), stocked: false })),
    ].filter((x, i, a) => a.findIndex((y) => same(y.item, x.item)) === i);
    if (mentioned.length) lastItems.set(groupJid, { ts: m.ts, sender: m.sender, items: mentioned });
    // Kurallar: "aldım/alındı" + alınacaklar listesindeki bir ürünün adı geçiyorsa -> alındı
    if (BOUGHT.test(t)) {
      for (const p of toBuyOpen) {
        if (t.split(/[^\p{L}]+/u).some((w) => sameItem(w, p.item)) && !u.bought.some((x) => same(x.item, p.item))) {
          u.bought.push({ item: p.item, quantity: null, person: m.sender, note: null });
        }
      }
    }
    // Alınan ürün otomatik stoğa girer (aynı mesajda zaten stok kaydı yoksa)
    for (const b of u.bought.slice(before.bought)) {
      if (u.stock_updates.some((x) => same(x.item, b.item))) continue;
      pushStock({ item: b.item, change: 'add', ...parseQty(b.quantity) });
      const li = lastItems.get(groupJid)?.items.find((x) => same(x.item, b.item));
      if (li) li.stocked = true;
    }
    // Yapılacak iş: model "gorev" dediyse ya da kalıp eşleşiyorsa (satın alma/stok olmayan mesajlarda)
    const boughtOrBuy = u.to_buy.length > before.buy || u.bought.length > before.bought || u.stock_updates.length > before.stock;
    const isDone = TODO_DONE.test(t);
    if (!boughtOrBuy && !isDone && !resolvedMsg && !DANGER.test(t) && (TODO.test(t) && (items.some((it) => it.tur === 'gorev') || !items.length || items.every((it) => it.tur === 'gorev' || it.tur === 'durum')))) {
      const text = todoText(m.text);
      if (text.length >= 4 && !u.todos_new.some((x) => lc(x.text) === lc(text))) u.todos_new.push({ text, person: m.sender, due: dueString(parseDeadline(m.text)) });
      u.status_updates = u.status_updates.filter((x) => !x.detail?.endsWith(m.text)); // görev, durum değildir
    }
    // "kalıplar söküldü" -> açık görev "Kalıplar sökülsün" yapıldı
    if (isDone && todosOpen.length) {
      const words = sigWords(m.text);
      for (const td of todosOpen) {
        const tw = sigWords(td.text);
        const hits = tw.filter((w) => words.some((x) => sameItem(x, w) || (x.length >= 4 && w.length >= 4 && x.slice(0, 4) === w.slice(0, 4)))).length;
        if (hits >= Math.min(2, tw.length) && !u.todos_done.some((x) => x.id === td.id)) u.todos_done.push({ id: td.id, text: td.text, note: `${m.sender}: ${m.text}` });
      }
    }
    lastText.set(groupJid, { ts: m.ts, text: m.text });
    // Kurallar: "çözüldü/tamir edildi" + açık acil durumun adı geçiyorsa (veya tek açık acil varsa) -> çözüldü
    if (resolvedMsg && open.length) {
      const words = t.split(/[^\p{L}]+/u).filter((w) => w.length >= 3);
      const hits = open.filter((e) => lc(e.title).split(/\s+/).filter((w) => w.length >= 3).some((w) => words.some((x) => sameItem(x, w))));
      if (hits.length) hits.forEach((e) => resolve(e.id, m));
      else if (open.length === 1) resolve(open[0].id, m);
    }
  }
  return u;
}

// ---------- Anlama modu: 7B ve üstü yerel model mesajı kendisi anlar ----------
// Anahtar kelime aranmaz: model mesajı, önceki mesajları, mevcut kayıtları ve takvimi birlikte okur,
// nereye yazılacağına kendisi karar verir. Kod sadece adları birleştirir, tekrarları ve geçersiz numaraları ayıklar.
const SmartItem = z.object({
  tur: z.enum(['acil', 'acil_cozuldu', 'durum', 'gorev', 'gorev_yapildi', 'gorev_tarih', 'stok_miktar', 'stok_geldi', 'stok_kullanildi', 'stok_bitti', 'alinacak', 'alindi']),
  konu: z.string(),
  durum: z.string().nullable(),
  miktar: z.number().nullable(),
  birim: z.string().nullable(),
  no: z.number().nullable(),
  son_tarih: z.string().nullable(),
  onem: z.enum(['kritik', 'yuksek', 'orta']).nullable(),
});
const Smart = z.object({ anlam: z.string(), kayitlar: z.array(SmartItem) });
// 7B modeller "alinacak" ile "alindi" gibi benzer adları karıştırıyor: modele açık, ayırt edici adlar gösterilir
const ETIKET = {
  acil: 'acil_olay', acil_cozuldu: 'acil_olay_bitti', durum: 'durum', gorev: 'yapilacak_is', gorev_yapildi: 'is_yapildi', gorev_tarih: 'is_tarihi_degisti',
  stok_miktar: 'stokta_kalan_miktar', stok_geldi: 'stoga_giren', stok_kullanildi: 'stoktan_harcanan', stok_bitti: 'stokta_hic_kalmadi',
  alinacak: 'satin_alinmasi_gereken', alindi: 'satin_alindi',
};
const GERI = Object.fromEntries(Object.entries(ETIKET).map(([k, v]) => [v, k]));
const SmartModel = z.object({ anlam: z.string(), kayitlar: z.array(SmartItem.extend({ tur: z.enum(Object.values(ETIKET)) })) });
const SMART_SCHEMA = z.toJSONSchema(SmartModel);
// içerideki biçim -> modelin gördüğü biçim
const toModel = (o) => ({ anlam: o.anlam, kayitlar: o.kayitlar.map((k) => ({ ...k, tur: ETIKET[k.tur] || k.tur })) });

const SMART_SYSTEM = `Sen "Balta Hive"sın: Balta Robotics (FRC robotik takımı) atölyesinin WhatsApp grubunu takip eden asistan. Sana gruptan TEK bir yeni mesaj, ondan önceki birkaç mesaj ve sistemdeki mevcut kayıtlar verilir. Mesajı bir insan gibi anla ve kayıt sistemine ne yazılması gerektiğine karar ver. Mesajda "acil", "stok", "durum", "görev" gibi kelimelerin geçmesi GEREKMEZ; anlamdan çıkar.

Önce "anlam" alanına mesajın ne demek istediğini tek cümleyle yaz, sonra "kayitlar" listesini doldur. Kayıt türleri:
- acil_olay: ŞU AN olan tehlikeli ya da işi durduran ciddi olay (yaralanma, yangın, duman, su basması, gaz/kimyasal kaçağı, elektrik çarpması). onem: kritik (can güvenliği) / yuksek / orta. Bir şeyin acilen alınması gerekmesi acil DEĞİLDİR, satin_alinmasi_gereken'dir. Bozuk bir makine tek başına acil değildir, durum'dur.
- acil_olay_bitti: AÇIK ACİL DURUMLAR listesindeki bir olayın bittiği/çözüldüğü anlaşılıyor. no = o olayın numarası.
- durum: bir makinenin, robotun, parçanın, işin ya da yerin şimdiki durumu (CNC arızalı, robot hazır, atölye kapalı...). konu = neyin durumu, durum = kısa durum (Çalışıyor, Arızalı, Tamamlandı, Devam ediyor, Bekliyor...).
- yapilacak_is: yapılması gereken bir iş, plan, randevu ya da hatırlatma ("pazartesiye kadar şasiyi bitirmemiz lazım", "biri CNC'ye baksın", "yarın 10'da toplantı", "sunumu perşembeye ayarladık", "cumartesi yarışmaya gidiyoruz"). Zamanı belli olan her toplantı, sunum, yarışma, ziyaret de yapilacak_is'tir. konu = işin kısa, düzgün tanımı, emir kipinde ya da isim olarak ("Elektronik panoyu düzenle", "Sponsor sunumu"). son_tarih: mesajda bir zaman varsa TAKVİM'e bakarak YYYY-MM-DD ya da YYYY-MM-DDTHH:MM yaz, yoksa null.
- is_yapildi: AÇIK YAPILACAKLAR listesindeki bir işin yapıldığı anlaşılıyor. no = o işin numarası.
- is_tarihi_degisti: AÇIK YAPILACAKLAR listesindeki bir işin zamanı değişti/ertelendi. no ve yeni son_tarih yaz.
- stokta_kalan_miktar: sayılabilen bir malzemeden/parçadan elde ne kadar KALDIĞI söyleniyor ("3 makara kaldı" -> miktar 3).
- stoga_giren: malzeme/parça geldi, teslim alındı, depoya kondu.
- stoktan_harcanan: malzemeden kullanıldı/harcandı.
- stokta_hic_kalmadi: malzemeden HİÇ kalmadı, sıfır (miktar null).
- satin_alinmasi_gereken: bir şey henüz alınmadı; alınması/sipariş edilmesi gerekiyor ya da eksik.
- satin_alindi: biri bir şeyi ZATEN satın aldı ("aldım", "aldık", "satın aldı"). ALINACAKLAR listesindeyse no = numarası. Alınan şey sayılabilen malzemeyse ayrıca stoga_giren de yaz.

Kurallar:
- Stok sadece sayılabilen sarf malzemesi ve parçalar içindir (vida, somun, motor, kablo, pil, filament, lehim teli...). Makinenin ve robotun durumu stok değil "durum"dur.
- durum sadece ŞU ANKİ hâldir. Gelecekte olması istenen ya da beklenen bir şey ("yarına kadar toplanmış olacak", "cumaya hazır olsun") yapilacak_is'tir, durum değildir.
- "anlam" cümlen ile seçtiğin türler birbirini tutmalı: anlamda "satın aldı" diyorsan tür satin_alindi olur, "3 kaldı" diyorsan stokta_kalan_miktar olur.
- Mesaj öncekilere atıf yapıyorsa ("bunu stoğa ekle", "onu da listeye yaz", "o iş tamam") ÖNCEKİ MESAJLAR'a bakıp neyi kastettiğini bul.
- Listede zaten olan bir şeyi tekrar ekleme; aynı şey için listedeki adı aynen kullan.
- Soru soran, selamlaşan, şaka yapan, sohbet eden mesajlar için kayitlar boş olsun. "Akşam kim kalıyor?" bir görev değildir.
- Mesajda olmayan bir şeyi uydurma. Bir mesaj birden fazla kayıt içerebilir.
- Bilinmeyen alanlara null yaz. Tüm metinler Türkçe olsun.`;

// Örnekler (ayrı bir takvimle; model gün hesabını takvimden öğrensin)
const SHOT_CAL = 'Bugün: 4 Mart 2026 Çarşamba (2026-03-04), saat 15:00.\nÖnümüzdeki günler: Perşembe 2026-03-05, Cuma 2026-03-06, Cumartesi 2026-03-07, Pazar 2026-03-08, Pazartesi 2026-03-09, Salı 2026-03-10, Çarşamba 2026-03-11';
const shotCtx = ({ acil = '(yok)', gorev = '(yok)', alinacak = '(yok)', stok = '(yok)', once = '(yok)' }, msg) =>
  `TAKVİM:\n${SHOT_CAL}\n\nAÇIK ACİL DURUMLAR:\n${acil}\n\nAÇIK YAPILACAKLAR:\n${gorev}\n\nALINACAKLAR:\n${alinacak}\n\nSTOK:\n${stok}\n\nÖNCEKİ MESAJLAR:\n${once}\n\nYENİ MESAJ ${msg}`;
const K = (tur, konu, o = {}) => ({ tur, konu, durum: null, miktar: null, birim: null, no: null, son_tarih: null, onem: null, ...o });
const SMART_SHOTS = [
  [{}, '(Ali, 14:58): cnc nin mili gitmiş galiba ses yapıyo kimse kullanmasın', 'CNC makinesinin mili arızalı, kullanılmamalı.', [K('durum', 'CNC', { durum: 'Arızalı' })]],
  [{}, '(Zeynep, 15:00): pazartesiye kadar şasi kaynaklarını bitirmemiz lazım', 'Şasi kaynakları pazartesiye kadar bitirilmeli.', [K('gorev', 'Şasi kaynaklarını bitir', { son_tarih: '2026-03-09' })]],
  [{ alinacak: '3) Motor (4 adet)' }, '(Mehmet, 15:02): aliexpressten gelen motorlar elimize ulaştı 4 tane', 'Sipariş edilen 4 motor geldi.', [K('alindi', 'Motor', { miktar: 4, birim: 'adet', no: 3 }), K('stok_geldi', 'Motor', { miktar: 4, birim: 'adet' })]],
  [{ stok: 'Lehim teli: 2 rulo' }, '(Can, 15:05): hocam lehim teli kalmamış gibi', 'Lehim teli bitmiş.', [K('stok_bitti', 'Lehim teli')]],
  [{}, '(Ali, 15:03): bumperlar takıldı', 'Bumperlar robota takıldı.', [K('durum', 'Bumper', { durum: 'Takıldı' })]],
  [{}, '(Zeynep, 15:04): yarın sabaha kadar atölye toplanmış olucak', 'Atölyenin yarın sabaha kadar toplanması gerekiyor.', [K('gorev', 'Atölyeyi topla', { son_tarih: '2026-03-05T09:00' })]],
  [{}, '(Burak, 15:05): mentor ziyaretini cuma saat 2ye ayarladık', 'Mentor ziyareti cuma 14:00 olarak planlandı.', [K('gorev', 'Mentor ziyareti', { son_tarih: '2026-03-06T14:00' })]],
  [{}, '(Mehmet, 15:06): 3 tane zip tie paketi aldım', 'Mehmet 3 paket kablo bağı satın aldı.', [K('alindi', 'Kablo bağı', { miktar: 3, birim: 'paket' }), K('stok_geldi', 'Kablo bağı', { miktar: 3, birim: 'paket' })]],
  [{}, '(Ece, 15:06): abi akşam kim kalıyo atölyede', 'Akşam atölyede kimin kalacağını soruyor.', []],
  [{ once: '[15:01] Mehmet: 2 rulo izole bant aldım' }, '(Ayşe, 15:07): bunu stoğa da ekleyin', 'Mehmet\'in aldığı 2 rulo izole bant stoğa eklenmeli.', [K('stok_geldi', 'İzole bant', { miktar: 2, birim: 'rulo' })]],
  [{}, '(Efe, 15:08): elim kesildi kan durmuyo ilk yardım çantası nerde', 'Efe elini kesmiş, kanama duruyor değil, yardım lazım.', [K('acil', 'Efe elini kesti, kanama var', { onem: 'kritik' })]],
  [{ gorev: '5) Şasi kaynaklarını bitir (son tarih 2026-03-09)\n7) Sponsor sunumu (son tarih 2026-03-05)' }, '(Zeynep, 15:10): kaynaklar tamam bitti, sunumu da çarşambaya erteledik', 'Şasi kaynakları bitti, sponsor sunumu çarşambaya ertelendi.', [K('gorev_yapildi', 'Şasi kaynaklarını bitir', { no: 5 }), K('gorev_tarih', 'Sponsor sunumu', { no: 7, son_tarih: '2026-03-11' })]],
  [{ acil: '2) Depoda duman var' }, '(Ali, 15:12): depodaki duman bir kablo yanmış söndürdük sorun yok', 'Depodaki duman kaynağı bulundu ve söndürüldü.', [K('acil_cozuldu', 'Depoda duman var', { no: 2 })]],
  [{}, '(Can, 15:13): 2 tane neo motor daha lazım bir de 40 tane m4 vida', 'İki NEO motor ve 40 M4 vida alınmalı.', [K('alinacak', 'NEO motor', { miktar: 2, birim: 'adet' }), K('alinacak', 'M4 vida', { miktar: 40, birim: 'adet' })]],
].flatMap(([c, msg, anlam, kayitlar]) => [
  { role: 'user', content: shotCtx(c, msg) },
  { role: 'assistant', content: JSON.stringify(toModel({ anlam, kayitlar })) },
]);

// Başlık benzerliği: en az iki anlamlı kelime (kısa başlıkta bir) ortak olmalı
const sigW = (s) => lc(s).split(/[^\p{L}\d]+/u).filter((w) => w.length >= 3);
const simTitle = (a, b) => {
  const A = sigW(a), B = sigW(b);
  if (!A.length || !B.length) return false;
  const hits = A.filter((w) => B.some((x) => sameItem(w, x))).length;
  return hits >= Math.min(2, A.length, B.length);
};
// Sadece gün değiştiyse eski saati koru ("cumaya kaydırdık" -> cuma 16:00)
const keepTime = (due, old) => (due && !due.includes('T') && old?.includes('T') ? `${due}T${old.split('T')[1]}` : due);
const hhmm = (ts) => new Date(ts).toLocaleTimeString('tr-TR', { timeZone: process.env.TZ || 'Europe/Istanbul', hour: '2-digit', minute: '2-digit' });

// Panelden gelen düzeltmeyi doğrula
export function validateOutput(o) { const r = Smart.safeParse(o); return r.success ? r.data : null; }
// Eğitim verisi (sohbet biçiminde JSONL): her örnek = sistem + bağlam + doğru yanıt
export const trainingRecord = (ctx, output) => JSON.stringify({ messages: [
  { role: 'system', content: SMART_SYSTEM }, { role: 'user', content: ctx }, { role: 'assistant', content: JSON.stringify(toModel(typeof output === 'string' ? JSON.parse(output) : output)) }] });
// Öğrenme hafızası: ekibin onayladığı/düzelttiği en benzer örnekler modele gösterilir
const foldWords = (t) => [...new Set(fold(t).split(/[^a-z0-9]+/).filter((w) => w.length >= 3))];
export function similarExamples(text, examples, k = Number(process.env.OGRENME_ORNEK || 4)) {
  const W = foldWords(text);
  if (!W.length) return [];
  return examples.map((e) => {
    const E = foldWords(e.text);
    const hits = W.filter((w) => E.some((x) => x === w || (w.length >= 4 && x.length >= 4 && x.slice(0, 4) === w.slice(0, 4)))).length;
    return { e, score: hits / Math.sqrt(W.length * Math.max(E.length, 1)) + (e.kind === 'duzeltme' ? 0.05 : 0) };
  }).filter((x) => x.score >= 0.25).sort((p, q) => q.score - p.score).slice(0, k).reverse().map((x) => x.e);
}
// Örnek olarak saklanacak bağlam: uzun listeler kısaltılır
export const compactCtx = (ctx) => ctx.split('\n\n').map((sec) => { const l = sec.split('\n'); return l.length > 13 ? [...l.slice(0, 13), '...'].join('\n') : sec; }).join('\n\n');

async function analyzeSmart(groupJid, messages) {
  const examples = store.listExamples();
  const u = { emergencies_new: [], emergencies_resolved: [], status_updates: [], stock_updates: [], to_buy: [], bought: [], summary: '', notes: [], todos_new: [], todos_done: [], todos_due: [] };
  const open = store.openEmergencies();
  const openIds = new Set(open.map((e) => e.id));
  const todosOpen = store.openTodos();
  const todoById = new Map(todosOpen.map((t) => [t.id, t]));
  const toBuyOpen = store.listPurchases().filter((p) => p.status === 'alinacak');
  const statuses = store.listStatuses().filter((s) => s.group_jid === groupJid);
  const known = [...store.listStock().map((x) => x.item), ...store.listPurchases().map((x) => x.item), ...COMMON_ITEMS];
  const canon = (name) => { const nm = singular(name); const k = known.find((x) => sameItem(x, nm)); if (k) return k; known.push(nm); return nm; };
  const pushStock = (s) => {
    const i = u.stock_updates.findIndex((x) => sameItem(x.item, s.item) && x.change === s.change);
    if (i < 0) u.stock_updates.push({ ...s, note: null });
    else if (u.stock_updates[i].quantity == null) u.stock_updates[i] = { ...s, note: null };
  };
  const qtyText = (it) => (it.miktar != null ? `${it.miktar}${it.birim ? ' ' + lc(it.birim) : ''}` : null);

  for (const m of messages) {
    if (TRIVIAL.test(m.text.trim())) continue;
    const stock = store.listStock().slice(0, 60).map((s) => `${s.item}: ${s.quantity ?? '?'} ${s.unit || ''}`.trim());
    const ctx = [
      `TAKVİM:\n${calendarText(new Date(m.ts))}`,
      `AÇIK ACİL DURUMLAR:\n${[...open.filter((e) => !u.emergencies_resolved.some((r) => r.id === e.id)).map((e) => `${e.id}) ${e.title}`), ...u.emergencies_new.map((e) => `yeni) ${e.title}`)].join('\n') || '(yok)'}`,
      `AÇIK YAPILACAKLAR:\n${[...todosOpen.filter((t) => !u.todos_done.some((d) => d.id === t.id)).map((t) => `${t.id}) ${t.text}${t.due ? ` (son tarih ${t.due})` : ''}`), ...u.todos_new.map((t) => `yeni) ${t.text}`)].join('\n') || '(yok)'}`,
      `ALINACAKLAR:\n${[...toBuyOpen.map((p) => `${p.id}) ${p.item}${p.quantity ? ` (${p.quantity})` : ''}`), ...u.to_buy.map((p) => `yeni) ${p.item}`)].join('\n') || '(yok)'}`,
      `STOK:\n${stock.join('\n') || '(yok)'}`,
      `BU GRUBUN DURUMLARI:\n${statuses.slice(0, 40).map((s) => `${s.subject}: ${s.state}`).join('\n') || '(yok)'}`,
      `ÖNCEKİ MESAJLAR:\n${store.messagesBefore(groupJid, m.ts, 6).map((x) => `[${hhmm(x.ts)}] ${x.sender}: ${x.text}`).join('\n') || '(yok)'}`,
      `YENİ MESAJ (${m.sender}, ${hhmm(m.ts)}): ${m.text}`,
    ].join('\n\n');
    const learned = similarExamples(m.text, examples).flatMap((e) => [{ role: 'user', content: e.ctx }, { role: 'assistant', content: JSON.stringify(toModel(JSON.parse(e.output))) }]);
    let raw = await ollamaChat(SMART_SYSTEM, ctx, SMART_SCHEMA, [...SMART_SHOTS, ...learned], Number(process.env.OLLAMA_CTX || 8192));
    let pm = SmartModel.safeParse(raw);
    if (!pm.success) { console.warn('[AI] Model yanıtı atlandı:', pm.error.issues[0]?.message); continue; }
    // Uydurma engeli: stok/durum/alım kaydının konusu mesajda (ya da numarasıyla verilen kayıtta) geçmeli.
    // Yazım hatasına dayanıklı: kelimelerin ilk 4 harfi yeter ("tornavda" ~ "Tornavida").
    const msgFold = fold(m.text);
    const inMsg = (konu) => foldWords(konu || '').some((w) => msgFold.includes(w.slice(0, 4)));
    const keep = (k) => {
      const t = GERI[k.tur];
      if (!['durum', 'stok_miktar', 'stok_geldi', 'stok_kullanildi', 'stok_bitti', 'alinacak'].includes(t) && !(t === 'alindi' && !k.no)) return true;
      return inMsg(k.konu);
    };
    parsed0: {
      const before = raw?.kayitlar?.length ?? 0;
      pm.data.kayitlar = pm.data.kayitlar.filter(keep);
      // Model sadece eski kayıtları kopyaladıysa bağlam kafasını karıştırmıştır: mesajı listeler olmadan bir kez daha sor
      if (before > 0 && pm.data.kayitlar.length === 0) {
        const ctx2 = [`TAKVİM:\n${calendarText(new Date(m.ts))}`, `YENİ MESAJ (${m.sender}, ${hhmm(m.ts)}): ${m.text}`].join('\n\n');
        const raw2 = await ollamaChat(SMART_SYSTEM, ctx2, SMART_SCHEMA, SMART_SHOTS, Number(process.env.OLLAMA_CTX || 8192));
        const pm2 = SmartModel.safeParse(raw2);
        if (pm2.success) { pm2.data.kayitlar = pm2.data.kayitlar.filter(keep); if (pm2.data.kayitlar.length) { pm = pm2; raw = raw2; console.log('[AI] Bağlamsız ikinci deneme kullanıldı:', m.text.slice(0, 60)); } }
      }
      if (pm.data.kayitlar.length < before) console.log('[AI] Mesajda geçmeyen konu atlandı:', m.text.slice(0, 60), '->', raw.kayitlar.filter((k) => !pm.data.kayitlar.includes(k)).map((k) => k.konu).join(', '));
    }
    const parsed = { data: { anlam: pm.data.anlam, kayitlar: pm.data.kayitlar.map((k) => ({ ...k, tur: GERI[k.tur] })) } };
    // Modelin kendi verdiği bilgilerle çelişen etiketleri düzelt (kelime aramadan, mantıkla)
    for (const k of parsed.data.kayitlar) {
      if (k.tur === 'stok_bitti' && k.miktar > 0) k.tur = 'stok_miktar';      // "bitti" ama miktar 3 -> 3 kaldı
      if (k.tur === 'stok_miktar' && k.miktar === 0) { k.tur = 'stok_bitti'; k.miktar = null; }
      if (k.tur === 'gorev' && k.no && todoById.has(k.no)) k.tur = k.son_tarih ? 'gorev_tarih' : 'gorev_yapildi';
      // Zamanı olan ya da gelecekte olacak bir "durum" aslında yapılacak iştir ("yarına kadar atölye toplanmış olacak")
      if (k.tur === 'durum' && (k.son_tarih || /(a|e)ca(k|ğ)|(u|ü)ca(k|ğ)|ıcak|icek|malı|meli|sın$|sin$/i.test(k.durum || ''))) {
        k.tur = 'gorev';
        k.konu = [k.konu, (k.durum || '').toLocaleLowerCase('tr')].filter(Boolean).join(' ');
        k.durum = null;
      }
    }
    const { anlam, kayitlar } = parsed.data;
    if (process.env.BALTA_DEBUG) console.log('[AI-DEBUG]', m.text.slice(0, 50), '=>', anlam, JSON.stringify(kayitlar));
    const detail = `${m.sender}: ${m.text}`;
    const dueFromText = dueString(parseDeadline(m.text, new Date(m.ts)));
    let acilThisMsg = false;

    for (const it of kayitlar) {
      // "4 adet motor" gibi miktarın konuya karışmasını düzelt
      if (it.tur === 'durum' || it.tur === 'gorev') it.miktar = null; // "3D yazıcı"daki 3 miktar değildir
      let konu = (it.konu || '').trim();
      if (/^(stok|alin)/.test(it.tur)) konu = konu.replace(/^[\d.,]+\s+/, (q) => { if (it.miktar == null) it.miktar = Number(q.replace(',', '.')); return ''; });
      const ul = konu.match(new RegExp('^' + UNIT + '\\s+(.+)', 'iu'));
      if (ul) { konu = ul[2]; it.birim ??= lc(ul[1]); }
      konu = cap(konu).slice(0, 140);
      if (!konu && !['acil_cozuldu', 'gorev_yapildi', 'gorev_tarih', 'alindi'].includes(it.tur)) continue;
      switch (it.tur) {
        case 'acil': {
          if (acilThisMsg) break;
          if (open.some((e) => !u.emergencies_resolved.some((r) => r.id === e.id) && simTitle(e.title, konu)) || u.emergencies_new.some((e) => simTitle(e.title, konu))) break;
          u.emergencies_new.push({ title: konu.slice(0, 80), detail, severity: it.onem || 'yuksek' });
          acilThisMsg = true; break;
        }
        case 'acil_cozuldu': {
          const e = openIds.has(it.no) ? open.find((x) => x.id === it.no) : open.find((x) => konu && simTitle(x.title, konu));
          if (e && !u.emergencies_resolved.some((r) => r.id === e.id)) u.emergencies_resolved.push({ id: e.id, note: detail });
          break;
        }
        case 'durum': {
          const subject = statuses.find((s) => sameItem(s.subject, konu))?.subject || konu;
          const i = u.status_updates.findIndex((s) => sameItem(s.subject, subject));
          const rec = { subject, state: cap((it.durum || 'Güncellendi').trim()).slice(0, 60), detail };
          if (i >= 0) u.status_updates[i] = rec; else u.status_updates.push(rec);
          break;
        }
        case 'gorev': {
          const due = dueFromText || cleanDue(it.son_tarih, new Date(m.ts));
          it.son_tarih = due; // saklanan sonuçta kodun hesapladığı tarih görünsün
          const ex = todosOpen.find((t) => simTitle(t.text, konu));
          if (ex) { const d2 = keepTime(due, ex.due); if (d2 && d2 !== ex.due) u.todos_due.push({ id: ex.id, text: ex.text, due: d2 }); break; }
          if (!u.todos_new.some((t) => simTitle(t.text, konu))) u.todos_new.push({ text: konu, person: m.sender, due });
          break;
        }
        case 'gorev_yapildi': {
          const t = todoById.get(it.no) || todosOpen.find((x) => konu && simTitle(x.text, konu));
          if (t && !u.todos_done.some((d) => d.id === t.id)) u.todos_done.push({ id: t.id, text: t.text, note: detail });
          break;
        }
        case 'gorev_tarih': {
          const t = todoById.get(it.no) || todosOpen.find((x) => konu && simTitle(x.text, konu));
          const due = t ? keepTime(dueFromText || cleanDue(it.son_tarih, new Date(m.ts)), t.due) : null;
          it.son_tarih = due || null;
          if (t && due && due !== t.due) u.todos_due.push({ id: t.id, text: t.text, due });
          break;
        }
        case 'stok_miktar': if (it.miktar != null) pushStock({ item: canon(konu), change: 'set', quantity: it.miktar, unit: it.birim ? lc(it.birim) : null }); break;
        case 'stok_geldi': pushStock({ item: canon(konu), change: 'add', quantity: it.miktar, unit: it.birim ? lc(it.birim) : null }); break;
        case 'stok_kullanildi': pushStock({ item: canon(konu), change: 'remove', quantity: it.miktar, unit: it.birim ? lc(it.birim) : null }); break;
        case 'stok_bitti': pushStock({ item: canon(konu), change: 'out', quantity: null, unit: null }); break;
        case 'alinacak': {
          const item = canon(konu);
          if (toBuyOpen.some((p) => sameItem(p.item, item)) || u.to_buy.some((p) => sameItem(p.item, item))) break;
          u.to_buy.push({ item, quantity: qtyText(it), person: m.sender, note: null });
          break;
        }
        case 'alindi': {
          const p = toBuyOpen.find((x) => x.id === it.no);
          const item = p ? p.item : konu ? canon(konu) : null;
          if (!item || u.bought.some((x) => sameItem(x.item, item))) break;
          u.bought.push({ item, quantity: qtyText(it) || p?.quantity || null, person: m.sender, note: null });
          // Alınan şey stoğa da girer (model ayrıca "stok_geldi" demediyse)
          if (!kayitlar.some((k) => k.tur === 'stok_geldi' && sameItem(k.konu || '', item))) pushStock({ item, change: 'add', ...parseQty(qtyText(it) || p?.quantity) });
          break;
        }
      }
    }
    if (m.id) store.saveAiResult(m.id, compactCtx(ctx), { anlam, kayitlar }); // panelde onay/düzeltme için (tarihler kesinleşmiş hâliyle)
  }
  return u;
}

// ---------- İsteğe bağlı, ücretli: Claude API ----------
async function analyzeClaude(prompt) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const { zodOutputFormat } = await import('@anthropic-ai/sdk/helpers/zod');
  const response = await (client ??= new Anthropic()).messages.parse({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort: EFFORT, format: zodOutputFormat(Update) },
    messages: [{ role: 'user', content: prompt }],
  });

  if (response.stop_reason === 'refusal') {
    throw new Error(`Model isteği reddetti (${response.stop_details?.category ?? 'bilinmiyor'})`);
  }
  if (!response.parsed_output) throw new Error(`Yanıt çözümlenemedi (stop_reason: ${response.stop_reason})`);
  return response.parsed_output;
}

// ---------- Rütbeler: yönetim komutları ----------
// Silme, stok miktarını düzeltme, acil kapatma ve açık komutlar ("stoğa ekle", "listeye yaz",
// "yapılacaklara ekle") sadece WhatsApp Admin / Workshop Admin'den kabul edilir.
// Diğer üyelerin normal mesajları ("5 torba çimento aldım", "eldiven lazım") eskisi gibi işlenir.
const ADM_DEL = /(?<!\p{L})(sil|silin|silinsin|silelim|kald[ıi]r|kald[ıi]r[ıi]n|kald[ıi]r[ıi]ls[ıi]n|[çc][ıi]kar|[çc][ıi]kar[ıi]n|[çc][ıi]kart|[çc][ıi]kart[ıi]n|[çc][ıi]kar[ıi]ls[ıi]n)(?!\p{L})/u;
const ADM_CLOSE = /(?<!\p{L})(kapat|kapat[ıi]n|kapat[ıi]ls[ıi]n|kapatal[ıi]m|kapand[ıi])(?!\p{L})/u;
const ADM_SET = /(?<!\p{L})(olsun|g[üu]ncelle\p{L}*|d[üu]zelt\p{L}*|ayarla\p{L}*)(?!\p{L})/u;
const T_ACIL = /(?<!\p{L})acil\p{L}*/u;
const T_STOCK = /(?<!\p{L})(sto[kğg]\p{L}*|envanter\p{L}*)/u;
const T_BUY = /(?<!\p{L})(al[ıi]nacak\p{L}*|liste\p{L}*|al[ıi][şs]veri[şs]\p{L}*)/u;
const T_TODO = /(?<!\p{L})(yap[ıi]lacak\p{L}*|g[öo]rev\p{L}*|to ?do)/u;
const T_STATUS = /(?<!\p{L})durum\p{L}*/u;
const ADM_FILLER = new Set(['lütfen', 'balta', 'bunu', 'şunu', 'onu', 'de', 'da', 've', 'olarak', 'diye', 'kaydını', 'kaydı', 'kayıt', 'kayıttan', 'kayıtlardan', 'hepsini', 'tamamen', 'artık', 'bu', 'şu', 'o', 'den', 'dan', 'ten', 'tan']);
const nameWords = (t) => t.split(/[^\p{L}\d]+/u).filter((w) => w && !ADM_FILLER.has(w) && !/^\d/.test(w) &&
  ![ADM_DEL, ADM_CLOSE, ADM_SET, T_ACIL, T_STOCK, T_BUY, T_TODO, T_STATUS].some((r) => r.test(w)) && !new RegExp(`^${UNIT}$`, 'u').test(w));
// Kayıtlar içinde isimle eşleşeni bul: tam bir tane çıkarsa onu döner, birden fazlaysa 'cok'
function pick(words, records, nameOf) {
  if (!words.length) return records.length === 1 ? records[0] : (records.length ? 'cok' : null);
  const scored = records.map((r) => {
    const parts = lc(nameOf(r)).split(/[^\p{L}\d]+/u).filter((x) => x.length >= 2);
    return { r, s: words.filter((w) => w.length >= 2 && parts.some((p) => sameItem(p, w))).length };
  }).filter((x) => x.s > 0).sort((x, y) => y.s - x.s);
  if (!scored.length) return null;
  if (scored.length > 1 && scored[0].s === scored[1].s) return 'cok';
  return scored[0].r;
}
function adminCommand(t) {
  const del = ADM_DEL.test(t), close = ADM_CLOSE.test(t), set = ADM_SET.test(t);
  const words = nameWords(t);
  if (T_ACIL.test(t) && (close || del)) return { kind: 'acil_kapat', words };
  if (T_STOCK.test(t) && set) {
    const m = t.match(new RegExp(`${NUM}\\s*${UNIT}?`, 'u'));
    if (m) return { kind: 'stok_ayarla', words, quantity: Number(m[1].replace(',', '.')), unit: m[2] || null };
  }
  if (!del) return null;
  // Stokta "çıkar" miktar düşmek anlamına da gelir; kayıt silme sadece "sil/kaldır" ile ve miktarsız
  if (T_STOCK.test(t)) return /(?<!\p{L})(sil|silin|silinsin|silelim|kald[ıi]r\p{L}*)(?!\p{L})/u.test(t) && !/\d/.test(t) ? { kind: 'stok_sil', words } : null;
  if (T_TODO.test(t)) return { kind: 'gorev_sil', words };
  if (T_BUY.test(t)) return { kind: 'liste_sil', words };
  if (T_STATUS.test(t)) return { kind: 'durum_sil', words };
  return null;
}
const isExplicitCommand = (t) => (CMD_TODO.test(t) && CMD_VERB.test(t)) || (CMD_VERB.test(t) && (CMD_STOCK.test(t) || CMD_BUY.test(t)));

export function adminPrepass(messages) {
  const rest = [], ops = [], notes = [];
  for (const orig of messages) {
    const text = fixTypos(orig.text);
    const t = lc(text);
    const cmd = adminCommand(t);
    const explicit = !cmd && isExplicitCommand(t);
    if (!cmd && !explicit) { rest.push(orig); continue; }
    const role = store.waRoleOf(orig.sender_jid, orig.sender_alt);
    if (!store.CONTROL_ROLES.includes(role)) {
      notes.push(`⛔ ${orig.sender}: "${orig.text}" — bu komutu sadece Admin veya Workshop Admin verebilir, yok sayıldı`);
      continue;
    }
    if (explicit) { rest.push(orig); continue; } // yetkili: normal komut akışına devam
    const by = `${orig.sender} (${store.ROLES[role]})`;
    const miss = (what) => notes.push(`🛡 ${by}: "${orig.text}" — ${what}`);
    if (cmd.kind === 'acil_kapat') {
      const e = pick(cmd.words, store.openEmergencies(), (x) => x.title);
      if (e === 'cok') miss('birden fazla açık acil var, hangisi olduğunu yazın');
      else if (!e) miss('kapatılacak açık acil bulunamadı');
      else ops.push({ kind: cmd.kind, id: e.id, label: e.title, by, note: `${orig.sender}: ${orig.text}` });
    } else if (cmd.kind === 'stok_ayarla') {
      const s = pick(cmd.words, store.listStock(), (x) => x.item);
      const item = s && s !== 'cok' ? s.item : cmd.words.length ? singular(cmd.words.join(' ')) : null;
      if (s === 'cok' || !item) miss('hangi ürün olduğu anlaşılamadı');
      else ops.push({ kind: cmd.kind, item, quantity: cmd.quantity, unit: cmd.unit, label: `${item} = ${cmd.quantity}${cmd.unit ? ' ' + cmd.unit : ''}`, by });
    } else {
      const [list, nameOf, what] = {
        stok_sil: [store.listStock(), (x) => x.item, 'stokta'],
        liste_sil: [store.listPurchases().filter((p) => p.status === 'alinacak'), (x) => x.item, 'alınacaklarda'],
        gorev_sil: [store.openTodos(), (x) => x.text, 'yapılacaklarda'],
        durum_sil: [store.listStatuses(), (x) => x.subject, 'durumlarda'],
      }[cmd.kind];
      const r = cmd.words.length ? pick(cmd.words, list, nameOf) : null;
      if (r === 'cok') miss(`${what} birden fazla eşleşen kayıt var, daha açık yazın`);
      else if (!r) miss(`${what} böyle bir kayıt bulunamadı`);
      else ops.push({ kind: cmd.kind, id: r.id, label: nameOf(r), by });
    }
  }
  return { rest, ops, notes };
}

// Analiz sonucunu veritabanına uygular, yapılanların listesini döner
export function apply(groupJid, u) {
  const done = [];
  for (const e of u.emergencies_new) { store.addEmergency(groupJid, e); done.push(['acil', `🚨 ${e.title} — ${e.detail}`]); }
  for (const e of u.emergencies_resolved) { store.resolveEmergency(e.id, e.note); done.push(['cozuldu', `✅ Acil #${e.id} çözüldü: ${e.note}`]); }
  for (const s of u.status_updates) { store.upsertStatus(groupJid, s); done.push(['durum', `${s.subject}: ${s.state}`]); }
  for (const s of u.stock_updates) { store.applyStock(s); done.push(['stok', `${s.item} (${s.change}${s.quantity != null ? ' ' + s.quantity : ''})`]); }
  // Minimumun altına düşen ürünler kendiliğinden alınacaklara girer
  for (const s of u.stock_updates) if (!u.to_buy.some((p) => sameItem(p.item, s.item)) && store.lowStockToBuy(groupJid, s.item)) done.push(['alinacak', `🛒 ${s.item} (stok azaldı, otomatik)`]);
  for (const p of u.to_buy) { store.addToBuy(groupJid, p); done.push(['alinacak', `🛒 ${p.item}${p.quantity ? ' x' + p.quantity : ''}`]); }
  for (const td of u.todos_new || []) { if (store.addTodo(groupJid, td)) done.push(['gorev', `📝 Yapılacak: ${td.text}${td.due ? ' — son tarih: ' + dueLabel(td.due) : ''}`]); }
  for (const td of u.todos_due || []) { store.setTodoDue(td.id, td.due); done.push(['gorev', `⏰ ${td.text}: son tarih ${td.due ? dueLabel(td.due) : 'kaldırıldı'}`]); }
  for (const td of u.todos_done || []) { store.setTodoDone(td.id, true, td.note); done.push(['gorev_yapildi', `☑ Yapıldı: ${td.text}`]); }
  for (const p of u.bought) { store.markBought(groupJid, p); done.push(['alindi', `✔ Alındı: ${p.item}`]); }
  for (const op of u.admin_ops || []) {
    const msg = {
      acil_kapat: () => { store.resolveEmergency(op.id, op.note); return `acil kapatıldı: ${op.label}`; },
      stok_ayarla: () => { store.applyStock({ item: op.item, change: 'set', quantity: op.quantity, unit: op.unit }); return `stok düzeltildi: ${op.label}`; },
      stok_sil: () => { store.deleteStock(op.id); return `stoktan silindi: ${op.label}`; },
      liste_sil: () => { store.deletePurchase(op.id); return `alınacaklardan silindi: ${op.label}`; },
      gorev_sil: () => { store.deleteTodo(op.id); return `yapılacaklardan silindi: ${op.label}`; },
      durum_sil: () => { store.deleteStatus(op.id); return `durum silindi: ${op.label}`; },
    }[op.kind]();
    done.push(['yetki', `🛡 ${op.by}: ${msg}`]);
  }
  if (u.summary) done.push(['ozet', u.summary]);
  for (const n of u.notes || []) done.push(['bilgi', n]);
  for (const [kind, text] of done) store.addLog(groupJid, kind, text);
  return done;
}

// ---------- Balta'ya sor: kayıtlara dayanarak soru yanıtlar (sadece okur, hiçbir şey değiştirmez) ----------
const Cevap = z.object({ cevap: z.string() });
const SOR_SYSTEM = `Sen "Balta Hive"sın: Balta Robotics (FRC robotik takımı) atölyesinin kayıt asistanı. Sana sistemdeki güncel kayıtlar ve bir soru verilir.
Soruyu SADECE bu kayıtlara bakarak, kısa ve doğal Türkçe ile yanıtla (en fazla 4 cümle ya da kısa bir liste). Kayıtlarda olmayan bir şeyi uydurma; bilgi yoksa "Kayıtlarda bu bilgi yok." de.
Tarihleri kendin hesaplama: her işin yanında "GECİKTİ", "BUGÜN", "YARIN", "N gün sonra" gibi hazır etiketler var, onları kullan. Bölüm adlarını ve süslü parantezleri cevaba yazma.
Yorum, tahmin ya da tavsiye ekleme; sadece kayıtlarda yazanı söyle. Kayıtta miktar yoksa miktar söyleme. Soru alınacakları soruyorsa sadece ALINACAKLAR listesine bak.`;
const SOR_SHOTS = [
  { role: 'user', content: 'BUGÜN: Çarşamba 4 Mart 2026, saat 15:00\n\nYAPILACAKLAR:\n- Şasiyi kaynakla — Ali (son tarih 3 Mart Salı; GECİKTİ: süresi 1 gün önce doldu)\n- Sunum provası (son tarih 4 Mart Çarşamba 17:00; BUGÜN)\n\nSTOK:\n- Somun: elde 50 adet var\n\nSORU: bugün ne var' },
  { role: 'assistant', content: JSON.stringify({ cevap: 'Bugün saat 17:00\'de sunum provası var. Ayrıca Ali\'nin şasi kaynağı 1 gün gecikti.' }) },
  { role: 'user', content: 'BUGÜN: Çarşamba 4 Mart 2026, saat 15:00\n\nSTOK:\n- Somun: elde 50 adet var\n- Pil: elde 7 adet var (azaldı)\n- Lehim teli: HİÇ KALMADI\n\nALINACAKLAR:\n- Pil\n\nSORU: kaç somun var, pil durumu ne' },
  { role: 'assistant', content: JSON.stringify({ cevap: 'Stokta 50 adet somun var. Pil azaldı, elde 7 adet kaldı ve alınacaklar listesinde.' }) },
];
const gunFark = (due, now) => {
  const t = nowParts(now); const [y, m, d] = due.slice(0, 10).split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(t.y, t.m - 1, t.d)) / 864e5);
};
const relLabel = (n) => (n < 0 ? `GECİKTİ: süresi ${-n} gün önce doldu` : n === 0 ? 'BUGÜN' : n === 1 ? 'YARIN' : `${n} gün sonra`);
export async function askBalta(question) {
  if (PROVIDER !== 'ollama') throw new Error('Balta\'ya sor sadece yerel modelle çalışır');
  const st = { stock: store.listStock(), todos: store.listTodos(), buy: store.listPurchases(), statuses: store.listStatuses(), open: store.openEmergencies() };
  const now = new Date(), t = nowParts(now);
  const GUN = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
  const AY = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
  const bugun = `${GUN[new Date(Date.UTC(t.y, t.m - 1, t.d)).getUTCDay()]} ${t.d} ${AY[t.m - 1]} ${t.y}, saat ${String(t.hh).padStart(2, '0')}:${String(t.mm).padStart(2, '0')}`;
  const todoLine = (x) => `- ${x.text}${x.person ? ' — ' + x.person : ''}${x.due ? ` (son tarih ${dueLabel(x.due)}; ${relLabel(gunFark(x.due, now))})` : ''}`;
  const open = st.todos.filter((x) => x.status !== 'yapildi'), doneT = st.todos.filter((x) => x.status === 'yapildi').slice(0, 15);
  const ctx = [
    `BUGÜN: ${bugun}`,
    `AÇIK ACİL DURUMLAR:\n${st.open.map((e) => `- ${e.title} (${e.severity})`).join('\n') || '(yok)'}`,
    `YAPILACAKLAR:\n${open.slice(0, 50).map(todoLine).join('\n') || '(yok)'}`,
    `YAKINDA YAPILMIŞ İŞLER:\n${doneT.map((x) => '- ' + x.text).join('\n') || '(yok)'}`,
    `ALINACAKLAR:\n${st.buy.filter((p) => p.status === 'alinacak').slice(0, 40).map((p) => `- ${p.item}${p.quantity ? ' ' + p.quantity : ''}${p.person ? ' — ' + p.person : ''}`).join('\n') || '(yok)'}`,
    `ALINANLAR:\n${st.buy.filter((p) => p.status === 'alindi').slice(0, 30).map((p) => `- ${p.item}${p.quantity ? ' ' + p.quantity : ''}${p.person ? ' — ' + p.person : ''}`).join('\n') || '(yok)'}`,
    `STOK:\n${st.stock.map((s) => `- ${s.item}: ${s.quantity === 0 ? 'HİÇ KALMADI' : s.quantity == null ? 'miktar bilinmiyor' : 'elde ' + s.quantity + ' ' + (s.unit || '') + ' var'}${s.min_qty != null && s.quantity > 0 && s.quantity <= s.min_qty ? ' (azaldı)' : ''}`).join('\n') || '(yok)'}`,
    `DURUMLAR:\n${st.statuses.slice(0, 40).map((s) => `- ${s.subject}: ${s.state}`).join('\n') || '(yok)'}`,
    `SORU: ${String(question).slice(0, 400)}`,
  ].join('\n\n');
  const raw = await ollamaChat(SOR_SYSTEM, ctx, z.toJSONSchema(Cevap), SOR_SHOTS, Number(process.env.OLLAMA_CTX || 8192));
  const r = Cevap.safeParse(raw);
  if (!r.success) throw new Error('Model geçerli bir cevap vermedi');
  return r.data.cevap.replace(/\{[A-ZÇĞİÖŞÜ ]+\}\s*/g, '').trim();
}
