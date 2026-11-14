require('dotenv').config();
const express = require('express');
const path = require('node:path');
const cors = require('cors');
const { parseAllowedOrigins, corsOptions, makeLimiters, embedRoute, makeWebTokens, makeDailyCaps, dailyLimitsFromEnv, messageTooLong, MESSAGE_TOO_LONG,
        limitConversation, newChatImages, catchAsyncRoutes, errorHandler, healthRoute, frameGuard } = require('./abuse-guard');
const { BASE_SYSTEM_PROMPT, IMAGE_ANALYSIS_PROMPT, IMAGE_DIAGNOSE_PROMPT, FOTO_LENGTE_REGEL, FOTO_VIDEO_REGEL, KEUZE_REGEL } = require('./persona');
const { validateFeedback, feedbackEnabled, saveFeedback, logChat, uploadChatImages, sendTelegramText, validateGesprekFeedback, saveGesprekFeedback } = require('./feedback');
const { validateLead, nieuwToken, makePhotoGate, leadLimitsFromEnv, saveLead, leadTokenExists, syncPending } = require('./lead');
const { mailchimpEnabled, syncLead } = require('./mailchimp');
const { parseContext, contextNote } = require('./context');
const { stripTags } = require('./parse');
const { CHAT_TOOLS, runTool } = require('./tools');
const { runVerkooppuntKaart } = require('./verkooppunten');
const { roundGeo, runChat, runWithTools, buildChatContext, videoNote, GEEN_VIDEO_NOTE } = require('./chat');
const { productsInText } = require('./producten');
const { searchContext, relevantVideos, siteBase } = require('./kennis');
const { parseDiagnose, buildRagQuery, unclearReply, nietHoutReply, buildAnalysisPrompt,
  buildDiagnosePrompt, containsDistressSignal, distressReply, analyseFoutReply, analyseFases, isMauerMaterial, mauerHinweis, videoQuery, geenSchadeReply, kiesFotoVideos } = require('./image-diagnose');

// Foto-antwoord: geen zin over de video's in de tekst; de kaartjes staan eronder.
const fotoVideoNote = (videos) => (videos && videos.length ? FOTO_VIDEO_REGEL : GEEN_VIDEO_NOTE);
const { startKeepAlive } = require('./keepalive');

const MAX_TOOL_ROUNDS = 4;

// Vangnet: een fout in een async route gaat naar de fout-afhandeling onderaan in plaats
// van het hele proces te stoppen (zie src/abuse-guard.js, catchAsync). Port NL 7526fea.
const app = catchAsyncRoutes(express());
process.on('unhandledRejection', (reden) => {
  console.error('Onafgehandelde fout (proces blijft draaien):', reden && reden.message ? reden.message : reden);
});
const PORT = process.env.PORT || 3001;
// Model en clientinstellingen (Opus 5.5, denkstanden, vangnet bij weigering): src/model.js.
const { MODEL, createClient, REQUEST_DEFAULTS, CHAT_EFFORT, PHOTO_EFFORT, REFUSAL_TEXT, isRefusal, stripMarkdown } = require('./model');

// maxRetries: SDK doet automatisch exponentiële backoff bij tijdelijke fouten
// (429 rate limit, 500/503, en 529 "overloaded"). Bij een drukke Anthropic-server
// proberen we het dus stil een paar keer opnieuw vóór we opgeven.
const anthropic = createClient({ maxRetries: 4 });

// Vertaal een Anthropic/SDK-fout naar een korte, vriendelijke NL-melding voor de
// klusser. NOOIT de rauwe API-JSON of err.message tonen (dat lekte voorheen als
// {"type":"error",...} in de chat). Transiente drukte → vraag om zo opnieuw te
// proberen; overige fouten → neutrale melding zonder technische details.
// Uitgavenlimiet of tegoed bij Anthropic op: status 400 met een melding over limiet of
// tegoed. Dat is geen kapotte foto of vraag; de klant moet dan niet "stuur een scherpere
// foto" horen (open punt anthropic-uitgavenlimiet, opgelost 11-11-2026).
function isLimietFout(err) {
  return !!err && err.status === 400 && /usage limit|spend(ing)? limit|credit balance|billing/i.test(String(err.message || ''));
}
const LIMIET_MELDING = 'Der Assistent ist gerade nicht verfügbar. Versuch es später noch einmal oder ruf den EAZYFIX® Innendienst an unter 03222 1097923.';

function friendlyError(err) {
  const status = err && err.status;
  if (isLimietFout(err)) return LIMIET_MELDING;
  if (status === 429) return 'Es ist gerade sehr viel los. Warte eine halbe Minute und versuch es erneut.';
  if (status === 529 || status === 503 || status === 500) {
    return 'Der Assistent ist gerade überlastet. Versuch es in einer Minute noch einmal. Deine Frage ist nicht verloren.';
  }
  return 'Da ist gerade etwas schiefgelaufen. Versuch es gleich erneut, oder ruf den Innendienst an unter 03222 1097923.';
}

// Logregel per tool-aanroep. Bij het weer en de winkelzoeker staat de locatie van de
// bezoeker in de invoer (coördinaten, postcode, plaats); die komt niet in het logboek.
const TOOLS_MET_LOCATIE = new Set(['weather_lookup', 'find_verkooppunt']);
function logTool(name, input) {
  console.log(TOOLS_MET_LOCATIE.has(name) ? `  tool: ${name}` : `  tool: ${name}(${JSON.stringify(input)})`);
}

const VALID_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const MAX_IMAGES_PER_MESSAGE = 5;

// Validate one message's content (string or array of text/image blocks).
function validateContent(c) {
  if (typeof c === 'string') return c.trim().length > 0; // nur Leerzeichen = leer (port eazyfix-bot 66ea2b4)
  if (!Array.isArray(c) || c.length === 0) return false;
  let imageCount = 0;
  for (const b of c) {
    if (!b || typeof b !== 'object') return false;
    if (b.type === 'text') {
      if (typeof b.text !== 'string') return false;
    } else if (b.type === 'image') {
      imageCount++;
      if (imageCount > MAX_IMAGES_PER_MESSAGE) return false;
      if (typeof b.base64 !== 'string' || !VALID_IMAGE_TYPES.includes(b.mimeType)) return false;
    } else {
      return false;
    }
  }
  return true;
}

// Transform message content to Anthropic API shape.
function toAnthropicContent(c) {
  if (typeof c === 'string') return c;
  return c.map(b => {
    if (b.type === 'text') return { type: 'text', text: b.text };
    return {
      type: 'image',
      source: { type: 'base64', media_type: b.mimeType, data: b.base64 },
    };
  });
}

