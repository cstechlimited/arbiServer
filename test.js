#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const tls = require('tls');

const BW_LIVE_URL = 'https://feeds-roa2.betwayafrica.com/br/_apis/sport/v1/BetBook/LiveInPlay/';
const BW_UPCOMING_URL = 'https://feeds-roa2.betwayafrica.com/br/_apis/sport/v1/BetBook/Upcoming/';

const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  Accept: 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
  Origin: 'https://www.betway.com.ng',
  Referer: 'https://www.betway.com.ng/'
};

const COOKIE_ATTR_NAMES = new Set([
  'path', 'domain', 'expires', 'max-age', 'httponly', 'secure', 'samesite', 'partitioned', 'priority'
]);

function nowStr() {
  return new Date().toISOString().replace('T', ' ').slice(0, 23);
}

function logInfo(msg) {
  console.log(`[${nowStr()}] [INFO] ${msg}`);
}

function logTcp(msg) {
  console.log(`[${nowStr()}] [TCP]  ${msg}`);
}

function logError(context, err, extra = {}) {
  const parts = [`[${nowStr()}] [ERROR] [${context}]`];
  if (err) {
    const code = err.code || (err.cause && err.cause.code) || err.name || '';
    parts.push(err.message || String(err));
    if (code) parts.push(`(code=${code})`);
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== '') {
      parts.push(`${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
    }
  }
  console.error(parts.join(' '));
}

/**
 * Installs low-level TCP/TLS socket tracing on net.Socket.prototype.connect and tls.connect.
 * Note: Node's built-in undici fetch may use native/worker sockets or net.Socket depending on version/config;
 * tracing both net.Socket and tls.connect captures standard Node sockets and TLS handshakes.
 */
function installTcpTracer() {
  let nextSockId = 1;
  const origSocketConnect = net.Socket.prototype.connect;
  const origTlsConnect = tls.connect;

  function attachSocketListeners(sock, sockId, targetDesc, t0) {
    let dnsStart = null;
    let tcpStart = t0;
    let connectedAt = null;

    sock.once('lookup', (err, address, family, host) => {
      const dnsMs = dnsStart !== null ? (performance.now() - dnsStart).toFixed(1) : '0.0';
      tcpStart = performance.now();
      if (err) {
        logError(`tcp:sock#${sockId}:lookup`, err, { target: targetDesc, host, dnsMs });
      } else {
        logTcp(`sock#${sockId} DNS lookup -> ${host} resolved to ${address} (IPv${family}) in ${dnsMs}ms`);
      }
    });

    sock.once('connect', () => {
      connectedAt = performance.now();
      const tcpMs = (connectedAt - tcpStart).toFixed(1);
      const localAddr = sock.localAddress || '?';
      const localPort = sock.localPort || '?';
      const remoteAddr = sock.remoteAddress || '?';
      const remotePort = sock.remotePort || '?';
      logTcp(
        `sock#${sockId} TCP connected in ${tcpMs}ms | local=${localAddr}:${localPort} -> remote=${remoteAddr}:${remotePort} (${targetDesc})`
      );
    });

    sock.once('secureConnect', () => {
      const tlsMs = connectedAt !== null ? (performance.now() - connectedAt).toFixed(1) : '?';
      const proto = typeof sock.getProtocol === 'function' ? sock.getProtocol() : null;
      const cipher = typeof sock.getCipher === 'function' ? sock.getCipher() : null;
      logTcp(
        `sock#${sockId} TLS handshake complete in ${tlsMs}ms | proto=${proto || '?'} cipher=${cipher ? cipher.name : '?'}`
      );
    });

    sock.once('timeout', () => {
      const elapsed = (performance.now() - t0).toFixed(1);
      logError(`tcp:sock#${sockId}:timeout`, new Error('Socket idle/connect timeout fired'), {
        target: targetDesc,
        elapsedMs: elapsed,
        remote: sock.remoteAddress ? `${sock.remoteAddress}:${sock.remotePort}` : 'unconnected'
      });
    });

    sock.on('error', (err) => {
      const elapsed = (performance.now() - t0).toFixed(1);
      logError(`tcp:sock#${sockId}:error`, err, {
        target: targetDesc,
        elapsedMs: elapsed,
        local: sock.localAddress ? `${sock.localAddress}:${sock.localPort}` : 'none',
        remote: sock.remoteAddress ? `${sock.remoteAddress}:${sock.remotePort}` : 'none'
      });
    });

    sock.once('close', (hadError) => {
      const totalMs = (performance.now() - t0).toFixed(1);
      logTcp(
        `sock#${sockId} closed after ${totalMs}ms | hadError=${hadError} bytesRead=${sock.bytesRead} bytesWritten=${sock.bytesWritten}`
      );
    });
  }

  net.Socket.prototype.connect = function patchedConnect(...args) {
    const sockId = nextSockId++;
    const t0 = performance.now();
    // Detect if DNS lookup will occur (first arg is options object with host/hostname, or string/number port+host)
    let desc = '';
    if (args[0] && typeof args[0] === 'object' && !net.isIP(args[0].host || '')) {
      desc = `${args[0].host || args[0].hostname || 'unknown'}:${args[0].port || '?'}`;
      dnsStart = t0;
    } else if (typeof args[1] === 'string' && !net.isIP(args[1])) {
      desc = `${args[1]}:${args[0]}`;
      dnsStart = t0;
    } else if (args[0] && typeof args[0] === 'object') {
      desc = `${args[0].host || args[0].hostname || 'local'}:${args[0].port || '?'}`;
    } else {
      desc = `args=${JSON.stringify(args.slice(0, 2))}`;
    }
    logTcp(`sock#${sockId} connect() initiated -> ${desc}`);
    attachSocketListeners(this, sockId, desc, t0);
    return origSocketConnect.apply(this, args);
  };

  tls.connect = function patchedTlsConnect(...args) {
    const sockId = nextSockId++;
    const t0 = performance.now();
    const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
    const host = opts.host || opts.hostname || opts.servername || (typeof args[1] === 'string' ? args[1] : 'unknown');
    const port = opts.port || (typeof args[0] === 'number' ? args[0] : '?');
    const desc = `TLS ${host}:${port}`;
    if (host && !net.isIP(host)) dnsStart = t0;
    logTcp(`sock#${sockId} tls.connect() initiated -> ${desc}`);
    const sock = origTlsConnect.apply(this, args);
    attachSocketListeners(sock, sockId, desc, t0);
    return sock;
  };
}

