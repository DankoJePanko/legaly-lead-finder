const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '8765', 10);
const APP_DIR = __dirname;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : APP_DIR;
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch (e) {
  console.error('[init] Failed to create DATA_DIR:', e.message);
}

const INDEX_PATH = path.join(APP_DIR, 'index.html');
const ENV_PATH = fs.existsSync(path.join(DATA_DIR, '.env'))
  ? path.join(DATA_DIR, '.env')
  : path.join(APP_DIR, '.env');
const REG_JSON_PATH = path.join(DATA_DIR, 'registered_leads.json');
const REG_CSV_PATH = path.join(DATA_DIR, 'Zaevidovane_leady_Legaly.csv');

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

const GEMINI_CANDIDATES = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-flash-latest',
  'gemini-flash-lite-latest'
];

const GEMINI_GROUNDED_CANDIDATES = [
  'gemini-2.5-flash',
  'gemini-2.0-flash',
  'gemini-flash-latest',
  'gemini-2.5-flash-lite'
];

let activeModel = null;
let lastProbeLog = [];
// modelId -> timestamp until which it should be skipped
const deadModels = new Map();
const deadGroundedModels = new Map();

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

function decodeHtml(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)); } catch { return ''; }
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—');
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
async function discoverFirmycz(city, mode, rawSegment) {
  const segment = normalizeSegment(rawSegment, mode);
  const urls = [];
  if (mode === 'artist') {
    urls.push('https://www.firmy.cz/Remesla-a-sluzby/Umelecke-a-zabavni-sluzby/Umelci/Maliri-a-ilustratori/kraj-moravskoslezsky');
    for (const q of ['mural art', 'graffiti na zakázku', 'umělecká malba na zeď']) {
      urls.push(`https://www.firmy.cz/?q=${encodeURIComponent(q + ' ' + city)}`);
    }
  } else {
    const queries = segment === 'health'
      ? ['zubní klinika stomatologie', 'soukromá klinika ordinace']
      : segment === 'lifestyle'
        ? ['tetovací studio tattoo', 'fitness centrum gym']
        : segment === 'office'
          ? ['architektonický ateliér studio', 'IT firma software marketingová agentura']
          : ['kavárna specialty coffee', 'bistro restaurace hotel'];
    for (const q of queries) {
      urls.push(`https://www.firmy.cz/?q=${encodeURIComponent(q + ' ' + city)}`);
      urls.push(`https://www.firmy.cz/?q=${encodeURIComponent(q + ' ' + city)}&page=2`);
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
async function discoverSeznam(city, mode, rawSegment) {
  const segment = normalizeSegment(rawSegment, mode);
  const queries = mode === 'artist'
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
  const pages = await Promise.allSettled(
    queries.map(q => safeFetchText(`https://search.seznam.cz/?q=${encodeURIComponent(q)}`, 7500))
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

async function discoverOsm(city, mode, rawSegment, limit = 15) {
  const segment = normalizeSegment(rawSegment, mode);
  const bbox = await resolveCityBbox(city);

  const filterExpr = mode === 'artist'
    ? `nwr["craft"="artist"](${bbox});`
    : segment === 'health'
      ? `nwr["amenity"~"^(dentist|clinic|doctors)$"](${bbox});nwr["healthcare"~"^(dentist|clinic|doctor|centre|physiotherapist)$"](${bbox});`
      : segment === 'lifestyle'
        ? `nwr["shop"~"^(tattoo|beauty|hairdresser)$"](${bbox});nwr["leisure"="fitness_centre"](${bbox});`
        : segment === 'office'
          ? `nwr["office"](${bbox});`
          : `nwr["amenity"~"^(cafe|restaurant|bar)$"](${bbox});nwr["tourism"="hotel"](${bbox});`;

  const q = `[out:json][timeout:10];(${filterExpr});out center body ${Math.min(Math.max(limit * 4, 50), 90)};`;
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

  // Nominatim search fallback if Overpass mirrors were rate-limited or sparse (business mode only)
  if (mode !== 'artist' && out.length < 5) {
    const nomTerms = segment === 'health'
      ? ['zubní klinika', 'stomatologie', 'ordinace']
      : segment === 'lifestyle'
        ? ['fitness', 'tattoo']
        : segment === 'office'
          ? ['architekti', 'software', 'kancelář']
          : ['kavárna', 'bistro', 'restaurace'];

    for (const term of nomTerms) {
      try {
        const u = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(term + ' ' + city)}&countrycodes=cz&format=json&extratags=1&limit=${Math.min(limit, 15)}`;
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

async function discoverGeminiSearch(city, mode, rawSegment, apiKey, limit = 12) {
  if (!apiKey) return [];
  const segment = normalizeSegment(rawSegment, mode);
  const countWanted = Math.min(Math.max(limit + 4, 10), 18);

  const segDesc = segment === 'health'
    ? 'soukromých zubních klinik, stomatologických center, dentálních hygien nebo soukromých lékařských klinik (VYLUČ státní/fakultní nemocnice a pojišťovny)'
    : segment === 'lifestyle'
      ? 'tetovacích studií (tattoo), moderních fitness center, crossfit/yoga studií nebo barbershopů/beauty salonů'
      : segment === 'office'
        ? 'soukromých architektonických ateliérů, interiérových/design studií, IT a softwarových firem, coworkingů nebo marketingových agentur'
        : 'soukromých kaváren, pražíren kávy, moderních bister, restaurací nebo boutique hotelů';

  const prompt = mode === 'artist'
    ? `Pomocí vyhledávání najdi ${countWanted} skutečných muralistů, street-art a graffiti umělců, autorů zakázkových nástěnných maleb nebo ilustrátorů působících v lokalitě ${city} a Moravskoslezský kraj (nebo realizujících zakázkové malby na zeď v ČR včetně Ostravy/MSK).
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
          generationConfig: { temperature: 0.1, maxOutputTokens: 2200 }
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
async function discoverLeads({ city, mode, segment: rawSegment, limit, dismissed }) {
  const cleanCity = String(city || 'Ostrava').trim() || 'Ostrava';
  const cleanMode = mode === 'artist' ? 'artist' : 'business';
  const segment = normalizeSegment(rawSegment, cleanMode);
  const wantedLimit = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 40);

  const regList = loadRegisteredLeads();
  const tasks = [
    discoverGeminiSearch(cleanCity, cleanMode, segment, savedApiKey, wantedLimit),
    discoverFirmycz(cleanCity, cleanMode, segment),
    discoverOsm(cleanCity, cleanMode, segment, wantedLimit),
    discoverSeznam(cleanCity, cleanMode, segment)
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

  const unseen = Array.from(merged.values()).filter(l => !isLeadExcluded(l, regList, dismissed));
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
    } else {
      res.error = home.error || `HTTP ${home.status}`;
    }
  }

  // Best-effort OpenGraph scrape for IG/FB social-first leads (or when web scrape failed)
  if (!res.scraped) {
    const socialTarget = res.instagram || res.facebook;
    if (socialTarget) {
      const sResp = await safeFetchText(socialTarget, 4200);
      if (sResp.ok && sResp.html) {
        const ogT = extractMetaContent(sResp.html, 'og:title');
        const ogD = extractMetaContent(sResp.html, 'og:description') || extractMetaContent(sResp.html, 'description');
        const isLoginWall = /^(login|přihlásit|sign\s*up|facebook\s*[–\-]\s*přihlaste)/i.test(ogT);
        const parts = [];
        if (ogT && !isLoginWall) parts.push(ogT);
        if (ogD && !/create an account or log in/i.test(ogD)) parts.push(ogD);
        if (parts.length > 0) {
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
async function resolveWorkingGeminiModel(apiKey, forceRefresh = false) {
  if (!apiKey) return null;
  if (!forceRefresh && activeModel && !isModelDead(activeModel)) return activeModel;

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
    const aStart = cleaned.indexOf('[');
    const aEnd = cleaned.lastIndexOf(']');
    if (aStart !== -1 && aEnd > aStart) {
      parsed = JSON.parse(cleaned.slice(aStart, aEnd + 1));
    } else {
      const oStart = cleaned.indexOf('{');
      const oEnd = cleaned.lastIndexOf('}');
      if (oStart !== -1 && oEnd > oStart) {
        parsed = JSON.parse(cleaned.slice(oStart, oEnd + 1));
      } else {
        throw new Error('Odpověď neobsahuje platný JSON');
      }
    }
  }

  if (Array.isArray(parsed)) {
    return parsed.flat().filter(x => x && typeof x === 'object');
  }
  if (parsed && typeof parsed === 'object') {
    const arrProp = parsed.results || parsed.items || parsed.leads || parsed.evaluations || Object.values(parsed).find(Array.isArray);
    if (Array.isArray(arrProp)) return arrProp.flat().filter(x => x && typeof x === 'object');
    if ('icp_score' in parsed || 'fit_category' in parsed) return [parsed];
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
      ? { scraped: false, finalUrl: '', ico: null, emails: [], directEmails: [], genericEmails: [], phones: [], instagram: '', facebook: '', title: '', textSnippet: '', error: 'sanitized_input' }
      : await scrapeWebsite(baseLead);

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
    const gemOut = await callGeminiBatchWithFailover(prompt, group.length, savedApiKey);
    const aiShareMs = Math.round((Date.now() - aiStart) / Math.max(1, group.length));
    const totalElapsedSec = Math.max(0.2, +((Date.now() - batchStart) / 1000 / Math.max(1, validPrepared.length)).toFixed(1));

    group.forEach((p, idx) => {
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
      const items = loadRegisteredLeads();
      sendJson(res, { ok: true, count: items.length, items, excelFile: 'Zaevidovane_leady_Legaly.csv' });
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
        sendJson(res, { ok: true, count: filtered.length, items: filtered });
        return;
      }

      if (act === 'sync') {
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

      const newRec = {
        key: nk,
        domainKey: dk,
        socialKey: sk,
        savedAt,
        name: nm,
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
        emailSubject: ai.cold_email_subject || '',
        emailBody: ai.cold_email_body || '',
        callOpener: ai.cold_call_opener || ''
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

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Legaly Lead Finder (Cloud) running on port ${PORT} (DATA_DIR=${DATA_DIR})`);
  if (savedApiKey) {
    resolveWorkingGeminiModel(savedApiKey).catch(() => {});
  }
});
