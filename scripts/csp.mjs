// Keeps the Content-Security-Policy in vercel.json in step with the inline scripts in index.html.
//   node scripts/csp.mjs          check: exits 1 if any inline script's hash is missing (runs in the Vercel build,
//                                 so a stale policy fails the deploy instead of breaking the live site)
//   node scripts/csp.mjs --write  update the hashes in vercel.json after editing index.html
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const html = readFileSync('index.html', 'utf8');
const hashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
  .filter(m => !/\bsrc\s*=/.test(m[1]))
  .map(m => `'sha256-${createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
const cfg = JSON.parse(readFileSync('vercel.json', 'utf8'));
const csp = cfg.headers.flatMap(r => r.headers).find(h => h.key === 'Content-Security-Policy');

if (process.argv.includes('--write')){
  csp.value = csp.value.replace(/script-src[^;]*/, m => `${m.replace(/\s*'sha256-[^']+'/g, '')} ${hashes.join(' ')}`);
  writeFileSync('vercel.json', JSON.stringify(cfg, null, 2) + '\n');
  console.log(`CSP updated for ${hashes.length} inline scripts`);
} else {
  const missing = hashes.filter(h => !csp.value.includes(h));
  if (missing.length){ console.error(`CSP is out of date for index.html (${missing.length} inline script hashes missing). Run: node scripts/csp.mjs --write`); process.exit(1); }
  console.log(`CSP ok for ${hashes.length} inline scripts`);
}