// Platte tekst uit het laatste user-bericht (string of contentblokken).
function lastUserMessageText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      const texts = m.content.filter(b => b && b.type === 'text').map(b => b.text);
      if (texts.length) return texts.join(' ');
    }
  }
  return '';
}

// Maakt van de meegestuurde gespreksgeschiedenis een veilige, tekst-only lijst
// Anthropic-beurten. Foto-blokken worden weggelaten (te zwaar), elke beurt wordt
// op lengte afgekapt en alleen de laatste paar beurten blijven over.
function sanitizePriorText(messages) {
  if (!Array.isArray(messages)) return [];
  const PER_TURN = 1500; // tekens per beurt
  const MAX_TURNS = 6;
  const out = [];
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    let text = '';
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content.filter(b => b && b.type === 'text').map(b => b.text).join(' ');
    }
    text = (text || '').trim();
    if (!text) continue; // lege of foto-only beurt overslaan
    out.push({ role: m.role, content: text.slice(0, PER_TURN) });
  }
  return out.slice(-MAX_TURNS);
}

// Achter Cloudflare + Render zijn er twee proxy-hops: X-Forwarded-For = "<bezoeker>,
// <Cloudflare-IP>", socket = Render-proxy. Twee hops vertrouwen maakt req.ip de
// bezoeker, zodat de limiet per bezoeker telt. Met 1 hop was req.ip het per aanvraag
// wisselende Cloudflare-IP en deed de limiet niets (gemeten op de RC-bot, 12-10-2026).
// Guard-tests: test/abuse-guard.test.js, "trust proxy 2".
app.set('trust proxy', 2);

// Standaard beveiligingskoppen (port eazyfix-bot, controle vóór livegang 3-11-2026):
// geen Express-vermelding, geen MIME-sniffing, HTTPS afdwingen, beperkte referrer.
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=31536000',
  });
  next();
});

// Herkomstcontrole: alleen de eigen origin(s) mogen de API vanuit de browser aanroepen.
// Instelbaar via ALLOWED_ORIGIN (komma-gescheiden lijst); standaard de Render-host,
// eazy-fix.nl (de Duitse site staat onder /de/), eazy-fix.de en de JKC-testomgeving. localhost blijft toegestaan voor lokaal ontwikkelen; aanroepen zonder
// Origin-header (curl, de native app) hebben geen CORS nodig en blijven werken.
// Zie src/abuse-guard.js.
const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGIN);
app.use(cors(corsOptions(allowedOrigins)));
app.use(express.json({ limit: '10mb' }));

// Limiet op aanvragen per IP: ~20 per minuut op de hele API, 5 per minuut op de
// foto-analyse (tot 3 modelcalls per foto, veruit het duurst). De melding verschijnt
// als chatbubbel: public/index.html toont d.error bij status 429.
const { apiLimiter, imageLimiter } = makeLimiters();
app.use('/api/', apiLimiter);
app.use('/api/analyze-image', imageLimiter);

// Dagplafonds (per bezoeker en voor de hele bot), met Telegram-alarm bij 80% van het
// botplafond. Berichten en foto's tellen apart. Zie src/abuse-guard.js.
const dailyCaps = makeDailyCaps({
  limits: dailyLimitsFromEnv(),
  onAlert: ({ kind, count, cap, day }) => {
    const wat = { photos: 'foto-analyses', leads: 'formulieren', feedback: 'beoordelingen' }[kind] || 'berichten';
    console.warn(`Dagplafond ${wat}: ${count} van ${cap} op ${day}`);
    sendTelegramText(`EAZYFIX-bot DE: ${count} van ${cap} ${wat} vandaag (${day}). Bij ${cap} gaat de bot voor vandaag dicht.`).catch(() => {});
  },
});
// Gratis foto's op de website, daarna naam en e-mail (src/lead.js). Staat vóór het
// dagplafond, zodat een geweigerde foto daar niet meetelt.
const photoGate = makePhotoGate({
  limits: leadLimitsFromEnv(),
  lookupToken: (t) => (feedbackEnabled() ? leadTokenExists(t) : Promise.resolve(false)),
});
app.use('/api/analyze-image', photoGate.middleware);
app.use('/api/chat', dailyCaps.messageGuard);
app.use('/api/analyze-image', dailyCaps.photoGuard);
// Formulier en beoordelingen schrijven naar de database: eigen dagplafond.
app.use('/api/lead', dailyCaps.leadGuard);
app.use('/api/feedback', dailyCaps.feedbackGuard);

// Request logging
app.use((req, _res, next) => {
  console.log(`${new Date().toISOString()} ${req.method} ${req.path}`);
  next();
});

// Health check — bewust vóór de auth-middleware, zodat je bereikbaarheid
// simpel kunt testen (bijv. in de browser op je telefoon).
// Openbaar alleen { ok: true }; details met de kop x-health-key (zie src/abuse-guard.js).
app.get('/health', healthRoute(() => ({ model: MODEL, fotoEffort: PHOTO_EFFORT.effort, kennisSite: siteBase(), ...dailyCaps.status(), opruiming: opruimStatus })));

// Op welke site staan de producten (sinds november 2026 eazy-fix.nl/de)? De widget
// haalt dit op om productnamen te linken; komt uit de kennis, dus één nieuwe pull
// bij een adreswijziging volstaat. Vóór de auth-middleware: geen gevoelige info.
app.get('/api/site', (_, res) => res.json({ site: siteBase() }));

// Favicon: stilletjes afhandelen vóór de auth-middleware, anders geeft de
// auto-request van browsers/clients een storende 401 in de console.
app.get('/favicon.ico', (_, res) => res.status(204).end());

// Toegangsbewijs voor de chatpagina (zie src/abuse-guard.js). Afdwingen alleen met
// WEB_TOKEN_VERPLICHT=1; de native app gebruikt APP_SECRET.
const webTokens = makeWebTokens();
const WEB_TOKEN_VERPLICHT = process.env.WEB_TOKEN_VERPLICHT === '1';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
// Inbouwversie voor de website (iframe in eazy-fix.nl/de, JKC): zelfde pagina als de
// testpagina, met frame-ancestors zodat alleen de eigen sites hem mogen inlijsten.
app.get('/', embedRoute(allowedOrigins, PUBLIC_DIR, webTokens));
app.get('/index.html', embedRoute(allowedOrigins, PUBLIC_DIR, webTokens));
app.get('/embed', embedRoute(allowedOrigins, PUBLIC_DIR, webTokens));

