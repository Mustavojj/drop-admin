import express from 'express';
import cors from 'cors';
import path from 'path';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { fileURLToPath } from 'url';
import { Pool } from 'pg';
import dotenv from 'dotenv';
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  message: { error: 'Too many requests, please try again later.' }
});

app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, '.')));
app.use('/api/', limiter);

const IS_PROD = process.env.NODE_ENV === 'production';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: IS_PROD ? { rejectUnauthorized: false } : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
});

pool.on('error', (err) => {
  console.error('❌ Unexpected PostgreSQL pool error:', err.message);
});

(async () => {
  try {
    const client = await pool.connect();
    await client.query('SELECT NOW()');
    client.release();
    console.log('✅ Database connected successfully!');
  } catch (err) {
    console.error('❌ Database connection failed:', err.message);
    console.error('Make sure DATABASE_URL is set correctly.');
  }
})();

async function dbQuery(text, params = []) {
  try {
    const result = await pool.query(text, params);
    return result;
  } catch (error) {
    console.error('❌ DB Query Error:', error.message, '| Query:', text, '| Params:', params);
    throw error;
  }
}

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '12345';
const SESSION_TTL_MS = 15 * 60 * 1000;
const PAYOUTS_CHANNEL = '@kopr_payo';
const BROADCAST_CONCURRENCY = 5;
const BROADCAST_DELAY_MS = 50;

const sessions = new Map();

function getCurrentTime() {
  return Date.now();
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeFloat(v, decimals = 5) {
  const n = parseFloat(v);
  if (isNaN(n)) return 0;
  return parseFloat(n.toFixed(decimals));
}

function safeInt(v) {
  const n = parseInt(v);
  if (isNaN(n)) return 0;
  return n;
}

function createSession(ip) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  sessions.set(token, { ip, expiresAt, createdAt: Date.now() });
  return { token, expiresAt };
}
function validateSession(token) {
  if (!token) return false;
  const s = sessions.get(token);
  if (!s) return false;
  if (s.expiresAt < Date.now()) { sessions.delete(token); return false; }
  return true;
}
function requireAdmin(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!validateSession(token)) {
    return res.status(401).json({ success: false, error: 'Session expired or invalid' });
  }
  req._adminToken = token;
  next();
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessions) if (v.expiresAt < now) sessions.delete(k);
}, 60 * 1000);

function logError(endpoint, error, extra = {}) {
  console.error(`[${endpoint}] FAILED:`, error?.message || error, JSON.stringify(extra));
}
function validateUserId(userId) {
  const id = Number(userId);
  return !isNaN(id) && id > 0;
}
function validateNumber(v, min = 0, max = Infinity) { return typeof v === 'number' && v >= min && v <= max; }

class OxaPay {
  constructor({ apiKey, sandbox }) {
    this.apiKey = apiKey;
    this.baseUrl = sandbox ? 'https://sandbox.oxapay.com/v1' : 'https://api.oxapay.com/v1';
  }
  async request(endpoint, payload) {
    const url = `${this.baseUrl}${endpoint}`;
    const headers = {
      'payout_api_key': this.apiKey,
      'Content-Type': 'application/json'
    };
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await response.text();
    let result;
    try { result = JSON.parse(text); } catch { throw new Error('Invalid response from OxaPay: ' + text); }
    if (!response.ok || result.status !== 200) {
      throw new Error(result.message || result.error || `HTTP ${response.status}`);
    }
    return result;
  }
  async createPayout(data) {
    const payload = {
      address: data.toAddress,
      amount: data.amount,
      currency: data.currency || 'GRAM',
      network: data.network || 'TON',
      description: data.description || 'Withdrawal'
    };
    const result = await this.request('/payout', payload);
    const trackId = result?.data?.track_id || result?.track_id;
    const status = result?.data?.status || result?.status || 'processing';
    const txHash = result?.data?.tx_hash || result?.tx_hash || null;
    return { ...result, trackId: trackId || 'N/A', status, txHash, success: true };
  }
  async getPayoutStatus(trackId) {
    const url = `${this.baseUrl}/payout/${trackId}`;
    const headers = { 'payout_api_key': this.apiKey, 'Content-Type': 'application/json' };
    const response = await fetch(url, { method: 'GET', headers });
    const text = await response.text();
    let result;
    try { result = JSON.parse(text); } catch { throw new Error('Invalid response from OxaPay: ' + text); }
    if (!response.ok || result.status !== 200) {
      throw new Error(result.message || result.error || `HTTP ${response.status}`);
    }
    return result;
  }
}

function getOxaPay() {
  const apiKey = process.env.OXAPAY_API_KEY;
  if (!apiKey) throw new Error('OXAPAY_API_KEY missing');
  return new OxaPay({ apiKey, sandbox: process.env.NODE_ENV !== 'production' });
}

function sendTelegramMessage(chatId, text, options = {}) {
  if (!process.env.BOT_TOKEN) return Promise.resolve({ ok: false });
  return fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, ...options })
  }).then(r => r.json()).catch(() => ({ ok: false }));
}

