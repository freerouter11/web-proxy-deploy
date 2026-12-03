#!/usr/bin/env node
/**
 * تست‌های واحدِ v5 — منطق امنیتی جدید (بدون شبکه):
 *   node scripts/unit.mjs
 *
 * پوشش:
 *   A) توکن احراز هویت امضاشده (S3/ADR-2): ساخت/تأیید/انقضا/جعل/چرخش سکرت/یکتایی
 *   B) دروازه‌ی CSRF (S1/ADR-1): هر ۵ قاعده‌ی shellRequestOk + سناریوی حمله‌ی SPA
 *   C) TTL کش (S4/ADR-3): no-store/private/max-age/سقف — و سازگاری هدر استاندارد/آبجکت
 *   D) مسیرهای رزرو (S8/ADR-5): isReservedPath — همان رفتار برای runtimeها
 *   E) هدرهای سخت‌کننده (S14): securityHeaders
 */
'use strict';
import {
  isReservedPath, hget, cacheTtlOf,
  createAuthToken, verifyAuthToken, shellRequestOk, securityHeaders,
} from '../lib.mjs';

let PASS = 0, FAIL = 0;
const ok = (name, cond, extra) => {
  if (cond) { PASS++; console.log('  PASS', name); }
  else { FAIL++; console.log('  FAIL', name, extra === undefined ? '' : ('— ' + JSON.stringify(extra).slice(0, 150))); }
};

/* ---------- A) توکن احراز هویت (S3/ADR-2) ---------- */
console.log('— A) توکن احراز هویت امضاشده (S3/ADR-2)');
{
  const PW = 'my-secret-password';
  const SEC = 'a'.repeat(64);
  const tok = await createAuthToken(PW, SEC);
  ok('توکن ساخته می‌شود و الگوی nonce.exp.sig دارد', /^[0-9a-f]{32}\.\d{10,12}\.[0-9a-f]{64}$/.test(tok), tok);
  ok('توکن معتبر تأیید می‌شود', await verifyAuthToken(tok, PW, SEC));
  const tok2 = await createAuthToken(PW, SEC);
  ok('هر ورود مقدار یکتا دارد (nonce متفاوت)', tok !== tok2);
  ok('توکن با رمز اشتباه رد می‌شود', !(await verifyAuthToken(tok, 'wrong', SEC)));
  ok('توکن با سکرت اشتباه رد می‌شود', !(await verifyAuthToken(tok, PW, 'b'.repeat(64))));
  ok('توکن خراب رد می‌شود', !(await verifyAuthToken('garbage', PW, SEC)));
  ok('توکن خالی رد می‌شود', !(await verifyAuthToken('', PW, SEC)));

  // جعل: تغییر یک بایت در امضا
  const parts = tok.split('.');
  const flipped = parts[2].slice(0, 62) + (parts[2].slice(62) === '00' ? '11' : '00');
  const forged = parts[0] + '.' + parts[1] + '.' + flipped;
  ok('امضای دست‌کاری‌شده رد می‌شود', !(await verifyAuthToken(forged, PW, SEC)));

  // انقضا: توکن کوتاه‌مدت — با «اکنونِ» صریح در آینده چک می‌شود (قطعی)
  const short = await createAuthToken(PW, SEC, 2);
  ok('توکن منقضی رد می‌شود', !(await verifyAuthToken(short, PW, SEC, Math.floor(Date.now() / 1000) + 10)));
  ok('توکن ۲ثانیه‌ای همین حالا معتبر است', await verifyAuthToken(short, PW, SEC));
  const future = await createAuthToken(PW, SEC, 3600);
  ok('توکن آینده معتبر است (با now صریح)', await verifyAuthToken(future, PW, SEC, Math.floor(Date.now() / 1000) + 60));
  ok('توکن آینده با now گذشته رد می‌شود', !(await verifyAuthToken(future, PW, SEC, Math.floor(Date.now() / 1000) + 7200)));

  // چرخش سکرت = ابطال همه‌ی نشست‌ها (خروج از همه دستگاه‌ها)
  ok('چرخش PX_SESSION_SECRET نشست قبلی را باطل می‌کند', !(await verifyAuthToken(tok, PW, 'c'.repeat(64))));
  // بدون سکرت (پیش‌فرض) هم کار می‌کند — KDF از رمز
  const tokNoSec = await createAuthToken(PW, '');
  ok('بدون سکرت هم معتبر (KDF رمز)', await verifyAuthToken(tokNoSec, PW, ''));
  ok('توکن بدون سکرت با رمز دیگر رد می‌شود', !(await verifyAuthToken(tokNoSec, 'other', '')));
}

