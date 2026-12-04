// Mailchimp: één lijst EAZYFIX Eindgebruikers (verzoek Nina en JKC, 4-12-2026).
const { test } = require('node:test');
const assert = require('node:assert');
const m = require('../src/mailchimp');

const KEY = ['0123456789abcdef', '0123456789abcdef'].join('') + '-us21'; // nep-sleutel in stukken (GitHub push protection)
const env = { MAILCHIMP_API_KEY: KEY };

test('mailchimpEnabled: alleen met een geldige sleutel', () => {
  assert.equal(m.mailchimpEnabled({}), false);
  assert.equal(m.mailchimpEnabled({ MAILCHIMP_API_KEY: 'onzin' }), false);
  assert.equal(m.mailchimpEnabled({ MAILCHIMP_API_KEY: KEY }), true);
});

test('splitsNaam: eerste woord voornaam, rest achternaam', () => {
  assert.deepEqual(m.splitsNaam('Piet'), { FNAME: 'Piet', LNAME: '' });
  assert.deepEqual(m.splitsNaam(' Jan van  Dijk '), { FNAME: 'Jan', LNAME: 'van Dijk' });
});

test('bouwAanmelding: lijst EAZYFIX Eindgebruikers, labels AI Chat + Land DE, veld TAAL', () => {
  assert.equal(m.lijst({}), 'ea313175e2');
  const zonder = m.bouwAanmelding({ naam: 'Jan de Vries', email: 'a@b.nl', nieuwsbrief: false }, {});
  assert.deepEqual(zonder, { lijst: 'ea313175e2', nieuwsbrief: false, status_if_new: 'unsubscribed', merge_fields: { FNAME: 'Jan', LNAME: 'de Vries', TAAL: 'DE' }, tags: ['AI Chat', 'Land DE'] });
  const met = m.bouwAanmelding({ naam: 'Jan de Vries', email: 'a@b.nl', nieuwsbrief: true }, {});
  assert.equal(met.status_if_new, 'pending');
  assert.equal(m.bouwAanmelding({ naam: 'X', nieuwsbrief: 'true' }, {}).status_if_new, 'unsubscribed', 'alleen echte true telt');
});

test('heraanmelden: alleen met vinkje en als het contact nu niet ingeschreven of in afwachting is', () => {
  assert.equal(m.heraanmelden(true, 'unsubscribed'), true);
  assert.equal(m.heraanmelden(true, 'subscribed'), false);
  assert.equal(m.heraanmelden(true, 'pending'), false);
  assert.equal(m.heraanmelden(true, null), false, 'nieuw contact: status_if_new regelt het');
  assert.equal(m.heraanmelden(false, 'unsubscribed'), false);
});

test('subscriberHash: md5 van het e-mailadres in kleine letters', () => {
  assert.equal(m.subscriberHash('A@B.nl'), m.subscriberHash('a@b.nl'));
  assert.match(m.subscriberHash('a@b.nl'), /^[0-9a-f]{32}$/);
});

// Nep-Mailchimp: antwoordt op GET met de opgegeven huidige status (null = 404).
async function draai(row, huidig) {
  const oud = global.fetch, verzoeken = [];
  global.fetch = async (url, opts) => {
    verzoeken.push({ url: String(url), method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    if (opts.method === 'GET') return huidig ? { ok: true, json: async () => ({ status: huidig }) } : { ok: false, status: 404, json: async () => ({ title: 'Resource Not Found' }) };
    return { ok: true, json: async () => ({}) };
  };
  try { await m.syncLead(row, env); } finally { global.fetch = oud; }
  return verzoeken;
}

test('syncLead: alleen de lijst EAZYFIX Eindgebruikers, nooit meer AI Chat of een nieuwsbrieflijst', async () => {
  const v = await draai({ naam: 'Test Persoon', email: 'test@voorbeeld.nl', nieuwsbrief: true }, null);
  for (const r of v) assert.match(r.url, /\/lists\/ea313175e2\/members\//);
  const tags = v.find((r) => r.url.endsWith('/tags'));
  assert.deepEqual(tags.body.tags, [{ name: 'AI Chat', status: 'active' }, { name: 'Land DE', status: 'active' }]);
});

test('syncLead: nieuw contact met vinkje = pending, zonder vinkje = unsubscribed, alleen als nieuw', async () => {
  let put = (await draai({ naam: 'A', email: 'a@b.nl', nieuwsbrief: true }, null)).find((r) => r.method === 'PUT').body;
  assert.equal(put.status_if_new, 'pending'); assert.equal(put.status, undefined);
  assert.equal(put.merge_fields.TAAL, 'DE');
  put = (await draai({ naam: 'A', email: 'a@b.nl', nieuwsbrief: false }, null)).find((r) => r.method === 'PUT').body;
  assert.equal(put.status_if_new, 'unsubscribed'); assert.equal(put.status, undefined);
});

test('syncLead: bestaand contact wordt nooit afgemeld en een ingeschreven contact niet opnieuw aangemeld', async () => {
  const zonder = await draai({ naam: 'A', email: 'a@b.nl', nieuwsbrief: false }, 'subscribed');
  assert.equal(zonder.some((r) => r.method === 'GET'), false, 'zonder vinkje geen status opvragen');
  assert.equal(zonder.find((r) => r.method === 'PUT').body.status, undefined);
  assert.equal((await draai({ naam: 'A', email: 'a@b.nl', nieuwsbrief: true }, 'subscribed')).find((r) => r.method === 'PUT').body.status, undefined);
  assert.equal((await draai({ naam: 'A', email: 'a@b.nl', nieuwsbrief: true }, 'pending')).find((r) => r.method === 'PUT').body.status, undefined);
  assert.equal((await draai({ naam: 'A', email: 'a@b.nl', nieuwsbrief: true }, 'unsubscribed')).find((r) => r.method === 'PUT').body.status, 'pending', 'eerder afgemeld + vinkje: opnieuw bevestigingsmail');
});
