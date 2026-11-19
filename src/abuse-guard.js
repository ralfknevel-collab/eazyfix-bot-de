// Bescherming tegen misbruik van de open API. Port van eazyfix-bot (NL); daar weer een
// port van repair-care-bot (9dab9ba, f6a7cfd) en repair-care-bot-de (ccd23ab).
// November 2026: volledig gelijkgetrokken met NL voor de inbouw in eazy-fix.nl/de (JKC).
//
// Twee maatregelen:
// 1. Herkomstcontrole (CORS-allowlist): alleen de eigen site(s) mogen de API vanuit
//    een browser aanroepen. Aanroepen zonder Origin-header (curl, de native
//    EAZYFIX-app, same-origin navigatie) hebben geen CORS nodig en blijven werken.
// 2. Limiet op het aantal aanvragen per IP: ~20 per minuut op de hele API en 5 per
//    minuut op de foto-analyse (die doet tot 3 modelcalls per foto en is veruit het
//    duurst). De melding verschijnt als chatbubbel: public/index.html toont d.error
//    bij status 429.
//
// De Duitse chat komt als iframe in de Duitse site onder eazy-fix.nl/de (JKC). De
// standaardlijst bevat de eigen Render-host, eazy-fix.nl (daar staat /de/), de oude
// eazy-fix.de, de Oostenrijkse eazy-fix.at en de testomgeving van JKC. Overschrijfbaar via ALLOWED_ORIGIN.
const rateLimit = require('express-rate-limit');

const DEFAULT_ORIGINS = [
  'https://eazyfix-bot-de.onrender.com', // eigen testpagina en de iframe-pagina
  'https://www.eazy-fix.nl', // de Duitse site staat onder /de/
  'https://eazy-fix.nl',
  'https://www.eazy-fix.de',
  'https://eazy-fix.de',
  'https://www.eazy-fix.at', // Oostenrijkse site, zelfde Duitse chat (JKC 19-11-2026)
  'https://eazy-fix.at',
  'https://eazyfix.jkc-dev.nl', // testomgeving nieuwe site (JKC Media)
];

const LOCALHOST_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function parseAllowedOrigins(value, fallback = DEFAULT_ORIGINS) {
  const list = String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : fallback.slice();
}

// Mag deze browser-origin de API aanroepen? Geen origin = geen CORS nodig = toegestaan.
function originAllowed(origin, allowedOrigins) {
  if (!origin) return true;
  if (allowedOrigins.includes(origin)) return true;
  return LOCALHOST_RE.test(origin); // lokaal ontwikkelen blijft altijd mogelijk
}

// Opties voor het cors-pakket. false -> geen CORS-headers -> de browser blokkeert
// cross-origin gebruik; de server zelf geeft geen foutmelding (zo werkt CORS).
function corsOptions(allowedOrigins) {
  return {
    origin(origin, cb) {
      cb(null, originAllowed(origin, allowedOrigins));
    },
  };
}

const API_LIMIT = { windowMs: 60 * 1000, limit: 20 };
const IMAGE_LIMIT = { windowMs: 60 * 1000, limit: 5 };
// Du-vorm, zoals de Duitse persona de Heimwerker aanspreekt.
const API_LIMIT_MESSAGE = 'Zu viele Fragen kurz hintereinander. Warte bitte eine Minute und versuch es dann noch einmal.';
const IMAGE_LIMIT_MESSAGE = 'Zu viele Fotoanalysen kurz hintereinander. Warte bitte eine Minute und versuch es dann noch einmal.';

function makeLimiters() {
  const apiLimiter = rateLimit({
    ...API_LIMIT,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: API_LIMIT_MESSAGE },
  });
  const imageLimiter = rateLimit({
    ...IMAGE_LIMIT,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: IMAGE_LIMIT_MESSAGE },
  });
  return { apiLimiter, imageLimiter };
}

