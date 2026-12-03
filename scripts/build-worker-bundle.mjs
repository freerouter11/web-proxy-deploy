#!/usr/bin/env node
/**
 * ساخت نسخه‌ی تک‌فایلیِ ورکر برای به‌روزرسانی دستی از داشبورد کلادفلر:
 *   node scripts/build-worker-bundle.mjs
 *
 * خروجی: dist/worker-bundle.js — همه‌ی ماژول‌ها (assets.js + lib.mjs + remote.mjs
 * + configs.mjs + worker.js) در یک فایل، بدون import. برای هر لایه‌ی کلادفلر:
 * در ادیتور ورکر همه‌ی کد قبلی را پاک کن، محتوای همین یک فایل را پیست کن و
 * Deploy بزن.
 *
 * v5/S11 (رفع دو ایراد):
 *   ۱) ماژول configs.mjs حالا داخل باندل است — قبلاً باندل فاقد آن بود و
 *      مسیر /configs در باندلِ پیست‌شده با ReferenceError می‌افتاد.
 *   ۲) بعد از ساخت، «اعتبارسنجی نمادها» انجام می‌شود: هر نامی که فایل‌ها از
 *      ماژول‌های محلی import می‌کنند باید در خروجی تعریف شده باشد؛ وگرنه
 *      بیلد با خطا می‌افتد (بیلدِ شکسته قرمز می‌شود، نه بی‌صدا).
 *      همچنین سه نسخه‌ی خروجی (dist/worker-bundle.js و worker-bundle.js ریشه
 *      و dist-pages/_worker.js) از یک منبع ساخته و هم‌سان نگه داشته می‌شوند.
 */
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');

const MODULES = ['assets.js', 'lib.mjs', 'remote.mjs', 'configs.mjs', 'worker.js'];

function stripImports(src) {
  // حذف همه‌ی importهای ماژول‌های محلی (چندخطی هم می‌شود)
  return src.replace(/^import\s[\s\S]*?from\s*['"]\.\/[^'"]+['"];?[ \t]*$/gm, '')
            .replace(/^import\s*['"]\.\/[^'"]+['"];?[ \t]*$/gm, '');
}

function stripExports(src) {
  // حذف بلوک export انتهایی (مثل lib.mjs) و پیشوند export از تعریف‌ها
  return src.replace(/^export\s*\{[^}]*\};?[ \t]*$/gm, '')
            .replace(/^export\s+(const|let|var|function|async\s+function|class)\b/gm, '$1 ');
}

/* ---- جمع‌آوری نام‌های importشده از ماژول‌های محلی (برای اعتبارسنجی) ---- */
function importedNames(src) {
  const names = new Set();
  const re = /^import\s*(?:\{([^}]*)\}|([\w$]+))\s*from\s*['"]\.\/[^'"]+['"];?[ \t]*$/gm;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m[1]) {
      for (const part of m[1].split(',')) {
        const seg = part.trim();
        if (!seg) continue;
        // «as alias» → alias، «name» → name
        const as = /\bas\s+([\w$]+)\s*$/.exec(seg);
        names.add(as ? as[1] : seg);
      }
    } else if (m[2]) names.add(m[2]);
  }
  return names;
}

/* ---- تعریف‌شده در خروجی؟ (const/let/var/function/class یا عضو export default) ---- */
function declaredIn(out, name) {
  const re = new RegExp('^(?:const|let|var|function|async\\s+function|class)\\s+' + name + '\\b', 'm');
  return re.test(out);
}

const sources = {};
for (const f of MODULES) sources[f] = read(f);

// نام‌های مورد نیاز از ماژول‌های محلی
const required = new Set();
for (const f of MODULES) {
  for (const n of importedNames(sources[f])) required.add(n);
}

const banner = (name) => '/* ================= ' + name + ' ================= */\n';

const parts = [
  banner('assets.js — کتابخانه‌ی hls.js (تولید خودکار؛ ویرایش نشود)'),
  stripExports(stripImports(sources['assets.js'])),
  banner('lib.mjs — منطق مشترک'),
  stripExports(stripImports(sources['lib.mjs'])),
  banner('remote.mjs — مرورگر تصویری (ریموت)'),
  stripExports(stripImports(sources['remote.mjs'])),
  banner('configs.mjs — کانفیگ‌های آماده (گیت‌هاب) [v5: داخل باندل]'),
  stripExports(stripImports(sources['configs.mjs'])),
  banner('worker.js — نقطه‌ی ورود Cloudflare Workers'),
  stripImports(sources['worker.js']),
];

const out = parts.join('\n');
mkdirSync(join(root, 'dist'), { recursive: true });
mkdirSync(join(root, 'dist-pages'), { recursive: true });
const outPath = join(root, 'dist', 'worker-bundle.js');
writeFileSync(outPath, out);

// اعتبارسنجی ۱: سینتکس
execFileSync(process.execPath, ['--check', outPath], { stdio: 'inherit' });

// اعتبارسنجی ۲: هیچ import محلی باقی نمانده باشد
if (/^import\s[\s\S]*?from\s*['"]\.\//m.test(out) || /^import\s*['"]\.\//m.test(out)) {
  console.error('VALIDATION FAILED: import محلی در خروجی باقی مانده است.');
  process.exit(1);
}

// اعتبارسنجی ۳: همه‌ی نمادهای importشده باید در خروجی تعریف شده باشند
const missing = [...required].filter((n) => !declaredIn(out, n));
if (missing.length) {
  console.error('VALIDATION FAILED: نمادهای تعریف‌نشده در باندل: ' + missing.join(', '));
  process.exit(1);
}

// سه نسخه‌ی خروجی هم‌سان (رفع «دو کپی ناهم‌سان»)
copyFileSync(outPath, join(root, 'worker-bundle.js'));
copyFileSync(outPath, join(root, 'dist-pages', '_worker.js'));

const kb = (out.length / 1024).toFixed(0);
const names = [...required].length;
console.log('ساخته شد: dist/worker-bundle.js (' + kb + 'KB) — سینتکس معتبر؛ ' + names + ' نمادِ importشده همه تعریف شده‌اند');
console.log('نسخه‌های هم‌سان: worker-bundle.js (ریشه) و dist-pages/_worker.js (Pages)');
console.log('برای به‌روزرسانی هر لایه: داشبورد کلادفلر → ورکر → Edit code → همه را پاک کن → این فایل را پیست کن → Deploy');
