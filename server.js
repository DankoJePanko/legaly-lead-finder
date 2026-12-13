const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '8765', 10);
const DATA_DIR = __dirname;
const INDEX_PATH = path.join(DATA_DIR, 'index.html');
const ENV_PATH = path.join(DATA_DIR, '.env');
const REG_JSON_PATH = path.join(DATA_DIR, 'registered_leads.json');
const REG_CSV_PATH = path.join(DATA_DIR, 'Zaevidovane_leady_Legaly.csv');

let savedApiKey = (process.env.GEMINI_API_KEY || '').trim();
if (!savedApiKey && fs.existsSync(ENV_PATH)) {
  const m = fs.readFileSync(ENV_PATH, 'utf8').match(/GEMINI_API_KEY\s*=\s*([^\r\n]+)/);
  if (m) savedApiKey = m[1].trim().replace(/^["']|["']$/g, '');
}

let activeModel = null;
let lastProbeLog = [];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// --- Helpers ---
function normalizeLeadName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(s\.r\.o\.|sro|a\.s\.|spol\.\s*s\s*r\.o\.|v\.o\.s\.|k\.s\.|z\.s\.|o\.p\.s\.)\b/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getDomainKey(url) {
  if (!url) return '';
  try {
    const u = /^https?:\/\//i.test(url) ? url : 'https://' + url;
    const h = new URL(u).hostname.toLowerCase().replace(/^www\./, '');
    if (['instagram.com', 'facebook.com', 'm.facebook.com', 'firmy.cz', 'mapy.cz', 'google.com'].includes(h)) return '';
    return h;
  } catch {
    return '';
  }
}

function getSocialKey(ig, fb) {
  for (const s of [ig, fb]) {
    if (!s) continue;
    const m1 = String(s).match(/(instagram\.com\/[a-zA-Z0-9._\-]+)/i);
    if (m1) return m1[1].toLowerCase();
    const m2 = String(s).match(/(facebook\.com\/(?:people\/[^/]+\/\d+|[a-zA-Z0-9.\-_]+))/i);
    if (m2) return m2[1].toLowerCase();
  }
  return '';
}

function testCzechIco(ico) {
  if (!/^\d{8}$/.test(ico)) return false;
  let sum = 0;
  for (let i = 0; i < 7; i++) sum += parseInt(ico[i], 10) * (8 - i);
  const mod = sum % 11;
  const check = mod === 0 ? 1 : mod === 1 ? 0 : 11 - mod;
  return check === parseInt(ico[7], 10);
}

function decodeHtml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripTags(html) {
  return decodeHtml(String(html || '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim();
}

async function safeFetchText(url, timeoutMs = 9000, extraHeaders = {}) {
  let currentUrl = url;
  const cookies = new Map();
  for (let hop = 0; hop < 8; hop++) {
    const cookieHeader = Array.from(cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    const headers = {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'cs-CZ,cs;q=0.9,en;q=0.8',
      ...extraHeaders
    };
    if (cookieHeader) headers['Cookie'] = cookieHeader;

    const resp = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });

    const setCookies = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const part = sc.split(';')[0];
      const eq = part.indexOf('=');
      if (eq > 0) cookies.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }

    if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
      currentUrl = new URL(resp.headers.get('location'), currentUrl).toString();
      continue;
    }

    if (!resp.ok) return { ok: false, status: resp.status, html: '', finalUrl: currentUrl };
    const html = await resp.text();
    return { ok: true, status: resp.status, html, finalUrl: currentUrl };
  }
  return { ok: false, status: 310, html: '', finalUrl: currentUrl };
}

// --- Shared Registered Leads (JSON + Excel CSV) ---
function loadRegisteredLeads() {
  try {
    if (!fs.existsSync(REG_JSON_PATH)) return [];
    const data = JSON.parse(fs.readFileSync(REG_JSON_PATH, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function csvCell(v) {
  return '"' + String(v == null ? '' : v).replace(/\r?\n/g, ' ').replace(/"/g, '""') + '"';
}

function buildExcelCsvBuffer(items) {
  const header = [
    'Datum zaevidovani', 'Nazev', 'Typ', 'Segment', 'Mesto', 'Adresa', 'Zdroje',
    'Skore (/10)', 'Kategorie', 'Umisteni', 'Interier', 'Exterier',
    'E-maily', 'Telefony', 'Web', 'Instagram', 'Facebook', 'Firmy.cz',
    'ICO', 'ARES firma', 'Pravni forma', 'Justice.cz', 'Google Maps',
    'Predmet e-mailu', 'Navrh e-mailu', 'Otvirak hovoru / DM'
  ].map(csvCell).join(';');

  const lines = [header];
  for (const r of items) {
    lines.push([
      r.savedAt, r.name, r.typ, r.segment, r.city, r.address, r.sources,
      r.icp_score, r.fit_category, r.placement, r.interior_eval, r.exterior_eval,
      r.emails, r.phones, r.website, r.instagram, r.facebook, r.firmyczUrl,
      r.ico, r.aresCompany, r.legalForm, r.justiceUrl, r.googleMapsUrl,
      r.emailSubject, r.emailBody, r.callOpener
    ].map(csvCell).join(';'));
  }
  return Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
}

function saveRegisteredLeads(items) {
  try {
    fs.writeFileSync(REG_JSON_PATH, JSON.stringify(items, null, 2), 'utf8');
    fs.writeFileSync(REG_CSV_PATH, buildExcelCsvBuffer(items));
  } catch {}
}

function findMatchingRegistered(nk, ico, dk, sk, regList) {
  for (const r of regList) {
    if (nk && r.key && r.key === nk) return r;
    if (ico && r.ico && r.ico === ico) return r;
    if (dk && r.domainKey && r.domainKey === dk) return r;
    if (sk && r.socialKey && r.socialKey === sk) return r;
  }
  return null;
}

function isLeadExcluded(lead, regList, localDismissed) {
  const nk = normalizeLeadName(lead.name);
  const dk = getDomainKey(lead.website);
  const sk = getSocialKey(lead.instagram, lead.facebook);
  if (findMatchingRegistered(nk, '', dk, sk, regList)) return true;
  for (const d of (localDismissed || [])) {
    if (nk && d.key && d.key === nk) return true;
    if (dk && d.domainKey && d.domainKey === dk) return true;
    if (sk && d.socialKey && d.socialKey === sk) return true;
  }
  return false;
}

// --- Discovery: Firmy.cz, Seznam.cz, OpenStreetMap ---
function isNoisyArtist(text) {
  return /(malíř\s*pokoj|malování\s*pokoj|malířské\s*práce|natěrač|antigraffiti|odstranění\s*graffiti|čištění\s*fasád|papírnictví|výtvarné\s*potřeby|základní\s*umělecká\s*škola|\bzuš\b|nehtové\s*studio|manikúra|pedikúra|kadeřnictví|kosmetika)/i.test(text);
}

async function discoverFirmycz(city, mode, segment) {
  const queries = mode === 'artist'
    ? ['mural art', 'graffiti na zakázku', 'malba na zeď']
    : segment === 'zdravotnictvi'
      ? ['zubní klinika', 'soukromá klinika']
      : segment === 'lifestyle'
        ? ['tetovací studio', 'fitness centrum']
        : segment === 'kancelare'
          ? ['architektonický ateliér', 'marketingová agentura']
          : ['kavárna', 'bistro restaurace'];

  const items = [];
  for (const q of queries) {
    for (const page of [1, 2]) {
      try {
        const u = `https://www.firmy.cz/?q=${encodeURIComponent(q + ' ' + city)}&page=${page}`;
        const r = await safeFetchText(u, 8000);
        if (!r.ok) continue;
        const ldMatches = r.html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
        for (const m of ldMatches) {
          try {
            const parsed = JSON.parse(m[1]);
            const arr = Array.isArray(parsed) ? parsed : (parsed['@graph'] || [parsed]);
            for (const node of arr) {
              const list = node.itemListElement || [node];
              for (const el of list) {
                const obj = el.item || el;
                if (!obj || !obj.name) continue;
                const name = String(obj.name).trim();
                const desc = String(obj.description || '').trim();
                if (mode === 'artist' && isNoisyArtist(`${name} ${desc}`)) continue;
                const addrObj = obj.address || {};
                const addr = [addrObj.streetAddress, addrObj.addressLocality].filter(Boolean).join(', ');
                items.push({
                  name,
                  segment: mode === 'artist' ? 'umelci' : segment,
                  address: addr || city,
                  website: (obj.sameAs && typeof obj.sameAs === 'string' && !obj.sameAs.includes('firmy.cz')) ? obj.sameAs : '',
                  phone: obj.telephone || '',
                  email: obj.email || '',
                  instagram: '',
                  facebook: '',
                  firmyczUrl: obj.url || '',
                  snippet: desc.slice(0, 260),
                  sources: ['Firmy.cz']
                });
              }
            }
          } catch {}
        }
      } catch {}
    }
  }
  return items;
}

async function discoverSeznam(city, mode, segment) {
  const queries = mode === 'artist'
    ? [
        `mural graffiti malba na zeď ${city}`,
        `street art muralista ${city} instagram.com`,
        `graffiti zakázky malba na zeď Ostrava`
      ]
    : [
        `${segment === 'zdravotnictvi' ? 'zubní klinika' : segment === 'lifestyle' ? 'tattoo fitness' : segment === 'kancelare' ? 'studio agentura' : 'kavárna bistro'} ${city} instagram.com`
      ];

  const items = [];
  for (const q of queries) {
    try {
      const r = await safeFetchText(`https://search.seznam.cz/?q=${encodeURIComponent(q)}`, 8000);
      if (!r.ok) continue;
      const linkMatches = r.html.matchAll(/<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi);
      for (const m of linkMatches) {
        const href = decodeHtml(m[1]);
        const title = stripTags(m[2]);
        if (!title || title.length < 3 || title.length > 90) continue;
        if (/(seznam\.cz|szn\.cz|wikipedia\.org|youtube\.com|tiktok\.com|pinterest\.|firmy\.cz|mapy\.cz|heureka\.cz|alza\.cz|idnes\.cz|novinky\.cz|denik\.cz)/i.test(href)) continue;
        if (mode === 'artist' && isNoisyArtist(`${title} ${href}`)) continue;

        const isIg = /instagram\.com\/[a-zA-Z0-9._\-]+/i.test(href) && !/instagram\.com\/(p|reel|explore|tags)\//i.test(href);
        const isFb = /facebook\.com\/[a-zA-Z0-9._\-]+/i.test(href) && !/facebook\.com\/(sharer|groups|watch|hashtag)/i.test(href);
        if (mode !== 'artist' && !isIg && !isFb) continue;

        const cleanName = title.replace(/\s*[\|•\-–]\s*(Instagram|Facebook|Photos|Mural|Graffiti).*$/i, '').replace(/\(@[^)]+\)/g, '').trim();
        if (cleanName.length < 2) continue;

        items.push({
          name: cleanName,
          segment: mode === 'artist' ? 'umelci' : segment,
          address: city,
          website: (!isIg && !isFb) ? href : '',
          phone: '',
          email: '',
          instagram: isIg ? href : '',
          facebook: isFb ? href : '',
          firmyczUrl: '',
          snippet: `Nalezeno přes Seznam.cz (${title})`,
          sources: [isIg ? 'Instagram' : isFb ? 'Facebook' : 'Web (Seznam)']
        });
      }
    } catch {}
  }
  return items;
}

async function discoverOsm(city, segment, limit) {
  const bboxMap = {
    'Ostrava': '49.75,18.14,49.89,18.35',
    'Karviná': '49.81,18.49,49.89,18.60',
    'Havířov': '49.74,18.38,49.82,18.49',
    'Frýdek-Místek': '49.64,18.30,49.72,18.41'
  };
  const bbox = bboxMap[city] || bboxMap['Ostrava'];
  const tagFilter = segment === 'zdravotnictvi'
    ? 'node["amenity"~"dentist|clinic|doctors"]'
    : segment === 'lifestyle'
      ? 'node["shop"~"tattoo|beauty|hairdresser"]'
      : segment === 'kancelare'
        ? 'node["office"]'
        : 'node["amenity"~"cafe|restaurant|bar"]';

  const q = `[out:json][timeout:10];(${tagFilter}(${bbox}););out body ${Math.min(limit * 2, 40)};`;
  try {
    const resp = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'LegalyLeadFinder/4.0' },
      body: 'data=' + encodeURIComponent(q),
      signal: AbortSignal.timeout(9000)
    });
    if (!resp.ok) return [];
    const data = await resp.json();
    const out = [];
    for (const el of (data.elements || [])) {
      const t = el.tags || {};
      if (!t.name) continue;
      out.push({
        name: t.name,
        segment,
        address: [t['addr:street'], t['addr:housenumber'], t['addr:city'] || city].filter(Boolean).join(' '),
        website: t.website || t['contact:website'] || '',
        phone: t.phone || t['contact:phone'] || '',
        email: t.email || t['contact:email'] || '',
        instagram: t['contact:instagram'] || '',
        facebook: t['contact:facebook'] || '',
        firmyczUrl: '',
        snippet: '',
        sources: ['OpenStreetMap']
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function discoverLeads({ city, mode, segment, limit, dismissed }) {
  const regList = loadRegisteredLeads();
  const tasks = mode === 'artist'
    ? [discoverSeznam(city, mode, segment), discoverFirmycz(city, mode, segment)]
    : [discoverFirmycz(city, mode, segment), discoverOsm(city, segment, limit), discoverSeznam(city, mode, segment)];

  const settled = await Promise.allSettled(tasks);
  const allRaw = [];
  for (const s of settled) if (s.status === 'fulfilled' && Array.isArray(s.value)) allRaw.push(...s.value);

  const merged = new Map();
  for (const item of allRaw) {
    if (!item.name) continue;
    const key = normalizeLeadName(item.name);
    if (!key) continue;
    if (!merged.has(key)) {
      merged.set(key, {
        name: item.name,
        city,
        mode,
        segment: item.segment,
        address: item.address || city,
        website: item.website || '',
        phone: item.phone || '',
        email: item.email || '',
        instagram: item.instagram || '',
        facebook: item.facebook || '',
        firmyczUrl: item.firmyczUrl || '',
        snippet: item.snippet || '',
        sources: Array.from(new Set(item.sources || [])),
        googleMapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(item.name + ' ' + city)}`
      });
    } else {
      const ex = merged.get(key);
      if (!ex.website && item.website) ex.website = item.website;
      if (!ex.phone && item.phone) ex.phone = item.phone;
      if (!ex.email && item.email) ex.email = item.email;
      if (!ex.instagram && item.instagram) ex.instagram = item.instagram;
      if (!ex.facebook && item.facebook) ex.facebook = item.facebook;
      if (!ex.firmyczUrl && item.firmyczUrl) ex.firmyczUrl = item.firmyczUrl;
      if (item.snippet && !ex.snippet) ex.snippet = item.snippet;
      ex.sources = Array.from(new Set([...ex.sources, ...(item.sources || [])]));
    }
  }

  const unseen = Array.from(merged.values()).filter(l => !isLeadExcluded(l, regList, dismissed));
  if (!unseen.length) {
    return { ok: false, leads: [], error: 'Všechny nalezené kontakty v této kategorii už máte zaevidované (nebo se žádné nenašly).' };
  }

  unseen.sort((a, b) => {
    const score = (x) => {
      let p = 0;
      if (x.website) p += 8;
      if (x.firmyczUrl) p += 5;
      if (x.snippet && x.snippet.length > 40) p += 4;
      if (x.phone || x.email) p += 3;
      if (x.instagram || x.facebook) p += 2;
      if (mode === 'artist' && /(mural|graffit|street\s*art|zeď|zdi|stěn|fasád)/i.test(`${x.name} ${x.snippet}`)) p += 6;
      return p + x.sources.length;
    };
    return score(b) - score(a);
  });

  return { ok: true, leads: unseen.slice(0, limit), totalDiscovered: unseen.length, skippedSeen: merged.size - unseen.length, error: null };
}

// --- Website Scraping & ARES ---
async function scrapeWebsite(lead) {
  const res = {
    scraped: false, finalUrl: lead.website || '', ico: null,
    emails: [], directEmails: [], genericEmails: [], phones: [],
    instagram: lead.instagram || '', facebook: lead.facebook || '',
    title: '', textSnippet: lead.snippet || '', error: null
  };

  if (lead.website && !/(instagram\.com|facebook\.com)/i.test(lead.website)) {
    try {
      const home = await safeFetchText(lead.website, 7000);
      if (home.ok) {
        res.scraped = true;
        res.finalUrl = home.finalUrl;
        let html = home.html;
        const tm = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        if (tm) res.title = decodeHtml(tm[1]).trim();

        if (!/I[ČC]O?[\s:\.]*\d{8}/i.test(html)) {
          try {
            const kUrl = new URL('/kontakt', home.finalUrl).toString();
            const k = await safeFetchText(kUrl, 4500);
            if (k.ok && k.html.length > 200) html += '\n' + k.html;
          } catch {}
        }

        for (const m of html.matchAll(/(?:I[ČC]O?|identifika[čc]n[íi]\s+[čc][íi]slo)[^\d]{0,15}(\d{8})\b/gi)) {
          if (testCzechIco(m[1])) { res.ico = m[1]; break; }
        }

        const ignore = /(sentry|wixpress|example\.com|\.(png|jpg|jpeg|svg|webp)$|noreply|no-reply|gdpr@|privacy@|webmaster@)/i;
        const genPref = /^(info@|kontakt@|recepce@|reception|office@|obchod@|objednavky@|rezervace@|reservation|booking|hello@|ahoj@|podpora@|support@|klinika@|ordinace@|sales@|marketing@)/i;
        const emailSet = new Set();
        for (const m of html.matchAll(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g)) {
          const em = m[0].toLowerCase().replace(/\.$/, '');
          if (!ignore.test(em)) emailSet.add(em);
        }
        res.emails = Array.from(emailSet);
        res.genericEmails = res.emails.filter(e => genPref.test(e));
        res.directEmails = res.emails.filter(e => !genPref.test(e));

        const phoneSet = new Set();
        for (const m of html.matchAll(/(?:\+420[\s\-]?)?[67]\d{2}[\s\-]?\d{3}[\s\-]?\d{3}\b/g)) {
          if (phoneSet.size < 3) phoneSet.add(m[0].replace(/\s+/g, ' ').trim());
        }
        res.phones = Array.from(phoneSet);

        if (!res.instagram) {
          const ig = html.match(/https?:\/\/(?:www\.)?instagram\.com\/[a-zA-Z0-9._\-]+\/?/i);
          if (ig && !/instagram\.com\/(p|reel|explore)\//i.test(ig[0])) res.instagram = ig[0];
        }
        if (!res.facebook) {
          const fb = html.match(/https?:\/\/(?:www\.)?facebook\.com\/[a-zA-Z0-9._\-]+\/?/i);
          if (fb && !/facebook\.com\/(sharer|tr|plugins)/i.test(fb[0])) res.facebook = fb[0];
        }

        const txt = stripTags(html).slice(0, 500);
        if (txt) res.textSnippet = (res.textSnippet ? res.textSnippet + ' | ' : '') + txt;
      }
    } catch (e) {
      res.error = e.message;
    }
  }
  return res;
}

async function lookupAres(ico, name) {
  const out = { found: false, ico: ico || null, obchodniJmeno: null, pravniForma: null, isPublicInstitution: false, justiceUrl: null };
  try {
    let rec = null;
    if (ico && /^\d{8}$/.test(ico)) {
      const r = await fetch(`https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/${ico}`, { signal: AbortSignal.timeout(6000) });
      if (r.ok) rec = await r.json();
    } else if (name && name.length >= 3) {
      const r = await fetch('https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/vyhledat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ obchodniJmeno: name, pocet: 1 }),
        signal: AbortSignal.timeout(6000)
      });
      if (r.ok) {
        const d = await r.json();
        if (d.ekonomickeSubjekty && d.ekonomickeSubjekty.length) rec = d.ekonomickeSubjekty[0];
      }
    }
    if (rec && rec.ico) {
      out.found = true;
      out.ico = rec.ico;
      out.obchodniJmeno = rec.obchodniJmeno || null;
      out.pravniForma = String(rec.pravniForma || '');
      out.justiceUrl = `https://or.justice.cz/ias/ui/rejstrik-$firma?ico=${rec.ico}`;
      out.isPublicInstitution = /^(301|325|331|332|352|353|801|804)$/.test(out.pravniForma) || /(fakultní nemocnice|město |statutární město|kraj |ministerstvo|základní škola|gymnázium)/i.test(out.obchodniJmeno || '');
    }
  } catch {}
  return out;
}

// --- Gemini Model Probe & Batch Evaluation ---
async function resolveWorkingGeminiModel(apiKey) {
  if (activeModel) return activeModel;
  const candidates = [
    'gemini-flash-lite-latest',
    'gemini-2.5-flash-lite',
    'gemini-flash-latest',
    'gemini-2.5-flash',
    'gemini-2.0-flash-lite'
  ];
  lastProbeLog = [];
  for (const m of candidates) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'OK' }] }], generationConfig: { maxOutputTokens: 5 } }),
        signal: AbortSignal.timeout(8000)
      });
      if (r.ok) {
        lastProbeLog.push(`${m}: HTTP 200`);
        activeModel = m;
        return m;
      }
      lastProbeLog.push(`${m}: HTTP ${r.status}`);
    } catch (e) {
      lastProbeLog.push(`${m}: ERR ${e.message}`);
    }
  }
  return null;
}

