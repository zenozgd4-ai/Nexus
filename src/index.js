// Nexus — Worker Cloudflare du dashboard (v0)
// Sert la page de la carte des agents et un proxy /api/agents vers le Google Sheet.
// La page vit dans page.html (importée comme texte) : plus besoin d'échapper
// les backticks ou les ${...} du script de la page.
import HTML from "./page.html";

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

    return new Response(HTML, {
      status: 200,
      headers: {
        "content-type": "text/html;charset=UTF-8",
        "cache-control": "no-cache"
      }
    });
  }
};
