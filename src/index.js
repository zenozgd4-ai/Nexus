// Nexus — Worker Cloudflare
//   /          → interface chat (app.html)
//   /nexus     → carte des agents (page.html), ouverte par le bouton NEXUS du chat
//   /api/agents → proxy vers le Google Sheet (données de la carte v0)
// Les pages sont importées comme texte : plus besoin d'échapper
// les backticks ou les ${...} de leurs scripts.
import APP_HTML from "./app.html";
import MAP_HTML from "./page.html";
import { LOGO_WEBP, FAVICON_PNG, TOUCH_ICON_PNG } from "./assets.js";

const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const LOGO = bytes(LOGO_WEBP);
const FAVICON = bytes(FAVICON_PNG);
const TOUCH_ICON = bytes(TOUCH_ICON_PNG);

// Images du logo (nœud sans fond)
const ASSETS = {
  "/logo.webp": [LOGO, "image/webp"],
  "/favicon.png": [FAVICON, "image/png"],
  "/favicon.ico": [FAVICON, "image/png"],
  "/apple-touch-icon.png": [TOUCH_ICON, "image/png"]
};

const html = (body) =>
  new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/html;charset=UTF-8",
      "cache-control": "no-cache"
    }
  });

const DEFAULT_SHEET_ID = "18K-kzG22Df7V55aZMhpe_NUpPGWNghBDyR2i_u4Y3Nw";

const json = (body, status) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json;charset=UTF-8" }
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const sheetId = (env && env.SHEET_ID) || DEFAULT_SHEET_ID;

    // Proxy du Google Sheet (évite les contraintes CORS côté navigateur)
    if (url.pathname === "/api/agents") {
      try {
        const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=agents`;
        const resp = await fetch(csvUrl, {
          headers: { "User-Agent": "Nexus-Worker-Sync/1.0" },
          cf: { cacheTtl: 15 }
        });
        if (!resp.ok) return json({ error: "Sheet inaccessible" }, 502);

        const csvText = await resp.text();
        // Si le Sheet n'est pas public, Google renvoie une page HTML de connexion
        if (csvText.trim().startsWith("<")) {
          return json({ error: "Sheet non public ou onglet 'agents' introuvable" }, 502);
        }
        return new Response(csvText, {
          status: 200,
          headers: {
            "content-type": "text/csv;charset=UTF-8",
            "cache-control": "no-store"
          }
        });
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }

    const asset = ASSETS[url.pathname];
    if (asset) {
      return new Response(asset[0], {
        headers: { "content-type": asset[1], "cache-control": "public, max-age=86400" }
      });
    }

    if (url.pathname === "/nexus" || url.pathname === "/nexus/") return html(MAP_HTML);
    return html(APP_HTML);
  }
};