// --- berichtlengte ----------------------------------------------------------------
// De widget begrenst een bericht op 2000 tekens, maar wie de API rechtstreeks aanroept
// kan megabytes sturen (express.json staat op 10 MB voor foto's). Elk teken gaat naar
// het model en kost geld; daarom een harde grens op de server, ruim boven de widget.
const MAX_MESSAGE_CHARS = 4000;
const MESSAGE_TOO_LONG = 'Deine Nachricht ist zu lang (maximal 4000 Zeichen). Kürze sie bitte etwas und versuch es noch einmal.';

function textLength(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) return content.reduce((n, b) => n + (b && b.type === 'text' && typeof b.text === 'string' ? b.text.length : 0), 0);
  return 0;
}

// Is er een beurt in het gesprek met meer dan `max` tekens tekst?
function messageTooLong(messages, max = MAX_MESSAGE_CHARS) {
  if (!Array.isArray(messages)) return false;
  return messages.some((m) => m && textLength(m.content) > max);
}

// --- omvang van een gesprek ----------------------------------------------------------
// De grens van 4000 tekens geldt per beurt. Zonder grens op het aantal beurten kon een
// script alsnog megabytes per aanvraag naar het model sturen, en de tool-lus stuurt die
// tot vier keer opnieuw. Daarom kort de server het gesprek in tot de laatste beurten.
// Inkorten in plaats van weigeren: een lang, echt gesprek blijft gewoon werken en
// verliest alleen de oudste beurten. Foto's in het chatkanaal (de app stuurt ze mee in
// de geschiedenis): alleen de nieuwste blijven staan.
const CHAT_LIMITS = { maxMessages: 40, maxChars: 60000, maxImages: 10 };

function countImages(content) {
  return Array.isArray(content) ? content.filter((b) => b && b.type === 'image').length : 0;
}

// Geeft een ingekorte kopie terug; het laatste bericht blijft altijd staan.
function limitConversation(messages, limits = CHAT_LIMITS) {
  let list = messages.slice(-limits.maxMessages);
  // Foto's: van nieuw naar oud tellen, alles boven de grens vervalt.
  let images = 0;
  const kept = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!Array.isArray(m.content) || countImages(m.content) === 0) { kept.unshift(m); continue; }
    const blocks = [];
    for (let j = m.content.length - 1; j >= 0; j--) {
      const b = m.content[j];
      if (b.type !== 'image') { blocks.unshift(b); continue; }
      if (images < limits.maxImages) { images++; blocks.unshift(b); }
    }
    kept.unshift({ ...m, content: blocks.length ? blocks : '[foto]' });
  }
  list = kept;
  let total = list.reduce((n, m) => n + textLength(m.content), 0);
  while (list.length > 1 && total > limits.maxChars) { total -= textLength(list[0].content); list.shift(); }
  // Een gesprek begint bij het model altijd met een beurt van de gebruiker.
  while (list.length > 1 && list[0].role !== 'user') list.shift();
  return list;
}

// Nieuwe foto's in dit chatbericht (alleen de laatste beurt van de gebruiker telt als
// nieuw; oudere foto's zijn al eerder geteld toen ze werden verstuurd).
function newChatImages(messages) {
  const last = messages[messages.length - 1];
  return last && last.role === 'user' ? countImages(last.content) : 0;
}

