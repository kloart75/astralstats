// Serveur du site AstralRealms : garde la clé côté serveur, met en cache et sert le front.
// Lancer : ASTRAL_API_KEY=ar_live_... node server.mjs
import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Charge le fichier .env (clé API) s'il existe, sans dépendance
try {
  const env = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), ".env"), "utf8");
  for (const line of env.split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith("#") && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}

const API = "https://api.astralrealms.fr";
const KEY = process.env.ASTRAL_API_KEY;
const UA = process.env.ASTRAL_USER_AGENT ?? "AstralSite/1.0 (+https://exemple.fr; contact@exemple.fr)";
const PORT = Number(process.env.PORT ?? 3000);
const IP_LIMIT_PER_MIN = Number(process.env.IP_LIMIT_PER_MIN ?? 120);
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");

if (!KEY) {
  console.error("Définissez ASTRAL_API_KEY (clé avec les scopes network, players, auctionhouse, leaderboards, towns).");
  process.exit(1);
}

// ------------------------------------------------------------ client API + cache
const cache = new Map(); // chemin -> { status, body, etag, expiresAt }
const inflight = new Map();
let blockedUntil = 0;
let lastRate = null;

const json = (status, obj) => ({ status, body: JSON.stringify(obj) });

async function upstream(p) {
  const now = Date.now();
  const entry = cache.get(p);
  if (entry && now < entry.expiresAt) return entry;
  if (now < blockedUntil) {
    return entry ?? json(429, { error: "rate_limited", retryAfter: Math.ceil((blockedUntil - now) / 1000) });
  }
  if (inflight.has(p)) return inflight.get(p);

  const job = (async () => {
    try {
      const headers = { "API-Key": KEY, "User-Agent": UA, "Accept-Encoding": "gzip" };
      if (entry?.etag) headers["If-None-Match"] = entry.etag;
      const res = await fetch(API + p, { headers, signal: AbortSignal.timeout(20_000) });

      const rl = res.headers.get("RateLimit");
      if (rl) lastRate = { limit: rl, policy: res.headers.get("RateLimit-Policy"), at: Date.now() };
      const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("Cache-Control") ?? "")?.[1] ?? 0);

      if (res.status === 304 && entry) {
        entry.expiresAt = Date.now() + Math.max(maxAge, 1) * 1000;
        return entry;
      }
      const body = await res.text();
      if (res.status === 429) {
        blockedUntil = Date.now() + (Number(res.headers.get("Retry-After")) || 10) * 1000;
        if (entry) return entry;
      }
      const out = { status: res.status, body };
      if (res.ok) {
        out.etag = res.headers.get("ETag");
        out.expiresAt = Date.now() + Math.max(maxAge, 1) * 1000;
        if (cache.size > 800) cache.delete(cache.keys().next().value);
        cache.set(p, out);
      }
      return out;
    } catch {
      return entry ?? json(503, { error: "unavailable" });
    } finally {
      inflight.delete(p);
    }
  })();
  inflight.set(p, job);
  return job;
}

// ------------------------------------------------------------ endpoints "site"
let lowestMemo = { id: null, data: null };

async function lowest() {
  const m = await upstream("/v1/auctionhouse/listings");
  if (m.status !== 200) return m;
  const manifest = JSON.parse(m.body);
  const d = await upstream(manifest.dump);
  if (d.status !== 200) return d;
  const dump = JSON.parse(d.body);
  if (lowestMemo.id !== dump.snapshotId) {
    const map = new Map();
    for (const l of dump.items) {
      const cur = map.get(l.itemKey);
      if (!cur) {
        map.set(l.itemKey, {
          itemKey: l.itemKey,
          itemName: l.itemName ?? l.itemKey,
          unitPrice: l.unitPrice,
          listings: 1,
          totalAmount: l.amount,
        });
      } else {
        cur.listings++;
        cur.totalAmount += l.amount;
        if (l.unitPrice < cur.unitPrice) cur.unitPrice = l.unitPrice;
      }
    }
    lowestMemo = {
      id: dump.snapshotId,
      data: {
        snapshotId: dump.snapshotId,
        generatedAt: dump.generatedAt,
        totalListings: dump.totalItems,
        items: [...map.values()].sort((a, b) => a.itemName.localeCompare(b.itemName, "fr")),
      },
    };
  }
  return json(200, lowestMemo.data);
}

