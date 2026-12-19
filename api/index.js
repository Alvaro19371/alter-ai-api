// ══════════════════════════════════════════════════════════════
//  Alter AI Backend — api/index.js
//  Multi-key Groq rotation + per-user/guest slot isolation
//  + Image generator: Cloudflare Workers AI FLUX (gratis) / Together
//  env gratis: CF_ACCOUNT_ID + CF_API_TOKEN (+ CF_API_TOKEN_2 ...)
//  + Syntax Mode (openai/gpt-oss-120b)
// ══════════════════════════════════════════════════════════════
//
//  ┌──────────────────────────────────────────────────────────┐
//  │  SETUP ENV VARS DI VERCEL                               │
//  ├──────────────────────────────────────────────────────────┤
//  │  GROQ_API_KEY          → Alter AI key utama (wajib)     │
//  │  GROQ_API_KEY_2        → Alter AI key ke-2 (opsional)   │
//  │  GROQ_API_KEY_3        → Alter AI key ke-3 (opsional)   │
//  │                                                          │
//  │  GROQ_API_KEY_SYNTAX   → Logic One key (opsional)        │
//  │  GROQ_API_KEY_SYNTAX_2 → Logic One key ke-2 (opsional)  │
//  │                                                          │
//  │  TAVILY_API_KEY        → web search (wajib)             │
//  │  TAVILY_API_KEY_2      → Tavily key ke-2 (opsional)     │
//  │                                                          │
//  │  CF_ACCOUNT_ID         → Image generator UTAMA (gratis) │
//  │  CF_API_TOKEN          → Cloudflare Workers AI token      │
//  │                          (izin: Workers AI · Read/Run)    │
//  │  CF_API_TOKEN_2        → Cloudflare token ke-2 (opsional) │
//  │                          dst. sampai CF_API_TOKEN_10      │
//  │                                                          │
//  │  TOGETHER_API_KEY      → Image generator CADANGAN         │
//  │  TOGETHER_API_KEY_2    → Together key ke-2 (opsional)     │
//  │  IMAGE_MODEL           → model Together (opsional)        │
//  │                          default FLUX.1-schnell-Free      │
//  │                                                          │
//  │  API_TOKEN             → secret token (WAJIB untuk      │
//  │                          keamanan). Set sembarang string │
//  │                          panjang, lalu masukkan value    │
//  │                          yang SAMA ke index.html di      │
//  │                          variabel _API_TOKEN.            │
//  └──────────────────────────────────────────────────────────┘
//
//  CARA DAPAT GROQ API KEY UNTUK openai/gpt-oss-120b:
//  1. Buka https://console.groq.com
//  2. Login / buat akun
//  3. Klik "API Keys" di sidebar → "Create API Key"
//  4. Kasih nama misal "syntax-key"
//  5. Copy key-nya (mulai dari "gsk_...")
//  6. Di Vercel: Settings → Environment Variables
//     → Name: GROQ_API_KEY_SYNTAX
//     → Value: gsk_xxxxxxxxxxxx
//  7. Redeploy
//
//  NOTE: openai/gpt-oss-120b tersedia di Groq sebagai preview model.
//  Kalau mau pisahkan quota Syntax dari Alter AI, buat API key baru
//  di Groq dan taruh di GROQ_API_KEY_SYNTAX.
//  Kalau mau share key yang sama, kosongkan GROQ_API_KEY_SYNTAX —
//  backend otomatis fallback ke GROQ_API_KEY pool.
// ══════════════════════════════════════════════════════════════
//
//  Strategy:
//  - Tiap request pilih Groq key berdasarkan:
//      (globalCallCounter + userSlot) % totalKeys
//  - userSlot dikirim frontend via header X-User-Slot
//  - Kalau key yang dipilih hit 429, otomatis fallback ke key berikutnya
//  - Guest user: slot random per session tab → distribusi merata
//  - Logged-in user: slot deterministik dari UID → user yg sama
//    selalu mulai dari key yang sama tapi beda dari user lain
//  - globalCallCounter di-increment setiap request (in-memory,
//    reset tiap cold start — fine untuk Vercel serverless)
// ══════════════════════════════════════════════════════════════