// Vaste bestanden mogen in de browsercache: het lettertype een jaar (bestandsnaam verandert
// bij een nieuwe versie), plaatjes een week. HTML en scripts niet; de chatpagina zelf komt
// via embedRoute met no-store (review design 13-11-2026, punt 15).
function staticCache(res, filePath) {
  if (/[\\/]fonts[\\/][^\\/]+\.woff2$/i.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  else if (/\.(png|jpe?g|webp|svg|ico)$/i.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=604800');
}

// Test-chatvenster: statische pagina, bewust vóór de auth-middleware zodat
// de pagina zelf zonder sleutel laadt (de API-calls sturen de sleutel mee).
app.use(frameGuard(allowedOrigins)); // statische pagina's alleen in te lijsten door de eigen sites
app.use(express.static('public', { setHeaders: staticCache }));

// Toegang tot /api: de native app met APP_SECRET (x-app-key), de chatpagina met een
// geldig toegangsbewijs (x-web-token). Zolang WEB_TOKEN_VERPLICHT niet aan staat geldt
// alleen de oude regel (APP_SECRET, als die gezet is) en wordt een ontbrekend bewijs
// alleen geteld in het logboek.
app.use((req, res, next) => {
  const appSecret = process.env.APP_SECRET;
  const metSleutel = Boolean(appSecret) && req.headers['x-app-key'] === appSecret;
  const metBewijs = webTokens.verify(req.headers['x-web-token'], req.ip);
  if (WEB_TOKEN_VERPLICHT) {
    if (metSleutel || metBewijs) return next();
    return res.status(401).json({ error: 'Lade die Seite neu und versuch es noch einmal.' });
  }
  if (appSecret && !metSleutel) return res.status(401).json({ error: 'Unauthorized' });
  if (!metBewijs && !metSleutel) console.log(`  (zonder toegangsbewijs: ${req.method} ${req.path})`);
  next();
});

// POST /api/analyze-image — vision analyse (1 of meerdere foto's)
app.post('/api/analyze-image', async (req, res) => {
  let images = [];
  if (Array.isArray(req.body.images)) {
    images = req.body.images;
  } else if (req.body.base64 && req.body.mimeType) {
    images = [{ base64: req.body.base64, mimeType: req.body.mimeType }];
  }

  if (images.length === 0) {
    return res.status(400).json({ error: 'images-Array (oder base64+mimeType) erforderlich' });
  }
  if (images.length > MAX_IMAGES_PER_MESSAGE) {
    return res.status(400).json({ error: `Max ${MAX_IMAGES_PER_MESSAGE} Fotos pro Anfrage` });
  }
  for (const img of images) {
    if (!img || typeof img.base64 !== 'string' || !VALID_IMAGE_TYPES.includes(img.mimeType)) {
      return res.status(400).json({ error: 'Ungültiges Foto: base64 + unterstützter mimeType nötig (jpeg/png/gif/webp)' });
    }
  }

  // Bewaar de ingestuurde foto('s) in Supabase Storage en log de chat-regel met
  // de publieke URLs (fire-and-forget; nooit blokkerend, draait alleen als
  // Supabase geconfigureerd is). Zo zijn de foto's terug te zien in Supabase.
  const conversationId = req.body.conversationId || null;
  // Optionele bijschrift-tekst: de gebruiker stuurde foto én vraag in één beurt.
  // Zonder dit werd de vraag genegeerd (en gaf de frontend een tweede los antwoord).
  const caption = typeof req.body.caption === 'string' ? req.body.caption.trim().slice(0, 2000) : '';
  function persistPhoto(answer) {
    if (!feedbackEnabled()) return;
    uploadChatImages({ conversation_id: conversationId, images })
      .then((image_urls) => logChat({ conversation_id: conversationId, question: caption ? '[foto] ' + caption : '[foto]', answer, image_urls }))
      .catch((e) => console.error('Foto-log mislukt:', e.message));
  }

  // VEILIGHEIDSGRENS, vóór alle foto-analyse. De regel in IMAGE_ANALYSIS_PROMPT
  // vuurt pas in pass 2, maar bij "geen hout" of een onduidelijke foto keert deze
  // handler al ná pass 1 terug en draait pass 2 nooit. Een noodsignaal in het
  // bijschrift zou dan onbeantwoord blijven. Deze check staat daarom vóór de
  // eerste modelcall en kost geen tokens.
  if (containsDistressSignal(caption)) {
    const reply = distressReply();
    console.log('Foto met noodsignaal in bijschrift: doorverwezen naar Telefonseelsorge, geen analyse.');
    if (feedbackEnabled()) {
      logChat({
        conversation_id: conversationId,
        question: '[foto] [noodsignaal, bijschrift niet gelogd]',
        answer: reply,
        image_urls: [],
      }).catch(() => {});
    }
    return res.json({ content: reply, flow: null, productIds: [], products: [], usage: null });
  }

  // Productfoto (verpakking/koker) i.p.v. houtschade: niet afwijzen met "geen
  // hout", maar de productvraag gewoon beantwoorden met de normale assistent
  // plus kennisbank-context.
  async function runProductAnswer(imageBlocks, caption) {
    const { system } = buildChatContext(caption || 'EAZYFIX Produkt', { context: parseContext(req.body.context) });
    const userText = caption
      ? `Auf dem Foto ist ein EAZYFIX® Produkt (Verpackung, Kartusche oder Etikett), kein Holzschaden. Der Nutzer fragt: "${caption}". Beantworte diese Produktfrage. Kannst du etwas allein von der Verpackung nicht mit Sicherheit sagen (etwa das genaue Haltbarkeitsdatum oder die Chargennummer), verweise darauf, wo das auf der Verpackung steht, und frag es bei Bedarf nach.`
      : 'Auf dem Foto ist ein EAZYFIX® Produkt (Verpackung, Kartusche oder Etikett), kein Holzschaden. Sag kurz, welches Produkt du siehst, und frag, was der Nutzer dazu wissen möchte.';
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 8000, // denk-tokens tellen mee in max_tokens (port RC-DE feedback #27)
      output_config: { effort: 'medium' }, // Opus 5.5 denkt altijd adaptief; stand expliciet
      ...REQUEST_DEFAULTS,
      system,
      messages: [{ role: 'user', content: [...imageBlocks, { type: 'text', text: userText }] }],
    });
    const textBlock = response.content.find((b) => b.type === 'text');
    return { content: textBlock ? textBlock.text : '', usage: response.usage };
  }

  try {
    const imageBlocks = images.map(img => ({
      type: 'image',
      source: { type: 'base64', media_type: img.mimeType, data: img.base64 },
    }));
    // Tekst-geschiedenis van het lopende gesprek (zonder foto's: te zwaar en pass-1
    // diagnosticeert per foto). Zo gaat pass 2 door op eerder besproken schade i.p.v.
    // elke foto los te behandelen.
    const priorMessages = sanitizePriorText(req.body.messages);

    // Prompt-opbouw: één vs. meerdere foto's, lopend gesprek als aanvulling, en het
    // optionele bijschrift (foto + vraag in één beurt → één antwoord). Puur helper,
    // zodat dit contract getest is (zie test/image-diagnose.test.js).
    const promptText = buildAnalysisPrompt({
      imageCount: images.length,
      hasPrior: priorMessages.length > 0,
      caption,
    });

    // Pass 1: snelle, goedkope, gestructureerde JSON-diagnose. Bepaalt of de
    // foto bruikbaar is en levert gerichte zoektermen voor de kennisbank.
    let diagnose = null;
    try {
      const diagResp = await anthropic.messages.create({
        model: MODEL,
        max_tokens: 1024,
        output_config: { effort: 'low' },
        ...REQUEST_DEFAULTS,
        system: IMAGE_DIAGNOSE_PROMPT,
        messages: [{ role: 'user', content: [...imageBlocks, { type: 'text', text: buildDiagnosePrompt({ caption }) }] }],
      });
      const diagText = (diagResp.content.find((b) => b.type === 'text') || {}).text || '';
      diagnose = parseDiagnose(diagText);
    } catch (e) {
      console.error('Pass-1 diagnose mislukt, val terug op een-pass:', e.message);
    }

    // Pass 1 technisch mislukt: eerlijke storingsmelding in plaats van een ongecontroleerde
    // analyse. Zonder deze tak verviel de materiaal-check en kon steen als houtrot langskomen.
    if (!diagnose) {
      const reply = analyseFoutReply();
      persistPhoto(reply);
      return res.json({ content: reply, flow: null, productIds: [], products: [], usage: null });
    }

    // Foto onduidelijk: vraag om een betere foto in plaats van te gokken. Staat BEWUST
    // vóór de product- en hout-check (zelfde volgorde als analyseFases): op een onscherpe
    // foto mag geen stellig "product" of "geen hout" komen. Kunnen we de foto niet goed
    // zien, dan is "stuur een betere foto" de enige eerlijke uitkomst.
    if (diagnose && !diagnose.duidelijk) {
      const reply = unclearReply(diagnose);
      persistPhoto(reply);
      return res.json({ content: reply, flow: null, productIds: [], products: [], usage: null });
    }

    // Productfoto (koker/verpakking) met een productvraag: niet als "geen hout"
    // afwijzen, maar de vraag beantwoorden. Staat vóór de hout-check, want een
    // productfoto is per definitie geen houtschade.
    if (diagnose && diagnose.isProduct) {
      const out = await runProductAnswer(imageBlocks, caption);
      persistPhoto(out.content);
      return res.json({ content: out.content, flow: null, productIds: [], products: productsInText(out.content), usage: out.usage });
    }

    // Geen hout (steen/metselwerk/beton/metaal/...): buiten scope, geen gok.
    if (diagnose && !diagnose.isHout && !isMauerMaterial(diagnose.materiaal)) {
      const reply = nietHoutReply(diagnose, images.length);
      persistPhoto(reply);
      return res.json({ content: reply, flow: null, productIds: [], products: [], usage: null });
    }

    // Scherpe foto zonder zichtbare beschadiging: eerlijk zeggen, niets verzinnen.
    if (diagnose && diagnose.schadeZichtbaar === false) {
      const reply = geenSchadeReply(images.length);
      persistPhoto(reply);
      return res.json({ content: reply, flow: null, productIds: [], products: [], usage: null });
    }

    // Geldige diagnose: haal gericht kennisbank-context op en geef een hint mee.
    // Mislukte diagnose: lege context, dan mag het model in pass-2 zelf
    // zoek_kennis aanroepen (oude een-pass-gedrag als vangnet).
    let kennisContext = '';
    let hint = '';
    if (diagnose) {
      kennisContext = searchContext(buildRagQuery(diagnose, caption), 3);
      hint = `\n\nVorläufige Diagnose (nutze als Hinweis, prüfe selbst am Foto): Schaden scheint ${diagnose.schadeType || 'unbekannt'}${diagnose.ernst && diagnose.ernst !== 'onbekend' ? `, Schweregrad ${diagnose.ernst}` : ''}.` + mauerHinweis(diagnose);
    }

    // Pass 2: het warme, volledige analyse-antwoord. zoek_kennis blijft als
    // vangnet beschikbaar; de opgehaalde context staat al in de system-prompt.
    // Videokaartjes bij de foto-analyse (port eazyfix-bot): de backend kiest, het model
    // verzint nooit een URL. "wie reparieren" erbij: de videomatcher eist een
    // hoe-/reparatiewoord en een foto-analyse is per definitie een reparatievraag.
    const videos = diagnose ? relevantVideos(videoQuery(diagnose, caption), { limit: 2 }) : [];
    const system = [{ type: 'text', text: IMAGE_ANALYSIS_PROMPT }];
    if (kennisContext) system.push({ type: 'text', text: kennisContext });
    const siteNote = contextNote(parseContext(req.body.context));
    if (siteNote) system.push({ type: 'text', text: siteNote });
    system.push({ type: 'text', text: fotoVideoNote(videos) });
    system.push({ type: 'text', text: FOTO_LENGTE_REGEL }); // als laatste blok

    const { text: raw, usage } = await runWithTools(
      [...priorMessages, { role: 'user', content: [...imageBlocks, { type: 'text', text: promptText + hint }] }],
      {
        model: MODEL,
        system,
        maxTokens: 16000, // niet-streamend: ruim maar onder de SDK-timeout (port RC-DE feedback #27)
        extra: { output_config: PHOTO_EFFORT }, // fotodiagnose: standaard high, zie src/model.js (FOTO_EFFORT)
        onTool: logTool,
      }
    );

    // Machine-tags (FLOW / PRODUCTS) strippen en uitlezen. Vangt zowel de nette
    // trailing-regels als de gelekte parenthese-vorm "(flow: … · producten: …)".
    const { text: getagd, flow, productIds } = stripTags(raw);
    const text = stripMarkdown(getagd); // vangnet, zie src/model.js

    persistPhoto(text);
    res.json({ content: text, flow, productIds, products: productsInText(text), videos: kiesFotoVideos(text, videos), usage });
  } catch (err) {
    console.error('Image analysis error:', err.message);
    if (err.status === 401) return res.status(502).json({ error: 'Invalid API key' });
    // Anthropic 400 = foto onbruikbaar (te klein, corrupt, niet te decoderen).
    // Niet de server stuk: laat de app om een betere foto vragen.
    if (isLimietFout(err)) return res.status(503).json({ error: LIMIET_MELDING });
    if (err.status === 400) {
      res.locals.modelGebruikt = true; // het model is aangeroepen: blijft meetellen voor het dagplafond
      return res.status(400).json({ error: 'Dieses Foto kann ich nicht verwenden. Schick bitte ein schärferes Foto bei gutem Tageslicht.' });
    }
    if (err.status === 429) return res.status(429).json({ error: friendlyError(err) });
    res.status(500).json({ error: friendlyError(err) });
  }
});

