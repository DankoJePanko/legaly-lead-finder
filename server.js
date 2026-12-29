const http = require('http');
const fs = require('fs');
const path = require('path');
const dns = require('dns');
const net = require('net');
const zlib = require('zlib');

const PORT = parseInt(process.env.PORT || '8765', 10);
const APP_DIR = __dirname;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : APP_DIR;
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch (e) {
  console.error('[init] Failed to create DATA_DIR:', e.message);
}

const INDEX_PATH = path.join(APP_DIR, 'index.html');
const LOGO_ICON_PATH = path.join(APP_DIR, 'logo-icon.png');
const ENV_PATH = fs.existsSync(path.join(DATA_DIR, '.env'))
  ? path.join(DATA_DIR, '.env')
  : path.join(APP_DIR, '.env');
const REG_JSON_PATH = path.join(DATA_DIR, 'registered_leads.json');
const REG_CSV_PATH = path.join(DATA_DIR, 'Zaevidovane_leady_Legaly.csv');
const SHEET_SYNC_PATH = path.join(DATA_DIR, 'sheet_sync.json');

const ENV_SHEET_SYNC_URL = (process.env.SHEET_SYNC_URL || '').trim();
const ENV_SHEET_SYNC_SECRET = (process.env.SHEET_SYNC_SECRET || '').trim();
const ENV_SHEET_URL = (process.env.SHEET_URL || '').trim();

const DEFAULT_SHARED_SHEET_ID = '1ya-_xV0jtUjjwQaVisVs_TuLo9t_x-sBgKL0QZI6Au4';
const DEFAULT_SHARED_SHEET_URL = `https://docs.google.com/spreadsheets/d/${DEFAULT_SHARED_SHEET_ID}/edit`;

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB cap

