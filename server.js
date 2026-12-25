// Voltify web sunucusu. Node.js 18+; ek paket gerektirmez.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/* ---------- ayarlar ---------- */
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile))
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[2] !== "" && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
const env = (k, d = "") => process.env[k] || d;
const int = (k, d) => (/^\d+$/.test(env(k)) ? Number(env(k)) : d);

const PORT = int("PORT", 8080);
const HOST = env("HOST", "127.0.0.1");
const DATA = path.resolve(env("DATA_DIR", path.join(__dirname, "data")));
const KEY = env("ANTHROPIC_API_KEY");
const MODEL = env("AI_MODEL", "claude-sonnet-5-6");
const API = env("AI_BASE_URL", "https://api.anthropic.com");
const TRUST_PROXY = env("TRUST_PROXY") === "1";
const SECURE = env("INSECURE_COOKIE") !== "1";
const PRICE_SEARCH = env("PRICE_SEARCH", "1") !== "0";
const LIMITS = {
  all: int("AI_DAILY_LIMIT", 500),        // tüm yapay zekâ istekleri, günlük
  free: int("FREE_DAILY_LIMIT", 50),      // bunların ücretsiz kullanıcılara ayrılanı
  estimate: int("USER_DAILY_LIMIT", 20),  // abone başına günlük tahmin
  price: int("PRICE_DAILY_LIMIT", 10),    // abone başına günlük fiyat araması
  signup: int("SIGNUPS_PER_HOUR_PER_IP", 5),
};

const fail = (status, code) => Object.assign(new Error(code), { status, code });