// POST /api/analyze-image/stream, zelfde analyse als /api/analyze-image, maar als
// SSE. Zendt fase-events (foto/schade/kennisbank/advies) op echte mijlpalen, streamt
// pass 2 woord voor woord (met dezelfde tool-lus als vangnet als de niet-streaming
// handler via runWithTools), en houdt de verbinding open met een heartbeat tijdens
// de stille denk-pauze van pass 2 (anders kapt een tussenliggende proxy een lange
// stille stream af). De oude /api/analyze-image blijft ongewijzigd als fallback.
app.post('/api/analyze-image/stream', async (req, res) => {
  const images = Array.isArray(req.body.images) ? req.body.images : [];
  if (images.length === 0) {
    return res.status(400).json({ error: 'images-Array (oder base64+mimeType) erforderlich' });
  }
  if (images.length > MAX_IMAGES_PER_MESSAGE) {
    return res.status(400).json({ error: `Max ${MAX_IMAGES_PER_MESSAGE} Fotos pro Anfrage` });
  }
  for (const img of images) {
    if (!img || typeof img.base64 !== 'string' || !VALID_IMAGE_TYPES.includes(img.mimeType)) {
      return res.status(400).json({ error: 'Ungültiges Foto: base64 + unterstützter mimeType nötig (jpeg/png/gif/webp)' });
    }
  }
  const conversationId = req.body.conversationId || null;
  const caption = typeof req.body.caption === 'string' ? req.body.caption.trim().slice(0, 2000) : '';
  const priorMessages = sanitizePriorText(req.body.messages);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  // Heartbeat: SSE-commentaarregel elke 10s, houdt de verbinding open tijdens de
  // denk-pauze van pass 2. Een commentaarregel (begint met ':') negeert de client.
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 10000);
  // Stopt de modelstream als de klusser de pagina sluit. BEWUST res.on('close'),
  // niet req.on('close'): dat laatste vuurt ook bij een normale, voltooide
  // request/response-cyclus en zou de stream dan meteen weer afbreken.
  const abort = new AbortController();
  res.on('close', () => { abort.abort(); clearInterval(heartbeat); });

  // Verzamelt het volledige antwoord voor de fire-and-forget foto-log achteraf.
  let volledig = '';
  const logStraks = () => {
    if (!volledig || !feedbackEnabled()) return;
    uploadChatImages({ conversation_id: conversationId, images })
      .then((image_urls) => logChat({ conversation_id: conversationId, question: caption ? '[foto] ' + caption : '[foto]', answer: volledig, image_urls }))
      .catch((e) => console.error('Foto-log mislukt:', e.message));
  };
  // Streamt een kant-en-klaar antwoord als één tekst-event (voor de korte routes).
  const streamTekst = (tekst) => { volledig = tekst; send({ text: tekst }); };

  try {
    const imageBlocks = images.map(img => ({
      type: 'image',
      source: { type: 'base64', media_type: img.mimeType, data: img.base64 },
    }));

    // VEILIGHEIDSGRENS, vóór alle foto-analyse, net als de niet-streaming handler.
    // Geen fase-events; de foto's en het bijschrift worden hier bewust NIET gelogd.
    if (containsDistressSignal(caption)) {
      const reply = distressReply();
      console.log('Foto met noodsignaal in bijschrift: doorverwezen naar Telefonseelsorge, geen analyse.');
      if (feedbackEnabled()) {
        logChat({ conversation_id: conversationId, question: '[foto] [noodsignaal, bijschrift niet gelogd]', answer: reply, image_urls: [] }).catch(() => {});
      }
      send({ text: reply });
      send({ done: true, wenselijkeFotos: [] });
      return res.end();
    }

    // Fase 1: foto bekijken.
    send({ phase: 'foto' });

    // Pass 1: snelle, goedkope, gestructureerde JSON-diagnose. Eén poging, net als
    // de niet-streaming handler: mislukt pass 1, dan loopt pass 2 hieronder door
    // met lege kennis-context en mag het model zelf zoek_kennis aanroepen (oude
    // een-pass-gedrag als vangnet, zie image-diagnose.js analyseFases).
    let diagnose = null;
    try {
      const diagResp = await anthropic.messages.create({
        model: MODEL,
        max_tokens: 1024,
        output_config: { effort: 'low' },
        ...REQUEST_DEFAULTS,
        system: IMAGE_DIAGNOSE_PROMPT,
        messages: [{ role: 'user', content: [...imageBlocks, { type: 'text', text: buildDiagnosePrompt({ caption }) }] }],
      }, { signal: abort.signal });
      const diagText = (diagResp.content.find((b) => b.type === 'text') || {}).text || '';
      diagnose = parseDiagnose(diagText);
    } catch (e) {
      if (abort.signal.aborted) throw e;
      console.error('Pass-1 diagnose mislukt, val terug op een-pass:', e.message);
    }

    // Fase 2: schade bepaald.
    send({ phase: 'schade' });

    // Pass 1 technisch mislukt: eerlijke storingsmelding, geen verzoek om een betere foto
    // en geen ongecontroleerde analyse (de materiaal-check zou dan wegvallen).
    if (!diagnose) {
      const reply = analyseFoutReply();
      streamTekst(reply); send({ done: true, wenselijkeFotos: [] }); logStraks(); return res.end();
    }

    const plan = analyseFases(diagnose);
    if (plan.route === 'unclear') { streamTekst(unclearReply(diagnose)); send({ done: true, wenselijkeFotos: [] }); logStraks(); return res.end(); }
    if (plan.route === 'niethout') { streamTekst(nietHoutReply(diagnose, images.length)); send({ done: true, wenselijkeFotos: [] }); logStraks(); return res.end(); }
    if (plan.route === 'geenschade') { streamTekst(geenSchadeReply(images.length)); send({ done: true, wenselijkeFotos: [] }); logStraks(); return res.end(); }
    if (plan.route === 'product') {
      // Productvraag: gewone assistent plus kennisbank-context, in één antwoord.
      const { system } = buildChatContext(caption || 'EAZYFIX Produkt', { context: parseContext(req.body.context) });
      const userText = caption
        ? `Auf dem Foto ist ein EAZYFIX® Produkt (Verpackung, Kartusche oder Etikett), kein Holzschaden. Der Nutzer fragt: "${caption}". Beantworte diese Produktfrage. Kannst du etwas allein von der Verpackung nicht mit Sicherheit sagen (etwa das genaue Haltbarkeitsdatum oder die Chargennummer), verweise darauf, wo das auf der Verpackung steht, und frag es bei Bedarf nach.`
        : 'Auf dem Foto ist ein EAZYFIX® Produkt (Verpackung, Kartusche oder Etikett), kein Holzschaden. Sag kurz, welches Produkt du siehst, und frag, was der Nutzer dazu wissen möchte.';
      const resp = await anthropic.messages.create({
        model: MODEL,
        max_tokens: 8000, // denk-tokens tellen mee in max_tokens (port RC-DE feedback #27)
        output_config: { effort: 'medium' }, // Opus 5.5 denkt altijd adaptief; stand expliciet
        ...REQUEST_DEFAULTS,
        system,
        messages: [{ role: 'user', content: [...imageBlocks, { type: 'text', text: userText }] }],
      }, { signal: abort.signal });
      const tekst = (resp.content.find((b) => b.type === 'text') || {}).text || '';
      streamTekst(tekst); send({ done: true, wenselijkeFotos: [] }); logStraks(); return res.end();
    }

    // Advies-pad: fase 3, kennisbank vooraf ophalen als hint. Mislukte diagnose:
    // lege context en hint, dan mag het model in pass 2 zelf zoek_kennis aanroepen.
    send({ phase: 'kennisbank' });
    const promptText = buildAnalysisPrompt({ imageCount: images.length, hasPrior: priorMessages.length > 0, caption });
    let kennisContext = '';
    let hint = '';
    if (diagnose) {
      kennisContext = searchContext(buildRagQuery(diagnose, caption), 3);
      hint = `\n\nVorläufige Diagnose (nutze als Hinweis, prüfe selbst am Foto): Schaden scheint ${diagnose.schadeType || 'unbekannt'}${diagnose.ernst && diagnose.ernst !== 'onbekend' ? `, Schweregrad ${diagnose.ernst}` : ''}.` + mauerHinweis(diagnose);
    }

    // Fase 4: advies opstellen, pass 2 als stream met dezelfde tool-lus als de
    // niet-streaming handler (zoek_kennis blijft als vangnet beschikbaar).
    send({ phase: 'advies' });
    const videos = diagnose ? relevantVideos(videoQuery(diagnose, caption), { limit: 2 }) : [];
    const system = [{ type: 'text', text: IMAGE_ANALYSIS_PROMPT }];
    if (kennisContext) system.push({ type: 'text', text: kennisContext });
    const siteNote = contextNote(parseContext(req.body.context));
    if (siteNote) system.push({ type: 'text', text: siteNote });
    if (req.body.keuzes === true) system.push({ type: 'text', text: KEUZE_REGEL }); // nur Webchat
    system.push({ type: 'text', text: fotoVideoNote(videos) });
    system.push({ type: 'text', text: FOTO_LENGTE_REGEL }); // als laatste blok

    let convo = [...priorMessages, { role: 'user', content: [...imageBlocks, { type: 'text', text: promptText + hint }] }];
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      // Ruim budget: bij adaptief denken tellen de denk-tokens MEE in max_tokens; met
      // 8000 op xhigh kapte het model bij de RC-DE-bot de zichtbare tekst af midden in
      // een zin (stop_reason 'max_tokens', feedback DE #27, 25-08-2026).
      const stream = anthropic.messages.stream({
        model: MODEL,
        max_tokens: 32000,
        output_config: PHOTO_EFFORT, // fotodiagnose: standaard high, zie src/model.js (FOTO_EFFORT)
        ...REQUEST_DEFAULTS,
        system,
        tools: CHAT_TOOLS,
        messages: convo,
      }, { signal: abort.signal });

      let roundText = '';
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          roundText += event.delta.text;
          volledig += event.delta.text;
          send({ text: event.delta.text });
        }
      }
      const final = await stream.finalMessage();
      if (final.stop_reason !== 'tool_use') break;
      // Tool-ronde: geen aankondigingstekst getoond (de fase-events dekken dat al).
      const toolResults = await Promise.all(
        final.content
          .filter((b) => b.type === 'tool_use')
          .map(async (b) => {
            logTool(b.name, b.input);
            return { type: 'tool_result', tool_use_id: b.id, content: await runTool(b.name, b.input, {}) };
          })
      );
      convo = [...convo, { role: 'assistant', content: final.content }, { role: 'user', content: toolResults }];
    }

    // Defensief tegen tag-lek (PRODUCTS:/FLOW:), zelfde aanpak als /api/chat/stream:
    // deze regels horen NOOIT zichtbaar te blijven. Strip ze pas als de volledige
    // tekst binnen is en corrigeer de client met een reset plus de schone tekst.
    const { text: getagd, flow, productIds } = stripTags(volledig);
    const cleaned = stripMarkdown(getagd); // vangnet tegen vet/opsommingstekens, zie src/model.js
    if (cleaned !== volledig) {
      send({ reset: true });
      send({ text: cleaned });
      volledig = cleaned;
    }
    // Geef flow/productIds/products mee in het slot, net als de niet-streaming
    // /api/analyze-image, zodat de app de productaanbevelingen en de flow-knop ook
    // na een streaming-analyse toont.
    send({ done: true, geanalyseerd: true, wenselijkeFotos: [], flow, productIds, products: productsInText(cleaned), videos: kiesFotoVideos(cleaned, videos) });
    logStraks();
    res.end();
  } catch (err) {
    if (!abort.signal.aborted) {
      console.error('Foto-stream-fout:', err.message);
      send({ error: friendlyError(err) });
    }
    res.end();
  } finally {
    clearInterval(heartbeat);
  }
});