/* ---------- B) دروازه‌ی CSRF (S1/ADR-1) ---------- */
console.log('— B) دروازه‌ی CSRF — shellRequestOk (S1/ADR-1)');
const HOST = 'proxy.example:443';
const mk = (h) => (n) => (h[n] !== undefined ? h[n] : null);
{
  // ۱) درخواست واقعی شل: Origin + Referer مسیر شل
  ok('شل واقعی (Origin+Referer=/) قبول', shellRequestOk(mk({ origin: 'https://' + HOST, referer: 'https://' + HOST + '/' }), HOST));
  ok('شل واقعی از /newtab قبول', shellRequestOk(mk({ origin: 'https://' + HOST, referer: 'https://' + HOST + '/newtab' }), HOST));
  ok('شل واقعی از /index.html (هم‌ارز /) قبول', shellRequestOk(mk({ origin: 'https://' + HOST, referer: 'https://' + HOST + '/index.html' }), HOST));
  ok('فقط Referer=/ بدون Origin قبول (قدیمی/ساده)', shellRequestOk(mk({ referer: 'https://' + HOST + '/' }), HOST));

  // ۲) Sec-Fetch-Site جعل‌ناپذیر
  ok('Sec-Fetch-Site=same-origin قبول', shellRequestOk(mk({ 'sec-fetch-site': 'same-origin', referer: 'https://' + HOST + '/' }), HOST));
  ok('Sec-Fetch-Site=none قبول', shellRequestOk(mk({ 'sec-fetch-site': 'none' }), HOST));
  ok('Sec-Fetch-Site=cross-site رد', !shellRequestOk(mk({ 'sec-fetch-site': 'cross-site' }), HOST));
  ok('Sec-Fetch-Site=same-site رد (سند مقصد همین‌جا سرو شده)', !shellRequestOk(mk({ 'sec-fetch-site': 'same-site', referer: 'https://' + HOST + '/' }), HOST));

  // ۳) سناریوی حمله‌ی اصلی S1: صفحه‌ی مقصدِ هم‌مبدأ (SPA) POST می‌زند
  ok('حمله S1: Referer مسیر مقصد → رد', !shellRequestOk(mk({ origin: 'https://' + HOST, referer: 'https://' + HOST + '/bbc.com/fa' }), HOST));
  ok('حمله S1 بدون Referer → رد (مهاجم no-referrer گذاشته)', !shellRequestOk(mk({ origin: 'https://' + HOST }), HOST));
  ok('حمله S1 با Referer خارجی → رد', !shellRequestOk(mk({ origin: 'https://' + HOST, referer: 'https://evil.example/x' }), HOST));
  ok('Origin غریب → رد', !shellRequestOk(mk({ origin: 'https://evil.example', referer: 'https://' + HOST + '/' }), HOST));

  // ۴) درخواست غیرمرورگری (curl/اپ اندروید) — هیچ نشانه‌ای ندارد
  ok('درخواست غیرمرورگری (بدون هیچ هدر) قبول', shellRequestOk(mk({}), HOST));

  // ۵) ترکیب‌های مرزی
  ok('Origin خراب → رد', !shellRequestOk(mk({ origin: '::::', referer: 'https://' + HOST + '/' }), HOST));
  ok('Referer خراب → رد', !shellRequestOk(mk({ origin: 'https://' + HOST, referer: '::::' }), HOST));
  ok('Referer با پورت دیگر → رد', !shellRequestOk(mk({ origin: 'https://' + HOST, referer: 'https://proxy.example:8443/' }), HOST));

  // ۶) نرمال‌سازی پورت پیش‌فرض (URL.host پورت ۴۴۳/۸۰ را حذف می‌کند)
  const BARE = 'proxy.example';
  ok('Host بدون پورت + Referer بدون پورت (https) قبول', shellRequestOk(mk({ origin: 'https://' + BARE, referer: 'https://' + BARE + '/' }), BARE));
  ok('Host با :443 + Origin بدون پورت (https) قبول', shellRequestOk(mk({ origin: 'https://' + BARE, referer: 'https://' + BARE + '/' }), BARE + ':443'));
  ok('Host با :443 + Origin/Referer با :443 قبول', shellRequestOk(mk({ origin: 'https://' + BARE + ':443', referer: 'https://' + BARE + ':443/' }), BARE + ':443'));
  ok('Host بدون پورت + Origin با :443 قبول', shellRequestOk(mk({ origin: 'https://' + BARE + ':443', referer: 'https://' + BARE + ':443/newtab' }), BARE));
  ok('Host با :80 + Origin بدون پورت (http) قبول', shellRequestOk(mk({ origin: 'http://' + BARE, referer: 'http://' + BARE + '/' }), BARE + ':80'));
  ok('Host با پورت واقعی ۸۴۴۳ + Origin با ۸۴۴۳ قبول', shellRequestOk(mk({ origin: 'https://proxy.example:8443', referer: 'https://proxy.example:8443/' }), 'proxy.example:8443'));
  ok('Host با پورت واقعی ۸۴۴۳ + Origin بدون پورت → رد', !shellRequestOk(mk({ origin: 'https://' + BARE, referer: 'https://proxy.example:8443/' }), 'proxy.example:8443'));
  ok('Host localhost:3000 + Origin localhost:3000 قبول (توسعه)', shellRequestOk(mk({ origin: 'http://localhost:3000', referer: 'http://localhost:3000/' }), 'localhost:3000'));
}