async function sendPayoutsChannelMessage(text, replyMarkup = null) {
  if (!process.env.BOT_TOKEN) return;
  try {
    const payload = {
      chat_id: PAYOUTS_CHANNEL,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    const res = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!data.ok) console.error('[payoutsChannel] failed:', data.description);
  } catch (e) {
    console.error('[sendPayoutsChannelMessage] error:', e.message);
  }
}

async function getUserDisplayName(userId) {
  try {
    const result = await dbQuery('SELECT first_name FROM users WHERE id = $1 LIMIT 1', [userId]);
    let name = (result.rows[0]?.first_name || 'User').trim();
    if (!name) name = 'User';
    if (name.length > 15) name = name.slice(0, 15) + '…';
    return name;
  } catch {
    return 'User';
  }
}

function buildExplorerMarkup(txHash) {
  const rows = [];
  if (txHash) {
    rows.push([{ text: 'View on explorer', url: `https://tonscan.org/tx/${txHash}` }]);
  }
  rows.push([{ text: 'Open KOP Miner', url: 'https://t.me/KOP333BOT/app' }]);
  return { inline_keyboard: rows };
}

async function processWithdrawalPayout(w) {
  const userId = w.user_id;
  try {
    if (w.status === 'completed') return { ok: true, skipped: true, reason: 'already completed' };
    if (!w.wallet || !w.wallet.startsWith('UQ') || w.wallet.length < 20) {
      await dbQuery('UPDATE withdrawals SET status = $1 WHERE id = $2', ['failed', w.id]);
      console.error(`[payout] invalid wallet for withdrawal ${w.id}:`, w.wallet);
      return { ok: false, reason: 'invalid wallet' };
    }
    const amount = safeFloat(w.gram_amount, 5);
    if (!amount || amount <= 0) {
      await dbQuery('UPDATE withdrawals SET status = $1 WHERE id = $2', ['failed', w.id]);
      console.error(`[payout] invalid amount for withdrawal ${w.id}:`, w.gram_amount);
      return { ok: false, reason: 'invalid amount' };
    }
    const oxa = getOxaPay();
    const payout = await oxa.createPayout({
      toAddress: w.wallet,
      amount,
      currency: 'GRAM',
      network: 'TON',
      description: `KOP payout #${w.id} for user ${userId}`
    });
    if (!payout.success) {
      await dbQuery('UPDATE withdrawals SET status = $1 WHERE id = $2', ['failed', w.id]);
      console.error(`[payout] OxaPay failed for withdrawal ${w.id}:`, payout.message);
      return { ok: false, reason: payout.message || 'payout failed' };
    }
    const trackId = payout.trackId || 'N/A';
    const txHash = payout.txHash || null;
    const newStatus = payout.status || 'processing';
    await dbQuery(
      'UPDATE withdrawals SET status = $1, tx_id = $2, tx_hash = $3 WHERE id = $4',
      [newStatus === 'processing' ? 'processing' : 'completed', trackId, txHash, w.id]
    );

    const net = safeFloat(w.gram_amount || w.amount, 5);
    const displayName = await getUserDisplayName(userId);
    const channelLines = [
      '🆕 <b>New Withdrawal Request!</b>',
      '',
      `<b>- User:</b> ${esc(displayName)}`,
      `<b>- Amount: ${safeFloat(net, 4).toFixed(4)} GRAM</b>`,
      `<b>- Network: TONCOIN</b>`,
      `<b>- Status: ${newStatus === 'processing' ? 'Processing' : 'Confirmed'}</b>`,
      '',
      '🚀 <b>Keep working to earn more</b>'
    ];
    
    return { ok: true, trackId, txHash, status: newStatus };
  } catch (e) {
    console.error(`[payout] exception for withdrawal ${w.id}:`, e.message, e.stack);
    await dbQuery('UPDATE withdrawals SET status = $1 WHERE id = $2', ['failed', w.id]);
    return { ok: false, reason: e.message };
  }
}