// POST /api/chat — non-streaming
app.post('/api/chat', async (req, res) => {
  // Het model kiest de server; een `model` in de aanvraag wordt genegeerd.
  const { messages } = req.body;
  const geo = roundGeo(req.body.geo); // afgerond op ongeveer een kilometer

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages-Array erforderlich' });
  }
  for (const m of messages) {
    if (!m || typeof m !== 'object' || !['user', 'assistant'].includes(m.role) || !validateContent(m.content)) {
      return res.status(400).json({ error: 'Ungültiges Nachrichtenformat' });
    }
  }
  if (messageTooLong(messages)) return res.status(400).json({ error: MESSAGE_TOO_LONG });
  // Nieuwe foto's in het chatkanaal tellen mee voor het fotoplafond van de dag.
  if (newChatImages(messages) > 0) {
    const vol = dailyCaps.countChatPhotos(req);
    if (vol) return res.status(429).json({ error: vol });
  }
  // Alleen de laatste beurten gaan naar het model (grens op omvang en kosten).
  const gesprek = limitConversation(messages);

  try {
    const convo = gesprek.map(m => ({ role: m.role, content: toAnthropicContent(m.content) }));
    const { text, usage, videos } = await runChat(convo, {
      geo,
      context: parseContext(req.body.context),
      onTool: logTool,
    });
    res.json({ content: text, products: productsInText(text), videos: videos || [], usage });
  } catch (err) {
    console.error('Anthropic error:', err.message);
    if (err.status === 401) return res.status(502).json({ error: 'Invalid API key' });
    if (err.status === 429) return res.status(429).json({ error: friendlyError(err) });
    res.status(500).json({ error: friendlyError(err) });
  }
});

