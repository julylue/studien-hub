// GitHub-Workflow: vertont fehlende Sprechtexte des Lernkurses mit ElevenLabs und legt sie
// verschlüsselt unter kurs/vo/<hash>.bin ab (AES-256-GCM: 12 Byte IV + Chiffre + Tag).
// Liest die Aufträge aus kurs/vo/jobs.enc (verschlüsselt mit SHA-256 des API-Schlüssels).
// Hält eine Reserve an Credits für die Karten-App frei und hört rechtzeitig vor dem Zeitlimit auf.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const KEY = process.env.ELEVENLABS_API_KEY;
// Verteilung (Julys Wunsch 12.11.: Karten-App hat Vorrang, Kurs-Vertonung über den Monat streuen):
// - CARD_MONTH Credits pro Abrechnungsmonat gehören der Karten-App; davon bleibt immer der Anteil für die
//   restlichen Tage des Monats plus FLOOR frei.
// - Der Kurs bekommt pro Tag höchstens (Monatskontingent - CARD_MONTH) / 30.
const CARD_MONTH = +(process.env.CARD_MONTH || 15000);
const FLOOR = +(process.env.FLOOR || 2000);
const MAX_MIN = +(process.env.MAX_MIN || 40);           // Laufzeit in Minuten
const COST = 0.25;                                      // Credits pro Zeichen (Flash ca. 0,2, mit Puffer)
const DIR = 'kurs/vo';
if (!KEY) { console.log('Kein ELEVENLABS_API_KEY hinterlegt, nichts zu tun.'); process.exit(0); }

const t0 = Date.now();
const enc = JSON.parse(fs.readFileSync(path.join(DIR, 'jobs.enc'), 'utf8'));
let job;
try {
  const k = crypto.createHash('sha256').update(KEY).digest(), d = Buffer.from(enc.data, 'base64');
  const dc = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(enc.iv, 'base64')); dc.setAuthTag(d.subarray(d.length - 16));
  job = JSON.parse(Buffer.concat([dc.update(d.subarray(0, d.length - 16)), dc.final()]).toString('utf8'));
} catch (e) { console.error('jobs.enc passt nicht zum Schlüssel (Schlüssel gewechselt? build-voice.js neu laufen lassen).'); process.exit(1); }
const audioKey = Buffer.from(job.key, 'base64');

const have = new Set(fs.readdirSync(DIR).filter(f => f.endsWith('.bin')).map(f => f.slice(0, -4)));
const want = new Set(job.items.map(i => i.h));

let sub = null;
async function credits() {
  const r = await fetch('https://api.elevenlabs.io/v1/user/subscription', { headers: { 'xi-api-key': KEY } });
  if (!r.ok) throw new Error('subscription ' + r.status + ' ' + (await r.text()).slice(0, 200));
  sub = await r.json(); return sub.character_limit - sub.character_count;
}
async function tts(text) {
  for (let a = 0; a < 4; a++) {
    const r = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + job.voiceId + '?output_format=' + job.fmt, {
      method: 'POST', headers: { 'xi-api-key': KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, model_id: job.model, language_code: 'de' })
    });
    if (r.ok) return Buffer.from(await r.arrayBuffer());
    const msg = (await r.text()).slice(0, 300);
    if (r.status === 429 || r.status >= 500) { await new Promise(res => setTimeout(res, 5000 * (a + 1))); continue; }
    throw new Error('tts ' + r.status + ' ' + msg);
  }
  throw new Error('tts: zu viele Fehlversuche');
}
function seal(buf) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', audioKey, iv);
  return Buffer.concat([iv, c.update(buf), c.final(), c.getAuthTag()]);
}