async function checkPendingWithdrawals() {
  try {
    const result = await dbQuery(
      "SELECT * FROM withdrawals WHERE status IN ('pending', 'processing') LIMIT 50"
    );
    const withdrawals = result.rows;
    if (!withdrawals || withdrawals.length === 0) {
      return { success: true, checked: 0, updated: 0, failed: 0, results: [], message: 'No pending or processing withdrawals' };
    }

    const oxa = getOxaPay();
    const results = [];
    let updatedCount = 0;
    let failCount = 0;

    for (const w of withdrawals) {
      const item = { id: w.id, user_id: w.user_id, prev_status: w.status, new_status: null, tx_hash: null, note: '' };
      try {
        if (!w.tx_id || w.tx_id === 'N/A' || w.tx_id === 'MANUAL') {
          item.note = 'skipped (no tx_id)';
          results.push(item);
          continue;
        }

        const result = await oxa.getPayoutStatus(w.tx_id);
        const data = result?.data || result || {};
        const rawStatus = data.status || result?.status;
        const txHash = data.tx_hash || data.txHash || w.tx_hash || null;
        if (!rawStatus && !txHash) {
          item.note = 'skipped (no status/hash)';
          results.push(item);
          continue;
        }

        const successStatuses = ['completed', 'done', 'paid', 'confirmed', 'confirming'];
        const failStatuses = ['failed', 'rejected', 'canceled', 'cancelled'];
        const isSuccess = successStatuses.includes(rawStatus);
        const isFail = failStatuses.includes(rawStatus);

        const updates = {};
        if (isSuccess) updates.status = 'completed';
        else if (isFail) updates.status = 'failed';
        else if (rawStatus && rawStatus !== w.status) updates.status = rawStatus;
        if (txHash && txHash !== w.tx_hash) updates.tx_hash = txHash;

        if (Object.keys(updates).length === 0) {
          item.note = 'no change';
          results.push(item);
          continue;
        }

        const setClauses = Object.keys(updates).map((k, i) => `${k} = $${i + 1}`).join(', ');
        const values = Object.values(updates);
        values.push(w.id);
        await dbQuery(`UPDATE withdrawals SET ${setClauses} WHERE id = $${values.length}`, values);
        updatedCount++;
        item.new_status = updates.status || w.status;
        item.tx_hash = txHash || null;
        console.log(`[checkPendingWithdrawals] #${w.id} → ${item.new_status}`);

        const amountTotal = safeFloat(w.amount, 5);
        const fee = safeFloat(w.fees, 5);
        const net = safeFloat(w.gram_amount || Math.max(0, amountTotal - fee), 5);

        if (isSuccess) {
          const finalHash = updates.tx_hash || txHash || w.tx_hash || null;
          const userLines = [
            '✅ <b>Your Withdrawal Approved!</b>',
            '',
            `<b>-> Amount: ${safeFloat(net, 4).toFixed(4)} GRAM</b>`,
            `<b>-> Network: TONCOIN</b>`,
            `<b>-> Status: Confirmed</b>`,
            '',
            '👀 <b>Keep working to earn more!</b>'
          ];
          const userMarkup = buildExplorerMarkup(finalHash);
          await sendTelegramMessage(w.user_id, userLines.join('\n'), {
            parse_mode: 'HTML',
            ...(userMarkup ? { reply_markup: userMarkup } : {})
          });

          const displayName = await getUserDisplayName(w.user_id);
          const channelLines = [
            '★ <b>New Withdrawal Request!</b>',
            '',
            `<b>-> User:</b> ${esc(displayName)}`,
            `<b>-> Amount: ${safeFloat(net, 4).toFixed(4)} GRAM</b>`,
            `<b>-> Network: TONCOIN</b>`,
            '<b>-> Status: Confirmed</b>',
            '',
            '✦ <b>Keep working to earn $KOP</b>'
          ];
          await sendPayoutsChannelMessage(channelLines.join('\n'), buildExplorerMarkup(finalHash));
        } else if (isFail) {
          failCount++;
          
        }
        results.push(item);
      } catch (e) {
        item.note = 'error: ' + e.message;
        results.push(item);
        console.error(`[checkPendingWithdrawals] payout ${w.id} error:`, e.message);
      }
    }

    return { success: true, checked: withdrawals.length, updated: updatedCount, failed: failCount, results };
  } catch (e) {
    console.error('[checkPendingWithdrawals] outer error:', e.message);
    return { success: false, error: e.message, checked: 0, updated: 0, failed: 0, results: [] };
  }
}

app.get('/api/check-withdrawals', async (req, res) => {
  const secret = process.env.MANUAL_CHECK_KEY || 'change-me';
  if (req.query.key !== secret) {
    return res.status(403).json({ success: false, error: 'Forbidden' });
  }
  const startedAt = Date.now();
  const result = await checkPendingWithdrawals();
  return res.json({
    ...result,
    duration_ms: Date.now() - startedAt,
    triggered_at: new Date().toISOString()
  });
});

app.post('/api/admin/auth', async (req, res) => {
  try {
    const { password } = req.body || {};
    const ip = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    if (!password || typeof password !== 'string') {
      return res.status(400).json({ success: false, error: 'Password required' });
    }
    const a = Buffer.from(String(password));
    const b = Buffer.from(String(ADMIN_PASSWORD));
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!ok) {
      console.warn('[admin/auth] Failed attempt from IP', ip);
      return res.status(401).json({ success: false, error: 'Invalid password' });
    }
    const { token, expiresAt } = createSession(ip);
    console.log('[admin/auth] Login OK from IP', ip);
    res.json({ success: true, token, expiresAt });
  } catch (e) {
    logError('/api/admin/auth', e);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/admin/logout', requireAdmin, (req, res) => {
  sessions.delete(req._adminToken);
  res.json({ success: true });
});