/* ---------- C) TTL کش (S4/ADR-3) ---------- */
console.log('— C) TTL کش — cacheTtlOf (S4/ADR-3)');
{
  const H = (o) => o; // آبجکت ساده
  const std = (cc) => new Headers({ 'cache-control': cc }); // هدر استاندارد
  ok('no-store → 0 (کش نمی‌شود)', cacheTtlOf(H({ 'cache-control': 'no-store' })) === 0);
  ok('no-cache → 0', cacheTtlOf(std('no-cache, max-age=600')) === 0);
  ok('private → 0 (قبلاً نادیده گرفته می‌شد!)', cacheTtlOf(H({ 'cache-control': 'private, max-age=300' })) === 0);
  ok('max-age=600 → 600', cacheTtlOf(H({ 'cache-control': 'public, max-age=600' })) === 600);
  ok('max-age=999999 → سقف 21600', cacheTtlOf(std('max-age=999999')) === 21600);
  ok('بدون cache-control → پیش‌فرض 1800', cacheTtlOf(H({})) === 1800);
  ok('هدر استاندارد و آبجکت ساده یکسان خوانده می‌شوند', cacheTtlOf(std('max-age=120')) === cacheTtlOf(H({ 'cache-control': 'max-age=120' })));
  ok('max-age=abc → پیش‌فرض 1800', cacheTtlOf(H({ 'cache-control': 'max-age=abc' })) === 1800);
  ok('hget هدر استاندارد را می‌خواند', hget(new Headers({ 'x-a': '1' }), 'x-a') === '1');
  ok('hget آبجکت ساده را می‌خواند', hget({ 'x-a': '1' }, 'x-a') === '1');
  ok('hget ناموجود null', hget(new Headers(), 'nope') === null && hget({}, 'nope') === null);
}

/* ---------- D) مسیرهای رزرو (S8/ADR-5) ---------- */
console.log('— D) مسیرهای رزرو — isReservedPath (S8/ADR-5)');
{
  const reserved = ['/', '/index.html', '/newtab', '/remote', '/configs', '/yt', '/yt/watch', '/login', '/logout', '/health', '/favicon.ico', '/assets/hls.min.js', '/api/nav', '/_ip', '/_ip/mode', '/proxy', '/shot', '/__shot/1.bin'];
  for (const p of reserved) ok('رزرو: ' + p, isReservedPath(p));
  const free = ['/bbc.com/fa', '/en.wikipedia.org/wiki/X', '/some/path', '/ytwatch'];
  for (const p of free) ok('آزاد: ' + p, !isReservedPath(p));
  ok('ورودی خراب/خالی رزرو نیست (نه کرش)', !isReservedPath(null) && !isReservedPath(undefined) && !isReservedPath(''));
}

/* ---------- E) هدرهای سخت‌کننده (S14) ---------- */
console.log('— E) هدرهای سخت‌کننده — securityHeaders (S14)');
{
  const h = securityHeaders({});
  ok('nosniff ست می‌شود', h['x-content-type-options'] === 'nosniff');
  ok('referrer-policy=same-origin', h['referrer-policy'] === 'same-origin');
  ok('noindex ست می‌شود', h['x-robots-tag'] === 'noindex');
  const h2 = securityHeaders({ 'content-type': 'text/html' });
  ok('هدرهای موجود حفظ می‌شوند', h2['content-type'] === 'text/html' && h2['x-content-type-options'] === 'nosniff');
}

console.log(`\nنتیجه: ${PASS} PASS / ${FAIL} FAIL`);
process.exit(FAIL ? 1 : 0);
