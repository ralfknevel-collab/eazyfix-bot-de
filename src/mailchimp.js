// Mailchimp-koppeling voor het gegevensformulier in de chat.
//
// Sinds 4-12-2026 (verzoek Nina en JKC, mail 4-12-2026): alle contacten uit de chat gaan
// naar één lijst, "EAZYFIX Eindgebruikers" (ea313175e2), in plaats van de aparte lijsten
// "AI Chat" en de nieuwsbrieflijsten.
// - Labels (tags): "AI Chat" en "Land DE".
// - Veld TAAL = "DE": de nieuwsbrieven gaan per taal via de segmenten Taal NL en
//   Taal DE, die op dit veld zijn gebaseerd.
// - Nieuwsbriefvinkje aan: status "pending". Op deze lijst staat dubbele opt-in aan, dus
//   Mailchimp stuurt eerst een bevestigingsmail en zet het contact na de klik op
//   "Subscribed". Een bestaand contact dat al "subscribed" (of al "pending") is, blijft zo;
//   een eerder afgemeld contact krijgt opnieuw de bevestigingsmail.
// - Nieuwsbriefvinkje uit: "unsubscribed", maar alleen voor een nieuw contact
//   (status_if_new). Wie al ingeschreven is, wordt niet afgemeld.
//
// Instellingen: MAILCHIMP_API_KEY (verplicht, eindigt op "-usNN") en MAILCHIMP_LIST
// (standaard EAZYFIX Eindgebruikers).

const crypto = require('node:crypto');

const LIJST = 'ea313175e2'; // EAZYFIX Eindgebruikers
const LAND = 'DE';
const TAG = 'AI Chat';
const TAG_LAND = 'Land ' + LAND;
const STATUS_NIEUWSBRIEF = 'pending';
const STATUS_GEEN_NIEUWSBRIEF = 'unsubscribed';

function mailchimpEnabled(env = process.env) {
  return /^[0-9a-f]{32}-us\d+$/.test(env.MAILCHIMP_API_KEY || '');
}

function lijst(env = process.env) {
  return env.MAILCHIMP_LIST || LIJST;
}

function splitsNaam(naam) {
  const delen = String(naam || '').trim().split(/\s+/);
  return { FNAME: delen[0] || '', LNAME: delen.slice(1).join(' ') };
}

// Wat er voor één inschrijving naar Mailchimp gaat. Pure functie (testbaar).
function bouwAanmelding(row, env = process.env) {
  const { FNAME, LNAME } = splitsNaam(row.naam);
  const nieuwsbrief = row.nieuwsbrief === true;
  return {
    lijst: lijst(env),
    nieuwsbrief,
    status_if_new: nieuwsbrief ? STATUS_NIEUWSBRIEF : STATUS_GEEN_NIEUWSBRIEF,
    merge_fields: { FNAME, LNAME, TAAL: LAND },
    tags: [TAG, TAG_LAND],
  };
}

// Moet een BESTAAND contact opnieuw de bevestigingsmail krijgen? Alleen met het
// nieuwsbriefvinkje en als het nu niet al ingeschreven of in afwachting is.
function heraanmelden(nieuwsbrief, huidigeStatus) {
  return nieuwsbrief === true && !!huidigeStatus && huidigeStatus !== 'subscribed' && huidigeStatus !== 'pending';
}

function subscriberHash(email) {
  return crypto.createHash('md5').update(String(email).toLowerCase()).digest('hex');
}

async function mcFetch(pad, opts, env = process.env) {
  const key = env.MAILCHIMP_API_KEY;
  const dc = key.split('-').pop();
  const res = await fetch(`https://${dc}.api.mailchimp.com/3.0${pad}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from('x:' + key).toString('base64') },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = j.detail || j.title || ''; } catch {}
    const err = new Error(`Mailchimp ${res.status}: ${detail}`);
    err.status = res.status; // lead.js onderscheidt hiermee een afwijzing van een storing
    throw err;
  }
  return res;
}

// Huidige status van een contact, of null als het nog niet op de lijst staat.
async function huidigeStatus(lijstId, hash, env) {
  try {
    const res = await mcFetch(`/lists/${lijstId}/members/${hash}?fields=status`, { method: 'GET' }, env);
    const j = await res.json();
    return j.status || null;
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

// Zet één inschrijving in Mailchimp. Gooit bij een fout; de aanroeper logt die.
async function syncLead(row, env = process.env) {
  const hash = subscriberHash(row.email);
  const a = bouwAanmelding(row, env);
  const body = { email_address: row.email, status_if_new: a.status_if_new, merge_fields: a.merge_fields };
  if (a.nieuwsbrief && heraanmelden(true, await huidigeStatus(a.lijst, hash, env))) body.status = STATUS_NIEUWSBRIEF;
  await mcFetch(`/lists/${a.lijst}/members/${hash}`, { method: 'PUT', body: JSON.stringify(body) }, env);
  await mcFetch(`/lists/${a.lijst}/members/${hash}/tags`, {
    method: 'POST',
    body: JSON.stringify({ tags: a.tags.map((name) => ({ name, status: 'active' })) }),
  }, env);
}

module.exports = { LIJST, LAND, TAG, TAG_LAND, STATUS_NIEUWSBRIEF, STATUS_GEEN_NIEUWSBRIEF, mailchimpEnabled, lijst, splitsNaam, bouwAanmelding, heraanmelden, subscriberHash, syncLead };