// --- bezoekersadres -----------------------------------------------------------------
// Een IPv6-aansluiting krijgt een heel blok adressen (/64). Tellen op het losse adres
// laat één bezoeker het dagplafond omzeilen door steeds een ander adres uit zijn eigen
// blok te gebruiken. Daarom telt bij IPv6 het blok, bij IPv4 het adres zelf.
function ipKey(ip) {
  const s = String(ip || 'onbekend');
  if (!s.includes(':')) return s;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (mapped) return mapped[1];
  let parts;
  if (s.includes('::')) {
    const [head, tail] = s.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    parts = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  } else {
    parts = s.split(':');
  }
  return parts.slice(0, 4).map((x) => x.toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

// --- vangnet voor fouten in routes ---------------------------------------------------
// Express 4 vangt een fout in een async route niet op: zonder vangnet stopt het hele
// proces (Node beëindigt bij een onafgehandelde afwijzing) en staan na de herstart alle
// dagtellers op nul. catchAsync geeft zo'n fout door aan de fout-afhandeling.
function catchAsync(handler) {
  if (typeof handler !== 'function' || handler.length > 3) return handler;
  return function gevangen(req, res, next) {
    try {
      const r = handler(req, res, next);
      if (r && typeof r.catch === 'function') r.catch(next);
    } catch (e) { next(e); }
  };
}

// Laat app.get en app.post elke route automatisch door catchAsync lopen.
function catchAsyncRoutes(app) {
  for (const method of ['get', 'post']) {
    const original = app[method].bind(app);
    app[method] = (path, ...handlers) => original(path, ...handlers.map(catchAsync));
  }
  return app;
}

const BAD_REQUEST = 'Ungültige Anfrage.';
const TOO_LARGE = 'Die Anfrage ist zu groß. Schick bitte weniger oder kleinere Fotos.';
const SERVER_ERROR = 'Da ist gerade etwas schiefgelaufen. Versuch es gleich erneut, oder ruf den Innendienst an unter 03222 1097923.';

// Laatste middleware: nette JSON-melding, nooit een stacktrace naar de bezoeker.
function errorHandler(log = console.error) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    const status = err && (err.status === 400 || err.status === 413) ? err.status : 500;
    if (status === 500) log(`Onverwachte fout in ${req.method} ${req.path}: ${err && err.message}`);
    const error = status === 400 ? BAD_REQUEST : status === 413 ? TOO_LARGE : SERVER_ERROR;
    if (res.headersSent) {
      // Lopende datastroom: melding als laatste gebeurtenis, dan netjes sluiten.
      try {
        if (String(res.getHeader('Content-Type') || '').includes('text/event-stream')) res.write(`data: ${JSON.stringify({ error })}\n\n`);
        res.end();
      } catch {}
      return;
    }
    res.status(status).json({ error });
  };
}

// --- dagplafonds ------------------------------------------------------------------
// Per-minuutlimieten begrenzen geen dagvolume: één script vanaf één adres kon de hele
// dag 5 foto's per minuut sturen (ruim 7.000 analyses, bijna 1.000 euro). Daarom:
// een plafond per bezoeker per dag (berichten en foto's apart) en een plafond voor de
// hele bot per dag, met nette melding (429) en een alarm bij 80% van het botplafond.
// Tellers staan in het geheugen van het proces en beginnen elke dag (UTC) op nul; na
// een herstart ook. Dat is bewust eenvoudig: het gaat om het afkappen van misbruik,
// niet om boekhouding. Gewoon gebruik zit ver onder deze getallen (20 tot 30
// berichten per dag in oktober 2026). Overschrijfbaar via omgevingsvariabelen.
// Een aanvraag die de server zelf afwijst voordat het model iets doet (ongeldige
// invoer, geen toegang) telt niet mee: de teller wordt dan teruggezet. Anders kan een
// buitenstaander het plafond van de hele bot volmaken met onzin-aanvragen die niets
// kosten. Geteld wordt per IPv4-adres of per IPv6-blok (zie ipKey).
const NOT_COUNTED = new Set([400, 401, 403, 404, 413, 415]);
// Formulier (naam en e-mail) en beoordelingen schrijven naar de database en hebben
// daarom een eigen plafond: zonder grens kon een script de tabellen volschrijven, en de
// noodstop (plafond op 1 zetten) raakte deze routes niet. Review 10-11-2026.
const DAILY_LIMITS = {
  perIpMessages: 60, perIpPhotos: 15, globalMessages: 400, globalPhotos: 60,
  perIpLeads: 5, globalLeads: 200, perIpFeedback: 60, globalFeedback: 400,
};
const DAILY_IP_FORM = 'Du hast das Formular heute schon ein paar Mal ausgefüllt. Versuch es morgen noch einmal.';
const DAILY_IP_FEEDBACK = 'Du hast für heute die maximale Zahl an Bewertungen abgegeben. Danke für deine Hilfe.';
const KINDS = {
  messages: { global: 'globalMessages', ip: 'perIpMessages' },
  photos: { global: 'globalPhotos', ip: 'perIpPhotos' },
  leads: { global: 'globalLeads', ip: 'perIpLeads' },
  feedback: { global: 'globalFeedback', ip: 'perIpFeedback' },
};
const DAILY_IP_MESSAGE = 'Du hast für heute die maximale Zahl an Fragen an den Assistenten erreicht. Morgen geht es weiter; bei einer dringenden Frage hilft dir der EAZYFIX® Innendienst unter 03222 1097923.';
const DAILY_IP_PHOTO = 'Du hast für heute die maximale Zahl an Fotoanalysen erreicht. Morgen kannst du wieder Fotos schicken; eine Frage tippen geht weiterhin.';
const DAILY_GLOBAL = 'Der Assistent hat heute viel zu tun und macht eine Pause. Versuch es morgen noch einmal oder ruf den EAZYFIX® Innendienst an unter 03222 1097923.';