// ── Build key pool dari env vars ──
function buildKeyPool(prefix) {
  const keys = [];
  // Key pertama
  if (process.env[prefix]) keys.push(process.env[prefix]);
  // Key ke-2 s/d ke-10
  for (let i = 2; i <= 10; i++) {
    const k = process.env[`${prefix}_${i}`];
    if (k) keys.push(k);
  }
  return keys;
}

const GROQ_KEYS        = buildKeyPool('GROQ_API_KEY');
const GROQ_KEYS_SYNTAX = buildKeyPool('GROQ_API_KEY_SYNTAX'); // key khusus Syntax/GPT-OSS
// ── Gemini 4 Hydrogen: PRIMARY untuk model 'alterai' (free tier Gemini API) ──
const GEMINI_KEYS  = buildKeyPool('GEMINI_API_KEY');
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-4-hydrogen';
const GEMINI_URL   = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const TAVILY_KEYS      = buildKeyPool('TAVILY_API_KEY');
const TOGETHER_KEYS    = buildKeyPool('TOGETHER_API_KEY');   // image generator cadangan
const CF_ACCOUNT_ID    = process.env.CF_ACCOUNT_ID || null;  // Cloudflare Workers AI (gratis)
const CF_TOKENS        = buildKeyPool('CF_API_TOKEN');       // image generator utama

// ── Model alias map — frontend kirim alias, backend resolve ke model nyata ──
// Ini menyembunyikan nama model asli dari source frontend
const MODEL_MAP = {
  'nexus':     'qwen/qwen3.8-27b',   // AlterY NEXUS → Groq saja
  'code':      'qwen/qwen3.8-27b',   // AlterY CODE → Gemini 4 Hydrogen (Groq sebagai cadangan)
  'alterai':   'qwen/qwen3.8-27b',   // alias lama = NEXUS
  'logic-one': 'openai/gpt-oss-120b',
};
const MODEL_ALTERAI = MODEL_MAP['alterai'];
const MODEL_LOGIC   = MODEL_MAP['logic-one'];

if (GROQ_KEYS.length === 0) {
  console.error('[AlterAI] WARNING: No GROQ_API_KEY found in environment!');
}

// ── Global round-robin counter (in-memory, per cold-start) ──
let _globalCounter = 0;

function getGroqKey(userSlot = 0, pool = GROQ_KEYS) {
  if (pool.length === 0) return null;
  const idx = (_globalCounter + userSlot) % pool.length;
  _globalCounter++;
  return { key: pool[idx], idx };
}

function getTavilyKey(userSlot = 0) {
  if (TAVILY_KEYS.length === 0) return null;
  return TAVILY_KEYS[userSlot % TAVILY_KEYS.length];
}

// ── Allowed origins — only these may call the API ──
// 'null' di-remove: file:// dan unknown origin TIDAK boleh lewat
const ALLOWED_ORIGINS = new Set([
  'https://chat.alvaspec.my.id',
  'https://indonesiaglobal.sch.id',
  'https://alternativechatai.ct.ws',
  'https://alter-ai-bmbd3azfg-alvaro19371s-projects.vercel.app',
]);

// ── Secret token — set API_TOKEN env var di Vercel ──
// Frontend harus kirim header: X-API-Token: <value>
// Tanpa token yang benar → 401 Unauthorized
const API_TOKEN = process.env.API_TOKEN || null;

// ── Helpers ──
function getTodayStr() {
  return new Date().toISOString().split('T')[0];
}