let savedApiKey = (process.env.GEMINI_API_KEY || '').trim();
if (!savedApiKey && fs.existsSync(ENV_PATH)) {
  try {
    const m = fs.readFileSync(ENV_PATH, 'utf8').match(/^\s*GEMINI_API_KEY\s*=\s*([^\r\n]+)/m);
    if (m) savedApiKey = m[1].trim().replace(/^["']|["']$/g, '');
  } catch (e) {
    console.error('[init] Failed reading .env:', e.message);
  }
}
if (!savedApiKey && !process.env.RENDER) {
  const localEngineEnv = path.join(__dirname, '..', 'legaly-lead-engine', '.env');
  if (fs.existsSync(localEngineEnv)) {
    try {
      const m = fs.readFileSync(localEngineEnv, 'utf8').match(/^\s*GEMINI_API_KEY\s*=\s*([^\r\n]+)/m);
      if (m) savedApiKey = m[1].trim().replace(/^["']|["']$/g, '');
    } catch {}
  }
}

function sanitizeCustomQuery(raw) {
  return String(raw || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

const CRM_STATUS_LABELS = {
  new: 'Nový',
  contacted: 'Osloveno',
  replied: 'Odpověděl',
  meeting: 'Schůzka',
  closed: 'Uzavřeno'
};

function normalizeCrmStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return 'new';
  if (CRM_STATUS_LABELS[s]) return s;
  if (/^(novy|nový|new)$/.test(s)) return 'new';
  if (/^(osloven|osloveno|osloveny|oslovený|contacted|sent)$/.test(s)) return 'contacted';
  if (/^(odpoved|odpověď|odpovedel|odpověděl|replied)$/.test(s)) return 'replied';
  if (/^(schuzka|schůzka|meeting|domluveno)$/.test(s)) return 'meeting';
  if (/^(uzavren|uzavřeno|done|won|lost|closed|nezajem|nezájem)$/.test(s)) return 'closed';
  return 'new';
}

const GEMINI_CANDIDATES = [
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash'
];

const GEMINI_GROUNDED_CANDIDATES = [
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-2.5-flash'
];

let activeModel = null;
let activeModelProbePromise = null;
let lastProbeLog = [];
// modelId -> timestamp until which it should be skipped
const deadModels = new Map();
const deadGroundedModels = new Map();

// Vision photo verification config & in-memory verdict cache (TTL 6h, max 500 entries)
const VISION_CANDIDATE_LIMIT = 14;
const VISION_BATCH_CHUNK_SIZE = 8;
const VISION_MAX_IMAGE_BYTES = Math.floor(1.5 * 1024 * 1024); // 1.5 MB
const VISION_FETCH_TIMEOUT_MS = 5000; // 5s per image
const VISION_STEP_BUDGET_MS = 12000; // ~12s hard cap per lead photo step
const VISION_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h
const VISION_CACHE_MAX = 500;
const visionVerdictCache = new Map();

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// --- Formatting & Normalization Helpers ---
function formatPragueTimestamp(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Prague',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(date);
    const get = (t) => (parts.find(p => p.type === t)?.value || '').padStart(2, '0');
    const yr = parts.find(p => p.type === 'year')?.value || String(date.getFullYear());
    const hr = get('hour') === '24' ? '00' : get('hour');
    return `${yr}-${get('month')}-${get('day')} ${hr}:${get('minute')}`;
  } catch {
    const d = date;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
}

function stripDiacritics(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeLeadName(name) {
  return String(name || '')
    .toLowerCase()
    // Strip legal suffixes BEFORE punctuation removal (avoid trailing \b after dot!)
    .replace(/(?:^|[\s,;–\-|/()])(?:spol\.\s*s\s*r\.\s*o\.?|s\.\s*r\.\s*o\.?|a\.\s*s\.?|v\.\s*o\.\s*s\.?|k\.\s*s\.?|z\.\s*s\.?|o\.\s*p\.\s*s\.?|z\.\s*ú\.?|s\.\s*p\.?)(?=$|[\s,;–\-|/().])/giu, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    // Also strip spaced/unpunctuated suffixes at end or standalone
    .replace(/\b(?:spol\s+s\s+r\s+o|s\s+r\s+o|sro|v\s+o\s+s|vos|o\s+p\s+s|ops)\b/gu, ' ')
    .replace(/\s+(?:a\s+s|k\s+s|z\s+s)$/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeSegment(segment, mode) {
  if (mode === 'artist') return 'artist';
  const s = stripDiacritics(String(segment || 'gastro').toLowerCase().trim());
  if (s === 'health' || s === 'zdravotnictvi') return 'health';
  if (s === 'office' || s === 'kancelare') return 'office';
  if (s === 'lifestyle') return 'lifestyle';
  return 'gastro';
}

function ensureHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^(javascript:|data:|mailto:|tel:)/i.test(s)) return '';
  const withProto = /^https?:\/\//i.test(s) ? s : `https://${s.replace(/^\/+/, '')}`;
  try {
    const u = new URL(withProto);
    if (!u.hostname || !u.hostname.includes('.')) return '';
    return u.toString();
  } catch {
    return '';
  }
}

function normalizeSocialUrl(raw, platform) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (platform === 'instagram') {
    if (/^@?[a-zA-Z0-9._]{2,40}$/.test(s) && !/\.(cz|com|eu|sk|org|net)$/i.test(s)) {
      const h = s.replace(/^@/, '');
      if (!/^(p|reel|reels|explore|stories|tags|accounts|about|directory|popular)$/i.test(h)) {
        return `https://www.instagram.com/${h}/`;
      }
    }
    const m = s.match(/instagram\.com\/([a-zA-Z0-9._\-]+)/i);
    if (m && !/^(p|reel|reels|explore|stories|tags|accounts|about|directory|popular)$/i.test(m[1])) {
      return `https://www.instagram.com/${m[1]}/`;
    }
    return '';
  }
  if (platform === 'facebook') {
    const mp = s.match(/facebook\.com\/people\/([^/?#]+)\/(\d+)/i);
    if (mp) return `https://www.facebook.com/people/${mp[1]}/${mp[2]}/`;
    const m = s.match(/facebook\.com\/([a-zA-Z0-9.\-_]+)/i);
    if (m && !/^(sharer|share|groups|events|watch|photo|photos|login|policies|help|people|public|marketplace|hashtag|tr|plugins|dialog)$/i.test(m[1])) {
      return `https://www.facebook.com/${m[1]}/`;
    }
    return '';
  }
  return ensureHttpUrl(s);
}

const DIRECTORY_AND_NOISE_HOSTS = [
  'instagram.com', 'facebook.com', 'm.facebook.com', 'fb.com',
  'firmy.cz', 'mapy.cz', 'mapy.com', 'google.com', 'google.cz',
  'seznam.cz', 'szn.cz', 'cmp.seznam.cz', 'youtube.com', 'youtu.be',
  'tiktok.com', 'pinterest.com', 'pinterest.cz', 'linkedin.com', 'x.com', 'twitter.com'
];

function getDomainKey(url) {
  if (!url) return '';
  try {
    const u = ensureHttpUrl(url);
    if (!u) return '';
    const h = new URL(u).hostname.toLowerCase().replace(/^www\./, '');
    if (DIRECTORY_AND_NOISE_HOSTS.includes(h)) return '';
    return h;
  } catch {
    return '';
  }
}

function getSocialKey(ig, fb) {
  for (const s of [ig, fb]) {
    if (!s) continue;
    const normIg = normalizeSocialUrl(s, 'instagram');
    if (normIg) {
      const m1 = normIg.match(/(instagram\.com\/[a-zA-Z0-9._\-]+)/i);
      if (m1) return m1[1].toLowerCase();
    }
    const normFb = normalizeSocialUrl(s, 'facebook');
    if (normFb) {
      const m2 = normFb.match(/(facebook\.com\/(?:people\/[^/]+\/\d+|[a-zA-Z0-9.\-_]+))/i);
      if (m2) return m2[1].toLowerCase();
    }
  }
  return '';
}

function testCzechIco(ico) {
  const s = String(ico || '').trim();
  if (!/^\d{8}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 7; i++) sum += parseInt(s[i], 10) * (8 - i);
  const mod = sum % 11;
  const check = mod === 0 ? 1 : mod === 1 ? 0 : 11 - mod;
  return check === parseInt(s[7], 10);
}

const LEGAL_FORM_MAP = {
  '101': { label: 'OSVČ / Fyzická osoba', isPublic: false },
  '102': { label: 'OSVČ (zapsaná v OR)', isPublic: false },
  '105': { label: 'OSVČ / Svobodné povolání', isPublic: false },
  '107': { label: 'Zemědělský podnikatel (FO)', isPublic: false },
  '111': { label: 'v.o.s.', isPublic: false },
  '112': { label: 's.r.o.', isPublic: false },
  '113': { label: 'k.s.', isPublic: false },
  '117': { label: 'Nadace', isPublic: false },
  '118': { label: 'Nadační fond', isPublic: false },
  '121': { label: 'a.s.', isPublic: false },
  '141': { label: 'o.p.s.', isPublic: false },
  '145': { label: 'Společenství vlastníků jednotek', isPublic: false },
  '161': { label: 'Ústav', isPublic: false },
  '205': { label: 'Družstvo', isPublic: false },
  '301': { label: 'Státní podnik', isPublic: true },
  '325': { label: 'Organizační složka státu', isPublic: true },
  '331': { label: 'Příspěvková organizace', isPublic: true },
  '332': { label: 'Státní příspěvková organizace', isPublic: true },
  '352': { label: 'Státní organizace', isPublic: true },
  '353': { label: 'Rada pro veřejný dohled', isPublic: true },
  '381': { label: 'Fond (ze zákona)', isPublic: true },
  '421': { label: 'Odštěpný závod zahraniční PO', isPublic: false },
  '601': { label: 'Vysoká škola / univerzita', isPublic: true },
  '641': { label: 'Školská právnická osoba', isPublic: true },
  '661': { label: 'Veřejná výzkumná instituce', isPublic: true },
  '706': { label: 'Spolek', isPublic: false },
  '721': { label: 'Církevní organizace', isPublic: false },
  '736': { label: 'Pobočný spolek', isPublic: false },
  '801': { label: 'Obec / město', isPublic: true },
  '804': { label: 'Kraj', isPublic: true },
  '805': { label: 'Regionální rada', isPublic: true },
  '921': { label: 'Mezinárodní organizace', isPublic: true }
};

function getLegalFormInfo(code, companyName) {
  const cleanCode = String(code || '').trim();
  const mapped = cleanCode && LEGAL_FORM_MAP[cleanCode];
  const label = mapped ? mapped.label : (cleanCode || 'Nezjištěno');
  const publicByName = /(fakultní nemocnice|městská nemocnice|krajská nemocnice|^město\s|^obec\s|statutární město|^kraj\s|ministerstvo|základní škola|mateřská škola|střední škola|gymnázium|vysoká škola|univerzita|úřad práce|finanční úřad|česká pošta|příspěvková organizace)/i.test(String(companyName || '').trim());
  const isPublic = Boolean((mapped && mapped.isPublic) || publicByName);
  return { label, isPublic };
}

const HTML_ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  euro: '€'
};

function decodeHtml(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)); } catch { return ''; }
    })
    .replace(/&([a-zA-Z]+);/g, (full, name) => {
      const mapped = HTML_ENTITY_MAP[name.toLowerCase()];
      return mapped !== undefined ? mapped : full;
    });
}

function stripTags(html) {
  return decodeHtml(
    String(html || '')
      .replace(/<head[\s\S]*?<\/head>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
  ).trim();
}

async function safeFetchText(rawUrl, totalTimeoutMs = 9000, extraHeaders = {}) {
  let currentUrl = ensureHttpUrl(rawUrl);
  if (!currentUrl) {
    return { ok: false, status: 0, html: '', finalUrl: String(rawUrl || ''), error: 'invalid_url' };
  }

  const deadline = Date.now() + totalTimeoutMs;
  const cookies = new Map();

  for (let hop = 0; hop < 6; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 350) {
      return { ok: false, status: 408, html: '', finalUrl: currentUrl, error: 'timeout' };
    }

    const cookieHeader = Array.from(cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    const headers = {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'cs-CZ,cs;q=0.9,en;q=0.8',
      ...extraHeaders
    };
    if (cookieHeader) headers['Cookie'] = cookieHeader;

    try {
      const resp = await fetch(currentUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(remaining)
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

      if (!resp.ok) {
        return { ok: false, status: resp.status, html: '', finalUrl: currentUrl, error: `HTTP ${resp.status}` };
      }

      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (ct && !/(text\/|html|xml|json|javascript)/i.test(ct)) {
        return { ok: false, status: resp.status, html: '', finalUrl: currentUrl, error: `unsupported_content_type:${ct}` };
      }

      const bodyRem = Math.max(400, deadline - Date.now());
      const buf = await Promise.race([
        resp.arrayBuffer(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('body_timeout')), bodyRem))
      ]);
      const slice = buf.byteLength > 600000 ? buf.slice(0, 600000) : buf;

      let charset = 'utf-8';
      const csMatch = ct.match(/charset=([a-z0-9\-_]+)/i);
      if (csMatch) charset = csMatch[1].toLowerCase();
      let html = '';
      try {
        html = new TextDecoder(charset).decode(slice);
      } catch {
        html = new TextDecoder('utf-8').decode(slice);
      }
      if (charset === 'utf-8' && /charset=["']?windows-1250/i.test(html.slice(0, 2000))) {
        try { html = new TextDecoder('windows-1250').decode(slice); } catch {}
      }

      return { ok: true, status: resp.status, html, finalUrl: currentUrl, error: null };
    } catch (e) {
      return { ok: false, status: 0, html: '', finalUrl: currentUrl, error: e.message };
    }
  }
  return { ok: false, status: 310, html: '', finalUrl: currentUrl, error: 'too_many_redirects' };
}

// --- Shared Registered Leads (JSON + Excel CSV with Atomic Persistence) ---
function loadRegisteredLeads() {
  try {
    if (!fs.existsSync(REG_JSON_PATH)) return [];
    const raw = fs.readFileSync(REG_JSON_PATH, 'utf8');
    if (!raw.trim()) return [];
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch (e) {
    console.error('[loadRegisteredLeads] Error:', e.message);
    return [];
  }
}

function csvCell(v) {
  return '"' + String(v == null ? '' : v).replace(/\r?\n/g, ' ').replace(/"/g, '""') + '"';
}

function normalizeImageList(rawImages, fallbackPhoto) {
  const arr = [];
  if (Array.isArray(rawImages)) {
    arr.push(...rawImages);
  } else if (typeof rawImages === 'string' && rawImages.trim()) {
    arr.push(...rawImages.split(/[\s,;|]+/));
  }
  if (fallbackPhoto) arr.push(fallbackPhoto);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const u = ensureHttpUrl(item);
    if (!u || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= 4) break;
  }
  return out;
}

function normalizeImagesMetaList(rawMeta, normalizedImages = []) {
  if (!Array.isArray(rawMeta) || !rawMeta.length) return [];
  const byUrl = new Map();
  for (const m of rawMeta) {
    if (!m || typeof m !== 'object') continue;
    const u = ensureHttpUrl(m.url);
    if (!u || byUrl.has(u)) continue;
    const rawKind = String(m.kind || '').toLowerCase().trim();
    const kind = (rawKind === 'interior' || rawKind === 'exterior' || rawKind === 'mural') ? rawKind : 'interior';
    const caption = String(m.caption || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    byUrl.set(u, { url: u, kind, caption });
  }
  if (Array.isArray(normalizedImages) && normalizedImages.length) {
    const aligned = [];
    for (const imgUrl of normalizedImages) {
      if (byUrl.has(imgUrl)) aligned.push(byUrl.get(imgUrl));
    }
    return aligned.slice(0, 4);
  }
  return Array.from(byUrl.values()).slice(0, 4);
}

function getLeadPrimaryPhoto(r) {
  if (!r || typeof r !== 'object') return '';
  if (Array.isArray(r.images) && r.images.length) return String(r.images[0] || '');
  return String(r.photo || r.foto || '');
}

function buildExcelCsvBuffer(items) {
  const header = [
    'Datum zaevidovani', 'Nazev', 'Stav', 'Poznamka', 'Typ', 'Segment', 'Mesto', 'Adresa', 'Zdroje',
    'Skore (/10)', 'Kategorie', 'Umisteni', 'Interier', 'Exterier',
    'E-maily', 'Telefony', 'Web', 'Instagram', 'Facebook', 'Firmy.cz',
    'ICO', 'ARES firma', 'Pravni forma', 'Justice.cz', 'Google Maps', 'Foto',
    'Predmet e-mailu', 'Navrh e-mailu', 'Otvirak hovoru / DM', 'Interni klic'
  ].map(csvCell).join(';');

  const lines = [header];
  for (const r of items) {
    const statusLabel = CRM_STATUS_LABELS[normalizeCrmStatus(r.crmStatus)] || 'Nový';
    lines.push([
      r.savedAt, r.name, statusLabel, r.crmNote || '', r.typ, r.segment, r.city, r.address, r.sources,
      r.icp_score, r.fit_category, r.placement, r.interior_eval, r.exterior_eval,
      r.emails, r.phones, r.website, r.instagram, r.facebook, r.firmyczUrl,
      r.ico, r.aresCompany, r.legalForm, r.justiceUrl, r.googleMapsUrl, getLeadPrimaryPhoto(r),
      r.emailSubject, r.emailBody, r.callOpener, r.key || normalizeLeadName(r.name)
    ].map(csvCell).join(';'));
  }
  return Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
}

// --- Zero-Dependency Native Microsoft Excel (.xlsx) OOXML Generator ---
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Buffer(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const crc = crc32Buffer(rawBuf);
    const compressed = zlib.deflateRawSync(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4); // version needed
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt16LE(0x0000, 10); // mod time
    localHdr.writeUInt16LE(0x5821, 12); // mod date
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compressed.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28); // extra len

    localParts.push(localHdr, nameBuf, compressed);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4); // version made by
    centralHdr.writeUInt16LE(20, 6); // version needed
    centralHdr.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHdr.writeUInt16LE(8, 10); // deflate
    centralHdr.writeUInt16LE(0x0000, 12); // mod time
    centralHdr.writeUInt16LE(0x5821, 14); // mod date
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(compressed.length, 20);
    centralHdr.writeUInt32LE(rawBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30); // extra len
    centralHdr.writeUInt16LE(0, 32); // comment len
    centralHdr.writeUInt16LE(0, 34); // disk number start
    centralHdr.writeUInt16LE(0, 36); // internal attrs
    centralHdr.writeUInt32LE(0, 38); // external attrs
    centralHdr.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function escapeXml(val) {
  return String(val == null ? '' : val)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colIndexToLetters(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const XLSX_COLUMNS = [
  { header: 'Datum zaevidování', width: 18, get: r => r.savedAt },
  { header: 'Název', width: 28, get: r => r.name },
  { header: 'Stav', width: 14, get: r => CRM_STATUS_LABELS[normalizeCrmStatus(r.crmStatus)] || 'Nový' },
  { header: 'Poznámka', width: 32, get: r => r.crmNote || '' },
  { header: 'Typ', width: 18, get: r => r.typ },
  { header: 'Segment', width: 14, get: r => r.segment },
  { header: 'Město', width: 16, get: r => r.city },
  { header: 'Adresa', width: 28, get: r => r.address },
  { header: 'Zdroje', width: 20, get: r => r.sources },
  { header: 'Skóre (/10)', width: 12, numeric: true, get: r => r.icp_score },
  { header: 'Kategorie', width: 18, get: r => r.fit_category },
  { header: 'Umístění', width: 20, get: r => r.placement },
  { header: 'Interiér', width: 34, get: r => r.interior_eval },
  { header: 'Exteriér', width: 34, get: r => r.exterior_eval },
  { header: 'E-maily', width: 28, get: r => r.emails },
  { header: 'Telefony', width: 20, get: r => r.phones },
  { header: 'Web', width: 30, get: r => r.website },
  { header: 'Instagram', width: 30, get: r => r.instagram },
  { header: 'Facebook', width: 30, get: r => r.facebook },
  { header: 'Firmy.cz', width: 28, get: r => r.firmyczUrl },
  { header: 'IČO', width: 12, get: r => r.ico },
  { header: 'ARES firma', width: 28, get: r => r.aresCompany },
  { header: 'Právní forma', width: 18, get: r => r.legalForm },
  { header: 'Justice.cz', width: 28, get: r => r.justiceUrl },
  { header: 'Google Maps', width: 30, get: r => r.googleMapsUrl },
  { header: 'Foto', width: 34, get: r => getLeadPrimaryPhoto(r) },
  { header: 'Předmět e-mailu', width: 32, get: r => r.emailSubject },
  { header: 'Návrh e-mailu', width: 46, get: r => r.emailBody },
  { header: 'Otvírák hovoru / DM', width: 38, get: r => r.callOpener },
  { header: 'Interní klíč', width: 22, get: r => r.key || normalizeLeadName(r.name) }
];

function buildRegisteredXlsxBuffer(items) {
  const colsXml = XLSX_COLUMNS.map((c, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`
  ).join('');

  const headerCells = XLSX_COLUMNS.map((c, i) => {
    const ref = `${colIndexToLetters(i)}1`;
    return `<c r="${ref}" s="1" t="inlineStr"><is><t>${escapeXml(c.header)}</t></is></c>`;
  }).join('');

  const rowsXml = [`<row r="1" ht="26" customHeight="1">${headerCells}</row>`];

  for (let rIdx = 0; rIdx < items.length; rIdx++) {
    const item = items[rIdx] || {};
    const excelRow = rIdx + 2;
    const cells = XLSX_COLUMNS.map((c, cIdx) => {
      const ref = `${colIndexToLetters(cIdx)}${excelRow}`;
      const raw = c.get(item);
      if (c.numeric) {
        const num = Number(raw);
        if (Number.isFinite(num)) {
          return `<c r="${ref}" s="2"><v>${num}</v></c>`;
        }
      }
      const str = String(raw == null ? '' : raw);
      if (!str) return `<c r="${ref}" s="0" t="inlineStr"><is><t></t></is></c>`;
      return `<c r="${ref}" s="0" t="inlineStr"><is><t xml:space="preserve">${escapeXml(str)}</t></is></c>`;
    }).join('');
    rowsXml.push(`<row r="${excelRow}">${cells}</row>`);
  }

  const lastCol = colIndexToLetters(XLSX_COLUMNS.length - 1);
  const lastRow = Math.max(1, items.length + 1);

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Zaevidované leady" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><color rgb="FF1E293B"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0617B8"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1">
      <alignment vertical="top" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1">
      <alignment horizontal="center" vertical="top"/>
    </xf>
  </cellXfs>
</styleSheet>`;

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:${lastCol}${lastRow}"/>
  <sheetViews>
    <sheetView workbookViewId="0">
      <pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>
    </sheetView>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="18"/>
  <cols>${colsXml}</cols>
  <sheetData>${rowsXml.join('')}</sheetData>
</worksheet>`;

  return buildZipBuffer([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: relsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1Xml }
  ]);
}

// --- SSRF Protection & Image Proxy ---
function isPrivateOrReservedIpv4(ip) {
  const parts = String(ip).split('.').map(n => parseInt(n, 10));
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrReservedIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!ip) return true;
  if (net.isIPv4(ip)) return isPrivateOrReservedIpv4(ip);
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    // IPv4-mapped IPv6 ::ffff:a.b.c.d or ::ffff:xxxx:yyyy
    if (ip.startsWith('::ffff:')) {
      const tail = ip.slice(7);
      if (net.isIPv4(tail)) return isPrivateOrReservedIpv4(tail);
      const hexParts = tail.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
          return isPrivateOrReservedIpv4(v4);
        }
      }
      return true;
    }
    if (/^(fc|fd)/i.test(ip)) return true; // fc00::/7 ULA
    if (/^fe[89ab]/i.test(ip)) return true; // fe80::/10 link-local
    if (/^ff/i.test(ip)) return true; // multicast
    if (/^0{1,4}:0{1,4}:0{1,4}:0{1,4}:0{1,4}:ffff:/i.test(ip)) return true;
    return false;
  }
  return true;
}

async function validatePublicHttpUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, status: 400, error: 'invalid_url' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, status: 403, error: 'unsupported_protocol' };
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, status: 403, error: 'blocked_host' };
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      return { ok: false, status: 403, error: 'blocked_private_ip' };
    }
    return { ok: true, url: u };
  }
  try {
    const records = await dns.promises.lookup(host, { all: true, verbatim: true });
    if (!Array.isArray(records) || records.length === 0) {
      return { ok: false, status: 400, error: 'dns_failed' };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return { ok: false, status: 403, error: 'blocked_private_ip' };
      }
    }
    return { ok: true, url: u };
  } catch {
    return { ok: false, status: 400, error: 'dns_failed' };
  }
}

async function fetchSafeImageBuffer(rawTarget, options = {}) {
  const {
    refUrl = '',
    maxBytes = 4 * 1024 * 1024,
    timeoutMs = 6000,
    acceptHeader = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    deadlineMs = 0
  } = options;

  if (!rawTarget) {
    return { ok: false, status: 400, error: 'Missing url parameter' };
  }

  let refHeader = '';
  if (refUrl) {
    try {
      const ru = new URL(refUrl);
      if (ru.protocol === 'http:' || ru.protocol === 'https:') refHeader = ru.toString();
    } catch {}
  }

  const ownDeadline = Date.now() + timeoutMs;
  const deadline = deadlineMs > 0 ? Math.min(ownDeadline, deadlineMs) : ownDeadline;
  let currentUrl = String(rawTarget).trim();

  for (let hop = 0; hop <= 4; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 200) {
      return { ok: false, status: 504, error: 'timeout' };
    }

    const check = await validatePublicHttpUrl(currentUrl);
    if (!check.ok) {
      return { ok: false, status: check.status, error: check.error };
    }

    const referer = refHeader || `${check.url.origin}/`;
    let resp;
    try {
      resp = await fetch(check.url.toString(), {
        method: 'GET',
        headers: {
          'User-Agent': UA,
          'Accept': acceptHeader,
          'Accept-Language': 'cs-CZ,cs;q=0.9,en;q=0.8',
          'Referer': referer
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(200, deadline - Date.now()))
      });
    } catch (e) {
      const isTimeout = /timeout|aborted/i.test(String(e && e.message || e && e.name || ''));
      return { ok: false, status: isTimeout ? 504 : 502, error: e.message || 'fetch_failed' };
    }

    if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
      if (hop === 4) {
        return { ok: false, status: 502, error: 'too_many_redirects' };
      }
      try {
        currentUrl = new URL(resp.headers.get('location'), check.url).toString();
      } catch {
        return { ok: false, status: 502, error: 'invalid_redirect' };
      }
      continue;
    }

    if (!resp.ok) {
      return { ok: false, status: resp.status === 404 ? 404 : 502, error: `upstream_http_${resp.status}` };
    }

    const rawCt = (resp.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
    if (!rawCt.startsWith('image/') || rawCt === 'image/svg+xml') {
      return { ok: false, status: 415, error: 'unsupported_image_type' };
    }

    const contentLen = parseInt(resp.headers.get('content-length') || '0', 10);
    if (contentLen > maxBytes) {
      return { ok: false, status: 413, error: 'image_too_large' };
    }

    try {
      const chunks = [];
      let total = 0;
      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        while (true) {
          if (Date.now() > deadline) {
            try { await reader.cancel(); } catch {}
            return { ok: false, status: 504, error: 'timeout' };
          }
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch {}
            return { ok: false, status: 413, error: 'image_too_large' };
          }
          chunks.push(Buffer.from(value));
        }
      } else {
        const ab = await resp.arrayBuffer();
        if (ab.byteLength > maxBytes) {
          return { ok: false, status: 413, error: 'image_too_large' };
        }
        chunks.push(Buffer.from(ab));
      }

      const body = Buffer.concat(chunks);
      return {
        ok: true,
        buffer: body,
        contentType: rawCt,
        finalUrl: check.url.toString()
      };
    } catch (e) {
      return { ok: false, status: 502, error: e.message || 'read_error' };
    }
  }

  return { ok: false, status: 502, error: 'too_many_redirects' };
}

function inspectImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2500) {
    return { ok: false, reason: 'buffer_too_small' };
  }

  let mimeType = '';
  let width = 0;
  let height = 0;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
    buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A
  ) {
    mimeType = 'image/png';
    width = buf.readUInt32BE(16);
    height = buf.readUInt32BE(20);
  } else if (buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    // JPEG: scan SOF markers for actual width/height
    mimeType = 'image/jpeg';
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xFF) {
        offset++;
        continue;
      }
      let marker = buf[offset + 1];
      while (marker === 0xFF && offset + 2 < buf.length) {
        offset++;
        marker = buf[offset + 1];
      }
      if (marker === 0xD8 || marker === 0xD9 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
        offset += 2;
        continue;
      }
      if (offset + 4 >= buf.length) break;
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      const isSof = (
        (marker >= 0xC0 && marker <= 0xC3) ||
        (marker >= 0xC5 && marker <= 0xC7) ||
        (marker >= 0xC9 && marker <= 0xCB) ||
        (marker >= 0xCD && marker <= 0xCF)
      );
      if (isSof && offset + 9 < buf.length) {
        height = buf.readUInt16BE(offset + 5);
        width = buf.readUInt16BE(offset + 7);
        break;
      }
      offset += 2 + segLen;
    }
  } else if (
    buf.length >= 30 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    mimeType = 'image/webp';
    const chunkType = buf.toString('ascii', 12, 16);
    if (chunkType === 'VP8 ' && buf.length >= 30) {
      width = buf.readUInt16LE(26) & 0x3FFF;
      height = buf.readUInt16LE(28) & 0x3FFF;
    } else if (chunkType === 'VP8L' && buf.length >= 25) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      width = 1 + (((b1 & 0x3F) << 8) | b0);
      height = 1 + (((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6));
    } else if (chunkType === 'VP8X' && buf.length >= 30) {
      width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    }
  } else {
    return { ok: false, reason: 'unsupported_format' };
  }

  if (width > 0 && height > 0) {
    if (width < 280 || height < 180) {
      return { ok: false, reason: `dimensions_too_small_${width}x${height}`, mimeType, width, height };
    }
    const ratio = width / height;
    if (ratio > 4.0 || ratio < 0.28) {
      return { ok: false, reason: `extreme_banner_ratio_${width}x${height}`, mimeType, width, height };
    }
  }

  return { ok: true, mimeType, width, height };
}

async function handleImageProxy(req, res, parsedUrl) {
  const rawTarget = parsedUrl.searchParams.get('url') || '';
  const rawRef = parsedUrl.searchParams.get('ref') || '';
  const out = await fetchSafeImageBuffer(rawTarget, {
    refUrl: rawRef,
    maxBytes: 4 * 1024 * 1024,
    timeoutMs: 6000
  });

  if (!out.ok) {
    sendJson(res, { ok: false, error: out.error }, out.status);
    return;
  }

  res.writeHead(200, {
    'Content-Type': out.contentType,
    'Cache-Control': 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': out.buffer.length
  });
  res.end(out.buffer);
}

// --- Universal Cloud Spreadsheet Sync (Google Sheets Apps Script & Excel Power Automate) ---
const sheetSyncState = {
  lastSyncAt: null,
  lastSyncStatus: 'idle',
  lastError: null
};

function detectSheetProvider(url, explicitProvider) {
  const exp = String(explicitProvider || '').trim().toLowerCase();
  if (exp === 'google_sheets' || exp === 'excel_power_automate' || exp === 'webhook') return exp;
  const s = String(url || '').toLowerCase();
  if (/script\.google(?:usercontent)?\.com/i.test(s)) return 'google_sheets';
  if (/(logic\.azure\.com|powerautomate|flow\.microsoft\.com|powerplatform\.com)/i.test(s)) return 'excel_power_automate';
  return s ? 'webhook' : 'google_sheets';
}

function maskWebhookUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const p = u.pathname || '';
    if (p.length <= 22) return `${u.origin}${p}`;
    return `${u.origin}${p.slice(0, 14)}…${p.slice(-6)}`;
  } catch {
    return s.length > 28 ? `${s.slice(0, 18)}…${s.slice(-6)}` : s;
  }
}

function loadSheetSyncConfig() {
  let fileCfg = {};
  try {
    if (fs.existsSync(SHEET_SYNC_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(SHEET_SYNC_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') fileCfg = parsed;
    }
  } catch (e) {
    console.error('[sheetSync] Failed reading sheet_sync.json:', e.message);
  }

  const isEnvLocked = Boolean(ENV_SHEET_SYNC_URL);
  const webhookUrl = isEnvLocked ? ENV_SHEET_SYNC_URL : String(fileCfg.webhookUrl || '').trim();
  const sheetUrl = (ENV_SHEET_URL || String(fileCfg.sheetUrl || '')).trim() || DEFAULT_SHARED_SHEET_URL;
  const secret = (ENV_SHEET_SYNC_SECRET || String(fileCfg.secret || '')).trim();
  const provider = detectSheetProvider(webhookUrl, fileCfg.provider);

  return {
    webhookUrl,
    sheetUrl,
    secret,
    provider,
    isEnvLocked,
    updatedAt: fileCfg.updatedAt || null
  };
}

function saveSheetSyncConfig({ webhookUrl, sheetUrl, provider, secret }) {
  const data = {
    webhookUrl: String(webhookUrl || '').trim(),
    sheetUrl: String(sheetUrl || '').trim(),
    provider: detectSheetProvider(webhookUrl, provider),
    secret: String(secret || '').trim(),
    updatedAt: formatPragueTimestamp()
  };
  atomicWriteFile(SHEET_SYNC_PATH, Buffer.from(JSON.stringify(data, null, 2), 'utf8'));
  return data;
}

function validateWebhookUrl(rawUrl, isRemote) {
  const s = String(rawUrl || '').trim();
  if (!s) return { ok: true, url: '' };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: 'Neplatný formát Webhook URL.' };
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (isRemote) {
    if (u.protocol !== 'https:') {
      return { ok: false, error: 'Webhook URL musí používat HTTPS (https://...).' };
    }
    if (isLocalHost || (net.isIP(host) && isPrivateOrReservedIp(host))) {
      return { ok: false, error: 'Webhook URL nemůže směřovat na lokální ani privátní adresu.' };
    }
    return { ok: true, url: u.toString() };
  }
  if (u.protocol === 'https:') {
    return { ok: true, url: u.toString() };
  }
  if (u.protocol === 'http:' && isLocalHost) {
    return { ok: true, url: u.toString() };
  }
  return { ok: false, error: 'Webhook URL musí používat HTTPS (https://...).' };
}

function extractGoogleSheetId(urlOrId) {
  const s = String(urlOrId || '').trim();
  if (!s) return '';
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{25,60}$/.test(s)) return s;
  return '';
}

function getSheetSyncStatusPayload() {
  const cfg = loadSheetSyncConfig();
  const resolvedSheetUrl = cfg.sheetUrl || DEFAULT_SHARED_SHEET_URL;
  const sheetId = extractGoogleSheetId(resolvedSheetUrl);
  return {
    ok: true,
    configured: Boolean(cfg.webhookUrl),
    readConnected: Boolean(cfg.webhookUrl || sheetId),
    provider: cfg.provider,
    sheetUrl: resolvedSheetUrl,
    defaultSheetUrl: DEFAULT_SHARED_SHEET_URL,
    hasWebhook: Boolean(cfg.webhookUrl),
    sharedWebhookUrl: (!cfg.isEnvLocked && cfg.webhookUrl) ? cfg.webhookUrl : '',
    maskedUrl: maskWebhookUrl(cfg.webhookUrl),
    lastSyncAt: sheetSyncState.lastSyncAt,
    lastSyncStatus: sheetSyncState.lastSyncStatus,
    lastError: sheetSyncState.lastError,
    isEnvLocked: cfg.isEnvLocked
  };
}

async function pushToSheetWebhook(action, payloadData = {}, cfgOverride = null) {
  const cfg = cfgOverride || loadSheetSyncConfig();
  if (!cfg.webhookUrl) {
    return { ok: false, status: 0, error: 'Webhook URL není nakonfigurována.' };
  }

  const bodyObj = { action, ...payloadData };
  if (cfg.secret) bodyObj.secret = cfg.secret;

  try {
    // Google Apps Script returns 302 after POST; fetch('follow') follows 302 as GET per Fetch spec
    const resp = await fetch(cfg.webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Accept': 'application/json, text/plain, */*',
        'User-Agent': 'LegalyLeadFinder/4.2'
      },
      body: JSON.stringify(bodyObj),
      redirect: 'follow',
      signal: AbortSignal.timeout(10000)
    });

    const text = await resp.text().catch(() => '');
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch {}

    if (!resp.ok || (parsed && parsed.ok === false)) {
      const errMsg = (parsed && parsed.error) || `Webhook HTTP ${resp.status}`;
      sheetSyncState.lastSyncAt = formatPragueTimestamp();
      sheetSyncState.lastSyncStatus = 'error';
      sheetSyncState.lastError = errMsg;
      return { ok: false, status: resp.status, data: parsed, error: errMsg };
    }

    sheetSyncState.lastSyncAt = formatPragueTimestamp();
    sheetSyncState.lastSyncStatus = 'ok';
    sheetSyncState.lastError = null;
    return { ok: true, status: resp.status, data: parsed, error: null };
  } catch (e) {
    const errMsg = e.message || 'Chyba spojení s webhookem';
    sheetSyncState.lastSyncAt = formatPragueTimestamp();
    sheetSyncState.lastSyncStatus = 'error';
    sheetSyncState.lastError = errMsg;
    return { ok: false, status: 0, data: null, error: errMsg };
  }
}

async function pullFromSheetWebhook(cfgOverride = null) {
  const cfg = cfgOverride || loadSheetSyncConfig();
  if (!cfg.webhookUrl) {
    return { ok: false, status: 0, items: [], error: 'Webhook URL není nakonfigurována.' };
  }

  try {
    const u = new URL(cfg.webhookUrl);
    u.searchParams.set('action', 'list');
    if (cfg.secret) u.searchParams.set('secret', cfg.secret);

    const resp = await fetch(u.toString(), {
      method: 'GET',
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'User-Agent': 'LegalyLeadFinder/4.2'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(10000)
    });

    const text = await resp.text().catch(() => '');
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch {}

    if (!resp.ok || (parsed && parsed.ok === false)) {
      const errMsg = (parsed && parsed.error) || `Webhook HTTP ${resp.status}`;
      sheetSyncState.lastSyncAt = formatPragueTimestamp();
      sheetSyncState.lastSyncStatus = 'error';
      sheetSyncState.lastError = errMsg;
      return { ok: false, status: resp.status, items: [], error: errMsg };
    }

    const items = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.items) ? parsed.items : []);

    sheetSyncState.lastSyncAt = formatPragueTimestamp();
    sheetSyncState.lastSyncStatus = 'ok';
    sheetSyncState.lastError = null;
    return { ok: true, status: resp.status, items, error: null };
  } catch (e) {
    const errMsg = e.message || 'Chyba spojení s webhookem';
    sheetSyncState.lastSyncAt = formatPragueTimestamp();
    sheetSyncState.lastSyncStatus = 'error';
    sheetSyncState.lastError = errMsg;
    return { ok: false, status: 0, items: [], error: errMsg };
  }
}

function parseCsvRows(csvText) {
  const text = String(csvText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const CSV_HEADER_KEY_MAP = {
  'datum zaevidovani': 'savedAt',
  'nazev': 'name',
  'stav': 'crmStatus',
  'poznamka': 'crmNote',
  'typ': 'typ',
  'segment': 'segment',
  'mesto': 'city',
  'adresa': 'address',
  'zdroje': 'sources',
  'skore (/10)': 'icp_score',
  'skore': 'icp_score',
  'kategorie': 'fit_category',
  'umisteni': 'placement',
  'interier': 'interior_eval',
  'exterier': 'exterior_eval',
  'e-maily': 'emails',
  'emaily': 'emails',
  'telefony': 'phones',
  'web': 'website',
  'instagram': 'instagram',
  'facebook': 'facebook',
  'firmy.cz': 'firmyczUrl',
  'ico': 'ico',
  'ares firma': 'aresCompany',
  'pravni forma': 'legalForm',
  'justice.cz': 'justiceUrl',
  'google maps': 'googleMapsUrl',
  'foto': 'photo',
  'predmet e-mailu': 'emailSubject',
  'navrh e-mailu': 'emailBody',
  'otvirak hovoru / dm': 'callOpener',
  'interni klic': 'key'
};

function normalizeCsvHeaderLabel(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

async function pullFromPublicGoogleSheetCsv(sheetUrlOrId) {
  const sheetId = extractGoogleSheetId(sheetUrlOrId || DEFAULT_SHARED_SHEET_ID);
  if (!sheetId) {
    return { ok: false, status: 0, items: [], error: 'Neplatné ID Google tabulky.' };
  }

  const csvUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent('Zaevidované leady')}`;
  try {
    const resp = await fetch(csvUrl, {
      method: 'GET',
      headers: {
        'Accept': 'text/csv, text/plain, */*',
        'User-Agent': 'LegalyLeadFinder/4.3'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(10000)
    });

    const text = await resp.text().catch(() => '');
    if (!resp.ok || /^\s*<!doctype\s+html/i.test(text) || /^\s*<html/i.test(text)) {
      const errMsg = !resp.ok
        ? `Google Sheets CSV HTTP ${resp.status}`
        : 'Google tabulka není veřejně přístupná ke čtení (zkontrolujte oprávnění sdílení).';
      sheetSyncState.lastSyncAt = formatPragueTimestamp();
      sheetSyncState.lastSyncStatus = 'error';
      sheetSyncState.lastError = errMsg;
      return { ok: false, status: resp.status, items: [], error: errMsg };
    }

    const rows = parseCsvRows(text);
    if (!rows.length) {
      sheetSyncState.lastSyncAt = formatPragueTimestamp();
      sheetSyncState.lastSyncStatus = 'ok';
      sheetSyncState.lastError = null;
      return { ok: true, status: resp.status, items: [], mode: 'public_csv', error: null };
    }

    const headerKeys = rows[0].map((hdr) => CSV_HEADER_KEY_MAP[normalizeCsvHeaderLabel(hdr)] || '');
    const items = [];
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!Array.isArray(row) || !row.length) continue;
      const obj = {};
      for (let c = 0; c < row.length; c++) {
        const key = headerKeys[c];
        if (!key) continue;
        const val = String(row[c] ?? '').trim();
        if (key === 'icp_score') {
          obj[key] = Number(val.replace(',', '.')) || 0;
        } else {
          obj[key] = val;
        }
      }
      if (!obj.name) continue;
      items.push(obj);
    }

    sheetSyncState.lastSyncAt = formatPragueTimestamp();
    sheetSyncState.lastSyncStatus = 'ok';
    sheetSyncState.lastError = null;
    return { ok: true, status: resp.status, items, mode: 'public_csv', error: null };
  } catch (e) {
    const errMsg = e.message || 'Chyba spojení s Google tabulkou';
    sheetSyncState.lastSyncAt = formatPragueTimestamp();
    sheetSyncState.lastSyncStatus = 'error';
    sheetSyncState.lastError = errMsg;
    return { ok: false, status: 0, items: [], error: errMsg };
  }
}

let initialSheetHydrationDone = false;
let activeSheetHydrationPromise = null;

async function hydrateRegisteredFromSharedSheetOnce(removedSet = new Set()) {
  if (initialSheetHydrationDone) {
    return { ok: true, importedCount: 0, items: loadRegisteredLeads() };
  }
  if (activeSheetHydrationPromise) {
    return activeSheetHydrationPromise;
  }

  activeSheetHydrationPromise = (async () => {
    try {
      const existing = loadRegisteredLeads();
      if (existing.length > 0) {
        initialSheetHydrationDone = true;
        return { ok: true, importedCount: 0, items: existing };
      }

      const cfg = loadSheetSyncConfig();
      const pullRes = cfg.webhookUrl
        ? await pullFromSheetWebhook(cfg)
        : (extractGoogleSheetId(cfg.sheetUrl)
            ? await pullFromPublicGoogleSheetCsv(cfg.sheetUrl)
            : { ok: false, items: [] });

      initialSheetHydrationDone = true;
      if (!pullRes.ok || !Array.isArray(pullRes.items) || !pullRes.items.length) {
        return { ok: Boolean(pullRes.ok), importedCount: 0, items: loadRegisteredLeads() };
      }

      const current = loadRegisteredLeads();
      const ts = formatPragueTimestamp();
      let added = 0;
      for (const rawInc of pullRes.items) {
        if (!rawInc || typeof rawInc !== 'object') continue;
        const built = buildRegisteredRecordFromInput(rawInc, ts);
        if (!built || removedSet.has(built.key)) continue;
        if (findMatchingRegistered(built.key, built.ico, built.domainKey, built.socialKey, current)) continue;
        current.push(built);
        added++;
      }

      if (added > 0) {
        current.sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
        saveRegisteredLeads(current);
      }
      return { ok: true, importedCount: added, items: current };
    } catch {
      initialSheetHydrationDone = true;
      return { ok: false, importedCount: 0, items: loadRegisteredLeads() };
    } finally {
      activeSheetHydrationPromise = null;
    }
  })();

  return activeSheetHydrationPromise;
}

function buildGoogleAppsScriptCode() {
  return `// Legaly Lead Finder — Google Sheets Live Sync (Code.gs)
// Postup: Otevřete sdílenou Google tabulku (${DEFAULT_SHARED_SHEET_URL})
// -> Rozšíření -> Apps Script -> vložte tento kód -> Nasadit -> Nové nasazení -> Webová aplikace (Spustit jako: Já, Přístup: Kdokoli)

const SPREADSHEET_ID = '${DEFAULT_SHARED_SHEET_ID}';
const SHEET_NAME = 'Zaevidované leady';
const SHARED_SECRET = ''; // Volitelné: musí se shodovat s SHEET_SYNC_SECRET na serveru

const COLUMNS = [
  { key: 'savedAt', label: 'Datum zaevidování' },
  { key: 'name', label: 'Název' },
  { key: 'crmStatusLabel', label: 'Stav' },
  { key: 'crmNote', label: 'Poznámka' },
  { key: 'typ', label: 'Typ' },
  { key: 'segment', label: 'Segment' },
  { key: 'city', label: 'Město' },
  { key: 'address', label: 'Adresa' },
  { key: 'sources', label: 'Zdroje' },
  { key: 'icp_score', label: 'Skóre (/10)' },
  { key: 'fit_category', label: 'Kategorie' },
  { key: 'placement', label: 'Umístění' },
  { key: 'interior_eval', label: 'Interiér' },
  { key: 'exterior_eval', label: 'Exteriér' },
  { key: 'emails', label: 'E-maily' },
  { key: 'phones', label: 'Telefony' },
  { key: 'website', label: 'Web' },
  { key: 'instagram', label: 'Instagram' },
  { key: 'facebook', label: 'Facebook' },
  { key: 'firmyczUrl', label: 'Firmy.cz' },
  { key: 'ico', label: 'IČO' },
  { key: 'aresCompany', label: 'ARES firma' },
  { key: 'legalForm', label: 'Právní forma' },
  { key: 'justiceUrl', label: 'Justice.cz' },
  { key: 'googleMapsUrl', label: 'Google Maps' },
  { key: 'photo', label: 'Foto' },
  { key: 'emailSubject', label: 'Předmět e-mailu' },
  { key: 'emailBody', label: 'Návrh e-mailu' },
  { key: 'callOpener', label: 'Otvírák hovoru / DM' },
  { key: 'key', label: 'Interní klíč' }
];

function getOrCreateSheet_() {
  const ss = SPREADSHEET_ID ? SpreadsheetApp.openById(SPREADSHEET_ID) : SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) sh = ss.insertSheet(SHEET_NAME);
  if (sh.getLastRow() === 0) {
    const headers = COLUMNS.map(function(c) { return c.label; });
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    sh.getRange(1, 1, 1, headers.length)
      .setBackground('#0617B8')
      .setFontColor('#FFFFFF')
      .setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function itemToRow_(item) {
  const rec = item || {};
  const photo = (Array.isArray(rec.images) && rec.images[0]) ? rec.images[0] : (rec.photo || '');
  return COLUMNS.map(function(c) {
    if (c.key === 'photo') return String(photo || '');
    if (c.key === 'crmStatusLabel') {
      const m = { new: 'Nový', contacted: 'Osloveno', replied: 'Odpověděl', meeting: 'Schůzka', closed: 'Uzavřeno' };
      return m[rec.crmStatus] || rec.crmStatus || 'Nový';
    }
    const v = rec[c.key];
    return v == null ? '' : v;
  });
}

function rowToItem_(row) {
  const obj = {};
  for (let i = 0; i < COLUMNS.length; i++) {
    const k = COLUMNS[i].key;
    const v = row[i];
    if (k === 'photo') {
      obj.images = v ? [String(v)] : [];
      obj.photo = String(v || '');
    } else if (k === 'crmStatusLabel') {
      const sv = String(v || '').toLowerCase();
      if (sv.indexOf('oslo') >= 0) obj.crmStatus = 'contacted';
      else if (sv.indexOf('odpov') >= 0) obj.crmStatus = 'replied';
      else if (sv.indexOf('schůz') >= 0 || sv.indexOf('schuz') >= 0) obj.crmStatus = 'meeting';
      else if (sv.indexOf('uzav') >= 0) obj.crmStatus = 'closed';
      else obj.crmStatus = 'new';
    } else if (k === 'icp_score') {
      obj[k] = Number(v) || 0;
    } else {
      obj[k] = v == null ? '' : String(v);
    }
  }
  return obj;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function checkSecret_(incoming) {
  if (!SHARED_SECRET) return true;
  return String(incoming || '') === SHARED_SECRET;
}

function doGet(e) {
  try {
    const secret = e && e.parameter ? e.parameter.secret : '';
    if (!checkSecret_(secret)) return jsonOut_({ ok: false, error: 'Unauthorized' });
    const sh = getOrCreateSheet_();
    const lastRow = sh.getLastRow();
    const items = [];
    if (lastRow > 1) {
      const vals = sh.getRange(2, 1, lastRow - 1, COLUMNS.length).getValues();
      for (let i = 0; i < vals.length; i++) {
        if (!vals[i][1]) continue;
        items.push(rowToItem_(vals[i]));
      }
    }
    return jsonOut_({ ok: true, count: items.length, items: items });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) ? e.postData.contents : '{}');
    if (!checkSecret_(body.secret)) return jsonOut_({ ok: false, error: 'Unauthorized' });
    const action = String(body.action || 'upsert');
    const sh = getOrCreateSheet_();

    if (action === 'ping') {
      return jsonOut_({ ok: true, pong: true, rows: Math.max(0, sh.getLastRow() - 1) });
    }

    if (action === 'replace_all') {
      const items = Array.isArray(body.items) ? body.items : [];
      const lastRow = sh.getLastRow();
      if (lastRow > 1) sh.getRange(2, 1, lastRow - 1, COLUMNS.length).clearContent();
      if (items.length > 0) {
        const rows = items.map(itemToRow_);
        sh.getRange(2, 1, rows.length, COLUMNS.length).setValues(rows);
      }
      return jsonOut_({ ok: true, action: 'replace_all', count: items.length });
    }

    if (action === 'upsert' && body.item) {
      const newRow = itemToRow_(body.item);
      const targetKey = String(body.item.key || '').trim().toLowerCase();
      const targetName = String(body.item.name || '').trim().toLowerCase();
      const lastRow = sh.getLastRow();
      if (lastRow > 1) {
        const vals = sh.getRange(2, 1, lastRow - 1, COLUMNS.length).getValues();
        const keyCol = COLUMNS.length - 1;
        for (let i = 0; i < vals.length; i++) {
          const rk = String(vals[i][keyCol] || '').trim().toLowerCase();
          const rn = String(vals[i][1] || '').trim().toLowerCase();
          if ((targetKey && rk === targetKey) || (targetName && rn === targetName)) {
            sh.getRange(i + 2, 1, 1, COLUMNS.length).setValues([newRow]);
            return jsonOut_({ ok: true, action: 'upsert', updatedRow: i + 2 });
          }
        }
      }
      sh.insertRowAfter(1);
      sh.getRange(2, 1, 1, COLUMNS.length).setValues([newRow]);
      return jsonOut_({ ok: true, action: 'upsert', insertedRow: 2 });
    }

    if (action === 'delete') {
      const targetKey = String(body.key || '').trim().toLowerCase();
      const targetName = String(body.name || '').trim().toLowerCase();
      const lastRow = sh.getLastRow();
      let deleted = 0;
      if (lastRow > 1) {
        const vals = sh.getRange(2, 1, lastRow - 1, COLUMNS.length).getValues();
        const keyCol = COLUMNS.length - 1;
        for (let i = vals.length - 1; i >= 0; i--) {
          const rk = String(vals[i][keyCol] || '').trim().toLowerCase();
          const rn = String(vals[i][1] || '').trim().toLowerCase();
          if ((targetKey && rk === targetKey) || (targetName && rn === targetName)) {
            sh.deleteRow(i + 2);
            deleted++;
          }
        }
      }
      return jsonOut_({ ok: true, action: 'delete', deleted: deleted });
    }

    return jsonOut_({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}
`;
}

function atomicWriteFile(targetPath, data) {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, targetPath);
  } catch {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    fs.writeFileSync(targetPath, data);
  }
}

function saveRegisteredLeads(items) {
  try {
    atomicWriteFile(REG_JSON_PATH, Buffer.from(JSON.stringify(items, null, 2), 'utf8'));
    atomicWriteFile(REG_CSV_PATH, buildExcelCsvBuffer(items));
  } catch (e) {
    console.error('[saveRegisteredLeads] Error:', e.message);
  }
}

function findMatchingRegistered(nk, ico, dk, sk, regList) {
  for (const r of regList) {
    const rKey = normalizeLeadName(r.name || r.key);
    if (nk && ((r.key && r.key === nk) || (rKey && rKey === nk))) return r;
    if (ico && r.ico && String(r.ico).trim() === String(ico).trim()) return r;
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
    if (!d) continue;
    const dKey = normalizeLeadName(d.name || d.key);
    if (nk && ((d.key && d.key === nk) || (dKey && dKey === nk))) return true;
    if (dk && d.domainKey && d.domainKey === dk) return true;
    if (sk && d.socialKey && d.socialKey === sk) return true;
  }
  return false;
}

// --- Discovery Filters & Noise Guards ---
const ARTIST_NOISE_RE = /(malíř\s*pokoj|malování\s*pokoj|malířské\s*(?:a\s*natěračské\s*)?práce|malujeme\s*levně|natěrač|sádrokarton|antigraffiti|odstranění\s*graffiti|odstraňování\s*graffiti|čištění\s*(?:graffiti|fasád)|papírnictví|výtvarné\s*potřeby|malířský\s*váleček|plakát(?:y|ů)?\b|obraz(?:y|ové)?\s*(?:na\s*plátn|reprodukce)|fototapet|tapety\s*na\s*zeď|samolepk(?:y)?\s*na\s*zeď|základní\s*umělecká\s*škola|\bzuš\b|mateřská\s*škola|příspěvková\s*organizace|nehtové\s*studio|manikúra|pedikúra|kadeřnictví|kadeřnic|hair\s*atelier|\bhair\b|barber|kosmetika|masáž|permanentní\s*make|úklidové\s*služby|správa\s*nemovitostí|malování\s*na\s*obličej|český\s*rozhlas|\brozhlas\b|televize|\bmappa\b)/i;

const ESHOP_AND_PORTAL_HOST_RE = /(\.gov\.cz|rozhlas\.cz|ceskatelevize\.cz|mappaostrava\.cz|seznam\.cz|szn\.cz|cmp\.seznam|wikipedia\.org|wikimedia\.org|youtube\.com|youtu\.be|tiktok\.com|pinterest\.|firmy\.cz|mapy\.cz|mapy\.com|google\.|heureka\.cz|zbozi\.cz|alza\.cz|mall\.cz|allegro\.cz|hornbach\.cz|obi\.cz|bauhaus\.cz|posters\.cz|dovido\.cz|gario\.cz|biano\.cz|favi\.cz|ikea\.com|jysk\.cz|sbazar\.cz|bazos\.cz|sreality\.cz|idnes\.cz|novinky\.cz|seznamzpravy\.cz|denik\.cz|blesk\.cz|aktualne\.cz|lidovky\.cz|e15\.cz|czechcrunch\.cz|kudyznudy\.cz|tripadvisor\.|booking\.com|airbnb\.|wolt\.com|foodora\.cz|bolt\.eu|damejidlo\.cz|znamylekar\.cz|ulekare\.cz|najisto\.cz|zivefirmy\.cz|zlatestranky\.cz|katalog-firem|rejstrik-firem|kurzy\.cz|justice\.cz|ares\.gov\.cz|penize\.cz|finmag\.cz|podnikatel\.cz|jobs\.cz|prace\.cz|atmoskop\.cz|startupjobs\.cz|linkedin\.com|vertexaisearch\.cloud\.google\.com)/i;

const MSK_CITIES_RE = /(ostrava|karvin|havířov|havirov|frýdek|frydek|místek|mistek|opava|třinec|trinec|nový\s*jičín|novy\s*jicin|bohumín|bohumin|orlová|orlova|kopřivnice|koprivnice|český\s*těšín|cesky\s*tesin|hlučín|hlucin|krnov|bruntál|bruntal|bílovec|bilovec|studénka|studenka|frenštát|frenstat|frýdlant|frydlant)/i;

const OTHER_CZECH_CITIES_RE = /\b(praha|prague|brno|plzeň|plzen|liberec|olomouc|české\s*budějovice|ceske\s*budejovice|hradec\s*králové|hradec\s*kralove|pardubice|ústí\s*nad\s*labem|usti\s*nad\s*labem|zlín|zlin|jihlava|karlovy\s*vary|kladno|most|teplice|děčín|decin|chomutov|mladá\s*boleslav|bratislava|košice|kosice)\b/i;

function isNoisyArtist(text) {
  return ARTIST_NOISE_RE.test(String(text || ''));
}

function isCrossCityNoise(text, city, mode) {
  const s = String(text || '');
  if (!MSK_CITIES_RE.test(city)) return false;
  if (!OTHER_CZECH_CITIES_RE.test(s)) return false;
  // Allow if it also explicitly mentions the target MSK city or MSK region
  if (MSK_CITIES_RE.test(s) || /moravskoslez/i.test(s)) return false;
  return mode !== 'artist' || /\b(praha|prague|brno|bratislava)\b/i.test(s);
}

function isBreadcrumbOrJunkTitle(title) {
  const t = String(title || '').trim();
  if (!t || t.length < 2 || t.length > 95) return true;
  if (/^(návštěva|navštívit|další|více|web|webové\s*stránky|obrázky|videa|mapy|zobrazit|profil|kontakt|kontakty|domů|home|menu|rezervace|instagram|facebook|přihlásit\s*se|log\s*in|sign\s*up|cookies|souhlas)/i.test(t)) return true;
  if (/^https?:\/\//i.test(t)) return true;
  // Matches Seznam SERP breadcrumb anchors like "instagram . com /kavarnavexilu" or "propublikum.cz / Graffiti"
  if (/^[a-z0-9.\-]+\s*\.\s*(?:cz|com|eu|sk|org|net|info|art|studio)\b/i.test(t)) return true;
  if (/\b(?:instagram|facebook)\s*\.\s*com\b/i.test(t)) return true;
  if (t.includes(' › ') && /\.(cz|com|eu|sk)\b/i.test(t)) return true;
  return false;
}

function cleanDisplayTitle(rawTitle) {
  return String(rawTitle || '')
    .replace(/\s*\(@[^)]+\)\s*/g, ' ')
    .replace(/\s*[\|•\-–—]\s*(Instagram|Facebook|Photos\s*and\s*videos|Fotky\s*a\s*videa|Firmy\.cz|Seznam\.cz|Oficiální\s*stránky|Oficiální\s*web|Domů|Home).*$/i, '')
    .replace(/^[\s\-–—|:•]+/, '')
    .replace(/[\s\-–—|:•]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// --- Discovery 1: Firmy.cz (JSON-LD + HTML fallback) ---
async function discoverFirmycz(city, mode, rawSegment, customQuery = '', limit = 15) {
  const segment = normalizeSegment(rawSegment, mode);
  const cq = sanitizeCustomQuery(customQuery);
  const maxPages = limit > 55 ? 4 : (limit > 25 ? 3 : 2);
  const urls = [];
  if (cq) {
    for (let pg = 1; pg <= maxPages; pg++) {
      urls.push(`https://www.firmy.cz/?q=${encodeURIComponent(cq + ' ' + city)}${pg > 1 ? '&page=' + pg : ''}`);
    }
  }
  if (mode === 'artist') {
    if (!cq) urls.push('https://www.firmy.cz/Remesla-a-sluzby/Umelecke-a-zabavni-sluzby/Umelci/Maliri-a-ilustratori/kraj-moravskoslezsky');
    const aQueries = cq ? ['mural art'] : ['mural art', 'graffiti na zakázku', 'umělecká malba na zeď'];
    for (const q of aQueries) {
      urls.push(`https://www.firmy.cz/?q=${encodeURIComponent(q + ' ' + city)}`);
      if (!cq && limit > 20) urls.push(`https://www.firmy.cz/?q=${encodeURIComponent(q + ' ' + city)}&page=2`);
    }
  } else {
    const baseQueries = segment === 'health'
      ? ['zubní klinika stomatologie', 'soukromá klinika ordinace']
      : segment === 'lifestyle'
        ? ['tetovací studio tattoo', 'fitness centrum gym']
        : segment === 'office'
          ? ['architektonický ateliér studio', 'IT firma software marketingová agentura']
          : ['kavárna specialty coffee', 'bistro restaurace hotel'];
    const queries = cq ? [baseQueries[0]] : baseQueries;
    for (const q of queries) {
      urls.push(`https://www.firmy.cz/?q=${encodeURIComponent(q + ' ' + city)}`);
      if (!cq) {
        for (let pg = 2; pg <= maxPages; pg++) {
          urls.push(`https://www.firmy.cz/?q=${encodeURIComponent(q + ' ' + city)}&page=${pg}`);
        }
      }
    }
  }

  const items = [];
  const pages = await Promise.allSettled(urls.map(u => safeFetchText(u, 7500)));

  for (const p of pages) {
    if (p.status !== 'fulfilled' || !p.value.ok || !p.value.html) continue;
    const { html, finalUrl } = p.value;
    if (/cmp\.seznam\.cz/i.test(finalUrl)) continue;

    let addedFromPage = 0;
    const ldMatches = html.matchAll(/<script[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/gi);
    for (const m of ldMatches) {
      try {
        const parsed = JSON.parse(m[1].trim());
        const arr = Array.isArray(parsed) ? parsed : (parsed['@graph'] || [parsed]);
        for (const node of arr) {
          if (!node || node['@type'] === 'WebSite' || node['@type'] === 'BreadcrumbList') continue;
          const list = Array.isArray(node.itemListElement) ? node.itemListElement : [node];
          for (const el of list) {
            const obj = el?.item || el;
            if (!obj || !obj.name || obj['@type'] === 'WebSite') continue;
            const name = String(obj.name).trim();
            if (!name || /^firmy\.cz$/i.test(name)) continue;
            const desc = String(obj.description || '').trim();
            if (mode === 'artist' && isNoisyArtist(`${name} ${desc}`)) continue;

            const addrObj = obj.address || {};
            const addr = [addrObj.streetAddress, addrObj.addressLocality].filter(Boolean).join(', ');
            if (isCrossCityNoise(`${name} ${addr}`, city, mode)) continue;

            const sameAsList = Array.isArray(obj.sameAs) ? obj.sameAs : (obj.sameAs ? [obj.sameAs] : []);
            let website = '';
            let instagram = '';
            let facebook = '';
            for (const rawLink of sameAsList) {
              const s = String(rawLink || '').trim();
              if (!/^https?:\/\//i.test(s) || /firmy\.cz|seznam\.cz|mapy\.cz/i.test(s)) continue;
              if (!instagram && /instagram\.com/i.test(s)) {
                instagram = normalizeSocialUrl(s, 'instagram');
              } else if (!facebook && /facebook\.com/i.test(s)) {
                facebook = normalizeSocialUrl(s, 'facebook');
              } else if (!website && !ESHOP_AND_PORTAL_HOST_RE.test(s)) {
                website = ensureHttpUrl(s);
              }
            }
            if (!website && obj.url && typeof obj.url === 'string' && !/firmy\.cz/i.test(obj.url)) {
              website = ensureHttpUrl(obj.url);
            }
            const firmyczUrl = (obj.url && typeof obj.url === 'string' && /firmy\.cz/i.test(obj.url)) ? obj.url : '';
            const sources = ['Firmy.cz'];
            if (website) sources.push('Web');
            if (instagram) sources.push('Instagram');
            if (facebook) sources.push('Facebook');

            items.push({
              name,
              segment,
              address: addr || city,
              website,
              phone: String(obj.telephone || '').trim(),
              email: String(obj.email || '').trim(),
              instagram,
              facebook,
              firmyczUrl,
              snippet: desc.slice(0, 300),
              sources
            });
            addedFromPage++;
          }
        }
      } catch {}
    }

    // HTML card fallback if JSON-LD was absent/empty
    if (addedFromPage === 0) {
      const detailMatches = html.matchAll(/<a[^>]+href="(https?:\/\/(?:www\.)?firmy\.cz\/detail\/\d+[^"#?]*)"[^>]*>([\s\S]*?)<\/a>/gi);
      const seenDetail = new Set();
      for (const dm of detailMatches) {
        const dUrl = decodeHtml(dm[1]).trim();
        if (seenDetail.has(dUrl)) continue;
        const title = cleanDisplayTitle(stripTags(dm[2]));
        if (isBreadcrumbOrJunkTitle(title)) continue;
        if (mode === 'artist' && isNoisyArtist(title)) continue;
        if (isCrossCityNoise(title, city, mode)) continue;
        seenDetail.add(dUrl);
        items.push({
          name: title,
          segment,
          address: city,
          website: '',
          phone: '',
          email: '',
          instagram: '',
          facebook: '',
          firmyczUrl: dUrl,
          snippet: '',
          sources: ['Firmy.cz']
        });
      }
    }
  }
  return items;
}

// --- Discovery 2: Seznam.cz Search (Web + Socials with strict deduplication) ---
async function discoverSeznam(city, mode, rawSegment, customQuery = '', limit = 15) {
  const segment = normalizeSegment(rawSegment, mode);
  const cq = sanitizeCustomQuery(customQuery);
  const queries = cq
    ? [
        `${cq} ${city}`,
        `site:instagram.com ${cq} ${city}`,
        `site:facebook.com ${cq} ${city}`
      ]
    : mode === 'artist'
    ? [
        `mural graffiti malba na zeď ${city}`,
        `autorské malby na zeď muralista street art ${city}`,
        `site:instagram.com mural graffiti streetart ${city}`,
        `site:facebook.com graffiti zakázky malby na zeď ${city}`
      ]
    : segment === 'health'
      ? [
          `soukromá zubní klinika stomatologie ${city}`,
          `site:instagram.com stomatologie zubní klinika ${city}`,
          `site:facebook.com zubní klinika ordinace ${city}`
        ]
      : segment === 'lifestyle'
        ? [
            `tetovací studio fitness centrum ${city}`,
            `site:instagram.com tattoo studio fitness ${city}`,
            `site:facebook.com fitness tattoo studio ${city}`
          ]
        : segment === 'office'
          ? [
              `architektonický ateliér design studio IT firma ${city}`,
              `site:instagram.com architekti studio agentura ${city}`,
              `site:facebook.com architekti design studio ${city}`
            ]
          : [
              `kavárna bistro pražírna ${city}`,
              `site:instagram.com kavárna bistro ${city}`,
              `site:facebook.com kavárna bistro restaurace ${city}`
            ];

  const byCanonical = new Map();
  const fetchUrls = queries.map(q => `https://search.seznam.cz/?q=${encodeURIComponent(q)}`);
  if (limit > 20) {
    for (const q of queries.slice(0, 2)) {
      fetchUrls.push(`https://search.seznam.cz/?q=${encodeURIComponent(q)}&from=10`);
    }
  }
  const pages = await Promise.allSettled(
    fetchUrls.map(u => safeFetchText(u, 7500))
  );

  for (const p of pages) {
    if (p.status !== 'fulfilled' || !p.value.ok || !p.value.html) continue;
    const html = p.value.html;
    const linkMatches = html.matchAll(/<a[^>]+href="(https?:\/\/[^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi);

    for (const m of linkMatches) {
      const rawHref = decodeHtml(m[1]).trim();
      const rawTitle = stripTags(m[2]);

      if (!rawHref || ESHOP_AND_PORTAL_HOST_RE.test(rawHref)) continue;
      if (isBreadcrumbOrJunkTitle(rawTitle)) continue;

      const igUrl = /instagram\.com\//i.test(rawHref) ? normalizeSocialUrl(rawHref, 'instagram') : '';
      const fbUrl = /facebook\.com\//i.test(rawHref) ? normalizeSocialUrl(rawHref, 'facebook') : '';
      if ((/instagram\.com/i.test(rawHref) && !igUrl) || (/facebook\.com/i.test(rawHref) && !fbUrl)) {
        continue; // Post, reel, hashtag, sharer, group, etc.
      }

      const webUrl = (!igUrl && !fbUrl) ? ensureHttpUrl(rawHref) : '';
      if (!igUrl && !fbUrl && !webUrl) continue;

      const domainKey = webUrl ? getDomainKey(webUrl) : '';
      if (webUrl && !domainKey) continue;

      let cleanName = cleanDisplayTitle(rawTitle);
      if (mode === 'artist' && cleanName.length > 25) {
        cleanName = cleanName.replace(/\s*[–\-|•:]\s*(graffiti|malby|autorské|nástěnná|street\s*art|mural).*$/i, '').trim() || cleanName;
      }
      if (isBreadcrumbOrJunkTitle(cleanName) || cleanName.length < 2) continue;
      if (cleanName.length > 75) cleanName = cleanName.slice(0, 75).trim();

      if (mode === 'artist' && isNoisyArtist(`${cleanName} ${rawTitle} ${rawHref}`)) continue;
      if (isCrossCityNoise(`${cleanName} ${rawTitle} ${rawHref}`, city, mode)) continue;

      const canonicalKey = igUrl
        ? `ig:${igUrl.toLowerCase()}`
        : fbUrl
          ? `fb:${fbUrl.toLowerCase()}`
          : `dom:${domainKey}`;

      let cleanWebUrl = webUrl;
      if (cleanWebUrl) {
        try {
          const u = new URL(cleanWebUrl);
          cleanWebUrl = `${u.protocol}//${u.host}${u.pathname === '/' ? '/' : u.pathname}`;
        } catch {}
      }

      const sourceLabel = igUrl ? 'Instagram' : fbUrl ? 'Facebook' : 'Web';
      const existing = byCanonical.get(canonicalKey);
      if (!existing) {
        byCanonical.set(canonicalKey, {
          name: cleanName,
          segment,
          address: city,
          website: cleanWebUrl,
          phone: '',
          email: '',
          instagram: igUrl,
          facebook: fbUrl,
          firmyczUrl: '',
          snippet: `Nalezeno přes Seznam.cz: ${rawTitle.slice(0, 180)}`,
          sources: [sourceLabel]
        });
      } else if (cleanName.length > existing.name.length && existing.name.length < 10) {
        existing.name = cleanName;
      }
    }
  }

  return Array.from(byCanonical.values());
}

// --- Discovery 3: OpenStreetMap (Multi-mirror Overpass nwr + Nominatim fallback) ---
const MSK_BBOX_MAP = {
  'ostrava': '49.750,18.140,49.890,18.360',
  'karvina': '49.815,18.490,49.885,18.600',
  'havirov': '49.745,18.380,49.815,18.490',
  'frydek-mistek': '49.650,18.300,49.720,18.410',
  'opava': '49.910,17.840,49.970,17.960',
  'trinec': '49.640,18.620,49.710,18.730',
  'novy jicin': '49.570,17.970,49.620,18.050',
  'bohumin': '49.880,18.310,49.930,18.400',
  'orlova': '49.820,18.390,49.875,18.470',
  'koprivnice': '49.575,18.110,49.620,18.185',
  'cesky tesin': '49.720,18.580,49.770,18.660'
};

const OVERPASS_MIRRORS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass-api.de/api/interpreter'
];

async function resolveCityBbox(city) {
  const norm = stripDiacritics(String(city || 'Ostrava').toLowerCase().trim());
  if (MSK_BBOX_MAP[norm]) return MSK_BBOX_MAP[norm];
  try {
    const u = `https://nominatim.openstreetmap.org/search?city=${encodeURIComponent(city)}&countrycodes=cz&format=json&limit=1`;
    const r = await fetch(u, {
      headers: { 'User-Agent': 'LegalyLeadFinder/4.1 (https://legaly-lead-finder.onrender.com)', 'Accept': 'application/json' },
      signal: AbortSignal.timeout(4000)
    });
    if (r.ok) {
      const arr = await r.json();
      if (Array.isArray(arr) && arr[0]?.boundingbox?.length === 4) {
        const [south, north, west, east] = arr[0].boundingbox.map(Number);
        if ([south, north, west, east].every(Number.isFinite)) {
          const bbox = `${south.toFixed(3)},${west.toFixed(3)},${north.toFixed(3)},${east.toFixed(3)}`;
          MSK_BBOX_MAP[norm] = bbox;
          return bbox;
        }
      }
    }
  } catch {}
  return MSK_BBOX_MAP['ostrava'];
}

async function discoverOsm(city, mode, rawSegment, limit = 15, customQuery = '') {
  const segment = normalizeSegment(rawSegment, mode);
  const cq = sanitizeCustomQuery(customQuery);
  const bbox = await resolveCityBbox(city);

  let filterExpr = mode === 'artist'
    ? `nwr["craft"="artist"](${bbox});`
    : segment === 'health'
      ? `nwr["amenity"~"^(dentist|clinic|doctors)$"](${bbox});nwr["healthcare"~"^(dentist|clinic|doctor|centre|physiotherapist)$"](${bbox});`
      : segment === 'lifestyle'
        ? `nwr["shop"~"^(tattoo|beauty|hairdresser)$"](${bbox});nwr["leisure"="fitness_centre"](${bbox});`
        : segment === 'office'
          ? `nwr["office"](${bbox});`
          : `nwr["amenity"~"^(cafe|restaurant|bar)$"](${bbox});nwr["tourism"="hotel"](${bbox});`;

  if (cq && mode !== 'artist') {
    const extraClauses = [];
    if (/(barber|kadeř|kader|holič)/i.test(cq)) extraClauses.push(`nwr["shop"="hairdresser"](${bbox});`);
    if (/cowork/i.test(cq)) extraClauses.push(`nwr["office"="coworking"](${bbox});`);
    if (/veterin/i.test(cq)) extraClauses.push(`nwr["amenity"="veterinary"](${bbox});`);
    if (/(hotel|penzion|boutique)/i.test(cq)) extraClauses.push(`nwr["tourism"~"^(hotel|guest_house)$"](${bbox});`);
    if (/pivovar/i.test(cq)) extraClauses.push(`nwr["craft"="brewery"](${bbox});nwr["amenity"="pub"](${bbox});`);
    if (/(jóga|yoga|pilates|gym|fitness|crossfit)/i.test(cq)) extraClauses.push(`nwr["leisure"~"^(fitness_centre|sports_centre)$"](${bbox});`);
    if (/dětsk|detsk/i.test(cq)) extraClauses.push(`nwr["amenity"="cafe"]["kids_area"](${bbox});`);
    if (extraClauses.length) filterExpr = extraClauses.join('');
  }

  const q = `[out:json][timeout:10];(${filterExpr});out center body ${Math.min(Math.max(limit * 4, 60), 180)};`;
  const out = [];
  const deadline = Date.now() + 11500;

  for (const mirror of OVERPASS_MIRRORS) {
    const rem = deadline - Date.now();
    if (rem <= 1200) break;
    try {
      const resp = await fetch(mirror, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
          'Accept': 'application/json',
          'User-Agent': 'LegalyLeadFinder/4.1'
        },
        body: 'data=' + encodeURIComponent(q),
        signal: AbortSignal.timeout(Math.min(5500, rem))
      });
      if (!resp.ok) continue;
      const txt = await resp.text();
      if (!txt.trim().startsWith('{')) continue;
      const data = JSON.parse(txt);
      if (!Array.isArray(data.elements) || !data.elements.length) continue;

      for (const el of data.elements) {
        const t = el.tags || {};
        if (!t.name) continue;
        const name = String(t.name).trim();
        if (mode === 'artist' && (isNoisyArtist(name) || /(galerie\s*výtvarného\s*umění|městská\s*galerie|dům\s*umění)/i.test(name))) continue;
        if (t['operator:type'] === 'public' || t['operator:type'] === 'government') continue;

        const web = ensureHttpUrl(t.website || t['contact:website'] || t.url || '');
        const ig = normalizeSocialUrl(t['contact:instagram'] || t.instagram || '', 'instagram');
        const fb = normalizeSocialUrl(t['contact:facebook'] || t.facebook || '', 'facebook');
        const phone = String(t.phone || t['contact:phone'] || t['contact:mobile'] || '').trim();
        const email = String(t.email || t['contact:email'] || '').trim();
        const streetPart = [t['addr:street'], t['addr:housenumber']].filter(Boolean).join(' ');
        const cityPart = t['addr:city'] || city;
        const address = [streetPart, cityPart].filter(Boolean).join(', ');

        const sources = ['Mapy/OSM'];
        if (web) sources.push('Web');
        if (ig) sources.push('Instagram');
        if (fb) sources.push('Facebook');

        out.push({
          name,
          segment,
          address: address || city,
          website: web,
          phone,
          email,
          instagram: ig,
          facebook: fb,
          firmyczUrl: '',
          snippet: t.description ? String(t.description).slice(0, 240) : '',
          sources
        });
      }
      if (out.length > 0) break;
    } catch {}
  }

  // Nominatim search fallback if Overpass mirrors were rate-limited/sparse OR customQuery is specified
  if (mode !== 'artist' && (cq || out.length < 5)) {
    const nomTerms = cq
      ? [cq]
      : segment === 'health'
      ? ['zubní klinika', 'stomatologie', 'ordinace']
      : segment === 'lifestyle'
        ? ['fitness', 'tattoo']
        : segment === 'office'
          ? ['architekti', 'software', 'kancelář']
          : ['kavárna', 'bistro', 'restaurace'];

    for (const term of nomTerms) {
      try {
        const u = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(term + ' ' + city)}&countrycodes=cz&format=json&extratags=1&limit=${Math.min(Math.max(limit, 15), 40)}`;
        const r = await fetch(u, {
          headers: { 'User-Agent': 'LegalyLeadFinder/4.1 (https://legaly-lead-finder.onrender.com)', 'Accept': 'application/json' },
          signal: AbortSignal.timeout(4000)
        });
        if (!r.ok) continue;
        const arr = await r.json();
        if (!Array.isArray(arr)) continue;
        for (const ni of arr) {
          const nm = String(ni.name || (ni.display_name || '').split(',')[0] || '').trim();
          if (!nm || nm.toLowerCase() === city.toLowerCase()) continue;
          if (mode === 'artist' && isNoisyArtist(nm)) continue;
          const et = ni.extratags || {};
          const web = ensureHttpUrl(et.website || et['contact:website'] || '');
          const ig = normalizeSocialUrl(et['contact:instagram'] || et.instagram || '', 'instagram');
          const fb = normalizeSocialUrl(et['contact:facebook'] || et.facebook || '', 'facebook');
          const sources = ['Mapy/OSM'];
          if (web) sources.push('Web');
          if (ig) sources.push('Instagram');
          if (fb) sources.push('Facebook');

          out.push({
            name: nm,
            segment,
            address: String(ni.display_name || city).split(',').slice(0, 3).join(',').trim() || city,
            website: web,
            phone: String(et.phone || et['contact:phone'] || '').trim(),
            email: String(et.email || et['contact:email'] || '').trim(),
            instagram: ig,
            facebook: fb,
            firmyczUrl: '',
            snippet: '',
            sources
          });
        }
      } catch {}
    }
  }

  return out;
}

// --- Discovery 4: Cloud-Proof Gemini Google-Search Grounded Discovery ---
function isModelDead(modelId) {
  const until = deadModels.get(modelId);
  if (!until) return false;
  if (Date.now() > until) {
    deadModels.delete(modelId);
    return false;
  }
  return true;
}

function markModelDead(modelId, ttlMs = 15 * 60 * 1000) {
  deadModels.set(modelId, Date.now() + ttlMs);
  if (activeModel === modelId) activeModel = null;
}

function isGroundedModelDead(modelId) {
  const until = deadGroundedModels.get(modelId);
  if (!until) return false;
  if (Date.now() > until) {
    deadGroundedModels.delete(modelId);
    return false;
  }
  return true;
}

function markGroundedModelDead(modelId, ttlMs = 15 * 60 * 1000) {
  deadGroundedModels.set(modelId, Date.now() + ttlMs);
}

async function discoverGeminiSearch(city, mode, rawSegment, apiKey, limit = 12, customQuery = '') {
  if (!apiKey) return [];
  const segment = normalizeSegment(rawSegment, mode);
  const cq = sanitizeCustomQuery(customQuery);
  const countWanted = Math.min(Math.max(limit + 5, 12), 30);

  const baseSegDesc = segment === 'health'
    ? 'soukromých zubních klinik, stomatologických center, dentálních hygien nebo soukromých lékařských klinik (VYLUČ státní/fakultní nemocnice a pojišťovny)'
    : segment === 'lifestyle'
      ? 'tetovacích studií (tattoo), moderních fitness center, crossfit/yoga studií nebo barbershopů/beauty salonů'
      : segment === 'office'
        ? 'soukromých architektonických ateliérů, interiérových/design studií, IT a softwarových firem, coworkingů nebo marketingových agentur'
        : 'soukromých kaváren, pražíren kávy, moderních bister, restaurací nebo boutique hotelů';
  const segDesc = cq
    ? `soukromých podniků zaměřených konkrétně na "${cq}" (v rámci segmentu: ${baseSegDesc})`
    : baseSegDesc;

  const prompt = mode === 'artist'
    ? `Pomocí vyhledávání najdi ${countWanted} skutečných muralistů, street-art a graffiti umělců, autorů zakázkových nástěnných maleb nebo ilustrátorů${cq ? ` zaměřených na "${cq}"` : ''} působících v lokalitě ${city} a Moravskoslezský kraj (nebo realizujících zakázkové malby na zeď v ČR včetně Ostravy/MSK).
VYLUČ malíře pokojů, natěrače, e-shopy s plakáty/obrazy (posters.cz apod.), odstraňování graffiti, ZUŠ a státní galerie.
Pro každého uveď na samostatný řádek PŘESNĚ tento formát oddělený svislítkem:
NÁZEV | PŘÍMÁ_URL_WEBU_NEBO_INSTAGRAMU | MĚSTO_NEBO_ADRESA | KRÁTKÝ_POPIS_TVORBY
Pravidla: V poli URL vypiš skutečnou veřejnou adresu (např. https://www.domena.cz nebo https://www.instagram.com/profil nebo https://www.facebook.com/stranka). Nevypisuj žádný úvodní ani závěrečný text.`
    : `Pomocí vyhledávání najdi ${countWanted} skutečných ${segDesc} přímo ve městě ${city} (Moravskoslezský kraj).
Pro každý podnik uveď na samostatný řádek PŘESNĚ tento formát oddělený svislítkem:
NÁZEV | PŘÍMÁ_URL_WEBU_NEBO_INSTAGRAMU | ULICE_A_MĚSTO | KRÁTKÝ_POPIS_PODNIKU
Pravidla: V poli URL vypiš skutečnou veřejnou adresu webu podniku (např. https://www.domena.cz) nebo jeho Instagram/Facebook profil. Nevypisuj žádný úvodní ani závěrečný text.`;

  const modelsToTry = GEMINI_GROUNDED_CANDIDATES.filter(m => !isGroundedModelDead(m));
  if (!modelsToTry.length) return [];

  for (const model of modelsToTry) {
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.1, maxOutputTokens: countWanted > 18 ? 3200 : 2200 }
        }),
        signal: AbortSignal.timeout(16000)
      });

      if (!resp.ok) {
        const errTxt = (await resp.text().catch(() => '')).slice(0, 1500);
        console.warn(`[GeminiSearch] ${model} HTTP ${resp.status}: ${errTxt.slice(0, 260)}`);
        if (resp.status === 404 || resp.status === 403 || resp.status === 400 || (resp.status === 429 && /(limit:\s*0|PerDay|GenerateRequestsPerDay|quota)/i.test(errTxt))) {
          markGroundedModelDead(model);
        }
        continue;
      }

      const data = await resp.json();
      const fullText = (data?.candidates?.[0]?.content?.parts || [])
        .map(p => p.text || '')
        .join('\n')
        .trim();
      if (!fullText) continue;

      const leads = [];
      for (const rawLine of fullText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || !line.includes('|')) continue;
        const cols = line.split('|').map(c => c.trim());
        if (cols.length < 2) continue;

        const nm = cols[0]
          .replace(/^[\-*\d.)\s]+/, '')
          .replace(/\*\*/g, '')
          .replace(/^["„]|["“]$/g, '')
          .trim();
        if (!nm || nm.length < 2 || nm.length > 85 || /^(název|nazev|jméno|podnik)$/i.test(nm)) continue;

        const urlField = cols[1] || '';
        const addrField = cols.length >= 4 ? cols[2] : city;
        const descField = (cols.length >= 4 ? cols.slice(3).join(' ') : (cols[2] || '')).replace(/\*\*/g, '').trim();

        if (mode === 'artist' && isNoisyArtist(`${nm} ${descField} ${urlField}`)) continue;
        if (isCrossCityNoise(`${nm} ${addrField} ${urlField}`, city, mode)) continue;

        // Extract explicit http(s) URLs OR bare domains/socials from urlField
        const rawTokens = urlField.match(/(?:https?:\/\/[^\s|,;)\]>]+|(?:www\.)?[a-zA-Z0-9.\-]+\.(?:cz|com|eu|sk|art|studio|org|net)(?:\/[^\s|,;)\]>]*)?)/gi) || [];
        let web = '';
        let ig = '';
        let fb = '';
        let fcz = '';
        const srcSet = new Set();

        for (const tok of rawTokens) {
          const cleaned = tok.replace(/[.,;)\]>]+$/, '');
          if (/vertexaisearch\.cloud\.google\.com/i.test(cleaned)) continue;
          if (/instagram\.com/i.test(cleaned)) {
            const normIg = normalizeSocialUrl(cleaned, 'instagram');
            if (normIg) { ig = normIg; srcSet.add('Instagram'); }
          } else if (/facebook\.com/i.test(cleaned)) {
            const normFb = normalizeSocialUrl(cleaned, 'facebook');
            if (normFb) { fb = normFb; srcSet.add('Facebook'); }
          } else if (/firmy\.cz\/detail\//i.test(cleaned)) {
            fcz = ensureHttpUrl(cleaned);
            if (fcz) srcSet.add('Firmy.cz');
          } else if (!ESHOP_AND_PORTAL_HOST_RE.test(cleaned)) {
            const normWeb = ensureHttpUrl(cleaned);
            if (normWeb && !web) {
              web = normWeb;
              srcSet.add('Web');
            }
          }
        }

        if (srcSet.size === 0) continue;

        leads.push({
          name: nm,
          segment,
          address: (addrField && addrField.length >= 2 && !/^https?:\/\//i.test(addrField)) ? addrField : city,
          website: web,
          phone: '',
          email: '',
          instagram: ig,
          facebook: fb,
          firmyczUrl: fcz,
          snippet: descField.slice(0, 280),
          sources: Array.from(srcSet)
        });
      }

      if (leads.length > 0) return leads;
    } catch (e) {
      console.warn(`[GeminiSearch] ${model} ERR: ${e.message}`);
    }
  }
  return [];
}

