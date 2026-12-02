#!/usr/bin/env node
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
try {
  const { Agent, setGlobalDispatcher } = require('undici');
  setGlobalDispatcher(new Agent({
    connections: 50,
    keepAliveTimeout: 60000,
    keepAliveMaxTimeout: 120000,
    connectTimeout: 5000,
    allowH2: true
  }));
} catch (_) {}
const BW_LIVE_ONLY = true, BW_TAKE = 100, BW_PAGINATE = false;
const BW_MARKET_TYPES = ['[Win/Draw/Win]'];
const BW_CONNECT_TO = 3, BW_READ_TO = 10;
const MIN_SIM = 0.80;
const TIME_TOL_S = 120;
const MAX_PLAUSIBLE_ROI_PCT = 30.0;
const MAX_ODDS_RATIO = 2.5;
const MAX_HEDGE_LOSS_PCT = 50.0;
const FRESH_RECHECK_MS = 500;
const MAX_DRIFT_PCT = 2.0;
const ARB_DEADLINE_MS = 8000;
const MAX_LEG_RETRIES = 3;
const LOGIN_RETRY_DELAY_MS = 3000;
const SB_UNITS_PER_NGN = 10000, SB_MIN_UNITS = 100000;
const BW_MIN_NGN = 100;
const BALANCE_REFRESH_S = 10;
const MAX_PENDING_MS = 600000;
let LIVE = false, VERBOSE = false, FAST_MODE = false, NO_CANARY = false, RETRY_ORIGINAL = false, STRICT_DRIFT = false;
let TOTAL_STAKE_NGN = 1000.0, MAX_STAKE_MULT = 5.0;
let MIN_RETURN_PCT = 1.0, MAX_BETS = 10, COOLDOWN_S = 120.0;
let ONEOFF_MAX_STAKE = null;
let MAX_SB_LEGS = 1;
let MAX_HEDGE_LOSS = MAX_HEDGE_LOSS_PCT / 100.0;
let MAX_ODDS_RATIO_RT = MAX_ODDS_RATIO;
let MAX_PLAUSIBLE_ROI_RT = MAX_PLAUSIBLE_ROI_PCT;
let FRESH_RECHECK_RT = FRESH_RECHECK_MS;
let FB_USER = process.env.FB_USER || '', FB_PASS = process.env.FB_PASSWORD || process.env.FB_PASS || '';
let SB_USER = process.env.SB_USER || '', SB_PASS = process.env.SB_PASSWORD || process.env.SB_PASS || '';
let BW_USER = process.env.BW_USER || process.env.SPORTY_USER || '';
let BW_PASS = process.env.BW_PASS || process.env.SPORTY_PASS || '';
let BW_COUNTRY = 'NG';
let bwAuthToken = null;
let FB_COOKIE_OVERRIDE = null, SB_COOKIE_OVERRIDE = null, BW_COOKIE_OVERRIDE = null;
const LEGS = ['home', 'draw', 'away'];
const LEG_LABEL = { home: '1', draw: 'X', away: '2' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const nowStr = () => new Date().toTimeString().slice(0, 8);
function printHelp() {
  console.log(`
Usage: node traderprime.js [options]

Modes
  --live                      Actually place bets (default: dry-run)
  --fast                      Skip fresh pre-recheck and use HTTP-status-only
                              canary confirmation (fastest, small drift risk)

Safety
  --no-canary                 Disable canary dispatcher (all legs fire in parallel;
                              NOT recommended — may leave naked exposure)
  --retry-original            Keep exact original odds on retries instead of new odds
  --drift                     Treat recheck leg drift strictly (reject > ${MAX_DRIFT_PCT}%)

Accounts
  --fb <user>                 Football.com username (primary)
  --sb <user>                 SportyBet username  (fallback / hedge)
  --bw <user>                 Betway username
  --password <pw>             Password for all books
  --passFB <pw>               Football.com password (overrides --password)
  --passSB <pw>               SportyBet password  (overrides --password)
  --passBW <pw>               Betway password     (overrides --password)
  --bw-country <CC>           Betway country code (default NG)
  --fb-cookie <str>           Raw Football.com cookie header
  --sb-cookie <str>           Raw SportyBet cookie header
  --bw-cookie <str>           Raw Betway cookie header

Staking / risk
  --stake <N>                 Total arb stake in NGN (default 1000)
  --max-stake-scale <M>       Max multiplier over --stake (default 5.0)
  --oneoff <N>                Hard cap for a single arb; exit after it fires
  --min-return <PCT>          Minimum realised ROI to execute (default 1.0)
  --max-roi <PCT>             Reject implausibly high ROI (default 30)
  --max-ratio <R>             Reject odds pairs > R× apart (default 2.5)
  --stop-loss <PCT>           Max acceptable hedge loss (default 50)
  --max-sb-legs <N>           Max legs to place on SB-family per arb (default 1)

Loop control
  --max-bets <N>              Stop after N full arbs (default 10)
  --cooldown <S>              Min seconds between arbs (default 120)
  --recheck-ms <MS>           Skip revalidate if main-loop data < MS old (default 500; 0 = always recheck)

Behaviour
  --comments | --verbose      Verbose per-leg logging
  -h | --help                 Show this help

Environment fallbacks
  FB_USER, FB_PASS, FB_COOKIE
  SB_USER, SB_PASS, SB_COOKIE
  BW_USER, BW_PASS, BW_COOKIE
`);
  process.exit(0);
}
function parseCliArgs(argv) {
  const a = {
    live: false, fast: false, noCanary: false, retryOriginal: false, strictDrift: false, comments: false,
    stake: 1000.0, minReturn: 1.0, maxBets: 10, cooldown: 120.0,
    fbUser: null, sbUser: null, bwUser: null,
    password: null, passFB: null, passSB: null, passBW: null,
    bwCountry: 'NG', fbCookie: null, sbCookie: null, bwCookie: null,
    maxStakeScale: 5.0, oneoff: null, maxSbLegs: 1,
    maxRoi: MAX_PLAUSIBLE_ROI_PCT, maxRatio: MAX_ODDS_RATIO,
    stopLossPct: MAX_HEDGE_LOSS_PCT, recheckMs: FRESH_RECHECK_MS
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--live': a.live = true; break;
      case '--fast': a.fast = true; break;
      case '--no-canary': a.noCanary = true; break;
      case '--retry-original': a.retryOriginal = true; break;
      case '--drift': a.strictDrift = true; break;
      case '--comments':
      case '--verbose':
        a.comments = true;
        break;
      case '--stake': a.stake = parseFloat(next()); break;
      case '--max-stake-scale': a.maxStakeScale = parseFloat(next()); break;
      case '--min-return': a.minReturn = parseFloat(next()); break;
      case '--max-bets': a.maxBets = parseInt(next(), 10); break;
      case '--cooldown': a.cooldown = parseFloat(next()); break;
      case '--fb': a.fbUser = next(); break;
      case '--sb': a.sbUser = next(); break;
      case '--bw': a.bwUser = next(); break;
      case '--password': a.password = next(); break;
      case '--passFB': a.passFB = next(); break;
      case '--passSB': a.passSB = next(); break;
      case '--passBW': a.passBW = next(); break;
      case '--oneoff': a.oneoff = parseFloat(next()); break;
      case '--bw-country': a.bwCountry = next(); break;
      case '--fb-cookie': a.fbCookie = next(); break;
      case '--sb-cookie': a.sbCookie = next(); break;
      case '--bw-cookie': a.bwCookie = next(); break;
      case '--max-sb-legs': a.maxSbLegs = parseInt(next(), 10); break;
      case '--max-roi': a.maxRoi = parseFloat(next()); break;
      case '--max-ratio': a.maxRatio = parseFloat(next()); break;
      case '--stop-loss': a.stopLossPct = parseFloat(next()); break;
      case '--recheck-ms': a.recheckMs = parseInt(next(), 10); break;
      case '--help': case '-h': printHelp(); break;
      default:
        console.error(`error: unknown argument ${arg}`);
        process.exit(2);
    }
  }
  return a;
}
const SB_BOOKS = {
  football: {
    label: 'Football.com',
    operId: '8',
    base: 'https://www.football.com',
    apiBase: 'https://www.football.com/api/ng',
    cipherKeyHex: 'cd1a76295dde4d5e3670d89788b2200d',
    baseCipherBlob: 'sHgtuoGOjGHKXKAGgtLFhW8thNv3q2ZR7na/3mNO+9okwLHjIoYPcfRmb+HjrJ44odGn7VelkjdF6S1UzOH9l01idSQsKhpXWStAJMsBjSasm3cpL1XEGvbjlmuNWV+5F2ndwfriQXbIixKno3a+/4mkfAS4ijuF2JddRxL1HKY=',
    fingerprint: '02ab685e072c104068d0f21e09354e4c',
    deviceId: '21b941a4-4ff6-4fb1-8612-01cfac5437e1',
    sports: ['sr:sport:137'],
    liveListPath: '/ng/m/sport/eFootball/live_list'
  },
  sportybet: {
    label: 'SportyBet',
    operId: '2',
    base: 'https://www.sportybet.com',
    apiBase: 'https://www.sportybet.com/api/ng',
    cipherKeyHex: 'cd1a76295dde4d5e3670d89788b2200d',
    baseCipherBlob: 'sHgtuoGOjGHKXKAGgtLFhW8thNv3q2ZR7na/3mNO+9okwLHjIoYPcfRmb+HjrJ44odGn7VelkjdF6S1UzOH9l01idSQsKhpXWStAJMsBjSasm3cpL1XEGvbjlmuNWV+5F2ndwfriQXbIixKno3a+/4mkfAS4ijuF2JddRxL1HKY=',
    fingerprint: '02ab685e072c104068d0f21e09354e4c',
    deviceId: '21b941a4-4ff6-4fb1-8612-01cfac5437e1',
    sports: ['sr:sport:137'],
    liveListPath: '/ng/m/sport/eFootball/live_list'
  }
};
function formatSbProbability(rawProb, odds) {
  if (rawProb !== null && rawProb !== undefined && rawProb !== '') {
    const n = Number(rawProb);
    if (Number.isFinite(n)) return String(rawProb);
  }
  return (1.0 / Number(odds)).toFixed(10);
}
class SerialLane {
  constructor() { this._tail = Promise.resolve(); }
  run(fn) {
    const next = this._tail.then(() => fn(), () => fn());
    this._tail = next.catch(() => {});
    return next;
  }
}
class Semaphore {
  constructor(n) { this.n = n; this.q = []; }
  async run(fn) {
    if (this.n <= 0) await new Promise(r => this.q.push(r));
    this.n--;
    try { return await fn(); }
    finally { this.n++; const r = this.q.shift(); if (r) r(); }
  }
}
const sbLane = new SerialLane();
const bwOrderSem = new Semaphore(8);
const activeOrders = new Set(), completedOrders = new Map(), pendingCircles = [];
function orderKey(book, matchId, leg) { return `${book}:${matchId}:${leg}`; }
function isDuplicateOrder(key) {
  if (activeOrders.has(key)) return true;
  const doneAt = completedOrders.get(key);
  if (doneAt && (Date.now() - doneAt) < Math.max(COOLDOWN_S * 1000, 30000)) return true;
  return false;
}
async function fetchT(url, init, timeoutMs) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), Math.max(500, timeoutMs));
  try {
    return await fetch(url, { ...(init || {}), signal: c.signal });
  } finally {
    clearTimeout(t);
  }
}
const COOKIE_ATTR_NAMES = new Set([
  'path', 'domain', 'expires', 'max-age', 'httponly', 'secure', 'samesite', 'partitioned', 'priority'
]);
function parseCookies(raw) {
  const out = {};
  if (!raw || typeof raw !== 'string') return out;
  for (const p of raw.split(';')) {
    const x = p.trim();
    if (!x || !x.includes('=')) continue;
    const i = x.indexOf('=');
    const k = x.slice(0, i).trim(), v = x.slice(i + 1).trim();
    if (!k || COOKIE_ATTR_NAMES.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}
class CookieStore {
  constructor() { this.cookies = new Map(); }
  set(n, v) {
    if (!n || COOKIE_ATTR_NAMES.has(String(n).toLowerCase())) return;
    this.cookies.set(String(n).trim(), String(v).trim());
  }
  loadString(raw) {
    for (const [k, v] of Object.entries(parseCookies(raw))) this.set(k, v);
  }
  toHeader() {
    return this.cookies.size ? [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') : '';
  }
  absorb(resp) {
    if (!resp || !resp.headers) return;
    let sc = [];
    if (typeof resp.headers.getSetCookie === 'function') sc = resp.headers.getSetCookie();
    else {
      const r = resp.headers.get('set-cookie');
      if (r) sc = [r];
    }
    for (const line of sc) {
      const first = String(line).split(';')[0].trim(), eq = first.indexOf('=');
      if (eq > 0) {
        const n = first.slice(0, eq).trim(), v = first.slice(eq + 1).trim();
        if (n) this.set(n, v);
      }
    }
  }
  clear() { this.cookies.clear(); }
  entries() { return this.cookies.entries(); }
}
const CLUB_NOISE = new RegExp(
  '\\b(fc|cf|sc|ac|afc|ssc|as|cd|cs|ec|if|fk|club|the|de|of|calcio|sporting|real|atletico|borussia|manchester|man|utd|united)\\b',
  'gi'
);
const ALIASES = {
  dortmund: 'dortmund', borussidortmund: 'dortmund',
  bayernmunchen: 'bayern', bayernmunich: 'bayern', bayern: 'bayern',
  psg: 'parissaintgermain', parissg: 'parissaintgermain', parissaintgermain: 'parissaintgermain',
  manchesterunited: 'manunited', manunited: 'manunited',
  mancity: 'mancity', manchestercity: 'mancity',
  barca: 'barcelona', fcbarcelona: 'barcelona',
  tottenham: 'tottenham', spurs: 'tottenham'
};
const normClubCache = new Map(), normPlayerCache = new Map();
function splitTeam(n) {
  if (!n) return ['', null];
  const i = n.indexOf('(');
  if (i === -1) return [n.trim(), null];
  const m = n.match(/\(([^)]+)\)/);
  let p = m ? m[1].trim() : null;
  if (p && ['home', 'away', 'h', 'a'].includes(p.toLowerCase())) p = null;
  return [n.replace(/\s*\([^)]*\)/g, '').trim(), p];
}
function normClub(c) {
  if (!c) return '';
  const cached = normClubCache.get(c);
  if (cached !== undefined) return cached;
  const s = c.toLowerCase().replace(CLUB_NOISE, ' ').replace(/[^a-z0-9]/g, '');
  const r = ALIASES[s] !== undefined ? ALIASES[s] : s;
  if (normClubCache.size > 4096) normClubCache.clear();
  normClubCache.set(c, r);
  return r;
}
function normPlayer(p) {
  if (!p) return '';
  const cached = normPlayerCache.get(p);
  if (cached !== undefined) return cached;
  const r = p.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normPlayerCache.size > 4096) normPlayerCache.clear();
  normPlayerCache.set(p, r);
  return r;
}
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const prev = new Array(n + 1), curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      curr[j] = a[i - 1] === b[j - 1] ? prev[j - 1] : 1 + Math.min(prev[j], curr[j - 1], prev[j - 1]);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}
function sim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (Math.abs(a.length - b.length) / maxLen > (1.0 - MIN_SIM)) return 0;
  return 1.0 - levenshtein(a, b) / maxLen;
}
function toSec(t) { return t && t > 1e12 ? t / 1000 : (t || 0); }
function phaseOf(ev) {
  if (!ev) return 'unknown';
  const now = Date.now() / 1000;
  if (!ev.start) return 'unknown';
  if (ev.start > now + 5) return 'pre';
  if (ev.start > now - 1200) return 'live';
  return 'stale';
}
function isSbEventActive(ev) {
  if (!ev || typeof ev !== 'object') return false;
  const st = String(ev.matchStatus || '').toLowerCase();
  if (['ended', 'finished', 'closed', 'ft'].includes(st)) return false;
  if (Number(ev.status) === 3) return false;
  if (ev.banned) return false;
  if (BW_LIVE_ONLY && (st === 'prematch' || st === 'pre')) return false;
  return true;
}
function oddsCoherent(sb, bw) {
  for (const leg of LEGS) {
    const a = sb.odds[leg], b = bw.odds[leg];
    if (!(a > 1) || !(b > 1)) continue;
    const ratio = Math.max(a, b) / Math.min(a, b);
    if (ratio > MAX_ODDS_RATIO_RT) return { ok: false, leg, ratio, a, b };
  }
  return { ok: true };
}
function sbOdds1x2(ev) {
  const blank = { home: null, draw: null, away: null };
  const homeTeam = (ev.homeTeamName || '').toLowerCase().trim();
  const awayTeam = (ev.awayTeamName || '').toLowerCase().trim();
  let fallback = null;
  for (const m of ev.markets || []) {
    if (String(m.id) !== '1') continue;
    if (m.banned || Number(m.status) === 3) continue;
    const odds = { ...blank }, oids = { ...blank }, probs = { ...blank };
    for (const o of m.outcomes || []) {
      if (o.isActive !== undefined && !Number(o.isActive)) continue;
      const n = parseFloat(o.odds);
      if (!Number.isFinite(n) || n <= 1.0) continue;
      const d = (o.desc || '').toLowerCase().trim();
      const name = (o.name || '').toLowerCase().trim();
      let leg = null;
      if (d === 'draw' || name === 'draw' || d === 'x') leg = 'draw';
      else if (d === 'home' || d === '1' || (homeTeam && (name === homeTeam || d === homeTeam))) leg = 'home';
      else if (d === 'away' || d === '2' || (awayTeam && (name === awayTeam || d === awayTeam))) leg = 'away';
      if (!leg) continue;
      odds[leg] = n;
      oids[leg] = String(o.id || '');
      if (o.probability !== undefined && o.probability !== null) probs[leg] = String(o.probability);
    }
    const prod = (m.product !== undefined && m.product !== null) ? String(m.product) : '3';
    if (odds.home && odds.draw && odds.away) {
      return [odds, oids, probs, String(m.id), `uof:${prod}`];
    }
    if (!fallback && (odds.home || odds.draw || odds.away)) {
      fallback = [odds, oids, probs, String(m.id), `uof:${prod}`];
    }
  }
  return fallback || [{ ...blank }, { ...blank }, { ...blank }, '1', 'uof:3'];
}
class SportyClient {
  constructor(bookConfig, cookieString = '') {
    this.book = bookConfig;
    this.label = bookConfig.label;
    this.jar = new CookieStore();
    if (cookieString) this.jar.loadString(cookieString);
    this.key = Buffer.from(bookConfig.cipherKeyHex, 'hex');
    this.loginKey = null;
    this.transId = null;
    this.ursId = null;
    this.transIdPool = [];
    this._fillingTransPool = false;
    this.loggedIn = false;
    this.baseHeaders = {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
      Accept: '*/*',
      'Accept-Language': 'en',
      Clientid: 'web',
      Operid: bookConfig.operId || '2',
      Platform: 'web',
      Origin: bookConfig.base,
      Referer: `${bookConfig.base}/ng/`
    };
  }
  async _request(url, { method = 'GET', headers = {}, body = null, timeoutMs = 15000, jarOverride = null } = {}) {
    const jar = jarOverride || this.jar;
    const h = { ...this.baseHeaders, ...headers };
    const cookieHeader = jar.toHeader();
    if (cookieHeader) h['Cookie'] = cookieHeader;
    const init = { method, headers: h };
    if (body !== null && body !== undefined) init.body = body;
    const resp = await fetchT(url, init, timeoutMs);
    jar.absorb(resp);
    return resp;
  }
  async getFreshTransId() {
    const resp = await this._request(`${this.book.apiBase}/base/cipher`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: this.book.baseCipherBlob,
      timeoutMs: 6000
    });
    if (resp.status >= 400) throw new Error(`${this.label} /base/cipher HTTP ${resp.status}`);
    let body;
    try { body = await resp.json(); } catch (e) { throw new Error(`${this.label} /base/cipher non-JSON: ${e.message}`); }
    if (body.bizCode !== 10000 || !body.data || !body.data.transId) throw new Error(`${this.label} /base/cipher bizCode=${body.bizCode}`);
    const tid = String(body.data.transId);
    this.transId = tid;
    return tid;
  }
  async warmTransIdPool(target = 10) {
    if (this._fillingTransPool) return;
    this._fillingTransPool = true;
    try {
      const now = Date.now();
      this.transIdPool = this.transIdPool.filter(item => (now - item.ts) < 25000);
      const needed = target - this.transIdPool.length;
      if (needed <= 0) return;
      const tasks = Array.from({ length: needed }, () =>
        this.getFreshTransId().then(id => ({ id, ts: Date.now() })).catch(() => null)
      );
      const res = await Promise.all(tasks);
      for (const item of res) if (item && item.id) this.transIdPool.push(item);
    } finally {
      this._fillingTransPool = false;
    }
  }
  async takeTransId() {
    const now = Date.now();
    while (this.transIdPool.length > 0) {
      const item = this.transIdPool.shift();
      if (item && (now - item.ts) < 25000) {
        if (this.transIdPool.length < 3) setImmediate(() => this.warmTransIdPool(10).catch(() => {}));
        return item.id;
      }
    }
    const fresh = await this.getFreshTransId();
    setImmediate(() => this.warmTransIdPool(10).catch(() => {}));
    return fresh;
  }
  async login(phone, password, opts = {}) {
    const fingerprint = opts.fingerprint || this.book.fingerprint;
    const deviceId = opts.deviceId || this.book.deviceId;
    const pwHash = crypto.createHash('md5').update(password, 'utf8').digest('hex');
    const loginJar = new CookieStore();
    const r1 = await this._request(`${this.book.apiBase}/patron/cipher`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '',
      timeoutMs: 15000,
      jarOverride: loginJar
    });
    if (r1.status !== 200) throw new Error(`${this.label} cipher HTTP ${r1.status}`);
    let cj;
    try { cj = await r1.json(); } catch { throw new Error(`${this.label} cipher non-JSON`); }
    if (cj.bizCode !== 10000) throw new Error(`${this.label} cipher bizCode=${cj.bizCode}`);
    const keyB64 = cj.data.password, ursId = String(cj.data.ursId), keyBytes = Buffer.from(keyB64, 'base64');
    this.loginKey = keyBytes;
    this.ursId = ursId;
    const iv = crypto.randomBytes(16);
    const plain = `username=${phone}&password=${pwHash}&keepSignedIn=true`;
    const cipher = crypto.createCipheriv('aes-128-cbc', keyBytes, iv);
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const wire = Buffer.concat([iv, ct]).toString('base64');
    const r2 = await this._request(`${this.book.apiBase}/patron/accessToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Fingerprint: fingerprint, DeviceId: deviceId, Ursid: ursId },
      body: wire,
      timeoutMs: 15000,
      jarOverride: loginJar
    });
    const rawText = (await r2.text()) || '';
    let plainResp = null;
    if (rawText) {
      try {
        const rawBytes = Buffer.from(rawText.trim(), 'base64');
        const iv2 = rawBytes.subarray(0, 16), ct2 = rawBytes.subarray(16);
        const dec = crypto.createDecipheriv('aes-128-cbc', keyBytes, iv2);
        plainResp = Buffer.concat([dec.update(ct2), dec.final()]).toString('utf8');
      } catch (_) { plainResp = rawText; }
    }
    let body = {};
    if (plainResp) {
      try { body = JSON.parse(plainResp); } catch (_) { body = { raw: plainResp }; }
    }
    const hdrBiz = r2.headers.get('biz-code');
    const bodyBiz = body && typeof body === 'object' && 'bizCode' in body ? String(body.bizCode) : '';
    const biz = hdrBiz || bodyBiz;
    if (biz !== '10000') {
      const msg = r2.headers.get('biz-code-message') || (body && typeof body === 'object' ? body.message : '') || '';
      throw new Error(`${this.label} login failed bizCode=${JSON.stringify(biz)} msg=${JSON.stringify(msg)}`);
    }
    const data = (body && typeof body === 'object' && body.data) || {}, creds = {};
    for (const f of ['accessToken', 'refreshToken', 'userId', 'userCert']) if (f in data && data[f]) creds[f] = data[f];
    if (typeof r2.headers.getSetCookie === 'function') {
      for (const line of r2.headers.getSetCookie()) {
        const first = String(line).split(';')[0].trim(), eq = first.indexOf('=');
        if (eq > 0) {
          const n = first.slice(0, eq).trim(), v = first.slice(eq + 1).trim();
          if (n && v && !(n in creds)) creds[n] = v;
        }
      }
    }
    this.jar.clear();
    for (const [k, v] of loginJar.entries()) if (v) this.jar.set(k, v);
    for (const [k, v] of Object.entries(creds)) if (v) this.jar.set(k, String(v));
    this.jar.set('sb_country', 'ng');
    this.jar.set('locale', 'en');
    const phoneCookie = creds.phone || (data && data.phone) || phone;
    this.jar.set('phone', String(phoneCookie));
    this.loggedIn = true;
    return { credentials: creds, response_body: body, urs_id: ursId };
  }
  encryptAes(payload) {
    if (!this.key) throw new Error('encryptAes: no key');
    const pt = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(`aes-${this.key.length * 8}-cbc`, this.key, iv);
    const ct = Buffer.concat([cipher.update(pt, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, ct]).toString('base64');
  }
  _tryDecrypt(wire) {
    wire = (wire || '').trim();
    if (!wire) return {};
    if (this.key) {
      try {
        const raw = Buffer.from(wire, 'base64');
        const iv = raw.subarray(0, 16), ct = raw.subarray(16);
        const dec = crypto.createDecipheriv(`aes-${this.key.length * 8}-cbc`, this.key, iv);
        return JSON.parse(Buffer.concat([dec.update(ct), dec.final()]).toString('utf8'));
      } catch (_) {}
    }
    try { return JSON.parse(wire); } catch (_) { return { raw: wire }; }
  }
  buildOrderPayload(pick, stakeUnits = 1000000) {
    const numericOdds = Number(pick.odds), toWinUnits = Math.round(stakeUnits * numericOdds);
    return {
      bizType: 1,
      ticket: {
        selections: [{
          eventId: pick.matchId,
          id: pick.selectionId,
          odds: numericOdds.toFixed(2),
          banker: false,
          probability: String(pick.probability)
        }],
        bets: [{ selectedSystems: [1], stake: { value: stakeUnits } }]
      },
      orderType: 1,
      paymentType: 0,
      isBonusFactor: false,
      subBizType: 2,
      actualPayAmount: stakeUnits,
      loadingShareCode: '',
      toWin: toWinUnits
    };
  }
  async sendOrderPayload(payload, timeoutMs = 6000) {
    const transId = await this.takeTransId(), encryptedBody = this.encryptAes(payload);
    const resp = await this._request(`${this.book.apiBase}/orders/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: '*/*', transid: transId },
      body: encryptedBody,
      timeoutMs
    });
    const text = (await resp.text()) || '';
    if (resp.status >= 400) throw new Error(`${this.label} order HTTP ${resp.status}: ${text.slice(0, 300)}`);
    const body = text ? this._tryDecrypt(text) : {};
    const headerBiz = resp.headers.get('biz-code');
    const bodyBiz = body && typeof body === 'object' && 'bizCode' in body ? String(body.bizCode) : null;
    const effective = headerBiz || bodyBiz;
    if (effective && effective !== '10000') {
      const msg = resp.headers.get('biz-code-message') || (body && typeof body === 'object' ? body.message : '') || '';
      const detail = body && typeof body === 'object' ? JSON.stringify(body).slice(0, 300) : '';
      throw new Error(`${this.label} order rejected bizCode=${effective} msg=${JSON.stringify(msg)} detail=${detail}`);
    }
    return body;
  }
  async sendOrderPayloadFast(payload, timeoutMs = 6000) {
    const transId = await this.takeTransId(), encryptedBody = this.encryptAes(payload);
    const resp = await this._request(`${this.book.apiBase}/orders/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: '*/*', transid: transId },
      body: encryptedBody,
      timeoutMs
    });
    if (resp.status >= 400) throw new Error(`${this.label} order HTTP ${resp.status}`);
    const headerBiz = resp.headers.get('biz-code');
    if (headerBiz && headerBiz !== '10000') {
      const msg = resp.headers.get('biz-code-message') || '';
      throw new Error(`${this.label} order rejected bizCode=${headerBiz} msg=${JSON.stringify(msg)}`);
    }
    return { fastResp: resp };
  }
  async parseFastResponse(fastResp, fallbackOdds, fallbackStakeNgn) {
    let body = {};
    try {
      const text = (await fastResp.text()) || '';
      body = text ? this._tryDecrypt(text) : {};
    } catch (_) { body = {}; }
    const headerBiz = fastResp.headers ? fastResp.headers.get('biz-code') : null;
    const bodyBiz = body && typeof body === 'object' && 'bizCode' in body ? String(body.bizCode) : null;
    const effective = headerBiz || bodyBiz;
    if (effective && effective !== '10000') {
      throw new Error(`${this.label} async reject bizCode=${effective}`);
    }
    const filledOdds = parseFloat(body._filled_odds ?? fallbackOdds);
    const filledStake = Number(body._filled_stake_ngn ?? fallbackStakeNgn);
    return {
      filledOdds: Number.isFinite(filledOdds) ? filledOdds : fallbackOdds,
      filledStake: Number.isFinite(filledStake) ? filledStake : fallbackStakeNgn
    };
  }
  _extractFilledAmountNgn(body, requestedNgn) {
    try {
      const d = body && body.data;
      if (!d || typeof d !== 'object') return requestedNgn;
      const rawVal = d.actualPayAmount ?? d.totalStake ?? d.stake;
      if (typeof rawVal === 'number' && rawVal > 0) return rawVal >= 1000 ? rawVal / SB_UNITS_PER_NGN : rawVal;
    } catch (_) {}
    return requestedNgn;
  }
  async getBalance() {
    const resp = await this._request(`${this.book.apiBase}/pocket/v1/finAccs/finAcc/userBal/NGN?_t=${Date.now()}`, {
      method: 'GET',
      timeoutMs: 10000
    });
    if (resp.status >= 400) throw new Error(`${this.label} balance HTTP ${resp.status}`);
    return await resp.json();
  }
  async fetchEvents() {
    const sportId = this.book.sports[0] || 'sr:sport:137';
    const qs = new URLSearchParams({ sportId, withTwoUpMarket: 'true', withOneUpMarket: 'true', _t: String(Date.now()) });
    const paths = ['/factsCenter/configurableLiveOrPrematchEvents', '/factsCenter/configurableLiveOrPromatchEvents'];
    const headers = {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
      Origin: this.book.base,
      Referer: `${this.book.base}${this.book.liveListPath}`,
      'Request-Country': 'ng',
      Platform: 'wap',
      Clientid: 'wap',
      Operid: this.book.operId || '2'
    };
    let lastErr = null;
    for (const p of paths) {
      const url = `${this.book.apiBase}${p}?${qs.toString()}`;
      try {
        const resp = await fetchT(url, { method: 'GET', headers }, (BW_CONNECT_TO + BW_READ_TO) * 1000);
        if (resp.status === 404) {
          lastErr = new Error(`${this.label} feed HTTP 404 (${p})`);
          continue;
        }
        if (resp.status !== 200) throw new Error(`${this.label} feed HTTP ${resp.status}`);
        const payload = await resp.json(), out = [];
        for (const tour of (payload && payload.data) || []) {
          for (const ev of tour.events || []) {
            if (!isSbEventActive(ev)) continue;
            const home = ev.homeTeamName || '', away = ev.awayTeamName || '';
            const [hc, hp] = splitTeam(home), [ac, ap] = splitTeam(away);
            const eid = String(ev.eventId || '');
            const [odds, oids, probs, mid, uofPrefix] = sbOdds1x2(ev);
            const src = ev.eventSource || {};
            out.push({
              bm: 'sportybet',
              book: this.label,
              id: eid,
              provider_id: eid ? eid.split(':').pop() : '',
              src_live: String((src.liveSource || {}).sourceId || ''),
              src_pre: String((src.preMatchSource || {}).sourceId || ''),
              home, away,
              hc: normClub(hc), hp: normPlayer(hp),
              ac: normClub(ac), ap: normPlayer(ap),
              start: toSec(ev.estimateStartTime || 0),
              tour: tour.name || '?',
              odds, oids, probs,
              market_id: mid,
              uof_prefix: uofPrefix,
              sport_id: sportId,
              status: ev.matchStatus
            });
          }
        }
        return out;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error(`${this.label} feed failed`);
  }
  async fetchLatestLeg(matchId, leg) {
    const events = await this.fetchEvents();
    const ev = events.find(e => String(e.id) === String(matchId));
    if (!ev) return null;
    const odds = ev.odds && ev.odds[leg];
    if (!odds || !(Number(odds) > 1.0)) return null;
    return {
      event: ev,
      odds: Number(odds),
      outcomeId: (ev.oids && ev.oids[leg]) || null,
      probability: (ev.probs && ev.probs[leg]) || null,
      sportId: ev.sport_id,
      marketId: ev.market_id || '1',
      uofPrefix: ev.uof_prefix || 'uof:3'
    };
  }
  async placeBet(matchId, price, opts = {}) {
    const {
      stakeNgn, outcomeId, leg = 'home', sportId = 'sr:sport:137', marketId = '1',
      probability = null, uofPrefix = 'uof:3', deadlineMs = Date.now() + ARB_DEADLINE_MS
    } = opts;
    if (!matchId.startsWith('sr:match:')) throw new Error('only sr:match: ids supported');
    if (!outcomeId) throw new Error('outcomeId required');
    const originalPrice = Number(price);
    let currentPrice = originalPrice, currentStakeNgn = Number(stakeNgn), currentOutcomeId = String(outcomeId),
      currentProb = probability, currentSportId = sportId, currentMarketId = marketId, currentUofPrefix = uofPrefix,
      retries = 0;
    while (true) {
      const remMs = deadlineMs - Date.now();
      if (remMs <= 250) throw new Error(`${this.label} deadline exceeded`);
      const roundedStakeNgn = Math.round(Number(currentStakeNgn)), stakeUnits = roundedStakeNgn * SB_UNITS_PER_NGN;
      if (stakeUnits < SB_MIN_UNITS) throw new Error(`${this.label} stake ${roundedStakeNgn} below min`);
      const activePrice = RETRY_ORIGINAL ? originalPrice : currentPrice;
      const pick = {
        matchId,
        selectionId: `${currentUofPrefix}/${currentSportId}/${currentMarketId}/${currentOutcomeId}`,
        odds: activePrice.toFixed(2),
        probability: formatSbProbability(currentProb, activePrice)
      };
      const payload = this.buildOrderPayload(pick, stakeUnits);
      try {
        const body = await this.sendOrderPayload(payload, Math.min(6000, remMs));
        body._filled_odds = activePrice;
        body._filled_stake_ngn = this._extractFilledAmountNgn(body, roundedStakeNgn);
        return body;
      } catch (e) {
        const causeCode = (e && e.cause && e.cause.code) || (e && e.code) || '';
        const isFast = e && e.name !== 'AbortError' && /ECONNRESET|ECONNREFUSED|ENOTFOUND|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT/i.test(`${e.message || ''} ${causeCode}`);
        const isTimeout = e && (e.name === 'AbortError' || /abort|timeout|network|fetch/i.test(e.message || ''));
        if (isFast && retries < MAX_LEG_RETRIES && (deadlineMs - Date.now()) > 300) {
          retries++;
          console.log(`          ↻ ${this.label} fast retry ${retries}/${MAX_LEG_RETRIES}: ${e.message}`);
          continue;
        }
        if (isTimeout) {
          const err = new Error(`${this.label} ambiguous timeout: ${e.message}`);
          err.ambiguous = true;
          throw err;
        }
        if (retries >= MAX_LEG_RETRIES || (deadlineMs - Date.now()) <= 300) throw e;
        let refreshed = null;
        try { refreshed = await this.fetchLatestLeg(matchId, leg); } catch (_) { refreshed = null; }
        if (!refreshed || !refreshed.outcomeId) throw e;
        retries++;
        const nextOdds = RETRY_ORIGINAL ? originalPrice : refreshed.odds;
        console.log(`          ↻ ${this.label} retry ${retries}/${MAX_LEG_RETRIES}: ${e.message} → ${RETRY_ORIGINAL ? 'original' : 'new'} odds ${nextOdds.toFixed(2)}`);
        currentPrice = nextOdds;
        currentOutcomeId = refreshed.outcomeId;
        if (!RETRY_ORIGINAL && refreshed.probability !== null) currentProb = refreshed.probability;
        if (refreshed.sportId) currentSportId = refreshed.sportId;
        if (refreshed.marketId) currentMarketId = refreshed.marketId;
        if (refreshed.uofPrefix) currentUofPrefix = refreshed.uofPrefix;
      }
    }
  }
}
const BW_UP = 'https://feeds-roa2.betwayafrica.com/br/_apis/sport/v1/BetBook/Upcoming/';
const BW_LIVE = 'https://feeds-roa2.betwayafrica.com/br/_apis/sport/v1/BetBook/LiveInPlay/';
const BW_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  Accept: 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
  Origin: 'https://www.betway.com.ng',
  Referer: 'https://www.betway.com.ng/'
};
const bwFeedJar = new CookieStore();
function bwParams(skip, take) {
  return {
    countryCode: BW_COUNTRY || 'NG',
    sportId: 'soccer',
    Skip: skip,
    Take: take,
    cultureCode: 'en-US',
    isEsport: 'false',
    boostedOnly: 'false',
    marketTypes: BW_MARKET_TYPES[0]
  };
}
function bwBuildIndexes(raw) {
  const prices = Object.create(null);
  for (const p of raw.prices || []) prices[p.outcomeId] = p;
  const outs = new Map();
  for (const o of raw.outcomes || []) {
    let arr = outs.get(o.marketId);
    if (!arr) { arr = []; outs.set(o.marketId, arr); }
    arr.push(o);
  }
  const marketsByEvent = new Map();
  for (const m of raw.markets || []) {
    const k = String(m.eventId);
    let arr = marketsByEvent.get(k);
    if (!arr) { arr = []; marketsByEvent.set(k, arr); }
    arr.push(m);
  }
  return { prices, outs, marketsByEvent };
}
function bwOdds1x2Indexed(ev, idx) {
  const blank = { home: null, draw: null, away: null };
  if (!ev) return [{ ...blank }, {}];
  const eidStr = String(ev.eventId), odds = { ...blank }, meta = {};
  for (const m of idx.marketsByEvent.get(eidStr) || []) {
    const mt = m.marketTypeCName;
    if (mt !== 'Win/Draw/Win' && mt !== 'win-draw-win' && mt !== '1X2') continue;
    for (const o of idx.outs.get(m.marketId) || []) {
      const pObj = idx.prices[o.outcomeId];
      if (!pObj) continue;
      const price = parseFloat(pObj.priceDecimal);
      if (!Number.isFinite(price)) continue;
      let leg = null;
      if (o.name === 'Draw') leg = 'draw';
      else if (o.name === ev.homeTeam) leg = 'home';
      else if (o.name === ev.awayTeam) leg = 'away';
      if (!leg) continue;
      odds[leg] = price;
      meta[leg] = {
        eventId: ev.eventId,
        marketId: m.marketId,
        outcomeId: o.outcomeId,
        eventVersion: ev.version,
        marketVersion: m.version,
        outcomeVersion: o.version,
        priceVersion: pObj.version,
        priceNum: pObj.numerator,
        priceDen: pObj.denominator,
        publicHubPublishedTime: pObj.publicHubPublishedTime || null,
        serverEmopSource: pObj.emopSource || 1
      };
    }
  }
  return [odds, meta];
}
async function bwFetchUrl(url, jar = bwFeedJar) {
  const rows = [];
  let skip = 0;
  while (true) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(bwParams(skip, BW_TAKE))) qs.set(k, String(v));
    const fullUrl = `${url}?${qs.toString()}`;
    let raw = null;
    try {
      const headers = { ...BW_HEADERS };
      const cookieStr = jar && jar.toHeader();
      if (cookieStr) headers['Cookie'] = cookieStr;
      if (bwAuthToken) headers['Authorization'] = `Bearer ${bwAuthToken}`;
      const resp = await fetchT(fullUrl, { method: 'GET', headers }, (BW_CONNECT_TO + BW_READ_TO) * 1000);
      if (jar) jar.absorb(resp);
      if (resp.status !== 200) {
        if (VERBOSE) console.log(`      bw feed HTTP ${resp.status}`);
        break;
      }
      raw = await resp.json();
    } catch (e) {
      if (VERBOSE) console.log(`      bw feed err: ${e.message}`);
      break;
    }
    const page = (raw && raw.events) || [];
    if (!page.length) break;
    const idx = bwBuildIndexes(raw);
    for (const e of page) {
      if (e.eventId === undefined || e.eventId === null) continue;
      const eidStr = String(e.eventId), home = e.homeTeam || '', away = e.awayTeam || '';
      const [hc, hp] = splitTeam(home), [ac, ap] = splitTeam(away);
      const [odds, meta] = bwOdds1x2Indexed(e, idx);
      rows.push({
        bm: 'betway',
        id: eidStr,
        provider_id: eidStr,
        home, away,
        hc: normClub(hc), hp: normPlayer(hp),
        ac: normClub(ac), ap: normPlayer(ap),
        start: toSec(e.expectedStartEpoch || 0),
        tour: e.tournamentName || e.tournamentId || '?',
        odds, meta,
        isLive: !!e.isLive
      });
    }
    if (!BW_PAGINATE || page.length < BW_TAKE) break;
    skip += BW_TAKE;
  }
  return rows;
}
async function bwFetchFreshSelection(eventId, marketId, outcomeId, jar = bwFeedJar) {
  const urls = BW_LIVE_ONLY ? [BW_LIVE] : [BW_LIVE, BW_UP];
  for (const url of urls) {
    let skip = 0;
    while (true) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(bwParams(skip, BW_TAKE))) qs.set(k, String(v));
      const fullUrl = `${url}?${qs.toString()}`;
      let raw = null;
      try {
        const headers = { ...BW_HEADERS };
        const cookieStr = jar && jar.toHeader();
        if (cookieStr) headers['Cookie'] = cookieStr;
        if (bwAuthToken) headers['Authorization'] = `Bearer ${bwAuthToken}`;
        const resp = await fetchT(fullUrl, { method: 'GET', headers }, (BW_CONNECT_TO + BW_READ_TO) * 1000);
        if (jar) jar.absorb(resp);
        if (resp.status !== 200) break;
        raw = await resp.json();
      } catch (e) {
        break;
      }
      const page = (raw && raw.events) || [];
      if (!page.length) break;
      const idx = bwBuildIndexes(raw);
      const ev = page.find(e => String(e.eventId) === String(eventId));
      if (ev) {
        for (const m of idx.marketsByEvent.get(String(eventId)) || []) {
          if (String(m.marketId) !== String(marketId)) continue;
          for (const o of idx.outs.get(m.marketId) || []) {
            if (String(o.outcomeId) !== String(outcomeId)) continue;
            const pObj = idx.prices[o.outcomeId];
            if (!pObj) continue;
            const price = parseFloat(pObj.priceDecimal);
            if (!Number.isFinite(price) || price <= 1.0) continue;
            return {
              priceDec: price,
              priceNum: pObj.numerator,
              priceDen: pObj.denominator,
              priceVersion: pObj.version,
              eventVersion: ev.version,
              marketVersion: m.version,
              outcomeVersion: o.version,
              publicHubPublishedTime: pObj.publicHubPublishedTime || null,
              serverEmopSource: pObj.emopSource || 1
            };
          }
        }
        return null;
      }
      if (page.length < BW_TAKE) break;
      skip += BW_TAKE;
    }
  }
  return null;
}
let _lastSbFeedSource = null;
async function fetchAllFeeds(sbPrimary, sbFallback, bwJar = bwFeedJar) {
  const bwUrls = BW_LIVE_ONLY ? [BW_LIVE] : [BW_UP, BW_LIVE];
  const tasks = [];
  tasks.push(
    sbPrimary.fetchEvents()
      .then(data => ({ kind: 'sb', source: sbPrimary.label, data }))
      .catch(async error => {
        if (sbFallback && sbFallback.loggedIn) {
          try {
            const data = await sbFallback.fetchEvents();
            return { kind: 'sb', source: sbFallback.label, data };
          } catch (e2) {
            return { kind: 'sb', source: sbFallback.label, error: e2 };
          }
        }
        return { kind: 'sb', source: sbPrimary.label, error };
      })
  );
  for (const u of bwUrls) {
    tasks.push(bwFetchUrl(u, bwJar).then(data => ({ kind: 'bw', data })).catch(error => ({ kind: 'bw', error })));
  }
  const results = await Promise.all(tasks);
  const sbMap = new Map(), bwMap = new Map();
  for (const r of results) {
    if (r.error) {
      console.log(`[${nowStr()}] ${r.kind} fetch err (${r.source || 'n/a'}): ${r.error.message || r.error}`);
      continue;
    }
    if (r.kind === 'sb') {
      for (const e of r.data) if (e.id) sbMap.set(e.id, e);
      if (r.source !== _lastSbFeedSource) {
        console.log(`[${nowStr()}] SB feed source: ${r.source} (${r.data.length} events)`);
        _lastSbFeedSource = r.source;
      }
    } else {
      for (const e of r.data) if (e.id) bwMap.set(e.id, e);
    }
  }
  return [Array.from(sbMap.values()), Array.from(bwMap.values())];
}
function sbProviderIds(sb) {
  const ids = new Set();
  for (const v of [sb.provider_id, sb.id, sb.src_live, sb.src_pre]) if (v) ids.add(String(v));
  return ids;
}
function matchById(sbList, bwList) {
  const idx = new Map();
  for (const sb of sbList) {
    for (const pid of sbProviderIds(sb)) {
      let arr = idx.get(pid);
      if (!arr) { arr = []; idx.set(pid, arr); }
      arr.push(sb);
    }
  }
  const matches = [], usedSb = new Set(), unmatched = [];
  for (const bw of bwList) {
    const bwId = String(bw.id);
    const hit = (idx.get(bwId) || []).find(sb => !usedSb.has(sb.id));
    if (!hit) { unmatched.push(bw); continue; }
    if (phaseOf(hit) !== phaseOf(bw)) continue;
    const rev = hit.hc === bw.ac && hit.ac === bw.hc;
    const nameOk = (hit.hc === bw.hc && hit.ac === bw.ac) || rev || (sim(hit.hc, bw.hc) >= 0.5 && sim(hit.ac, bw.ac) >= 0.5);
    if (!nameOk) {
      if (VERBOSE) console.log(`      matchById name reject: ${hit.home}/${hit.away} vs ${bw.home}/${bw.away}`);
      continue;
    }
    const coh = oddsCoherent(hit, rev ? flipBw(bw) : bw);
    if (!coh.ok) {
      if (VERBOSE) console.log(`      matchById coherence reject: ${LEG_LABEL[coh.leg]} ${coh.a.toFixed(2)}/${coh.b.toFixed(2)} ratio ${coh.ratio.toFixed(2)}`);
      continue;
    }
    usedSb.add(hit.id);
    matches.push([hit, rev ? flipBw(bw) : bw, 'id', null]);
  }
  return [matches, unmatched, usedSb];
}
function flipBw(bw) {
  const swap = d => ({
    home: d.away !== undefined ? d.away : null,
    draw: d.draw !== undefined ? d.draw : null,
    away: d.home !== undefined ? d.home : null
  });
  return {
    ...bw,
    home: bw.away,
    away: bw.home,
    hc: bw.ac,
    ac: bw.hc,
    hp: bw.ap,
    ap: bw.hp,
    odds: swap(bw.odds),
    meta: swap(bw.meta || {})
  };
}
function matchByName(sbList, bwList) {
  const bwIdx = new Map();
  const push = (k0, k1, v) => {
    const key = `${k0}\u0000${k1}`;
    let arr = bwIdx.get(key);
    if (!arr) { arr = []; bwIdx.set(key, arr); }
    arr.push(v);
  };
  for (const bw of bwList) {
    push(bw.hc, bw.ac, bw);
    push(bw.ac, bw.hc, bw);
  }
  const matches = [], usedBw = new Set(), usedSb = new Set();
  for (const sb of sbList) {
    if (usedSb.has(sb.id)) continue;
    const candidates = bwIdx.get(`${sb.hc}\u0000${sb.ac}`);
    if (!candidates) continue;
    for (const bw of candidates) {
      if (usedBw.has(bw.id)) continue;
      if (phaseOf(sb) !== phaseOf(bw)) continue;
      if (sb.start && bw.start && Math.abs(sb.start - bw.start) > TIME_TOL_S) continue;
      const rev = bw.hc === sb.ac && bw.ac === sb.hc;
      const flipped = rev ? flipBw(bw) : bw;
      const coh = oddsCoherent(sb, flipped);
      if (!coh.ok) continue;
      if (sb.hp && bw.hp && !rev) {
        if (sim(sb.hp, bw.hp) < MIN_SIM || sim(sb.ap, bw.ap) < MIN_SIM) continue;
      }
      if (rev) matches.push([sb, flipped, 'reversed', null]);
      else if (sb.hp && bw.hp) matches.push([sb, bw, 'exact', null]);
      else matches.push([sb, bw, 'club', null]);
      usedBw.add(bw.id);
      usedSb.add(sb.id);
      break;
    }
  }
  return matches;
}
function hasAllLegs(od) { return Boolean(od.home && od.draw && od.away); }
function legBook(sb, bw, leg) { return sb.odds[leg] >= bw.odds[leg] ? 'sb' : 'bw'; }
function sbLegCount(sb, bw) { let n = 0; for (const leg of LEGS) if (legBook(sb, bw, leg) === 'sb') n += 1; return n; }
function findArbs(sbList, bwList) {
  const [idMatches, unmatchedBw, usedSb] = matchById(sbList, bwList);
  const remaining = sbList.filter(e => !usedSb.has(e.id));
  const nameMatches = matchByName(remaining, unmatchedBw);
  const matches = idMatches.concat(nameMatches);
  const arbs = [];
  for (const [sb, bw, kind] of matches) {
    if (!hasAllLegs(sb.odds) || !hasAllLegs(bw.odds)) continue;
    const best = LEGS.map(k => Math.max(sb.odds[k], bw.odds[k]));
    const inv = 1.0 / best[0] + 1.0 / best[1] + 1.0 / best[2];
    if (inv >= 1) continue;
    const roi = ((1.0 - inv) / inv) * 100.0;
    if (roi <= MIN_RETURN_PCT) continue;
    if (roi > MAX_PLAUSIBLE_ROI_RT) {
      if (VERBOSE) console.log(`      ⛔ reject implausible roi ${roi.toFixed(2)}% > ${MAX_PLAUSIBLE_ROI_RT}%`);
      continue;
    }
    if (sbLegCount(sb, bw) > MAX_SB_LEGS) continue;
    arbs.push([sb, bw, kind, best, roi]);
  }
  arbs.sort((a, b) => b[4] - a[4]);
  return arbs.map(([sb, bw, kind, best]) => [sb, bw, kind, best]);
}
const BW_HIDDEN_TRIGGERS = [
  'price', 'version', 'changed', 'expired', 'no longer available', 'selection not found', 'market suspended', 'outcome changed'
];
function isHiddenBwError(errorText, dataObj = null) {
  const text = String(errorText || '').toLowerCase();
  if (BW_HIDDEN_TRIGGERS.some(t => text.includes(t))) return true;
  if (dataObj && typeof dataObj === 'object') {
    try {
      const brs = Array.isArray(dataObj.betResponses) ? dataObj.betResponses : [];
      for (const br of brs) {
        if (Number(br.errorCode) === 100001) return true;
        const em = br.errorMetaData || {};
        if (Number(em.code) === 100001) return true;
        const es = Array.isArray(em.erroredSelections) ? em.erroredSelections : [];
        for (const s of es) if (Number(s.errorCode) === 100001) return true;
      }
    } catch (_) {}
  }
  return false;
}
function parseBwBetResponse(dataObj) {
  if (!dataObj || typeof dataObj !== 'object') return { ok: false, hidden: false, detail: 'Empty/non-JSON' };
  const brs = Array.isArray(dataObj.betResponses) ? dataObj.betResponses : [];
  if (brs.length === 0) {
    const topOk = dataObj.isSuccessful === true || dataObj.isSuccess === true;
    return topOk ? { ok: true, hidden: false, detail: null } : { ok: false, hidden: false, detail: 'No betResponses' };
  }
  const errors = [];
  let hidden = false, allSuccess = true;
  for (let i = 0; i < brs.length; i++) {
    const resp = brs[i];
    if (!resp || typeof resp !== 'object') {
      allSuccess = false;
      errors.push(`[bet ${i}] malformed`);
      continue;
    }
    const isSuccess = resp.isSuccessful === true || resp.isSuccess === true,
      placement = resp.placementStatus,
      errorCode = Number(resp.errorCode || 0);
    let thisOk = isSuccess;
    if (thisOk && placement !== undefined && placement !== null && placement !== '') {
      if (placement !== 'Accepted' && placement !== 'Success') thisOk = false;
    }
    if (!thisOk) {
      allSuccess = false;
      const em = resp.errorMetaData || {};
      const msg = em.message || resp.errorMessage || resp.message || (placement ? `placementStatus=${placement}` : 'unknown');
      errors.push(`[${errorCode}] ${msg}`);
      if (errorCode === 100001) hidden = true;
      if (isHiddenBwError(msg, { betResponses: [resp] })) hidden = true;
    }
  }
  return allSuccess ? { ok: true, hidden: false, detail: null } : { ok: false, hidden, detail: errors.join('; ') };
}
const BW_AUTH_URL = 'https://www.betway.com.ng/appsynapse/auth/users/authenticate';
const BW_STRIKE_URL = 'https://www.betway.com.ng/appsynapse/bet-api-sr02/v2/Betting/Strike';
const BW_BALANCE_URL = 'https://www.betway.com.ng/appsynapse/auth/users/accountbalance';
const BW_WARMUP_URL = 'https://www.betway.com.ng/appsynapse/auth/users/accountbalance';
const BW_BRAND_ID_DEFAULT = 'f8a8d16a-d619-4b49-aa8c-f21211403c92';
class BetwayAPI {
  constructor(username, password, countryCode = 'NG', cookieString = '') {
    this.username = username;
    this.password = password;
    this.countryCode = countryCode;
    this.accessToken = null;
    this.refreshToken = null;
    this.cachedBrandId = null;
    this.cachedUserId = null;
    this.jar = new CookieStore();
    if (cookieString) this.jar.loadString(cookieString);
    this.baseHeaders = {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
      Accept: 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
      Origin: 'https://www.betway.com.ng',
      Referer: 'https://www.betway.com.ng/'
    };
  }
  setCookies(rawCookieStr) { this.jar.loadString(rawCookieStr); }
  async _request(url, { method = 'GET', headers = {}, body = null, timeoutMs = 15000 } = {}) {
    const h = { ...this.baseHeaders, ...headers }, ck = this.jar.toHeader();
    if (ck) h['Cookie'] = ck;
    const init = { method, headers: h };
    if (body !== null && body !== undefined) init.body = body;
    const resp = await fetchT(url, init, timeoutMs);
    this.jar.absorb(resp);
    return resp;
  }
  async warmup() {
    try {
      if (!this.accessToken) return;
      const userId = this._userId();
      if (!userId) return;
      const qs = new URLSearchParams({ t: '3', v: '2', nogooredirect: '1', userId });
      const headers = { ...this._authHeaders() };
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 3000);
      try {
        await fetch(`${BW_WARMUP_URL}?${qs.toString()}`, { method: 'HEAD', headers, signal: c.signal });
      } catch (_) {}
      clearTimeout(t);
    } catch (_) {}
  }
  async login() {
    const body = { username: this.username, password: this.password, countryCode: this.countryCode, sessionMetadata: {} };
    const resp = await this._request(BW_AUTH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 15000
    });
    if (resp.status >= 400) throw new Error(`BW login HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data.access_token) throw new Error(`BW login failed: ${JSON.stringify(data)}`);
    this.accessToken = data.access_token;
    this.refreshToken = data.refresh_token || null;
    this.cachedBrandId = null;
    this.cachedUserId = null;
    this.cachedBrandId = this._brandId();
    this.cachedUserId = this._userId();
    bwAuthToken = this.accessToken;
    return data;
  }
  _decodeJwtPayload() {
    try {
      let b64 = this.accessToken.split('.')[1];
      b64 = b64.replace(/-/g, '+').replace(/_/g, '/');
      b64 += '='.repeat((4 - (b64.length % 4)) % 4);
      return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    } catch (_) { return {}; }
  }
  _brandId() {
    if (this.cachedBrandId) return this.cachedBrandId;
    const p = this._decodeJwtPayload();
    this.cachedBrandId = p['http://schemas.ragingriver.io/ws/2021/05/identity/claims/brand'] || BW_BRAND_ID_DEFAULT;
    return this.cachedBrandId;
  }
  _userId() {
    if (this.cachedUserId) return this.cachedUserId;
    const p = this._decodeJwtPayload();
    this.cachedUserId = p['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier'] || null;
    return this.cachedUserId;
  }
  _authHeaders(extra = {}) {
    const h = { ...extra };
    if (this.accessToken) h['Authorization'] = `Bearer ${this.accessToken}`;
    return h;
  }
  async getBalance() {
    if (!this.accessToken) throw new Error('Not authenticated');
    const userId = this._userId();
    if (!userId) throw new Error('UserId missing');
    const qs = new URLSearchParams({ t: '3', v: '2', nogooredirect: '1', userId });
    const resp = await this._request(`${BW_BALANCE_URL}?${qs.toString()}`, {
      method: 'GET',
      headers: this._authHeaders(),
      timeoutMs: 15000
    });
    if (resp.status >= 400) throw new Error(`BW balance HTTP ${resp.status}`);
    return await resp.json();
  }
  _extractBwOddsHint(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const cands = [obj.priceDec, obj.priceDecimal, obj.currentPrice, obj.newPrice, obj.odds, obj.decimalOdds];
    for (const c of cands) {
      const n = parseFloat(c);
      if (Number.isFinite(n) && n > 1.0) {
        return {
          priceDec: n,
          priceNum: obj.priceNum ?? obj.numerator ?? null,
          priceDen: obj.priceDen ?? obj.denominator ?? null,
          priceVersion: obj.priceVersion ?? obj.version ?? null,
          eventVersion: obj.eventVersion ?? null,
          marketVersion: obj.marketVersion ?? null,
          outcomeVersion: obj.outcomeVersion ?? null
        };
      }
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') {
        const f = this._extractBwOddsHint(v);
        if (f) return f;
      }
    }
    return null;
  }
  _extractBwFilled(data, fallbackPrice, fallbackWager) {
    let filledOdds = parseFloat(fallbackPrice), filledStake = normalizeBwInt(fallbackWager, BW_MIN_NGN);
    try {
      const br = Array.isArray(data && data.betResponses) ? data.betResponses[0] : null;
      if (br && typeof br === 'object') {
        const w = parseFloat(br.wagerAmount ?? br.acceptedStake ?? br.stake);
        if (Number.isFinite(w) && w > 0) filledStake = normalizeBwInt(w, filledStake);
        const b0 = Array.isArray(br.bets) ? br.bets[0] : null;
        const p = parseFloat((b0 && (b0.priceDec ?? b0.priceDecimal)) ?? br.priceDec);
        if (Number.isFinite(p) && p > 1.0) filledOdds = p;
      }
    } catch (_) {}
    return { filledOdds, filledStake: normalizeBwInt(filledStake, BW_MIN_NGN) };
  }
  async placeBet(selection, wagerNgn, opts = {}) {
    if (!this.accessToken) throw new Error('Not authenticated');
    const { deadlineMs = Date.now() + ARB_DEADLINE_MS, minAcceptablePrice = null } = opts;
    const sel = { ...selection };
    const originalPrice = Number(sel._filled_price);
    let currentPrice = originalPrice, currentWager = normalizeBwInt(wagerNgn, BW_MIN_NGN), retries = 0;
    const applyHint = h => {
      if (RETRY_ORIGINAL) {
        currentPrice = originalPrice;
        return;
      }
      currentPrice = h.priceDec;
      if (h.priceNum !== null && h.priceNum !== undefined) sel.priceNum = h.priceNum;
      if (h.priceDen !== null && h.priceDen !== undefined) sel.priceDen = h.priceDen;
      if (h.priceVersion !== null && h.priceVersion !== undefined) sel.priceVersion = h.priceVersion;
      if (h.eventVersion !== null && h.eventVersion !== undefined) sel.eventVersion = h.eventVersion;
      if (h.marketVersion !== null && h.marketVersion !== undefined) sel.marketVersion = h.marketVersion;
      if (h.outcomeVersion !== null && h.outcomeVersion !== undefined) sel.outcomeVersion = h.outcomeVersion;
      if (h.publicHubPublishedTime !== null && h.publicHubPublishedTime !== undefined) sel.publicHubPublishedTime = h.publicHubPublishedTime;
      if (h.serverEmopSource !== null && h.serverEmopSource !== undefined) sel.serverEmopSource = h.serverEmopSource;
    };
    while (true) {
      const remMs = deadlineMs - Date.now();
      if (remMs <= 250) throw new Error('BW deadline exceeded');
      const roundedWager = normalizeBwInt(currentWager, BW_MIN_NGN);
      if (!Number.isInteger(roundedWager) || roundedWager < BW_MIN_NGN) throw new Error(`BW stake ${roundedWager} below min`);
      const activePrice = RETRY_ORIGINAL ? originalPrice : currentPrice;
      if (minAcceptablePrice !== null && Number.isFinite(minAcceptablePrice) && activePrice < minAcceptablePrice - 1e-9) {
        throw new Error(`BW price ${activePrice.toFixed(3)} below arb min ${minAcceptablePrice.toFixed(3)}`);
      }
      const payload = {
        currencyCode: 'NGN',
        countryCode: this.countryCode,
        betRequests: [{
          requestId: crypto.randomUUID(),
          paymentType: 1,
          betSelectionType: 'Normal',
          numberOfLines: 1,
          acceptPriceChange: 'None',
          isEachWay: false,
          channel: 'web',
          handicap: 0,
          priceNum: sel.priceNum,
          priceDen: sel.priceDen,
          referringBookingCode: '',
          wagerAmount: roundedWager,
          bets: [{
            priceType: 'Normal',
            handicap: 0,
            priceDen: sel.priceDen,
            priceNum: sel.priceNum,
            priceDec: activePrice,
            isEachWayActive: false,
            eventId: sel.eventId,
            marketId: sel.marketId,
            displayMarketId: sel.marketId,
            outcomeId: [sel.outcomeId],
            eventVersion: sel.eventVersion,
            marketVersion: sel.marketVersion,
            outcomeVersion: sel.outcomeVersion,
            priceVersion: sel.priceVersion,
            serverEmopSource: sel.serverEmopSource,
            publicHubPublishedTime: sel.publicHubPublishedTime
          }]
        }]
      };
      let resp;
      try {
        resp = await this._request(BW_STRIKE_URL, {
          method: 'POST',
          headers: this._authHeaders({ 'Content-Type': 'application/json', 'X-Brand-Id': this._brandId() }),
          body: JSON.stringify(payload),
          timeoutMs: Math.min(6000, remMs)
        });
      } catch (e) {
        const causeCode = (e && e.cause && e.cause.code) || (e && e.code) || '';
        const isFast = e && e.name !== 'AbortError' && /ECONNRESET|ECONNREFUSED|ENOTFOUND|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT/i.test(`${e.message || ''} ${causeCode}`);
        if (isFast && retries < MAX_LEG_RETRIES && (deadlineMs - Date.now()) > 300) {
          retries++;
          console.log(`          ↻ BW fast retry ${retries}/${MAX_LEG_RETRIES}: ${e.message}`);
          continue;
        }
        const err = new Error(`BW ambiguous timeout: ${e.message}`);
        err.ambiguous = true;
        throw err;
      }
      const txt = await resp.text();
      let parsed = null;
      try { parsed = txt ? JSON.parse(txt) : null; } catch (_) {}
      if (resp.status >= 400) {
        if (retries < MAX_LEG_RETRIES) {
          retries++;
          console.log(`          ↻ BW http ${resp.status} retry ${retries}/${MAX_LEG_RETRIES}: ${txt.slice(0, 200)}`);
          if (!RETRY_ORIGINAL) {
            let fresh = null;
            try { fresh = await bwFetchFreshSelection(sel.eventId, sel.marketId, sel.outcomeId); } catch (_) { fresh = null; }
            if (!fresh) throw new Error(`BW fresh metadata unavailable after HTTP ${resp.status}`);
            if (minAcceptablePrice !== null && Number.isFinite(minAcceptablePrice) && fresh.priceDec < minAcceptablePrice - 1e-9) {
              throw new Error(`BW fresh price ${fresh.priceDec.toFixed(3)} below arb min ${minAcceptablePrice.toFixed(3)}`);
            }
            applyHint(fresh);
          }
          continue;
        }
        throw new Error(`BW strike HTTP ${resp.status}: ${txt.slice(0, 300)}`);
      }
      const result = parseBwBetResponse(parsed);
      if (!result.ok) {
        if (result.hidden && !RETRY_ORIGINAL && retries < MAX_LEG_RETRIES) {
          retries++;
          console.log(`          ↻ BW hidden retry ${retries}/${MAX_LEG_RETRIES}: ${result.detail}`);
          let fresh = null;
          try { fresh = await bwFetchFreshSelection(sel.eventId, sel.marketId, sel.outcomeId); } catch (_) { fresh = null; }
          if (!fresh) throw new Error(`BW fresh metadata unavailable after hidden rejection: ${result.detail}`);
          if (minAcceptablePrice !== null && Number.isFinite(minAcceptablePrice) && fresh.priceDec < minAcceptablePrice - 1e-9) {
            throw new Error(`BW fresh price ${fresh.priceDec.toFixed(3)} below arb min ${minAcceptablePrice.toFixed(3)}`);
          }
          applyHint(fresh);
          continue;
        }
        throw new Error(`BW strike rejected (${result.hidden ? 'hidden' : 'hard'}): ${result.detail}`);
      }
      const { filledOdds, filledStake } = this._extractBwFilled(parsed, activePrice, roundedWager);
      parsed._filled_odds = RETRY_ORIGINAL ? originalPrice : filledOdds;
      parsed._filled_stake_ngn = normalizeBwInt(filledStake, roundedWager);
      return parsed;
    }
  }
}
function normalizeBwInt(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : Math.trunc(Number(fallback) || 0);
}
const BAL_KEYS = [
  'balance', 'availableBalance', 'available', 'withdrawable', 'withdrawableBalance', 'withdrawableAmount', 'amount', 'totalBalance', 'userBal'
];
function findBalance(obj, depth = 0) {
  if (depth > 5) return null;
  if (Array.isArray(obj)) {
    for (const v of obj) {
      const r = findBalance(v, depth + 1);
      if (r !== null && r !== undefined) return r;
    }
  } else if (obj && typeof obj === 'object') {
    for (const k of BAL_KEYS) if (k in obj && obj[k] !== null && obj[k] !== undefined) return obj[k];
    for (const v of Object.values(obj)) {
      const r = findBalance(v, depth + 1);
      if (r !== null && r !== undefined) return r;
    }
  }
  return null;
}
const balanceState = { done: false, refreshing: false, lastUpdatedAt: 0, data: { BW: null, FB: null, SB: null } };
function getBwBalanceNgn() {
  const d = balanceState.data.BW;
  if (!d || d instanceof Error) return null;
  if (typeof d.cashBalance === 'number') return normalizeBwInt(d.cashBalance, 0);
  const b = findBalance(d);
  return typeof b === 'number' ? normalizeBwInt(b, 0) : null;
}
function getBwBonusNgn() {
  const d = balanceState.data.BW;
  if (!d || d instanceof Error) return null;
  if (typeof d.bonusBalance === 'number') return normalizeBwInt(d.bonusBalance, 0);
  return null;
}
function getSbBalanceNgn(key) {
  const d = balanceState.data[key];
  if (!d || d instanceof Error) return null;
  if (d.data && typeof d.data.avlBal === 'number') return d.data.avlBal / SB_UNITS_PER_NGN;
  const b = findBalance(d);
  return typeof b === 'number' ? b / SB_UNITS_PER_NGN : null;
}
function hasSbBalanceFor(bookKey, stakeNgn) {
  const bal = getSbBalanceNgn(bookKey);
  return typeof bal === 'number' && Number.isFinite(bal) && bal + 1e-6 >= Number(stakeNgn);
}
function classifyHedgeError(err) {
  const msg = String((err && err.message) || err || '');
  const isNoBal = /bizCode=4200|balance is not enough|not enough balance|insufficient balance/i.test(msg);
  const isBusy = /bizCode=(?:19999|19004)|already being processed/i.test(msg);
  if (isNoBal) return { kind: 'no_bal', backoffMs: 30000 };
  if (isBusy) return { kind: 'busy', backoffMs: 12000 };
  return { kind: 'other', backoffMs: 5000 };
}
let BALANCE_GLOBAL_PATH = null;
const MAX_LEDGER = 200, RECENT_BETS_IN_JSON = 50;
const betsLedger = [];
let currentArbContext = null;
const sessionStats = {
  betsPlaced: 0, betsFailed: 0, betsAmbiguous: 0,
  arbsAttempted: 0, arbsCompleted: 0, arbsPartial: 0,
  arbsStoppedOut: 0, arbsLost: 0, totalStakedNgn: 0, realisedSum: 0
};
function recordBet(entry) {
  try {
    const rec = { ts: Date.now(), t: nowStr(), ...entry };
    betsLedger.push(rec);
    if (betsLedger.length > MAX_LEDGER) betsLedger.splice(0, betsLedger.length - MAX_LEDGER);
    if (rec.status === 'placed') {
      sessionStats.betsPlaced++;
      sessionStats.totalStakedNgn += Number(rec.stake || 0);
    } else if (rec.status === 'failed') sessionStats.betsFailed++;
    else if (rec.status === 'ambiguous') sessionStats.betsAmbiguous++;
    else if (rec.status === 'arb_result') {
      sessionStats.arbsAttempted++;
      if (rec.nFilled === 3) {
        sessionStats.arbsCompleted++;
        sessionStats.realisedSum += Number(rec.realised || 0);
      } else if (rec.nFilled >= 1) sessionStats.arbsPartial++;
    } else if (rec.status === 'resolve_result' && rec.nFilled === 3) {
      sessionStats.arbsCompleted++;
      sessionStats.realisedSum += Number(rec.realised || 0);
      if (sessionStats.arbsPartial > 0) sessionStats.arbsPartial--;
    } else if (rec.status === 'stopped_out') {
      sessionStats.arbsStoppedOut++;
      sessionStats.realisedSum += Number(rec.realised || 0);
      if (sessionStats.arbsPartial > 0) sessionStats.arbsPartial--;
    } else if (rec.status === 'lost') {
      sessionStats.arbsLost++;
    }
  } catch (_) {}
}
function buildBetsSnapshot() {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const todayStart = midnight.getTime();
  let todayPlaced = 0, todayStake = 0, todayArbs = 0;
  const todayRealised = [];
  for (const b of betsLedger) {
    if (b.ts < todayStart) continue;
    if (b.status === 'placed') {
      todayPlaced++;
      todayStake += Number(b.stake || 0);
    } else if (b.status === 'arb_result') {
      todayArbs++;
      if (b.nFilled === 3) todayRealised.push(Number(b.realised || 0));
    }
  }
  const avg = todayRealised.length ? todayRealised.reduce((a, x) => a + x, 0) / todayRealised.length : null;
  return {
    total: betsLedger.length,
    todayPlaced,
    todayStake: Number(todayStake.toFixed(2)),
    todayArbs,
    todayAvgRealised: avg === null ? null : Number(avg.toFixed(4)),
    recent: betsLedger.slice(-RECENT_BETS_IN_JSON)
  };
}
function buildPendingSnapshot() {
  return pendingCircles.map(c => ({
    match: `${c.sb.home} vs ${c.sb.away}`,
    kind: c.kind || null,
    sbId: c.sb.id,
    bwId: String(c.bw.id),
    filled: { ...c.filled },
    filledStakes: { ...c.filledStakes },
    missing: c.missing.slice(),
    missingLabels: c.missing.map(l => LEG_LABEL[l]),
    totalOutlay: Number((c.totalOutlay || 0).toFixed(2)),
    openedAt: c.openedAt,
    openedAtStr: new Date(c.openedAt).toTimeString().slice(0, 8),
    ageS: Math.max(0, Math.round((Date.now() - c.openedAt) / 1000)),
    deadlineMs: c.deadlineMs,
    remainingS: Math.max(0, Math.round((c.deadlineMs - Date.now()) / 1000))
  }));
}
let _lastPayloadJson = null;
let _writeInFlight = false;
let _writeQueuedJson = null;
function _flushWrite() {
  if (!_writeQueuedJson) { _writeInFlight = false; return; }
  const data = _writeQueuedJson;
  _writeQueuedJson = null;
  try {
    fs.writeFile(BALANCE_GLOBAL_PATH, data, 'utf8', () => {
      if (_writeQueuedJson) _flushWrite();
      else _writeInFlight = false;
    });
  } catch (_) { _writeInFlight = false; }
}
function computeBalancePath() {
  const seed = `${FB_USER}|${SB_USER}|${BW_USER}|${BW_PASS}`;
  const hash = crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 16);
  return `${os.tmpdir()}/traderprime-balance-${hash}.json`;
}
function buildBalancePayload() {
  let bs = null, ps = null;
  try { bs = buildBetsSnapshot(); } catch (_) { bs = { total: 0, recent: [] }; }
  try { ps = buildPendingSnapshot(); } catch (_) { ps = []; }
  return {
    BW: getBwBalanceNgn(),
    FB: getSbBalanceNgn('FB'),
    SB: getSbBalanceNgn('SB'),
    BW_bonus: getBwBonusNgn(),
    updatedAt: Date.now(),
    updatedAtStr: nowStr(),
    path: BALANCE_GLOBAL_PATH,
    fbUser: FB_USER || null,
    sbUser: SB_USER || null,
    bwUser: BW_USER || null,
    session: {
      mode: LIVE ? 'LIVE' : 'DRY',
      fast: FAST_MODE,
      canary: !NO_CANARY,
      retryOriginal: RETRY_ORIGINAL,
      strictDrift: STRICT_DRIFT,
      totalStakeNgn: TOTAL_STAKE_NGN,
      minReturnPct: MIN_RETURN_PCT,
      maxPlausibleRoi: MAX_PLAUSIBLE_ROI_RT,
      maxSbLegs: MAX_SB_LEGS,
      stopLossPct: MAX_HEDGE_LOSS * 100,
      maxOddsRatio: MAX_ODDS_RATIO_RT,
      betsPlaced: sessionStats.betsPlaced,
      betsFailed: sessionStats.betsFailed,
      betsAmbiguous: sessionStats.betsAmbiguous,
      arbsAttempted: sessionStats.arbsAttempted,
      arbsCompleted: sessionStats.arbsCompleted,
      arbsPartial: sessionStats.arbsPartial,
      arbsStoppedOut: sessionStats.arbsStoppedOut,
      arbsLost: sessionStats.arbsLost,
      totalStakedNgn: Number(sessionStats.totalStakedNgn.toFixed(2)),
      realisedSum: Number(sessionStats.realisedSum.toFixed(4))
    },
    bets: bs,
    pending: ps
  };
}
function _doPersistNow() {
  _persistPending = false;
  try {
    if (!BALANCE_GLOBAL_PATH) BALANCE_GLOBAL_PATH = computeBalancePath();
    const payload = buildBalancePayload();
    const json = JSON.stringify(payload);
    _lastPayloadJson = json;
    _writeQueuedJson = json;
    if (!_writeInFlight) { _writeInFlight = true; _flushWrite(); }
  } catch (_) {}
}
let _persistPending = false;
function persistBalanceGlobal() {
  if (_persistPending) return;
  _persistPending = true;
  setImmediate(_doPersistNow);
}
function persistBalanceGlobalSync() {
  try {
    if (!BALANCE_GLOBAL_PATH) BALANCE_GLOBAL_PATH = computeBalancePath();
    const json = JSON.stringify(buildBalancePayload());
    _lastPayloadJson = json;
    fs.writeFileSync(BALANCE_GLOBAL_PATH, json, 'utf8');
  } catch (_) {
    if (_lastPayloadJson && BALANCE_GLOBAL_PATH) try { fs.writeFileSync(BALANCE_GLOBAL_PATH, _lastPayloadJson, 'utf8'); } catch (_) {}
  }
}
process.on('exit', persistBalanceGlobalSync);
function fmtNgn(x) {
  if (x === null || x === undefined) return '—';
  return x.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function formatBalanceSnapshot() {
  const bwNgn = getBwBalanceNgn(), bwBonus = getBwBonusNgn();
  const fbNgn = getSbBalanceNgn('FB'), sbNgn = getSbBalanceNgn('SB');
  const lines = [];
  if (bwNgn !== null) {
    let s = `  ✓ BW : ${fmtNgn(bwNgn)} NGN cash`;
    if (typeof bwBonus === 'number' && bwBonus > 0) s += `  (+${fmtNgn(bwBonus)} bonus)`;
    lines.push(s);
  } else {
    const e = balanceState.data.BW;
    lines.push(`  ✗ BW : unavailable${e instanceof Error ? ' — ' + e.message : ''}`);
  }
  if (fbNgn !== null) lines.push(`  ✓ FB : ${fmtNgn(fbNgn)} NGN`);
  else {
    const e = balanceState.data.FB;
    lines.push(`  ✗ FB : unavailable${e instanceof Error ? ' — ' + e.message : ''}`);
  }
  if (sbNgn !== null) lines.push(`  ✓ SB : ${fmtNgn(sbNgn)} NGN`);
  else if (balanceState.data.SB) {
    const e = balanceState.data.SB;
    lines.push(`  ✗ SB : unavailable${e instanceof Error ? ' — ' + e.message : ''}`);
  }
  return lines.join('\n');
}
async function refreshBalances(bwApi, fbClient, sbClient, force = false) {
  if (balanceState.refreshing && !force) return;
  if (!force && activeOrders.size > 0) return;
  balanceState.refreshing = true;
  try {
    const tasks = [], names = [];
    if (bwApi.accessToken) {
      tasks.push(bwApi.getBalance());
      names.push('BW');
    } else if (balanceState.data.BW === null) balanceState.data.BW = new Error('not authenticated');
    if (fbClient && fbClient.loggedIn) {
      tasks.push(fbClient.getBalance());
      names.push('FB');
    }
    if (sbClient && sbClient.loggedIn) {
      tasks.push(sbClient.getBalance());
      names.push('SB');
    }
    const results = await Promise.allSettled(tasks);
    results.forEach((r, i) => {
      const n = names[i];
      if (r.status === 'fulfilled') balanceState.data[n] = r.value;
      else if (balanceState.data[n] === null) balanceState.data[n] = r.reason;
    });
    balanceState.done = true;
    balanceState.lastUpdatedAt = Date.now() / 1000;
    persistBalanceGlobal();
  } catch (_) {} finally {
    balanceState.refreshing = false;
  }
}
function debitCachedBalance(bookKey, ngn) {
  if (!(ngn > 0)) return;
  const d = balanceState.data[bookKey];
  if (bookKey === 'BW') {
    if (d && typeof d === 'object' && typeof d.cashBalance === 'number') {
      d.cashBalance = Math.max(0, normalizeBwInt(d.cashBalance, 0) - normalizeBwInt(ngn, 0));
    }
  } else {
    if (d && typeof d === 'object' && d.data && typeof d.data.avlBal === 'number') {
      const u = Math.round(ngn * SB_UNITS_PER_NGN);
      d.data.avlBal = Math.max(0, d.data.avlBal - u);
    }
  }
  persistBalanceGlobal();
}
function startBalanceWorker(bwApi, fbClient, sbClient) {
  (async () => { await refreshBalances(bwApi, fbClient, sbClient, true); })();
  if (fbClient) fbClient.warmTransIdPool(10).catch(() => {});
  if (sbClient) sbClient.warmTransIdPool(10).catch(() => {});
  const t = setInterval(() => {
    refreshBalances(bwApi, fbClient, sbClient).catch(() => {});
    if (activeOrders.size === 0) {
      if (fbClient) fbClient.warmTransIdPool(10).catch(() => {});
      if (sbClient) sbClient.warmTransIdPool(10).catch(() => {});
    }
  }, BALANCE_REFRESH_S * 1000);
  if (typeof t.unref === 'function') t.unref();
}
function planStakes(best, requestedTotal, books, maxTotalOverride = null) {
  const inv = best.map(o => 1.0 / o), s = inv.reduce((a, x) => a + x, 0);
  if (s >= 1) return [null, `not an arb (Σ=${s.toFixed(4)})`, null];
  const minFactor = 1.0 + MIN_RETURN_PCT / 100.0;
  if (s * minFactor >= 1.0) return [null, `raw roi ${(((1.0 - s) / s) * 100.0).toFixed(2)}% < ${MIN_RETURN_PCT.toFixed(1)}%`, null];
  const fracs = inv.map(x => x / s);
  let effectiveTotal = requestedTotal;
  for (let k = 0; k < 3; k++) {
    const f = fracs[k];
    if (!(f > 0)) continue;
    effectiveTotal = Math.max(effectiveTotal, books[k] === 'sb' ? (SB_MIN_UNITS / SB_UNITS_PER_NGN) / f : BW_MIN_NGN / f);
  }
  const scale = effectiveTotal / requestedTotal;
  if (scale > MAX_STAKE_MULT + 1e-9) return [null, `min forces total ${effectiveTotal.toFixed(0)} NGN (×${scale.toFixed(2)} > ${MAX_STAKE_MULT})`, null];
  if (maxTotalOverride !== null && effectiveTotal > maxTotalOverride + 1e-9) return [null, `total ${effectiveTotal.toFixed(2)} NGN > oneoff ${maxTotalOverride.toFixed(2)}`, null];
  const exact = fracs.map(f => effectiveTotal * f);
  const placed = exact.map((x, i) => books[i] === 'sb' ? Math.trunc(x * SB_UNITS_PER_NGN) / SB_UNITS_PER_NGN : normalizeBwInt(x, 0));
  const residual = effectiveTotal - placed.reduce((a, x) => a + x, 0);
  if (residual > 0) {
    let idx = 0;
    for (let k = 1; k < 3; k++) if (best[k] < best[idx]) idx = k;
    if (books[idx] === 'sb') {
      const u = Math.trunc(residual * SB_UNITS_PER_NGN);
      if (u > 0) placed[idx] += u / SB_UNITS_PER_NGN;
    } else {
      const a = normalizeBwInt(residual, 0);
      if (a > 0) placed[idx] = normalizeBwInt(placed[idx] + a, placed[idx]);
    }
  }
  for (let k = 0; k < 3; k++) {
    if (books[k] === 'sb') {
      const u = Math.round(placed[k] * SB_UNITS_PER_NGN);
      if (u < SB_MIN_UNITS) placed[k] = SB_MIN_UNITS / SB_UNITS_PER_NGN;
    } else {
      placed[k] = normalizeBwInt(Math.max(placed[k], BW_MIN_NGN), BW_MIN_NGN);
    }
  }
  for (let iter = 0; iter < 12; iter++) {
    const sumNow = placed[0] + placed[1] + placed[2];
    const payouts = [placed[0] * best[0], placed[1] * best[1], placed[2] * best[2]];
    const minPay = Math.min(...payouts);
    if (minPay >= sumNow * minFactor - 1e-6) break;
    let wi = 0;
    if (payouts[1] < payouts[wi]) wi = 1;
    if (payouts[2] < payouts[wi]) wi = 2;
    const step = books[wi] === 'bw' ? 1 : 0.01;
    const ns = sumNow + step;
    if (maxTotalOverride !== null && ns > maxTotalOverride + 1e-9) break;
    if (ns > requestedTotal * MAX_STAKE_MULT + 1e-9) break;
    placed[wi] = books[wi] === 'bw'
      ? normalizeBwInt(placed[wi] + 1, placed[wi])
      : Math.round((placed[wi] + 0.01) * SB_UNITS_PER_NGN) / SB_UNITS_PER_NGN;
  }
  const finalSum = placed.reduce((a, x) => a + x, 0);
  const finalMinPay = Math.min(placed[0] * best[0], placed[1] * best[1], placed[2] * best[2]);
  const postRoi = finalSum > 0 ? ((finalMinPay - finalSum) / finalSum) * 100.0 : 0;
  if (finalMinPay < finalSum * minFactor - 1e-6) return [null, `post-round roi ${postRoi.toFixed(2)}% < ${MIN_RETURN_PCT.toFixed(1)}%`, null];
  if (maxTotalOverride !== null && finalSum > maxTotalOverride + 1e-9) return [null, `sum ${finalSum.toFixed(2)} > oneoff`, null];
  if (finalSum > effectiveTotal + 10.0) return [null, `sum ${finalSum.toFixed(2)} > planned by >10`, null];
  return [placed, null, { effectiveTotal: finalSum, scale: finalSum / requestedTotal }];
}
function computeMinAcceptablePrice(stakes, idx, minReturnPct) {
  const totalStake = stakes.reduce((a, x) => a + x, 0);
  const minFactor = 1.0 + minReturnPct / 100.0;
  if (!(stakes[idx] > 0) || !(totalStake > 0)) return Infinity;
  return (totalStake * minFactor) / stakes[idx];
}
function quantizeBookStake(book, rawNgn) {
  if (book === 'sb') {
    const minNgn = SB_MIN_UNITS / SB_UNITS_PER_NGN;
    const u = Math.ceil(Math.max(rawNgn, minNgn) * SB_UNITS_PER_NGN);
    return u / SB_UNITS_PER_NGN;
  }
  return normalizeBwInt(Math.max(normalizeBwInt(rawNgn, BW_MIN_NGN), BW_MIN_NGN), BW_MIN_NGN);
}
function preflight(sb, bw) {
  for (const leg of LEGS) {
    if (sb.odds[leg] >= bw.odds[leg]) {
      if (!sb.oids[leg]) return `SB ${LEG_LABEL[leg]} missing outcome id`;
    } else {
      const m = (bw.meta || {})[leg];
      if (!m) return `BW ${LEG_LABEL[leg]} missing meta`;
      for (const f of ['eventId', 'marketId', 'outcomeId', 'eventVersion', 'marketVersion', 'outcomeVersion', 'priceVersion', 'priceNum', 'priceDen']) {
        if (m[f] === null || m[f] === undefined) return `BW ${LEG_LABEL[leg]} missing ${f}`;
      }
    }
  }
  return null;
}
function checkBalanceCoverage(stakes, books) {
  const need = { bw: 0, sb: 0 };
  for (let i = 0; i < 3; i++) need[books[i]] += books[i] === 'bw' ? normalizeBwInt(stakes[i], 0) : stakes[i];
  const bwBal = getBwBalanceNgn();
  const fbBal = getSbBalanceNgn('FB'), sbBal = getSbBalanceNgn('SB');
  const sbAvail = Math.max(fbBal || 0, sbBal || 0) || (fbBal === null && sbBal === null ? null : 0);
  const parts = [], problems = [];
  if (need.bw > 0) {
    const have = bwBal === null ? '?' : fmtNgn(bwBal), ok = bwBal !== null && bwBal >= need.bw;
    parts.push(`BW ${ok ? '✓' : '✗'} ${fmtNgn(need.bw)} / ${have}`);
    if (!ok) problems.push(`BW needs ${fmtNgn(need.bw)} NGN`);
  }
  if (need.sb > 0) {
    const have = sbAvail === null ? '?' : fmtNgn(sbAvail), ok = sbAvail !== null && sbAvail >= need.sb;
    parts.push(`SB ${ok ? '✓' : '✗'} ${fmtNgn(need.sb)} / ${have}`);
    if (!ok) problems.push(`SB needs ${fmtNgn(need.sb)} NGN`);
  }
  return [problems.length === 0, problems.join('; ') || null, parts.join('  |  ')];
}
function executability(sb, bw, best, totalNgn, maxTotalOverride = null) {
  const books = LEGS.map(leg => legBook(sb, bw, leg));
  const [stakes, err] = planStakes(best, totalNgn, books, maxTotalOverride);
  if (err) return [false, err];
  if (sbLegCount(sb, bw) > MAX_SB_LEGS) return [false, `needs ${sbLegCount(sb, bw)} SB legs (max ${MAX_SB_LEGS})`];
  const perr = preflight(sb, bw);
  if (perr) return [false, perr];
  if (!balanceState.done) return [false, 'balances not ready'];
  const [okBal, balErr] = checkBalanceCoverage(stakes, books);
  if (!okBal) return [false, `insufficient balance — ${balErr}`];
  return [true, null];
}
async function revalidateOdds(sbId, bwId, best, sbPrimary, sbFallback, maxDriftPct = MAX_DRIFT_PCT, strictDrift = STRICT_DRIFT) {
  const t0 = Date.now();
  let sbList, bwList;
  try { [sbList, bwList] = await fetchAllFeeds(sbPrimary, sbFallback, bwFeedJar); }
  catch (e) { return { ok: false, reason: `fresh fetch failed: ${e.message}` }; }
  const sb = sbList.find(e => String(e.id) === String(sbId));
  const bw = bwList.find(e => String(e.id) === String(bwId));
  if (!sb || !bw) return { ok: false, reason: 'event not in fresh feed' };
  if (phaseOf(sb) !== phaseOf(bw)) return { ok: false, reason: 'phase changed' };
  const freshOdds = [], warnings = [];
  for (let i = 0; i < 3; i++) {
    const leg = LEGS[i];
    const live = Math.max(sb.odds[leg] || 0, bw.odds[leg] || 0);
    if (live <= 1.0) return { ok: false, reason: `leg ${LEG_LABEL[leg]} missing in fresh feed` };
    freshOdds.push(live);
    const drift = Math.abs(live - best[i]) / best[i] * 100;
    if (drift > maxDriftPct) {
      const msg = `leg ${LEG_LABEL[leg]} drifted ${drift.toFixed(1)}%`;
      if (strictDrift) return { ok: false, reason: msg };
      warnings.push(msg);
    }
  }
  if (warnings.length) {
    console.log(`      ⚠️ soft drift warning (${warnings.join(', ')})`);
  } else if (VERBOSE) {
    console.log(`      ✓ fresh re-check ok (${Date.now() - t0}ms)`);
  }
  return { ok: true, odds: freshOdds, warnings };
}
function computeStopLossHedge(circle, sbNow, bwNow) {
  const filledLegs = Object.keys(circle.filled);
  if (filledLegs.length < 1) return null;
  const P_min = Math.min(...filledLegs.map(l => circle.filledStakes[l] * circle.filled[l]));
  const T_old = circle.totalOutlay;
  if (P_min <= 0) return null;
  const plans = [];
  for (const leg of circle.missing) {
    const sbO = sbNow.odds[leg], bwO = bwNow.odds[leg];
    const candidates = [];
    if (sbO > 1.0 && sbNow.oids && sbNow.oids[leg]) candidates.push({ book: 'sb', odds: sbO });
    if (bwO > 1.0 && bwNow.meta && bwNow.meta[leg]) {
      const meta = bwNow.meta[leg];
      let ok = true;
      for (const f of ['eventId', 'marketId', 'outcomeId', 'eventVersion', 'marketVersion', 'outcomeVersion', 'priceVersion', 'priceNum', 'priceDen']) {
        if (meta[f] === null || meta[f] === undefined) { ok = false; break; }
      }
      if (ok) candidates.push({ book: 'bw', odds: bwO });
    }
    if (!candidates.length) continue;
    candidates.sort((a, b) => b.odds - a.odds);
    const best = candidates[0];
    const stake = quantizeBookStake(best.book, P_min / best.odds);
    const newTotal = T_old + stake;
    const newMinPayout = Math.min(P_min, stake * best.odds);
    const loss = newTotal - newMinPayout;
    const lossPct = T_old > 0 ? (loss / T_old) * 100 : 100;
    plans.push({ leg, book: best.book, odds: best.odds, stake, newTotal, newMinPayout, loss, lossPct });
  }
  if (!plans.length) return null;
  plans.sort((a, b) => a.loss - b.loss);
  return plans[0];
}
const BOLD = '\x1b[1m', DIM = '\x1b[2m', GREEN = '\x1b[92m', YELLOW = '\x1b[93m', CYAN = '\x1b[96m', RESET = '\x1b[0m', RED = '\x1b[91m';
function fOdds(o) { return o ? o.toFixed(2).padStart(5) : '   - '; }
function fmtOdds(od) { return LEGS.map(k => fOdds(od[k])).join(' '); }
function showMatch(sb, bw, kind) {
  const variants = {
    id: ['🔗', GREEN, 'ID MATCH'],
    exact: ['★★★', GREEN, 'EXACT'],
    club: ['★★ ', YELLOW, 'CLUBS ONLY'],
    reversed: ['⟳  ', CYAN, 'REVERSED']
  };
  const [star, color, name] = variants[kind] || variants.club;
  console.log(`\n  ${BOLD}${color}${star}${RESET} ${BOLD}${sb.home}  vs  ${sb.away}${RESET}  ${DIM}[${name}]${RESET}`);
  console.log(`      ${DIM}SB-family${RESET} ${String(sb.id).padEnd(24)} ${fmtOdds(sb.odds)}`);
  console.log(`      ${DIM}Betway   ${RESET} ${String(bw.id).padEnd(24)} ${fmtOdds(bw.odds)}`);
  if (!hasAllLegs(sb.odds) || !hasAllLegs(bw.odds)) return;
  const best = LEGS.map(k => Math.max(sb.odds[k], bw.odds[k]));
  const inv = best.reduce((a, o) => a + 1 / o, 0);
  if (inv < 1) {
    const src = LEGS.map(k => sb.odds[k] >= bw.odds[k] ? 'SB' : 'BW');
    const roi = (((1 - inv) / inv) * 100);
    const warn = roi > MAX_PLAUSIBLE_ROI_RT ? ` ${RED}⚠ IMPLAUSIBLE (>${MAX_PLAUSIBLE_ROI_RT}%)${RESET}` : '';
    console.log(`      ${GREEN}💰 ARB  1@${best[0].toFixed(2)}(${src[0]}) X@${best[1].toFixed(2)}(${src[1]}) 2@${best[2].toFixed(2)}(${src[2]})  margin +${((1 - inv) * 100).toFixed(2)}%  roi +${roi.toFixed(2)}%${RESET}${warn}`);
  }
}
function arbSummary(nFilled, realised) {
  const bw = getBwBalanceNgn();
  const fb = getSbBalanceNgn('FB'), sb = getSbBalanceNgn('SB');
  const pct = realised >= 0 ? '+' : '';
  const sbText = fb !== null ? `FB ${fmtNgn(fb)} NGN` : `SB ${fmtNgn(sb)} NGN`;
  return `      ▸ summary  ${nFilled}/3 filled  ${pct}${realised.toFixed(2)}%  |  BW ${fmtNgn(bw)} NGN  ${sbText}`;
}
async function placeSbLegCanary(sb, leg, price, stakeNgn, primary, fallback, deadlineMs) {
  const pairs = [
    { client: primary, bookKey: 'FB' },
    { client: fallback, bookKey: 'SB' }
  ].filter(x => x.client && x.client.loggedIn);
  let lastErr = null;
  let sawBusy = false;
  for (const { client, bookKey } of pairs) {
    if (balanceState.done && !hasSbBalanceFor(bookKey, stakeNgn)) {
      if (VERBOSE) {
        const have = getSbBalanceNgn(bookKey);
        console.log(`      ⏭ ${client.label} ${LEG_LABEL[leg]} skipped — bal ${fmtNgn(have)} < ${Number(stakeNgn).toFixed(2)} NGN`);
      }
      continue;
    }
    try {
      const pick = {
        matchId: sb.id,
        selectionId: `${sb.uof_prefix || 'uof:3'}/${sb.sport_id || 'sr:sport:137'}/${sb.market_id || '1'}/${sb.oids[leg]}`,
        odds: Number(price).toFixed(2),
        probability: formatSbProbability((sb.probs || {})[leg], price)
      };
      const stakeUnits = Math.round(stakeNgn) * SB_UNITS_PER_NGN;
      const payload = client.buildOrderPayload(pick, stakeUnits);
      const remMs = Math.max(300, deadlineMs - Date.now());
      if (FAST_MODE) {
        const { fastResp } = await client.sendOrderPayloadFast(payload, Math.min(6000, remMs));
        return {
          ok: true, client, fastResp,
          assumedOdds: Number(price), assumedStake: Number(stakeNgn),
          bookKey
        };
      }
      const body = await client.sendOrderPayload(payload, Math.min(6000, remMs));
      const fOdds = parseFloat(body._filled_odds ?? price);
      const fStake = Number(body._filled_stake_ngn ?? stakeNgn);
      return {
        ok: true, client, body,
        odds: Number.isFinite(fOdds) ? fOdds : Number(price),
        stake: Number.isFinite(fStake) ? fStake : Number(stakeNgn),
        bookKey
      };
    } catch (e) {
      lastErr = e;
      const cls = classifyHedgeError(e);
      if (cls.kind === 'busy') sawBusy = true;
      console.log(`      ✗ ${client.label} ${LEG_LABEL[leg]} → ${e.message}`);
      if (e && e.ambiguous) {
        return { ok: false, ambiguous: true, error: e, errKind: cls.kind };
      }
      if (cls.kind === 'busy') break;
    }
  }
  return {
    ok: false,
    error: lastErr,
    errKind: sawBusy ? 'busy' : (lastErr ? classifyHedgeError(lastErr).kind : 'no_bal')
  };
}
async function resolvePendingCircles(sbList, bwList, fbClient, sbClient, bwApi) {
  if (!pendingCircles.length) return;
  const sbMap = new Map(sbList.map(e => [String(e.id), e]));
  const bwMap = new Map(bwList.map(e => [String(e.id), e]));
  const nowMs = Date.now();
  for (let idx = pendingCircles.length - 1; idx >= 0; idx--) {
    const circle = pendingCircles[idx];
    const ageMs = nowMs - circle.openedAt;
    const sbNow = sbMap.get(String(circle.sb.id));
    const bwNow = bwMap.get(String(circle.bw.id));
    if (ageMs > MAX_PENDING_MS || !sbNow || !bwNow || phaseOf(sbNow) === 'stale' || phaseOf(bwNow) === 'stale') {
      const reason = ageMs > MAX_PENDING_MS ? 'expired MAX_PENDING_MS' : 'event closed/stale';
      console.log(`      💀 pending circle dropped (${reason}): ${circle.sb.home} vs ${circle.sb.away}`);
      recordBet({
        status: 'lost',
        match: `${circle.sb.home} vs ${circle.sb.away}`,
        totalOutlay: circle.totalOutlay,
        filled: { ...circle.filled },
        missing: circle.missing.slice(),
        reason
      });
      pendingCircles.splice(idx, 1);
      persistBalanceGlobal();
      continue;
    }
    if (circle.nextHedgeAt && nowMs < circle.nextHedgeAt) continue;
    const alignedBw = (sbNow.hc === bwNow.ac && sbNow.ac === bwNow.hc) ? flipBw(bwNow) : bwNow;
    const slPlan = computeStopLossHedge(circle, sbNow, alignedBw);
    if (!slPlan || !(slPlan.loss <= 0 || slPlan.lossPct / 100 <= MAX_HEDGE_LOSS)) continue;
    if (slPlan.book === 'bw') {
      const bwBal = getBwBalanceNgn();
      if (balanceState.done && (bwBal === null || bwBal < normalizeBwInt(slPlan.stake, BW_MIN_NGN))) {
        const sig = `bw-bal:${normalizeBwInt(slPlan.stake, BW_MIN_NGN)}:${bwBal}`;
        if (circle._lastSkipSig !== sig) {
          circle._lastSkipSig = sig;
          console.log(`      ⏭ hedge waiting on BW balance (need ${slPlan.stake.toFixed(2)}, have ${fmtNgn(bwBal)} NGN)`);
        }
        circle.nextHedgeAt = nowMs + 15000;
        continue;
      }
    } else {
      const fbOk = fbClient && fbClient.loggedIn && hasSbBalanceFor('FB', slPlan.stake);
      const sbOk = sbClient && sbClient.loggedIn && hasSbBalanceFor('SB', slPlan.stake);
      if (balanceState.done && !fbOk && !sbOk) {
        const fbBal = getSbBalanceNgn('FB'), sbBal = getSbBalanceNgn('SB');
        const sig = `sb-bal:${slPlan.stake.toFixed(2)}:${fbBal}:${sbBal}`;
        if (circle._lastSkipSig !== sig) {
          circle._lastSkipSig = sig;
          console.log(`      ⏭ hedge waiting on SB/FB balance (need ${slPlan.stake.toFixed(2)}, FB ${fmtNgn(fbBal)} / SB ${fmtNgn(sbBal)} NGN)`);
        }
        circle.nextHedgeAt = nowMs + 15000;
        continue;
      }
    }
    circle._lastSkipSig = null;
    const tag = slPlan.loss <= 0 ? 'PROFIT RECOVERY' : 'STOP-LOSS';
    console.log(`      🔄 [${tag}] ${circle.sb.home} vs ${circle.sb.away} → ${LEG_LABEL[slPlan.leg]} on ${slPlan.book.toUpperCase()} @ ${slPlan.odds.toFixed(2)} for ${slPlan.stake.toFixed(2)} NGN`);
    const deadlineMs = Date.now() + 5000;
    let ok = false;
    let failKind = 'other';
    try {
      if (slPlan.book === 'sb') {
        const r = await placeSbLegCanary(sbNow, slPlan.leg, slPlan.odds, slPlan.stake, fbClient, sbClient, deadlineMs);
        if (r.ok) {
          const fOdds = r.odds ?? r.assumedOdds;
          const fStake = r.stake ?? r.assumedStake;
          circle.filled[slPlan.leg] = fOdds;
          circle.filledStakes[slPlan.leg] = fStake;
          circle.totalOutlay += fStake;
          circle.missing = circle.missing.filter(l => l !== slPlan.leg);
          circle.nextHedgeAt = 0;
          debitCachedBalance(r.bookKey, fStake);
          ok = true;
        } else {
          failKind = r.errKind || 'other';
        }
      } else {
        const meta = { ...bwNow.meta[slPlan.leg], _filled_price: slPlan.odds };
        const resp = await bwOrderSem.run(() => bwApi.placeBet(meta, slPlan.stake, { deadlineMs }));
        const fOdds = parseFloat(resp._filled_odds ?? slPlan.odds);
        const fStake = normalizeBwInt(resp._filled_stake_ngn ?? slPlan.stake, slPlan.stake);
        circle.filled[slPlan.leg] = fOdds;
        circle.filledStakes[slPlan.leg] = fStake;
        circle.totalOutlay += fStake;
        circle.missing = circle.missing.filter(l => l !== slPlan.leg);
        circle.nextHedgeAt = 0;
        debitCachedBalance('BW', fStake);
        ok = true;
      }
    } catch (e) {
      const cls = classifyHedgeError(e);
      failKind = cls.kind;
      console.log(`        ✗ hedge failed: ${e.message}`);
    }
    if (!ok) {
      const backoffMs = failKind === 'no_bal' ? 30000 : failKind === 'busy' ? 12000 : 5000;
      circle.nextHedgeAt = Date.now() + backoffMs;
      if (failKind === 'no_bal') {
        refreshBalances(bwApi, fbClient, sbClient, true).catch(() => {});
      }
      continue;
    }
    if (circle.missing.length === 0) {
      const finalTotal = circle.totalOutlay;
      const finalMin = Math.min(...LEGS.map(l => circle.filledStakes[l] * circle.filled[l]));
      const finalRealised = finalTotal > 0 ? ((finalMin - finalTotal) / finalTotal) * 100 : 0;
      const status = finalRealised >= 0 ? 'resolve_result' : 'stopped_out';
      recordBet({
        status, nFilled: 3, realised: finalRealised, totalOutlay: finalTotal,
        loss: Math.max(0, finalTotal - finalMin),
        filled: { ...circle.filled }, filledStakes: { ...circle.filledStakes },
        match: `${circle.sb.home} vs ${circle.sb.away}`
      });
      console.log(arbSummary(3, finalRealised));
      pendingCircles.splice(idx, 1);
      persistBalanceGlobal();
    }
  }
}
async function executeArbPrime(sb, bw, best, totalNgn, fbClient, sbClient, bwApi, maxTotalOverride = null, kind = null, mainLoopFetchAt = 0) {
  const execStart = Date.now();
  const invSum = best.reduce((a, o) => a + 1.0 / o, 0);
  const skipped = () => ({ nFilled: 0, realised: 0, filled: {}, filledStakes: {}, actualTotalStake: 0 });
  if (invSum >= 1) { console.log(`      ⏭ skip — Σ=${invSum.toFixed(4)}`); return skipped(); }
  const roi = ((1.0 - invSum) / invSum) * 100.0;
  if (roi <= MIN_RETURN_PCT) { console.log(`      ⏭ skip — roi ${roi.toFixed(2)}% ≤ ${MIN_RETURN_PCT.toFixed(1)}%`); return skipped(); }
  if (roi > MAX_PLAUSIBLE_ROI_RT) { console.log(`      ⛔ reject implausible roi ${roi.toFixed(2)}%`); return skipped(); }
  const books = LEGS.map(leg => legBook(sb, bw, leg));
  if (sbLegCount(sb, bw) > MAX_SB_LEGS) { console.log(`      ⏭ skip — needs ${sbLegCount(sb, bw)} SB legs`); return skipped(); }
  let [stakes, err, planMeta] = planStakes(best, totalNgn, books, maxTotalOverride);
  if (err) { console.log(`      ⏭ skip — ${err}`); return skipped(); }
  const perr = preflight(sb, bw);
  if (perr) { console.log(`      ⏭ skip — ${perr}`); return skipped(); }
  if (!balanceState.done) { console.log('      ⏭ skip — balances not ready'); return skipped(); }
  let effectiveBest = best;
  let effectiveInvSum = invSum;
  let effectiveRoi = roi;
  const dataAge = mainLoopFetchAt > 0 ? Date.now() - mainLoopFetchAt : Infinity;
  const dataIsFresh = mainLoopFetchAt > 0 && dataAge < FRESH_RECHECK_RT;
  if (!FAST_MODE && !dataIsFresh) {
    console.log(`      🔍 fresh re-check (${FRESH_RECHECK_RT}ms tolerance, drift=${STRICT_DRIFT ? 'strict' : 'soft'})`);
    refreshBalances(bwApi, fbClient, sbClient, true).catch(() => {});
    const fresh = await revalidateOdds(sb.id, bw.id, best, fbClient, sbClient, MAX_DRIFT_PCT, STRICT_DRIFT);
    if (!fresh.ok) { console.log(`      ⛔ recheck failed: ${fresh.reason}`); return skipped(); }
    const freshInv = fresh.odds.reduce((a, o) => a + 1.0 / o, 0);
    if (freshInv >= 1.0) {
      console.log(`      ⛔ FRESH RECHECK FAILED — invSum=${freshInv.toFixed(4)} ≥ 1.0 after revalidation`);
      return skipped();
    }
    const freshRoi = ((1.0 - freshInv) / freshInv) * 100.0;
    if (freshRoi < MIN_RETURN_PCT) {
      console.log(`      ⛔ FRESH RECHECK FAILED — roi ${freshRoi.toFixed(2)}% < min ${MIN_RETURN_PCT.toFixed(1)}%`);
      return skipped();
    }
    if (freshRoi > MAX_PLAUSIBLE_ROI_RT) {
      console.log(`      ⛔ FRESH RECHECK FAILED — roi ${freshRoi.toFixed(2)}% > max ${MAX_PLAUSIBLE_ROI_RT.toFixed(1)}%`);
      return skipped();
    }
    const [replannedStakes, replanErr, replannedMeta] = planStakes(fresh.odds, totalNgn, books, maxTotalOverride);
    if (replanErr) {
      console.log(`      ⛔ FRESH RECHECK FAILED — ${replanErr}`);
      return skipped();
    }
    stakes = replannedStakes;
    planMeta = replannedMeta;
    effectiveBest = fresh.odds;
    effectiveInvSum = freshInv;
    effectiveRoi = freshRoi;
    console.log(`      ✓ fresh recheck passed — invSum=${freshInv.toFixed(4)} roi=${freshRoi.toFixed(2)}%`);
  } else if (!FAST_MODE && dataIsFresh) {
    console.log(`      ⚡ main-loop data fresh (${dataAge}ms) — skip revalidate`);
  }
  const [okBal, balErr, balSummary] = checkBalanceCoverage(stakes, books);
  if (!okBal) { console.log(`      ⏭ skip — insufficient: ${balErr}`); return skipped(); }
  console.log(`      💳 gate: ${balSummary}`);
  currentArbContext = { phase: 'arb', match: `${sb.home} vs ${sb.away}`, sbId: sb.id, bwId: String(bw.id), kind };
  const effectiveTotal = planMeta.effectiveTotal;
  const totalStake = stakes.reduce((a, x) => a + x, 0);
  const margin = (1.0 - effectiveInvSum) * 100.0;
  const scaleNote = effectiveTotal > totalNgn + 0.01 ? `  ↑ ×${planMeta.scale.toFixed(2)} to ${effectiveTotal.toFixed(0)} NGN` : '';
  console.log(`      ▶ executing ${totalStake.toFixed(2)} NGN${scaleNote}  margin +${margin.toFixed(2)}%  roi +${effectiveRoi.toFixed(2)}%`);
  for (let i = 0; i < 3; i++) {
    console.log(`          ${LEG_LABEL[LEGS[i]]}  ${books[i].toUpperCase().padEnd(3)} @ ${effectiveBest[i].toFixed(2).padStart(5)}   ${stakes[i].toFixed(2).padStart(10)} NGN`);
  }
  const sbLegs = [0, 1, 2].filter(i => books[i] === 'sb');
  const bwLegs = [0, 1, 2].filter(i => books[i] === 'bw');
  const bwMinPrices = {};
  for (const i of bwLegs) {
    bwMinPrices[LEGS[i]] = computeMinAcceptablePrice(stakes, i, MIN_RETURN_PCT);
  }
  const filled = {}, filledStakes = {};
  const deadlineMs = Date.now() + ARB_DEADLINE_MS;
  const parsePromises = [];
  let canaryPlaced = false;
  if (!NO_CANARY && sbLegs.length > 0) {
    const canaryIdx = sbLegs[0];
    const canaryLeg = LEGS[canaryIdx];
    const r = await placeSbLegCanary(sb, canaryLeg, effectiveBest[canaryIdx], stakes[canaryIdx], fbClient, sbClient, deadlineMs);
    if (!r.ok) {
      console.log(`      🐤 CANARY FAILED on ${LEG_LABEL[canaryLeg]} — aborting before any BW exposure`);
      const nFilled = Object.keys(filled).length;
      if (nFilled > 0) {
        pendingCircles.push({
          sb, bw, kind,
          filled: { ...filled }, filledStakes: { ...filledStakes },
          missing: LEGS.filter(l => !(l in filled)),
          totalOutlay: Object.values(filledStakes).reduce((a, x) => a + x, 0),
          openedAt: Date.now(), deadlineMs: Date.now() + MAX_PENDING_MS
        });
      }
      persistBalanceGlobal();
      return { nFilled, realised: 0, filled: { ...filled }, filledStakes: { ...filledStakes }, aborted: true };
    }
    filled[canaryLeg] = r.odds ?? r.assumedOdds;
    filledStakes[canaryLeg] = r.stake ?? r.assumedStake;
    if (r.fastResp) {
      parsePromises.push(r.client.parseFastResponse(r.fastResp, r.assumedOdds, r.assumedStake).then(real => {
        filled[canaryLeg] = real.filledOdds;
        filledStakes[canaryLeg] = real.filledStake;
      }).catch(() => {}));
    }
    debitCachedBalance(r.bookKey, filledStakes[canaryLeg]);
    console.log(`        ✓ ${r.client.label} ${LEG_LABEL[canaryLeg]} @ ${(r.odds ?? r.assumedOdds).toFixed(2)}  ${(r.stake ?? r.assumedStake).toFixed(2)} NGN`);
    console.log(`      🐤 canary OK — firing parallel remainder (SB+${Math.max(0, sbLegs.length - 1)} BW+${bwLegs.length})`);
    canaryPlaced = true;
  }
  const remainingSbIdx = canaryPlaced ? sbLegs.slice(1) : sbLegs;
  const sbPromises = remainingSbIdx.map(async i => {
    const leg = LEGS[i];
    const r = await placeSbLegCanary(sb, leg, effectiveBest[i], stakes[i], fbClient, sbClient, deadlineMs);
    if (!r.ok) {
      console.log(`        ✗ SB ${LEG_LABEL[leg]} failed`);
      return;
    }
    filled[leg] = r.odds ?? r.assumedOdds;
    filledStakes[leg] = r.stake ?? r.assumedStake;
    if (r.fastResp) {
      parsePromises.push(r.client.parseFastResponse(r.fastResp, r.assumedOdds, r.assumedStake).then(real => {
        filled[leg] = real.filledOdds;
        filledStakes[leg] = real.filledStake;
      }).catch(() => {}));
    }
    debitCachedBalance(r.bookKey, filledStakes[leg]);
    console.log(`        ✓ ${r.client.label} ${LEG_LABEL[leg]} @ ${(r.odds ?? r.assumedOdds).toFixed(2)}  ${(r.stake ?? r.assumedStake).toFixed(2)} NGN`);
  });
  const bwPromises = bwLegs.map(async i => {
    const leg = LEGS[i];
    const price = effectiveBest[i];
    const stake = normalizeBwInt(stakes[i], BW_MIN_NGN);
    const oKey = orderKey('bw', String(bw.id), leg);
    if (isDuplicateOrder(oKey)) { console.log(`        ⏭ BW ${LEG_LABEL[leg]} duplicate-guard`); return; }
    activeOrders.add(oKey);
    try {
      const meta = { ...bw.meta[leg], _filled_price: price };
      const resp = await bwOrderSem.run(() => bwApi.placeBet(meta, stake, { deadlineMs, minAcceptablePrice: bwMinPrices[leg] }));
      const fOdds = parseFloat(resp._filled_odds ?? price);
      const fStake = normalizeBwInt(resp._filled_stake_ngn ?? stake, stake);
      filled[leg] = fOdds;
      filledStakes[leg] = fStake;
      completedOrders.set(oKey, Date.now());
      recordBet({
        status: 'placed', book: 'bw', leg, legLabel: LEG_LABEL[leg],
        eventId: bw.id,
        marketId: (bw.meta && bw.meta[leg] ? bw.meta[leg].marketId : undefined),
        outcomeId: (bw.meta && bw.meta[leg] ? bw.meta[leg].outcomeId : undefined),
        odds: fOdds, plannedOdds: price, stake: fStake, plannedStake: stake,
        context: currentArbContext
      });
      debitCachedBalance('BW', fStake);
      console.log(`        ✓ BW ${LEG_LABEL[leg]} @ ${fOdds.toFixed(2)}  ${fStake.toFixed(2)} NGN`);
    } catch (e) {
      recordBet({
        status: e && e.ambiguous ? 'ambiguous' : 'failed',
        book: 'bw', leg, legLabel: LEG_LABEL[leg],
        eventId: String(bw.id), plannedOdds: price, plannedStake: stake,
        error: e && e.message ? e.message : String(e), context: currentArbContext
      });
      console.log(`        ✗ BW ${LEG_LABEL[leg]} FAILED — ${e.message}`);
      throw e;
    } finally {
      activeOrders.delete(oKey);
    }
  });
  const [sbResults, bwResults] = await Promise.all([
    Promise.allSettled(sbPromises),
    Promise.allSettled(bwPromises)
  ]);
  await Promise.all(parsePromises);
  const bwFailed = bwResults.filter(r => r.status === 'rejected');
  const allFilled = LEGS.every(l => l in filled && l in filledStakes);
  const execMs = Date.now() - execStart;
  if (bwFailed.length === 0 && allFilled) {
    const actualTotal = Object.values(filledStakes).reduce((a, x) => a + x, 0);
    const minReturn = Math.min(...LEGS.map(l => filledStakes[l] * filled[l]));
    const realised = actualTotal > 0 ? ((minReturn - actualTotal) / actualTotal) * 100 : 0;
    console.log(`      ✓ 3/3 filled  realised ${realised >= 0 ? '+' : ''}${realised.toFixed(2)}%  (${execMs}ms)`);
    console.log(arbSummary(3, realised));
    recordBet({
      status: 'arb_result', nFilled: 3, realised, totalOutlay: actualTotal,
      filled: { ...filled }, filledStakes: { ...filledStakes }, context: currentArbContext
    });
    refreshBalances(bwApi, fbClient, sbClient, true).catch(() => {});
    persistBalanceGlobal();
    return { nFilled: 3, realised, filled: { ...filled }, filledStakes: { ...filledStakes }, actualTotalStake: actualTotal };
  }
  for (const f of bwFailed) console.log(`        ✗ ${f.reason && f.reason.message ? f.reason.message : String(f.reason)}`);
  const filledKeys = Object.keys(filled);
  const actualTotal = Object.values(filledStakes).reduce((a, x) => a + x, 0);
  const missing = LEGS.filter(l => !(l in filled));
  console.log(`      ⚠️  ${filledKeys.length}/3 filled, missing ${JSON.stringify(missing.map(l => LEG_LABEL[l]))}  (${execMs}ms)`);
  console.log(arbSummary(filledKeys.length, 0));
  recordBet({
    status: 'arb_result', nFilled: filledKeys.length, realised: 0, totalOutlay: actualTotal,
    filled: { ...filled }, filledStakes: { ...filledStakes }, context: currentArbContext
  });
  if (filledKeys.length > 0 && missing.length > 0) {
    pendingCircles.push({
      sb, bw, kind,
      filled: { ...filled }, filledStakes: { ...filledStakes },
      missing: missing.slice(),
      totalOutlay: actualTotal,
      openedAt: Date.now(), deadlineMs: Date.now() + MAX_PENDING_MS
    });
    console.log(`      📌 queued pending circle (${missing.map(l => LEG_LABEL[l]).join(',')} missing)`);
  }
  refreshBalances(bwApi, fbClient, sbClient, true).catch(() => {});
  persistBalanceGlobal();
  return { nFilled: filledKeys.length, realised: 0, filled: { ...filled }, filledStakes: { ...filledStakes }, actualTotalStake: actualTotal };
}
async function loginWithRetry(label, fn, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fn();
      console.log(`[${nowStr()}] ${label} login ok`);
      return true;
    } catch (e) {
      console.error(`[${nowStr()}] ${label} login attempt ${attempt}/${maxAttempts} failed: ${e.message}`);
      if (attempt < maxAttempts) await sleep(LOGIN_RETRY_DELAY_MS * attempt);
    }
  }
  return false;
}
async function warmConnections() {
  const urls = [
    `${SB_BOOKS.football.apiBase}/base/cipher`,
    `${SB_BOOKS.sportybet.apiBase}/base/cipher`,
    `${SB_BOOKS.football.apiBase}/pocket/v1/finAccs/finAcc/userBal/NGN`,
    `${SB_BOOKS.sportybet.apiBase}/pocket/v1/finAccs/finAcc/userBal/NGN`,
    `${SB_BOOKS.football.apiBase}/factsCenter/configurableLiveOrPrematchEvents`,
    `${SB_BOOKS.sportybet.apiBase}/factsCenter/configurableLiveOrPrematchEvents`,
    BW_STRIKE_URL, BW_BALANCE_URL, BW_AUTH_URL, BW_LIVE, BW_UP
  ];
  await Promise.allSettled(urls.map(u => fetchT(u, { method: 'HEAD' }, 3000).catch(() => {})));
}
async function main() {
  const args = parseCliArgs(process.argv);
  LIVE = args.live;
  FAST_MODE = args.fast;
  NO_CANARY = args.noCanary;
  RETRY_ORIGINAL = args.retryOriginal;
  STRICT_DRIFT = args.strictDrift;
  VERBOSE = args.comments;
  TOTAL_STAKE_NGN = args.stake;
  MAX_STAKE_MULT = args.maxStakeScale;
  MIN_RETURN_PCT = args.minReturn;
  MAX_BETS = args.maxBets;
  COOLDOWN_S = args.cooldown;
  BW_COUNTRY = args.bwCountry;
  FB_COOKIE_OVERRIDE = args.fbCookie;
  SB_COOKIE_OVERRIDE = args.sbCookie;
  BW_COOKIE_OVERRIDE = args.bwCookie;
  ONEOFF_MAX_STAKE = args.oneoff;
  MAX_SB_LEGS = args.maxSbLegs;
  MAX_PLAUSIBLE_ROI_RT = args.maxRoi;
  MAX_ODDS_RATIO_RT = args.maxRatio;
  MAX_HEDGE_LOSS = Math.max(0, args.stopLossPct) / 100.0;
  FRESH_RECHECK_RT = args.recheckMs;
  FB_USER = args.fbUser || FB_USER;
  SB_USER = args.sbUser || SB_USER;
  BW_USER = args.bwUser || BW_USER;
  FB_PASS = args.passFB || args.password || FB_PASS;
  SB_PASS = args.passSB || args.password || SB_PASS;
  BW_PASS = args.passBW || args.password || BW_PASS;
  if (BW_COOKIE_OVERRIDE) {
    bwFeedJar.clear();
    bwFeedJar.loadString(BW_COOKIE_OVERRIDE);
  }
  const fbClient = new SportyClient(SB_BOOKS.football, FB_COOKIE_OVERRIDE || '');
  const sbClient = new SportyClient(SB_BOOKS.sportybet, SB_COOKIE_OVERRIDE || '');
  const bwApi = new BetwayAPI(BW_USER, BW_PASS, BW_COUNTRY, BW_COOKIE_OVERRIDE || '');
  BALANCE_GLOBAL_PATH = computeBalancePath();
  console.log(
    `[${nowStr()}] traderprime | mode=${LIVE ? 'LIVE' : 'DRY'} fast=${FAST_MODE} canary=${!NO_CANARY} ` +
    `retryOriginal=${RETRY_ORIGINAL} strictDrift=${STRICT_DRIFT} stake=${TOTAL_STAKE_NGN} minRet=${MIN_RETURN_PCT}% maxScale=${MAX_STAKE_MULT} ` +
    `maxBets=${MAX_BETS} cooldown=${COOLDOWN_S}s maxSbLegs=${MAX_SB_LEGS}` +
    (ONEOFF_MAX_STAKE !== null ? ` oneoff=${ONEOFF_MAX_STAKE}` : '')
  );
  console.log(`[${nowStr()}] telemetry=${BALANCE_GLOBAL_PATH}`);
  if (FB_USER && FB_PASS) await loginWithRetry('FB', () => sbLane.run(() => fbClient.login(FB_USER, FB_PASS)));
  if (SB_USER && SB_PASS) await loginWithRetry('SB', () => sbLane.run(() => sbClient.login(SB_USER, SB_PASS)));
  if (BW_USER && BW_PASS) {
    await loginWithRetry('BW', async () => {
      await bwApi.login();
      bwApi.warmup().catch(() => {});
    });
  } else {
    console.error(`[${nowStr()}] no BW credentials`);
  }
  if (!fbClient.loggedIn && !sbClient.loggedIn) {
    console.error(`[${nowStr()}] no SB-family book logged in — cannot guarantee safe dispatch`);
    process.exit(1);
  }
  startBalanceWorker(bwApi, fbClient, sbClient);
  warmConnections().catch(() => {});
  const tWait = Date.now();
  while (!balanceState.done && Date.now() - tWait < 15000) await sleep(200);
  console.log(`[${nowStr()}] balances:`);
  console.log(formatBalanceSnapshot());
  let fullArbs = 0;
  let lastArbAt = 0;
  let lastFeedLog = 0;
  while (fullArbs < MAX_BETS) {
    if (fbClient.loggedIn) fbClient.warmTransIdPool(20).catch(() => {});
    if (sbClient.loggedIn) sbClient.warmTransIdPool(20).catch(() => {});
    let sbEvents, bwEvents, mainLoopFetchAt = 0;
    try {
      [sbEvents, bwEvents] = await fetchAllFeeds(fbClient, sbClient, bwFeedJar);
      mainLoopFetchAt = Date.now();
    } catch (e) {
      console.error(`[${nowStr()}] feed error: ${e.message}`);
      await sleep(1000);
      continue;
    }
    if (LIVE && pendingCircles.length > 0) {
      await resolvePendingCircles(sbEvents, bwEvents, fbClient, sbClient, bwApi);
    }
    const arbs = findArbs(sbEvents, bwEvents);
    const now = Date.now() / 1000;
    if (arbs.length > 0) {
      console.log(`[${nowStr()}] feeds: SB=${sbEvents.length} BW=${bwEvents.length}  arbs=${arbs.length}  pending=${pendingCircles.length}`);
      lastFeedLog = now;
    } else if (now - lastFeedLog >= 30) {
      console.log(`[${nowStr()}] feeds: SB=${sbEvents.length} BW=${bwEvents.length}  no arbs  pending=${pendingCircles.length}`);
      lastFeedLog = now;
    }
    if (!arbs.length) {
      await sleep(FAST_MODE ? 100 : 300);
      continue;
    }
    let processed = false;
    for (const [sb, bw, kind, best] of arbs) {
      if (fullArbs >= MAX_BETS) break;
      const elapsed = Date.now() / 1000 - lastArbAt;
      if (lastArbAt > 0 && elapsed < COOLDOWN_S) {
        const waitS = Math.min(COOLDOWN_S - elapsed, 5);
        if (waitS > 0.05) await sleep(waitS * 1000);
        continue;
      }
      showMatch(sb, bw, kind);
      if (!LIVE) continue;
      const [ok, why] = executability(sb, bw, best, TOTAL_STAKE_NGN, ONEOFF_MAX_STAKE);
      if (!ok) {
        console.log(`      ⏭ ${why}`);
        continue;
      }
      const res = await executeArbPrime(sb, bw, best, TOTAL_STAKE_NGN, fbClient, sbClient, bwApi, ONEOFF_MAX_STAKE, kind, mainLoopFetchAt);
      lastArbAt = Date.now() / 1000;
      processed = true;
      if (res.nFilled === 3) fullArbs += 1;
      if (ONEOFF_MAX_STAKE !== null && res.nFilled > 0) {
        console.log(`[${nowStr()}] oneoff complete — ${res.nFilled}/3 legs, terminating`);
        console.log(formatBalanceSnapshot());
        persistBalanceGlobalSync();
        process.exit(0);
      }
    }
    if (!processed) await sleep(FAST_MODE ? 150 : 400);
  }
  console.log(`[${nowStr()}] complete — ${fullArbs} arbs executed`);
  console.log(formatBalanceSnapshot());
  persistBalanceGlobalSync();
}
main().catch(e => {
  console.error(`[fatal] ${e.stack || e.message}`);
  try { persistBalanceGlobalSync(); } catch (_) {}
  process.exit(1);
});