function dailyLimitsFromEnv(env = process.env) {
  const num = (k, d) => { const v = parseInt(env[k], 10); return Number.isFinite(v) && v > 0 ? v : d; };
  return {
    perIpMessages: num('DAG_BERICHTEN_PER_BEZOEKER', DAILY_LIMITS.perIpMessages),
    perIpPhotos: num('DAG_FOTOS_PER_BEZOEKER', DAILY_LIMITS.perIpPhotos),
    globalMessages: num('DAG_BERICHTEN_TOTAAL', DAILY_LIMITS.globalMessages),
    globalPhotos: num('DAG_FOTOS_TOTAAL', DAILY_LIMITS.globalPhotos),
    perIpLeads: num('DAG_FORMULIER_PER_BEZOEKER', DAILY_LIMITS.perIpLeads),
    globalLeads: num('DAG_FORMULIER_TOTAAL', DAILY_LIMITS.globalLeads),
    perIpFeedback: num('DAG_BEOORDELINGEN_PER_BEZOEKER', DAILY_LIMITS.perIpFeedback),
    globalFeedback: num('DAG_BEOORDELINGEN_TOTAAL', DAILY_LIMITS.globalFeedback),
  };
}

// opts: { limits, now, onAlert }. Geeft { messageGuard, photoGuard, status } terug.
function makeDailyCaps(opts = {}) {
  const limits = { ...DAILY_LIMITS, ...(opts.limits || {}) };
  const now = opts.now || (() => Date.now());
  const onAlert = opts.onAlert || (() => {});
  let day = null;
  const leeg = () => ({ messages: 0, photos: 0, leads: 0, feedback: 0 });
  let global = leeg();
  let perIp = new Map();
  const alerted = new Set();

  function roll() {
    const d = new Date(now()).toISOString().slice(0, 10);
    if (d !== day) { day = d; global = leeg(); perIp = new Map(); alerted.clear(); }
  }

  function guard(kind) {
    const globalCap = KINDS[kind].global;
    const ipCap = KINDS[kind].ip;
    const ipMessage = { messages: DAILY_IP_MESSAGE, photos: DAILY_IP_PHOTO, leads: DAILY_IP_FORM, feedback: DAILY_IP_FEEDBACK }[kind];
    return (req, res, next) => {
      roll();
      if (global[kind] >= limits[globalCap]) return res.status(429).json({ error: DAILY_GLOBAL });
      const ip = ipKey(req.ip);
      const rec = perIp.get(ip) || leeg();
      if (rec[kind] >= limits[ipCap]) return res.status(429).json({ error: ipMessage });
      add(kind, ip, rec);
      // Door de server zelf afgewezen vóór het model iets deed: niet meetellen.
      // res.locals.modelGebruikt zet een route die na een modelaanroep toch 400 geeft.
      const counted = global;
      res.on('finish', () => {
        if (!NOT_COUNTED.has(res.statusCode) || res.locals.modelGebruikt) return;
        rec[kind] = Math.max(0, rec[kind] - 1);
        counted[kind] = Math.max(0, counted[kind] - 1);
      });
      next();
    };
  }

  function add(kind, ip, rec) {
    const globalCap = KINDS[kind].global;
    rec[kind] += 1;
    perIp.set(ip, rec);
    global[kind] += 1;
    const cap = limits[globalCap];
    if (!alerted.has(kind) && global[kind] >= Math.ceil(cap * 0.8)) {
      alerted.add(kind);
      try { onAlert({ kind, count: global[kind], cap, day }); } catch {}
    }
  }

  // Foto's die via het chatkanaal binnenkomen tellen mee voor het fotoplafond.
  // Geeft null terug als het mag, anders de melding voor de bezoeker.
  function countChatPhotos(req) {
    roll();
    if (global.photos >= limits.globalPhotos) return DAILY_GLOBAL;
    const ip = ipKey(req.ip);
    const rec = perIp.get(ip) || leeg();
    if (rec.photos >= limits.perIpPhotos) return DAILY_IP_PHOTO;
    add('photos', ip, rec);
    return null;
  }

  return {
    messageGuard: guard('messages'),
    photoGuard: guard('photos'),
    leadGuard: guard('leads'),
    feedbackGuard: guard('feedback'),
    countChatPhotos,
    status() { roll(); return { dag: day, vandaag: { berichten: global.messages, fotos: global.photos, formulier: global.leads, beoordelingen: global.feedback }, limieten: { ...limits } }; },
  };
}