function needsSearch(text) {
  const t = text.toLowerCase().trim();
  const skip = [
    'siapa kamu','kamu siapa','siapa pembuat','siapa yang buat',
    'siapa ceo','siapa pemilik','siapa founder','nama kamu',
    'alterx','alterx nexus','alternative studios','alternative inc','alvaro',
    'model apa','versi kamu','kamu dibuat','kamu buatan','tentang kamu',
    'who made you','who created you','what are you','what model','your creator',
    'apakah kamu bangga','kamu bangga','kamu senang','kamu sedih','kamu suka',
    'perasaanmu','bagaimana perasaan','apakah kamu merasa','kamu punya perasaan',
    'apakah kamu punya','kamu sadar','kamu hidup','kamu nyata',
    'are you proud','do you feel','how do you feel','do you like','do you love',
    'are you conscious','are you alive','are you real','do you have feelings',
    'menurut kamu','pendapat kamu','kamu pikir','kamu rasa','favorit kamu',
    'what do you think','in your opinion','do you prefer','your favorite',
    'hi','halo','hey','hello','hai','hei','apa kabar','pagi','siang','malam','sore',
    'selamat pagi','selamat siang','selamat malam','makasih','terima kasih',
    'good morning','good night','good evening','thanks','thank you',
    'apa yang bisa kamu','kamu bisa apa','kemampuanmu','fitur kamu','bisa bantu apa',
    'what can you do','your capabilities','your features',
    'sekarang jam','jam berapa','tanggal berapa','hari ini tanggal',
    'what time is it','what date is it','what day is it',
  ];
  if (skip.some(s => t.includes(s))) return false;
  const triggers = [
    'siapa','apa itu','apa yang','jelaskan','bagaimana','kapan',
    'dimana','berapa','kenapa','mengapa','cara','tutorial',
    'berita','terbaru','terkini','sekarang','hari ini','harga',
    'cuaca','jadwal','definisi','pengertian','contoh','rumus',
    'fakta','perbedaan','perbandingan','kelebihan','kekurangan',
    'rekomendasi','tips','trik','langkah','fungsi','manfaat',
    'sudah','belum','apakah','gimana kabar',
    'what is','what are','who is','who are','how to','how do',
    'when did','when is','where is','where are','why is','why does',
    'explain','define','latest','recent','news','current','today',
    'difference','compare','best','top','list of','example',
    'has','have','did','does','is it','are they',
  ];
  if (triggers.some(tr => t.includes(tr))) return true;
  return t.split(/\s+/).length >= 4;
}

async function tavilySearch(query, userSlot = 0) {
  const apiKey = getTavilyKey(userSlot);
  if (!apiKey) { console.error('[AlterAI] TAVILY: key belum diset (TAVILY_API_KEY di Vercel)'); return null; }
  try {
    const today = getTodayStr();
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        query: `${query} (as of ${today})`,
        search_depth: 'advanced',
        max_results: 6,
        include_answer: true,
        include_raw_content: false,
        include_domains: [],
        exclude_domains: [],
      }),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.error('[AlterAI] TAVILY HTTP', res.status, errBody.slice(0, 300));
      return null;
    }
    const json = await res.json();

    const sources = [];
    let out = '';
    if (json.answer) out += `📌 ${json.answer}\n\n`;
    if (json.results?.length) {
      json.results.forEach(r => {
        if (r.content) {
          out += `• ${r.title}\n  ${r.content.slice(0, 300)}\n  (${r.url})\n\n`;
          try {
            const domain = new URL(r.url).hostname.replace('www.','');
            if (!sources.find(s => s.domain === domain)) {
              sources.push({ domain, url: r.url, title: r.title });
            }
          } catch {}
        }
      });
    }
    if (!out.trim()) console.log('[AlterAI] TAVILY: 0 hasil untuk:', query.slice(0, 120));
    return out.trim() ? { text: out.trim(), sources } : null;
  } catch (e) {
    console.error('[AlterAI] TAVILY error:', e.message);
    return null;
  }
}

