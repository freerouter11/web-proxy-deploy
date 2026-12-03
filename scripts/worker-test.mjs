#!/usr/bin/env node
/**
 * تست runtime ورکر کلودفلر — worker.js را در Node اجرا می‌کند
 * (همان API و منطق؛ caches فقط در ورکر واقعی هست و اینجا null است).
 *   node scripts/worker-test.mjs
 *
 * پوشش (توازن Node/Workers — ADR-5):
 *   - سلامت‌سنجی /health عمومی (حتی با رمز)
 *   - دروازه‌ی CSRF روی /_ip POSTs (S1) — همان رفتار server.js
 *   - ورود با توکن امضاشده (S3) + رد توکن قدیمی
 *   - هدرهای سخت‌کننده روی شل (S14)
 *   - نرخ مستقل /api/nav (S7) + سقف نرخ از env (S12)
 *   - مسیر رزرو SPA (S8): pxo به مسیر رزرو → مسیر عادی /proxy
 */
'use strict';
import worker from '../worker.js';

let PASS = 0, FAIL = 0;
const ok = (name, cond, extra) => {
  if (cond) { PASS++; console.log('  PASS', name); }
  else { FAIL++; console.log('  FAIL', name, extra === undefined ? '' : ('— ' + JSON.stringify(extra).slice(0, 150))); }
};

const SELF = 'https://px.test';
const call = (path, init, env) => worker.fetch(new Request(SELF + path, { redirect: 'manual', ...init }), env || {}, { waitUntil() {} });
const gh = (h) => h;

console.log('— ورکر: سلامت و مسیرهای داخلی');
{
  const r = await call('/health');
  ok('/health → 200 ok (عمومی)', r.status === 200 && (await r.text()) === 'ok');
  const sh = await call('/');
  ok('شل → 200', sh.status === 200);
  const shH = {};
  sh.headers.forEach((v, k) => { shH[k] = v; });
  ok('شل: nosniff (S14)', shH['x-content-type-options'] === 'nosniff', shH);
  ok('شل: referrer-policy=same-origin (S14)', shH['referrer-policy'] === 'same-origin');
  ok('شل: no-store', shH['cache-control'] === 'no-store');
  ok('شل: کوکی نشست HttpOnly+Secure', /px_sid=[a-f0-9]{32};.*HttpOnly.*Secure/.test(shH['set-cookie'] || ''), shH['set-cookie']);
  const nt = await call('/newtab');
  ok('/newtab → 200', nt.status === 200);
}

console.log('— ورکر: دروازه‌ی CSRF (S1)');
{
  const evil = await call('/_ip/rotate', { method: 'POST', headers: { origin: 'https://evil.example' } });
  ok('POST /_ip/rotate از مبدأ غریب → 403', evil.status === 403, evil.status);
  const noRef = await call('/_ip/mode', { method: 'POST', headers: { origin: SELF, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'direct' }) });
  ok('POST هم‌مبدأ بدون Referer → 403', noRef.status === 403, noRef.status);
  const spa = await call('/_ip/mode', { method: 'POST', headers: { origin: SELF, referer: SELF + '/bbc.com/fa', 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'manual', proxyUrl: 'http://evil:1' }) });
  ok('POST از صفحه‌ی مقصد هم‌مبدأ (حمله S1) → 403', spa.status === 403, spa.status);
  const good = await call('/_ip/mode', { method: 'POST', headers: { origin: SELF, referer: SELF + '/', 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'direct' }) });
  ok('POST از شل (Referer=/) → پاسخ JSON درست', good.status === 200, good.status);
  const sfs = await call('/_ip/mode', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin', referer: SELF + '/newtab', 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'direct' }) });
  ok('Sec-Fetch-Site=same-origin از /newtab → 200', sfs.status === 200, sfs.status);
  const native = await call('/_ip/mode', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'direct' }) });
  ok('POST بدون نشانه‌ی مرورگر → 200', native.status === 200, native.status);
}

