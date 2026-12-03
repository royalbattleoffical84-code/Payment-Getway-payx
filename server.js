'use strict';
/* =====================================================================
   ORVIX PAY backend  (Node 18+, Express, Firebase Realtime Database via Admin SDK)
   - FamApi key lives ONLY in env (FAMAPI_KEY), never in the browser
   - All order creation / verification / crediting / webhooks happen here
   - Serves public/index.html (merchant + checkout) and public/admin.html (/admin)
   ===================================================================== */
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const { promisify } = require('util');
const admin = require('firebase-admin');
const scrypt = promisify(crypto.scrypt);
const famMail = require('./famMail');

/* ---------- ENV ---------- */
const PORT = process.env.PORT || 3000;
const DB_URL = process.env.FIREBASE_DB_URL || 'https://getway-2ed8b-default-rtdb.firebaseio.com';
const FAM_KEY = process.env.FAMAPI_KEY || '';
const FAM_BASE = (process.env.FAMAPI_BASE || 'https://famapi-orcin.vercel.app').replace(/\/$/, '');
const TOKEN_SECRET = process.env.TOKEN_SECRET || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

/* Merchant-owned Fam accounts: Gmail App Passwords are stored AES-256-GCM encrypted with this key (32+ random chars). */
/* Service charge paid by the customer on top of the order amount (tiers, thresholds are inclusive):
   amount >= PAY_EXTRA2_FROM (default 1000) -> + PAY_EXTRA2 (default 5)      e.g. 1000 -> 1005
   amount >= PAY_EXTRA_FROM  (default 100)  -> + PAY_EXTRA  (default 2)      e.g. 100 -> 102, 999 -> 1001
   below PAY_EXTRA_FROM: no extra. Set PAY_EXTRA=0 and PAY_EXTRA2=0 to turn it off. */
const numEnv = (k, d) => (process.env[k] !== undefined && String(process.env[k]).trim() !== '' && Number.isFinite(Number(process.env[k]))) ? Math.max(0, Number(process.env[k])) : d;
const PAY_EXTRA = numEnv('PAY_EXTRA', 2), PAY_EXTRA_FROM = numEnv('PAY_EXTRA_FROM', 100);
const PAY_EXTRA2 = numEnv('PAY_EXTRA2', 5), PAY_EXTRA2_FROM = numEnv('PAY_EXTRA2_FROM', 1000);
const extraFor = amt => { const a = Number(amt); return a >= PAY_EXTRA2_FROM ? PAY_EXTRA2 : (a >= PAY_EXTRA_FROM ? PAY_EXTRA : 0); };
const payOf = o => Math.round(Number(o.payAmount != null ? o.payAmount : o.amount) * 100) / 100;      // what the customer actually pays
const FAM_ACCOUNT_KEY = process.env.FAM_ACCOUNT_KEY || '';
const FAM_KEY32 = FAM_ACCOUNT_KEY.length >= 32 ? crypto.createHash('sha256').update(FAM_ACCOUNT_KEY).digest() : null;
if (!FAM_KEY32) console.warn('WARNING: FAM_ACCOUNT_KEY (32+ random chars) is not set. Merchants cannot connect their own Fam account.');

if (TOKEN_SECRET.length < 16) { console.error('FATAL: set TOKEN_SECRET env var (16+ random characters).'); process.exit(1); }
if (!FAM_KEY) console.warn('WARNING: FAMAPI_KEY is not set. Payments cannot be created.');
if (!GEMINI_API_KEY) console.warn('WARNING: GEMINI_API_KEY is not set. ORVIX PAY AI will use built-in fallback answers.');

function loadServiceAccount() {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) { console.error('FATAL: set FIREBASE_SERVICE_ACCOUNT env var (service account JSON, or its base64).'); process.exit(1); }
  try { return JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')); }
  catch (e) { console.error('FATAL: FIREBASE_SERVICE_ACCOUNT is not valid JSON/base64.'); process.exit(1); }
}
admin.initializeApp({ credential: admin.credential.cert(loadServiceAccount()), databaseURL: DB_URL });
const db = admin.database();