// ── Effort: low → extra. Mengatur panjang jawaban, temperature, dan seberapa dalam AI berpikir ──
const EFFORT_PROFILE = {
  low:    { maxTokens: 2048,  temperature: 0.5, geminiEffort: 'low',    hint: 'Jawab singkat dan langsung ke inti, tanpa penjelasan panjang.' },
  medium: { maxTokens: 8192,  temperature: 0.7, geminiEffort: 'medium', hint: null },
  high:   { maxTokens: 12288, temperature: 0.7, geminiEffort: 'high',   hint: 'Pikirkan dengan teliti langkah demi langkah sebelum menjawab, lalu periksa kembali jawabanmu.' },
  extra:  { maxTokens: 16384, temperature: 0.6, geminiEffort: 'high',   hint: 'Lakukan analisis paling mendalam: pertimbangkan beberapa sudut pandang, cek kasus tepi, dan verifikasi setiap klaim sebelum menjawab.' },
};

// ── Gemini primary + fallback ke Groq ──
// Saat kena limit, Gemini di-cooldown; request memakai Groq selama itu.
// Setelah cooldown lewat, request berikutnya mencoba Gemini lagi (otomatis balik).
let _geminiCooldownUntil = 0; // epoch ms
let _geminiCounter = 0;

function geminiAvailable() {
  return GEMINI_KEYS.length > 0 && Date.now() >= _geminiCooldownUntil;
}

// Kuota harian Gemini reset tengah malam Pacific ≈ 08:00 UTC
function nextGeminiDailyReset() {
  const now = new Date();
  const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8, 0, 0));
  if (t.getTime() <= now.getTime()) t.setUTCDate(t.getUTCDate() + 1);
  return t.getTime();
}

function isGeminiLimitError(status, msg) {
  return status === 429 || /quota|rate.?limit|resource_exhausted/i.test(msg || '');
}

async function callGemini(messages, userSlot, opts = {}) {
  const start = (_geminiCounter++ + userSlot) % GEMINI_KEYS.length;
  let lastErr = null;

  for (let i = 0; i < GEMINI_KEYS.length; i++) {
    const idx = (start + i) % GEMINI_KEYS.length;
    let res, data;
    try {
      res = await fetch(GEMINI_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${GEMINI_KEYS[idx]}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: GEMINI_MODEL, messages,
          max_tokens: opts.maxTokens || 8192,
          temperature: opts.temperature ?? 0.7,
          ...(opts.geminiEffort ? { reasoning_effort: opts.geminiEffort } : {}),
        }),
      });
      data = await res.json().catch(() => ({}));
    } catch (e) {
      lastErr = { status: 0, msg: e.message };
      continue;
    }
    if (res.ok && data.choices?.length) {
      return { ok: true, body: data, keyIdx: idx };
    }
    const msg = data?.error?.message || `HTTP ${res.status}`;
    lastErr = { status: res.status, msg };
    // Error selain limit (mis. 400 / 5xx): jangan coba key lain, langsung fallback
    if (!isGeminiLimitError(res.status, msg)) break;
  }

  if (lastErr && isGeminiLimitError(lastErr.status, lastErr.msg)) {
    const daily = /per.?day|daily/i.test(lastErr.msg);
    _geminiCooldownUntil = daily ? nextGeminiDailyReset() : Date.now() + 2 * 60 * 1000;
    console.log(`[AlterAI] Gemini kena limit → Groq dulu sampai ${new Date(_geminiCooldownUntil).toISOString()}`);
  } else {
    console.log('[AlterAI] Gemini error → Groq untuk request ini:', lastErr?.status, String(lastErr?.msg || '').slice(0, 200));
  }
  return { ok: false, status: lastErr?.status, msg: lastErr?.msg };
}

