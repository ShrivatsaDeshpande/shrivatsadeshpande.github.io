// Private visit log: an email when someone arrives, and a summary in the same thread when they leave.
//
// Set both in Vercel → Project → Settings → Environment Variables, never in this public repository:
//   RESEND_API_KEY    a "Sending access" key from resend.com
//   VISIT_EMAIL_TO    the address of that Resend account (its shared sender only delivers there)
// Without them the endpoint does nothing.
//
// Privacy: no cookies, no database, and the full IP address is never stored, sent on or logged here.
// The network name is looked up from a shortened address (last part removed).
import { createHash, randomBytes, randomUUID, createCipheriv, createDecipheriv } from 'node:crypto';

const TO = process.env.VISIT_EMAIL_TO, SECRET = TO && process.env.RESEND_API_KEY || '';
const API = process.env.VISIT_TEST_API || 'https://api.resend.com/emails';
const BOTS = /(?<!cu)bot|crawl|spider|slurp|preview|headless|lighthouse|monitor|scan|python|curl|wget|axios|node-fetch/i;

// only these can ever appear in a message, whatever the browser sends
const STOPS = { intro:'Hello', roots:'Origins', bristol:'Bristol', exfil:'Flagship project', log:'Experience', payloads:'Projects', craft:'Skills', home:'Orbit', contact:'Contact' };
const ACTIONS = { cv:'downloaded CV', thesis:'downloaded dissertation', email:'copied email', linkedin:'opened LinkedIn', github:'opened GitHub', demo:'opened project demo' };
const none = (status = 204) => new Response(null, { status, headers: { 'Cache-Control':'no-store' } });
const clean = (s, max) => String(s ?? '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// ---- limits, best effort per running instance: stops a prankster flooding your inbox
const hits = new Map();
function over(key, max, ms){
  const now = Date.now(), h = (hits.get(key) || []).filter(t => now - t < ms);
  if (hits.size > 5000) hits.clear();
  const full = h.length >= max; if (!full) h.push(now);
  hits.set(key, h); return full;
}

// ---- who, roughly
const dropTail = ip => { // 203.0.113.77 -> 203.0.113.0, 2001:db8:1:2::9 -> 2001:db8:1::
  const v4 = ip.match(/^(?:::ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/i); if (v4) return v4[1] + '.0';
  if (!/^[0-9a-f:]+$/i.test(ip) || !ip.includes(':')) return '';
  const g = ip.split('::')[0].split(':').filter(Boolean).slice(0, 3); return g.length ? g.join(':') + '::' : '';
};
async function ripe(call, resource){
  const r = await fetch(`https://stat.ripe.net/data/${call}/data.json?sourceapp=visit-log&resource=${encodeURIComponent(resource)}`, { signal: AbortSignal.timeout(1500) });
  return (await r.json()).data;
}
async function network(ip){
  const short = dropTail(ip); if (!short) return '';
  try { const asn = (await ripe('network-info', short))?.asns?.[0]; if (!asn) return '';
    return clean((await ripe('as-overview', 'AS' + asn))?.holder, 70).replace(/^(?:[A-Z0-9-]+ - |[A-Z0-9]+-[A-Z0-9-]+ )(?=\S)/, ''); } // drop the registry handle, keep the name
  catch { return ''; }
}
function place(h){
  let city = h.get('x-vercel-ip-city') || ''; try { city = decodeURIComponent(city); } catch {}
  const cc = h.get('x-vercel-ip-country') || ''; let country = '';
  try { country = /^[A-Z]{2}$/.test(cc) ? new Intl.DisplayNames(['en'], { type:'region' }).of(cc) : ''; } catch {}
  return [clean(city, 60), country].filter(Boolean).join(', ') || 'Unknown place';
}
function device(ua){
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'ChromeOS' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'unknown device';
  const br = /Edg/.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser';
  return `${br} on ${os}`;
}
const when = t => new Intl.DateTimeFormat('en-GB', { timeZone:'Europe/London', weekday:'short', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' }).format(t);

// ---- what they did
function activity(b){
  const ids = [...new Set((Array.isArray(b.stops) ? b.stops : []).slice(0, 40).map(String))];
  const seen = ids.filter(id => Object.hasOwn(STOPS, id)).map(id => STOPS[id]), diss = ids.filter(id => /^d[1-9]$/.test(id)).length;
  if (diss) seen.push(`Dissertation (${diss} of 9)`);
  const did = [...new Set((Array.isArray(b.did) ? b.did : []).slice(0, 20).map(String))].filter(id => Object.hasOwn(ACTIONS, id)).map(id => ACTIONS[id]);
  const s = Math.min(Math.max(Math.round(Number(b.secs) || 0), 0), 6*3600);
  const lines = [`Time on site: ${s < 60 ? s + ' sec' : Math.round(s/60) + ' min'}`, seen.length ? 'Viewed: ' + seen.join(', ') : 'Viewed: start screen only'];
  if (did.length) lines.push('Also: ' + did.join(', '));
  return lines.join('\n');
}

// ---- email: every message about a visit shares a subject and thread, and a repeated step is never sent twice
async function email(id, step, subject, text){
  const r = await fetch(API, { method:'POST', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type':'application/json', Authorization:`Bearer ${SECRET}`, 'Idempotency-Key':`visit-${id}-${step}` },
    body: JSON.stringify({ from:'Portfolio visits <onboarding@resend.dev>', to:[TO], subject, text, headers:{ References:`<visit-${id}@shrivatsa.co.uk>` } }) });
  if (!r.ok && r.status !== 409) throw new Error(`email service answered ${r.status}`); // 409: this step was already sent
}

// ---- an encrypted ticket ties later updates to their own message: nobody can read it, forge it or edit another visit's
const KEY = createHash('sha256').update('visit-ticket:' + SECRET).digest();
function seal(o){
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', KEY, iv), d = Buffer.concat([c.update(JSON.stringify(o), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64url');
}
function open(t){
  try { const b = Buffer.from(String(t), 'base64url'), c = createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12), { authTagLength: 16 }); c.setAuthTag(b.subarray(12, 28));
    const o = JSON.parse(Buffer.concat([c.update(b.subarray(28)), c.final()]).toString('utf8')); return Date.now() - o.t < 6*3600e3 ? o : null; }
  catch { return null; }
}

export async function POST(request){
  if (!SECRET) return none();
  const h = request.headers, ua = h.get('user-agent') || '';
  let from = ''; try { from = new URL(h.get('origin')).host; } catch {}
  if (!from || from !== (h.get('x-forwarded-host') || h.get('host'))) return none(403); // only this site's own pages
  if (!ua || BOTS.test(ua) || h.get('sec-gpc') === '1') return none();                   // robots, and people who ask not to be tracked
  let b; try { const raw = await request.text(); if (raw.length > 4000) return none(413); b = JSON.parse(raw); } catch { return none(400); }
  if (!b || typeof b !== 'object') return none(400);
  const ip = (h.get('x-forwarded-for') || '').split(',')[0].trim(), who = createHash('sha256').update(SECRET + ip).digest('hex').slice(0, 16);

  try {
    if (b.ticket){
      const v = open(b.ticket); if (!v) return none(403);
      const step = b.n === 2 ? 2 : 1; // two summaries at most per visit
      if (over('u' + who, 10, 600e3) || over('all', 60, 3600e3)) return none(429);
      await email(v.m, step, v.s, `${activity(b)}\n\n${v.h}`);
      return none();
    }
    if (over('a' + who, 5, 600e3) || over('all', 60, 3600e3)) return none(429);
    const label = /^[a-z0-9][a-z0-9-]{0,39}$/i.test(b.link || '') ? b.link.toLowerCase() : '';
    const ref = /^[a-z0-9.-]{3,80}$/i.test(b.ref || '') ? b.ref.toLowerCase().replace(/^www\./, '') : '', t = Date.now(), net = await network(ip);
    const head = [label ? `🎯 Your "${label}" link was opened` : '🛰️ New visitor', `${when(t)} · ${place(h)}`, net && `Network: ${net}`, `${device(ua)} · ${ref ? 'came from ' + ref : 'opened directly'}`].filter(Boolean).join('\n');
    const m = randomUUID(), s = `${label ? `🎯 Your "${label}" link was opened` : '🛰️ New visitor'} · ${place(h)} · ${when(t)}`;
    await email(m, 0, s, head);
    return Response.json({ ticket: seal({ m, t, s, h: head }) }, { headers: { 'Cache-Control':'no-store' } });
  } catch (e) { console.error('visit log:', e.message); return none(502); }
}