async function townsDump() {
  const m = await upstream("/v1/towns");
  if (m.status !== 200) return m;
  return upstream(JSON.parse(m.body).dump);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const names = new Map(); // uuid -> { name, until }
const NAME_TTL = 10 * 60_000;

async function resolveNames(uuids) {
  const list = [...new Set(uuids.map((u) => u.toLowerCase()))].filter((u) => UUID_RE.test(u)).slice(0, 100);
  const now = Date.now();
  const unknown = list.filter((u) => !(names.get(u)?.until > now));
  if (unknown.length) {
    const r = await upstream(`/v1/astralcore/players?uuids=${unknown.sort().join(",")}`);
    if (r.status !== 200) return r.status === 429 ? r : json(200, { names: {} });
    const data = JSON.parse(r.body);
    for (const p of data.items ?? []) names.set(p.uuid.toLowerCase(), { name: p.name, until: now + NAME_TTL });
    for (const u of unknown) if (!names.get(u)?.until || names.get(u).until <= now) names.set(u, { name: null, until: now + NAME_TTL });
  }
  const out = {};
  for (const u of list) if (names.get(u)?.name) out[u] = names.get(u).name;
  return json(200, { names: out });
}

// ------------------------------------------------------------ limitation par IP
const hits = new Map();
function ipAllowed(ip) {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now > h.reset) {
    hits.set(ip, { count: 1, reset: now + 60_000 });
    return true;
  }
  return ++h.count <= IP_LIMIT_PER_MIN;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, h] of hits) if (now > h.reset) hits.delete(ip);
}, 60_000).unref();

// ------------------------------------------------------------ explorateur : limites
const EXPLORER_PER_HOUR = Number(process.env.EXPLORER_PER_HOUR ?? 20); // par visiteur
const EXPLORER_PER_DAY = Number(process.env.EXPLORER_PER_DAY ?? 3000); // global, tous visiteurs
const explorerIp = new Map(); // ip -> { count, reset }
let explorerDay = { key: "", count: 0 };

function explorerCheck(ip) {
  const now = Date.now();
  const dayKey = new Date(now).toISOString().slice(0, 10); // jour UTC, comme le quota de l'API
  if (explorerDay.key !== dayKey) explorerDay = { key: dayKey, count: 0 };
  if (explorerDay.count >= EXPLORER_PER_DAY) {
    return { ok: false, reason: "explorer_daily_limit", retryAfter: Math.ceil((Date.parse(dayKey) + 86_400_000 - now) / 1000) };
  }
  let h = explorerIp.get(ip);
  if (!h || now > h.reset) {
    h = { count: 0, reset: now + 3_600_000 };
    explorerIp.set(ip, h);
  }
  if (h.count >= EXPLORER_PER_HOUR) {
    return { ok: false, reason: "explorer_hourly_limit", retryAfter: Math.ceil((h.reset - now) / 1000) };
  }
  h.count++;
  explorerDay.count++;
  return { ok: true, remaining: EXPLORER_PER_HOUR - h.count, reset: Math.ceil((h.reset - now) / 1000) };
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, h] of explorerIp) if (now > h.reset) explorerIp.delete(ip);
}, 60_000).unref();

// ------------------------------------------------------------ plafond global du site
const SITE_PER_DAY = Number(process.env.SITE_PER_DAY ?? 4000); // tous visiteurs confondus
let siteDay = { key: "", count: 0 };
function siteRoll() {
  const key = new Date().toISOString().slice(0, 10); // jour UTC
  if (siteDay.key !== key) siteDay = { key, count: 0 };
}
/** 0 si le site peut encore répondre, sinon le nombre de secondes jusqu'à minuit UTC. */
function siteFull() {
  siteRoll();
  return siteDay.count >= SITE_PER_DAY ? Math.ceil((Date.parse(siteDay.key) + 86_400_000 - Date.now()) / 1000) : 0;
}
const siteUsage = () => (siteRoll(), { used: siteDay.count, limit: SITE_PER_DAY });
const hit = () => { siteDay.count++; };