/* ---- appearance: themes for the merchant home page and the customer payment page (admin-controlled) ---- */
const THEME_IDS = ['light', 'midnight', 'emerald', 'royal', 'sunset', 'ocean'];
const DEFAULT_THEME = {
  home: { preset: 'light', accent: '', radius: 'md' },
  pay: { preset: 'light', accent: '', radius: 'lg', brandName: '', logoUrl: '', headline: '', tagline: '', footerText: '', payBtnText: 'Pay with UPI app', successText: '', showTimer: true, showSecure: true, showApps: true, showPoweredBy: true }
};
function cleanTheme(t) {
  t = t && typeof t === 'object' ? t : {};
  const part = (x, d) => { x = x && typeof x === 'object' ? x : {}; return { preset: THEME_IDS.includes(x.preset) ? x.preset : d.preset, accent: /^#[0-9a-fA-F]{6}$/.test(String(x.accent || '')) ? String(x.accent).toLowerCase() : '', radius: ['sm', 'md', 'lg'].includes(x.radius) ? x.radius : d.radius }; };
  const str = (v, n) => String(v == null ? '' : v).replace(/[<>]/g, '').trim().slice(0, n);
  const url = v => { v = String(v || '').trim(); return /^https:\/\/[^\s"'<>]{4,290}$/.test(v) ? v : ''; };
  const bool = (v, d) => v === undefined || v === null ? d : (v === true || v === 'true');
  const p = t.pay && typeof t.pay === 'object' ? t.pay : {};
  return {
    home: part(t.home, DEFAULT_THEME.home),
    pay: { ...part(p, DEFAULT_THEME.pay), brandName: str(p.brandName, 40), logoUrl: url(p.logoUrl), headline: str(p.headline, 80), tagline: str(p.tagline, 120), footerText: str(p.footerText, 160),
      payBtnText: str(p.payBtnText, 30) || 'Pay with UPI app', successText: str(p.successText, 100),
      showTimer: bool(p.showTimer, true), showSecure: bool(p.showSecure, true), showApps: bool(p.showApps, true), showPoweredBy: bool(p.showPoweredBy, true) }
  };
}
const DEFAULTS = {
  siteName: 'ORVIX PAY', tagline: "India's Fastest and Secured Platform",
  feePercent: 2, minAmount: 1, maxAmount: 100000, expiryMin: 15,
  support: 'https://t.me/ShivamXoffical01', maintenance: false, paymentUpiId: '', famUnlockFee: 99, theme: DEFAULT_THEME
};

/* ---------- small utils ---------- */
const r2 = n => Math.round(n * 100) / 100;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const rid = (p, n) => p + Array.from(crypto.randomBytes(n), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const ok = (res, data = {}) => res.json({ success: true, ...data });
const fail = (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } });
const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const ORDER_ID = /^PX[A-Z0-9]{6,24}$/;

let cfgCache = null, cfgAt = 0;
async function getCfg(force) {
  if (!force && cfgCache && Date.now() - cfgAt < 10000) return cfgCache;
  const s = (await db.ref('settings/config').get()).val() || {};
  cfgCache = { ...DEFAULTS, ...s }; cfgCache.theme = cleanTheme(cfgCache.theme); delete cfgCache.famKey; delete cfgCache.famBase; cfgAt = Date.now();
  return cfgCache;
}

/* ---------- passwords & tokens ---------- */
async function hashPw(pw) { const salt = crypto.randomBytes(16).toString('hex'); const h = (await scrypt(pw, salt, 64)).toString('hex'); return `scrypt$${salt}$${h}`; }
async function checkPw(pw, stored, legacySeed) {
  if (!stored) return false;
  if (stored.startsWith('scrypt$')) { const [, salt, h] = stored.split('$'); return safeEq((await scrypt(pw, salt, 64)).toString('hex'), h); }
  return safeEq(sha256(pw + ':' + legacySeed), stored); // old SHA-256 format
}
const b64 = s => Buffer.from(s).toString('base64url');
function signToken(payload, ttlMs) {
  const body = b64(JSON.stringify({ ...payload, exp: Date.now() + ttlMs }));
  return body + '.' + crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
}
function readToken(t) {
  if (!t || typeof t !== 'string') return null;
  const [body, sig] = t.split('.'); if (!body || !sig) return null;
  if (!safeEq(sig, crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url'))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch (e) { return null; }
}
const bearer = req => (req.headers.authorization || '').replace(/^Bearer\s+/i, '');

/* ---------- rate limit ---------- */
const hits = new Map();
const limit = (name, max, winMs) => (req, res, next) => {
  const k = name + ':' + req.ip, now = Date.now(); let h = hits.get(k);
  if (!h || now > h.reset) { h = { n: 0, reset: now + winMs }; hits.set(k, h); }
  if (++h.n > max) return fail(res, 429, 'RATE_LIMITED', 'Too many requests. Please slow down.');
  next();
};
setInterval(() => { const n = Date.now(); for (const [k, h] of hits) if (n > h.reset) hits.delete(k); }, 60000).unref();

/* ---------- FamApi ---------- */
let famBackoff = 0;
async function fam(p, opt = {}) {
  if (!FAM_KEY) return { success: false, error: { code: 'NOT_CONFIGURED', message: 'Payment provider is not configured.' } };
  if (Date.now() < famBackoff) return { success: false, error: { code: 'RATE_LIMITED', message: 'Provider busy, retrying shortly.' } };
  try {
    const r = await fetch(FAM_BASE + p, { ...opt, headers: { 'Content-Type': 'application/json', 'X-FamApi-Key': FAM_KEY }, signal: AbortSignal.timeout(15000) });
    const d = await r.json();
    if (d && d.error && d.error.code === 'RATE_LIMITED') famBackoff = Date.now() + 20000;
    return d;
  } catch (e) { return { success: false, error: { code: 'NETWORK', message: 'Payment provider unreachable.' } }; }
}

/* ---------- order logic ---------- */
const cleanOrder = o => { const { lock, famOrderId, ...rest } = o; return rest; };
const pubOrder = o => ({ id: o.id, amount: o.amount, payAmount: payOf(o), status: o.status, merchantName: o.merchantName, upiId: o.upiId || '', expiresAt: o.expiresAt, redirectUrl: o.redirectUrl || '', ref: o.ref || '', paidAt: o.paidAt || 0,
  direct: o.mode === 'direct', test: !!o.test, utrState: o.utrState || '', utrReason: o.utrReason || '', utrMessage: UTR_REASON[o.utrReason] || '', utrDeadline: o.utrDeadline || 0 });
const safeUser = u => { const { pass, paidOrderIds, ...rest } = u; return rest; };
const checkoutUrl = (req, id) => (PUBLIC_URL || `${req.protocol}://${req.get('host')}`) + '/#/pay/' + id;

function safeUrl(u) {
  try {
    const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return false;
    const h = x.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || h === '::1' || h === '[::1]') return false;
    if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
    return true;
  } catch (e) { return false; }
}

async function createOrder(m, amount, x = {}) {
  const cfg = await getCfg();
  amount = r2(Number(amount));
  if (!isFinite(amount) || amount < cfg.minAmount || amount > cfg.maxAmount) { const e = new Error(`Amount must be between ₹${cfg.minAmount} and ₹${cfg.maxAmount}`); e.status = 400; e.code = 'VALIDATION_ERROR'; throw e; }
  if (cfg.maintenance) { const e = new Error('ORVIX PAY is under maintenance. Try again shortly.'); e.status = 503; e.code = 'MAINTENANCE'; throw e; }
  if (m.status === 'blocked') { const e = new Error('This merchant account is blocked.'); e.status = 403; e.code = 'BLOCKED'; throw e; }
  // Merchant connected their own Fam account -> customer pays that UPI ID directly (no wallet credit, no platform fee).
  let direct = false;
  if (m.fam && m.fam.connected && !x.test && (m.famUnlocked === true || Number(cfg.famUnlockFee) <= 0)) {
    if (!FAM_KEY32 || (m.fam.status !== 'active' && famGate.paused(m.id))) { const e = new Error('Your connected Fam account needs attention. Open Account and reconnect it.'); e.status = 503; e.code = 'FAM_ACCOUNT_ERROR'; throw e; }
    direct = true;
  }
  const id = rid('PX', 12), fee = (direct || x.test) ? 0 : r2(amount * cfg.feePercent / 100);
  const o = {
    id, merchantId: m.id, merchantName: m.name, amount, fee, net: r2(amount - fee),
    ref: String(x.ref || '').slice(0, 100), note: String(x.note || '').slice(0, 200),
    redirectUrl: x.redirectUrl && safeUrl(x.redirectUrl) ? String(x.redirectUrl).slice(0, 2000) : '',
    source: x.source || 'link', status: 'created', createdAt: Date.now(), expiresAt: Date.now() + 864e5
  };
  o.payAmount = r2(amount + extraFor(amount));
  if (x.test) o.test = true;                 // sandbox order made with the px_test_ key: no real money, no wallet, no fee
  if (direct) { o.mode = 'direct'; o.upiId = m.fam.upi; }
  await db.ref('orders/' + id).set(o);
  return o;
}

async function finalizeSuccess(id) {
  const ref = db.ref('orders/' + id);
  const tx = await ref.transaction(o => {
    if (!o) return o;
    if (o.status === 'success') return;
    if (o.status !== 'pending') return o;
    o.status = 'success';
    o.paidAt = Date.now();
    return o;
  });
  if (!tx.committed || !tx.snapshot.exists()) return false;
  const o = tx.snapshot.val();
  if (o.status !== 'success' || !o.merchantId) return false;
  if (o.test) { sendHook(o).catch(() => {}); return true; }                 // sandbox: nothing is credited
  if (o.kind === 'famUnlock') return settleUnlock(o);
  if (o.mode === 'direct') return settleDirect(o);

  // The single FAM key is server-side only, so the actual customer payment
  // is collected into the gateway owner's/provider account. After FAM reports
  // success, ORVIX PAY credits the merchant's internal wallet exactly by the paid
  // amount (fee is tracked separately and is NOT deducted from wallet credit).
  const creditRef = db.ref('users/' + o.merchantId);
  const creditTx = await creditRef.transaction(u => {
    if (!u) return u;
    const paidOrders = u.paidOrderIds || {};
    if (paidOrders[o.id]) return u; // idempotent wallet credit
    paidOrders[o.id] = true;
    u.paidOrderIds = paidOrders;
    u.balance = r2((u.balance || 0) + Number(o.amount || 0));
    u.totalReceived = r2((u.totalReceived || 0) + Number(o.amount || 0));
    u.totalFees = r2((u.totalFees || 0) + Number(o.fee || 0));
    u.successCount = (u.successCount || 0) + 1;
    return u;
  });

  if (creditTx.committed && creditTx.snapshot.exists()) {
    const already = !!(tx.snapshot.val().walletCreditedAt);
    if (!already) await ref.update({ walletCreditedAt: Date.now() });
    await db.ref('walletLedger/' + o.merchantId + '/' + o.id).set({
      id: o.id,
      merchantId: o.merchantId,
      type: 'payment',
      direction: 'credit',
      amount: Number(o.amount || 0),
      fee: Number(o.fee || 0),
      reference: o.ref || o.id,
      orderId: o.id,
      note: 'Payment received via ORVIX PAY',
      status: 'success',
      createdAt: o.paidAt || Date.now()
    });
    sendHook(o).catch(() => {});
    return true;
  }
  return false;
}

async function setFinal(id, status) {
  const tx = await db.ref('orders/' + id).transaction(o => {
    if (!o || o.status === 'success' || o.status === status) return;
    o.status = status; o.closedAt = Date.now(); return o;
  });
  if (tx.committed && tx.snapshot.exists() && status !== 'success') {
    const order = tx.snapshot.val();
    sendHook(order, 'payment.' + status).catch(e => console.error('webhook delivery:', e.message));
  }
  return tx;
}

async function sendHook(o, eventName) {
  const u = (await db.ref('users/' + o.merchantId).get()).val();
  if (!u || !u.webhookUrl || !safeUrl(u.webhookUrl)) return { delivered: false, reason: 'WEBHOOK_NOT_CONFIGURED' };
  const status = String(o.status || 'pending');
  const event = eventName || ('payment.' + status);
  const body = JSON.stringify({ event, livemode: !o.test, orderId: o.id, reference: o.ref || '', amount: o.amount, payableAmount: payOf(o), net: o.net, currency: 'INR', status, paidAt: o.paidAt || null, createdAt: o.createdAt || null, expiresAt: o.expiresAt || null });
  const key = (o.test && u.testKey) ? u.testKey : u.apiKey;
  const sig = crypto.createHmac('sha256', key).update(body).digest('hex');
  const deliveryRef = db.ref('webhookDeliveries/' + o.merchantId).push();
  const delivery = { id: deliveryRef.key, orderId: o.id, event, url: u.webhookUrl, status: 'pending', attempts: [], createdAt: Date.now() };
  await deliveryRef.set(delivery);
  for (let i = 0; i < 3; i++) {
    const attempt = { number: i + 1, at: Date.now() };
    try {
      const r = await fetch(u.webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PayX-Signature': sig, 'X-PayX-Event': event, 'X-PayX-Delivery': delivery.id }, body, signal: AbortSignal.timeout(8000), redirect: 'manual' });
      attempt.httpStatus = r.status;
      attempt.ok = r.ok;
      delivery.attempts.push(attempt);
      if (r.ok) {
        delivery.status = 'delivered'; delivery.deliveredAt = Date.now();
        await deliveryRef.set(delivery);
        await db.ref('orders/' + o.id).update({ webhookStatus: 'delivered', webhookLastAttemptAt: attempt.at });
        return { delivered: true, deliveryId: delivery.id };
      }
      attempt.error = 'Webhook endpoint returned HTTP ' + r.status;
    } catch (e) {
      attempt.ok = false; attempt.error = String(e && e.message || 'Network error').slice(0, 180);
      delivery.attempts.push(attempt);
    }
    delivery.lastAttemptAt = attempt.at;
    await deliveryRef.set(delivery);
    if (i < 2) await sleep(2000 * (i + 1));
  }
  delivery.status = 'failed'; delivery.failedAt = Date.now();
  await deliveryRef.set(delivery);
  await db.ref('orders/' + o.id).update({ webhookStatus: 'failed', webhookLastAttemptAt: Date.now() });
  return { delivered: false, deliveryId: delivery.id };
}
const checkedAt = new Map();
async function refresh(o) {
  if (o.test) {
    if (o.status === 'pending' && Date.now() > o.expiresAt) { await setFinal(o.id, 'expired'); return (await db.ref('orders/' + o.id).get()).val() || o; }
    return o;
  }
  if (o.mode === 'direct') return refreshDirect(o);
  if (o.status !== 'pending' || !o.famOrderId) return o;
  if (Date.now() - (checkedAt.get(o.id) || 0) < 2500) return o;
  checkedAt.set(o.id, Date.now());
  const d = await fam('/api/v1/orders/' + o.famOrderId);
  if (d.success && d.order) {
    const s = d.order.status;
    if (s === 'success') { if (Number(d.order.amount) === payOf(o)) await finalizeSuccess(o.id); else console.warn('Amount mismatch on', o.id); }
    else if (s === 'failed' || s === 'expired' || s === 'refunded') await setFinal(o.id, s === 'refunded' ? 'failed' : s);
    else if (Date.now() > o.expiresAt) await setFinal(o.id, 'expired');
  }
  return (await db.ref('orders/' + o.id).get()).val() || o;
}
setInterval(() => { const n = Date.now(); for (const [k, t] of checkedAt) if (n - t > 120000) checkedAt.delete(k); }, 60000).unref();

/* ---------- background workers (so payments confirm even if the customer closes the tab) ---------- */
let sweeping = false;
async function sweep() {
  if (sweeping || Date.now() < famBackoff) return; sweeping = true;
  try {
    const snap = await db.ref('orders').orderByChild('status').equalTo('pending').limitToFirst(300).get();
    const list = []; snap.forEach(c => { const v = c.val(); if (v && v.mode !== 'direct' && !v.test) list.push(v); });
    list.sort((a, b) => (checkedAt.get(a.id) || 0) - (checkedAt.get(b.id) || 0));
    for (const o of list.slice(0, 12)) { await refresh(o); if (Date.now() < famBackoff) break; }
  } finally { sweeping = false; }
}
async function expireStale() {
  const snap = await db.ref('orders').orderByChild('status').equalTo('created').limitToFirst(300).get();
  const now = Date.now(), jobs = [];
  snap.forEach(c => { const o = c.val(); if (o.expiresAt < now) jobs.push(setFinal(o.id, 'expired')); });
  const pend = await db.ref('orders').orderByChild('status').equalTo('pending').limitToFirst(300).get();
  pend.forEach(c => {
    const o = c.val();
    if (o && o.mode === 'direct' && ((!o.utr && o.expiresAt < now) || (o.utr && o.utrDeadline && o.utrDeadline < now))) jobs.push(setFinal(o.id, 'expired'));
  });
  await Promise.all(jobs);
}
setInterval(() => sweep().catch(e => console.error('sweep:', e.message)), 10000).unref();
setInterval(() => expireStale().catch(e => console.error('expire:', e.message)), 120000).unref();
setInterval(() => sweepDirect().catch(e => console.error('sweepDirect:', e.message)), 15000).unref();

/* =====================================================================
   Merchant-owned Fam accounts  ("direct" mode)
   A merchant connects their OWN Gmail (App Password) + Fam UPI ID in Account.
   Their orders then show THEIR UPI ID; the customer pays them directly and enters the UTR,
   and the payment is confirmed from the Fam e-mail in THAT merchant's inbox only.
   Nothing is added to the ORVIX PAY wallet and no platform fee is taken on these orders.
   Storage:  famAccounts/{merchantId}  (secret, backend only)  +  users/{id}/fam  (public summary)
   ===================================================================== */
const famGate = new famMail.AccountGate({ breakerThreshold: 3, breakerPauseMs: 600000 });
const FAM_RX = { gmail: /^[a-z0-9._%+\-]{3,64}@(?:gmail|googlemail)\.com$/, pw: /^[A-Za-z0-9]{16}$/, upi: /^[a-z0-9][a-z0-9._\-]{1,63}@[a-z][a-z0-9]{1,31}$/ };
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const maskGmail = g => { const p = String(g).split('@'); return (p[0] || '').slice(0, 2) + '***@' + (p[1] || ''); };
async function famUnlocked(u) { return u.famUnlocked === true || Number((await getCfg()).famUnlockFee) <= 0; }
/* the one-time unlock fee was paid through the normal ORVIX PAY checkout -> unlock the feature */
async function settleUnlock(o) {
  const p = 'users/' + o.payerId + '/';
  await db.ref().update({ [p + 'famUnlocked']: true, [p + 'famUnlockedAt']: Date.now(), [p + 'famUnlockOrder']: o.id, ['famUnlockOrders/' + o.payerId]: null });
  return true;
}
const DIRECT_VERIFY_MAX_MS = 6 * 3600e3;
const MAX_UTR_TRIES = 5;
const directChecked = new Map();
setInterval(() => { const n = Date.now(); for (const [k, t] of directChecked) if (n - t > 3600000) directChecked.delete(k); }, 300000).unref();

const UTR_REASON = {
  amount_mismatch: 'A payment with this UTR was found, but its amount does not match this order.',
  amount_unreadable: 'We found the payment e-mail but could not read the amount.',
  time_unreadable: 'We could not confirm the payment time.',
  time_inconsistent: 'The payment time in the e-mail looks inconsistent.',
  future_timestamp: 'The payment time in the e-mail is invalid.',
  payment_before_order: 'This payment was made before this order was created, so it cannot be used.',
  payment_too_late: 'This payment was made too long after the order was created.',
  payment_after_utr_submit: 'The payment time is later than the moment the UTR was submitted.',
  duplicate_utr: 'This UTR has already been used for another payment.',
  unverified: 'This payment could not be verified.',
  email_not_found_timeout: 'We could not find this payment. Please check the UTR and submit it again, or contact the merchant.',
  merchant_not_connected: 'The merchant\'s payment account is unavailable right now. Please contact the merchant.'
};

function sealSecret(uid, plain) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', FAM_KEY32, iv);
  c.setAAD(Buffer.from('payx-fam:' + uid));            // bound to the merchant: a copied record will not decrypt for anyone else
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString('base64url')).join('.');
}
function openSecret(uid, token) {
  const [iv, tag, enc] = String(token).split('.').map(x => Buffer.from(x, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', FAM_KEY32, iv);
  d.setAAD(Buffer.from('payx-fam:' + uid)); d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}
async function loadFamAccount(uid) {
  if (!FAM_KEY32) return null;
  const a = (await db.ref('famAccounts/' + uid).get()).val();
  if (!a) return null;
  try { return { gmail: a.gmail, upi: a.upi, status: a.status, appPassword: openSecret(uid, a.passEnc) }; }
  catch (e) { console.error('Fam account decrypt failed for', uid, '- was FAM_ACCOUNT_KEY changed?'); return null; }
}
async function setFamStatus(uid, status, lastError) {
  await db.ref().update({ ['famAccounts/' + uid + '/status']: status, ['famAccounts/' + uid + '/lastError']: lastError || '', ['users/' + uid + '/fam/status']: status, ['users/' + uid + '/fam/lastError']: lastError || '' });
}
async function hasOpenDirect(uid) {
  const snap = await db.ref('orders').orderByChild('merchantId').equalTo(uid).limitToLast(300).get();
  const now = Date.now(); let n = 0;
  snap.forEach(c => { const o = c.val(); if (o && o.mode === 'direct' && o.status === 'pending' && o.utrState !== 'rejected' && (o.utr ? (o.utrDeadline || 0) > now : o.expiresAt > now)) n++; });
  return n > 0;
}

/* direct order verified: no wallet credit (the money is already in the merchant's own Fam account) */
async function settleDirect(o) {
  const cr = await db.ref('users/' + o.merchantId).transaction(u => {
    if (!u) return u;
    const paid = u.paidOrderIds || {};
    if (paid[o.id]) return u;                            // idempotent
    paid[o.id] = true; u.paidOrderIds = paid;
    u.totalReceived = r2((u.totalReceived || 0) + Number(o.amount || 0));
    u.successCount = (u.successCount || 0) + 1;
    return u;
  });
  await db.ref().update({ ['orders/' + o.id + '/settledAt']: Date.now(), ['verifyQueue/' + o.id]: null });
  sendHook(o).catch(() => {});
  return !!cr.committed;
}

async function verifyDirect(oid) {
  const ref = db.ref('orders/' + oid);
  const lk = await ref.child('lock').transaction(v => (v && Date.now() - v < 60000) ? undefined : Date.now());
  if (!lk.committed) return null;                        // another worker is already on it
  try {
    const o = (await ref.get()).val();
    if (!o || o.mode !== 'direct' || o.status !== 'pending' || !o.utr || o.utrState === 'rejected') return o;
    directChecked.set(o.id, Date.now());
    const cfg = await getCfg();
    const acct = await loadFamAccount(o.merchantId);
    if (!acct) { await ref.update({ utrState: 'checking', utrReason: 'merchant_not_connected' }); return o; }
    const mcfg = { orderWindow: Math.max(60, Number(cfg.expiryMin || 15) * 60) };
    const r = await famGate.run(o.merchantId, async () => {
      if (famGate.paused(o.merchantId)) return { status: 'error', emails: [], error: 'paused' };
      const s = await famMail.searchUtr(mcfg, acct, o.utr);
      if (s.status === 'ok') { famGate.record(o.merchantId, true); if (acct.status === 'error') await setFamStatus(o.merchantId, 'active', ''); }
      else if (s.error !== 'bad_utr') {
        const tripped = famGate.record(o.merchantId, false);
        if (tripped || s.error === 'imap_login_failed') await setFamStatus(o.merchantId, 'error', s.error === 'imap_login_failed' ? 'Gmail login failed. Reconnect with a new App Password.' : 'Could not reach Gmail. Check your Fam account connection.');
      }
      return s;
    });
    if (r.status !== 'ok') { await ref.update({ utrState: 'checking', utrReason: r.error === 'imap_login_failed' ? 'merchant_not_connected' : '' }); return o; }
    const ev = famMail.evaluateEmails(mcfg, r.emails, {
      amount: payOf(o), created: Math.floor((o.startedAt || o.createdAt) / 1000), utrSubmittedAt: o.utrSubmittedAt ? Math.floor(o.utrSubmittedAt / 1000) : null
    }, Math.floor(Date.now() / 1000));
    if (ev.state === 'verified') {
      const claim = await db.ref('utrIndex/' + famMail.utrKey(o.utr)).transaction(v => v ? (v === o.id ? v : undefined) : o.id);
      if (!claim.committed) { await ref.update({ utrState: 'rejected', utrReason: 'duplicate_utr' }); await db.ref('verifyQueue/' + o.id).remove(); return o; }
      await ref.update({ receivedPaise: ev.receivedPaise, paymentAt: (ev.paidAt || 0) * 1000, utrState: 'verified', utrReason: '' });
      await finalizeSuccess(o.id);
    } else if (ev.state === 'rejected') {
      await ref.update({ utrState: 'rejected', utrReason: ev.reason });
      await db.ref('verifyQueue/' + o.id).remove();
    } else if (Date.now() - (o.utrSubmittedAt || Date.now()) > DIRECT_VERIFY_MAX_MS) {
      await ref.update({ utrState: 'rejected', utrReason: 'email_not_found_timeout' });
      await db.ref('verifyQueue/' + o.id).remove();
    } else {
      await ref.update({ utrState: 'checking', utrReason: '' });
    }
    return (await ref.get()).val();
  } finally { await ref.child('lock').remove().catch(() => {}); }
}

async function refreshDirect(o) {
  if (o.status !== 'pending') return o;
  if (!o.utr) {
    if (Date.now() > o.expiresAt) { await setFinal(o.id, 'expired'); return (await db.ref('orders/' + o.id).get()).val() || o; }
    return o;
  }
  if (o.utrState === 'rejected') return o;
  const since = Date.now() - (o.utrSubmittedAt || Date.now());
  if (Date.now() - (directChecked.get(o.id) || 0) < (since < 600000 ? 30000 : 300000)) return o;
  directChecked.set(o.id, Date.now());
  verifyDirect(o.id).catch(e => console.error('verifyDirect:', e.message));     // runs in background; the poll never waits for Gmail
  return o;
}

let sweepingD = false;
async function sweepDirect() {
  if (sweepingD) return; sweepingD = true;
  try {
    const snap = await db.ref('verifyQueue').limitToFirst(50).get();
    const ids = []; snap.forEach(c => { ids.push(c.key); });
    for (const id of ids.slice(0, 10)) {
      const o = (await db.ref('orders/' + id).get()).val();
      if (!o || o.status !== 'pending' || !o.utr || o.utrState === 'rejected') { await db.ref('verifyQueue/' + id).remove(); continue; }
      await refreshDirect(o);
    }
  } finally { sweepingD = false; }
}

/* ---------- auth middleware ---------- */
const mAuth = ah(async (req, res, next) => {
  const p = readToken(bearer(req));
  if (!p || p.r !== 'm') return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
  const u = (await db.ref('users/' + p.u).get()).val();
  if (!u || String(u.pass).slice(-8) !== p.pv) return fail(res, 401, 'UNAUTHORIZED', 'Session expired. Please log in again.');
  if (u.status === 'blocked') return fail(res, 403, 'BLOCKED', 'Your account is blocked. Contact support.');
  req.user = u; next();
});
const aAuth = ah(async (req, res, next) => {
  const p = readToken(bearer(req));
  if (!p || p.r !== 'a') return fail(res, 401, 'UNAUTHORIZED', 'Please sign in again.');
  const a = (await db.ref('settings/admin').get()).val();
  if (!a || String(a.pass).slice(-8) !== p.pv) return fail(res, 401, 'UNAUTHORIZED', 'Session expired. Please sign in again.');
  req.admin = a; next();
});
const keyAuth = ah(async (req, res, next) => {
  const k = String(req.headers['x-payx-key'] || '').trim();
  if (!k) return fail(res, 401, 'INVALID_API_KEY', 'Missing X-PayX-Key header.');
  if (!/^[a-z0-9_]{10,80}$/.test(k)) return fail(res, 401, 'INVALID_API_KEY', 'Invalid API key.');
  const uid = (await db.ref('apiKeys/' + k).get()).val();
  const u = uid && (await db.ref('users/' + uid).get()).val();
  if (!u) return fail(res, 401, 'INVALID_API_KEY', 'Invalid API key.');
  if (u.status === 'blocked') return fail(res, 403, 'BLOCKED', 'This merchant account is blocked.');
  req.user = u; req.testMode = !!u.testKey && u.testKey === k; next();
});

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(cors(ORIGINS.length ? { origin: ORIGINS } : { origin: true }));
app.use(express.json({ limit: '20kb' }));
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); if (req.path.startsWith('/admin')) res.set('X-Frame-Options', 'DENY'); next(); });
app.get('/health', (req, res) => res.json({ ok: true, time: Date.now() }));

/* ----- public ----- */
app.get('/api/config/public', ah(async (req, res) => { const c = await getCfg(); ok(res, { config: { siteName: c.siteName, tagline: c.tagline, support: c.support, feePercent: c.feePercent, minAmount: c.minAmount, maxAmount: c.maxAmount, maintenance: c.maintenance, paymentUpiId: c.paymentUpiId || '', famUnlockFee: Number(c.famUnlockFee ?? 99), theme: c.theme, aiEnabled: c.aiEnabled !== false, aiWelcome: c.aiWelcome || 'Hi! I am ORVIX PAY AI. Ask me about API integration, payment status, webhooks, wallet or Premium membership.', premiumEnabled: c.premiumEnabled !== false, premiumPrice: Number(c.premiumPrice ?? 399), premiumDays: Number(c.premiumDays ?? 30), premiumDescription: c.premiumDescription || 'More benefits for growing merchants.', premiumBenefit1: c.premiumBenefit1 || 'Priority support', premiumBenefit2: c.premiumBenefit2 || 'Faster support response', premiumBenefit3: c.premiumBenefit3 || 'Premium merchant tools' } }); }));

app.post('/api/auth/signup', limit('auth', 10, 60000), ah(async (req, res) => {
  const name = String(req.body.name || '').trim(), email = String(req.body.email || '').trim().toLowerCase(), pw = String(req.body.password || '');
  if (name.length < 2 || name.length > 60) return fail(res, 400, 'VALIDATION_ERROR', 'Enter your name (2 to 60 characters).');
  if (!/^[^\s@\/#$\[\]]+@[^\s@\/#$\[\]]+\.[^\s@\/#$\[\]]+$/.test(email) || email.length > 120) return fail(res, 400, 'VALIDATION_ERROR', 'Enter a valid email address.');
  if (pw.length < 6 || pw.length > 100) return fail(res, 400, 'VALIDATION_ERROR', 'Password needs at least 6 characters.');
  const id = rid('M', 10), key = email.replace(/\./g, ',');
  const tx = await db.ref('emailIndex/' + key).transaction(v => v ? undefined : id);
  if (!tx.committed) return fail(res, 409, 'EMAIL_EXISTS', 'This email is already registered. Log in instead.');
  const apiKey = 'px_live_' + rid('', 28).toLowerCase(), testKey = 'px_test_' + rid('', 28).toLowerCase(), pass = await hashPw(pw);
  const u = { id, name, email, pass, apiKey, testKey, balance: 0, totalReceived: 0, successCount: 0, status: 'active', webhookUrl: '', createdAt: Date.now() };
  await db.ref().update({ ['users/' + id]: u, ['apiKeys/' + apiKey]: id, ['apiKeys/' + testKey]: id });
  ok(res, { token: signToken({ r: 'm', u: id, pv: pass.slice(-8) }, 30 * 864e5), user: safeUser(u) });
}));
app.post('/api/auth/login', limit('auth', 10, 60000), ah(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), pw = String(req.body.password || '');
  const emailKey = email.replace(/\./g, ',');
  let id = email && (await db.ref('emailIndex/' + emailKey).get()).val();
  let u = id && (await db.ref('users/' + id).get()).val();

  // Backward-compatible login: if an older account has no emailIndex entry,
  // find it by the stored email and repair the index for future logins.
  if (!u && email) {
    const snap = await db.ref('users').get();
    snap.forEach(c => {
      if (!u) {
        const v = c.val() || {};
        if (String(v.email || '').trim().toLowerCase() === email) { id = c.key; u = v; }
      }
    });
    if (u && id) await db.ref('emailIndex/' + emailKey).set(id);
  }

  if (!u || !(await checkPw(pw, u.pass, u.email))) return fail(res, 401, 'BAD_LOGIN', 'Wrong email or password.');
  if (u.status === 'blocked') return fail(res, 403, 'BLOCKED', 'Your account is blocked. Contact support.');
  if (!u.pass.startsWith('scrypt$')) { u.pass = await hashPw(pw); await db.ref('users/' + id + '/pass').set(u.pass); }
  ok(res, { token: signToken({ r: 'm', u: id, pv: u.pass.slice(-8) }, 30 * 864e5), user: safeUser(u) });
}));

app.post('/api/checkout/create', limit('cocreate', 30, 60000), ah(async (req, res) => {
  const m = typeof req.body.merchantId === 'string' && /^M[A-Z0-9]{6,20}$/.test(req.body.merchantId) && (await db.ref('users/' + req.body.merchantId).get()).val();
  if (!m) return fail(res, 404, 'NOT_FOUND', 'Merchant not found.');
  const o = await createOrder(m, req.body.amount, { ref: req.body.ref, redirectUrl: req.body.redirect, source: 'link' });
  ok(res, { orderId: o.id });
}));
app.get('/api/checkout/:id', limit('coget', 90, 60000), ah(async (req, res) => {
  if (!ORDER_ID.test(req.params.id)) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  let o = (await db.ref('orders/' + req.params.id).get()).val();
  if (!o) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  o = await refresh(o);
  ok(res, { order: pubOrder(o) });
}));
app.post('/api/checkout/:id/prepare', limit('coprep', 20, 60000), ah(async (req, res) => {
  if (!ORDER_ID.test(req.params.id)) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  const cfg = await getCfg();
  if (cfg.maintenance) return fail(res, 503, 'MAINTENANCE', 'ORVIX PAY is temporarily under maintenance. Please try again in a few minutes.');
  const ref = db.ref('orders/' + req.params.id); let o = (await ref.get()).val();
  if (!o) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  if (o.status !== 'created') return ok(res, { order: pubOrder(o) });
  if (Date.now() > o.expiresAt) { await setFinal(o.id, 'expired'); return ok(res, { order: pubOrder({ ...o, status: 'expired' }) }); }
  if (o.test) {                              // sandbox: no provider, the checkout page offers "simulate" buttons
    const t0 = Date.now(), exp = t0 + cfg.expiryMin * 60000;
    const tx = await ref.transaction(v => { if (!v) return v; if (v.status !== 'created') return; return { ...v, status: 'pending', startedAt: t0, expiresAt: exp }; });
    return ok(res, { order: pubOrder(tx.committed ? tx.snapshot.val() : ((await ref.get()).val() || o)) });
  }
  if (o.mode === 'direct') {                 // customer pays the merchant's own Fam UPI ID, then submits the UTR
    const t0 = Date.now(), exp = t0 + cfg.expiryMin * 60000;
    const tx = await ref.transaction(v => { if (!v) return v; if (v.status !== 'created') return; return { ...v, status: 'pending', startedAt: t0, expiresAt: exp, utrDeadline: t0 + 864e5 }; });
    return ok(res, { order: pubOrder(tx.committed ? tx.snapshot.val() : ((await ref.get()).val() || o)) });
  }
  const lock = await ref.child('lock').transaction(v => (v && Date.now() - v < 30000) ? undefined : Date.now());
  if (!lock.committed) return ok(res, { order: pubOrder((await ref.get()).val()) });
  const d = await fam('/api/v1/orders', { method: 'POST', body: JSON.stringify({ amount: payOf(o), reference: o.id }) });
  if (!d.success || !d.order) { await ref.child('lock').remove(); return fail(res, 502, 'PROVIDER_ERROR', (d.error && d.error.message) || 'Payment provider did not respond. Please try again.'); }
  await ref
.update({
    famOrderId: d.order.id,
    upiId: cfg.paymentUpiId || d.order.upiId || '',
    status: 'pending',
    startedAt: Date.now(),
    expiresAt: Date.now() + cfg.expiryMin * 60000
  });
  ok(res, { order: pubOrder((await ref.get()).val()) });
}));

app.post('/api/checkout/:id/simulate', limit('csim', 30, 60000), ah(async (req, res) => {
  if (!ORDER_ID.test(req.params.id)) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  const ref = db.ref('orders/' + req.params.id), o = (await ref.get()).val();
  if (!o || !o.test) return fail(res, 404, 'NOT_FOUND', 'Order not found.');           // only sandbox orders can be simulated
  if (o.status !== 'pending') return fail(res, 409, 'NOT_PENDING', 'This test order is not waiting for payment.');
  if (req.body.result === 'failed') await setFinal(o.id, 'failed'); else await finalizeSuccess(o.id);
  ok(res, { order: pubOrder((await ref.get()).val() || o) });
}));
app.post('/api/checkout/:id/utr', limit('coutr', 20, 60000), ah(async (req, res) => {
  if (!ORDER_ID.test(req.params.id)) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  const utr = famMail.normalizeUtr(req.body.utr);
  if (!utr) return fail(res, 400, 'VALIDATION_ERROR', 'Enter the UTR / transaction ID shown in your UPI app (usually 12 digits).');
  const ref = db.ref('orders/' + req.params.id);
  const o0 = (await ref.get()).val();
  if (!o0 || o0.mode !== 'direct') return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  if ((await db.ref('utrIndex/' + famMail.utrKey(utr)).get()).exists()) return fail(res, 409, 'DUPLICATE_UTR', 'This UTR has already been used for another payment.');
  const now = Date.now();
  const tx = await ref.transaction(o => {
    if (!o) return o;
    if (!['pending', 'expired'].includes(o.status) || !o.startedAt || now > (o.utrDeadline || 0) || (o.utrTries || 0) >= MAX_UTR_TRIES) return;
    o.utr = utr; o.utrSubmittedAt = now; o.utrTries = (o.utrTries || 0) + 1; o.utrState = 'checking'; o.utrReason = ''; o.status = 'pending';
    return o;
  });
  if (!tx.committed) {
    const cur = (await ref.get()).val() || o0;
    return fail(res, 409, 'UTR_NOT_ACCEPTED', (cur.utrTries || 0) >= MAX_UTR_TRIES ? 'Too many attempts for this order. Please contact the merchant.' : 'This payment can no longer accept a UTR.');
  }
  await db.ref('verifyQueue/' + o0.id).set(now);
  verifyDirect(o0.id).catch(e => console.error('verifyDirect:', e.message));
  ok(res, { order: pubOrder(tx.snapshot.val()) });
}));

/* ----- merchant panel ----- */
app.get('/api/me', mAuth, ah(async (req, res) => {
  if (!req.user.testKey) { const tk = 'px_test_' + rid('', 28).toLowerCase(); await db.ref().update({ ['users/' + req.user.id + '/testKey']: tk, ['apiKeys/' + tk]: req.user.id }); req.user.testKey = tk; }
  const [snap, led, wd, wh] = await Promise.all([
    db.ref('orders').orderByChild('merchantId').equalTo(req.user.id).get(),
    db.ref('walletLedger/' + req.user.id).limitToLast(200).get(),
    db.ref('withdrawals').orderByChild('merchantId').equalTo(req.user.id).limitToLast(100).get(),
    db.ref('webhookDeliveries/' + req.user.id).limitToLast(50).get()
  ]);
  const l = [], wallet = [], withdrawals = [], webhooks = [];
  snap.forEach(c => { l.push(cleanOrder(c.val())); });
  led.forEach(c => { wallet.push(c.val()); });
  wd.forEach(c => { withdrawals.push(c.val()); });
  wh.forEach(c => { webhooks.push(c.val()); });
  webhooks.sort((a, b) => b.createdAt - a.createdAt);
  l.sort((a, b) => b.createdAt - a.createdAt);
  wallet.sort((a, b) => b.createdAt - a.createdAt);
  withdrawals.sort((a, b) => b.createdAt - a.createdAt);
  const u = safeUser(req.user);
  u.pendingBalance = withdrawals.filter(x => x.status === 'pending').reduce((n, x) => n + Number(x.amount || 0), 0);
  ok(res, { user: u, orders: l.slice(0, 300), wallet: wallet.slice(0, 200), withdrawals: withdrawals.slice(0, 100), webhooks: webhooks.slice(0, 50) });
}));
app.post('/api/me/withdrawals', mAuth, limit('withdraw', 10, 60000), ah(async (req, res) => {
  const amount = r2(Number(req.body.amount));
  const upiId = String(req.body.upiId || '').trim().slice(0, 120);
  if (!isFinite(amount) || amount <= 0 || amount > 100000000) return fail(res, 400, 'VALIDATION_ERROR', 'Enter a valid withdrawal amount.');
  if (!upiId || upiId.length < 3) return fail(res, 400, 'VALIDATION_ERROR', 'Enter a valid UPI ID.');
  const id = rid('WD', 12);
  const userRef = db.ref('users/' + req.user.id);
  const tx = await userRef.transaction(u => {
    if (!u) return u;
    if (Number(u.balance || 0) < amount) return;
    u.balance = r2(Number(u.balance || 0) - amount);
    return u;
  });
  if (!tx.committed) return fail(res, 400, 'INSUFFICIENT_BALANCE', 'Insufficient wallet balance.');
  const w = { id, merchantId: req.user.id, merchantName: req.user.name, amount, upiId, status: 'pending', createdAt: Date.now() };
  try {
    await db.ref('withdrawals/' + id).set(w);
    await db.ref('walletLedger/' + req.user.id + '/' + id).set({ id, merchantId: req.user.id, type: 'withdrawal', direction: 'debit', amount, reference: id, note: 'Withdrawal request', status: 'pending', createdAt: w.createdAt });
  } catch (e) {
    await userRef.transaction(u => { if (!u) return u; u.balance = r2(Number(u.balance || 0) + amount); return u; });
    throw e;
  }
  ok(res, { withdrawal: w });
}));
app.put('/api/me', mAuth, ah(async (req, res) => {
  const name = String(req.body.name || '').trim(), w = String(req.body.webhookUrl || '').trim();
  if (name.length < 2 || name.length > 60) return fail(res, 400, 'VALIDATION_ERROR', 'Enter your name.');
  if (w && (w.length > 500 || !safeUrl(w))) return fail(res, 400, 'VALIDATION_ERROR', 'Webhook must be a public http(s) URL.');
  await db.ref('users/' + req.user.id).update({ name, webhookUrl: w }); ok(res);
}));
app.post('/api/me/webhooks/:orderId/retry', mAuth, limit('hookretry', 10, 60000), ah(async (req, res) => {
  const id = String(req.params.orderId || '');
  if (!ORDER_ID.test(id)) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  const order = (await db.ref('orders/' + id).get()).val();
  if (!order || order.merchantId !== req.user.id) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  if (!['success', 'failed', 'expired'].includes(order.status)) return fail(res, 409, 'ORDER_NOT_FINAL', 'Webhook can be retried after the payment reaches a final status.');
  if (!req.user.webhookUrl || !safeUrl(req.user.webhookUrl)) return fail(res, 400, 'WEBHOOK_NOT_CONFIGURED', 'Save a valid HTTPS webhook URL in Account first.');
  const result = await sendHook(order, 'payment.' + order.status);
  ok(res, { delivery: result });
}));
app.get('/api/me/webhooks', mAuth, ah(async (req, res) => {
  const snap = await db.ref('webhookDeliveries/' + req.user.id).limitToLast(100).get();
  const deliveries = []; snap.forEach(c => deliveries.push(c.val()));
  deliveries.sort((a, b) => b.createdAt - a.createdAt);
  ok(res, { deliveries: deliveries.slice(0, 100) });
}));

app.put('/api/me/password', mAuth, limit('pw', 10, 60000), ah(async (req, res) => {
  const pw = String(req.body.password || ''); if (pw.length < 6 || pw.length > 100) return fail(res, 400, 'VALIDATION_ERROR', 'Password needs at least 6 characters.');
  const pass = await hashPw(pw); await db.ref('users/' + req.user.id + '/pass').set(pass);
  ok(res, { token: signToken({ r: 'm', u: req.user.id, pv: pass.slice(-8) }, 30 * 864e5) });
}));
app.post('/api/me/apikey', mAuth, ah(async (req, res) => {
  if (req.body && req.body.mode === 'test') {
    const tk = 'px_test_' + rid('', 28).toLowerCase(), upd = { ['apiKeys/' + tk]: req.user.id, ['users/' + req.user.id + '/testKey']: tk };
    if (req.user.testKey) upd['apiKeys/' + req.user.testKey] = null;
    await db.ref().update(upd);
    return ok(res, { testKey: tk });
  }
  const nk = 'px_live_' + rid('', 28).toLowerCase();
  await db.ref().update({ ['apiKeys/' + req.user.apiKey]: null, ['apiKeys/' + nk]: req.user.id, ['users/' + req.user.id + '/apiKey']: nk });
  ok(res, { apiKey: nk });
}));
/* ----- connect your own Fam account ----- */
const famTries = new Map();
app.get('/api/me/fam', mAuth, ah(async (req, res) => ok(res, { fam: req.user.fam || null, available: !!FAM_KEY32, unlocked: await famUnlocked(req.user), fee: Number((await getCfg()).famUnlockFee) })));
app.post('/api/me/fam', mAuth, limit('famconnect', 10, 600000), ah(async (req, res) => {
  if (!FAM_KEY32) return fail(res, 503, 'NOT_CONFIGURED', 'Connecting a Fam account is not enabled on this server yet. Ask the admin to set FAM_ACCOUNT_KEY.');
  if (!(await famUnlocked(req.user))) return fail(res, 402, 'FAM_LOCKED', 'Unlock this feature first (one-time fee set by the admin).');
  const uid = req.user.id, now = Date.now();
  const hits = (famTries.get(uid) || []).filter(t => now - t < 600000);
  if (hits.length >= 5) return fail(res, 429, 'RATE_LIMITED', 'Too many attempts. Please try again in 10 minutes.');
  hits.push(now); famTries.set(uid, hits);
  const gmail = String(req.body.gmail || '').trim().toLowerCase(), pw = String(req.body.appPassword || '').replace(/\s+/g, '');
  const upi = String(req.body.upi || '').trim().toLowerCase(), store = String(req.body.storeName || '').replace(/[^\w .&'\-]/g, '').trim().slice(0, 40);
  if (!FAM_RX.gmail.test(gmail)) return fail(res, 400, 'VALIDATION_ERROR', 'Enter the @gmail.com address that receives your Fam payment e-mails.');
  if (!FAM_RX.pw.test(pw)) return fail(res, 400, 'VALIDATION_ERROR', 'The Gmail App Password is 16 letters (Google Account > Security > App passwords).');
  if (!FAM_RX.upi.test(upi)) return fail(res, 400, 'VALIDATION_ERROR', 'Enter your Fam UPI ID, for example name@fam.');
  const cur = (await db.ref('famAccounts/' + uid).get()).val();
  if (cur && (cur.gmail !== gmail || cur.upi !== upi) && await hasOpenDirect(uid)) return fail(res, 409, 'HAS_OPEN_ORDERS', 'You have payments still in progress. Switch accounts after they finish.');
  const t = await famMail.testLogin({}, { gmail, appPassword: pw });
  if (!t.ok) {
    if (t.code === 'imap_libs_missing') return fail(res, 503, 'NOT_CONFIGURED', 'The server is missing its Gmail libraries (admin: npm i imapflow mailparser).');
    if (t.code === 'imap_unreachable') return fail(res, 502, 'GMAIL_UNREACHABLE', 'Could not reach Gmail right now. Please try again.');
    return fail(res, 400, 'LOGIN_FAILED', 'Gmail login failed. Check that 2-Step Verification is ON, the App Password is correct and IMAP is enabled in Gmail settings.');
  }
  const claim = async p => (await db.ref(p).transaction(v => (!v || v === uid) ? uid : undefined)).committed;
  const gk = 'famIndex/gmail/' + sha(gmail), uk = 'famIndex/upi/' + sha(upi);
  if (!(await claim(gk))) return fail(res, 409, 'ALREADY_CONNECTED', 'This Gmail is already connected to another merchant.');
  if (!(await claim(uk))) { if (!cur || cur.gmail !== gmail) await db.ref(gk).remove(); return fail(res, 409, 'ALREADY_CONNECTED', 'This UPI ID is already connected to another merchant.'); }
  const rec = { gmail, upi, storeName: store || req.user.name, passEnc: sealSecret(uid, pw), status: 'active', lastError: '', connectedAt: now, verifiedAt: now };
  const pub = { connected: true, gmail: maskGmail(gmail), upi, storeName: rec.storeName, status: 'active', lastError: '', connectedAt: now };
  const upd = { ['famAccounts/' + uid]: rec, ['users/' + uid + '/fam']: pub };
  if (cur && cur.gmail !== gmail) upd['famIndex/gmail/' + sha(cur.gmail)] = null;
  if (cur && cur.upi !== upi) upd['famIndex/upi/' + sha(cur.upi)] = null;
  await db.ref().update(upd);
  famGate.reset(uid);
  ok(res, { fam: pub });
}));
app.post('/api/me/fam/unlock', mAuth, limit('famunlock', 10, 60000), ah(async (req, res) => {
  const cfg = await getCfg(), uid = req.user.id;
  if (await famUnlocked(req.user)) return ok(res, { unlocked: true });
  const fee = r2(Number(cfg.famUnlockFee));
  const ptr = (await db.ref('famUnlockOrders/' + uid).get()).val();
  if (ptr) {                                                   // reuse the still-open unlock order instead of piling up new ones
    const ex = (await db.ref('orders/' + ptr).get()).val();
    if (ex && ex.kind === 'famUnlock' && ['created', 'pending'].includes(ex.status) && ex.payAmount === fee && ex.expiresAt > Date.now()) return ok(res, { unlocked: false, amount: fee, checkoutUrl: checkoutUrl(req, ex.id) });
  }
  const id = rid('PX', 12), now = Date.now();
  const o = { id, merchantId: 'platform', payerId: uid, kind: 'famUnlock', merchantName: 'ORVIX PAY · Fam account unlock', amount: fee, payAmount: fee, fee: 0, net: 0,
    ref: 'FAM-UNLOCK-' + uid, note: 'One-time Fam account unlock', redirectUrl: '', source: 'unlock', status: 'created', createdAt: now, expiresAt: now + 864e5 };
  await db.ref().update({ ['orders/' + id]: o, ['famUnlockOrders/' + uid]: id });
  ok(res, { unlocked: false, amount: fee, checkoutUrl: checkoutUrl(req, id) });
}));
app.delete('/api/me/fam', mAuth, ah(async (req, res) => {
  const uid = req.user.id, cur = (await db.ref('famAccounts/' + uid).get()).val();
  if (!cur) return ok(res);
  if (await hasOpenDirect(uid)) return fail(res, 409, 'HAS_OPEN_ORDERS', 'You have payments still in progress. Disconnect after they finish.');
  await db.ref().update({ ['famAccounts/' + uid]: null, ['users/' + uid + '/fam']: null, ['famIndex/gmail/' + sha(cur.gmail)]: null, ['famIndex/upi/' + sha(cur.upi)]: null });
  famGate.reset(uid);
  ok(res);
}));
app.post('/api/me/orders', mAuth, limit('meorders', 60, 60000), ah(async (req, res) => {
  const o = await createOrder(req.user, req.body.amount, { ref: req.body.ref, note: req.body.note, source: 'link', test: !!req.body.test });
  ok(res, { order: cleanOrder(o) });
}));

/* ----- merchant server-to-server API (X-PayX-Key) ----- */
const v1 = (req, o) => ({ id: o.id, livemode: !o.test, amount: o.amount, payableAmount: payOf(o), currency: 'INR', reference: o.ref || '', status: o.status, createdAt: o.createdAt, paidAt: o.paidAt || null, checkoutUrl: checkoutUrl(req, o.id) });
app.post('/api/v1/orders', keyAuth, limit('v1create', 120, 60000), ah(async (req, res) => {
  const o = await createOrder(req.user, req.body.amount, { ref: req.body.reference, note: req.body.note, redirectUrl: req.body.redirectUrl, source: 'api', test: !!req.testMode });
  res.status(201).json({ success: true, order: v1(req, o) });
}));
app.get('/api/v1/orders/:id', keyAuth, limit('v1get', 120, 60000), ah(async (req, res) => {
  if (!ORDER_ID.test(req.params.id)) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  let o = (await db.ref('orders/' + req.params.id).get()).val();
  if (!o || o.merchantId !== req.user.id) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  o = await refresh(o);
  ok(res, { order: v1(req, o) });
}));

/* ----- admin ----- */
app.post('/api/admin/login', limit('alogin', 8, 600000), ah(async (req, res) => {
  const u = String(req.body.username || '').trim(), p = String(req.body.password || '');
  const a = (await db.ref('settings/admin').get()).val();
  if (!a || !safeEq(a.user, u) || !(await checkPw(p, a.pass, a.user))) return fail(res, 401, 'BAD_LOGIN', 'Wrong username or password.');
  if (!a.pass.startsWith('scrypt$')) { a.pass = await hashPw(p); await db.ref('settings/admin/pass').set(a.pass); }
  ok(res, { token: signToken({ r: 'a', pv: a.pass.slice(-8) }, 12 * 3600e3) });
}));
app.get('/api/admin/data', aAuth, ah(async (req, res) => {
  const [us, os, wd, docs, promptsSnap, cfg] = await Promise.all([
    db.ref('users').get(),
    db.ref('orders').orderByChild('createdAt').limitToLast(500).get(),
    db.ref('withdrawals').orderByChild('createdAt').limitToLast(300).get(),
    db.ref('settings/apiDocs').orderByChild('order').get(),
    db.ref('settings/aiPrompts').orderByChild('order').get(),
    getCfg(true)
  ]);
  const users = [], orders = [], withdrawals = [], apiDocs = [], prompts = [];
  us.forEach(c => { users.push(safeUser(c.val())); });
  os.forEach(c => { const v = c.val(); if (v && !v.test) orders.push(cleanOrder(v)); });
  wd.forEach(c => { withdrawals.push(c.val()); });
  docs.forEach(c => { apiDocs.push(c.val()); });
  promptsSnap.forEach(c => { prompts.push(c.val()); });
  users.sort((a, b) => b.createdAt - a.createdAt); orders.sort((a, b) => b.createdAt - a.createdAt); withdrawals.sort((a, b) => b.createdAt - a.createdAt);
  ok(res, { users, orders, config: cfg, famConfigured: !!FAM_KEY, merchantFamConfigured: false, withdrawals, topups: [], apiDocs, prompts });
}));
app.put('/api/admin/theme', aAuth, ah(async (req, res) => {
  const t = cleanTheme(req.body && req.body.theme);
  await db.ref('settings/config/theme').set(t); await getCfg(true);
  ok(res, { theme: t });
}));
app.put('/api/admin/config', aAuth, ah(async (req, res) => {
  const b = req.body, n = x => Number(x);
  const v = { siteName: String(b.siteName || 'ORVIX PAY').trim().slice(0, 40) || 'ORVIX PAY', tagline: String(b.tagline || '').trim().slice(0, 120), support: String(b.support || '').trim().slice(0, 300), feePercent: n(b.feePercent), minAmount: n(b.minAmount), maxAmount: n(b.maxAmount), expiryMin: n(b.expiryMin), maintenance: !!b.maintenance, paymentUpiId: String(b.paymentUpiId ?? '').trim().slice(0, 120), aiEnabled: b.aiEnabled !== false, aiWelcome: String(b.aiWelcome || 'Hi! I am ORVIX PAY AI. Ask me about API integration, payment status, webhooks, wallet or Premium membership.').slice(0, 500), premiumEnabled: b.premiumEnabled !== false, premiumPrice: n(b.premiumPrice ?? 399), premiumDays: n(b.premiumDays ?? 30), premiumDescription: String(b.premiumDescription || 'More benefits for growing merchants.').slice(0, 250), premiumBenefit1: String(b.premiumBenefit1 || 'Priority support').slice(0, 120), premiumBenefit2: String(b.premiumBenefit2 || 'Faster support response').slice(0, 120), premiumBenefit3: String(b.premiumBenefit3 || 'Premium merchant tools').slice(0, 120), famUnlockFee: n(b.famUnlockFee ?? 99) };
  if ([v.feePercent, v.minAmount, v.maxAmount, v.expiryMin, v.premiumPrice, v.premiumDays, v.famUnlockFee].some(x => !isFinite(x) || x < 0) || v.minAmount > v.maxAmount || v.expiryMin < 1 || v.feePercent > 50 || v.premiumDays < 1 || v.premiumDays > 3650 || v.premiumPrice > 10000000 || v.famUnlockFee > 1000000) return fail(res, 400, 'VALIDATION_ERROR', 'Check the numeric settings, limits and membership duration.');
  v.theme = (await getCfg()).theme;                      // appearance is saved separately; never wipe it from here
  await db.ref('settings/config').set(v); await getCfg(true); ok(res);
}));
app.post('/api/admin/test-fam', aAuth, ah(async (req, res) => {
  if (!FAM_KEY) return ok(res, { valid: false, message: 'FAMAPI_KEY is not set on the server.' });
  const d = await fam('/api/v1/orders/ord_connection_test');
  if (d.success || (d.error && d.error.code === 'NOT_FOUND')) return ok(res, { valid: true, message: 'FamApi is reachable and the key is valid.' });
  ok(res, { valid: false, message: (d.error && d.error.message) || 'FamApi rejected the key.' });
}));
app.post('/api/admin/orders/:id/mark', aAuth, ah(async (req, res) => {
  if (!ORDER_ID.test(req.params.id)) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  const s = req.body.status; if (!['success', 'failed'].includes(s)) return fail(res, 400, 'VALIDATION_ERROR', 'Invalid status.');
  if (!(await db.ref('orders/' + req.params.id).get()).exists()) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  if (s === 'success') await finalizeSuccess(req.params.id); else await setFinal(req.params.id, 'failed');
  ok(res);
}));
app.post('/api/admin/users/:id/status', aAuth, ah(async (req, res) => {
  const s = req.body.status; if (!['active', 'blocked'].includes(s)) return fail(res, 400, 'VALIDATION_ERROR', 'Invalid status.');
  if (!(await db.ref('users/' + req.params.id).get()).exists()) return fail(res, 404, 'NOT_FOUND', 'Merchant not found.');
  await db.ref('users/' + req.params.id + '/status').set(s); ok(res);
}));
app.post('/api/admin/users/:id/fam-unlock', aAuth, ah(async (req, res) => {
  const id = String(req.params.id);
  if (!(await db.ref('users/' + id).get()).exists()) return fail(res, 404, 'NOT_FOUND', 'Merchant not found.');
  const on = !!req.body.unlocked, p = 'users/' + id + '/';
  await db.ref().update({ [p + 'famUnlocked']: on, [p + 'famUnlockedAt']: on ? Date.now() : null, [p + 'famUnlockedBy']: on ? 'admin' : null });
  ok(res);
}));
app.post('/api/admin/users/:id/password', aAuth, ah(async (req, res) => {
  const pw = String(req.body.password || ''); if (pw.length < 6 || pw.length > 100) return fail(res, 400, 'VALIDATION_ERROR', 'Password needs 6+ characters.');
  if (!(await db.ref('users/' + req.params.id).get()).exists()) return fail(res, 404, 'NOT_FOUND', 'Merchant not found.');
  await db.ref('users/' + req.params.id + '/pass').set(await hashPw(pw)); ok(res);
}));
app.post('/api/admin/users/:id/balance', aAuth, ah(async (req, res) => {
  const d = Number(req.body.delta); if (!isFinite(d) || Math.abs(d) > 1e9) return fail(res, 400, 'VALIDATION_ERROR', 'Invalid amount.');
  if (!(await db.ref('users/' + req.params.id).get()).exists()) return fail(res, 404, 'NOT_FOUND', 'Merchant not found.');
  await db.ref('users/' + req.params.id + '/balance').transaction(b => r2((b || 0) + d)); ok(res);
}));
app.post('/api/admin/wallet/withdrawals/:id/approve', aAuth, ah(async (req, res) => {
  const ref = db.ref('withdrawals/' + req.params.id);
  const tx = await ref.transaction(w => {
    if (!w) return w;
    if (w.status !== 'pending') return w;
    w.status = 'paid';
    w.payoutReference = String(req.body.payoutReference || '').slice(0, 120);
    w.paidAt = Date.now();
    return w;
  });
  if (!tx.committed || !tx.snapshot.exists()) return fail(res, 404, 'NOT_FOUND', 'Withdrawal not found.');
  const w = tx.snapshot.val();
  await db.ref('walletLedger/' + w.merchantId + '/' + w.id).update({ status: 'paid', payoutReference: w.payoutReference, completedAt: w.paidAt });
  ok(res, { withdrawal: w });
}));
app.post('/api/admin/wallet/withdrawals/:id/reject', aAuth, ah(async (req, res) => {
  const ref = db.ref('withdrawals/' + req.params.id);
  const tx = await ref.transaction(w => {
    if (!w) return w;
    if (w.status !== 'pending') return w;
    w.status = 'rejected';
    w.reason = String(req.body.reason || 'Rejected').slice(0, 300);
    w.closedAt = Date.now();
    return w;
  });
  if (!tx.committed || !tx.snapshot.exists()) return fail(res, 404, 'NOT_FOUND', 'Withdrawal not found.');
  const w = tx.snapshot.val();
  await db.ref('users/' + w.merchantId).transaction(u => { if (!u) return u; u.balance = r2(Number(u.balance || 0) + Number(w.amount || 0)); return u; });
  await db.ref('walletLedger/' + w.merchantId + '/' + w.id).update({ status: 'rejected', reason: w.reason, completedAt: w.closedAt });
  ok(res, { withdrawal: w });
}));

app.get('/api/docs', ah(async (req, res) => {
  const snap = await db.ref('settings/apiDocs').orderByChild('order').get();
  const docs = []; snap.forEach(c => { const d = c.val(); if (d.enabled !== false) docs.push(d); });
  ok(res, { docs });
}));
app.post('/api/admin/docs', aAuth, ah(async (req, res) => {
  const id = rid('DOC', 8);
  const b = req.body || {};
  const d = { id, title: String(b.title || '').slice(0, 120), method: String(b.method || 'POST').slice(0, 10), path: String(b.path || '').slice(0, 200), description: String(b.description || '').slice(0, 1000), auth: String(b.auth || '').slice(0, 200), requestHeaders: String(b.requestHeaders || '').slice(0, 2000), requestBody: String(b.requestBody || '').slice(0, 5000), responseBody: String(b.responseBody || '').slice(0, 5000), curl: String(b.curl || '').slice(0, 5000), notes: String(b.notes || '').slice(0, 1000), order: Number(b.order) || 1, enabled: b.enabled !== false, createdAt: Date.now() };
  if (!d.title || !d.path) return fail(res, 400, 'VALIDATION_ERROR', 'Title and path are required.');
  await db.ref('settings/apiDocs/' + id).set(d); ok(res, { doc: d });
}));
app.put('/api/admin/docs/:id', aAuth, ah(async (req, res) => {
  const ref = db.ref('settings/apiDocs/' + req.params.id);
  if (!(await ref.get()).exists()) return fail(res, 404, 'NOT_FOUND', 'Documentation not found.');
  const b = req.body || {};
  const d = { title: String(b.title || '').slice(0, 120), method: String(b.method || 'POST').slice(0, 10), path: String(b.path || '').slice(0, 200), description: String(b.description || '').slice(0, 1000), auth: String(b.auth || '').slice(0, 200), requestHeaders: String(b.requestHeaders || '').slice(0, 2000), requestBody: String(b.requestBody || '').slice(0, 5000), responseBody: String(b.responseBody || '').slice(0, 5000), curl: String(b.curl || '').slice(0, 5000), notes: String(b.notes || '').slice(0, 1000), order: Number(b.order) || 1, enabled: b.enabled !== false };
  if (!d.title || !d.path) return fail(res, 400, 'VALIDATION_ERROR', 'Title and path are required.');
  await ref.update(d); ok(res, { doc: { id: req.params.id, ...d } });
}));
app.delete('/api/admin/docs/:id', aAuth, ah(async (req, res) => { await db.ref('settings/apiDocs/' + req.params.id).remove(); ok(res); }));

/* ----- built-in AI prompts ----- */
/* ----- ORVIX PAY AI (Gemini) ----- */
// Tries GEMINI_MODEL first, then fallbacks, so a retired model name does not break the assistant.
const AI_MODELS = [...new Set([GEMINI_MODEL, 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest'].filter(Boolean))];
async function aiSystemPrompt() {
  const cfg = await getCfg(), fee = Number(cfg.famUnlockFee);
  return [
    'You are ORVIX PAY AI, the built-in assistant of the ORVIX PAY UPI payment gateway merchant dashboard. Be concise, practical and friendly. Reply in the same language the user writes (Hindi, Hinglish or English).',
    'FACTS ABOUT PAYX (use only these, never invent other endpoints or features):',
    '- Merchants get two API keys in Developer Centre: px_live_... (real payments) and px_test_... (sandbox). Send the key in the header X-PayX-Key from the merchant server only, never from browser code or a mobile app.',
    '- Create a payment: POST /api/v1/orders with JSON {"amount": 499, "reference": "your-order-id", "note": "optional", "redirectUrl": "https://yoursite.com/thanks"}. The response has order {id, livemode, amount, payableAmount, currency, reference, status, createdAt, paidAt, checkoutUrl}. Send the customer to checkoutUrl.',
    '- Check status: GET /api/v1/orders/{id} with the same header. Deliver goods only when status is success (verified from your server), never because of a redirect or a browser callback.',
    `- Service charge: the customer pays the order amount plus ${PAY_EXTRA} rupees for orders from ${PAY_EXTRA_FROM} up to ${PAY_EXTRA2_FROM - 1}, and plus ${PAY_EXTRA2} rupees from ${PAY_EXTRA2_FROM} upwards (100 becomes 102, 1000 becomes 1005). Wallet credit, platform fee and webhooks use the original amount; payableAmount is what the customer pays.`,
    '- Webhook: if the merchant saves a webhook URL, ORVIX PAY POSTs JSON with event "payment.success", orderId, reference, amount and livemode, and a header X-PayX-Signature = HMAC-SHA256 (hex) of the raw body using the merchant API key (the test key for test orders). Verify the signature and handle each order only once.',
    '- Test mode: orders made with the px_test_ key are sandbox; the checkout page shows Simulate successful/failed payment buttons. No real money, no wallet credit.',
    '- Wallet: successful normal payments are credited to the ORVIX PAY wallet (original amount, platform fee percent is set by the admin). Withdrawals are requested from the Wallet tab.',
    `- Own Fam account: a merchant can unlock "Connect your Fam account" with a one-time fee (${fee > 0 ? 'currently ' + fee + ' rupees' : 'currently free'}), then connect their Gmail App Password and Fam UPI ID. Customers then pay the merchant's own UPI directly, enter the UTR on the checkout page, and ORVIX PAY verifies it from that Gmail. Direct payments are not credited to the ORVIX PAY wallet and carry no platform fee.`,
    '- Premium: an optional plan shown in Integrate > Premium; an admin activates it after payment is verified.',
    'RULES: never ask for passwords, OTPs, card details or secret keys. You cannot see the user\'s live orders or balance, say so if asked. Never claim a payment succeeded. If you do not know something about ORVIX PAY, say so and suggest contacting support.'
  ].join('\n');
}
async function askGemini(contents, system) {
  let lastErr = { code: 'AI_PROVIDER_ERROR', status: 502, message: 'ORVIX PAY AI is temporarily unavailable. Please try again shortly.' };
  for (const model of AI_MODELS) {
    const gen = { temperature: 0.4, maxOutputTokens: 1500 };
    if (/gemini-2\.5-flash/.test(model)) gen.thinkingConfig = { thinkingBudget: 0 };   // thinking tokens otherwise eat the answer budget
    let r, d;
    try {
      r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY }, body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: gen }), signal: AbortSignal.timeout(25000) });
      d = await r.json().catch(() => ({}));
    } catch (e) { lastErr = { code: 'AI_NETWORK', status: 502, message: 'Could not reach the AI service. Please try again.', detail: e.message }; continue; }
    const apiMsg = (d.error && d.error.message) || '';
    if (r.ok) {
      const cand = d.candidates && d.candidates[0];
      const text = ((cand && cand.content && cand.content.parts) || []).map(p => p.text || '').join('').trim();
      if (text) return { answer: text, model };
      lastErr = { code: 'AI_EMPTY_RESPONSE', status: 502, message: 'ORVIX PAY AI did not return an answer. Please try again.', detail: (d.promptFeedback && d.promptFeedback.blockReason) || (cand && cand.finishReason) || 'empty' };
      continue;
    }
    console.error('Gemini request failed:', model, r.status, apiMsg);
    if ((r.status === 400 && /api key/i.test(apiMsg)) || r.status === 401 || r.status === 403) return { error: { code: 'AI_KEY_INVALID', status: 503, message: 'ORVIX PAY AI key was rejected by Google. Admin: check GEMINI_API_KEY.', detail: apiMsg } };
    if (r.status === 429) { lastErr = { code: 'AI_BUSY', status: 429, message: 'ORVIX PAY AI is busy right now. Please try again in a minute.', detail: apiMsg }; continue; }
    lastErr = { code: 'AI_PROVIDER_ERROR', status: 502, message: 'ORVIX PAY AI is temporarily unavailable. Please try again shortly.', detail: apiMsg };   // e.g. model retired -> try the next one
  }
  return { error: lastErr };
}
app.post('/api/ai/chat', limit('ai-chat', 20, 60000), ah(async (req, res) => {
  const b = req.body || {};
  const question = String(b.question || '').trim().slice(0, 2000);
  if (!question) return fail(res, 400, 'VALIDATION_ERROR', 'Enter a question first.');
  if (!GEMINI_API_KEY) return fail(res, 503, 'AI_NOT_CONFIGURED', 'ORVIX PAY AI live model is not configured yet. Add GEMINI_API_KEY in backend environment variables.');
  const contents = [];
  for (const h of (Array.isArray(b.history) ? b.history.slice(-8) : [])) {   // short chat memory, strictly alternating user/model turns
    const t = String((h && h.text) || '').trim().slice(0, 1500), role = h && h.role === 'model' ? 'model' : 'user';
    if (!t || (contents.length && contents[contents.length - 1].role === role)) continue;
    contents.push({ role, parts: [{ text: t }] });
  }
  while (contents.length && contents[0].role !== 'user') contents.shift();
  if (contents.length && contents[contents.length - 1].role === 'user') contents.pop();
  contents.push({ role: 'user', parts: [{ text: question }] });
  const out = await askGemini(contents, await aiSystemPrompt());
  if (out.error) return fail(res, out.error.status, out.error.code, out.error.message);
  ok(res, { answer: out.answer });
}));
app.post('/api/admin/test-ai', aAuth, ah(async (req, res) => {
  if (!GEMINI_API_KEY) return ok(res, { valid: false, message: 'GEMINI_API_KEY is not set on the server (Render > Environment).' });
  const out = await askGemini([{ role: 'user', parts: [{ text: 'Reply with the single word OK.' }] }], 'You are a connectivity test.');
  if (out.error) return ok(res, { valid: false, message: out.error.message + (out.error.detail ? ' [' + String(out.error.detail).slice(0, 200) + ']' : '') });
  ok(res, { valid: true, message: 'ORVIX PAY AI works (model: ' + out.model + ').' });
}));

app.get('/api/ai/prompts', ah(async (req, res) => {
  const snap = await db.ref('settings/aiPrompts').orderByChild('order').get();
  const prompts = [];
  snap.forEach(c => { const p = c.val(); if (p.enabled !== false) prompts.push({ id: p.id, title: p.title, category: p.category || 'General', prompt: p.prompt, description: p.description || '', order: p.order || 1 }); });
  ok(res, { prompts });
}));
app.post('/api/admin/prompts', aAuth, ah(async (req, res) => {
  const b = req.body || {}, title = String(b.title || '').trim().slice(0, 120), prompt = String(b.prompt || '').trim().slice(0, 10000);
  if (!title || !prompt) return fail(res, 400, 'VALIDATION_ERROR', 'Prompt title and prompt text are required.');
  const id = rid('PRM', 8);
  const d = { id, title, category: String(b.category || 'General').trim().slice(0, 60) || 'General', prompt, description: String(b.description || '').trim().slice(0, 500), order: Number(b.order) || 1, enabled: b.enabled !== false, createdAt: Date.now(), updatedAt: Date.now() };
  await db.ref('settings/aiPrompts/' + id).set(d); ok(res, { prompt: d });
}));
app.put('/api/admin/prompts/:id', aAuth, ah(async (req, res) => {
  const ref = db.ref('settings/aiPrompts/' + req.params.id);
  if (!(await ref.get()).exists()) return fail(res, 404, 'NOT_FOUND', 'AI prompt not found.');
  const b = req.body || {}, title = String(b.title || '').trim().slice(0, 120), prompt = String(b.prompt || '').trim().slice(0, 10000);
  if (!title || !prompt) return fail(res, 400, 'VALIDATION_ERROR', 'Prompt title and prompt text are required.');
  const d = { title, category: String(b.category || 'General').trim().slice(0, 60) || 'General', prompt, description: String(b.description || '').trim().slice(0, 500), order: Number(b.order) || 1, enabled: b.enabled !== false, updatedAt: Date.now() };
  await ref.update(d); ok(res, { prompt: { id: req.params.id, ...d } });
}));
app.delete('/api/admin/prompts/:id', aAuth, ah(async (req, res) => { await db.ref('settings/aiPrompts/' + req.params.id).remove(); ok(res); }));

app.put('/api/admin/credentials', aAuth, limit('acred', 10, 600000), ah(async (req, res) => {
  const u = String(req.body.username || '').trim(), p = String(req.body.password || '');
  if (u.length < 3 || u.length > 40 || p.length < 6 || p.length > 100) return fail(res, 400, 'VALIDATION_ERROR', 'Username 3+ and password 6+ characters.');
  const pass = await hashPw(p); await db.ref('settings/admin').set({ user: u, pass });
  ok(res, { token: signToken({ r: 'a', pv: pass.slice(-8) }, 12 * 3600e3) });
}));

app.use('/api', (req, res) => fail(res, 404, 'NOT_FOUND', 'Unknown endpoint.'));

/* ----- static front-end ----- */
const PUB = path.join(__dirname, 'public');
app.get('/admin', (req, res) => res.sendFile(path.join(PUB, 'admin.html')));
app.use(express.static(PUB, { index: 'index.html', maxAge: 0 }));

app.use((err, req, res, next) => {
  if (err && err.status && err.code) return fail(res, err.status, err.code, err.message);
  if (err && err.type === 'entity.parse.failed') return fail(res, 400, 'BAD_JSON', 'Invalid JSON body.');
  console.error(err); fail(res, 500, 'INTERNAL_ERROR', 'Something went wrong on our side. Please retry.');
});

/* ---------- start ---------- */
(async () => {
  try {
    if (!(await db.ref('settings/config').get()).exists()) await db.ref('settings/config').set(DEFAULTS);
    if (!(await db.ref('settings/admin').get()).exists()) {
      const u = process.env.ADMIN_USER || 'admin', p = process.env.ADMIN_PASS || 'admin123';
      await db.ref('settings/admin').set({ user: u, pass: await hashPw(p) });
      console.log('Admin account created:', u, p === 'admin123' ? '(DEFAULT PASSWORD - change it in Admin > Settings)' : '');
    }
  } catch (e) { console.error('Firebase connection failed:', e.message); process.exit(1); }
  app.listen(PORT, () => console.log('ORVIX PAY backend listening on', PORT));
})();