/* ---------- saklama ---------- */
const USERS = path.join(DATA, "users");
fs.mkdirSync(USERS, { recursive: true, mode: 0o700 });
const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return fallback; throw e; }
};
const writeJson = (file, value) => {
  fs.writeFileSync(file + ".tmp", JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(file + ".tmp", file);
};
const userFile = id => path.join(USERS, id + ".json");
const readUser = id => (/^u_[0-9a-f]{32}$/.test(id) ? readJson(userFile(id), null) : null);
const writeUser = user => writeJson(userFile(user.id), user);
function updateUser(id, change) {
  const user = readUser(id);
  if (!user) throw fail(401, "signed_out");
  change(user);
  writeUser(user);
}

const ORDERS = path.join(DATA, "orders.json");
const GRANTS = path.join(DATA, "grants.json");
const USAGE = path.join(DATA, "usage.json");
const LEDGER = path.join(DATA, "payments.jsonl");
const orders = readJson(ORDERS, {});
const grants = readJson(GRANTS, {});
let usage = readJson(USAGE, { day: "", ai: 0, free: 0 });

const secretFile = path.join(DATA, "secret");
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
const SECRET = env("SESSION_SECRET") || fs.readFileSync(secretFile, "utf8").trim();

/* Komut istemi, fiyat listesi ve plan ücretleri uygulamayla aynı kaynaktan üretilir. */
const APP = JSON.parse(fs.readFileSync(path.join(__dirname, "app-data.json"), "utf8"));
const PLANS = { monthly: 1, yearly: 12, twoyear: 24 };
const has = (object, key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(object, key);
const price = (cur, plan) => (has(APP.price, cur) && has(APP.price[cur], plan) ? APP.price[cur][plan] : null);
const subscribed = id => has(grants, id) && has(PLANS, grants[id].plan) && grants[id].until > Date.now();

/* ---------- hesap ve oturum ---------- */
const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 96 * 1024 * 1024 };
const hashPassword = (password, salt) => new Promise((ok, no) =>
  crypto.scrypt(password, salt, 32, SCRYPT, (e, key) => (e ? no(e) : ok(key.toString("hex")))));
const sameText = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const cleanEmail = v => String(v || "").trim().toLowerCase();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const uidFor = email => "u_" + crypto.createHash("sha256").update(email).digest("hex").slice(0, 32);
async function newUser(email, password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return {
    id: uidFor(email), email, salt, hash: await hashPassword(password, salt),
    ver: crypto.randomBytes(6).toString("hex"), created: Date.now(),
    state: null, estimates: {}, freeUsed: false, day: "", count: {},
  };
}

const OWNER_EMAIL = cleanEmail(env("OWNER_EMAIL"));
const OWNER_ID = OWNER_EMAIL ? uidFor(OWNER_EMAIL) : null;
const isOwner = user => !!user && user.id === OWNER_ID && user.owner === true;
async function ensureOwner() {
  if (!OWNER_EMAIL) return console.warn("OWNER_EMAIL tanımlı değil: ödeme onay paneli kimseye açılmaz.");
  const password = env("OWNER_PASSWORD");
  const old = readUser(OWNER_ID);
  if (!password && old && old.owner) return;
  if (!EMAIL.test(OWNER_EMAIL) || password.length < 12) throw new Error("OWNER_EMAIL geçerli, OWNER_PASSWORD en az 12 karakter olmalı.");
  if (old && old.owner && sameText(old.hash, await hashPassword(password, old.salt))) return;
  // Bu e-posta önceden başkasınca kaydedildiyse şifresi ve oturumları geçersiz olur.
  const fresh = await newUser(OWNER_EMAIL, password);
  writeUser({ ...(old || fresh), salt: fresh.salt, hash: fresh.hash, ver: fresh.ver, owner: true });
}

const COOKIE = SECURE ? "__Host-voltify" : "voltify";
const DAYS = 30;
const sign = text => crypto.createHmac("sha256", SECRET).update(text).digest("base64url");
const cookie = (value, age) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${SECURE ? "; Secure" : ""}`;
function cookieFor(user) {
  const body = `${user.id}.${Date.now() + DAYS * 86400000}.${user.ver}`;
  return cookie(`${body}.${sign(body)}`, DAYS * 86400);
}
function sessionUser(req) {
  const raw = (req.headers.cookie || "").split(/;\s*/).find(c => c.startsWith(COOKIE + "="));
  if (!raw) return null;
  const [id, expires, ver, mac] = raw.slice(COOKIE.length + 1).split(".");
  if (!mac || !sameText(mac, sign(`${id}.${expires}.${ver}`)) || !(Number(expires) > Date.now())) return null;
  const user = readUser(id);
  return user && user.ver === ver ? user : null;
}

/* ---------- hız sınırı ---------- */
const hits = new Map();
function throttle(key, max, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (list.length >= max) throw fail(429, "rate");
  list.push(now);
  hits.set(key, list);
}
setInterval(() => {
  const now = Date.now();
  for (const [key, list] of hits) if (!list.some(t => now - t < 3600000)) hits.delete(key);
}, 600000).unref();
// Aynı makinedeki Caddy/nginx'ten gelen bağlantıda gerçek adres X-Forwarded-For başlığındadır.
const LOCAL = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
const clientIp = req => {
  const behindProxy = TRUST_PROXY || LOCAL.includes(req.socket.remoteAddress);
  return (behindProxy && String(req.headers["x-forwarded-for"] || "").split(",").pop().trim()) || req.socket.remoteAddress;
};

const today = () => new Date().toISOString().slice(0, 10);
function spend(id, kind, paid) {
  if (usage.day !== today()) usage = { day: today(), ai: 0, free: 0 };
  if (usage.ai >= LIMITS.all || (!paid && usage.free >= LIMITS.free)) throw fail(429, "rate_limited");
  updateUser(id, user => {
    if (user.day !== usage.day) { user.day = usage.day; user.count = {}; }
    const max = kind === "price" ? (paid ? LIMITS.price : 2) : (paid ? LIMITS.estimate : 5);
    if ((user.count[kind] || 0) >= max) throw fail(429, "rate_limited");
    user.count[kind] = (user.count[kind] || 0) + 1;
  });
  usage.ai++;
  if (!paid) usage.free++;
  writeJson(USAGE, usage);
}

/* ---------- yapay zekâ ---------- */
async function askClaude(request) {
  const messages = request.messages.slice();
  const content = [];
  for (let turn = 0; turn < 4; turn++) {
    let res, data;
    try {
      res = await fetch(API + "/v1/messages", {
        method: "POST",
        headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, max_tokens: 8000, ...request, messages }),
        signal: AbortSignal.timeout(150000),
      });
      data = await res.json();
    } catch (e) { console.error("Yapay zekâ bağlantı hatası:", e.name); throw fail(502, "upstream"); }
    if (!res.ok) {
      console.error("Yapay zekâ hatası:", res.status, data && data.error && data.error.type, data && data.error && data.error.message);
      if (res.status === 429 || res.status === 529) throw fail(429, "rate_limited");
      throw Object.assign(fail(502, "upstream"), { upstream: res.status });
    }
    content.push(...data.content);
    if (data.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: data.content });
  }
  return content;
}
const textOf = content => content.filter(c => c.type === "text").map(c => c.text).join("");
function parseJson(text) {
  try {
    const value = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    if (value && typeof value === "object") return value;
  } catch (e) {}
  throw fail(502, "upstream");
}

/* Komut istemini sunucu kurar; istemci yalnızca iş bilgisini gönderir. */
const busy = new Set();
async function oneAtATime(id, run) {
  if (busy.has(id)) throw fail(429, "rate_limited");
  busy.add(id);
  try { return await run(); } finally { busy.delete(id); }
}
const EXTRAS = ["Place", "Installation", "Line length in metres", "Electrical supply"];

async function estimate(user, body) {
  if (!KEY) throw fail(503, "ai_off");
  const lang = body.lang === "en" ? "en" : "tr";
  const desc = String(body.desc || "").trim().slice(0, 1000);
  const extras = (Array.isArray(body.extras) ? body.extras : []).slice(0, EXTRAS.length).map((v, i) => {
    const value = String(v || "").trim().slice(0, 40);
    return value ? "\n" + EXTRAS[i] + ": " + JSON.stringify(value) : "";
  }).join("");
  let image = null;
  if (body.image) {
    const { type, data } = body.image;
    if (!["image/jpeg", "image/png", "image/webp"].includes(type) || typeof data !== "string" || data.length > 5000000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
      throw fail(400, "image_rejected");
    image = { type: "image", source: { type: "base64", media_type: type, data } };
  }
  if (!desc && !image) throw fail(400, "bad_request");
  const paid = subscribed(user.id);
  if (!paid && user.freeUsed) throw fail(402, "paywall");

  return oneAtATime(user.id, async () => {
    if (!paid && readUser(user.id)?.freeUsed) throw fail(402, "paywall");
    spend(user.id, "estimate", paid);
    const text = APP.prompt.replace("{LANG}", lang === "tr" ? "Turkish" : "English").replace("{UNIT}", lang === "tr" ? "adet" : "units") +
      "\n\nPhoto attached: " + (image ? "yes" : "no") + "\nJob description: " + JSON.stringify(desc) + extras +
      "\nPrice list codes: " + APP.priceCodes + APP.codeRule;
    const content = await askClaude({ messages: [{ role: "user", content: [...(image ? [image] : []), { type: "text", text }] }] });
    const result = parseJson(textOf(content));
    if (!paid && result.status === "ok") updateUser(user.id, u => { u.freeUsed = true; });
    return { result };
  });
}

async function prices(user, body) {
  if (!KEY || !PRICE_SEARCH) throw fail(503, "ai_off");
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 15)
    .map(x => ({ i: Number(x && x.i) | 0, material: String((x && x.material) || "").slice(0, 80), unit: String((x && x.unit) || "").slice(0, 10) }))
    .filter(x => x.material);
  if (!items.length) throw fail(400, "bad_request");

  return oneAtATime(user.id, async () => {
    spend(user.id, "price", subscribed(user.id));
    const messages = [{ role: "user", content: APP.pricePrompt + JSON.stringify(items) + APP.priceRule }];
    const tool = { type: "web_search_20250305", name: "web_search", max_uses: 6, user_location: { type: "approximate", country: "TR", timezone: "Europe/Istanbul" } };
    let content;
    try { content = await askClaude({ messages, tools: [{ ...tool, allowed_domains: ["zeybekmarket.com"] }] }); }
    catch (e) { if (e.upstream !== 400) throw e; content = await askClaude({ messages, tools: [tool] }); }
    // Modelin serbest metni istemciye geçmez; yalnızca mağazanın fiyat alanları döner.
    const shop = url => /^https:\/\/(www\.)?zeybekmarket\.com\//.test(url || "");
    let found = [];
    try { found = parseJson(textOf(content)).prices; } catch (e) {}
    const rows = (Array.isArray(found) ? found : []).slice(0, 15).map(f => ({
      i: Number(f && f.i) | 0, product: clip(f && f.product, 100), price: Number(f && f.price) || 0,
      vatIncluded: !(f && f.vatIncluded === false), url: clip(f && f.url, 300),
    })).filter(f => f.price > 0 && shop(f.url));
    const sources = [];
    for (const block of content) {
      if (block.type === "web_search_tool_result" && Array.isArray(block.content))
        for (const r of block.content) sources.push({ url: r.url, title: r.title });
      if (block.type === "text") for (const c of block.citations || []) sources.push({ url: c.url, title: c.title });
    }
    return { text: JSON.stringify({ prices: rows }), sources: sources.filter(x => shop(x.url)).map(x => ({ url: x.url, title: clip(x.title, 200) })) };
  });
}

/* ---------- veritabanı: her isteğin yetkisi burada denetlenir ---------- */
const SEGMENT = /^(?!__)[A-Za-z0-9_-]{1,80}$/;
const isObject = v => !!v && typeof v === "object" && !Array.isArray(v);
const bytes = v => Buffer.byteLength(JSON.stringify(v));
const CUSTOMER = ["pending_payment", "awaiting_verification", "cancelled", "cancel_requested"];
const ANY_STATUS = [...CUSTOMER, "fulfilled", "rejected"];
const clip = (v, n) => String(v == null ? "" : v).slice(0, n);

function saveEstimate(uid, id, data) {
  if (bytes(data) > 100000) throw fail(413, "too_large");
  updateUser(uid, user => {
    if (!has(user.estimates, id) && Object.keys(user.estimates).length >= 40) throw fail(413, "too_large");
    user.estimates[id] = data;
  });
}

function saveOrder(user, id, data) {
  const old = has(orders, id) ? orders[id] : null;
  const ownerAction = isOwner(user) && old && old.code === data.code && (id !== user.id || data.status === "fulfilled" || data.status === "rejected");
  if (ownerAction) {
    if (!ANY_STATUS.includes(data.status)) throw fail(400, "bad_request");
    orders[id] = { ...old, status: data.status };
  } else if (id === user.id) {
    const known = data.status === "cancel_requested" ? has(PLANS, data.plan) && has(APP.price, data.cur) : price(data.cur, data.plan) !== null;
    if (typeof data.code !== "string" || !/^SIP-\d{8}-[A-Z0-9]{4}$/.test(data.code) || !known || !["eft", "link"].includes(data.method) || !CUSTOMER.includes(data.status))
      throw fail(400, "bad_request");
    orders[id] = {
      code: data.code, plan: data.plan, cur: data.cur, method: data.method, status: data.status,
      phone: clip(data.phone, 20), payer: clip(data.payer, 80), email: user.email,
      created: old && old.code === data.code ? old.created : Date.now(),
    };
  } else throw fail(403, "forbidden");
  writeJson(ORDERS, orders);
}

function saveGrant(id, data) {
  const target = readUser(id);
  if (!has(PLANS, data.plan) || !Number.isFinite(data.until) || typeof data.ref !== "string" || !target) throw fail(400, "bad_request");
  const old = has(grants, id) ? grants[id] : null;
  const ref = clip(data.ref, 30);
  grants[id] = { plan: data.plan, ref, until: data.until, paidAt: Date.now() };
  writeJson(GRANTS, grants);
  // Gün sonu hesap ekstresiyle eşleştirme için onaylanan ödemelerin dökümü.
  if ((!old || old.ref !== ref) && data.until > Date.now()) {
    const order = has(orders, id) && orders[id].code === ref ? orders[id] : null;
    fs.appendFileSync(LEDGER, JSON.stringify({
      onay: new Date().toISOString(), siparis: ref, eposta: target.email, plan: data.plan,
      tutar: order ? price(order.cur, order.plan) : null, para: order ? order.cur : null,
      gonderen: order ? order.payer : null, bitis: new Date(data.until).toISOString().slice(0, 10),
    }) + "\n", { mode: 0o600 });
  }
}

function database(user, method, where, query, body) {
  const s = String(where || "").split("/");
  if (!s.every(x => SEGMENT.test(x))) throw fail(403, "forbidden");
  const data = body.data;
  if ((method === "PUT" || method === "POST") && !isObject(data)) throw fail(400, "bad_request");

  if (s[0] === "data" && s[1] === "users" && s[2] === user.id) {
    if (s.length === 4 && s[3] === "app") {
      if (method === "GET") return { data: user.state };
      if (method === "PUT") {
        if (bytes(data) > 300000) throw fail(413, "too_large"); // logo en çok 60 KB
        updateUser(user.id, u => { u.state = data; });
        return {};
      }
      if (method === "DELETE") { updateUser(user.id, u => { u.state = null; }); return {}; }
    }
    if (s.length === 5 && s[4] === "estimates") {
      if (method === "GET") {
        const limit = Math.min(Number(query.get("limit")) || 60, 60);
        return { docs: Object.entries(user.estimates).map(([id, d]) => ({ id, data: d })).sort((a, b) => (b.data.created || 0) - (a.data.created || 0)).slice(0, limit) };
      }
      if (method === "POST") { const id = crypto.randomBytes(10).toString("hex"); saveEstimate(user.id, id, data); return { id }; }
    }
    if (s.length === 6 && s[4] === "estimates") {
      const id = s[5];
      if (method === "GET") return { data: has(user.estimates, id) ? user.estimates[id] : null };
      if (method === "PUT") { saveEstimate(user.id, id, data); return {}; }
      if (method === "DELETE") { updateUser(user.id, u => { delete u.estimates[id]; }); return {}; }
    }
  }

  if (s[0] === "requests" && s.length === 1 && method === "GET") {
    if (!isOwner(user)) throw fail(403, "forbidden");
    return { docs: Object.entries(orders).map(([id, d]) => ({ id, data: d })) };
  }
  if (s[0] === "requests" && s.length === 2) {
    const id = s[1];
    if (id !== user.id && !isOwner(user)) throw fail(403, "forbidden");
    if (method === "GET") return { data: has(orders, id) ? orders[id] : null };
    if (method === "PUT") { saveOrder(user, id, data); return {}; }
    if (method === "DELETE") { delete orders[id]; writeJson(ORDERS, orders); return {}; }
  }
  if (s[0] === "grants" && s.length === 2) {
    const id = s[1];
    if (method === "GET" && (id === user.id || isOwner(user))) return { data: has(grants, id) ? grants[id] : null };
    if (!isOwner(user)) throw fail(403, "forbidden"); // aboneliği yalnızca satıcı açar
    if (method === "PUT") { saveGrant(id, data); return {}; }
    if (method === "DELETE") { delete grants[id]; writeJson(GRANTS, grants); return {}; }
  }
  throw fail(403, "forbidden");
}

function deleteAccount(user) {
  if (isOwner(user)) throw fail(403, "owner_account");
  delete orders[user.id];
  delete grants[user.id];
  writeJson(ORDERS, orders);
  writeJson(GRANTS, grants);
  fs.unlinkSync(userFile(user.id)); // payments.jsonl muhasebe kaydı olarak kalır
}

/* ---------- HTTP ---------- */
const PAGE = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
const ADAPTER = fs.readFileSync(path.join(__dirname, "public", "adapter.js"), "utf8");
const HASHES = [...PAGE.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(m => "'sha256-" + crypto.createHash("sha256").update(m[1]).digest("base64") + "'").join(" ");
const HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self' " + HASHES +
    "; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; media-src blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(self), microphone=(), geolocation=()",
  ...(SECURE ? { "Strict-Transport-Security": "max-age=31536000" } : {}),
};
function send(res, status, body, extra = {}) {
  res.writeHead(status, { ...HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}
function readBody(req, limit) {
  return new Promise((ok, no) => {
    const parts = [];
    let size = 0;
    req.on("data", d => {
      size += d.length;
      if (size <= limit) parts.push(d);
      else if (size > limit * 3) req.destroy();
    });
    req.on("end", () => {
      if (size > limit) return no(fail(413, "too_large"));
      try {
        const value = parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) : {};
        if (!isObject(value)) throw new Error("not an object");
        ok(value);
      } catch (e) { no(fail(400, "bad_request")); }
    });
    req.on("error", () => no(fail(400, "bad_request")));
  });
}

// 0554..., 554... veya +90554... yazılabilir; wa.me ülke kodlu ister.
const waNumber = v => { const d = v.replace(/\D/g, ""); return /^0?5\d{9}$/.test(d) ? "90" + d.slice(-10) : d.replace(/^00/, ""); };
const filled = object => Object.fromEntries(Object.entries(object).filter(([, v]) => v));
const publicConfig = () => ({
  pay: filled({ whatsapp: waNumber(env("CONTACT_WHATSAPP")), email: env("CONTACT_EMAIL") }),
  seller: filled({
    address: env("SELLER_ADDRESS"), tax: env("SELLER_TAX"), phone: env("SELLER_PHONE"), email: env("SELLER_EMAIL"),
    kep: env("SELLER_KEP"), host: env("SELLER_HOST"), ai: env("SELLER_AI", "Anthropic PBC (Claude API, ABD)"),
  }),
  webSearch: !!KEY && PRICE_SEARCH,
  dailyLimit: LIMITS.estimate,
});
const who = user => user && { id: user.id, email: user.email, owner: isOwner(user) };

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  const route = req.method + " " + url.pathname;
  if (route === "GET /" || route === "GET /index.html") return send(res, 200, PAGE, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
  if (route === "GET /adapter.js") return send(res, 200, ADAPTER, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" });
  if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "not_found" });

  // Başka bir sitenin sizin oturumunuzla istek atmasını engeller.
  if (req.method !== "GET" && req.headers["x-voltify"] !== "1") throw fail(403, "forbidden");
  const ip = clientIp(req);
  throttle("ip:" + ip, 600, 60000);

  if (route === "GET /api/session") return send(res, 200, { ...publicConfig(), user: who(sessionUser(req)) });
  if (route === "POST /api/signup" || route === "POST /api/signin") {
    const body = await readBody(req, 2000);
    const email = cleanEmail(body.email);
    const password = typeof body.password === "string" ? body.password : "";
    if (!EMAIL.test(email) || email.length > 200 || !password || password.length > 200) throw fail(400, "wrong");
    let user;
    if (url.pathname === "/api/signup") {
      if (password.length < 8) throw fail(400, "bad_request");
      throttle("signup:" + ip, LIMITS.signup, 3600000);
      if (email === OWNER_EMAIL || readUser(uidFor(email))) throw fail(409, "exists");
      user = await newUser(email, password);
      if (readUser(user.id)) throw fail(409, "exists");
      writeUser(user);
    } else {
      throttle("signin:" + ip, 10, 600000);
      throttle("mail:" + email, 10, 600000);
      user = readUser(uidFor(email));
      const hash = await hashPassword(password, user ? user.salt : "no-such-user");
      if (!user || !sameText(hash, user.hash)) throw fail(400, "wrong");
    }
    return send(res, 200, { user: who(user) }, { "Set-Cookie": cookieFor(user) });
  }
  if (route === "POST /api/signout") return send(res, 200, {}, { "Set-Cookie": cookie("", 0) });

  const user = sessionUser(req);
  if (!user) throw fail(401, "signed_out");
  if (route === "DELETE /api/account") { deleteAccount(user); return send(res, 200, {}, { "Set-Cookie": cookie("", 0) }); }
  if (route === "POST /api/estimate") return send(res, 200, await estimate(user, await readBody(req, 6000000)));
  if (route === "POST /api/prices") return send(res, 200, await prices(user, await readBody(req, 20000)));
  if (url.pathname === "/api/db") {
    const body = req.method === "PUT" || req.method === "POST" ? await readBody(req, 2000000) : {};
    const fresh = readUser(user.id);
    if (!fresh) throw fail(401, "signed_out");
    return send(res, 200, database(fresh, req.method, url.searchParams.get("path"), url.searchParams, body));
  }
  throw fail(404, "not_found");
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    if (!e.status) console.error(new Date().toISOString(), req.method, req.url.split("?")[0], e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.code : "server" });
  });
});

async function main() {
  if (process.argv[2] === "reset-password") {
    const user = readUser(uidFor(cleanEmail(process.argv[3])));
    if (!user) { console.error("Bu e-postayla hesap yok."); process.exit(1); }
    const password = crypto.randomBytes(9).toString("base64url");
    const fresh = await newUser(user.email, password);
    writeUser({ ...user, salt: fresh.salt, hash: fresh.hash, ver: fresh.ver });
    console.log("Yeni şifre:", password);
    return;
  }
  await ensureOwner();
  server.listen(PORT, HOST, () => console.log(`Voltify http://${HOST}:${PORT} adresinde çalışıyor`));
  if (!KEY) console.warn("ANTHROPIC_API_KEY tanımlı değil: tahmin ve fiyat araması çalışmaz.");
}
main().catch(e => { console.error(e.message); process.exit(1); });