// --- toegangsbewijs voor de chatpagina ---------------------------------------------
// De sleutel in de chatpagina (BAKED_APP_KEY) is openbaar en beschermt dus niet. De
// server geeft de pagina bij het laden een tijdelijk toegangsbewijs mee: HMAC-SHA256
// over tijdstip en bezoekersadres, een uur geldig. Een script dat de API rechtstreeks
// aanroept moet dan per adres een verse pagina halen, elk uur opnieuw. Dat stopt geen
// vastberaden aanvaller (de dagplafonds doen dat), maar wel het simpele curl-script.
// Afdwingen gebeurt alleen met WEB_TOKEN_VERPLICHT=1 (zie index.js), zodat de native
// app eerst zijn eigen sleutel (APP_SECRET) kan krijgen.
const crypto = require('node:crypto');
const WEB_TOKEN_TTL_MS = 60 * 60 * 1000;

function makeWebTokens(opts = {}) {
  const secret = opts.secret || process.env.WEB_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
  const now = opts.now || (() => Date.now());
  const ttl = opts.ttlMs || WEB_TOKEN_TTL_MS;
  const sign = (ts, ip) => crypto.createHmac('sha256', secret).update(`${ts}|${ip}`).digest('base64url');
  return {
    issue(ip) { const ts = now(); return `${ts}.${sign(ts, ip || '')}`; },
    verify(token, ip) {
      if (typeof token !== 'string') return false;
      const m = /^(\d+)\.([A-Za-z0-9_-]+)$/.exec(token);
      if (!m) return false;
      const ts = Number(m[1]);
      if (!Number.isFinite(ts) || now() - ts > ttl || ts > now() + 60 * 1000) return false;
      const expected = sign(ts, ip || '');
      const a = Buffer.from(m[2]), b = Buffer.from(expected);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    },
  };
}