// POST /api/chat/stream — streaming (SSE)
app.post('/api/chat/stream', async (req, res) => {
  // Het model kiest de server; een `model` in de aanvraag wordt genegeerd.
  const { messages, conversationId } = req.body;
  const geo = roundGeo(req.body.geo); // afgerond op ongeveer een kilometer

  // Volledige validatie vóór de SSE-headers, zodat ongeldige invoer net als
  // /api/chat een echte HTTP 400 krijgt (en niet een 200 met SSE-fout).
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages-Array erforderlich' });
  }
  for (const m of messages) {
    if (!m || typeof m !== 'object' || !['user', 'assistant'].includes(m.role) || !validateContent(m.content)) {
      return res.status(400).json({ error: 'Ungültiges Nachrichtenformat' });
    }
  }
  if (messageTooLong(messages)) return res.status(400).json({ error: MESSAGE_TOO_LONG });
  // Nieuwe foto's in het chatkanaal tellen mee voor het fotoplafond van de dag.
  if (newChatImages(messages) > 0) {
    const vol = dailyCaps.countChatPhotos(req);
    if (vol) return res.status(429).json({ error: vol });
  }
  // Alleen de laatste beurten gaan naar het model (grens op omvang en kosten).
  const gesprek = limitConversation(messages);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  // Sluit de bezoeker de pagina, dan stopt ook de aanvraag bij het model (anders
  // rekent het model door voor een antwoord dat niemand meer leest). Port NL 6bf3328.
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });

  try {
    let convo = gesprek.map(m => ({ role: m.role, content: toAnthropicContent(m.content) }));
    let fullText = '';
    // Winkelkaartjes: alleen als de webchat ze kan tonen (vlag kaarten in de aanvraag).
    const kaarten = req.body.kaarten === true;
    let winkels = null;

    // Tekst van het laatste user-bericht (voor kennis-injectie en videolinks).
    const userText = lastUserMessageText(messages);

    // System-context + videokeuze via de GEDEELDE builder, zodat de streaming-route
    // exact dezelfde persona, kennisinjectie, videokeuze en geo-hint gebruikt als
    // het non-streaming /api/chat-pad (geen drift in guardrails).
    const { system, videos } = buildChatContext(userText, { geo, context: parseContext(req.body.context) });
    // Auswahlknöpfe nur für den Webchat, der danach fragt (Port eazyfix-bot 99124e3).
    if (req.body.keuzes === true) system.push({ type: 'text', text: KEUZE_REGEL });

    // Tool-use-lus met streaming: stream tekst-deltas per ronde naar de client.
    // Blijkt een ronde toch een tool-aanroep te zijn, dan was die tekst slechts
    // een aankondiging ("even kijken in de kennisbank...") — die hoort de klusser
    // niet te zien. We sturen dan een `reset` zodat de client de tussen-tekst wist;
    // alleen de tekst van de laatste (niet-tool) ronde blijft staan.
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const stream = anthropic.messages.stream({
        model: MODEL,
        max_tokens: 8000,
        system,
        tools: CHAT_TOOLS,
        messages: convo,
        output_config: CHAT_EFFORT, // zelfde denkstand als runWithTools (src/model.js)
        ...REQUEST_DEFAULTS,
      }, { signal: abort.signal });

      let roundText = '';
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          roundText += event.delta.text;
          res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
        }
      }

      const final = await stream.finalMessage();
      if (isRefusal(final)) {
        // Weigering door de veiligheidsfilter (ook na het server-side vangnet):
        // nette zin in plaats van een lege bubbel; zelfde tekst als runWithTools.
        if (roundText) res.write(`data: ${JSON.stringify({ reset: true })}\n\n`);
        res.write(`data: ${JSON.stringify({ text: REFUSAL_TEXT })}\n\n`);
        fullText = REFUSAL_TEXT;
        break;
      }
      if (final.stop_reason !== 'tool_use') {
        // Echte antwoord-ronde: dit is de tekst die blijft staan.
        fullText = roundText;
        break;
      }
      // Tool-ronde: wis de zojuist getoonde aankondiging bij de client.
      if (roundText) res.write(`data: ${JSON.stringify({ reset: true })}\n\n`);
      // Laat de client weten dat de bot iets opzoekt (toont "momentje...").
      res.write(`data: ${JSON.stringify({ status: 'tool' })}\n\n`);
      const toolResults = await Promise.all(
        final.content
          .filter(b => b.type === 'tool_use')
          .map(async b => {
            logTool(b.name, b.input);
            if (b.name === 'find_verkooppunt' && kaarten) {
              const r = runVerkooppuntKaart(b.input);
              winkels = r.winkels;
              return { type: 'tool_result', tool_use_id: b.id, content: r.text };
            }
            return { type: 'tool_result', tool_use_id: b.id, content: await runTool(b.name, b.input, { geo }) };
          })
      );
      convo = [...convo, { role: 'assistant', content: final.content }, { role: 'user', content: toolResults }];
    }

    // Defensief tegen tag-lek: mocht het model onverhoopt tóch een machine-tag
    // in de zichtbare tekst zetten (PRODUCTS:/FLOW: of de gelekte parenthese-vorm),
    // dan strippen we die uit de volledige tekst en corrigeren we de client met
    // een reset + schone tekst. Triggert alleen als er echt iets te strippen valt.
    const cleaned = stripMarkdown(stripTags(fullText).text); // vangnet, zie src/model.js
    if (cleaned !== fullText) {
      res.write(`data: ${JSON.stringify({ reset: true })}\n\n`);
      res.write(`data: ${JSON.stringify({ text: cleaned })}\n\n`);
      fullText = cleaned;
    }

    // De webapp linkt productnamen inline in de antwoordtekst (linkifyProducts);
    // er is geen los productkaartje meer. Daarom sturen we GEEN products-payload
    // mee in de stream (die werd toch genegeerd). Zie ook /api/chat (non-stream),
    // dat products nog wél teruggeeft voor de eval-harnas.

    // Videokaartje (al op de vraag bepaald, zie boven).
    if (videos.length) res.write(`data: ${JSON.stringify({ videos })}\n\n`);
    if (winkels && winkels.length) res.write(`data: ${JSON.stringify({ winkels })}\n\n`);

    if (fullText && feedbackEnabled()) {
      logChat({
        conversation_id: conversationId || null,
        question: userText,
        answer: fullText,
      }).catch(e => console.error('Chatlog mislukt:', e.message));
    }

    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    if (abort.signal.aborted) { console.log('  chat afgebroken: bezoeker is weg'); return res.end(); }
    console.error('Stream error:', err.message);
    res.write(`data: ${JSON.stringify({ error: friendlyError(err) })}\n\n`);
    res.end();
  }
});