// Seuls ces chemins sont accessibles via /api (utilisés par les pages du site).
// Tout le reste passe par /explore, donc par les limites ci-dessus.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SITE_PATHS = [
  /^\/astralcore\/network$/,
  /^\/astralcore\/players\/by-name\/[^/]+$/,
  new RegExp(`^/astralcore/players/${UUID}(/textures)?$`, "i"),
  /^\/auctionhouse\/(sales|prices|categories)$/,
  /^\/auctionhouse\/prices\/[^/]+\/history$/,
  new RegExp(`^/auctionhouse/players/${UUID}/listings$`, "i"),
  /^\/leaderboards$/,
  /^\/leaderboards\/[^/]+$/,
  new RegExp(`^/leaderboards/players/${UUID}$`, "i"),
  new RegExp(`^/towns/players/${UUID}$`, "i"),
  /^\/towns\/empires$/,
  /^\/towns\/empires\/[^/]+$/,
  /^\/towns\/[^/]+$/,
];

// ------------------------------------------------------------ HTTP
const SAFE_PATH = /^\/(astralcore|auctionhouse|leaderboards|towns)(\/[A-Za-z0-9_.:%\-]+)*$/;

function send(res, out, extra = {}) {
  res.writeHead(out.status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": out.status === 200 ? "public, max-age=5" : "no-store",
    ...extra,
  });
  res.end(out.body);
}

http
  .createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const ip = (process.env.TRUST_PROXY ? req.headers["x-forwarded-for"]?.split(",")[0].trim() : null) ?? req.socket.remoteAddress;

      if (req.method !== "GET") return send(res, json(405, { error: "method_not_allowed" }));

      if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/site/") || url.pathname.startsWith("/explore/")) {
        if (!ipAllowed(ip)) return send(res, json(429, { error: "rate_limited", retryAfter: 60 }), { "Retry-After": "60" });

        if (url.pathname === "/site/quota") return send(res, json(200, { ...(lastRate ?? {}), site: siteUsage() }));

        // Plafond global : SITE_PER_DAY requêtes par jour pour tous les visiteurs
        const full = siteFull();
        if (full) return send(res, json(429, { error: "site_daily_limit", retryAfter: full }), { "Retry-After": String(full) });

        if (url.pathname === "/site/lowest") { hit(); return send(res, await lowest()); }
        if (url.pathname === "/site/towns") { hit(); return send(res, await townsDump()); }
        if (url.pathname === "/site/names") {
          hit();
          return send(res, await resolveNames((url.searchParams.get("uuids") ?? "").split(",").filter(Boolean)));
        }
        if (url.pathname.startsWith("/explore/")) {
          const p = url.pathname.slice(8);
          if (!SAFE_PATH.test(p) || /\/(dump|snapshots)(\/|$)/.test(p)) return send(res, json(404, { error: "not_found" }));
          const c = explorerCheck(ip);
          if (!c.ok) {
            return send(res, json(429, { error: c.reason, retryAfter: c.retryAfter }), { "Retry-After": String(c.retryAfter) });
          }
          hit();
          const out = await upstream("/v1" + p + url.search);
          return send(res, out, {
            "Cache-Control": "no-store",
            "X-Explorer-Remaining": String(c.remaining),
            "X-Explorer-Reset": String(c.reset),
          });
        }
        if (url.pathname.startsWith("/api/")) {
          const p = url.pathname.slice(4);
          if (!SITE_PATHS.some((r) => r.test(p)) || /\/(dump|snapshots)(\/|$)/.test(p)) return send(res, json(404, { error: "not_found" }));
          hit();
          return send(res, await upstream("/v1" + p + url.search));
        }
        return send(res, json(404, { error: "not_found" }));
      }

      if (url.pathname === "/" || url.pathname === "/index.html") {
        const html = await readFile(path.join(PUBLIC_DIR, "index.html"));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(html);
      }
      res.writeHead(404).end();
    } catch (error) {
      console.error(error);
      send(res, json(500, { error: "internal_error" }));
    }
  })
  .listen(PORT, () => console.log(`Site AstralRealms sur http://localhost:${PORT}/`));