// --- iframe in de website -------------------------------------------------------
// De chat komt als iframe in de Duitse site op eazy-fix.nl/de (JKC). Alleen de eigen origins
// (en localhost, voor lokaal ontwikkelen) mogen de pagina /embed in een kader laden;
// anders kan elke willekeurige site de chat en daarmee het modelbudget inlijsten.
// Browsers handhaven dit via de CSP-richtlijn frame-ancestors.
function frameAncestorsHeader(allowedOrigins) {
  return ["frame-ancestors 'self'", ...allowedOrigins, 'http://localhost:*', 'http://127.0.0.1:*'].join(' ');
}

// De chatpagina (testpagina op / en inbouwversie op /embed) met per aanvraag een vers
// toegangsbewijs op de plek van __WEB_TOKEN__ in public/index.html. Het bestand wordt
// per aanvraag gelezen (klein, geen cache-verrassingen na een deploy).
function chatPage(publicDir, tokens, { frameAncestors } = {}) {
  const fs = require('node:fs');
  const file = require('node:path').join(publicDir, 'index.html');
  return (req, res) => {
    const html = fs.readFileSync(file, 'utf8').replace('__WEB_TOKEN__', tokens.issue(req.ip));
    if (frameAncestors) res.set('Content-Security-Policy', frameAncestors);
    res.set('Cache-Control', 'no-store');
    res.type('html').send(html);
  };
}

// Route voor /embed: dezelfde chatpagina als de testpagina (geen tweede kopie), met
// de frame-ancestors-header. De pagina zelf herkent het pad en toont de inbouwversie.
function embedRoute(allowedOrigins, publicDir, tokens = makeWebTokens()) {
  return chatPage(publicDir, tokens, { frameAncestors: frameAncestorsHeader(allowedOrigins) });
}

// --- statuspagina -----------------------------------------------------------------
// /health is openbaar (Render en de keep-alive gebruiken hem), maar toonde ook model,
// dagtellers, limieten en de uitkomst van de opruiming. Dat helpt een aanvaller meten
// hoe ver hij van een plafond zit. Openbaar is nu alleen { ok: true }; de details
// komen mee met de kop x-health-key (omgevingsvariabele HEALTH_KEY). Zonder ingestelde
// sleutel zijn de details voor niemand zichtbaar. Review 10-11-2026.
function healthRoute(details, env = process.env) {
  return (req, res) => {
    const key = env.HEALTH_KEY;
    const given = req.headers['x-health-key'];
    let ok = false;
    if (key && typeof given === 'string') {
      const a = Buffer.from(given), b = Buffer.from(key);
      ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    res.set('Cache-Control', 'no-store');
    res.json(ok ? { ok: true, ...details() } : { ok: true });
  };
}

// Statische pagina's (zoals /productcheck.html) mogen net als de chat alleen door de
// eigen sites worden ingelijst.
function frameGuard(allowedOrigins) {
  const header = frameAncestorsHeader(allowedOrigins);
  return (req, res, next) => {
    if (/\.html?$/i.test(req.path)) res.set('Content-Security-Policy', header);
    next();
  };
}

module.exports = {
  healthRoute, frameGuard,
  makeWebTokens, chatPage, WEB_TOKEN_TTL_MS,
  MAX_MESSAGE_CHARS, MESSAGE_TOO_LONG, messageTooLong,
  CHAT_LIMITS, limitConversation, newChatImages, ipKey,
  catchAsync, catchAsyncRoutes, errorHandler, BAD_REQUEST, TOO_LARGE, SERVER_ERROR,
  DAILY_LIMITS, DAILY_IP_MESSAGE, DAILY_IP_PHOTO, DAILY_IP_FORM, DAILY_IP_FEEDBACK, DAILY_GLOBAL, dailyLimitsFromEnv, makeDailyCaps,
  frameAncestorsHeader,
  embedRoute,
  DEFAULT_ORIGINS,
  parseAllowedOrigins,
  originAllowed,
  corsOptions,
  API_LIMIT,
  IMAGE_LIMIT,
  API_LIMIT_MESSAGE,
  IMAGE_LIMIT_MESSAGE,
  makeLimiters,
};