// Elk uur inhalen wat nog niet in Mailchimp staat (bijv. na een storing, of zodra de
// Duitse lijsten zijn ingesteld).
if (feedbackEnabled() && mailchimpEnabled()) {
  const inhalen = () => syncPending(syncLead)
    .then((r) => { if (r.open) console.log(`Mailchimp-sync: ${r.gelukt} van ${r.open} doorgezet`); })
    .catch((e) => console.error('Mailchimp-sync mislukt:', e.message));
  setTimeout(inhalen, 30 * 1000);
  setInterval(inhalen, 60 * 60 * 1000).unref();
}

// POST /api/lead — naam en e-mail na de gratis foto's. Geeft een token terug waarmee
// de chat de extra foto's mag gebruiken. Mailchimp volgt later (kolom mailchimp_synced).
app.post('/api/lead', async (req, res) => {
  const v = validateLead(req.body);
  if (!v.ok) return res.status(400).json({ error: v.error });
  const token = nieuwToken();
  if (feedbackEnabled()) {
    try {
      await saveLead({ ...v.row, token });
    } catch (e) {
      console.error('Lead opslaan mislukt:', e.message);
      return res.status(500).json({ error: 'Speichern hat nicht geklappt. Versuch es gleich noch einmal.' });
    }
  } else {
    console.warn('Lead niet opgeslagen: Supabase niet ingesteld.');
  }
  photoGate.register(token);
  if (feedbackEnabled() && mailchimpEnabled()) {
    syncPending(syncLead).catch((e) => console.error('Mailchimp-sync mislukt:', e.message));
  }
  console.log(`Lead ontvangen (nieuwsbrief: ${v.row.nieuwsbrief ? 'ja' : 'nee'})`);
  res.json({ token, extra: photoGate.limits.extra });
});

