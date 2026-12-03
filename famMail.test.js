'use strict';
// run:  node famMail.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const f = require('./famMail');

const now = Math.floor(Date.now() / 1000);
const istStamp = ts => { // epoch seconds -> "dd/mm/yyyy HH:MM:SS" in IST
  const d = new Date((ts + 19800) * 1000), p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
};
const GOOD_HDR = 'Authentication-Results: mx.google.com;\r\n dkim=pass header.i=@famapp.in;\r\n spf=pass smtp.mailfrom=famapp.in\r\nFrom: FamApp <noreply@famapp.in>';
const mail = (utr, amt, paidTs, over = {}) => ({
  rawHeaders: GOOD_HDR, fromAddress: 'noreply@famapp.in', subject: 'Payment received',
  text: `Payment received\nAmount: ₹${amt}\nUTR: ${utr}\n${istStamp(paidTs)}\n`, ...over
});

test('UTR normalisation', () => {
  assert.equal(f.normalizeUtr('FMPIB6749353033'), '6749353033');
  assert.equal(f.normalizeUtr('UTR: 123456789012'), '123456789012');
  assert.equal(f.normalizeUtr('1234'), null);
  assert.deepEqual(f.utrAliases('6749353033'), ['6749353033', 'FMPIB6749353033']);
  assert.equal(f.utrKey('FMPIB6749353033'), f.utrKey('6749353033'));
});

test('amount parsing never guesses', () => {
  assert.equal(f.parseAmountPaise('You received ₹ 1,250.50 from Rahul'), 125050);
  assert.equal(f.parseAmountPaise('received ₹100 and received ₹200'), null);
  assert.equal(f.parseAmountPaise('no money here'), null);
});

test('body datetimes (IST) parse and reject impossible dates', () => {
  const t = now - 120;
  const out = f.parseBodyDatetimes(istStamp(t));
  assert.ok(out.some(c => c[0] === t));
  assert.equal(f.parseBodyDatetimes('31/02/2026 10:00').length, 0);
});

test('only Gmail-verified Fam mail is trusted', () => {
  const c = f.DEFAULTS;
  assert.equal(f.authOk(c, GOOD_HDR), true);
  assert.equal(f.authOk(c, 'Authentication-Results: mx.google.com; dkim=pass header.i=@evil.com; spf=pass smtp.mailfrom=evil.com'), false);
  assert.equal(f.authOk(c, 'Authentication-Results: evil-relay.example; dkim=pass header.i=@famapp.in'), false);
  assert.equal(f.authOk(c, 'From: noreply@famapp.in'), false);
});

const order = (amount, created, sub) => ({ amount, created, utrSubmittedAt: sub });

test('happy path: verified', () => {
  const em = f.parsePaymentEmail(f.DEFAULTS, mail('123456789012', '100.00', now - 120), '123456789012', now - 100);
  assert.equal(em.senderOk, true); assert.equal(em.utrMatch, true); assert.equal(em.amountPaise, 10000); assert.equal(em.paidSrc, 'body');
  const r = f.evaluateEmails(f.DEFAULTS, [em], order(100, now - 600, now - 60), now);
  assert.equal(r.state, 'verified'); assert.equal(r.receivedPaise, 10000);
});

test('decimal order amount is compared in paise', () => {
  const em = f.parsePaymentEmail(f.DEFAULTS, mail('123456789012', '10.50', now - 120), '123456789012', now - 100);
  assert.equal(f.evaluateEmails(f.DEFAULTS, [em], order(10.5, now - 600, now - 60), now).state, 'verified');
  assert.equal(f.evaluateEmails(f.DEFAULTS, [em], order(10, now - 600, now - 60), now).reason, 'amount_mismatch');
});

test('wrong amount / fake sender / payment before order are NOT verified', () => {
  const em = f.parsePaymentEmail(f.DEFAULTS, mail('123456789012', '100.00', now - 120), '123456789012', now - 100);
  assert.equal(f.evaluateEmails(f.DEFAULTS, [em], order(500, now - 600, now - 60), now).reason, 'amount_mismatch');
  const fake = f.parsePaymentEmail(f.DEFAULTS, mail('123456789012', '100.00', now - 120, { rawHeaders: 'From: scam@evil.com', fromAddress: 'scam@evil.com' }), '123456789012', now - 100);
  assert.equal(f.evaluateEmails(f.DEFAULTS, [fake], order(100, now - 600, now - 60), now).state, 'not_found');
  // payment happened long before this order was created (customer re-using an old UTR)
  const old = f.parsePaymentEmail(f.DEFAULTS, mail('123456789012', '100.00', now - 120), '123456789012', now - 100);
  assert.equal(f.evaluateEmails(f.DEFAULTS, [old], order(100, now + 2000, now - 60), now).reason, 'payment_before_order');
});

test('UTR submitted before the payment time is rejected', () => {
  const em = f.parsePaymentEmail(f.DEFAULTS, mail('123456789012', '100.00', now - 60), '123456789012', now - 50);
  assert.equal(f.evaluateEmails(f.DEFAULTS, [em], order(100, now - 600, now - 1000), now).reason, 'payment_after_utr_submit');
});

test('body time that disagrees with Gmail arrival time is never trusted', () => {
  const em = f.parsePaymentEmail(f.DEFAULTS, mail('123456789012', '100.00', now - 50000), '123456789012', now - 100);
  assert.equal(em.timeConflict, true);
  assert.equal(f.evaluateEmails(f.DEFAULTS, [em], order(100, now - 600, now - 60), now).reason, 'time_inconsistent');
});

test('different UTR in the mail does not match', () => {
  const em = f.parsePaymentEmail(f.DEFAULTS, mail('999999999999', '100.00', now - 120), '123456789012', now - 100);
  assert.equal(em.utrMatch, false);
  assert.equal(f.evaluateEmails(f.DEFAULTS, [em], order(100, now - 600, now - 60), now).state, 'not_found');
});

test('account gate: breaker opens per account only, and serialises sessions', async () => {
  const g = new f.AccountGate({ breakerThreshold: 2, breakerPauseMs: 50 });
  g.record('A', false); assert.equal(g.paused('A'), false);
  g.record('A', false); assert.equal(g.paused('A'), true);
  assert.equal(g.paused('B'), false);
  await new Promise(r => setTimeout(r, 60)); assert.equal(g.paused('A'), false);
  let running = 0, peak = 0;
  const job = () => g.run('A', async () => { running++; peak = Math.max(peak, running); await new Promise(r => setTimeout(r, 10)); running--; });
  await Promise.all([job(), job(), job()]);
  assert.equal(peak, 1);
});