// ── Core: call Groq with auto-fallback on 429 ──
async function callGroq(messages, userSlot, model = MODEL_ALTERAI, attempt = 0, opts = {}) {
  // Pilih key pool: Syntax model punya pool sendiri (kalau diset), fallback ke pool utama
  const isLogicOne = model === MODEL_LOGIC;
  const pool = (isLogicOne && GROQ_KEYS_SYNTAX.length > 0) ? GROQ_KEYS_SYNTAX : GROQ_KEYS;

  if (attempt >= pool.length) {
    return {
      status: 429,
      body: { error: '__RATE_LIMIT__', resetTime: '60s', keysExhausted: true }
    };
  }

  let keyInfo;
  if (attempt === 0) {
    keyInfo = getGroqKey(userSlot, pool);
  } else {
    const prevIdx = (_globalCounter - 1 + userSlot) % pool.length;
    const nextIdx = (prevIdx + attempt) % pool.length;
    keyInfo = { key: pool[nextIdx], idx: nextIdx };
  }

  if (!keyInfo?.key) {
    return { status: 500, body: { error: 'No API key available' } };
  }

  console.log(`[AlterAI] model=${model} key#${keyInfo.idx + 1}/${pool.length} slot=${userSlot} attempt=${attempt}`);

  const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${keyInfo.key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: opts.maxTokens || 8192,
      temperature: opts.temperature ?? (isLogicOne ? 0.4 : 0.7),
    }),
  });

  const groqData = await groqRes.json();

  // ── Handle errors ──
  if (groqData.error) {
    const errMsg  = groqData.error.message || '';
    const errType = groqData.error.type    || '';

    // Model decommissioned
    if (errMsg.includes('decommissioned') || errMsg.includes('no longer supported')) {
      return { status: 500, body: { error: '__MODEL_UNAVAILABLE__' } };
    }

    // Rate limit → auto-fallback ke key berikutnya
    if (groqRes.status === 429 || errType === 'tokens' || errMsg.includes('rate_limit')) {
      console.log(`[AlterAI] Key #${keyInfo.idx + 1} hit rate limit — trying next key...`);
      return callGroq(messages, userSlot, model, attempt + 1, opts);
    }

    return { status: 500, body: { error: errMsg || 'Groq API error' } };
  }

  return { status: 200, body: groqData, keyIdx: keyInfo.idx };
}

// ── Image generation: Cloudflare Workers AI (utama) + Together (cadangan) ──
const IMAGE_MODEL      = process.env.IMAGE_MODEL || 'black-forest-labs/FLUX.1-schnell-Free';
const IMAGE_MAX_PROMPT = 1000;

// Cloudflare Workers AI — FLUX.1 schnell (gratis: 10.000 neuron/hari)
async function generateImageCloudflare(prompt, userSlot = 0) {
  const tokens = CF_TOKENS;
  const base = _globalCounter++ + userSlot;
  for (let attempt = 0; attempt < tokens.length; attempt++) {
    const idx = (base + attempt) % tokens.length;
    const r = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
      {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${tokens[idx]}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, steps: 4 }),
      }
    );
    let json = {};
    try { json = await r.json(); } catch {}
    if (r.status === 429) {
      console.log(`[AlterAI] cf token#${idx + 1} rate limit — trying next...`);
      continue;
    }
    if (!r.ok || json?.success === false) {
      console.error('[AlterAI] cloudflare image error:', r.status, json);
      return {
        status: r.status >= 400 && r.status < 500 ? r.status : 502,
        body: { error: json?.errors?.[0]?.message || `Image provider error (${r.status})` },
      };
    }
    const b64 = json?.result?.image || json?.image;
    if (b64) return { status: 200, body: { image: { mime: 'image/jpeg', b64 }, model: 'flux-1-schnell (Cloudflare)' } };
    return { status: 502, body: { error: 'Provider tidak mengembalikan gambar.' } };
  }
  return {
    status: 429,
    body: { error: '__RATE_LIMIT__', resetTime: 'besok', message: 'Kuota gambar gratis harian sudah habis. Coba lagi besok.' },
  };
}