// POST /api/feedback/gesprek — oordeel over het hele gesprek (smiley + optionele
// opmerking) na "Gespräch beenden" in de widget. Eén oordeel per gesprek; het gesprek
// moet in het logboek staan (anders 404), zodat losse verzinsels niet in de tabel komen.
app.post('/api/feedback/gesprek', async (req, res) => {
  const result = validateGesprekFeedback(req.body);
  if (!result.ok) return res.status(400).json({ error: result.error });
  if (!feedbackEnabled()) {
    return res.status(503).json({ error: 'Feedback deaktiviert (keine Supabase-Konfiguration)' });
  }
  try {
    const uitkomst = await saveGesprekFeedback(result.value);
    if (!uitkomst.ok && uitkomst.reden === 'niet_gevonden') return res.status(404).json({ error: 'Gespräch nicht gefunden' });
    if (!uitkomst.ok && uitkomst.reden === 'al_beoordeeld') return res.status(409).json({ error: 'Gespräch wurde schon bewertet' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Gespreksbeoordeling opslaan mislukt:', err.message);
    res.status(502).json({ error: 'Bewertung konnte nicht gespeichert werden' });
  }
});

// POST /api/feedback — bewaar een beoordeling (duim op/neer + opmerking)
app.post('/api/feedback', async (req, res) => {
  const result = validateFeedback(req.body);
  if (!result.ok) return res.status(400).json({ error: result.error });
  if (!feedbackEnabled()) {
    return res.status(503).json({ error: 'Feedback deaktiviert (keine Supabase-Konfiguration)' });
  }
  try {
    await saveFeedback(result.value);
    res.json({ ok: true });
  } catch (err) {
    console.error('Feedback opslaan mislukt:', err.message);
    res.status(502).json({ error: 'Feedback konnte nicht gespeichert werden' });
  }
});

if (!process.env.ANTHROPIC_API_KEY) {
  console.error('✗ ANTHROPIC_API_KEY ontbreekt in backend/.env — AI-calls falen. Stop.');
  process.exit(1);
}

// Bewaartermijn: gesprekken, foto's, beoordelingen en formuliergegevens ouder dan
// BEWAARTERMIJN_DAGEN (standaard 365)
// dagelijks opruimen; eerste ronde een minuut na de start. Zie src/retentie.js.
// Uitkomst van de laatste ronde staat in /health (opruiming), zodat een storing opvalt.
const opruimStatus = { laatste: null, fout: null };
if (feedbackEnabled()) {
  const { opruimen } = require('./retentie');
  const ronde = () => opruimen()
    .then((r) => { opruimStatus.laatste = { op: new Date().toISOString(), dagen: r.days, gesprekken: r.gesprekken, beoordelingen: r.beoordelingen, leads: r.leads, fotos: r.fotos, gezien: r.gezien }; opruimStatus.fout = null; console.log(`Opruiming (${r.days} dagen): ${r.gesprekken} gesprekken, ${r.beoordelingen} beoordelingen, ${r.leads} inschrijvingen en ${r.fotos} foto's verwijderd`); })
    .catch((e) => { opruimStatus.fout = { op: new Date().toISOString(), melding: String(e.message).slice(0, 300) }; console.error('Opruiming mislukt:', e.message); });
  setTimeout(ronde, 60 * 1000).unref();
  setInterval(ronde, 24 * 60 * 60 * 1000).unref();
}

// Laatste middleware: nette melding bij een onverwachte fout (ook kapotte JSON).
app.use(errorHandler());

const server = app.listen(PORT, () => {
  console.log(`EAZYFIX API draait op http://localhost:${PORT}`);
  console.log(`Model:       ${MODEL}`);
  console.log(`Anthropic key: ${process.env.ANTHROPIC_API_KEY ? '✓ set' : '✗ missing'}`);
  console.log(`App secret:    ${process.env.APP_SECRET ? '✓ set' : '○ disabled'}`);
  console.log(`Web-token:     ${WEB_TOKEN_VERPLICHT ? '✓ verplicht' : '○ alleen uitgeven (WEB_TOKEN_VERPLICHT=1 om af te dwingen)'}`);
  console.log(`Telegram:      ${process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID ? '✓ set' : '○ disabled'}`);
  startKeepAlive();
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`✗ Poort ${PORT} al in gebruik (oud proces?). Vrijmaken:`);
    console.error(`    lsof -ti:${PORT} | xargs kill -9`);
  } else {
    console.error('✗ Serverfout:', err.message);
  }
  process.exit(1);
});