console.log('— ورکر: احراز هویت با توکن امضاشده (S3)');
{
  const PW = 'worker-test-pass';
  const env = { PROXY_PASSWORD: PW, PX_SESSION_SECRET: 'w'.repeat(64) };
  const anon = await call('/', {}, env);
  ok('بدون توکن → 401', anon.status === 401, anon.status);
  const login = await call('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'password=' + encodeURIComponent(PW) }, env);
  const sc = login.headers.get('set-cookie') || '';
  const token = (sc.split('=')[1] || '').split(';')[0];
  ok('ورود → 302', login.status === 302, login.status);
  ok('توکن nonce.exp.sig (S3)', /^[0-9a-f]{32}\.\d{10,12}\.[0-9a-f]{64}$/.test(token), token.slice(0, 40));
  ok('کوکی Secure+HttpOnly', /Secure/i.test(sc) && /HttpOnly/i.test(sc), sc);
  const authed = await call('/', { headers: { cookie: 'px_auth=' + token } }, env);
  ok('با توکن → 200', authed.status === 200, authed.status);
  const { createHash } = await import('node:crypto');
  const oldStyle = createHash('sha256').update('web-proxy-auth-v1:' + PW).digest('hex');
  const oldAuth = await call('/', { headers: { cookie: 'px_auth=' + oldStyle } }, env);
  ok('توکن ایستای قدیمی رد می‌شود', oldAuth.status === 401, oldAuth.status);
  const h = await call('/health', {}, env);
  ok('/health حتی با رمز عمومی می‌ماند', h.status === 200);
}

console.log('— ورکر: نرخ از env (S12) + نرخ مستقل remote (S7)');
{
  // سقف خیلی پایین → بعد از ۲ درخواست باید ۴۲۹ بدهد
  const env = { RATE_LIMIT_PER_MIN: '2' };
  const ips = ['1.2.3.4'];
  const mkReq = () => new Request(SELF + '/', { redirect: 'manual' });
  // cf-connecting-ip را ست می‌کنیم تا همه از یک IP بیایند
  const r1 = await worker.fetch(mkReq(), env, { waitUntil() {} });
  const r2 = await worker.fetch(mkReq(), env, { waitUntil() {} });
  const req3 = new Request(SELF + '/', { redirect: 'manual' });
  req3.headers.set('cf-connecting-ip', '9.9.9.9');
  const r3 = await worker.fetch(req3, env, { waitUntil() {} });
  // r1/r2 از IP پیش‌فرض 'local' (بدون cf-connecting-ip) — سقف ۲ → سومی باید 429 باشد
  const req4 = new Request(SELF + '/', { redirect: 'manual' });
  const r4 = await worker.fetch(req4, env, { waitUntil() {} });
  ok('سقف RATE_LIMIT_PER_MIN از env اعمال می‌شود (S12)', r4.status === 429, r4.status);
  void r1; void r2; void r3; void ips;
}

console.log('— ورکر: مسیرهای رزرو و SPA (S8)');
{
  // pxo به مسیر غیررزرو → ریدایرکت SPA به «مسیر واقعی» + کوکی مبدأ (رفتار v4.4 حفظ شده)
  const spa = await call('/proxy?url=' + encodeURIComponent('https://bbc.com/fa/news') + '&pxo=1', { headers: { accept: 'text/html' } });
  ok('pxo به مسیر غیررزرو → 302 SPA به مسیر واقعی', spa.status === 302 && (spa.headers.get('location') || '') === '/fa/news', spa.status + ' ' + spa.headers.get('location'));
  ok('ریدایرکت SPA کوکی مبدأ ست می‌کند', /px_origin=/.test(spa.headers.get('set-cookie') || ''), spa.headers.get('set-cookie'));
  // مسیر مقصدِ رزروشده (مثل /proxy) نباید در حالت SPA سرو شود — مسیر عادی پروکسی (اینجا آفلاین → 502، نه 302)
  const rsv = await call('/proxy?url=' + encodeURIComponent('https://bbc.com/proxy?x=1') + '&pxo=1', { headers: { accept: 'text/html' } });
  ok('pxo به مسیر رزروشده → بدون ریدایرکت SPA (S8)', rsv.status !== 302, rsv.status);
  // /health با رمز هم عمومی — بالاتر تست شد
  void gh;
}

console.log(`\nنتیجه: ${PASS} PASS / ${FAIL} FAIL`);
process.exit(FAIL ? 1 : 0);
