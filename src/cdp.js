// Client CDP minimal pour Cloudflare Browser Run (liaison env.BROWSER), sans dépendance :
// une session de navigateur, un onglet, et les quelques gestes dont l'agent a besoin.

const FAKE = "http://fake.host";
const sleep = ms => new Promise(r => setTimeout(r, ms));

export class Cdp {
  constructor(ws, sessionId) {
    this.ws = ws; this.browserSession = sessionId; this.id = 0; this.pending = new Map(); this.listeners = new Set(); this.closed = false;
    ws.addEventListener("message", ev => {
      let m;
      try { m = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data)); } catch (_) { return; }
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? p.reject(new Error(m.error.message || "CDP")) : p.resolve(m.result || {});
      } else if (m.method) this.listeners.forEach(l => l(m));
    });
    ws.addEventListener("close", () => { this.closed = true; this.pending.forEach(p => p.reject(new Error("Navigateur fermé"))); this.pending.clear(); });
  }

  static async open(binding, keepAliveMs = 120_000) {
    const res = await binding.fetch(`${FAKE}/v1/devtools/browser?keep_alive=${keepAliveMs}`, { method: "POST" });
    const text = await res.text();
    if (res.status !== 200) throw new Error(`Navigateur indisponible (${res.status}) ${text.slice(0, 200)}`);
    const { sessionId } = JSON.parse(text);
    const up = await binding.fetch(`${FAKE}/v1/devtools/browser/${sessionId}`, { headers: { Upgrade: "websocket" } });
    if (!up.webSocket) throw new Error(`Connexion au navigateur impossible (${up.status})`);
    up.webSocket.accept();
    return new Cdp(up.webSocket, sessionId);
  }

  send(method, params = {}, sessionId = this.page, timeout = 30_000) {
    if (this.closed) return Promise.reject(new Error("Navigateur fermé"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`Délai dépassé : ${method}`)); }, timeout);
      this.pending.set(id, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  waitEvent(pred, timeout) {
    return new Promise(resolve => {
      const l = m => { if (pred(m)) { this.listeners.delete(l); clearTimeout(t); resolve(m); } };
      const t = setTimeout(() => { this.listeners.delete(l); resolve(null); }, timeout);
      this.listeners.add(l);
    });
  }

  // Ouvre un onglet 1280×800 et active les domaines utiles
  async newPage() {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" }, null);
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true }, null);
    this.page = sessionId;
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    // Les boîtes de dialogue (alert, confirm) sont fermées sans les accepter
    this.listeners.add(m => {
      if (m.method === "Page.javascriptDialogOpening" && m.sessionId === this.page)
        this.send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    });
  }

  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description || "Erreur de script").slice(0, 200));
    return r.result ? r.result.value : undefined;
  }

  // Attend la fin d'un chargement s'il y en a un, puis laisse la page se poser
  async settle(maxMs = 12_000) {
    const t0 = Date.now();
    for (;;) {
      const st = await this.eval("document.readyState").catch(() => "loading");
      if (st === "complete" || Date.now() - t0 > maxMs) break;
      await sleep(250);
    }
    await sleep(500);
  }

  async goto(url) {
    const nav = await this.send("Page.navigate", { url }, this.page, 30_000);
    if (nav.errorText) throw new Error(nav.errorText);
    await this.settle(15_000);
  }

  async clickAt(x, y) {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
      await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  }

  async pressEnter() {
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  }

  async insertText(text) { await this.send("Input.insertText", { text }); }

  async screenshot() {
    const r = await this.send("Page.captureScreenshot", { format: "jpeg", quality: 55, captureBeyondViewport: false });
    return r.data;
  }

  async close() {
    try { await this.send("Browser.close", {}, null, 5000); } catch (_) {}
    try { this.ws.close(); } catch (_) {}
  }
}

