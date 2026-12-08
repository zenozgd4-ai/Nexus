// Outils partagés du backend Nexus

export const now = () => Date.now();

export const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json;charset=UTF-8", "cache-control": "no-store", ...headers }
  });

export const error = (status, message, code) => json({ error: message, code: code || null }, status);

// Identifiants et jetons aléatoires (base64url)
export function randomToken(bytes = 32) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export const newId = () => crypto.randomUUID();

export async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, "0")).join("");
}

export function getCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export const SESSION_COOKIE = "nx_session";
export const SESSION_DAYS = 30;

export function sessionCookie(value, maxAgeSeconds) {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export const isEmail = s => typeof s === "string" && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);

// Lecture d'un corps JSON avec une taille maximale
export async function readJson(request, maxBytes = 64 * 1024) {
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, "Requête trop volumineuse");
  try { return text ? JSON.parse(text) : {}; } catch (_) { throw new HttpError(400, "JSON invalide"); }
}

export class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

// Les requêtes qui modifient des données doivent venir de la même origine (protection CSRF)
export function checkSameOrigin(request) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
  const origin = request.headers.get("origin");
  const host = new URL(request.url).host;
  if (origin && new URL(origin).host !== host) throw new HttpError(403, "Origine refusée");
  const ct = request.headers.get("content-type") || "";
  if (request.method !== "DELETE" && !ct.includes("application/json")) throw new HttpError(415, "JSON attendu");
}

export const clip = (s, n) => {
  s = String(s == null ? "" : s).trim();
  return s.length > n ? s.slice(0, n) : s;
};

// Nettoie une clé collée dans le tableau de bord (espaces, guillemets, "Bearer ")
export const cleanKey = k => String(k || "").trim().replace(/^Bearer\s+/i, "").replace(/^["']+|["']+$/g, "").trim();