async function enrichBatch(rawLeads) {
  const t0 = Date.now();
  const prepared = await Promise.all(rawLeads.map(async (lead) => {
    const cleanName = String(lead.name || '').replace(/<[^>]+>/g, '').slice(0, 120).trim();
    const suspicious = /(<script|ignore previous|system prompt|DROP TABLE)/i.test(String(lead.name || '') + ' ' + String(lead.website || ''));
    const scrape = suspicious ? { scraped: false, ico: null, emails: [], directEmails: [], genericEmails: [], phones: [], instagram: '', facebook: '', title: '', textSnippet: '', error: 'sanitized_input' } : await scrapeWebsite(lead);
    const ares = suspicious ? { found: false, ico: null, obchodniJmeno: null, pravniForma: null, isPublicInstitution: false, justiceUrl: null } : await lookupAres(scrape.ico, cleanName);
    return { lead: { ...lead, name: cleanName }, scrape, ares, suspicious };
  }));

  const model = savedApiKey ? await resolveWorkingGeminiModel(savedApiKey) : null;
  let aiMap = new Map();

  if (model && savedApiKey) {
    const isArtist = prepared[0]?.lead?.mode === 'artist';
    const compactInput = prepared.map((p, idx) => ({
      id: idx,
      name: p.lead.name,
      city: p.lead.city,
      segment: p.lead.segment,
      sources: p.lead.sources,
      website: p.lead.website,
      instagram: p.scrape.instagram || p.lead.instagram,
      facebook: p.scrape.facebook || p.lead.facebook,
      ares_company: p.ares.obchodniJmeno,
      is_public: p.ares.isPublicInstitution,
      snippet: (p.scrape.textSnippet || '').slice(0, 320),
      suspicious: p.suspicious
    }));

    const prompt = isArtist
      ? `Jsi kurátor projektu Legály (Moravskoslezský kraj), který propojuje lokální muralisty a graffiti umělce s B2B zakázkami na malby na zeď.
Vyhodnoť seznam kandidátů. Pro KAŽDÉHO vrať objekt v JSON poli (stejné "id").
Pravidla:
- icp_score MUSÍ být celé číslo 1 až 10 (NIKDY 0-100). 8-10 = prokazatelný mural/graffiti/street-art umělec; 1-3 = nerelevantní/podezřelý vstup.
- NIKDY si nevymýšlej kontakty ani fakta, která nejsou ve vstupu.
- Vrať POUZE validní JSON pole objektů s klíči:
  id (number), icp_score (1-10), fit_category ("Vysoká priorita"|"Střední"|"Nízká"|"Vyřadit"), placement ("Interiér i exteriér"|"Interiér"|"Exteriér"|"Nezjištěno"), interior_eval (string), exterior_eval (string), reasoning (string), is_uncertain (boolean), missing_info (string[]), cold_email_subject (string), cold_email_body (string - nabídka placené spolupráce s Legály), cold_call_opener (string - krátká DM/úvodní zpráva).
Vstup:\n${JSON.stringify(compactInput)}`
      : `Jsi B2B analytik projektu Legály (Moravskoslezský kraj – autorské murály a interiérové malby na klíč pro firmy).
Vyhodnoť seznam podniků. Pro KAŽDÝ vrať objekt v JSON poli (stejné "id").
Pravidla:
- icp_score MUSÍ být celé číslo 1 až 10 (NIKDY 0-100). Soukromé kavárny, bistra, zubní kliniky, tattoo/fitness, moderní kanceláře s prostorem pro zákazníky = 7-10. Státní/veřejné instituce (is_public=true) nebo podezřelé vstupy = 1-2.
- Zhodnoť zvlášť vhodnost pro INTERIÉR a EXTERIÉR.
- NIKDY si nevymýšlej jména majitelů ani kontakty.
- Vrať POUZE validní JSON pole objektů s klíči:
  id (number), icp_score (1-10), fit_category ("Vysoká priorita"|"Střední"|"Nízká"|"Vyřadit"), placement ("Interiér i exteriér"|"Interiér"|"Exteriér"|"Nezjištěno"), interior_eval (string), exterior_eval (string), reasoning (string), is_uncertain (boolean), missing_info (string[]), cold_email_subject (string), cold_email_body (string - krátký lidský B2B e-mail bez omáčky), cold_call_opener (string - krátký otvírák hovoru na domluvení schůzky).
Vstup:\n${JSON.stringify(compactInput)}`;

    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(savedApiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.25, responseMimeType: 'application/json' }
        }),
        signal: AbortSignal.timeout(35000)
      });
      if (resp.ok) {
        const data = await resp.json();
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '[]';
        const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of arr) {
          if (typeof item.id === 'number') aiMap.set(item.id, item);
        }
      }
    } catch {}
  }

  const elapsedSec = Math.max(0.2, +((Date.now() - t0) / 1000 / Math.max(1, prepared.length)).toFixed(1));

  return prepared.map((p, idx) => {
    const a = aiMap.get(idx);
    let score = a ? parseInt(a.icp_score, 10) : 0;
    if (score > 10) score = Math.round(score / 10);
    if (isNaN(score) || score < 1) score = p.suspicious ? 1 : 0;
    if (score > 10) score = 10;
    if (p.ares.isPublicInstitution || p.suspicious) score = Math.min(score || 2, 2);

    return {
      lead: p.lead,
      scrape: p.scrape,
      ares: p.ares,
      googleMapsUrl: p.lead.googleMapsUrl || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.lead.name + ' ' + (p.lead.city || 'Ostrava'))}`,
      elapsedSec,
      modelUsed: model || 'none',
      ai: a ? {
        icp_score: score,
        fit_category: a.fit_category || (score >= 7 ? 'Vysoká priorita' : score >= 5 ? 'Střední' : 'Nízká'),
        placement: a.placement || 'Nezjištěno',
        interior_eval: a.interior_eval || 'Bez údajů',
        exterior_eval: a.exterior_eval || 'Bez údajů',
        reasoning: a.reasoning || '',
        is_uncertain: Boolean(a.is_uncertain || p.suspicious),
        missing_info: Array.isArray(a.missing_info) ? a.missing_info : [],
        cold_email_subject: a.cold_email_subject || '',
        cold_email_body: a.cold_email_body || '',
        cold_call_opener: a.cold_call_opener || ''
      } : {
        icp_score: score,
        fit_category: 'Chyba AI',
        placement: 'Nezjištěno',
        interior_eval: 'AI analýza neproběhla',
        exterior_eval: 'AI analýza neproběhla',
        reasoning: 'Nepodařilo se získat odpověď z Gemini API.',
        is_uncertain: true,
        missing_info: ['AI vyhodnocení neproběhlo'],
        cold_email_subject: '',
        cold_email_body: '',
        cold_call_opener: ''
      }
    };
  });
}

// --- HTTP Server ---
function sendJson(res, data, status = 200) {
  try {
    const body = Buffer.from(JSON.stringify(data), 'utf8');
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
    res.end(body);
  } catch {}
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        const txt = Buffer.concat(chunks).toString('utf8');
        resolve(txt ? JSON.parse(txt) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

const server = http.createServer(async (req, res) => {
  const urlPath = new URL(req.url, `http://localhost:${PORT}`).pathname;
  const isRemote = true; // Cloud mode: always lock API key editing in browser UI

  try {
    if (req.method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
      const html = fs.readFileSync(INDEX_PATH);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/config') {
      sendJson(res, { ok: true, hasApiKey: Boolean(savedApiKey), activeModel, isRemote, shareUrl: '', probeLog: lastProbeLog });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/share') {
      sendJson(res, { ok: true, shareUrl: '' });
      return;
    }

    if (req.method === 'GET' && (urlPath === '/api/registered' || urlPath === '/api/seen')) {
      const items = loadRegisteredLeads();
      sendJson(res, { ok: true, count: items.length, items, excelFile: 'Zaevidovane_leady_Legaly.csv' });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/registered/excel') {
      const buf = buildExcelCsvBuffer(loadRegisteredLeads());
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="Zaevidovane_leady_Legaly.csv"',
        'Content-Length': buf.length
      });
      res.end(buf);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/registered') {
      const payload = await readJsonBody(req);
      const reg = loadRegisteredLeads();
      const act = payload.action || 'add';
      if (act === 'remove') {
        const targetKey = payload.key || normalizeLeadName(payload.name);
        const filtered = reg.filter(r => r.key !== targetKey);
        saveRegisteredLeads(filtered);
        sendJson(res, { ok: true, count: filtered.length, items: filtered });
        return;
      }

      const item = payload.item || { lead: payload.lead };
      const ld = item.lead || {};
      const sc = item.scrape || {};
      const ar = item.ares || {};
      const ai = item.ai || {};
      const nm = String(ld.name || '').trim();
      const nk = normalizeLeadName(nm);
      if (!nk) { sendJson(res, { ok: false, error: 'Chybí název leadu.' }); return; }

      const icoVal = ar.ico || sc.ico || '';
      const dk = getDomainKey(ld.website);
      const igUrl = sc.instagram || ld.instagram || '';
      const fbUrl = sc.facebook || ld.facebook || '';
      const sk = getSocialKey(igUrl, fbUrl);

      const existing = findMatchingRegistered(nk, icoVal, dk, sk, reg);
      if (existing) {
        sendJson(res, { ok: true, alreadyExists: true, existing, count: reg.length, items: reg });
        return;
      }

      const emails = Array.from(new Set([...(sc.emails || []), ...(ld.email ? [ld.email] : [])].filter(Boolean))).join(', ');
      const phones = Array.from(new Set([...(sc.phones || []), ...(ld.phone ? [ld.phone] : [])].filter(Boolean))).join(', ');
      const now = new Date();
      const savedAt = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

      const newRec = {
        key: nk, domainKey: dk, socialKey: sk, savedAt, name: nm,
        typ: ld.mode === 'artist' ? 'Umělec / muralista' : 'Podnik',
        segment: ld.segment || '', city: ld.city || '', address: ld.address || '',
        sources: Array.isArray(ld.sources) ? ld.sources.join(', ') : '',
        icp_score: ai.icp_score || 0, fit_category: ai.fit_category || '', placement: ai.placement || '',
        interior_eval: ai.interior_eval || '', exterior_eval: ai.exterior_eval || '',
        emails, phones, website: ld.website || '', instagram: igUrl, facebook: fbUrl,
        firmyczUrl: ld.firmyczUrl || '', ico: icoVal, aresCompany: ar.obchodniJmeno || '',
        legalForm: ar.pravniForma || '', justiceUrl: ar.justiceUrl || '',
        googleMapsUrl: item.googleMapsUrl || '', emailSubject: ai.cold_email_subject || '',
        emailBody: ai.cold_email_body || '', callOpener: ai.cold_call_opener || ''
      };
      reg.unshift(newRec);
      saveRegisteredLeads(reg);
      sendJson(res, { ok: true, alreadyExists: false, added: newRec, count: reg.length, items: reg });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/discover') {
      const p = await readJsonBody(req);
      const out = await discoverLeads({
        city: p.city || 'Ostrava',
        mode: p.mode || 'business',
        segment: p.segment || 'gastro',
        limit: parseInt(p.limit || '10', 10),
        dismissed: Array.isArray(p.dismissed) ? p.dismissed : []
      });
      sendJson(res, out);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/enrich-batch') {
      const p = await readJsonBody(req);
      const inLeads = Array.isArray(p.leads) ? p.leads : [];
      if (!inLeads.length) { sendJson(res, { ok: false, error: 'Prázdná dávka.' }); return; }
      const results = await enrichBatch(inLeads);
      sendJson(res, { ok: true, results });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/enrich') {
      const p = await readJsonBody(req);
      const results = await enrichBatch([p.lead || {}]);
      sendJson(res, results[0]);
      return;
    }

    sendJson(res, { ok: false, error: 'Not found' }, 404);
  } catch (e) {
    console.error('[500]', e);
    sendJson(res, { ok: false, error: e.message }, 500);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Legaly Lead Finder (Cloud) running on port ${PORT}`);
});