app.post('/api/admin/stats', requireAdmin, async (req, res) => {
  try {
    const totalUsersResult = await dbQuery('SELECT COUNT(*)::int AS count FROM users');
    const verifiedUsersResult = await dbQuery('SELECT COUNT(*)::int AS count FROM users WHERE verified = true');
    const totalTasksResult = await dbQuery('SELECT COUNT(*)::int AS count FROM tasks');
    const totalWithdrawalsResult = await dbQuery('SELECT COUNT(*)::int AS count FROM withdrawals');
    const eligibleResult = await dbQuery('SELECT COUNT(*)::int AS count FROM users WHERE kopra_balance >= 50000');
    const pendingWdResult = await dbQuery("SELECT COUNT(*)::int AS count FROM withdrawals WHERE status = 'pending'");
    res.json({ success: true, data: {
      totalUsers: totalUsersResult.rows[0]?.count || 0,
      verifiedUsers: verifiedUsersResult.rows[0]?.count || 0,
      totalTasks: totalTasksResult.rows[0]?.count || 0,
      totalWithdrawals: totalWithdrawalsResult.rows[0]?.count || 0,
      eligibleUsers: eligibleResult.rows[0]?.count || 0,
      pendingWithdrawals: pendingWdResult.rows[0]?.count || 0
    }});
  } catch (e) { logError('/api/admin/stats', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/users/search', requireAdmin, async (req, res) => {
  try {
    const { query } = req.body || {};
    if (!query || typeof query !== 'string' || !query.trim()) {
      return res.status(400).json({ success: false, error: 'Query required' });
    }
    const q = query.trim();
    const cols = 'id, first_name, username, photo_url, gram_balance, kopra_balance, verified, total_referrals, verified_referrals, total_tasks_completed, referral_gram_earnings, state';
    let users = [];
    if (/^\d+$/.test(q)) {
      const result = await dbQuery(`SELECT ${cols} FROM users WHERE id = $1 LIMIT 20`, [parseInt(q)]);
      users = result.rows || [];
    } else {
      const term = '%' + q.replace('@', '') + '%';
      const result = await dbQuery(
        `SELECT ${cols} FROM users WHERE first_name ILIKE $1 OR username ILIKE $1 LIMIT 20`,
        [term]
      );
      users = result.rows || [];
    }
    users = users.map(u => ({
      ...u,
      gram_balance: safeFloat(u.gram_balance, 5),
      kopra_balance: safeFloat(u.kopra_balance, 2),
      referral_gram_earnings: safeFloat(u.referral_gram_earnings, 5),
      total_tasks_completed: safeInt(u.total_tasks_completed),
      total_referrals: safeInt(u.total_referrals),
      verified_referrals: safeInt(u.verified_referrals)
    }));
    res.json({ success: true, data: users });
  } catch (e) { logError('/api/admin/users/search', e, { query: req.body?.query }); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/users/ban', requireAdmin, async (req, res) => {
  try {
    const { userId } = req.body;
    if (!validateUserId(userId)) return res.status(400).json({ success: false, error: 'Invalid user ID' });
    await dbQuery('UPDATE users SET state = $1 WHERE id = $2', ['ban', Number(userId)]);
    res.json({ success: true });
  } catch (e) { logError('/api/admin/users/ban', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/users/unban', requireAdmin, async (req, res) => {
  try {
    const { userId } = req.body;
    if (!validateUserId(userId)) return res.status(400).json({ success: false, error: 'Invalid user ID' });
    await dbQuery('UPDATE users SET state = $1 WHERE id = $2', ['active', Number(userId)]);
    res.json({ success: true });
  } catch (e) { logError('/api/admin/users/unban', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/users/delete', requireAdmin, async (req, res) => {
  try {
    const { userId } = req.body;
    if (!validateUserId(userId)) return res.status(400).json({ success: false, error: 'Invalid user ID' });
    const id = Number(userId);
    await dbQuery('DELETE FROM user_completed_tasks WHERE user_id = $1', [id]);
    await dbQuery('DELETE FROM used_promo_codes WHERE user_id = $1', [id]);
    await dbQuery('DELETE FROM withdrawals WHERE user_id = $1', [id]);
    try { await dbQuery('DELETE FROM confirmed_memos WHERE user_id = $1', [id]); } catch {}
    await dbQuery('DELETE FROM used_memos WHERE user_id = $1', [id]);
    await dbQuery('DELETE FROM tasks WHERE owner = $1', [id]);
    await dbQuery('DELETE FROM promo_codes WHERE owner = $1', [id]);
    await dbQuery('DELETE FROM users WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (e) { logError('/api/admin/users/delete', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/balance/add', requireAdmin, async (req, res) => {
  try {
    const { userId, amount } = req.body;
    if (!validateUserId(userId)) return res.status(400).json({ success: false, error: 'Invalid user ID' });
    if (!validateNumber(amount, 0.00001)) return res.status(400).json({ success: false, error: 'Invalid amount' });
    const id = Number(userId);
    await dbQuery(
      'UPDATE users SET gram_balance = COALESCE(gram_balance, 0) + $1 WHERE id = $2',
      [amount, id]
    );
    res.json({ success: true });
  } catch (e) { logError('/api/admin/balance/add', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/balance/deduct', requireAdmin, async (req, res) => {
  try {
    const { userId, amount } = req.body;
    if (!validateUserId(userId)) return res.status(400).json({ success: false, error: 'Invalid user ID' });
    if (!validateNumber(amount, 0.00001)) return res.status(400).json({ success: false, error: 'Invalid amount' });
    const id = Number(userId);
    const uResult = await dbQuery('SELECT gram_balance FROM users WHERE id = $1 LIMIT 1', [id]);
    const u = uResult.rows[0];
    if (!u) return res.status(404).json({ success: false, error: 'User not found' });
    const currentGram = safeFloat(u.gram_balance, 5);
    if (currentGram < amount) return res.status(400).json({ success: false, error: 'Insufficient balance' });
    const nb = safeFloat(currentGram - amount, 5);
    await dbQuery('UPDATE users SET gram_balance = $1 WHERE id = $2', [nb, id]);
    res.json({ success: true });
  } catch (e) { logError('/api/admin/balance/deduct', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/kopra/add', requireAdmin, async (req, res) => {
  try {
    const { userId, amount } = req.body;
    if (!validateUserId(userId)) return res.status(400).json({ success: false, error: 'Invalid user ID' });
    if (!validateNumber(amount, 1)) return res.status(400).json({ success: false, error: 'Invalid amount' });
    const id = Number(userId);
    await dbQuery(
      'UPDATE users SET kopra_balance = COALESCE(kopra_balance, 0) + $1 WHERE id = $2',
      [amount, id]
    );
    res.json({ success: true });
  } catch (e) { logError('/api/admin/kopra/add', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/kopra/deduct', requireAdmin, async (req, res) => {
  try {
    const { userId, amount } = req.body;
    if (!validateUserId(userId)) return res.status(400).json({ success: false, error: 'Invalid user ID' });
    if (!validateNumber(amount, 1)) return res.status(400).json({ success: false, error: 'Invalid amount' });
    const id = Number(userId);
    const uResult = await dbQuery('SELECT kopra_balance FROM users WHERE id = $1 LIMIT 1', [id]);
    const u = uResult.rows[0];
    if (!u) return res.status(404).json({ success: false, error: 'User not found' });
    const currentKopra = safeFloat(u.kopra_balance, 2);
    if (currentKopra < amount) return res.status(400).json({ success: false, error: 'Insufficient KOPR balance' });
    const nb = safeFloat(currentKopra - amount, 2);
    await dbQuery('UPDATE users SET kopra_balance = $1 WHERE id = $2', [nb, id]);
    res.json({ success: true });
  } catch (e) { logError('/api/admin/kopra/deduct', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/tasks/create', requireAdmin, async (req, res) => {
  try {
    const { category, name, url, total, verification, reward, reward_kopra } = req.body;
    if (!name || !url) return res.status(400).json({ success: false, error: 'Missing name or url' });
    if (name.length < 5 || name.length > 20) return res.status(400).json({ success: false, error: 'Name must be 5-20 characters' });
    if (!url.startsWith('https://')) return res.status(400).json({ success: false, error: 'URL must start with https://' });
    if (!total || total < 100) return res.status(400).json({ success: false, error: 'Total must be at least 100' });
    const validCategories = ['partner', 'community', 'verify'];
    const cat = validCategories.includes(category) ? category : 'community';

    const taskId = 'task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const insertResult = await dbQuery(
      `INSERT INTO tasks (id, name, url, category, reward, reward_kopra, total, total_completed, status, owner, created_at, verification)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [
        taskId,
        name,
        url,
        cat,
        typeof reward === 'number' && reward >= 0 ? reward : 0.001,
        typeof reward_kopra === 'number' && reward_kopra >= 0 ? reward_kopra : 100,
        total,
        0,
        'active',
        1891231976,
        Date.now(),
        verification === true
      ]
    );
    res.json({ success: true, data: insertResult.rows[0] });
  } catch (e) { logError('/api/admin/tasks/create', e, { body: req.body }); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/tasks/list', requireAdmin, async (req, res) => {
  try {
    const { taskId, status, category } = req.body;
    let sql = 'SELECT * FROM tasks';
    const conditions = [];
    const params = [];
    let idx = 1;
    if (category) { conditions.push(`category = $${idx++}`); params.push(category); }
    if (taskId) { conditions.push(`id = $${idx++}`); params.push(taskId); }
    if (status) { conditions.push(`status = $${idx++}`); params.push(status); }
    if (conditions.length > 0) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ' ORDER BY created_at DESC LIMIT 200';
    const result = await dbQuery(sql, params);
    res.json({ success: true, data: result.rows || [] });
  } catch (e) { logError('/api/admin/tasks/list', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/tasks/delete', requireAdmin, async (req, res) => {
  try {
    const { taskId } = req.body;
    if (!taskId) return res.status(400).json({ success: false, error: 'Task ID required' });
    await dbQuery('DELETE FROM tasks WHERE id = $1', [taskId]);
    await dbQuery('DELETE FROM user_completed_tasks WHERE task_id = $1', [taskId]);
    res.json({ success: true });
  } catch (e) { logError('/api/admin/tasks/delete', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/promo/create', requireAdmin, async (req, res) => {
  try {
    const { code, reward, maxUses } = req.body;
    if (!code || !reward) return res.status(400).json({ success: false, error: 'Missing code or reward' });
    const insertResult = await dbQuery(
      `INSERT INTO promo_codes (code, reward, reward_amount, reward_type, max_uses, total_uses, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        String(code).toUpperCase(),
        String(reward),
        parseFloat(reward) || 0,
        'gram',
        maxUses || 1000,
        0,
        'active',
        Date.now()
      ]
    );
    res.json({ success: true, data: insertResult.rows[0] });
  } catch (e) { logError('/api/admin/promo/create', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/promo/list', requireAdmin, async (req, res) => {
  try {
    const { code, status } = req.body;
    let sql = 'SELECT * FROM promo_codes';
    const conditions = [];
    const params = [];
    let idx = 1;
    if (code) { conditions.push(`code ILIKE $${idx++}`); params.push(`%${code}%`); }
    if (status) { conditions.push(`status = $${idx++}`); params.push(status); }
    if (conditions.length > 0) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ' ORDER BY created_at DESC LIMIT 200';
    const result = await dbQuery(sql, params);
    res.json({ success: true, data: result.rows || [] });
  } catch (e) { logError('/api/admin/promo/list', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/promo/delete', requireAdmin, async (req, res) => {
  try {
    const { code } = req.body;
    if (!code) return res.status(400).json({ success: false, error: 'Code required' });
    await dbQuery('DELETE FROM used_promo_codes WHERE code = $1', [code]);
    await dbQuery('DELETE FROM promo_codes WHERE code = $1', [code]);
    res.json({ success: true });
  } catch (e) { logError('/api/admin/promo/delete', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/topusers/list', requireAdmin, async (req, res) => {
  try {
    const { type, limit } = req.body;
    const lim = Math.min(parseInt(limit) || 20, 100);
    const valid = {
      gram_balance: 'gram_balance',
      kopra_balance: 'kopra_balance',
      total_referrals: 'total_referrals',
      verified_referrals: 'verified_referrals',
      total_tasks_completed: 'total_tasks_completed'
    };
    const col = valid[type] || 'gram_balance';
    const result = await dbQuery(
      `SELECT id, first_name, photo_url, ${col} FROM users ORDER BY ${col} DESC NULLS LAST LIMIT $1`,
      [lim]
    );
    const out = (result.rows || []).map(u => ({
      user_id: u.id,
      first_name: u.first_name || 'User',
      photo_url: u.photo_url || 'https://i.ibb.co/W4FRWY3z/c53854a65b5a.jpg',
      value: type === 'gram_balance' ? safeFloat(u.gram_balance, 5)
        : type === 'kopra_balance' ? safeFloat(u.kopra_balance, 2)
        : safeInt(u[col])
    }));
    res.json({ success: true, data: out });
  } catch (e) { logError('/api/admin/topusers/list', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/withdrawals/list', requireAdmin, async (req, res) => {
  try {
    const { status, userId, limit } = req.body;
    const lim = Math.min(parseInt(limit) || 50, 500);
    let sql = 'SELECT * FROM withdrawals';
    const conditions = [];
    const params = [];
    let idx = 1;
    if (status) { conditions.push(`status = $${idx++}`); params.push(status); }
    if (userId && validateUserId(userId)) { conditions.push(`user_id = $${idx++}`); params.push(Number(userId)); }
    if (conditions.length > 0) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ` ORDER BY timestamp ASC LIMIT $${idx++}`;
    params.push(lim);
    const result = await dbQuery(sql, params);
    res.json({ success: true, data: result.rows || [] });
  } catch (e) { logError('/api/admin/withdrawals/list', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/withdrawals/pay', requireAdmin, async (req, res) => {
  try {
    const { withdrawalId } = req.body;
    if (!withdrawalId) return res.status(400).json({ success: false, error: 'Withdrawal ID required' });
    const id = Number(withdrawalId);
    console.log(`[withdrawals/pay] request for withdrawalId=${withdrawalId} (parsed=${id})`);
    let result = await dbQuery('SELECT * FROM withdrawals WHERE id = $1 LIMIT 1', [id]);
    let w = result.rows[0];
    if (!w) {
      result = await dbQuery('SELECT * FROM withdrawals WHERE id::text = $1 LIMIT 1', [String(withdrawalId)]);
      w = result.rows[0];
    }
    if (!w) {
      console.error(`[withdrawals/pay] withdrawal NOT FOUND for id=${withdrawalId}`);
      return res.status(404).json({ success: false, error: `Withdrawal not found (id=${withdrawalId})` });
    }
    if (w.status === 'completed') return res.status(400).json({ success: false, error: 'Already completed' });
    const payoutResult = await processWithdrawalPayout(w);
    if (payoutResult.ok) res.json({ success: true, trackId: payoutResult.trackId, status: payoutResult.status });
    else res.status(400).json({ success: false, error: payoutResult.reason });
  } catch (e) {
    logError('/api/admin/withdrawals/pay', e, { body: req.body });
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/admin/withdrawals/reject', requireAdmin, async (req, res) => {
  try {
    const { withdrawalId } = req.body;
    if (!withdrawalId) return res.status(400).json({ success: false, error: 'Withdrawal ID required' });
    const id = Number(withdrawalId);
    let result = await dbQuery('SELECT * FROM withdrawals WHERE id = $1 LIMIT 1', [id]);
    let w = result.rows[0];
    if (!w) {
      result = await dbQuery('SELECT * FROM withdrawals WHERE id::text = $1 LIMIT 1', [String(withdrawalId)]);
      w = result.rows[0];
    }
    if (!w) {
      console.error(`[withdrawals/reject] withdrawal NOT FOUND id=${withdrawalId}`);
      return res.status(404).json({ success: false, error: 'Withdrawal not found' });
    }
    if (w.status === 'completed') return res.status(400).json({ success: false, error: 'Cannot reject a completed withdrawal' });
    await dbQuery('UPDATE withdrawals SET status = $1 WHERE id = $2', ['failed', w.id]);
    res.json({ success: true });
  } catch (e) { logError('/api/admin/withdrawals/reject', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/withdrawals/delete', requireAdmin, async (req, res) => {
  try {
    const { withdrawalId } = req.body;
    if (!withdrawalId) return res.status(400).json({ success: false, error: 'Withdrawal ID required' });
    const id = Number(withdrawalId);
    let result = await dbQuery('SELECT id FROM withdrawals WHERE id = $1 LIMIT 1', [id]);
    let w = result.rows[0];
    if (!w) {
      result = await dbQuery('SELECT id FROM withdrawals WHERE id::text = $1 LIMIT 1', [String(withdrawalId)]);
      w = result.rows[0];
    }
    if (!w) {
      console.error(`[withdrawals/delete] withdrawal NOT FOUND id=${withdrawalId}`);
      return res.status(404).json({ success: false, error: 'Withdrawal not found' });
    }
    await dbQuery('DELETE FROM withdrawals WHERE id = $1', [w.id]);
    console.log(`[withdrawals/delete] withdrawal ${withdrawalId} deleted`);
    res.json({ success: true });
  } catch (e) { logError('/api/admin/withdrawals/delete', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/withdrawals/pay-all', requireAdmin, async (req, res) => {
  try {
    const { status } = req.body;
    const target = ['pending', 'failed'].includes(status) ? status : 'pending';
    const result = await dbQuery('SELECT * FROM withdrawals WHERE status = $1 LIMIT 200', [target]);
    const list = result.rows;
    if (!list || !list.length) {
      return res.json({ success: true, processed: 0, success_count: 0, failed_count: 0, results: [] });
    }
    const results = [];
    let success_count = 0, failed_count = 0;
    for (const w of list) {
      const r = await processWithdrawalPayout(w);
      if (r.ok) success_count++; else failed_count++;
      results.push({ id: w.id, ...r });
      await new Promise(r => setTimeout(r, 500));
    }
    res.json({ success: true, processed: list.length, success_count, failed_count, results });
  } catch (e) { logError('/api/admin/withdrawals/pay-all', e); res.status(500).json({ success: false, error: e.message }); }
});

async function getBroadcastRecipients(target) {
  const all = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    let sql = 'SELECT id, state, verified FROM users';
    const conditions = [];
    const params = [];
    let idx = 1;
    if (target === 'verified') conditions.push(`verified = true`);
    else if (target === 'unverified') conditions.push(`verified = false`);
    else if (target === 'banned') { conditions.push(`state = $${idx++}`); params.push('ban'); }
    else if (target === 'active') { conditions.push(`state = $${idx++}`); params.push('active'); }
    if (conditions.length > 0) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ` LIMIT $${idx++} OFFSET $${idx++}`;
    params.push(pageSize, offset);
    const result = await dbQuery(sql, params);
    const data = result.rows;
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < pageSize) break;
    offset += pageSize;
  }
  return all;
}

app.post('/api/admin/broadcast/count', requireAdmin, async (req, res) => {
  try {
    const { target } = req.body;
    const recipients = await getBroadcastRecipients(target || 'all');
    res.json({ success: true, count: recipients.length });
  } catch (e) { logError('/api/admin/broadcast/count', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/broadcast/send', requireAdmin, async (req, res) => {
  try {
    const { target, text, parse_mode, button_text, button_url, reply_markup } = req.body;
    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ success: false, error: 'Message text required' });
    }
    if (!process.env.BOT_TOKEN) {
      return res.status(500).json({ success: false, error: 'BOT_TOKEN not configured' });
    }
    const recipients = await getBroadcastRecipients(target || 'all');
    if (!recipients.length) {
      return res.json({ success: true, sent: 0, failed: 0, total: 0 });
    }

    let finalMarkup = reply_markup || null;
    if (!finalMarkup && button_text && button_url) {
      finalMarkup = { inline_keyboard: [[{ text: button_text, url: button_url }]] };
    }

    let sent = 0, failed = 0;
    const failures = [];

    async function sendOne(u) {
      try {
        const payload = { chat_id: u.id, text };
        if (parse_mode) payload.parse_mode = parse_mode;
        if (finalMarkup) payload.reply_markup = finalMarkup;

        const tgRes = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const tgData = await tgRes.json();
        if (tgData.ok) sent++;
        else { failed++; failures.push({ userId: u.id, error: tgData.description }); }
      } catch (err) {
        failed++;
        failures.push({ userId: u.id, error: err.message });
      }
      await new Promise(r => setTimeout(r, BROADCAST_DELAY_MS));
    }

    for (let i = 0; i < recipients.length; i += BROADCAST_CONCURRENCY) {
      const batch = recipients.slice(i, i + BROADCAST_CONCURRENCY);
      await Promise.all(batch.map(sendOne));
    }

    res.json({ success: true, sent, failed, total: recipients.length, failures: failures.slice(0, 20) });
  } catch (e) { logError('/api/admin/broadcast/send', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/create-promo', requireAdmin, async (req, res) => {
  try {
    const { code, maxUses, reward, owner } = req.body;
    if (!code || typeof code !== 'string' || code.length < 3 || code.length > 32) {
      return res.status(400).json({ success: false, error: 'Invalid code (3-32 chars)' });
    }
    if (!reward || typeof reward !== 'string') {
      return res.status(400).json({ success: false, error: 'Invalid reward (must be like "0.01 GRAM" or "100 KOPR")' });
    }
    const parsedMax = parseInt(maxUses);
    if (isNaN(parsedMax) || parsedMax < 1) {
      return res.status(400).json({ success: false, error: 'Invalid max uses' });
    }
    const upper = code.toUpperCase();
    const existingResult = await dbQuery('SELECT code FROM promo_codes WHERE code = $1 LIMIT 1', [upper]);
    if (existingResult.rows.length > 0) {
      return res.status(400).json({ success: false, error: 'Code already exists' });
    }
    const insertResult = await dbQuery(
      `INSERT INTO promo_codes (code, status, total_uses, max_uses, owner, reward, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [upper, 'active', 0, parsedMax, owner ? Number(owner) : 0, reward, getCurrentTime()]
    );
    res.json({ success: true, promo: insertResult.rows[0] });
  } catch (e) {
    console.error('create-promo error:', e);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/admin/presale/list', requireAdmin, async (req, res) => {
  try {
    const { sort, limit } = req.body || {};
    const lim = Math.min(parseInt(limit) || 10, 500);
    const order = sort === 'highest' ? 'amount_kop DESC' : 'created_at DESC';
    const result = await dbQuery(
      `SELECT p.*, u.first_name, u.username FROM presale_purchases p LEFT JOIN users u ON p.user_id::bigint = u.id ORDER BY ${order} LIMIT $1`,
      [lim]
    );
    res.json({ success: true, data: result.rows || [] });
  } catch (e) { logError('/api/admin/presale/list', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/eligible-count', requireAdmin, async (req, res) => {
  try {
    const result = await dbQuery("SELECT COUNT(*)::int AS count FROM users WHERE gram_balance > 0.001 AND wallet_address IS NOT NULL AND wallet_address LIKE 'UQ%'");
    res.json({ success: true, count: result.rows[0]?.count || 0 });
  } catch (e) { logError('/api/admin/eligible-count', e); res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/bulk-pay/eligible', requireAdmin, async (req, res) => {
  try {
    const result = await dbQuery("SELECT id, gram_balance, wallet_address FROM users WHERE gram_balance > 0.001 AND wallet_address IS NOT NULL AND wallet_address LIKE 'UQ%'");
    const users = result.rows || [];
    if (!users.length) return res.json({ success: true, total: 0, processed: 0, results: [] });
    const results = [];
    for (const u of users) {
      try {
        const insertResult = await dbQuery(
          `INSERT INTO withdrawals (user_id, amount, gram_amount, fees, wallet, status, timestamp, currency) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [u.id, u.gram_balance, u.gram_balance, 0, u.wallet_address, 'pending', Date.now(), 'GRAM']
        );
        await dbQuery('UPDATE users SET gram_balance = 0 WHERE id = $1', [u.id]);
        results.push({ userId: u.id, ok: true, withdrawalId: insertResult.rows[0]?.id });
      } catch (e) {
        results.push({ userId: u.id, ok: false, error: e.message });
      }
    }
    res.json({ success: true, total: users.length, processed: results.filter(r => r.ok).length, results });
  } catch (e) { logError('/api/admin/bulk-pay/eligible', e); res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/health', (req, res) => res.json({ status: 'ok', timestamp: Date.now() }));
app.get('*', (req, res) => {
  if (!req.path.startsWith('/api')) res.sendFile(path.join(__dirname, 'admin.html'));
});

const PORT = process.env.PORT || 8081;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`KOP Admin Panel running on port ${PORT}`);
});