// Script injecté : décrit la page en texte et numérote les éléments utilisables (data-nx="e12")
export const SNAPSHOT_JS = `(() => {
  const MAX = 9000;
  const out = []; const refs = {}; let n = 0, len = 0;
  document.querySelectorAll("[data-nx]").forEach(e => e.removeAttribute("data-nx"));
  const vis = el => { const s = getComputedStyle(el); if (s.display === "none" || s.visibility === "hidden" || +s.opacity === 0) return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const clean = s => String(s || "").replace(/\\s+/g, " ").trim();
  const label = el => clean(el.getAttribute("aria-label") || (el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.innerText || el.value || el.getAttribute("name")).slice(0, 80);
  const push = line => { if (len > MAX) return false; out.push(line); len += line.length + 1; return true; };
  const isSearch = el => { if (el.type === "search" || el.getAttribute("role") === "searchbox") return true; if (el.closest("[role=search],form[role=search]")) return true; const k = (el.name + " " + el.id + " " + (el.getAttribute("placeholder") || "") + " " + (el.getAttribute("aria-label") || "")).toLowerCase(); return /(^|\\b)(q|s|query|search|recherche|rechercher|chercher|buscar|suche)(\\b|$)/.test(k) || /search|recherch|cherch/.test(k); };
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "TEMPLATE", "IFRAME", "HEAD"]);
  const above = el => scrollY > 0 && el.getBoundingClientRect().bottom < 0;
  const walk = el => {
    if (len > MAX || SKIP.has(el.tagName) || !vis(el)) return;
    if (above(el) && !el.querySelector("*:not(br)")) return;
    const tag = el.tagName, role = el.getAttribute("role");
    const ref = () => { const id = "e" + (++n); el.setAttribute("data-nx", id); return id; };
    if (above(el) && (/^H[1-6]$/.test(tag) || tag === "A" || tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA")) return;
    if (/^H[1-6]$/.test(tag)) { push("#".repeat(+tag[1]) + " " + clean(el.innerText).slice(0, 160)); return; }
    if (tag === "A" && el.href) { const id = ref(); refs[id] = { kind: "link", text: label(el), href: el.href }; push("[" + id + "] lien \\"" + label(el) + "\\" → " + el.getAttribute("href").slice(0, 120)); return; }
    if (tag === "BUTTON" || role === "button" || (tag === "INPUT" && /^(submit|button|reset)$/.test(el.type))) {
      const id = ref(); const f = el.form || el.closest("form");
      refs[id] = { kind: "button", text: label(el), submit: !!f && (tag !== "BUTTON" || (el.type || "submit") === "submit") && el.type !== "button", formSearch: !!f && (f.getAttribute("role") === "search" || [...f.querySelectorAll("input")].some(isSearch)), formPassword: !!f && !!f.querySelector("input[type=password]") };
      push("[" + id + "] bouton \\"" + label(el) + "\\""); return;
    }
    if (tag === "INPUT" && !/^(hidden)$/.test(el.type) || tag === "TEXTAREA") {
      const id = ref(); const t = tag === "TEXTAREA" ? "textarea" : (el.type || "text");
      refs[id] = { kind: "input", type: t, search: isSearch(el), password: t === "password", text: label(el) };
      push("[" + id + "] champ " + t + " \\"" + label(el) + "\\"" + (el.value && t !== "password" ? " = \\"" + clean(el.value).slice(0, 60) + "\\"" : "")); return;
    }
    if (tag === "SELECT") { const id = ref(); refs[id] = { kind: "select", text: label(el) }; push("[" + id + "] liste \\"" + label(el) + "\\" : " + [...el.options].slice(0, 12).map(o => clean(o.text)).join(" | ")); return; }
    const kids = [...el.childNodes];
    const own = kids.filter(c => c.nodeType === 3).map(c => clean(c.textContent)).join(" ").trim();
    if (own && own.length > 1 && !above(el)) push(own.slice(0, 300));
    kids.forEach(c => { if (c.nodeType === 1) walk(c); });
  };
  walk(document.body || document.documentElement);
  const end = scrollY + innerHeight >= document.documentElement.scrollHeight - 4;
  if (scrollY > 0) out.unshift("(début de page déjà lu plus haut : seul ce qui est à l'écran et en dessous est décrit)");
  if (len > MAX && !end) out.push("… (suite en dessous : fais défiler vers le bas pour la lire)");
  if (end) out.push("(fin de la page)");
  return { url: location.href, title: document.title, text: out.join("\\n"), refs, scrollY: Math.round(scrollY), height: document.documentElement.scrollHeight };
})()`;

// Position d'un élément numéroté, après l'avoir amené à l'écran
export const locateJs = ref => `(() => { const el = document.querySelector('[data-nx="${ref.replace(/[^a-z0-9]/gi, "")}"]'); if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`;
export const focusJs = ref => `(() => { const el = document.querySelector('[data-nx="${ref.replace(/[^a-z0-9]/gi, "")}"]'); if (!el) return false; el.scrollIntoView({ block: "center" }); el.focus(); if (el.select) el.select(); return true; })()`;
export const selectJs = (ref, value) => `(() => { const el = document.querySelector('[data-nx="${ref.replace(/[^a-z0-9]/gi, "")}"]'); if (!el) return false; const v = ${JSON.stringify(String(value))}; const o = [...el.options].find(o => o.value === v || o.text.trim() === v); if (!o) return false; el.value = o.value; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`;