// --- Combined Multi-Source Lead Discovery ---
async function discoverLeads({ city, mode, segment: rawSegment, customQuery = '', limit, dismissed, excludeKeys = [] }) {
  const cleanCity = String(city || 'Ostrava').trim() || 'Ostrava';
  const cleanMode = mode === 'artist' ? 'artist' : 'business';
  const segment = normalizeSegment(rawSegment, cleanMode);
  const cleanCustomQuery = sanitizeCustomQuery(customQuery);
  const wantedLimit = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 100);

  const regList = loadRegisteredLeads();
  const excludedList = [
    ...(Array.isArray(dismissed) ? dismissed : []),
    ...(Array.isArray(excludeKeys) ? excludeKeys : [])
  ];
  const tasks = [
    discoverGeminiSearch(cleanCity, cleanMode, segment, savedApiKey, wantedLimit, cleanCustomQuery),
    discoverFirmycz(cleanCity, cleanMode, segment, cleanCustomQuery, wantedLimit),
    discoverOsm(cleanCity, cleanMode, segment, wantedLimit, cleanCustomQuery),
    discoverSeznam(cleanCity, cleanMode, segment, cleanCustomQuery, wantedLimit)
  ];

  const settled = await Promise.allSettled(tasks);
  const allRaw = [];
  for (const s of settled) {
    if (s.status === 'fulfilled' && Array.isArray(s.value)) {
      allRaw.push(...s.value);
    }
  }

  const merged = new Map();
  const domainToKey = new Map();
  const socialToKey = new Map();

  for (const item of allRaw) {
    if (!item || !item.name) continue;
    const nameKey = normalizeLeadName(item.name);
    if (!nameKey || nameKey.length < 2) continue;
    if (isBreadcrumbOrJunkTitle(item.name)) continue;

    const dk = getDomainKey(item.website);
    const sk = getSocialKey(item.instagram, item.facebook);

    const existingKey = (merged.has(nameKey) ? nameKey : null)
      || (dk && domainToKey.get(dk))
      || (sk && socialToKey.get(sk));

    if (!existingKey) {
      const rec = {
        name: item.name.trim(),
        city: cleanCity,
        mode: cleanMode,
        segment,
        customQuery: cleanCustomQuery,
        address: item.address || cleanCity,
        website: ensureHttpUrl(item.website) || '',
        phone: item.phone || '',
        email: item.email || '',
        instagram: normalizeSocialUrl(item.instagram, 'instagram') || '',
        facebook: normalizeSocialUrl(item.facebook, 'facebook') || '',
        firmyczUrl: ensureHttpUrl(item.firmyczUrl) || '',
        snippet: item.snippet || '',
        sources: Array.from(new Set((item.sources || []).filter(Boolean))),
        googleMapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(item.name.trim() + ' ' + cleanCity)}`
      };
      merged.set(nameKey, rec);
      if (dk) domainToKey.set(dk, nameKey);
      if (sk) socialToKey.set(sk, nameKey);
    } else {
      const ex = merged.get(existingKey);
      if (!ex.website && item.website) ex.website = ensureHttpUrl(item.website);
      if (!ex.phone && item.phone) ex.phone = item.phone;
      if (!ex.email && item.email) ex.email = item.email;
      if (!ex.instagram && item.instagram) ex.instagram = normalizeSocialUrl(item.instagram, 'instagram');
      if (!ex.facebook && item.facebook) ex.facebook = normalizeSocialUrl(item.facebook, 'facebook');
      if (!ex.firmyczUrl && item.firmyczUrl) ex.firmyczUrl = ensureHttpUrl(item.firmyczUrl);
      if (item.address && item.address.length > (ex.address || '').length && ex.address === cleanCity) {
        ex.address = item.address;
      }
      if (item.snippet && !ex.snippet) {
        ex.snippet = item.snippet;
      } else if (item.snippet && ex.snippet && !ex.snippet.includes(item.snippet.slice(0, 30)) && ex.snippet.length < 220) {
        ex.snippet = `${ex.snippet} | ${item.snippet}`.slice(0, 360);
      }
      ex.sources = Array.from(new Set([...ex.sources, ...(item.sources || []).filter(Boolean)]));
      if (dk && !domainToKey.has(dk)) domainToKey.set(dk, existingKey);
      if (sk && !socialToKey.has(sk)) socialToKey.set(sk, existingKey);
    }
  }

  const unseen = Array.from(merged.values()).filter(l => !isLeadExcluded(l, regList, excludedList));
  if (!unseen.length) {
    return {
      ok: false,
      leads: [],
      error: 'Všechny nalezené kontakty v této kategorii už máte zaevidované (nebo se žádné nenašly).'
    };
  }

  unseen.sort((a, b) => {
    const score = (x) => {
      let p = 0;
      if (x.website) p += 9;
      if (x.firmyczUrl) p += 5;
      if (x.snippet && x.snippet.length > 35 && !/^Nalezeno přes Seznam/i.test(x.snippet)) p += 4;
      if (x.phone || x.email) p += 3;
      if (x.instagram || x.facebook) p += 3;
      if (x.address && x.address !== cleanCity) p += 2;
      if (cleanMode === 'artist' && /(mural|graffit|street\s*art|zeď|zdi|stěn|fasád)/i.test(`${x.name} ${x.snippet}`)) p += 6;
      return p + x.sources.length;
    };
    return score(b) - score(a);
  });

  return {
    ok: true,
    leads: unseen.slice(0, wantedLimit),
    totalDiscovered: unseen.length,
    skippedSeen: merged.size - unseen.length,
    error: null
  };
}

// --- Website Scraping & ARES ---
function extractMetaContent(html, attrValueRegex) {
  const re1 = new RegExp(`<meta[^>]+(?:name|property)=["'](?:${attrValueRegex})["'][^>]+content=["']([^"']+)["']`, 'i');
  const m1 = html.match(re1);
  if (m1) return decodeHtml(m1[1]).trim();
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["'](?:${attrValueRegex})["']`, 'i');
  const m2 = html.match(re2);
  return m2 ? decodeHtml(m2[1]).trim() : '';
}

function extractCleanPhones(rawHtml, visibleText) {
  const phoneSet = new Set();
  const addNormalized = (raw) => {
    if (phoneSet.size >= 3) return;
    const digits = String(raw || '').replace(/[^\d+]/g, '');
    let nine = '';
    if (/^\+420[2-79]\d{8}$/.test(digits)) nine = digits.slice(4);
    else if (/^00420[2-79]\d{8}$/.test(digits)) nine = digits.slice(5);
    else if (/^[2-79]\d{8}$/.test(digits)) nine = digits;
    if (!nine) return;
    // Reject obvious sequential/dummy patterns
    if (/^(\d)\1{8}$/.test(nine) || nine === '123456789') return;
    phoneSet.add(`+420 ${nine.slice(0, 3)} ${nine.slice(3, 6)} ${nine.slice(6)}`);
  };

  // 1. Explicit tel: links in HTML
  for (const m of String(rawHtml || '').matchAll(/href=["']tel:([^"'?#]+)["']/gi)) {
    addNormalized(decodeHtml(m[1]));
  }

  // 2. Visible text only (prevents grabbing JS/CSS/SVG/attribute 9-digit integers):
  // Require either +420 prefix, 3-3-3 separators, or phone label context
  const txt = String(visibleText || '');
  for (const m of txt.matchAll(/(?:\+420|00420)[\s\-./]*([2-79]\d{2})[\s\-./]*(\d{3})[\s\-./]*(\d{3})\b/g)) {
    addNormalized(`+420${m[1]}${m[2]}${m[3]}`);
  }
  for (const m of txt.matchAll(/(?:tel\.?|telefon|mobil|volejte|kontakt)[^\d+]{0,18}([2-79]\d{2}[\s\-./]?\d{3}[\s\-./]?\d{3})\b/gi)) {
    addNormalized(m[1]);
  }
  for (const m of txt.matchAll(/\b([67]\d{2})[\s\u00A0\-]([0-9]{3})[\s\u00A0\-]([0-9]{3})\b/g)) {
    addNormalized(`${m[1]}${m[2]}${m[3]}`);
  }

  return Array.from(phoneSet);
}

function extractCleanEmails(rawHtml, visibleText) {
  const ignoreRe = /(sentry|wixpress|example\.com|yourdomain|email\.cz\/|\.(png|jpg|jpeg|gif|svg|webp|avif|woff|woff2|ttf|eot|css|js|map|pdf)$|^(noreply|no-reply|donotreply|gdpr|privacy|webmaster|hostmaster|postmaster|abuse)@)/i;
  const genPrefRe = /^(info|kontakt|contact|recepce|reception|office|obchod|objednavky|rezervace|reservation|booking|hello|ahoj|podpora|support|klinika|ordinace|sales|marketing|studio|kavarna|bistro|sekretariat)@/i;
  const emailSet = new Set();

  for (const m of String(rawHtml || '').matchAll(/href=["']mailto:([^"'?#]+)["']/gi)) {
    const em = decodeHtml(m[1]).trim().toLowerCase().replace(/\.$/, '');
    if (/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,12}$/.test(em) && !ignoreRe.test(em)) {
      emailSet.add(em);
    }
  }
  for (const m of String(visibleText || '').matchAll(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,12}/g)) {
    const em = m[0].toLowerCase().replace(/\.$/, '');
    if (!ignoreRe.test(em)) emailSet.add(em);
  }

  const emails = Array.from(emailSet).slice(0, 6);
  return {
    emails,
    genericEmails: emails.filter(e => genPrefRe.test(e)),
    directEmails: emails.filter(e => !genPrefRe.test(e))
  };
}

const NON_PHOTO_URL_RE = /(?:^data:image|^javascript:|^blob:|\.(?:svg|ico|gif|pdf|mp4|webm|woff2?)(?:[?#]|$)|[?&](?:format|ext)=(?:svg|ico|gif)\b|(?:^|[\/,])blur_\d+\b|(?:^|[\/_\-.?&=])(?:1x1|2x2|pixel|logo|logotyp|icon|ikona|favicon|avatar|profilovka|badge|sprite|spinner|loader|cookie|gravatar|analytics|flag|arrow|placeholder|blank|spacer|transparent|captcha|recaptcha|banner|reklama|button|btn|emoji|wp-smiley|smilie|qrcode|qr-code|voucher|poukaz|certifikat|certificate|award|seal|signature|podpis|stars|rating|payment|platba|visa|mastercard|gopay|comgate|heureka|zbozi)(?:[\/_\-.?&#=]|$)|maps\.gstatic|maps\.googleapis|facebook\.com\/tr|facebook\.com\/images\/fb_icon|static\.xx\.fbcdn\.net|rsrc\.php|t51\.2885-19|doubleclick|googlesyndication|googletagmanager|gravatar\.com|wp-includes\/images|s\.w\.org\/images)/i;

function hasSmallUrlDimensions(u) {
  try {
    // Check explicit small dimensions in URL path, e.g. -150x150.jpg, /w_180,h_120/, /200x100/
    for (const m of u.pathname.matchAll(/(?:^|[\/_\-.])(\d{1,4})x(\d{1,4})(?=[\/_\-.]|$)/gi)) {
      const w = parseInt(m[1], 10);
      const h = parseInt(m[2], 10);
      if ((w === 1 && h === 1) || (w === 2 && h === 2)) return true;
      // Ignore aspect-ratio tokens like 16x9, 4x3, 3x2
      if (w >= 20 && h >= 20 && !(w === 16 && h === 9)) {
        if (w < 300 || h < 180 || (w <= 300 && h < 300)) return true;
      }
    }
    const wTransform = u.pathname.match(/(?:^|[\/,])w_(\d{2,4})(?=[\/,]|$)/i);
    if (wTransform && parseInt(wTransform[1], 10) > 0 && parseInt(wTransform[1], 10) < 300) return true;
    const hTransform = u.pathname.match(/(?:^|[\/,])h_(\d{2,4})(?=[\/,]|$)/i);
    if (hTransform && parseInt(hTransform[1], 10) > 0 && parseInt(hTransform[1], 10) < 200) return true;

    for (const param of ['w', 'width', 'h', 'height', 'size', 's']) {
      const val = u.searchParams.get(param);
      if (val && /^\d+$/.test(val.trim())) {
        const num = parseInt(val.trim(), 10);
        if (num > 0 && num < 300) return true;
      }
    }
  } catch {}
  return false;
}

function isLikelyPhotoUrl(urlStr) {
  if (!urlStr) return false;
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const full = u.toString();
  if (NON_PHOTO_URL_RE.test(full)) return false;
  if (hasSmallUrlDimensions(u)) return false;
  return true;
}

function getCanonicalImageKey(urlStr) {
  try {
    const u = new URL(urlStr);
    u.hash = '';
    const hostLower = u.hostname.toLowerCase();
    const pathLower = u.pathname.toLowerCase();
    if (hostLower.endsWith('wixstatic.com')) {
      const wixMatch = u.pathname.match(/^\/media\/([^\/]+)/i);
      if (wixMatch) return `${u.origin.toLowerCase()}/media/${wixMatch[1].toLowerCase()}`;
    }
    if (pathLower === '/_next/image' && u.searchParams.get('url')) {
      return `${u.origin.toLowerCase()}/_next/image?url=${u.searchParams.get('url')}`;
    }
    if (/\.(jpe?g|png|webp|avif|gif)$/i.test(pathLower)) {
      // Collapse WordPress / CMS size suffixes (-1024x683.jpg vs .jpg) so we don't duplicate the same photo
      const baseNoSize = u.pathname.replace(/-\d{2,4}x\d{2,4}(?=\.(?:jpe?g|png|webp|avif)$)/i, '');
      return `${u.origin.toLowerCase()}${baseNoSize}`;
    }
    return `${u.origin.toLowerCase()}${u.pathname}${u.search}`;
  } catch {
    return String(urlStr || '').toLowerCase();
  }
}

function parseBestSrcsetEntry(srcset) {
  const raw = String(srcset || '').trim();
  if (!raw) return { url: '', score: -1 };
  let bestUrl = '';
  let bestScore = -1;
  // Split srcset entries without breaking commas inside Cloudinary/Wix URLs (e.g. /w_800,h_600/)
  const parts = raw
    .replace(/(\s\d+(?:w|(?:\.\d+)?x))\s*,\s*/gi, '$1\n')
    .replace(/,\s+(?=(?:https?:\/\/|\/\/|\/))/gi, '\n')
    .split('\n');

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // Fallback split if standard URLs had no descriptor before comma
    const subParts = /\s\d+(?:w|(?:\.\d+)?x)$/i.test(trimmed) ? [trimmed] : trimmed.split(/,\s+/);
    for (const sp of subParts) {
      const tokens = sp.trim().split(/\s+/).filter(Boolean);
      if (!tokens.length) continue;
      const candUrl = tokens[0].replace(/^,+|,+$/g, '');
      const desc = tokens[1] || '';
      let score = 1;
      const wm = desc.match(/^(\d+)w$/i);
      const xm = desc.match(/^(\d+(?:\.\d+)?)x$/i);
      if (wm) score = parseInt(wm[1], 10);
      else if (xm) score = Math.round(parseFloat(xm[1]) * 600);
      if (score >= 300 || (!wm && score > 0)) {
        if (score > bestScore) {
          bestScore = score;
          bestUrl = candUrl;
        }
      }
    }
  }
  return { url: bestUrl, score: bestScore };
}

function parseBestSrcsetUrl(srcset) {
  return parseBestSrcsetEntry(srcset).url;
}

function parseDeclaredImgPx(tag, attr) {
  const attrRe = new RegExp(`\\b${attr}\\s*=\\s*(?:["']\\s*(\\d+)(?:px)?\\s*["']|(\\d+)(?:px)?(?=\\s|>|\\/))`, 'i');
  const m = tag.match(attrRe);
  if (m) return parseInt(m[1] || m[2], 10) || 0;
  const styleM = tag.match(/\bstyle=["']([^"']+)["']/i);
  if (styleM) {
    const stRe = new RegExp(`(?:^|;)\\s*(?:max-)?${attr}\\s*:\\s*(\\d+)px\\b`, 'i');
    const sm = styleM[1].match(stRe);
    if (sm) return parseInt(sm[1], 10) || 0;
  }
  return 0;
}

function extractImagesFromHtml(html, baseUrl, maxCount = VISION_CANDIDATE_LIMIT, existing = [], options = {}) {
  const { metaOnly = false, skipMeta = false } = options;
  const out = [];
  const seen = new Set();

  const tryAdd = (rawUrl) => {
    if (out.length >= maxCount) return false;
    const cleaned = decodeHtml(String(rawUrl || '')).trim().replace(/^["']|["']$/g, '');
    if (!cleaned || /^(data:|javascript:|blob:|mailto:|tel:|#)/i.test(cleaned)) return false;
    let resolved;
    try {
      resolved = new URL(cleaned, baseUrl);
      resolved.hash = '';
    } catch {
      return false;
    }
    const str = resolved.toString();
    if (!isLikelyPhotoUrl(str)) return false;
    const canon = getCanonicalImageKey(str);
    if (seen.has(canon)) return false;
    seen.add(canon);
    out.push(str);
    return true;
  };

  for (const prev of (existing || [])) {
    tryAdd(prev);
  }
  if (out.length >= maxCount || !html) return out;
  const htmlStr = String(html);

  if (!skipMeta) {
    // Priority 1a: og:image & twitter:image meta tags
    for (const m of htmlStr.matchAll(/<meta\b[^>]*>/gi)) {
      if (out.length >= maxCount) break;
      const tag = m[0];
      const propMatch = tag.match(/(?:property|name)=["']([^"']+)["']/i);
      if (!propMatch) continue;
      const prop = propMatch[1].toLowerCase().trim();
      if (prop === 'og:image' || prop === 'og:image:secure_url' || prop === 'og:image:url' || prop === 'twitter:image' || prop === 'twitter:image:src') {
        const contentMatch = tag.match(/content=["']([^"']+)["']/i);
        if (contentMatch && contentMatch[1]) tryAdd(contentMatch[1]);
      }
    }

    // Priority 1b: JSON-LD image fields (skipping Person / MenuItem / Product & logo fields)
    const skippedLdTypes = /^(Person|MenuItem|Product|Offer|Brand|ListItem|Review)$/i;
    const collectJsonLdImages = (node) => {
      if (!node || out.length >= maxCount) return;
      if (Array.isArray(node)) {
        for (const el of node) collectJsonLdImages(el);
        return;
      }
      if (typeof node !== 'object') return;
      const rawType = Array.isArray(node['@type']) ? node['@type'].join(',') : String(node['@type'] || '');
      if (!skippedLdTypes.test(rawType.trim())) {
        const imgField = node.image || node.photo || node.photos;
        if (imgField) {
          const imgs = Array.isArray(imgField) ? imgField : [imgField];
          for (const im of imgs) {
            if (typeof im === 'string') tryAdd(im);
            else if (im && typeof im === 'object') {
              const w = Number(im.width) || 0;
              const h = Number(im.height) || 0;
              if ((w > 0 && w < 300) || (h > 0 && h < 300)) continue;
              if (typeof im.url === 'string') tryAdd(im.url);
              else if (typeof im.contentUrl === 'string') tryAdd(im.contentUrl);
            }
          }
        }
      }
      if (Array.isArray(node['@graph'])) collectJsonLdImages(node['@graph']);
    };

    for (const m of htmlStr.matchAll(/<script[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
      if (out.length >= maxCount) break;
      try {
        collectJsonLdImages(JSON.parse(m[1].trim()));
      } catch {}
    }
  }

  if (metaOnly || out.length >= maxCount) return out;

  // Priority 2: Gallery lightbox links (<a href="...full.jpg|png|webp">) — full-res photos behind small thumbnails
  for (const m of htmlStr.matchAll(/<a\b[^>]*\bhref=["']([^"'#]+)["'][^>]*>/gi)) {
    if (out.length >= maxCount) break;
    const tag = m[0];
    const href = decodeHtml(m[1]).trim();
    if (!/\.(?:jpe?g|png|webp)(?:[?].*)?$/i.test(href)) continue;
    if (/\b(?:logo|icon|avatar|banner|voucher|poukaz|certifik|menu|jideln|cenik)\b/i.test(tag)) continue;
    tryAdd(href);
  }

  // Priority 3: <img> tags (preferring full-res data-* / largest srcset variant; drop < 300px declared)
  for (const m of htmlStr.matchAll(/<img\b[^>]*>/gi)) {
    if (out.length >= maxCount) break;
    const tag = m[0];

    const classIdMatch = tag.match(/\b(?:class|id)=["']([^"']+)["']/i);
    if (classIdMatch && /(?:^|[\s_\-])(?:logo|custom-logo|site-logo|brand|favicon|icon|avatar|author|testimonial|review|badge|sprite|spinner|loader|cookie|flag|banner|promo-banner|ad-banner|emoji|wp-smiley|payment|partner|sponsor)(?:$|[\s_\-])/i.test(classIdMatch[1])) {
      continue;
    }

    const altMatch = tag.match(/\balt=["']([^"']+)["']/i);
    if (altMatch && /\b(?:logo|logotyp|ikona|favicon|avatar|qr\s*k[oó]d)\b/i.test(altMatch[1])) {
      continue;
    }

    const getAttr = (attrName) => {
      const re = new RegExp(`\\b${attrName}=["']([^"']+)["']`, 'i');
      const am = tag.match(re);
      return am ? decodeHtml(am[1]).trim() : '';
    };

    const bestDataSrcset = parseBestSrcsetEntry(getAttr('data-srcset'));
    const bestSrcset = parseBestSrcsetEntry(getAttr('srcset'));
    const topSrcset = bestDataSrcset.score >= bestSrcset.score ? bestDataSrcset : bestSrcset;

    const declW = parseDeclaredImgPx(tag, 'width');
    const declH = parseDeclaredImgPx(tag, 'height');
    const hasSmallDeclared = (declW > 0 && declW < 300) || (declH > 0 && declH < 300);

    if (hasSmallDeclared) {
      // Rescue ONLY if responsive srcset explicitly provides a >= 600w full-size photo with photo-like aspect ratio
      const okAspect = !(declW > 0 && declH > 0 && (declW / declH > 3.2 || declH / declW > 2.5));
      if (topSrcset.url && topSrcset.score >= 600 && declW >= 200 && (declH === 0 || declH >= 150) && okAspect) {
        tryAdd(topSrcset.url);
      }
      continue;
    }

    const candidates = [
      getAttr('data-large_image'),
      getAttr('data-full-url'),
      getAttr('data-orig-file'),
      topSrcset.score >= 400 ? topSrcset.url : '',
      getAttr('data-original'),
      getAttr('data-src'),
      getAttr('data-lazy-src'),
      topSrcset.url,
      getAttr('src')
    ].filter(Boolean);

    for (const c of candidates) {
      if (tryAdd(c)) break;
    }
  }

  // Priority 4: <picture><source srcset="..."> & inline hero/gallery background-image URLs
  if (out.length < maxCount) {
    for (const m of htmlStr.matchAll(/<source\b[^>]*\b(?:data-)?srcset=["']([^"']+)["'][^>]*>/gi)) {
      if (out.length >= maxCount) break;
      const tag = m[0];
      if (/type=["']image\/(?:svg|gif|avif)/i.test(tag)) continue;
      const mediaM = tag.match(/max-width\s*:\s*(\d+)px/i);
      if (mediaM && parseInt(mediaM[1], 10) < 400) continue;
      const best = parseBestSrcsetUrl(decodeHtml(m[1]));
      if (best) tryAdd(best);
    }
  }

  if (out.length < maxCount) {
    for (const m of htmlStr.matchAll(/background(?:-image)?\s*:\s*url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
      if (out.length >= maxCount) break;
      tryAdd(m[2]);
    }
  }

  return out;
}

function discoverGalleryUrls(homeHtml, baseUrl, maxUrls = 2) {
  let baseHost = '';
  try { baseHost = new URL(baseUrl).hostname.replace(/^www\./, ''); } catch { return []; }

  const highRe = /(?:interier|interiery|interiér|prostory|prostor|provozovn|ordinace|klinik|kancelar|prostredi|prostředí|mural|street-?art|graffit|fasad|nasten|malb)/i;
  const medRe = /(?:fotogalerie|galerie|gallery|portfolio|realizace|reference|fotky|photos|works|projekty|projects)/i;
  const skipRe = /(?:jidelni|napojovy|menu|cenik|ceník|eshop|e-shop|kosik|cart|gdpr|cookies|kariera|nas-tym|nás-tým|team|lekari|lékaři|personal|kontakt|blog|aktuality|novinky)/i;

  const scored = [];
  const seen = new Set();

  for (const m of String(homeHtml || '').matchAll(/<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = decodeHtml(m[1]).trim();
    const label = stripTags(m[2]).trim();
    const combined = `${href} ${label}`;
    if (skipRe.test(href)) continue;

    let score = 0;
    if (highRe.test(href)) score += 12;
    if (highRe.test(label)) score += 10;
    if (medRe.test(href)) score += 8;
    if (medRe.test(label)) score += 7;
    if (score === 0) continue;

    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.hostname.replace(/^www\./, '') !== baseHost) continue;
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
      resolved.hash = '';
      const str = resolved.toString();
      if (str === baseUrl || seen.has(str)) continue;
      if (/\.(pdf|jpg|jpeg|png|svg|webp|gif|zip|doc|docx|mp4)$/i.test(resolved.pathname)) continue;
      seen.add(str);
      scored.push({ url: str, score });
    } catch {}
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxUrls).map(x => x.url);
}

function discoverGalleryUrl(homeHtml, baseUrl) {
  return discoverGalleryUrls(homeHtml, baseUrl, 1)[0] || '';
}

function discoverContactUrls(homeHtml, baseUrl) {
  const out = [];
  const seen = new Set();
  let baseHost = '';
  try { baseHost = new URL(baseUrl).hostname.replace(/^www\./, ''); } catch { return out; }

  const addCandidate = (u) => {
    try {
      const resolved = new URL(u, baseUrl);
      if (resolved.hostname.replace(/^www\./, '') !== baseHost) return;
      resolved.hash = '';
      const str = resolved.toString();
      if (str === baseUrl || seen.has(str)) return;
      if (/\.(pdf|jpg|jpeg|png|svg|webp|zip|doc|docx)$/i.test(resolved.pathname)) return;
      seen.add(str);
      out.push(str);
    } catch {}
  };

  for (const m of String(homeHtml || '').matchAll(/<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = decodeHtml(m[1]).trim();
    const label = stripTags(m[2]);
    if (/(kontakt|contact|o-nas|o\s*nás|about|impressum|provozovn)/i.test(`${href} ${label}`)) {
      addCandidate(href);
      if (out.length >= 3) break;
    }
  }

  for (const p of ['/kontakt', '/kontakty', '/contact', '/o-nas']) {
    addCandidate(p);
  }
  return out.slice(0, 3);
}

async function scrapeWebsite(lead) {
  const normWeb = ensureHttpUrl(lead.website);
  const normIg = normalizeSocialUrl(lead.instagram, 'instagram') || (/(instagram\.com)/i.test(normWeb) ? normalizeSocialUrl(normWeb, 'instagram') : '');
  const normFb = normalizeSocialUrl(lead.facebook, 'facebook') || (/(facebook\.com)/i.test(normWeb) ? normalizeSocialUrl(normWeb, 'facebook') : '');
  const isSocialOnlyWeb = /(instagram\.com|facebook\.com)/i.test(normWeb);

  const res = {
    scraped: false,
    finalUrl: (!isSocialOnlyWeb && normWeb) ? normWeb : '',
    ico: null,
    emails: [],
    directEmails: [],
    genericEmails: [],
    phones: [],
    instagram: normIg,
    facebook: normFb,
    images: [],
    imagesMeta: [],
    imagesNote: '',
    imageCandidates: [],
    title: '',
    textSnippet: lead.snippet || '',
    error: null
  };

  if (normWeb && !isSocialOnlyWeb) {
    const home = await safeFetchText(normWeb, 7500);
    if (home.ok && home.html) {
      res.scraped = true;
      res.finalUrl = home.finalUrl;
      let combinedHtml = home.html;

      const tm = home.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      if (tm) res.title = decodeHtml(tm[1]).replace(/\s+/g, ' ').trim();

      const metaDesc = extractMetaContent(home.html, 'description') || extractMetaContent(home.html, 'og:description');
      const ogTitle = extractMetaContent(home.html, 'og:title');

      const homeText = stripTags(home.html);
      const hasIcoOnHome = /(?:I[ČC]O?|identifika[čc]n[íi]\s+[čc][íi]slo)[^\d]{0,15}\d{8}\b/i.test(homeText);
      const hasEmailOnHome = /mailto:|[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/i.test(home.html);

      if (!hasIcoOnHome || !hasEmailOnHome) {
        const subDeadline = Date.now() + 4500;
        const contactUrls = discoverContactUrls(home.html, home.finalUrl);
        for (const cUrl of contactUrls) {
          const rem = subDeadline - Date.now();
          if (rem <= 500) break;
          const k = await safeFetchText(cUrl, rem);
          if (k.ok && k.html && k.html.length > 200) {
            combinedHtml += '\n' + k.html;
            const kTxt = stripTags(k.html);
            if (/(?:I[ČC]O?)[^\d]{0,15}\d{8}\b/i.test(kTxt) && /@/.test(k.html)) break;
          }
        }
      }

      const combinedVisibleText = stripTags(combinedHtml);

      for (const m of combinedVisibleText.matchAll(/(?:I[ČC]O?|identifika[čc]n[íi]\s+[čc][íi]slo)[^\d]{0,18}(\d{8})\b/gi)) {
        if (testCzechIco(m[1])) {
          res.ico = m[1];
          break;
        }
      }

      const emOut = extractCleanEmails(combinedHtml, combinedVisibleText);
      res.emails = emOut.emails;
      res.genericEmails = emOut.genericEmails;
      res.directEmails = emOut.directEmails;

      res.phones = extractCleanPhones(combinedHtml, combinedVisibleText);

      if (!res.instagram) {
        for (const m of combinedHtml.matchAll(/https?:\/\/(?:www\.)?instagram\.com\/[a-zA-Z0-9._\-]+\/?/gi)) {
          const candidate = normalizeSocialUrl(m[0], 'instagram');
          if (candidate) { res.instagram = candidate; break; }
        }
      }
      if (!res.facebook) {
        for (const m of combinedHtml.matchAll(/https?:\/\/(?:www\.|m\.)?facebook\.com\/(?:people\/[^/"'?#]+\/\d+|[a-zA-Z0-9.\-_]+)\/?/gi)) {
          const candidate = normalizeSocialUrl(m[0], 'facebook');
          if (candidate) { res.facebook = candidate; break; }
        }
      }

      const snippetParts = [
        res.title || ogTitle,
        metaDesc,
        homeText.slice(0, 1100),
        lead.snippet
      ].filter(Boolean);
      res.textSnippet = Array.from(new Set(snippetParts)).join(' | ').slice(0, 1600);

      // Collect up to ~14 candidate photos (meta/JSON-LD + gallery/interior/portfolio subpages + homepage images)
      // NOTE: res.images stays [] until Gemini Vision verifies them in enrichBatch!
      const galleryUrls = discoverGalleryUrls(home.html, home.finalUrl, 2);
      let candidates = extractImagesFromHtml(home.html, home.finalUrl, 3, [], { metaOnly: true });

      if (galleryUrls.length > 0) {
        const gResps = await Promise.all(
          galleryUrls.map(gUrl => safeFetchText(gUrl, 3600).catch(() => ({ ok: false, html: '', finalUrl: gUrl })))
        );
        for (let gi = 0; gi < gResps.length; gi++) {
          const gResp = gResps[gi];
          if (gResp && gResp.ok && gResp.html) {
            const cap = Math.min(VISION_CANDIDATE_LIMIT, candidates.length + 8);
            candidates = extractImagesFromHtml(gResp.html, gResp.finalUrl || galleryUrls[gi], cap, candidates, { skipMeta: true });
          }
          if (candidates.length >= 11) break;
        }
      }

      candidates = extractImagesFromHtml(home.html, home.finalUrl, VISION_CANDIDATE_LIMIT, candidates);
      res.imageCandidates = candidates;
    } else {
      res.error = home.error || `HTTP ${home.status}`;
    }
  }

  // Best-effort OpenGraph scrape for IG/FB social-first leads (or when web scrape failed / had 0 photo candidates)
  if (!res.scraped || res.imageCandidates.length === 0) {
    const socialTargets = [res.instagram, res.facebook].filter(Boolean);
    for (const socialTarget of socialTargets) {
      if (res.scraped && res.imageCandidates.length > 0) break;
      const sResp = await safeFetchText(socialTarget, 3800);
      if (sResp.ok && sResp.html) {
        const ogT = extractMetaContent(sResp.html, 'og:title');
        const ogD = extractMetaContent(sResp.html, 'og:description') || extractMetaContent(sResp.html, 'description');
        const isLoginWall = /^(login|přihlásit|sign\s*up|facebook\s*[–\-]\s*přihlaste)/i.test(ogT);
        const parts = [];
        if (ogT && !isLoginWall) parts.push(ogT);
        if (ogD && !/create an account or log in/i.test(ogD)) parts.push(ogD);
        if (!res.scraped && parts.length > 0) {
          res.scraped = true;
          const bioTxt = parts.join(' | ');
          res.textSnippet = [bioTxt, res.textSnippet].filter(Boolean).join(' | ').slice(0, 1400);
          if (!res.emails.length) {
            const bioEm = extractCleanEmails('', bioTxt);
            res.emails = bioEm.emails;
            res.directEmails = bioEm.directEmails;
            res.genericEmails = bioEm.genericEmails;
          }
          if (!res.phones.length) {
            res.phones = extractCleanPhones('', bioTxt);
          }
        }
        if (res.imageCandidates.length < VISION_CANDIDATE_LIMIT) {
          const ogImg = extractMetaContent(sResp.html, 'og:image') || extractMetaContent(sResp.html, 'twitter:image');
          if (ogImg) {
            res.imageCandidates = extractImagesFromHtml(
              `<meta property="og:image" content="${ogImg}">`,
              socialTarget,
              VISION_CANDIDATE_LIMIT,
              res.imageCandidates,
              { metaOnly: true }
            );
          }
        }
      }
    }
  }

  return res;
}

async function lookupAres(ico, name, city, mode) {
  const validIco = (ico && testCzechIco(ico)) ? String(ico).trim() : null;
  const out = {
    found: false,
    ico: validIco,
    obchodniJmeno: null,
    pravniFormaKod: null,
    pravniForma: null,
    isPublic: false,
    isPublicInstitution: false,
    sidlo: null,
    aresUrl: null,
    justiceUrl: null,
    error: null
  };

  // In artist mode, ONLY call ARES if we scraped a verified IČO (never guess artist handles by name!)
  if (mode === 'artist' && !validIco) {
    return out;
  }

  const headers = {
    'Accept': 'application/json',
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': 'LegalyLeadFinder/4.1'
  };

  try {
    let rec = null;
    if (validIco) {
      const r = await fetch(`https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/${validIco}`, {
        headers,
        signal: AbortSignal.timeout(6000)
      });
      if (r.ok) rec = await r.json();
    } else if (name) {
      const cleanSearch = String(name)
        .replace(/[^\p{L}\p{N}\s.\-&]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      // Require at least 3 Latin/Czech letters/digits so pure CJK or gibberish doesn't hit ARES poorly
      if (cleanSearch.length >= 3 && /[a-zA-ZáčďéěíňóřšťúůýžÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]/.test(cleanSearch)) {
        const r = await fetch('https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/vyhledat', {
          method: 'POST',
          headers,
          body: JSON.stringify({ obchodniJmeno: cleanSearch, start: 0, pocet: 5 }),
          signal: AbortSignal.timeout(6000)
        });
        if (r.ok) {
          const d = await r.json();
          const list = Array.isArray(d.ekonomickeSubjekty) ? d.ekonomickeSubjekty : [];
          if (list.length > 0) {
            const normTarget = stripDiacritics(normalizeLeadName(cleanSearch));
            const targetTokens = normTarget.split(' ').filter(t => t.length >= 3);
            const normCity = stripDiacritics(String(city || '').toLowerCase().trim());

            let best = null;
            let bestScore = -1;
            for (const cand of list) {
              if (!cand || !cand.ico || !cand.obchodniJmeno) continue;
              const candNorm = stripDiacritics(normalizeLeadName(cand.obchodniJmeno));
              const obec = stripDiacritics(String(cand.sidlo?.nazevObce || '').toLowerCase());
              const kraj = stripDiacritics(String(cand.sidlo?.nazevKraje || '').toLowerCase());
              const fullAddr = stripDiacritics(String(cand.sidlo?.textovaAdresa || '').toLowerCase());

              const exactName = candNorm === normTarget;
              const matchedTokens = targetTokens.filter(tok => candNorm.includes(tok)).length;
              const tokenRatio = targetTokens.length > 0 ? matchedTokens / targetTokens.length : 0;

              // Guard against false-positive fuzzy matches
              if (!exactName && tokenRatio < 0.6) continue;

              const cityMatch = normCity && (obec.includes(normCity) || fullAddr.includes(normCity));
              const mskMatch = /moravskoslez/.test(kraj) || MSK_CITIES_RE.test(obec);

              // Require either location match in city/MSK OR exact normalized business name
              if (!cityMatch && !mskMatch && !exactName) continue;

              const candScore = (exactName ? 10 : Math.round(tokenRatio * 6)) + (cityMatch ? 8 : mskMatch ? 4 : 0);
              if (candScore > bestScore) {
                bestScore = candScore;
                best = cand;
              }
            }
            rec = best;
          }
        }
      }
    }

    if (rec && rec.ico) {
      const code = String(rec.pravniForma || '').trim();
      const lf = getLegalFormInfo(code, rec.obchodniJmeno);
      out.found = true;
      out.ico = String(rec.ico);
      out.obchodniJmeno = rec.obchodniJmeno || null;
      out.pravniFormaKod = code || null;
      out.pravniForma = lf.label;
      out.isPublic = lf.isPublic;
      out.isPublicInstitution = lf.isPublic;
      out.sidlo = rec.sidlo?.textovaAdresa || null;
      out.aresUrl = `https://ares.gov.cz/ekonomicke-subjekty?ico=${rec.ico}`;
      out.justiceUrl = `https://or.justice.cz/ias/ui/rejstrik-$firma?ico=${rec.ico}`;
    }
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

// --- Gemini Model Probe, Failover & Batch Evaluation ---
async function probeWorkingGeminiModelInternal(apiKey, forceRefresh = false) {
  let candidates = [...GEMINI_CANDIDATES];
  lastProbeLog = [];

  for (const m of candidates) {
    if (!forceRefresh && isModelDead(m)) continue;
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'OK' }] }],
          generationConfig: { maxOutputTokens: 5 }
        }),
        signal: AbortSignal.timeout(8000)
      });
      if (r.ok) {
        lastProbeLog.push(`${m}: HTTP 200`);
        activeModel = m;
        deadModels.delete(m);
        return m;
      }
      const errBody = (await r.text().catch(() => '')).slice(0, 200);
      lastProbeLog.push(`${m}: HTTP ${r.status}`);
      if (r.status === 404 || r.status === 400 || (r.status === 429 && /(limit:\s*0|PerDay|GenerateRequestsPerDay)/i.test(errBody))) {
        markModelDead(m);
      }
    } catch (e) {
      lastProbeLog.push(`${m}: ERR ${e.message}`);
    }
  }

  // Dynamic model list fallback if all static candidates failed
  try {
    const listR = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`, {
      signal: AbortSignal.timeout(6000)
    });
    if (listR.ok) {
      const d = await listR.json();
      for (const mod of (d.models || [])) {
        const id = String(mod.name || '').replace(/^models\//, '');
        if (!/^gemini-/i.test(id) || /(image|imagen|veo|tts|audio|live|embed|aqa|vision|robotics|gemma|1\.0|1\.5)/i.test(id)) continue;
        if (!(mod.supportedGenerationMethods || []).includes('generateContent')) continue;
        if (candidates.includes(id) || isModelDead(id)) continue;
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${id}:generateContent?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'OK' }] }], generationConfig: { maxOutputTokens: 5 } }),
          signal: AbortSignal.timeout(7000)
        });
        if (r.ok) {
          lastProbeLog.push(`${id}: HTTP 200`);
          activeModel = id;
          return id;
        }
      }
    }
  } catch {}

  return null;
}

async function resolveWorkingGeminiModel(apiKey, forceRefresh = false) {
  if (!apiKey) return null;
  if (!forceRefresh && activeModel && !isModelDead(activeModel)) return activeModel;
  if (!forceRefresh && activeModelProbePromise) return activeModelProbePromise;
  const p = probeWorkingGeminiModelInternal(apiKey, forceRefresh).finally(() => {
    if (activeModelProbePromise === p) activeModelProbePromise = null;
  });
  if (!forceRefresh) activeModelProbePromise = p;
  return p;
}

function parseGeminiJsonArray(rawText) {
  let cleaned = String(rawText || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) throw new Error('Prázdná odpověď z modelu');

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const sanitized = cleaned.replace(/,\s*([\]}])/g, '$1');
    try {
      parsed = JSON.parse(sanitized);
    } catch {
      const aStart = sanitized.indexOf('[');
      const aEnd = sanitized.lastIndexOf(']');
      if (aStart !== -1 && aEnd > aStart) {
        parsed = JSON.parse(sanitized.slice(aStart, aEnd + 1));
      } else {
        const oStart = sanitized.indexOf('{');
        const oEnd = sanitized.lastIndexOf('}');
        if (oStart !== -1 && oEnd > oStart) {
          parsed = JSON.parse(sanitized.slice(oStart, oEnd + 1));
        } else {
          throw new Error('Odpověď neobsahuje platný JSON');
        }
      }
    }
  }

  if (Array.isArray(parsed)) {
    return parsed.flat().filter(x => x && typeof x === 'object');
  }
  if (parsed && typeof parsed === 'object') {
    const arrProp = parsed.results || parsed.items || parsed.leads || parsed.evaluations || Object.values(parsed).find(Array.isArray);
    if (Array.isArray(arrProp)) return arrProp.flat().filter(x => x && typeof x === 'object');
    if ('icp_score' in parsed || 'fit_category' in parsed || 'keep' in parsed || 'kind' in parsed) return [parsed];
  }
  return [];
}

async function callGeminiBatchWithFailover(prompt, expectedCount, apiKey) {
  if (!apiKey) {
    return { ok: false, model: null, aiMap: new Map(), error: 'Na serveru chybí nastavený GEMINI_API_KEY.' };
  }

  const primary = await resolveWorkingGeminiModel(apiKey);
  const orderedModels = [];
  if (primary) orderedModels.push(primary);
  for (const c of GEMINI_CANDIDATES) {
    if (!orderedModels.includes(c) && !isModelDead(c)) orderedModels.push(c);
  }
  if (!orderedModels.length) orderedModels.push(...GEMINI_CANDIDATES.slice(0, 3));

  let lastError = 'Nepodařilo se získat odpověď z Gemini API.';

  for (const model of orderedModels) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.25,
              responseMimeType: 'application/json',
              maxOutputTokens: 8192
            }
          }),
          signal: AbortSignal.timeout(32000)
        });

        if (!resp.ok) {
          const errSnippet = (await resp.text().catch(() => '')).slice(0, 280);
          console.warn(`[GeminiBatch] ${model} (attempt ${attempt + 1}) HTTP ${resp.status}: ${errSnippet}`);
          lastError = `Gemini ${model} vrátil HTTP ${resp.status}`;

          if (resp.status === 400 || resp.status === 404) {
            markModelDead(model, 30 * 60 * 1000);
            break; // switch to next model immediately
          }
          if (resp.status === 429 && /(limit:\s*0|PerDay|GenerateRequestsPerDay)/i.test(errSnippet)) {
            markModelDead(model, 15 * 60 * 1000);
            lastError = `Model ${model} vyčerpal denní kvótu (HTTP 429)`;
            break;
          }
          if ((resp.status === 429 || resp.status >= 500) && attempt === 0) {
            if (activeModel === model) activeModel = null;
            await new Promise(r => setTimeout(r, 1200));
            continue;
          }
          if (activeModel === model) activeModel = null;
          break;
        }

        const data = await resp.json();
        const rawText = (data?.candidates?.[0]?.content?.parts || [])
          .map(pt => pt.text || '')
          .join('')
          .trim();

        const arr = parseGeminiJsonArray(rawText);
        const aiMap = new Map();

        for (const item of arr) {
          const numId = Number(item.id);
          if (Number.isInteger(numId) && numId >= 0 && numId < expectedCount && !aiMap.has(numId)) {
            aiMap.set(numId, item);
          }
        }
        // Positional fallback when IDs are omitted or non-numeric
        if (arr.length === expectedCount) {
          for (let i = 0; i < expectedCount; i++) {
            if (!aiMap.has(i) && arr[i]) aiMap.set(i, arr[i]);
          }
        } else if (expectedCount === 1 && arr.length >= 1 && !aiMap.has(0)) {
          aiMap.set(0, arr[0]);
        }

        if (aiMap.size > 0) {
          activeModel = model;
          return { ok: true, model, aiMap, error: null };
        }

        lastError = `Model ${model} vrátil prázdný nebo neplatný JSON výstup`;
        console.warn(`[GeminiBatch] ${model} empty aiMap from rawText:`, rawText.slice(0, 200));
        if (attempt === 0) continue;
      } catch (e) {
        lastError = `Chyba volání modelu ${model}: ${e.message}`;
        console.warn(`[GeminiBatch] ${model} (attempt ${attempt + 1}) exception:`, e.message);
        if (activeModel === model) activeModel = null;
        if (attempt === 0) {
          await new Promise(r => setTimeout(r, 800));
          continue;
        }
      }
    }
  }

  return { ok: false, model: null, aiMap: new Map(), error: lastError };
}

// --- Gemini Vision Verification for Premises & Mural Photos ---
function getVisionCacheKey(url, mode) {
  const cleanMode = mode === 'artist' ? 'artist' : 'business';
  return `${cleanMode}|${String(url || '').trim()}`;
}

function getCachedVisionVerdict(url, mode, now = Date.now()) {
  const key = getVisionCacheKey(url, mode);
  const entry = visionVerdictCache.get(key);
  if (!entry) return null;
  if (now > entry.expiresAt) {
    visionVerdictCache.delete(key);
    return null;
  }
  // Refresh LRU order
  visionVerdictCache.delete(key);
  visionVerdictCache.set(key, entry);
  return {
    keep: entry.keep,
    kind: entry.kind,
    caption: entry.caption,
    wallScore: entry.wallScore,
    reason: entry.reason
  };
}

function setCachedVisionVerdict(url, mode, verdict, now = Date.now(), ttlMs = VISION_CACHE_TTL_MS) {
  const key = getVisionCacheKey(url, mode);
  if (visionVerdictCache.has(key)) {
    visionVerdictCache.delete(key);
  }
  if (visionVerdictCache.size >= VISION_CACHE_MAX) {
    for (const [k, v] of visionVerdictCache.entries()) {
      if (now > v.expiresAt) visionVerdictCache.delete(k);
    }
    while (visionVerdictCache.size >= VISION_CACHE_MAX) {
      const oldestKey = visionVerdictCache.keys().next().value;
      if (oldestKey === undefined) break;
      visionVerdictCache.delete(oldestKey);
    }
  }
  visionVerdictCache.set(key, {
    keep: Boolean(verdict.keep),
    kind: verdict.kind || 'other',
    caption: String(verdict.caption || '').slice(0, 60),
    wallScore: Number(verdict.wallScore) || 1,
    reason: String(verdict.reason || '').slice(0, 160),
    expiresAt: now + ttlMs
  });
}

function clearVisionCache() {
  visionVerdictCache.clear();
}

function buildVisionPrompt(mode, count) {
  if (mode === 'artist') {
    return `Jsi přísný vizuální kurátor projektu Legály (nástěnné malby, murály a street-art na zdech).
Dostaneš ${count} fotografií označených indexem i = 0 až ${count - 1}. Posuzuj VÝHRADNĚ to, co je skutečně vidět na samotné fotografii.

PRAVIDLA PRO REŽIM UMĚLEC (artist):
- keep: true a kind: "mural" nastav POUZE tehdy, pokud fotografie prokazatelně zachycuje NAMALOVANÝ MURÁL, GRAFFITI, STREET-ART nebo VELKOFORMÁTOVOU NÁSTĚNNOU MALBU přímo na zdi / fasádě / stěně interiéru či exteriéru (malá postava umělce u velké pomalované zdi nevadí, pokud malba na zdi dominuje).
- PŘÍSNĚ ZAMÍTNI (keep: false, kind: "other"):
  * portréty lidí, selfie, profilovky, skupinové fotky bez dominantní malby na zdi,
  * loga, grafické plakáty, pozvánky na akce, letáky, textové bannery,
  * produkty, merch, trička, samolepky, detail sprejů,
  * obrazy na plátně na malířském stojanu (easel), malé zarámované obrazy/tisky/plakáty pověšené na zdi, kresby na papíře/v bloku, čistě digitální ilustrace, screenshoty webu/telefonu, tetování na kůži.
- Pokud váháš nebo není jasné, zda jde o skutečnou malbu na zdi, VŽDY nastav keep: false a kind: "other".
- Upřednostni široké, dobře nasvícené záběry malby na přehledné zdi (ohodnoť wall_score 1–5, kde 5 = široká, dobře nasvícená zeď s murálem).
- Pro keep: true napiš krátký český popisek "caption" (MAX 60 znaků, zmiň charakter malby/zdi, např. "Velkoformátový barevný murál na boční fasádě"). Pro keep: false dej caption: "".

Vrať POUZE validní JSON pole objektů (pro každý index i jeden objekt):
[{"i":0,"keep":true,"kind":"mural","wall_score":5,"caption":"Barevný murál na široké venkovní zdi","reason":"Velkoformátová malba na fasádě"}]`;
  }

  return `Jsi přísný vizuální inspektor prostor pro projekt Legály (zakázkové nástěnné malby do interiérů a na fasády firem).
Dostaneš ${count} fotografií označených indexem i = 0 až ${count - 1}. Posuzuj VÝHRADNĚ vizuální obsah samotné fotografie (nikoliv název podniku).

PRAVIDLA PRO REŽIM FIRMA (business):
- keep: true nastav POUZE tehdy, pokud fotografie prokazatelně ukazuje SKUTEČNÝ FYZICKÝ PROSTOR PROVOZOVNY NEBO BUDOVY jako hlavní motiv:
  * kind: "interior" = skutečný interiér místnosti, vnitřní stěny/zdi, posezení pro hosty s viditelným prostorem a stěnami, recepce, čekárna, ordinace/vyšetřovna, kancelář, zasedačka, sál studia/fitka, vstupní hala.
  * kind: "exterior" = exteriér budovy, uliční fasáda, průčelí provozovny/výloha se zdí budovy, venkovní stěna objektu.
- PŘÍSNĚ ZAMÍTNI (keep: false, kind: "other"):
  * loga, značky, ikony, erby, grafiku, ilustrace,
  * textové bannery, reklamní plakáty, letáky, dárkové poukazy, jídelní lístky/menu, ceníky, certifikáty, koláže nebo fotky překryté velkým reklamním nápisem,
  * jídlo, pokrmy na talíři, kávu, nápoje, zákusky, lahve, produkty, zboží nebo detail přístrojů/nástrojů (i když je v rozostřeném pozadí kousek místnosti – pokud je hlavním objektem jídlo/pití/produkt, VŽDY keep: false!),
  * lidi, portréty, selfie, týmové fotky personálu/lékařů/kuchařů, detail rukou při službě (masáž, kosmetika, tetování na kůži, zubařský zákrok zblízka),
  * akce, koncerty, večírky a davy lidí zakrývající prostor,
  * zjevné fotobankové (stock) fotky, 3D mockupy, mapy, půdorysy, screenshoty, QR kódy, auta/vozidla zblízka, zvířata, memy.
- Pokud váháš nebo není prostor/stěna/fasáda jasně vidět, VŽDY nastav keep: false a kind: "other".
- Upřednostni široké, dobře nasvícené záběry s volnou přehlednou stěnou vhodnou pro malbu (ohodnoť wall_score 1–5, kde 5 = široký, světlý záběr s volnou nezakrytou zdí; 3 = běžný pohled na prostor/fasádu).
- Pro keep: true napiš krátký český popisek "caption" (MAX 60 znaků; pokud je vidět pěkná volná/světlá stěna, zmiň to, např. "Světlý interiér kavárny s volnou stěnou", "Recepce a čekárna s čistou zdí", "Uliční fasáda provozovny"). Pro keep: false dej caption: "".

Vrať POUZE validní JSON pole objektů (pro každý index i jeden objekt):
[{"i":0,"keep":true,"kind":"interior","wall_score":5,"caption":"Světlý interiér s volnou stěnou u posezení","reason":"Široký záběr místnosti a stěn"}]`;
}

function parseVisionVerdicts(rawText, batchLen, mode) {
  const cleanMode = mode === 'artist' ? 'artist' : 'business';
  const arr = parseGeminiJsonArray(rawText);
  if (!Array.isArray(arr) || arr.length === 0) {
    throw new Error('Prázdný JSON výstup z Vision modelu');
  }

  const byIdx = new Map();
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rawIdx = item.i !== undefined ? item.i : (item.id !== undefined ? item.id : item.index);
    const idx = Number(rawIdx);
    if (Number.isInteger(idx) && idx >= 0 && idx < batchLen && !byIdx.has(idx)) {
      byIdx.set(idx, item);
    }
  }

  if (byIdx.size === 0 && arr.length === batchLen) {
    for (let i = 0; i < batchLen; i++) {
      if (arr[i] && typeof arr[i] === 'object') byIdx.set(i, arr[i]);
    }
  }

  if (byIdx.size === 0) {
    throw new Error('Vision JSON neobsahuje platné indexy kandidátů');
  }

  const verdicts = new Array(batchLen);
  for (let i = 0; i < batchLen; i++) {
    const raw = byIdx.get(i);
    if (!raw) {
      verdicts[i] = { keep: false, kind: 'other', caption: '', wallScore: 0, reason: 'omitted_by_model' };
      continue;
    }

    let keep = raw.keep === true || raw.keep === 'true';
    let kind = String(raw.kind || 'other').toLowerCase().trim();
    const reason = String(raw.reason || '').replace(/\s+/g, ' ').trim().slice(0, 160) || (keep ? 'verified' : 'rejected');

    if (!keep || kind === 'other') {
      keep = false;
      kind = 'other';
    } else if (cleanMode === 'artist') {
      // Artist mode strictly keeps ONLY murals / wall artworks
      if (kind !== 'mural') {
        keep = false;
        kind = 'other';
      }
    } else {
      // Business mode keeps interior / exterior (or mural if wall art already exists in space)
      if (kind !== 'interior' && kind !== 'exterior' && kind !== 'mural') {
        keep = false;
        kind = 'other';
      }
    }

    let wallScore = Number(raw.wall_score ?? raw.wallScore ?? 3);
    if (!Number.isFinite(wallScore)) wallScore = 3;
    wallScore = keep ? Math.max(1, Math.min(5, Math.round(wallScore))) : 0;

    let caption = '';
    if (keep) {
      caption = String(raw.caption || '')
        .replace(/^["'„“]+|["'“”]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);
      if (!caption) {
        caption = kind === 'mural'
          ? 'Nástěnná malba / murál'
          : kind === 'exterior'
            ? 'Exteriér a fasáda objektu'
            : 'Interiér provozovny';
      }
    }

    verdicts[i] = { keep, kind, caption, wallScore, reason };
  }

  return verdicts;
}

async function callGeminiVisionChunkWithFailover(chunkItems, mode, apiKey, deadlineMs, geminiTransport = null) {
  const prompt = buildVisionPrompt(mode, chunkItems.length);

  if (typeof geminiTransport === 'function') {
    const rawOut = await geminiTransport({ chunkItems, mode, prompt });
    const rawText = typeof rawOut === 'string' ? rawOut : JSON.stringify(rawOut);
    const verdicts = parseVisionVerdicts(rawText, chunkItems.length, mode);
    return { ok: true, model: 'stub', verdicts, error: null };
  }

  if (!apiKey) {
    return { ok: false, model: null, verdicts: [], error: 'missing_api_key' };
  }

  const primary = await resolveWorkingGeminiModel(apiKey);
  const orderedModels = [];
  if (primary) orderedModels.push(primary);
  for (const c of GEMINI_CANDIDATES) {
    if (!orderedModels.includes(c) && !isModelDead(c)) orderedModels.push(c);
  }
  if (!orderedModels.length) orderedModels.push(...GEMINI_CANDIDATES.slice(0, 3));

  const parts = [{ text: prompt }];
  chunkItems.forEach((item, idx) => {
    parts.push({ text: `--- KANDIDÁT i=${idx} ---` });
    parts.push({
      inline_data: {
        mime_type: item.mimeType,
        data: item.base64
      }
    });
  });
  parts.push({ text: `Vrať JSON pole pro všech ${chunkItems.length} kandidátů (i = 0 až ${chunkItems.length - 1}).` });

  let lastError = 'vision_failed';

  for (const model of orderedModels) {
    const rem = deadlineMs - Date.now();
    if (rem <= 1100) {
      if (lastError === 'vision_failed') lastError = 'vision_timeout_budget';
      break;
    }

    let useNoThinking = /^gemini-(?:2\.5-flash|3-flash|3\.1-flash)/i.test(model);
    for (let attempt = 0; attempt < 2; attempt++) {
      const attemptRem = deadlineMs - Date.now();
      if (attemptRem <= 1000) break;
      // Cap per-model attempt so upload + non-thinking inference completes reliably while leaving failover headroom
      const perAttemptTimeout = Math.min(8600, Math.max(1500, attemptRem));

      const generationConfig = {
        temperature: 0.1,
        responseMimeType: 'application/json',
        maxOutputTokens: 2048
      };
      if (useNoThinking) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }

      try {
        const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig
          }),
          signal: AbortSignal.timeout(perAttemptTimeout)
        });

        if (!resp.ok) {
          const errSnippet = (await resp.text().catch(() => '')).slice(0, 260);
          lastError = `${model}:HTTP_${resp.status}`;
          if (resp.status === 400 && useNoThinking) {
            useNoThinking = false;
            continue;
          }
          if (resp.status === 404) {
            markModelDead(model, 30 * 60 * 1000);
          } else if (resp.status === 429 && /(limit:\s*0|PerDay|GenerateRequestsPerDay)/i.test(errSnippet)) {
            markModelDead(model, 15 * 60 * 1000);
          }
          // Fail over immediately to next model in orderedModels instead of waiting on the same overloaded model
          break;
        }

        const data = await resp.json();
        const rawText = (data?.candidates?.[0]?.content?.parts || [])
          .map(pt => pt.text || '')
          .join('')
          .trim();

        const verdicts = parseVisionVerdicts(rawText, chunkItems.length, mode);
        return { ok: true, model, verdicts, error: null };
      } catch (e) {
        lastError = `${model}:${e.message || 'vision_exception'}`;
        break;
      }
    }
  }

  return { ok: false, model: null, verdicts: [], error: lastError };
}

async function runWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function verifyCandidateImagesWithVision(candidateUrls, options = {}) {
  const {
    mode = 'business',
    refUrl = '',
    apiKey = savedApiKey,
    budgetMs = VISION_STEP_BUDGET_MS,
    maxCandidates = VISION_CANDIDATE_LIMIT,
    chunkSize = VISION_BATCH_CHUNK_SIZE,
    imageFetcher = null,
    geminiTransport = null
  } = options;

  const cleanMode = mode === 'artist' ? 'artist' : 'business';
  const startMs = Date.now();
  const hardDeadline = startMs + budgetMs;

  const uniqueCandidates = [];
  const seenCanon = new Set();
  for (const raw of (Array.isArray(candidateUrls) ? candidateUrls : [])) {
    if (uniqueCandidates.length >= maxCandidates) break;
    const u = ensureHttpUrl(raw);
    if (!u || !isLikelyPhotoUrl(u)) continue;
    const ck = getCanonicalImageKey(u);
    if (seenCanon.has(ck)) continue;
    seenCanon.add(ck);
    uniqueCandidates.push(u);
  }

  const stats = {
    candidates: uniqueCandidates.length,
    downloaded: 0,
    kept: 0,
    cacheHits: 0,
    batchesSent: 0,
    rejected: []
  };

  if (!apiKey && typeof geminiTransport !== 'function') {
    return {
      images: [],
      imagesMeta: [],
      imagesNote: 'Fotky nebylo možné ověřit AI',
      stats
    };
  }

  if (uniqueCandidates.length === 0) {
    return {
      images: [],
      imagesMeta: [],
      imagesNote: 'Na webu nebyly nalezeny fotky prostor',
      stats
    };
  }

  const evaluated = []; // { origIdx, url, keep, kind, caption, wallScore, reason }
  const uncached = [];

  uniqueCandidates.forEach((url, origIdx) => {
    const cached = getCachedVisionVerdict(url, cleanMode);
    if (cached) {
      stats.cacheHits++;
      evaluated.push({ origIdx, url, ...cached });
      if (!cached.keep) {
        stats.rejected.push({ url, reason: `cached:${cached.reason}` });
      }
    } else {
      uncached.push({ origIdx, url });
    }
  });

  let visionAttempted = 0;
  let visionSucceeded = 0;

  if (uncached.length > 0) {
    // Cap download phase to ~3.6s max so ~8.4s of the 12s budget remains for Gemini Vision upload + inference
    const downloadDeadline = Math.min(hardDeadline - 6800, startMs + Math.max(1800, Math.min(3600, Math.floor(budgetMs * 0.35))));
    const fetcher = typeof imageFetcher === 'function' ? imageFetcher : fetchSafeImageBuffer;

    const downloaded = await runWithConcurrency(uncached, 7, async (entry) => {
      const rem = downloadDeadline - Date.now();
      if (rem <= 250) {
        stats.rejected.push({ url: entry.url, reason: 'download_budget_exceeded' });
        return null;
      }
      const dl = await fetcher(entry.url, {
        refUrl,
        maxBytes: VISION_MAX_IMAGE_BYTES,
        timeoutMs: Math.min(VISION_FETCH_TIMEOUT_MS, rem),
        deadlineMs: downloadDeadline,
        acceptHeader: 'image/webp,image/jpeg,image/png,image/*;q=0.8'
      });
      if (!dl || !dl.ok || !dl.buffer) {
        stats.rejected.push({ url: entry.url, reason: `download_failed:${(dl && dl.error) || 'error'}` });
        return null;
      }
      if (dl.buffer.length > VISION_MAX_IMAGE_BYTES) {
        stats.rejected.push({ url: entry.url, reason: 'image_too_large' });
        return null;
      }
      const info = inspectImageBuffer(dl.buffer);
      if (!info.ok) {
        stats.rejected.push({ url: entry.url, reason: `precheck:${info.reason}` });
        return null;
      }
      stats.downloaded++;
      return {
        origIdx: entry.origIdx,
        url: entry.url,
        mimeType: info.mimeType,
        base64: dl.buffer.toString('base64')
      };
    });

    const readyForVision = downloaded.filter(Boolean);

    if (readyForVision.length > 0) {
      const chunks = [];
      for (let i = 0; i < readyForVision.length; i += chunkSize) {
        chunks.push(readyForVision.slice(i, i + chunkSize));
      }
      visionAttempted = 0;
      const cachedKeptCount = evaluated.filter(x => x.keep).length;
      let runningKeptCount = cachedKeptCount;

      for (let ci = 0; ci < chunks.length; ci++) {
        // If we already have 4 verified interior/mural photos from chunk 1, skip extra chunks to save quota & latency
        const highPriorityKept = evaluated.filter(x => x.keep && (x.kind === 'interior' || x.kind === 'mural')).length;
        if (ci > 0 && (highPriorityKept >= 4 || (Date.now() > hardDeadline - 1800 && runningKeptCount > 0))) {
          break;
        }
        const chunk = chunks[ci];
        visionAttempted++;
        stats.batchesSent = visionAttempted;
        const res = await callGeminiVisionChunkWithFailover(chunk, cleanMode, apiKey, hardDeadline, geminiTransport);
        if (res && res.ok && Array.isArray(res.verdicts)) {
          visionSucceeded++;
          chunk.forEach((item, idx) => {
            const v = res.verdicts[idx] || { keep: false, kind: 'other', caption: '', wallScore: 0, reason: 'missing_verdict' };
            setCachedVisionVerdict(item.url, cleanMode, v);
            evaluated.push({ origIdx: item.origIdx, url: item.url, ...v });
            if (v.keep) {
              runningKeptCount++;
            } else {
              stats.rejected.push({ url: item.url, reason: v.reason });
            }
          });
        } else {
          const errReason = `vision_error:${(res && res.error) || 'failed'}`;
          for (const item of chunk) {
            stats.rejected.push({ url: item.url, reason: errReason });
          }
        }
      }
    }
  }

  // If vision was required & attempted, no cached kept photos exist, and EVERY vision batch failed -> never return unverified photos
  const kept = evaluated.filter(x => x.keep);
  if (kept.length === 0 && visionAttempted > 0 && visionSucceeded === 0 && stats.cacheHits === 0) {
    return {
      images: [],
      imagesMeta: [],
      imagesNote: 'Fotky nebylo možné ověřit AI',
      stats
    };
  }

  // Order: interior / mural first (rank 0), then exterior (rank 1); within same rank prefer higher wallScore, then original order
  const kindRank = (k) => (k === 'interior' || k === 'mural') ? 0 : 1;
  kept.sort((a, b) => {
    const kr = kindRank(a.kind) - kindRank(b.kind);
    if (kr !== 0) return kr;
    if ((b.wallScore || 0) !== (a.wallScore || 0)) return (b.wallScore || 0) - (a.wallScore || 0);
    return a.origIdx - b.origIdx;
  });

  const top = kept.slice(0, 4);
  stats.kept = top.length;

  const images = top.map(x => x.url);
  const imagesMeta = top.map(x => ({
    url: x.url,
    kind: (x.kind === 'interior' || x.kind === 'exterior' || x.kind === 'mural') ? x.kind : (cleanMode === 'artist' ? 'mural' : 'interior'),
    caption: String(x.caption || '').slice(0, 60)
  }));

  return {
    images,
    imagesMeta,
    imagesNote: images.length > 0 ? '' : 'Na webu nebyly nalezeny fotky prostor',
    stats
  };
}

function buildHeuristicFallbackAi(p, aiErrorMsg) {
  const { lead, scrape, ares, suspicious } = p;
  const isArtist = lead.mode === 'artist';
  const hasCjkOrForeignCity = /[\u3040-\u30ff\u3400-\u9fff]/.test(lead.name) || /^(tokyo|london|new york|berlin|paris|beijing)$/i.test(String(lead.city || '').trim());
  const hasAnyFootprint = Boolean(scrape.scraped || ares.found || lead.firmyczUrl || scrape.instagram || scrape.facebook);

  if (suspicious || ares.isPublic || hasCjkOrForeignCity) {
    const reason = suspicious
      ? 'Vstup obsahuje podezřelý vzor (sanitizováno).'
      : ares.isPublic
        ? 'Veřejná nebo státní instituce (dle ARES) – mimo komerční B2B ICP projektu Legály.'
        : 'Subjekt mimo cílový region ČR / Moravskoslezský kraj.';
    return {
      icp_score: 1,
      fit_category: 'Nízká / Nevhodné',
      placement: 'Nevhodné',
      interior_eval: 'Nevhodné pro komerční B2B nabídku Legály.',
      exterior_eval: 'Nevhodné pro komerční B2B nabídku Legály.',
      confidence: 'nízká',
      is_uncertain: true,
      reasoning: `${reason} (Záložní hodnocení – AI nedostupná: ${aiErrorMsg})`,
      missing_info: ['AI vyhodnocení dočasně nedostupné'],
      cold_email_subject: '',
      cold_email_body: '',
      cold_call_opener: '',
      model_used: 'heuristic_fallback',
      ai_error: aiErrorMsg
    };
  }

  if (!hasAnyFootprint) {
    return {
      icp_score: 2,
      fit_category: 'Nedostatek dat',
      placement: 'Nezjištěno',
      interior_eval: 'Web ani sociální profil se nepodařilo ověřit.',
      exterior_eval: 'Web ani sociální profil se nepodařilo ověřit.',
      confidence: 'nízká',
      is_uncertain: true,
      reasoning: `Subjekt nemá ověřitelný web, ARES záznam ani profil. (Záložní hodnocení – AI nedostupná: ${aiErrorMsg})`,
      missing_info: ['Ověřit existenci subjektu a kontakty ručně', 'AI vyhodnocení dočasně nedostupné'],
      cold_email_subject: '',
      cold_email_body: '',
      cold_call_opener: '',
      model_used: 'heuristic_fallback',
      ai_error: aiErrorMsg
    };
  }

  let score = 5;
  if (scrape.scraped) score += 1;
  if (ares.found && !ares.isPublic) score += 1;
  if (scrape.emails.length || scrape.phones.length || lead.email || lead.phone) score += 1;
  if (isArtist && /(mural|graffit|street\s*art|zeď|zdi|stěn|fasád)/i.test(`${lead.name} ${scrape.textSnippet}`)) score += 1;
  score = Math.min(8, Math.max(4, score));

  const fitCat = score >= 7 ? 'Vysoká priorita' : 'Střední';
  return {
    icp_score: score,
    fit_category: fitCat,
    placement: 'Interiér i exteriér',
    interior_eval: isArtist
      ? 'Potenciální partner pro zakázkové interiérové malby (ověřte portfolio).'
      : 'Provozovna vhodná k posouzení autorské interiérové malby na míru.',
    exterior_eval: isArtist
      ? 'Potenciální realizátor venkovních murálů a fasád v MSK.'
      : 'Nutno ověřit vlastnictví objektu a viditelnost fasády na Google Maps.',
    confidence: 'nízká',
    is_uncertain: true,
    reasoning: `Záložní heuristické hodnocení na základě ověřených zdrojů (${lead.sources.join(', ')}). Důvod záložního režimu: ${aiErrorMsg}`,
    missing_info: ['Zkontrolovat vizuál prostoru / portfolia ručně (záložní režim bez AI)'],
    cold_email_subject: isArtist
      ? `Spolupráce na placených mural zakázkách v MSK – projekt Legály`
      : `Autorská malba pro prostory ${lead.name} (${lead.city || 'MSK'})`,
    cold_email_body: isArtist
      ? `Dobrý den,\nv projektu Legály propojujeme muralisty a street-art tvůrce s firemními klienty v Moravskoslezském kraji. My řešíme obchod, smlouvy a produkci, umělec se věnuje samotné placené realizaci. Rádi bychom se s Vámi krátce spojili a probrali možnosti spolupráce.`
      : `Dobrý den,\nv projektu Legály tvoříme autorské nástěnné malby a murály na klíč pro podniky v regionu ${lead.city || 'Moravskoslezský kraj'}. Originální malba dokáže výrazně odlišit interiér nebo vstupní prostor pro zákazníky. Mohli bychom si krátce zavolat na 10 minut a ukázat Vám reference z okolí?`,
    cold_call_opener: isArtist
      ? `Zdravím, volám z projektu Legály v Ostravě – sháníme šikovné muralisty na placené firemní zakázky v regionu, máte chvilku?`
      : `Dobrý den, tady projekt Legály – navrhujeme autorské malby do interiérů a na fasády podniků v ${lead.city || 'okolí'}, mohu Vám poslat dvě ukázky?`,
    model_used: 'heuristic_fallback',
    ai_error: aiErrorMsg
  };
}

async function enrichBatch(rawLeads) {
  const batchStart = Date.now();
  const finalResults = new Array(rawLeads.length);
  const validPrepared = [];

  // Limit concurrent per-lead Vision pipelines across large batches so we don't spike RPM/memory
  let activeVisionLeads = 0;
  const visionQueue = [];
  const runLeadVisionLimited = (fn) => new Promise((resolve) => {
    const exec = async () => {
      activeVisionLeads++;
      try {
        resolve(await fn());
      } catch {
        resolve({ images: [], imagesMeta: [], imagesNote: 'Fotky nebylo možné ověřit AI', stats: { candidates: 0, downloaded: 0, kept: 0, cacheHits: 0, batchesSent: 0, rejected: [] } });
      } finally {
        activeVisionLeads--;
        if (visionQueue.length > 0) visionQueue.shift()();
      }
    };
    if (activeVisionLeads < 2) exec();
    else visionQueue.push(exec);
  });

  await Promise.all(rawLeads.map(async (rawLead, index) => {
    const itemStart = Date.now();
    const leadObj = (rawLead && typeof rawLead === 'object') ? rawLead : {};
    const rawName = String(leadObj.name || '');
    const suspicious = /(<script|ignore\s+previous|system\s+prompt|DROP\s+TABLE)/i.test(`${rawName} ${leadObj.website || ''}`);
    const cleanName = rawName.replace(/<[^>]+>/g, '').slice(0, 120).trim();
    const cleanWeb = String(leadObj.website || '').trim();
    const cleanIg = String(leadObj.instagram || '').trim();
    const cleanFb = String(leadObj.facebook || '').trim();
    const cleanCity = String(leadObj.city || 'Ostrava').trim() || 'Ostrava';
    const cleanMode = leadObj.mode === 'artist' ? 'artist' : 'business';
    const cleanSegment = normalizeSegment(leadObj.segment, cleanMode);

    // Short-circuit completely empty lead input
    if (!cleanName && !cleanWeb && !cleanIg && !cleanFb) {
      finalResults[index] = {
        ok: false,
        status: 'invalid_input',
        error: 'Chybí název i web/sociální síť leadu.',
        durationMs: 0,
        elapsedSec: 0,
        lead: { ...leadObj, name: '', city: cleanCity, mode: cleanMode, segment: cleanSegment }
      };
      return;
    }

    const baseLead = {
      ...leadObj,
      name: cleanName || cleanWeb || cleanIg || cleanFb,
      city: cleanCity,
      mode: cleanMode,
      segment: cleanSegment,
      address: String(leadObj.address || cleanCity).trim() || cleanCity,
      website: cleanWeb,
      phone: String(leadObj.phone || '').trim(),
      email: String(leadObj.email || '').trim(),
      instagram: cleanIg,
      facebook: cleanFb,
      firmyczUrl: String(leadObj.firmyczUrl || '').trim(),
      snippet: String(leadObj.snippet || '').trim(),
      sources: Array.isArray(leadObj.sources) && leadObj.sources.length ? [...leadObj.sources] : ['Ruční vstup']
    };

    const scrape = suspicious
      ? { scraped: false, finalUrl: '', ico: null, emails: [], directEmails: [], genericEmails: [], phones: [], instagram: '', facebook: '', images: [], imagesMeta: [], imagesNote: 'Na webu nebyly nalezeny fotky prostor', imageCandidates: [], title: '', textSnippet: '', error: 'sanitized_input' }
      : await scrapeWebsite(baseLead);

    // Launch Vision verification immediately in parallel with ARES + batch AI text scoring (hard cap ~12s)
    const visionPromise = suspicious
      ? Promise.resolve({ images: [], imagesMeta: [], imagesNote: 'Na webu nebyly nalezeny fotky prostor', stats: { candidates: 0, downloaded: 0, kept: 0, cacheHits: 0, batchesSent: 0, rejected: [] } })
      : runLeadVisionLimited(() => {
          const fallbackTimer = new Promise((resolve) => setTimeout(() => resolve({
            images: [],
            imagesMeta: [],
            imagesNote: 'Fotky nebylo možné ověřit AI',
            stats: { candidates: (scrape.imageCandidates || []).length, downloaded: 0, kept: 0, cacheHits: 0, batchesSent: 0, rejected: [{ url: '*', reason: 'hard_timeout_12s' }] }
          }), VISION_STEP_BUDGET_MS + 400));

          return Promise.race([
            verifyCandidateImagesWithVision(scrape.imageCandidates || [], {
              mode: cleanMode,
              refUrl: scrape.finalUrl || baseLead.website || scrape.instagram || scrape.facebook || '',
              apiKey: savedApiKey,
              budgetMs: VISION_STEP_BUDGET_MS
            }),
            fallbackTimer
          ]);
        });

    const ares = suspicious
      ? { found: false, ico: null, obchodniJmeno: null, pravniFormaKod: null, pravniForma: null, isPublic: false, isPublicInstitution: false, sidlo: null, aresUrl: null, justiceUrl: null, error: null }
      : await lookupAres(scrape.ico, baseLead.name, cleanCity, cleanMode);

    // Merge newly discovered channels into lead & lead.sources
    const srcSet = new Set(baseLead.sources.filter(Boolean));
    if (scrape.scraped && baseLead.website && !/(instagram|facebook)\.com/i.test(baseLead.website)) srcSet.add('Web');
    if (scrape.instagram) { baseLead.instagram = scrape.instagram; srcSet.add('Instagram'); }
    if (scrape.facebook) { baseLead.facebook = scrape.facebook; srcSet.add('Facebook'); }
    if (ares.found) srcSet.add('ARES');
    baseLead.sources = Array.from(srcSet);

    validPrepared.push({
      origIndex: index,
      preMs: Date.now() - itemStart,
      lead: baseLead,
      scrape,
      visionPromise,
      ares,
      suspicious
    });
  }));

  validPrepared.sort((a, b) => a.origIndex - b.origIndex);

  if (!validPrepared.length) {
    return finalResults;
  }

  // Group by lead.mode so mixed-mode batches ([businessLead, artistLead]) each get their dedicated prompt
  const modeGroups = ['business', 'artist']
    .map(m => validPrepared.filter(p => p.lead.mode === m))
    .filter(g => g.length > 0);

  await Promise.all(modeGroups.map(async (group) => {
    const isArtist = group[0].lead.mode === 'artist';
    const compactInput = group.map((p, idx) => ({
      id: idx,
      name: p.lead.name,
      city: p.lead.city,
      address: p.lead.address,
      segment: p.lead.segment,
      custom_focus: p.lead.customQuery || undefined,
      sources: p.lead.sources,
      website: p.lead.website,
      scraped: p.scrape.scraped,
      instagram: p.scrape.instagram || p.lead.instagram,
      facebook: p.scrape.facebook || p.lead.facebook,
      emails: p.scrape.emails.slice(0, 3),
      phones: p.scrape.phones.slice(0, 2),
      ares_found: p.ares.found,
      ares_company: p.ares.obchodniJmeno,
      legal_form: p.ares.pravniForma,
      is_public: p.ares.isPublic,
      snippet: (p.scrape.textSnippet || '').slice(0, 550),
      suspicious: p.suspicious
    }));

    const prompt = isArtist
      ? `Jsi kurátor projektu Legály (Moravskoslezský kraj), který propojuje lokální muralisty a graffiti/street-art umělce s placenými B2B zakázkami na malby na zeď (Legály řeší klienty, smlouvy a produkci; umělec maluje a dostává zaplaceno).
Vyhodnoť každého kandidáta v poli Vstup (id 0 až ${compactInput.length - 1}).
Pravidla:
- icp_score MUSÍ být celé číslo 1 až 10 (NIKDY 0–100). 8–10 = aktivní mural/graffiti/street-art tvůrce s portfoliem; 5–7 = ilustrátor/výtvarník vhodný pro interiérové stěny; 1–3 = malíř pokojů, e-shop s plakáty, nerelevantní nebo podezřelý vstup (suspicious=true).
- NIKDY si nevymýšlej fakta ani kontakty, které nejsou ve vstupu. Při nedostatku dat nastav is_uncertain=true a confidence="nízká".
- Vrať POUZE validní JSON pole objektů (pro každé id jeden objekt) s klíči:
  id (number), icp_score (1-10), fit_category ("Vysoká priorita"|"Střední"|"Nízká / Nevhodné"|"Nedostatek dat"), placement ("Interiér i exteriér"|"Interiér"|"Exteriér"|"Nevhodné"), interior_eval (string, 1-2 věty), exterior_eval (string, 1-2 věty), confidence ("vysoká"|"střední"|"nízká"), reasoning (string), is_uncertain (boolean), missing_info (string[]), cold_email_subject (string), cold_email_body (string, 4-5 vět česky s nabídkou placené spolupráce v Legály), cold_call_opener (string, 1-2 věty úvod do DM/hovoru).
Vstup:\n${JSON.stringify(compactInput)}`
      : `Jsi B2B obchodní analytik projektu Legály (Moravskoslezský kraj – autorské murály a interiérové malby na klíč pro firmy).
Vyhodnoť každý podnik v poli Vstup (id 0 až ${compactInput.length - 1}).
Pravidla:
- icp_score MUSÍ být celé číslo 1 až 10 (NIKDY 0–100). Soukromé kavárny, bistra, hotely, zubní/soukromé kliniky, tattoo/fitness studia a moderní firmy/kanceláře v ČR = 7–10. Státní/veřejné instituce (is_public=true), zahraniční subjekty mimo ČR/SK, neexistující weby bez dat nebo podezřelé vstupy (suspicious=true) = 1–2 a placement="Nevhodné".
- Zhodnoť zvlášť potenciál pro INTERIÉR a zvlášť pro EXTERIÉR.
- NIKDY si nevymýšlej jména majitelů ani fakta mimo vstup. Při nedostatku dat nastav is_uncertain=true a confidence="nízká".
- Vrať POUZE validní JSON pole objektů (pro každé id jeden objekt) s klíči:
  id (number), icp_score (1-10), fit_category ("Vysoká priorita"|"Střední"|"Nízká / Nevhodné"|"Nedostatek dat"), placement ("Interiér i exteriér"|"Interiér"|"Exteriér"|"Nevhodné"), interior_eval (string, 1-2 věty), exterior_eval (string, 1-2 věty), confidence ("vysoká"|"střední"|"nízká"), reasoning (string), is_uncertain (boolean), missing_info (string[]), cold_email_subject (string), cold_email_body (string, 4-5 vět lidský B2B e-mail česky s návrhem krátké schůzky), cold_call_opener (string, 1-2 věty otvírák telefonátu).
Vstup:\n${JSON.stringify(compactInput)}`;

    const aiStart = Date.now();
    const [gemOut, visionOuts] = await Promise.all([
      callGeminiBatchWithFailover(prompt, group.length, savedApiKey),
      Promise.all(group.map(p => p.visionPromise))
    ]);
    const aiShareMs = Math.round((Date.now() - aiStart) / Math.max(1, group.length));
    const totalElapsedSec = Math.max(0.2, +((Date.now() - batchStart) / 1000 / Math.max(1, validPrepared.length)).toFixed(1));

    group.forEach((p, idx) => {
      const vOut = visionOuts[idx] || { images: [], imagesMeta: [], imagesNote: 'Fotky nebylo možné ověřit AI', stats: null };
      p.scrape.images = Array.isArray(vOut.images) ? vOut.images : [];
      p.scrape.imagesMeta = Array.isArray(vOut.imagesMeta) ? vOut.imagesMeta : [];
      p.scrape.imagesNote = String(vOut.imagesNote || '');
      if (vOut.stats) p.scrape.imagesStats = vOut.stats;
      delete p.scrape.imageCandidates;

      const a = gemOut.aiMap.get(idx);
      const durationMs = Math.max(50, Math.round(p.preMs + aiShareMs));
      const elapsedSec = Math.max(0.1, +(durationMs / 1000).toFixed(1)) || totalElapsedSec;
      const googleMapsUrl = p.lead.googleMapsUrl || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.lead.name + ' ' + (p.lead.city || 'Ostrava'))}`;

      let aiPayload;
      let aiFailed = false;

      if (a) {
        let score = Number(a.icp_score);
        if (!Number.isFinite(score)) score = p.suspicious ? 1 : 5;
        if (score > 10) score = Math.round(score / 10);
        score = Math.max(1, Math.min(10, Math.round(score)));

        const fitCat = String(a.fit_category || (score >= 7 ? 'Vysoká priorita' : score >= 5 ? 'Střední' : 'Nízká / Nevhodné'));
        const placement = String(a.placement || 'Nezjištěno');

        if (p.ares.isPublic || p.suspicious) {
          score = Math.min(score, 2);
        } else if (/(nízká|nevhodn|vyřadit|nedostatek)/i.test(fitCat) || /(nevhodn|mimo)/i.test(placement)) {
          score = Math.min(score, 3);
        }

        aiPayload = {
          icp_score: score,
          fit_category: (p.ares.isPublic || p.suspicious) ? 'Nízká / Nevhodné' : fitCat,
          placement: (p.ares.isPublic || p.suspicious) ? 'Nevhodné' : placement,
          interior_eval: String(a.interior_eval || 'Bez údajů'),
          exterior_eval: String(a.exterior_eval || 'Bez údajů'),
          confidence: String(a.confidence || (a.is_uncertain ? 'nízká' : 'střední')),
          reasoning: String(a.reasoning || ''),
          is_uncertain: Boolean(a.is_uncertain || p.suspicious),
          missing_info: Array.isArray(a.missing_info) ? a.missing_info.map(String) : [],
          cold_email_subject: String(a.cold_email_subject || ''),
          cold_email_body: String(a.cold_email_body || ''),
          cold_call_opener: String(a.cold_call_opener || ''),
          model_used: gemOut.model,
          ai_error: null
        };
      } else {
        aiFailed = true;
        aiPayload = buildHeuristicFallbackAi(p, gemOut.error || 'Nepodařilo se získat odpověď z Gemini API.');
      }

      finalResults[p.origIndex] = {
        ok: true,
        status: aiFailed ? 'ai_fallback' : (p.suspicious ? 'sanitized_input' : 'ok'),
        durationMs,
        elapsedSec,
        modelUsed: aiFailed ? 'heuristic_fallback' : (gemOut.model || 'none'),
        injectionFlag: Boolean(p.suspicious),
        googleMapsUrl,
        lead: p.lead,
        scrape: p.scrape,
        ares: p.ares,
        ai: aiPayload
      };
    });
  }));

  return finalResults;
}

// --- HTTP Server Helpers ---
function sendJson(res, data, status = 200) {
  try {
    if (res.writableEnded) return;
    const body = Buffer.from(JSON.stringify(data), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': body.length
    });
    res.end(body);
  } catch {}
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (c) => {
      if (aborted) return;
      total += c.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error('Požadavek překračuje povolený limit 2 MB.');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const txt = Buffer.concat(chunks).toString('utf8').trim();
        resolve(txt ? JSON.parse(txt) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => {
      if (!aborted) resolve({});
    });
  });
}

function computeIsRemote(req) {
  if (process.env.RENDER || process.env.RENDER_EXTERNAL_URL || process.env.FLY_APP_NAME || process.env.RAILWAY_ENVIRONMENT) {
    return true;
  }
  const forwarded = req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || '';
  if (forwarded) return true;
  const remoteAddr = String(req.socket?.remoteAddress || '');
  const isLocalAddr = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/i.test(remoteAddr);
  const hostHeader = String(req.headers.host || '').split(':')[0];
  const isLocalHost = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(hostHeader);
  return !(isLocalAddr && isLocalHost);
}

function buildRegisteredRecordFromInput(rawRec, fallbackSavedAt) {
  const nm = String(rawRec.name || '').trim();
  const nk = normalizeLeadName(nm);
  if (!nk) return null;
  const web = ensureHttpUrl(rawRec.website) || String(rawRec.website || '').trim();
  const ig = normalizeSocialUrl(rawRec.instagram, 'instagram') || String(rawRec.instagram || '').trim();
  const fb = normalizeSocialUrl(rawRec.facebook, 'facebook') || String(rawRec.facebook || '').trim();
  const icoVal = String(rawRec.ico || '').trim();
  const dk = rawRec.domainKey || getDomainKey(web);
  const sk = rawRec.socialKey || getSocialKey(ig, fb);

  return {
    key: nk,
    domainKey: dk,
    socialKey: sk,
    savedAt: String(rawRec.savedAt || fallbackSavedAt),
    name: nm,
    crmStatus: normalizeCrmStatus(rawRec.crmStatus || rawRec.stav),
    crmNote: String(rawRec.crmNote ?? rawRec.poznamka ?? '').trim().slice(0, 500),
    typ: String(rawRec.typ || 'Podnik'),
    segment: String(rawRec.segment || ''),
    city: String(rawRec.city || ''),
    address: String(rawRec.address || ''),
    sources: Array.isArray(rawRec.sources) ? rawRec.sources.join(', ') : String(rawRec.sources || ''),
    icp_score: Number(rawRec.icp_score) || 0,
    fit_category: String(rawRec.fit_category || ''),
    placement: String(rawRec.placement || ''),
    interior_eval: String(rawRec.interior_eval || ''),
    exterior_eval: String(rawRec.exterior_eval || ''),
    emails: String(rawRec.emails || ''),
    phones: String(rawRec.phones || ''),
    website: web,
    instagram: ig,
    facebook: fb,
    firmyczUrl: String(rawRec.firmyczUrl || ''),
    ico: icoVal,
    aresCompany: String(rawRec.aresCompany || ''),
    legalForm: String(rawRec.legalForm || ''),
    justiceUrl: String(rawRec.justiceUrl || ''),
    googleMapsUrl: String(rawRec.googleMapsUrl || ''),
    images: (() => {
      return normalizeImageList(rawRec.images, rawRec.photo || rawRec.foto);
    })(),
    imagesMeta: (() => {
      const imgs = normalizeImageList(rawRec.images, rawRec.photo || rawRec.foto);
      return normalizeImagesMetaList(rawRec.imagesMeta || (rawRec.scrape && rawRec.scrape.imagesMeta), imgs);
    })(),
    emailSubject: String(rawRec.emailSubject || ''),
    emailBody: String(rawRec.emailBody || ''),
    callOpener: String(rawRec.callOpener || '')
  };
}

// --- HTTP Server ---
const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
    const urlPath = parsedUrl.pathname;
    const isRemote = computeIsRemote(req);

    if (req.method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
      const html = await fs.promises.readFile(INDEX_PATH);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Length': html.length
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && (urlPath === '/logo-icon.png' || urlPath === '/favicon.ico')) {
      if (fs.existsSync(LOGO_ICON_PATH)) {
        const iconBuf = await fs.promises.readFile(LOGO_ICON_PATH);
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=86400',
          'Content-Length': iconBuf.length
        });
        res.end(iconBuf);
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }

    if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/healthz')) {
      const registeredCount = loadRegisteredLeads().length;
      sendJson(res, {
        ok: true,
        status: 'healthy',
        hasApiKey: Boolean(savedApiKey),
        activeModel,
        registeredCount
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/config') {
      sendJson(res, {
        ok: true,
        hasApiKey: Boolean(savedApiKey),
        activeModel,
        isRemote,
        shareUrl: '',
        probeLog: lastProbeLog
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/config') {
      if (isRemote) {
        sendJson(res, {
          ok: false,
          error: 'V cloudovém režimu lze GEMINI_API_KEY měnit pouze v nastavení prostředí serveru (Render Environment).'
        }, 403);
        return;
      }
      const payload = await readJsonBody(req);
      const candKey = String(payload.apiKey || '').trim();
      if (!candKey) {
        sendJson(res, { ok: false, error: 'Prázdný klíč.' }, 400);
        return;
      }
      if (!/^(AIza|AQ\.)[A-Za-z0-9._\-]{20,}$/.test(candKey)) {
        sendJson(res, { ok: false, error: "Neplatný formát klíče – Gemini API klíč musí začínat na 'AIza...' nebo 'AQ....'." }, 400);
        return;
      }
      const checkR = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(candKey)}`, {
        signal: AbortSignal.timeout(8000)
      }).catch(() => null);
      if (!checkR || !checkR.ok) {
        sendJson(res, { ok: false, error: 'Google API tento klíč odmítlo – zkontrolujte platnost klíče z Google AI Studio.' }, 400);
        return;
      }

      savedApiKey = candKey;
      activeModel = null;
      deadModels.clear();
      deadGroundedModels.clear();
      try {
        atomicWriteFile(ENV_PATH, Buffer.from(`GEMINI_API_KEY=${candKey}\n`, 'utf8'));
      } catch (e) {
        console.error('[config] Failed saving .env:', e.message);
      }
      const model = await resolveWorkingGeminiModel(savedApiKey, true);
      sendJson(res, { ok: true, hasApiKey: true, activeModel: model });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/share') {
      sendJson(res, { ok: true, shareUrl: '' });
      return;
    }

    if (req.method === 'GET' && (urlPath === '/api/registered' || urlPath === '/api/seen')) {
      let items = loadRegisteredLeads();
      if (items.length === 0 && !initialSheetHydrationDone) {
        const hydrated = await hydrateRegisteredFromSharedSheetOnce();
        items = hydrated.items;
      }
      sendJson(res, { ok: true, count: items.length, items, excelFile: 'Zaevidovane_leady_Legaly.csv' });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/img-proxy') {
      await handleImageProxy(req, res, parsedUrl);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/sheet-sync/status') {
      sendJson(res, getSheetSyncStatusPayload());
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/sheet-sync/script') {
      sendJson(res, { ok: true, appsScript: buildGoogleAppsScriptCode() });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/sheet-sync/config') {
      const payload = await readJsonBody(req);
      const currentCfg = loadSheetSyncConfig();
      const rawWebhook = payload.webhookUrl !== undefined ? String(payload.webhookUrl || '').trim() : currentCfg.webhookUrl;
      const rawSheetUrl = payload.sheetUrl !== undefined ? String(payload.sheetUrl || '').trim() : currentCfg.sheetUrl;
      const rawProvider = payload.provider !== undefined ? String(payload.provider || '').trim() : currentCfg.provider;
      const rawSecret = payload.secret !== undefined ? String(payload.secret || '').trim() : currentCfg.secret;

      if (currentCfg.isEnvLocked && payload.webhookUrl !== undefined && rawWebhook !== currentCfg.webhookUrl) {
        sendJson(res, { ok: false, error: 'Webhook URL je uzamčena proměnnou prostředí SHEET_SYNC_URL na serveru.' }, 403);
        return;
      }

      if (rawWebhook === '') {
        let fallbackSheetUrl = DEFAULT_SHARED_SHEET_URL;
        if (rawSheetUrl) {
          const candidateSheet = ensureHttpUrl(rawSheetUrl);
          if (!candidateSheet) {
            sendJson(res, { ok: false, error: 'Neplatný odkaz na tabulku (sheetUrl).' }, 400);
            return;
          }
          fallbackSheetUrl = candidateSheet;
        }
        saveSheetSyncConfig({ webhookUrl: '', sheetUrl: fallbackSheetUrl, provider: 'google_sheets', secret: '' });
        sheetSyncState.lastSyncStatus = 'idle';
        sheetSyncState.lastError = null;
        sendJson(res, getSheetSyncStatusPayload());
        return;
      }

      const vHook = validateWebhookUrl(rawWebhook, isRemote);
      if (!vHook.ok) {
        sendJson(res, { ok: false, error: vHook.error }, 400);
        return;
      }

      let cleanSheetUrl = DEFAULT_SHARED_SHEET_URL;
      if (rawSheetUrl) {
        cleanSheetUrl = ensureHttpUrl(rawSheetUrl);
        if (!cleanSheetUrl) {
          sendJson(res, { ok: false, error: 'Neplatný odkaz na tabulku (sheetUrl).' }, 400);
          return;
        }
      }

      const saved = saveSheetSyncConfig({
        webhookUrl: vHook.url,
        sheetUrl: cleanSheetUrl,
        provider: rawProvider,
        secret: rawSecret
      });

      let testResult = null;
      if (payload.test) {
        const pullTry = await pullFromSheetWebhook({ ...saved, isEnvLocked: currentCfg.isEnvLocked });
        if (pullTry.ok) {
          testResult = { ok: true, mode: 'get', remoteCount: pullTry.items.length };
        } else {
          const pingTry = await pushToSheetWebhook('ping', {}, { ...saved, isEnvLocked: currentCfg.isEnvLocked });
          testResult = pingTry.ok
            ? { ok: true, mode: 'post_ping', status: pingTry.status }
            : { ok: false, error: pingTry.error || pullTry.error };
        }
      }

      sendJson(res, { ...getSheetSyncStatusPayload(), testResult });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/sheet-sync/push') {
      const cfg = loadSheetSyncConfig();
      if (!cfg.webhookUrl) {
        sendJson(res, { ok: false, error: 'Nejprve nastavte Webhook URL pro synchronizaci tabulky.' }, 400);
        return;
      }
      const items = loadRegisteredLeads();
      const pushRes = await pushToSheetWebhook('replace_all', { items }, cfg);
      sendJson(res, {
        ok: pushRes.ok,
        count: items.length,
        status: pushRes.status,
        error: pushRes.error || null,
        lastSyncAt: sheetSyncState.lastSyncAt
      }, pushRes.ok ? 200 : 502);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/sheet-sync/pull') {
      const payload = await readJsonBody(req);
      const cfg = loadSheetSyncConfig();
      const hasSheetId = Boolean(extractGoogleSheetId(cfg.sheetUrl));
      if (!cfg.webhookUrl && !hasSheetId) {
        sendJson(res, { ok: false, error: 'Nejprve nastavte odkaz na Google tabulku nebo Webhook URL.' }, 400);
        return;
      }
      const pullRes = cfg.webhookUrl
        ? await pullFromSheetWebhook(cfg)
        : await pullFromPublicGoogleSheetCsv(cfg.sheetUrl);
      if (!pullRes.ok) {
        sendJson(res, { ok: false, error: pullRes.error || 'Nepodařilo se načíst data z tabulky.' }, 502);
        return;
      }

      const reg = loadRegisteredLeads();
      const removedArr = Array.isArray(payload.removedKeys) ? payload.removedKeys : [];
      const removedSet = new Set();
      for (const rk of removedArr) {
        const s = String(rk || '').trim();
        if (s) {
          removedSet.add(s);
          const ns = normalizeLeadName(s);
          if (ns) removedSet.add(ns);
        }
      }

      const nowTs = formatPragueTimestamp();
      let importedCount = 0;
      for (const rawInc of pullRes.items) {
        if (!rawInc || typeof rawInc !== 'object') continue;
        const built = buildRegisteredRecordFromInput(rawInc, nowTs);
        if (!built) continue;
        if (removedSet.has(built.key) || (rawInc.key && removedSet.has(String(rawInc.key)))) continue;
        if (findMatchingRegistered(built.key, built.ico, built.domainKey, built.socialKey, reg)) continue;
        reg.push(built);
        importedCount++;
      }

      if (importedCount > 0) {
        reg.sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
        saveRegisteredLeads(reg);
      }

      sendJson(res, {
        ok: true,
        count: reg.length,
        importedCount,
        items: reg,
        lastSyncAt: sheetSyncState.lastSyncAt
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/registered/xlsx') {
      const buf = buildRegisteredXlsxBuffer(loadRegisteredLeads());
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': 'attachment; filename="Zaevidovane_leady_Legaly.xlsx"',
        'Cache-Control': 'no-store',
        'Content-Length': buf.length
      });
      res.end(buf);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/registered/excel') {
      const buf = buildExcelCsvBuffer(loadRegisteredLeads());
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="Zaevidovane_leady_Legaly.csv"',
        'Cache-Control': 'no-store',
        'Content-Length': buf.length
      });
      res.end(buf);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/registered') {
      const payload = await readJsonBody(req);
      const reg = loadRegisteredLeads();
      const act = String(payload.action || 'add');

      if (act === 'remove') {
        const rawTarget = String(payload.key || payload.name || '').trim();
        const normTarget = normalizeLeadName(rawTarget);
        const filtered = reg.filter(r => {
          if (r.key === rawTarget) return false;
          if (normTarget && (r.key === normTarget || normalizeLeadName(r.name) === normTarget)) return false;
          return true;
        });
        saveRegisteredLeads(filtered);
        const cfg = loadSheetSyncConfig();
        if (cfg.webhookUrl) {
          pushToSheetWebhook('delete', { key: normTarget || rawTarget, name: rawTarget }, cfg).catch(() => {});
        }
        sendJson(res, { ok: true, count: filtered.length, items: filtered });
        return;
      }

      if (act === 'update') {
        const rawTarget = String(payload.key || payload.name || '').trim();
        const normTarget = normalizeLeadName(rawTarget);
        const found = reg.find(r =>
          (rawTarget && r.key === rawTarget) ||
          (normTarget && (r.key === normTarget || normalizeLeadName(r.name) === normTarget))
        );
        if (!found) {
          sendJson(res, { ok: false, error: 'Záznam nebyl nalezen.' }, 404);
          return;
        }
        if (payload.crmStatus !== undefined) {
          found.crmStatus = normalizeCrmStatus(payload.crmStatus);
        }
        if (payload.crmNote !== undefined) {
          found.crmNote = String(payload.crmNote || '').trim().slice(0, 500);
        }
        saveRegisteredLeads(reg);
        const cfg = loadSheetSyncConfig();
        if (cfg.webhookUrl) {
          pushToSheetWebhook('upsert', { item: found }, cfg).catch(() => {});
        }
        sendJson(res, { ok: true, updated: found, count: reg.length, items: reg });
        return;
      }

      if (act === 'sync') {
        // Restore webhook config from client if server restarted / woke from Render sleep
        const curCfg = loadSheetSyncConfig();
        if (!curCfg.webhookUrl && !curCfg.isEnvLocked && payload.webhookUrl) {
          const vHook = validateWebhookUrl(payload.webhookUrl, isRemote);
          if (vHook.ok && vHook.url) {
            const cleanSheet = payload.sheetUrl ? (ensureHttpUrl(payload.sheetUrl) || '') : '';
            saveSheetSyncConfig({
              webhookUrl: vHook.url,
              sheetUrl: cleanSheet,
              provider: payload.provider || '',
              secret: ''
            });
          }
        }

        const incoming = Array.isArray(payload.items) ? payload.items : [];
        const removedArr = Array.isArray(payload.removedKeys) ? payload.removedKeys : [];
        const removedSet = new Set();
        for (const rk of removedArr) {
          const s = String(rk || '').trim();
          if (s) {
            removedSet.add(s);
            const ns = normalizeLeadName(s);
            if (ns) removedSet.add(ns);
          }
        }

        const nowTs = formatPragueTimestamp();
        let restoredCount = 0;
        for (const rawInc of incoming) {
          if (!rawInc || typeof rawInc !== 'object') continue;
          const built = buildRegisteredRecordFromInput(rawInc, nowTs);
          if (!built) continue;
          if (removedSet.has(built.key) || (rawInc.key && removedSet.has(String(rawInc.key)))) continue;
          if (findMatchingRegistered(built.key, built.ico, built.domainKey, built.socialKey, reg)) continue;
          reg.push(built);
          restoredCount++;
        }

        if (restoredCount > 0) {
          reg.sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
          saveRegisteredLeads(reg);
        }

        const activeCfg = loadSheetSyncConfig();
        if (activeCfg.webhookUrl && restoredCount > 0) {
          pushToSheetWebhook('replace_all', { items: reg }, activeCfg).catch(() => {});
        } else if (reg.length === 0 && !initialSheetHydrationDone) {
          const hydrated = await hydrateRegisteredFromSharedSheetOnce(removedSet);
          if (hydrated.items.length > 0) {
            sendJson(res, { ok: true, count: hydrated.items.length, items: hydrated.items, restoredCount: hydrated.importedCount });
            return;
          }
        }

        sendJson(res, { ok: true, count: reg.length, items: reg, restoredCount });
        return;
      }

      // Default action: 'add'
      const item = payload.item || { lead: payload.lead };
      const ld = item.lead || {};
      const sc = item.scrape || {};
      const ar = item.ares || {};
      const ai = item.ai || {};
      const nm = String(ld.name || '').trim();
      const nk = normalizeLeadName(nm);
      if (!nk) {
        sendJson(res, { ok: false, error: 'Chybí název leadu.' }, 400);
        return;
      }

      const icoVal = String(ar.ico || sc.ico || '').trim();
      const webUrl = ensureHttpUrl(ld.website) || String(ld.website || '').trim();
      const dk = getDomainKey(webUrl);
      const igUrl = normalizeSocialUrl(sc.instagram || ld.instagram || '', 'instagram') || String(sc.instagram || ld.instagram || '').trim();
      const fbUrl = normalizeSocialUrl(sc.facebook || ld.facebook || '', 'facebook') || String(sc.facebook || ld.facebook || '').trim();
      const sk = getSocialKey(igUrl, fbUrl);

      const existing = findMatchingRegistered(nk, icoVal, dk, sk, reg);
      if (existing) {
        sendJson(res, { ok: true, alreadyExists: true, existing, count: reg.length, items: reg });
        return;
      }

      const emails = Array.from(new Set([...(sc.emails || []), ...(ld.email ? [ld.email] : [])].filter(Boolean))).join(', ');
      const phones = Array.from(new Set([...(sc.phones || []), ...(ld.phone ? [ld.phone] : [])].filter(Boolean))).join(', ');
      const savedAt = formatPragueTimestamp();

      const normImages = normalizeImageList(sc.images || ld.images || item.images, item.photo || ld.photo);
      const normImagesMeta = normalizeImagesMetaList(sc.imagesMeta || ld.imagesMeta || item.imagesMeta, normImages);

      const newRec = {
        key: nk,
        domainKey: dk,
        socialKey: sk,
        savedAt,
        name: nm,
        crmStatus: normalizeCrmStatus(payload.crmStatus || ld.crmStatus || item.crmStatus),
        crmNote: String(payload.crmNote ?? ld.crmNote ?? item.crmNote ?? '').trim().slice(0, 500),
        typ: ld.mode === 'artist' ? 'Umělec / muralista' : 'Podnik',
        segment: normalizeSegment(ld.segment, ld.mode),
        city: ld.city || '',
        address: ld.address || '',
        sources: Array.isArray(ld.sources) ? ld.sources.join(', ') : String(ld.sources || ''),
        icp_score: Number(ai.icp_score) || 0,
        fit_category: ai.fit_category || '',
        placement: ai.placement || '',
        interior_eval: ai.interior_eval || '',
        exterior_eval: ai.exterior_eval || '',
        emails,
        phones,
        website: webUrl,
        instagram: igUrl,
        facebook: fbUrl,
        firmyczUrl: ld.firmyczUrl || '',
        ico: icoVal,
        aresCompany: ar.obchodniJmeno || '',
        legalForm: ar.pravniForma || '',
        justiceUrl: ar.justiceUrl || '',
        googleMapsUrl: item.googleMapsUrl || ld.googleMapsUrl || '',
        images: normImages,
        imagesMeta: normImagesMeta,
        emailSubject: ai.cold_email_subject || '',
        emailBody: ai.cold_email_body || '',
        callOpener: ai.cold_call_opener || ''
      };
      reg.unshift(newRec);
      saveRegisteredLeads(reg);
      const syncCfg = loadSheetSyncConfig();
      if (syncCfg.webhookUrl) {
        pushToSheetWebhook('upsert', { item: newRec }, syncCfg).catch(() => {});
      }
      sendJson(res, { ok: true, alreadyExists: false, added: newRec, count: reg.length, items: reg });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/discover') {
      const p = await readJsonBody(req);
      const out = await discoverLeads({
        city: p.city || 'Ostrava',
        mode: p.mode || 'business',
        segment: p.segment || 'gastro',
        customQuery: sanitizeCustomQuery(p.customQuery),
        limit: parseInt(p.limit || '10', 10),
        dismissed: Array.isArray(p.dismissed) ? p.dismissed : [],
        excludeKeys: Array.isArray(p.excludeKeys) ? p.excludeKeys : []
      });
      sendJson(res, out);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/enrich-batch') {
      const p = await readJsonBody(req);
      const inLeads = Array.isArray(p.leads) ? p.leads : [];
      if (!inLeads.length) {
        sendJson(res, { ok: false, error: 'Prázdná dávka.' }, 400);
        return;
      }
      const results = await enrichBatch(inLeads.slice(0, 25));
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
    const code = e.statusCode || 500;
    console.error(`[${code}]`, e.message);
    sendJson(res, { ok: false, error: e.message }, code);
  }
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Legaly Lead Finder (Cloud) running on port ${PORT} (DATA_DIR=${DATA_DIR})`);
    if (savedApiKey) {
      resolveWorkingGeminiModel(savedApiKey).catch(() => {});
    }
    hydrateRegisteredFromSharedSheetOnce().catch(() => {});
  });
}

module.exports = {
  server,
  extractImagesFromHtml,
  discoverGalleryUrls,
  isLikelyPhotoUrl,
  parseBestSrcsetUrl,
  parseBestSrcsetEntry,
  inspectImageBuffer,
  fetchSafeImageBuffer,
  validatePublicHttpUrl,
  verifyCandidateImagesWithVision,
  parseVisionVerdicts,
  buildVisionPrompt,
  getCachedVisionVerdict,
  setCachedVisionVerdict,
  clearVisionCache,
  visionVerdictCache,
  normalizeImageList,
  normalizeImagesMetaList,
  buildRegisteredRecordFromInput
};