// Vor dem Bezahlen: schon erzeugte Aufnahmen aus dem ElevenLabs-Verlauf holen (kostet keine Credits).
// Rettet Aufnahmen, wenn ein früherer Lauf sie erzeugt, aber nicht speichern konnte.
async function recoverFromHistory() {
  const missing = new Map(job.items.filter(i => !have.has(i.h)).map(i => [i.t, i.h]));
  let got = 0, seen = 0, after = '';
  for (let page = 0; page < 40 && missing.size; page++) {
    const r = await fetch('https://api.elevenlabs.io/v1/history?page_size=1000&voice_id=' + job.voiceId + (after ? '&start_after_history_item_id=' + after : ''), { headers: { 'xi-api-key': KEY } });
    if (!r.ok) { console.log('Verlauf nicht lesbar:', r.status, (await r.text()).slice(0, 150)); return got; }
    const j = await r.json(); const hist = j.history || []; seen += hist.length;
    for (const it of hist) {
      const h = missing.get(it.text); if (!h) continue;
      const a = await fetch('https://api.elevenlabs.io/v1/history/' + it.history_item_id + '/audio', { headers: { 'xi-api-key': KEY } });
      if (!a.ok) continue;
      fs.writeFileSync(path.join(DIR, h + '.bin'), seal(Buffer.from(await a.arrayBuffer())));
      have.add(h); missing.delete(it.text); got++;
    }
    if (!j.has_more || !hist.length) break; after = hist[hist.length - 1].history_item_id;
  }
  console.log('Aus dem Verlauf geholt:', got, 'von', got + missing.size, 'fehlenden (Verlaufseinträge gelesen:', seen + ')');
  return got;
}
await recoverFromHistory();
if (process.env.RECOVER_ONLY === '1') {
  const files = [...have].filter(h => want.has(h)).sort();
  fs.writeFileSync(path.join(DIR, 'manifest.json'), JSON.stringify({ files }) + '\n');
  console.log('Nur Rettung: ', files.length, 'von', job.items.length, 'vorhanden');
  process.exit(0);
}
let left = await credits();
const daysLeft = Math.max(0, (sub.next_character_count_reset_unix * 1000 - Date.now()) / 86400000);
const RESERVE = Math.round(FLOOR + CARD_MONTH * Math.min(30, daysLeft) / 30);
let budget = Math.max(0, Math.min((sub.character_limit - CARD_MONTH) / 30, left - RESERVE));
// FULL=1 (Julys Wunsch 07.12.2026): kein Tagesdeckel, es wird alles bis zur Reserve für die Karten-App verbraucht.
if (process.env.FULL === '1') budget = Math.max(0, left - RESERVE);
console.log('Credits frei:', left, '· Tage bis Neustart:', daysLeft.toFixed(1), '· Reserve Karten-App:', RESERVE, '· Budget heute:', Math.round(budget), '· Aufträge:', job.items.length, '· schon vorhanden:', [...have].filter(h => want.has(h)).length);
let made = 0, chars = 0, stop = '';
for (const it of job.items) {
  if (have.has(it.h)) continue;
  if (Date.now() - t0 > MAX_MIN * 60000) { stop = 'Zeitlimit'; break; }
  if (it.t.length * COST > budget || left - it.t.length * COST < RESERVE) { stop = 'Tagesbudget oder Reserve erreicht'; break; }
  const mp3 = await tts(it.t);
  fs.writeFileSync(path.join(DIR, it.h + '.bin'), seal(mp3));
  have.add(it.h); made++; chars += it.t.length; budget -= it.t.length * 0.2;
  if (made % 20 === 0) { left = await credits(); console.log(made, 'neu, Credits frei:', left); }
  else left -= it.t.length * 0.2;
}
let removed = 0;
for (const h of have) if (!want.has(h)) { fs.unlinkSync(path.join(DIR, h + '.bin')); have.delete(h); removed++; }
const files = [...have].filter(h => want.has(h)).sort();
fs.writeFileSync(path.join(DIR, 'manifest.json'), JSON.stringify({ files }) + '\n');
const open = job.items.filter(i => !have.has(i.h));
console.log(`Fertig: ${made} neu (${chars} Zeichen), ${removed} entfernt, ${files.length} von ${job.items.length} vertont, offen ${open.length} (${open.reduce((a, i) => a + i.t.length, 0)} Zeichen)` + (stop ? ' · Stopp: ' + stop : ''));