// Together AI — cadangan
async function generateImageTogether(prompt, userSlot = 0) {
  const pool = TOGETHER_KEYS;
  const base = _globalCounter++ + userSlot;
  for (let attempt = 0; attempt < pool.length; attempt++) {
    const idx = (base + attempt) % pool.length;
    const r = await fetch('https://api.together.xyz/v1/images/generations', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${pool[idx]}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: IMAGE_MODEL, prompt, width: 1024, height: 768, steps: 4, n: 1, response_format: 'b64_json' }),
    });
    let json = {};
    try { json = await r.json(); } catch {}
    if (r.status === 429) continue;
    if (!r.ok) return { status: r.status >= 400 && r.status < 500 ? r.status : 502, body: { error: json?.error?.message || `Image provider error (${r.status})` } };
    const item = json?.data?.[0];
    if (item?.b64_json) return { status: 200, body: { image: { mime: 'image/png', b64: item.b64_json }, model: IMAGE_MODEL } };
    if (item?.url) return { status: 200, body: { image: { url: item.url }, model: IMAGE_MODEL } };
    return { status: 502, body: { error: 'Provider tidak mengembalikan gambar.' } };
  }
  return { status: 429, body: { error: '__RATE_LIMIT__', resetTime: '2m', message: 'Semua key image sedang overload. Coba lagi nanti.' } };
}

// Pilih provider: Cloudflare (gratis) kalau dikonfigurasi, kalau tidak Together
async function generateImage(prompt, userSlot = 0) {
  if (CF_ACCOUNT_ID && CF_TOKENS.length > 0) {
    const out = await generateImageCloudflare(prompt, userSlot);
    if (out.status !== 429 || TOGETHER_KEYS.length === 0) return out;
    console.log('[AlterAI] Cloudflare habis — fallback ke Together');
    return generateImageTogether(prompt, userSlot);
  }
  if (TOGETHER_KEYS.length > 0) return generateImageTogether(prompt, userSlot);
  return { status: 500, body: { error: 'Image generator belum dikonfigurasi. Set CF_ACCOUNT_ID dan CF_API_TOKEN di Vercel.' } };
}

// ── Reader: Tavily Extract → teks halaman (dibatasi panjangnya) ──
function isPrivateHost(h) {
  h = (h || '').toLowerCase();
  return h === 'localhost' || h.endsWith('.local') || h === '::1' || h === '0.0.0.0' ||
    /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
}
async function readerExtract(raw, userSlot = 0) {
  let u;
  try { u = new URL(raw); } catch { return { ok: false, reason: 'invalid' }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, reason: 'invalid' };
  if (isPrivateHost(u.hostname)) return { ok: false, reason: 'private', host: u.hostname };
  const apiKey = getTavilyKey(userSlot);
  if (!apiKey) { console.error('[AlterAI] READER: TAVILY key belum diset'); return { ok: false, reason: 'unavailable', host: u.hostname }; }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    const res = await fetch('https://api.tavily.com/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({ urls: [u.href], api_key: apiKey, extract_depth: 'basic', format: 'markdown' }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      console.error('[AlterAI] READER HTTP', res.status, t.slice(0, 300));
      return { ok: false, reason: 'unavailable', host: u.hostname };
    }
    const json = await res.json();
    const item = json?.results?.[0];
    const content = (item?.raw_content || '').trim();
    if (!content) {
      console.log('[AlterAI] READER: kosong untuk', u.href);
      return { ok: false, reason: 'empty', host: u.hostname };
    }
    return { ok: true, host: u.hostname, url: u.href, content: content.slice(0, 40000), truncated: content.length > 40000 };
  } catch (e) {
    console.error('[AlterAI] READER error:', e.message);
    return { ok: false, reason: 'unreachable', host: u.hostname };
  }
}

