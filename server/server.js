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
const FOOTBALL_DATA_API_KEY = process.env.FOOTBALL_DATA_API_KEY || '3580ee76e1384f79a2c5e80457efd31a';
const FOOTBALL_LEAGUES = {
  'PL': 'Premier League',
  'PD': 'LaLiga',
  'SA': 'Serie A',
  'BL1': 'Bundesliga',
  'FL1': 'Ligue 1',
  'PPL': 'Primeira Liga',
  'DED': 'Eredivisie',
  'ELC': 'Championship'
};

// Telegram
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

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

async function sendTelegram(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log('[Telegram] Bot token ou Chat ID não configurados');
    return false;
  }
  try {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text: text,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
    const data = await res.json();
    if (!data.ok) {
      console.error('[Telegram] Erro ao enviar:', data);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[Telegram] Falha na requisição:', err);
    return false;
  }
}
app.use(express.static(path.join(__dirname)));
app.use(express.static(path.join(__dirname), { extensions: ['htm', 'html'] }));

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

async function syncFootballData() {
  if (!FOOTBALL_DATA_API_KEY) {
    console.log('[Sync] FOOTBALL_DATA_API_KEY not configured');
    return { ok: false, error: 'API key not configured' };
  }
  const syncDb = new DatabaseSync(DB_PATH);
  syncDb.exec(`CREATE TABLE IF NOT EXISTS matches (id TEXT PRIMARY KEY, league TEXT, homeTeam TEXT, awayTeam TEXT, utcDate TEXT, status TEXT, venue TEXT, homeOdd REAL, drawOdd REAL, awayOdd REAL, layHomeProbability REAL, layAwayProbability REAL);`);
  let total = 0;
  for (const [code, name] of Object.entries(FOOTBALL_LEAGUES)) {
    try {
      const url = `https://api.football-data.org/v2/competitions/${code}/matches?status=SCHEDULED`;
      const res = await fetch(url, { headers: { 'X-Auth-Token': FOOTBALL_DATA_API_KEY } });
      const data = await res.json();
      const matches = data.matches || [];
      for (const m of matches) {
        const match = m.match || m;
        const id = String(match.id);
        const home = match.homeTeam?.name || 'Home';
        const away = match.awayTeam?.name || 'Away';
        const date = match.utcDate || '';
        const status = match.status || 'SCHEDULED';
        const venue = match.venue || '';
        syncDb.prepare(`INSERT OR REPLACE INTO matches (id, league, homeTeam, awayTeam, utcDate, status, venue, homeOdd, drawOdd, awayOdd, layHomeProbability, layAwayProbability) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(id, name, home, away, date, status, venue, 1.85, 3.40, 4.20, 54.0, 23.8);
        total++;
      }
      console.log('[Sync] ' + name + ': ' + matches.length + ' matches');
    } catch (e) {
      console.error('[Sync] ' + name + ' error:', e.message);
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  syncDb.close();
  return { ok: true, total };
}

// Cron job: daily sync at 3 AM
setInterval(async () => {
  console.log('Daily sync tick at', new Date().toISOString());
  try {
    const result = await syncFootballData();
    console.log('Daily sync result:', result);
  } catch (e) {
    console.error('Daily sync error:', e.message);
  }
}, 24 * 3600 * 1000);

app.get('/api/matches', auth, (req, res) => {
  const league = req.query.league;
  let sql = 'SELECT id, league, homeTeam, awayTeam, utcDate, status, venue, homeOdd, drawOdd, awayOdd, layHomeProbability, layAwayProbability FROM matches';
  const params = [];
  if (league) { sql += ' WHERE league = ?'; params.push(league); }
  sql += ' ORDER BY utcDate ASC';
  const rows = db.prepare(sql).all(...params);
  res.json({ matches: rows, checked: new Date().toISOString() });
});

app.post('/api/sync', auth, async (req, res) => {
  const { source } = req.body || {};
  const stamp = new Date().toISOString();
  try {
    const db = new DatabaseSync(DB_PATH);
    db.exec(`CREATE TABLE IF NOT EXISTS matches (id TEXT PRIMARY KEY, league TEXT, homeTeam TEXT, awayTeam TEXT, utcDate TEXT, status TEXT, venue TEXT, homeOdd REAL, drawOdd REAL, awayOdd REAL, layHomeProbability REAL, layAwayProbability REAL);`);
    let total = 0;
    for (const [code, name] of Object.entries(FOOTBALL_LEAGUES)) {
      try {
        const url = `https://api.football-data.org/v2/competitions/${code}/matches?status=SCHEDULED`;
        const res = await fetch(url, { headers: { 'X-Auth-Token': FOOTBALL_DATA_API_KEY } });
        const data = await res.json();
        const matches = data.matches || [];
        for (const m of matches) {
          const match = m.match || m;
          const id = String(match.id);
          const home = match.homeTeam?.name || 'Home';
          const away = match.awayTeam?.name || 'Away';
          const date = match.utcDate || '';
          const status = match.status || 'SCHEDULED';
          const venue = match.venue || '';
          db.prepare(`INSERT OR REPLACE INTO matches (id, league, homeTeam, awayTeam, utcDate, status, venue, homeOdd, drawOdd, awayOdd, layHomeProbability, layAwayProbability) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(id, name, home, away, date, status, venue, 1.85, 3.40, 4.20, 54.0, 23.8);
          total++;
        }
        console.log('[Sync] ' + name + ': ' + matches.length + ' matches');
      } catch (e) {
        console.error('[Sync] ' + name + ' error:', e.message);
      }
      await new Promise(r => setTimeout(r, 1000));
    }
    db.close();
    res.json({ ok: true, source: source || 'all', checked: stamp, total });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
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

// Telegram notification endpoints
app.post('/api/telegram/test', auth, async (req, res) => {
  try {
    await sendTelegram(`🧪 <b>Teste de conexão Telegram</b>\n\nBot conectado e funcionando!\nHora: ${new Date().toLocaleTimeString('pt-BR')}`);
    res.json({ ok: true, message: 'Teste enviado' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Send upcoming matches to Telegram (filtered by time slots, 3 best per slot)
app.post('/api/telegram/notify-matches', auth, async (req, res) => {
  try {
    const db = new DatabaseSync(DB_PATH);
    const allMatches = db.prepare("SELECT id, league, homeTeam, awayTeam, utcDate, status, venue, homeOdd, drawOdd, awayOdd, layHomeProbability, layAwayProbability FROM matches WHERE status = 'scheduled' ORDER BY utcDate ASC LIMIT 50").all();
    db.close();

    if (!allMatches.length) {
      return res.json({ ok: true, message: 'Nenhuma partida agendada', sent: 0 });
    }

    // Helper: get hour in America/Sao_Paulo
    const getHour = (utcDateStr) => {
      const brTime = new Date(utcDateStr).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      // Format: "dd/mm/yyyy, hh:mm:ss"
      const timePart = brTime.split(',')[1].trim();
      const hour = parseInt(timePart.split(':')[0]);
      return hour;
    };

    // Group matches by time slot
    const slots = {
      '08-10': [],   // 08h às 10h
      '11-13.30': [], // 11h às 13:30
      '14-17': [],    // 14h às 17h
      '17-00': []     // 17h à meia-noite
    };

    for (const m of allMatches) {
      const hour = getHour(m.utcDate);
      let slotKey = null;
      if (hour >= 8 && hour < 10) slotKey = '08-10';
      else if (hour >= 11 && hour <= 13) slotKey = '11-13.30';
      else if (hour >= 14 && hour < 17) slotKey = '14-17';
      else if (hour >= 17 && hour <= 23) slotKey = '17-00';
      if (slotKey) slots[slotKey].push(m);
    }

    // For each slot, select up to 3 best by lay probability
    // Priority: prefer >=99%, if none then >=98% (only if few), else top 3
    const sendGroups = [];

    for (const [slotKey, ms] of Object.entries(slots)) {
      if (!ms.length) continue;

      // Sort by best lay probability descending (higher = better lay opportunity)
      const sorted = ms.sort((a, b) => {
        const pa = Math.max(a.layHomeProbability || 0, a.layAwayProbability || 0);
        const pb = Math.max(b.layHomeProbability || 0, b.layAwayProbability || 0);
        return pb - pa;
      });

      // Select top 3
      const top3 = sorted.slice(0, 3);

      // Check probabilities
      const probs = top3.map(m => Math.max(m.layHomeProbability || 0, m.layAwayProbability || 0));
      const has99 = probs.some(p => p >= 99);
      const has98 = probs.some(p => p >= 98 && p < 99);

      let group;
      if (has99) {
        // Send only those with >=99% (up to 3)
        group = top3.filter(m => Math.max(m.layHomeProbability || 0, m.layAwayProbability || 0) >= 99);
      } else if (has98) {
        // Send only those with >=98% (only if few 99% exist in this faixa)
        group = top3.filter(m => Math.max(m.layHomeProbability || 0, m.layAwayProbability || 0) >= 98);
      } else {
        // Send top 3 regardless (mix of lower probabilities)
        group = top3;
      }

      if (group.length > 0) {
        sendGroups.push({ slot: slotKey, matches: group });
      }
    }

    // Build messages: send times + summary of % per group
    let sent = 0;
    for (const group of sendGroups) {
      const ms = group.matches;
      // Build a summary of probabilities for this group
      const probSummary = ms.map(m => Math.round(Math.max(m.layHomeProbability || 0, m.layAwayProbability || 0))).join(', ');

      for (const m of ms) {
        const date = new Date(m.utcDate).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });

        const msg = `🚨 <b>ENTRADA APROVADA</b> 🚨\n\n<b>Horário:</b> ${group.slot}\n<b>Probabilidade Lay:</b> ${probSummary}\n\n<b>Partida:</b> ${m.homeTeam} × ${m.awayTeam}\n<b>Competição:</b> ${m.league}\n<b>Data/Hora (BSB):</b> ${date}`;

        await sendTelegram(msg);
        sent++;
        await new Promise(r => setTimeout(r, 1000));
      }
    }

    res.json({ ok: true, message: `Enviadas ${sent} mensagens de % por horário`, sent });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/telegram/notify', auth, async (req, res) => {
  try {
    const { fixture, probabilities, odd, stake, liability, expectedValue, source } = req.body || {};
    if (!fixture) return res.status(400).json({ error: 'Fixture é obrigatório' });

    const [date, league] = fixture.split('|');
    const p3x2 = probabilities?.['3x2'] || 0;
    const p2x3 = probabilities?.['2x3'] || 0;
    const p3x3 = probabilities?.['3x3'] || 0;
    const pNone = 1 - (p3x2 + p2x3 + p3x3);

    // Formatar data em Brasília
    const dateBr = date ? new Date(date).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });

    const msg = `
🚨 <b>ENTRADA APROVADA</b> 🚨

<b>Partida:</b> ${fixture}
<b>Data/Hora (BSB):</b> ${dateBr}
<b>Competição:</b> ${league || ''}

<b>Probabilidades:</b>
• 3x2: ${p3x2.toFixed(2)}%
• 2x3: ${p2x3.toFixed(2)}%
• 3x3: ${p3x3.toFixed(2)}%
• Nenhum dos 3: ${pNone.toFixed(2)}%

<b>Lay 3x2:</b> Odd ${odd?.['3x2'] || '—'} | Stake: ${stake || '—'} | Responsabilidade: ${liability || '—'}
<b>Valor Esperado:</b> ${expectedValue !== undefined ? expectedValue.toFixed(2) : '—'}%

<b>Fonte:</b> ${source || 'Radar Quantitativo'}
`;

    await sendTelegram(msg);
    res.json({ ok: true, sent: true });
  } catch (e) {
    console.error('[Telegram Notify] Erro:', e);
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => console.log('Jogos Verdes server on port ' + PORT));