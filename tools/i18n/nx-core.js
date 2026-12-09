/* Nexus · langue (FR/EN) et thème (sombre/clair/système), partagés par toutes les pages.
   Chargé en tête de page (script bloquant, court) pour éviter tout flash. */
(function () {
  var LS = function (k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } };
  var cookie = function (k) { var m = document.cookie.match(new RegExp("(?:^|; )" + k + "=([^;]*)")); return m ? decodeURIComponent(m[1]) : null; };
  var setCookie = function (k, v) { document.cookie = k + "=" + encodeURIComponent(v) + "; Path=/; Max-Age=31536000; SameSite=Lax" + (location.protocol === "https:" ? "; Secure" : ""); };

  // ---------- Langue ----------
  function detectLang() {
    var q = new URLSearchParams(location.search).get("lang");
    if (q === "fr" || q === "en") return q;
    var s = LS("nx_lang") || cookie("nx_lang");
    if (s === "fr" || s === "en") return s;
    var list = navigator.languages || [navigator.language || "fr"];
    for (var i = 0; i < list.length; i++) {
      var l = String(list[i]).toLowerCase();
      if (l.indexOf("fr") === 0) return "fr";
      if (l.indexOf("en") === 0) return "en";
    }
    return "en";
  }
  var lang = detectLang();
  LS("nx_lang", lang); setCookie("nx_lang", lang);
  document.documentElement.lang = lang;

  // ---------- Thème ----------
  var mq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;
  var themePref = LS("nx_theme") || cookie("nx_theme") || "dark";
  if (["dark", "light", "system"].indexOf(themePref) < 0) themePref = "dark";
  function resolved() { return themePref === "system" ? (mq && mq.matches ? "light" : "dark") : themePref; }
  function applyTheme() {
    var t = resolved();
    document.documentElement.setAttribute("data-theme", t);
    document.documentElement.style.colorScheme = t;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", t === "light" ? "#f6f4f1" : "#0b0d0f");
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { themeSheets(resolved() === "light"); }, { once: true });
    else themeSheets(t === "light");
    listeners.forEach(function (f) { try { f(t); } catch (e) {} });
  }
  var listeners = [];
  if (mq && mq.addEventListener) mq.addEventListener("change", function () { if (themePref === "system") applyTheme(); });


  // ---------- Mode clair générique : les couleurs des feuilles de style et des canvas sont recalculées ----------
  // (la page d'accueil fournit son propre mode clair : <html data-nx-manual-theme>)
  var COLOR_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g;
  function parseColor(c) {
    var m;
    if (c[0] === "#") {
      var h = c.slice(1); if (h.length === 3 || h.length === 4) h = h.split("").map(function (x) { return x + x; }).join("");
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
    }
    m = c.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/);
    if (!m) return null;
    var a = m[4] === undefined ? 1 : (m[4].slice(-1) === "%" ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
    return [+m[1], +m[2], +m[3], a];
  }
  function rgb2hsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, h = 0, s = 0, d = mx - mn;
    if (d) { s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h /= 6; }
    return [h, s, l];
  }
  function hsl2rgb(h, s, l) {
    if (!s) return [l * 255, l * 255, l * 255];
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    var f = function (t) { if (t < 0) t += 1; if (t > 1) t -= 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
    return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
  }
  function lightColor(c, isText) {
    var p = parseColor(c); if (!p) return c;
    var hsl = rgb2hsl(p[0], p[1], p[2]), h = hsl[0], s = hsl[1], l = hsl[2], a = p[3];
    if (l < 0.03 && a < 1) return "rgba(20,24,30," + (Math.round(a * 0.3 * 1000) / 1000) + ")";   // ombres
    var L;
    if (s > 0.35 && l > 0.3 && l < 0.82) L = isText ? Math.min(l, 0.4) : l;                          // couleurs de marque et d'état
    else if (l < 0.25) L = 0.985 - l * 0.4;                                                           // fonds sombres → fonds clairs
    else L = 1 - l;                                                                                   // textes clairs, gris, voiles blancs
    var o = hsl2rgb(h, s, L);
    return "rgba(" + Math.round(o[0]) + "," + Math.round(o[1]) + "," + Math.round(o[2]) + "," + a + ")";
  }
  var mapValue = function (v, isText) { return v.replace(COLOR_RE, function (c) { return lightColor(c, isText); }); };
  var touched = [];
  function themeRules(rules) {
    for (var i = 0; i < rules.length; i++) {
      var r = rules[i];
      if (r.cssRules && !r.style) { themeRules(r.cssRules); continue; }
      if (!r.style) continue;
      for (var j = 0; j < r.style.length; j++) {
        var prop = r.style[j];
        if (prop.indexOf("mask") >= 0 || prop.indexOf("--") === 0 && /mask/.test(prop)) continue;
        var val = r.style.getPropertyValue(prop);
        if (!val || !COLOR_RE.test(val)) { COLOR_RE.lastIndex = 0; continue; }
        COLOR_RE.lastIndex = 0;
        var isText = prop === "color" || prop === "-webkit-text-fill-color" || prop === "caret-color" || /^--(text|amber-bright|muted|dim)/.test(prop);
        touched.push([r.style, prop, val, r.style.getPropertyPriority(prop)]);
        r.style.setProperty(prop, mapValue(val, isText), r.style.getPropertyPriority(prop));
      }
    }
  }
  function themeSheets(light) {
    if (document.documentElement.hasAttribute("data-nx-manual-theme")) return;
    if (!light) { touched.forEach(function (t) { t[0].setProperty(t[1], t[2], t[3]); }); touched = []; return; }
    if (touched.length) return;
    for (var i = 0; i < document.styleSheets.length; i++) { try { themeRules(document.styleSheets[i].cssRules); } catch (e) {} }
  }
  // Canvas : les couleurs passées au dessin sont converties en mode clair
  (function patchCanvas() {
    var C2D = window.CanvasRenderingContext2D; if (!C2D) return;
    ["fillStyle", "strokeStyle", "shadowColor"].forEach(function (prop) {
      var d = Object.getOwnPropertyDescriptor(C2D.prototype, prop); if (!d || !d.set) return;
      Object.defineProperty(C2D.prototype, prop, { configurable: true, get: d.get, set: function (v) {
        if (typeof v === "string" && resolved() === "light" && !document.documentElement.hasAttribute("data-nx-manual-theme") && !(this.canvas && this.canvas.hasAttribute("data-nx-themed"))) v = lightColor(v, false);
        d.set.call(this, v);
      } });
    });
    var G = window.CanvasGradient;
    if (G && G.prototype.addColorStop) { var add = G.prototype.addColorStop;
      G.prototype.addColorStop = function (o, c) { return add.call(this, o, resolved() === "light" && !document.documentElement.hasAttribute("data-nx-manual-theme") && typeof c === "string" ? lightColor(c, false) : c); }; }
  })();

  // ---------- Traduction ----------
  var DICT = window.NX_DICT || {}, EX = DICT.ex || {}, RX = (DICT.rx || []).map(function (r) { return [new RegExp(r[0], r[2] || ""), r[1]]; });
  function tr(s) {
    if (lang === "fr" || !s) return s;
    var lead = s.match(/^\s*/)[0], trail = s.match(/\s*$/)[0], core = s.trim();
    if (!core) return s;
    var norm = core.replace(/\s+/g, " ");
    if (Object.prototype.hasOwnProperty.call(EX, norm)) return lead + EX[norm] + trail;
    var out = norm, hit = false;
    for (var i = 0; i < RX.length; i++) { var n = out.replace(RX[i][0], RX[i][1]); if (n !== out) { out = n; hit = true; } }
    return hit ? lead + out + trail : s;
  }
  var ATTRS = ["placeholder", "aria-label", "title", "alt", "data-tip"];
  var SKIP = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, CODE: 1, PRE: 1, NOSCRIPT: 1 };
  function skip(el) {
    for (var e = el; e && e.nodeType === 1; e = e.parentNode) {
      if (SKIP[e.tagName] || e.isContentEditable || (e.hasAttribute && e.hasAttribute("data-no-tr"))) return true;
    }
    return false;
  }
  function trNode(n) {
    if (n.nodeType === 3) {
      if (!n.parentNode || skip(n.parentNode)) return;
      var v = tr(n.data); if (v !== n.data) n.data = v;
    } else if (n.nodeType === 1) {
      if (skip(n)) { trNodeShallow(n); if (n.querySelectorAll) { var fs = n.querySelectorAll("textarea,input"); for (var k = 0; k < fs.length; k++) trNodeShallow(fs[k]); } return; }
      for (var i = 0; i < ATTRS.length; i++) {
        var a = n.getAttribute(ATTRS[i]); if (a) { var t = tr(a); if (t !== a) n.setAttribute(ATTRS[i], t); }
      }
      if (n.tagName === "INPUT" && (n.type === "button" || n.type === "submit") && n.value) { var w = tr(n.value); if (w !== n.value) n.value = w; }
      var walker = document.createTreeWalker(n, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, null);
      var c; while ((c = walker.nextNode())) { if (c !== n) trNodeShallow(c); }
    }
  }
  function skipAttr(el) { return el.hasAttribute("data-no-tr") || (el.closest && el.closest("[data-no-tr]")); }
  function trNodeShallow(c) {
    if (c.nodeType === 3) { if (c.parentNode && !skip(c.parentNode)) { var v = tr(c.data); if (v !== c.data) c.data = v; } }
    else if (!skipAttr(c)) {
      for (var i = 0; i < ATTRS.length; i++) { var a = c.getAttribute(ATTRS[i]); if (a) { var t = tr(a); if (t !== a) c.setAttribute(ATTRS[i], t); } }
    }
  }
  function startTranslation() {
    if (lang === "fr") return;
    document.title = tr(document.title);
    var m = document.querySelector('meta[name="description"]'); if (m) m.content = tr(m.content);
    trNode(document.body);
    new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var mu = muts[i];
        if (mu.type === "characterData") { var n = mu.target; if (n.parentNode && !skip(n.parentNode)) { var v = tr(n.data); if (v !== n.data) n.data = v; } }
        else if (mu.type === "attributes") { trNodeShallow(mu.target); }
        else for (var j = 0; j < mu.addedNodes.length; j++) trNode(mu.addedNodes[j]);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }

  window.NX = {
    lang: lang,
    t: tr,
    setLang: function (l) { if (l !== "fr" && l !== "en") return; LS("nx_lang", l); setCookie("nx_lang", l); location.reload(); },
    get themePref() { return themePref; },
    theme: function () { return resolved(); },
    isLight: function () { return resolved() === "light"; },
    setTheme: function (p) { themePref = p; LS("nx_theme", p); setCookie("nx_theme", p); applyTheme(); },
    onTheme: function (f) { listeners.push(f); },
    // Petites préférences communes : ⋯ libellés utilisés par les menus
    labels: function () {
      return lang === "en"
        ? { language: "Language", theme: "Theme", dark: "Dark", light: "Light", system: "System" }
        : { language: "Langue", theme: "Thème", dark: "Sombre", light: "Clair", system: "Système" };
    }
  };
  applyTheme();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startTranslation); else startTranslation();
  // Les autres fenêtres (carte dans le chat) suivent les changements
  window.addEventListener("storage", function (e) {
    if (e.key === "nx_theme" && e.newValue) { themePref = e.newValue; applyTheme(); }
    if (e.key === "nx_lang" && e.newValue && e.newValue !== lang) location.reload();
  });
})();