function parseCookies(raw) {
  const out = {};
  if (!raw || typeof raw !== 'string') return out;
  for (const part of raw.split(';')) {
    const item = part.trim();
    if (!item || !item.includes('=')) continue;
    const eqIdx = item.indexOf('=');
    const key = item.slice(0, eqIdx).trim();
    const val = item.slice(eqIdx + 1).trim();
    if (!key || COOKIE_ATTR_NAMES.has(key.toLowerCase())) continue;
    out[key] = val;
  }
  return out;
}

class CookieStore {
  constructor() {
    this.cookies = new Map();
  }

  set(name, value) {
    if (!name || COOKIE_ATTR_NAMES.has(String(name).toLowerCase())) return;
    this.cookies.set(String(name).trim(), String(value).trim());
  }

  loadString(raw) {
    if (!raw || typeof raw !== 'string') return 0;
    const parsed = parseCookies(raw);
    let count = 0;
    for (const [k, v] of Object.entries(parsed)) {
      this.set(k, v);
      count++;
    }
    return count;
  }

  loadFile(filePath) {
    const resolved = path.resolve(filePath);
    const content = fs.readFileSync(resolved, 'utf8').trim();
    if (content.startsWith('{')) {
      const obj = JSON.parse(content);
      let count = 0;
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined && v !== null) {
          this.set(k, String(v));
          count++;
        }
      }
      return count;
    }
    return this.loadString(content);
  }

  saveFile(filePath) {
    const resolved = path.resolve(filePath);
    fs.writeFileSync(resolved, JSON.stringify(Object.fromEntries(this.cookies.entries()), null, 2), 'utf8');
  }

  toHeader() {
    if (!this.cookies.size) return '';
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  absorb(resp, context = 'cookie-jar') {
    if (!resp || !resp.headers) return 0;
    let setCookies = [];
    if (typeof resp.headers.getSetCookie === 'function') {
      setCookies = resp.headers.getSetCookie();
    } else {
      const single = resp.headers.get('set-cookie');
      if (single) setCookies = [single];
    }
    let absorbed = 0;
    for (const rawLine of setCookies) {
      const firstPair = String(rawLine).split(';')[0].trim();
      const eqIdx = firstPair.indexOf('=');
      if (eqIdx <= 0) {
        logError(context, new Error('Malformed Set-Cookie header'), { rawHeader: String(rawLine).slice(0, 120) });
        continue;
      }
      const name = firstPair.slice(0, eqIdx).trim();
      const value = firstPair.slice(eqIdx + 1).trim();
      if (!name || COOKIE_ATTR_NAMES.has(name.toLowerCase())) continue;
      this.set(name, value);
      absorbed++;
    }
    return absorbed;
  }

  get size() {
    return this.cookies.size;
  }
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`HTTP timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetch(url, { ...(init || {}), signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function buildFeedParams({ countryCode, sportId, skip, take, marketType }) {
  return new URLSearchParams({
    countryCode,
    sportId,
    Skip: String(skip),
    Take: String(take),
    cultureCode: 'en-US',
    isEsport: 'false',
    boostedOnly: 'false',
    marketTypes: marketType
  });
}

function buildIndexes(raw) {
  const prices = Object.create(null);
  for (const p of Array.isArray(raw.prices) ? raw.prices : []) {
    if (p && p.outcomeId !== undefined) prices[p.outcomeId] = p;
  }
  const outcomesByMarket = new Map();
  for (const o of Array.isArray(raw.outcomes) ? raw.outcomes : []) {
    if (!o || o.marketId === undefined) continue;
    let list = outcomesByMarket.get(o.marketId);
    if (!list) { list = []; outcomesByMarket.set(o.marketId, list); }
    list.push(o);
  }
  const marketsByEvent = new Map();
  for (const m of Array.isArray(raw.markets) ? raw.markets : []) {
    if (!m || m.eventId === undefined) continue;
    const key = String(m.eventId);
    let list = marketsByEvent.get(key);
    if (!list) { list = []; marketsByEvent.set(key, list); }
    list.push(m);
  }
  return { prices, outcomesByMarket, marketsByEvent };
}

function extract1x2Odds(ev, idx) {
  const odds = { home: null, draw: null, away: null };
  const eid = String(ev.eventId);
  for (const m of idx.marketsByEvent.get(eid) || []) {
    const mt = m.marketTypeCName;
    if (mt !== 'Win/Draw/Win' && mt !== 'win-draw-win' && mt !== '1X2') continue;
    for (const o of idx.outcomesByMarket.get(m.marketId) || []) {
      const pObj = idx.prices[o.outcomeId];
      if (!pObj) continue;
      const price = Number.parseFloat(pObj.priceDecimal);
      if (!Number.isFinite(price) || price <= 1.0) continue;
      if (o.name === 'Draw') odds.draw = price;
      else if (o.name === ev.homeTeam) odds.home = price;
      else if (o.name === ev.awayTeam) odds.away = price;
    }
  }
  return odds;
}

async function fetchBetwayFeedPage(feedName, baseUrl, opts, jar) {
  const params = buildFeedParams({
    countryCode: opts.countryCode,
    sportId: opts.sportId,
    skip: opts.skip,
    take: opts.take,
    marketType: opts.marketType
  });
  const url = `${baseUrl}?${params.toString()}`;

  const headers = { ...DEFAULT_HEADERS };
  const cookieHeader = jar ? jar.toHeader() : '';
  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  } else if (opts.requireCookies) {
    logError(`${feedName}:page@${opts.skip}`, new Error('Cookie header is empty'), { url });
  }
  if (opts.bearerToken) {
    headers.Authorization = `Bearer ${opts.bearerToken}`;
  }

  const reqStart = performance.now();
  let resp;
  try {
    resp = await fetchWithTimeout(url, { method: 'GET', headers }, opts.timeoutMs);
  } catch (err) {
    logError(`${feedName}:page@${opts.skip}`, err, {
      url,
      elapsedMs: (performance.now() - reqStart).toFixed(1),
      cookieCount: jar ? jar.size : 0
    });
    return { ok: false, events: [], hasMore: false };
  }

  const headersMs = (performance.now() - reqStart).toFixed(1);
  if (opts.tcpTrace) {
    const serverHeader = resp.headers.get('server') || '';
    const cfRay = resp.headers.get('cf-ray') || '';
    const via = resp.headers.get('via') || '';
    logTcp(
      `${feedName}:page@${opts.skip} HTTP ${resp.status} headers in ${headersMs}ms | server=${serverHeader || '?'} cfRay=${cfRay || '-'} via=${via || '-'}`
    );
  }

  if (jar) {
    const absorbed = jar.absorb(resp, `${feedName}:set-cookie`);
    if (absorbed > 0 && opts.verbose) {
      logInfo(`${feedName} absorbed ${absorbed} Set-Cookie header(s); jar now has ${jar.size} cookie(s)`);
    }
  }

  const rawText = await resp.text().catch((readErr) => {
    logError(`${feedName}:page@${opts.skip}`, readErr, {
      status: resp.status,
      elapsedMs: (performance.now() - reqStart).toFixed(1),
      url
    });
    return null;
  });

  if (rawText === null) {
    return { ok: false, events: [], hasMore: false };
  }

  if (resp.status < 200 || resp.status >= 300) {
    logError(`${feedName}:page@${opts.skip}`, new Error(`HTTP ${resp.status} ${resp.statusText || ''}`.trim()), {
      url,
      elapsedMs: (performance.now() - reqStart).toFixed(1),
      responseSnippet: rawText.slice(0, 300)
    });
    return { ok: false, events: [], hasMore: false };
  }

  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch (parseErr) {
    logError(`${feedName}:page@${opts.skip}`, new Error(`Invalid JSON: ${parseErr.message}`), {
      url,
      elapsedMs: (performance.now() - reqStart).toFixed(1),
      bodySnippet: rawText.slice(0, 300)
    });
    return { ok: false, events: [], hasMore: false };
  }

  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.events)) {
    logError(`${feedName}:page@${opts.skip}`, new Error('Unexpected payload shape: missing events array'), {
      url,
      keys: payload && typeof payload === 'object' ? Object.keys(payload) : typeof payload
    });
    return { ok: false, events: [], hasMore: false };
  }

  const idx = buildIndexes(payload);
  const parsedEvents = [];
  for (const ev of payload.events) {
    if (!ev || ev.eventId === undefined || ev.eventId === null) {
      logError(`${feedName}:event`, new Error('Skipping event with missing eventId'));
      continue;
    }
    parsedEvents.push({
      feed: feedName,
      id: String(ev.eventId),
      homeTeam: ev.homeTeam || '',
      awayTeam: ev.awayTeam || '',
      tournament: ev.tournamentName || ev.tournamentId || '?',
      isLive: Boolean(ev.isLive),
      startEpoch: ev.expectedStartEpoch || 0,
      odds1x2: extract1x2Odds(ev, idx)
    });
  }

  return {
    ok: true,
    events: parsedEvents,
    hasMore: opts.paginate && payload.events.length >= opts.take
  };
}

async function fetchBetwayFeed(feedName, baseUrl, opts, jar) {
  const all = [];
  let skip = 0;
  while (true) {
    const res = await fetchBetwayFeedPage(feedName, baseUrl, { ...opts, skip }, jar);
    all.push(...res.events);
    if (!res.ok || !res.hasMore) break;
    skip += opts.take;
  }
  return { events: all };
}

function parseArgs(argv) {
  const opts = {
    liveOnly: false,
    paginate: false,
    take: 100,
    countryCode: process.env.BW_COUNTRY || 'NG',
    sportId: process.env.BW_SPORT_ID || 'soccer',
    marketType: process.env.BW_MARKET_TYPE || '[Win/Draw/Win]',
    timeoutMs: 13000,
    cookieStr: process.env.BW_COOKIE || '',
    cookieFile: process.env.BW_COOKIE_FILE || '',
    saveCookiesTo: process.env.BW_COOKIE_SAVE || '',
    bearerToken: process.env.BW_TOKEN || '',
    requireCookies: false,
    tcpTrace: true,
    verbose: false
  };

  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--live-only': opts.liveOnly = true; break;
      case '--paginate': opts.paginate = true; break;
      case '--take': opts.take = Number.parseInt(next(), 10) || 100; break;
      case '--country': opts.countryCode = next(); break;
      case '--sport': opts.sportId = next(); break;
      case '--market': opts.marketType = next(); break;
      case '--timeout-ms': opts.timeoutMs = Number.parseInt(next(), 10) || 13000; break;
      case '--cookie': opts.cookieStr = next(); break;
      case '--cookie-file': opts.cookieFile = next(); break;
      case '--save-cookies': opts.saveCookiesTo = next(); break;
      case '--token': opts.bearerToken = next(); break;
      case '--require-cookies': opts.requireCookies = true; break;
      case '--no-tcp-trace': opts.tcpTrace = false; break;
      case '--verbose': opts.verbose = true; break;
      case '--help':
      case '-h':
        console.log(`Usage: node betway-tcp-trace.js [options]
  --live-only             Fetch only LiveInPlay (default: LiveInPlay + Upcoming)
  --paginate              Paginate through all pages
  --take <N>              Page size (default: 100)
  --country <CC>          Country code (default: NG)
  --sport <id>            Sport ID (default: soccer)
  --market <type>         Market type (default: [Win/Draw/Win])
  --timeout-ms <ms>       Request timeout in ms (default: 13000)
  --cookie <str>          Raw cookie string ("k1=v1; k2=v2")
  --cookie-file <path>    Load cookies from file (raw string or JSON)
  --save-cookies <path>   Save cookies (including Set-Cookie) to file
  --token <jwt>           Optional Bearer token
  --require-cookies       Log an error if no cookies are present
  --no-tcp-trace          Disable TCP/TLS socket trace logs
  --verbose               Log extra cookie and sample event details`);
        process.exit(0);
      default:
        logError('cli', new Error(`Unknown argument: ${a}`));
        process.exit(2);
    }
  }
  return opts;
}

function initCookieJar(opts) {
  const jar = new CookieStore();
  if (opts.cookieFile) {
    try {
      const n = jar.loadFile(opts.cookieFile);
      logInfo(`Loaded ${n} cookie(s) from ${opts.cookieFile}`);
    } catch (err) {
      logError('cookie-file:load', err, { file: opts.cookieFile });
    }
  }
  if (opts.cookieStr) {
    const n = jar.loadString(opts.cookieStr);
    logInfo(`Loaded ${n} cookie(s) from --cookie / BW_COOKIE`);
  }
  if (opts.verbose && jar.size > 0) {
    logInfo(`Active cookie names: ${[...jar.cookies.keys()].join(', ')}`);
  }
  return jar;
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.tcpTrace) installTcpTracer();

  const jar = initCookieJar(opts);
  const targets = opts.liveOnly
    ? [['LiveInPlay', BW_LIVE_URL]]
    : [['LiveInPlay', BW_LIVE_URL], ['Upcoming', BW_UPCOMING_URL]];

  const results = await Promise.all(
    targets.map(([name, url]) => fetchBetwayFeed(name, url, opts, jar))
  );

  const combined = results.flatMap((r) => r.events);
  const summary = results.map((r, i) => `${targets[i][0]}=${r.events.length}`).join(', ');
  logInfo(`Done: ${combined.length} event(s) (${summary}) | cookies=${jar.size}`);

  if (opts.verbose && combined.length > 0) {
    console.dir(combined.slice(0, 3), { depth: 3 });
  }

  if (opts.saveCookiesTo) {
    try {
      jar.saveFile(opts.saveCookiesTo);
      if (opts.verbose) logInfo(`Saved ${jar.size} cookie(s) to ${opts.saveCookiesTo}`);
    } catch (err) {
      logError('cookie-file:save', err, { file: opts.saveCookiesTo });
    }
  }
}

main().catch((err) => {
  logError('fatal', err, { stack: err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : undefined });
  process.exit(1);
});