// ── Frame check: baca header saja (tanpa body), tolak alamat lokal/privat ──
async function checkFrameable(raw) {
  let u;
  try { u = new URL(raw); } catch { return { ok: false, reason: 'invalid' }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, reason: 'invalid' };
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h === '::1' || h === '0.0.0.0' ||
      /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) {
    return { ok: false, reason: 'private', host: h };
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch(u.href, {
      method: 'GET', redirect: 'follow', signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AlterAI-FrameCheck/1.0)', 'Accept': 'text/html,*/*;q=0.8' },
    });
    clearTimeout(timer);
    try { r.body?.cancel(); } catch {}
    const xfo = (r.headers.get('x-frame-options') || '').toUpperCase();
    if (xfo.includes('DENY') || xfo.includes('SAMEORIGIN')) return { ok: false, reason: 'x-frame-options', host: u.hostname };
    const csp = r.headers.get('content-security-policy') || '';
    const fa = (csp.match(/frame-ancestors\s+([^;]+)/i) || [])[1];
    if (fa && (/'none'|'self'/.test(fa) || !/\*|https?:/.test(fa))) return { ok: false, reason: 'csp', host: u.hostname };
    return { ok: true, host: u.hostname };
  } catch (e) {
    return { ok: false, reason: 'unreachable', host: u.hostname };
  }
}

// ── Main handler ──
// ── Native macOS app: pakai X-App-Key (env APP_KEY di Vercel), bukan origin browser ──
const APP_KEY = process.env.APP_KEY || '';

export default async function handler(req, res) {
  const origin = req.headers['origin'] || '';
  const appKey = req.headers['x-app-key'] || '';
  const isNativeApp = !!APP_KEY && appKey === APP_KEY;

  if (!isNativeApp) {
    // ── CORS: hanya izinkan origin yang terdaftar (browser) ──
    if (!ALLOWED_ORIGINS.has(origin)) {
      return res.status(403).end();
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-User-Slot, X-Call-Count, X-API-Token, X-App-Key');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).end();

  // ── Secret token check (web) — app native diverifikasi lewat X-App-Key ──
  if (!isNativeApp && API_TOKEN) {
    const sentToken = req.headers['x-api-token'] || '';
    if (sentToken !== API_TOKEN) {
      return res.status(401).end(); // jangan kasih info error
    }
  }

  const data = req.body;

  // ── Image generation: body { type: 'image', prompt } ──
  if (data?.type === 'image') {
    const prompt = String(data.prompt || '').trim();
    if (prompt.length < 2 || prompt.length > IMAGE_MAX_PROMPT) {
      return res.status(400).json({ error: `Prompt harus 2–${IMAGE_MAX_PROMPT} karakter.` });
    }
    const slot = parseInt(req.headers['x-user-slot'], 10) || 0;
    try {
      const out = await generateImage(prompt, slot);
      return res.status(out.status).json(out.body);
    } catch (e) {
      console.error('[AlterAI] image error:', e);
      return res.status(500).json({ error: 'Gagal membuat gambar: ' + e.message });
    }
  }

  // ── Reader view: ambil isi halaman lewat Tavily Extract (tidak ada fetch langsung dari server kita) ──
  if (data?.type === 'reader') {
    const slot = parseInt(req.headers['x-user-slot'], 10) || 0;
    const out = await readerExtract(String(data.url || ''), slot);
    return res.status(200).json(out);
  }

  // ── Cek apakah sebuah URL boleh ditampilkan di dalam iframe (pane web) ──
  if (data?.type === 'frame-check') {
    const out = await checkFrameable(String(data.url || ''));
    return res.status(200).json(out);
  }

  if (!data?.messages || !Array.isArray(data.messages))
    return res.status(400).json({ error: 'Invalid request body' });

  // ── Parse user slot from frontend header ──
  const rawSlot = req.headers['x-user-slot'];
  const userSlot = rawSlot ? (parseInt(rawSlot, 10) || 0) : 0;

  // ── Resolve model via alias map — frontend kirim alias, bukan nama asli ──
  const alias = data.model || 'nexus';
  const effortKey = EFFORT_PROFILE[data.effort] ? data.effort : 'medium';
  const effort = EFFORT_PROFILE[effortKey];
  const resolvedModel = MODEL_MAP[alias] || MODEL_ALTERAI;
  if (!MODEL_MAP[alias]) {
    console.warn(`[AlterAI] Unknown model alias "${alias}", fallback to alterai`);
  }

  let messages = data.messages;
  let searchSources = [];

  // ── Web search injection ──
  let lastUserMsg = '';
  for (const m of [...messages].reverse()) {
    if (m.role === 'user') { lastUserMsg = m.content; break; }
  }
  const lastUserText = Array.isArray(lastUserMsg)
    ? (lastUserMsg.find(c => c.type === 'text')?.text || '')
    : lastUserMsg;

  const hasImage = Array.isArray(lastUserMsg);
  if (!hasImage && needsSearch(lastUserText)) {
    const searchResult = await tavilySearch(lastUserText, userSlot);
    if (searchResult) {
      searchSources = searchResult.sources || [];
      const today = getTodayStr();
      const ctx = `\n\n[HASIL PENCARIAN WEB — ${today} — untuk: "${lastUserText}"]\n`
        + searchResult.text
        + `\n\nINSTRUKSI: Gunakan informasi di atas untuk menjawab. `
        + `Tanggal hari ini adalah ${today}. `
        + `Jawab berdasarkan fakta terbaru yang ada. `
        + `Jangan sebut bahwa kamu melakukan pencarian.`;
      messages = messages.map(m =>
        m.role === 'system' ? { ...m, content: m.content + ctx } : m
      );
    }
  }

  // ── Convert messages for Groq ──
  const groqMessages = messages.map(m => {
    if (Array.isArray(m.content)) {
      const parts = m.content.map(c => {
        if (c.type === 'text') return { type: 'text', text: c.text };
        if (c.type === 'image_url') return { type: 'image_url', image_url: { url: c.image_url.url } };
        return null;
      }).filter(Boolean);
      return { role: m.role, content: parts };
    }
    return { role: m.role, content: m.content };
  });

  // ── Effort: tambahkan instruksi ke system prompt ──
  if (effort.hint) {
    const sysIdx = groqMessages.findIndex(m => m.role === 'system');
    if (sysIdx >= 0) groqMessages[sysIdx] = { ...groqMessages[sysIdx], content: groqMessages[sysIdx].content + '\n\n' + effort.hint };
    else groqMessages.unshift({ role: 'system', content: effort.hint });
  }

  // ── Call Groq with auto key rotation ──
  try {
    let result = null;
    if (alias === 'code' && geminiAvailable()) {
      const g = await callGemini(groqMessages, userSlot, effort);
      if (g.ok) result = { status: 200, body: g.body, keyIdx: g.keyIdx, provider: 'gemini' };
    }
    if (!result) {
      const r = await callGroq(groqMessages, userSlot, resolvedModel, 0, effort);
      result = { ...r, provider: 'groq' };
    }

    if (result.status !== 200) {
      // Semua key kena rate limit
      if (result.body?.error === '__RATE_LIMIT__' && result.body?.keysExhausted) {
        return res.status(429).json({
          error: '__RATE_LIMIT__',
          resetTime: '2m',
          message: 'Semua API key sedang overload. Coba lagi dalam 2 menit.'
        });
      }
      return res.status(result.status).json(result.body);
    }

    return res.status(200).json({
      ...result.body,
      sources: searchSources,
      // Debug info (bisa dihapus di production)
      _provider: result.provider || 'groq',
      _keyUsed: result.keyIdx + 1,
      _totalKeys: GROQ_KEYS.length,
    });

  } catch (e) {
    console.error('[AlterAI] Unhandled error:', e);
    return res.status(500).json({ error: 'Gagal menghubungi AI: ' + e.message });
  }
}
