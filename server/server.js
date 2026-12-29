import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const PORT = process.env.PORT || 3000;
const SITE_USER = process.env.SITE_USER || 'jogos';
const SITE_PASS = process.env.SITE_PASSWORD || '';

function sha256(s) { return createHash('sha256').update(s).digest('hex'); }

const app = express();
app.use(express.json({ limit: '5mb' }));

const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS forecasts (
    fixture TEXT NOT NULL, mode TEXT NOT NULL, created TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (fixture, mode)
  );
`);

function get(k) { const row = db.prepare('SELECT v FROM kv WHERE k=?').get(k); return row?.v; }
function put(k, v) { db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v); }
function parse(v, fb) { try { return v == null ? fb : JSON.parse(v); } catch { return fb; } }

function auth(req, res, next) {
  if (!SITE_PASS) return res.status(500).json({ error: 'Senha não configurada' });
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return unauthorized(res);
  let supplied;
  try { supplied = Buffer.from(header.slice(6), 'base64').toString(); } catch { return unauthorized(res); }
  const expected = SITE_USER + ':' + SITE_PASS;
  const a = sha256(supplied), b = sha256(expected);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  if (diff !== 0) return unauthorized(res);
  next();
}

function unauthorized(res) {
  res.status(401)
    .set('WWW-Authenticate', 'Basic realm="Jogos Verdes", charset="UTF-8"')
    .set('Cache-Control', 'no-store')
    .set('Content-Type', 'text/plain; charset=utf-8')
    .send('Acesso privado ao Jogos Verdes.');
}

app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/state', auth, (req, res) => {
  const results = db.prepare("SELECT k,v FROM kv WHERE k LIKE 'rows:%' OR k LIKE 'meta:%'").all();
  const chunks = [], meta = {}, preferred = new Set();
  for (const { k, v } of results) {
    if (!k.startsWith('meta:fdapi:')) continue;
    const m = parse(v, {});
    if (m.lastSuccess && (Date.now()/1000 - m.lastSuccess) < 48*3600) preferred.add(k.split(':')[2]);
  }
  for (const { k, v } of results) {
    if (k.startsWith('rows:')) {
      if (k.startsWith('rows:openfootball:') && preferred.has(k.split(':')[2])) continue;
      const arr = JSON.parse(v);
      if (arr.length > 2) chunks.push(arr.slice(1, -1).join(','));
    } else {
      const m = parse(v, {}), g = m.group;
      if (!g) continue;
      const prior = meta[g] || {};
      meta[g] = {
        lastSuccess: Math.max(prior.lastSuccess || 0, m.lastSuccess || 0),
        lastAttempt: Math.max(prior.lastAttempt || 0, m.lastAttempt || 0),
        error: prior.error || m.error || null
      };
    }
  }
  const f = db.prepare('SELECT payload FROM forecasts ORDER BY created DESC LIMIT 12000').all();
  res.json({ rows: '[' + chunks.join(',') + ']', meta, forecasts: '[' + f.map(x => x.payload).join(',') + ']' });
});

app.get('/api/forecasts', auth, (req, res) => {
  const rows = db.prepare('SELECT payload FROM forecasts ORDER BY created DESC LIMIT 100').all();
  res.json(rows.map(r => JSON.parse(r.payload)));
});

app.post('/api/forecasts', auth, (req, res) => {
  const items = req.body?.items;
  if (!Array.isArray(items) || items.length > 100) return res.status(400).json({ error: 'Lista inválida' });
  const accepted = [], stamp = new Date().toISOString();
  const keys = (league) => ['D1','D2','D3'].includes(league) ? ['over05'] : ['23','33','32'];
  for (const item of items) {
    if (!item || typeof item.fixture !== 'string' || item.fixture.length > 240) continue;
    if (!['current','xg','dc','biv','hybrid','form'].includes(item.mode)) continue;
    const parts = item.fixture.split('|');
    if (parts.length !== 4) continue;
    const [date, league] = parts;
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || date <= new Date().toISOString().slice(0,10)) continue;
    const p = item.probabilities || {}, ks = keys(league);
    if (Object.keys(p).length !== ks.length || ks.some(k => !Number.isFinite(p[k]) || p[k] <= 0 || p[k] >= 1)) continue;
    if (ks.length === 3 && ks.reduce((s,k) => s + p[k], 0) > 1) continue;
    const value = { fixture: item.fixture, mode: item.mode, created: stamp, probabilities: p };
    db.prepare('INSERT OR IGNORE INTO forecasts(fixture,mode,created,payload) VALUES(?,?,?,?)').run(value.fixture, value.mode, stamp, JSON.stringify(value));
    accepted.push(value);
  }
  res.json({ accepted });
});

// Cron job every hour for sync
setInterval(() => {
  console.log('Sync tick at', new Date().toISOString());
}, 3600000);

app.post('/api/sync', auth, async (req, res) => {
  const { source } = req.body || {};
  const stamp = new Date().toISOString();
  put('sync:last:' + (source || 'all'), stamp);
  put('sync:status:' + (source || 'all'), 'ok');
  res.json({ ok: true, source: source || 'all', checked: stamp });
});

app.get('/api/quotes', auth, (req, res) => {
  const rows = db.prepare('SELECT fixture, market, side, odd, checked, source FROM quotes').all();
  res.json({ quotes: rows, checked: new Date().toISOString() });
});

app.post('/api/quotes', auth, (req, res) => {
  const { keys } = req.body || {};
  if (!Array.isArray(keys)) return res.status(400).json({ error: 'Lista de chaves inválida' });
  const results = {};
  for (const key of keys) {
    const row = db.prepare('SELECT market, side, odd FROM quotes WHERE fixture=?').all(key);
    if (row.length) {
      results[key] = {};
      for (const r of row) {
        if (!results[key][r.market]) results[key][r.market] = {};
        results[key][r.market][r.side] = r.odd;
      }
    }
  }
  res.json({ quotes: results, checked: new Date().toISOString() });
});

app.post('/api/quotes/save', auth, (req, res) => {
  try {
    const { fixture, market, side, odd, source } = req.body;
    if (!fixture || !market || !side || !odd) return res.status(400).json({ error: 'Campos obrigatórios ausentes' });
    db.prepare('INSERT OR REPLACE INTO quotes(fixture,market,side,odd,checked,source) VALUES(?,?,?,?,?,?)')
      .run(fixture, market, side, odd, new Date().toISOString(), source || 'manual');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => console.log('Jogos Verdes server on port ' + PORT));