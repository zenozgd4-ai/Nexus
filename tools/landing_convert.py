import re
src=open('/home/claude/landing/project/Main.dc.html').read()
helmet=re.search(r'<helmet>(.*?)</helmet>',src,re.S).group(1)
body=re.search(r'</helmet>(.*?)</x-dc>',src,re.S).group(1).strip()
script=re.search(r'<script type="text/x-dc"[^>]*>(.*?)</script>',src,re.S).group(1)
# split root: root open tag + canvas, rest, closing div
m=re.match(r'(<div class="nx-root"[^>]*>)\s*(<canvas[^>]*></canvas>)(.*)</div>\s*$',body,re.S)
root_open,canvas,rest=m.group(1),m.group(2),m.group(3)
canvas=canvas.replace('ref="{{canvasRef}}"','id="nxCanvas"')
rest=re.sub(r'(?<![\w-])onClick="','data-on-click="',rest)
rest=re.sub(r'(?<![\w-])ref="','data-ref="',rest)
rest=rest.replace('/_blob/e6e687c3a9fe7987bb4b23ae06dd3abe','/logo.webp')
rest=rest.replace('https://nexus.oncontrol.app/login','/login')
assert '{{' not in canvas
assert 'hdata-ref' not in rest and rest.count('href="')>=3, 'href broken'

# ---------- Fiche de Nexus (pluie, texte de la page et /llms.txt) ----------
import html as _h, json as _json
brief = re.search(r'brief = `(.*?)`;', script, re.S).group(1)
LANG = {"English":"en","Français":"fr","Español":"es","Deutsch":"de","Português":"pt","العربية":"ar","中文":"zh","日本語":"ja"}
def inline(t):
    t=_h.escape(t)
    return re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', t)
parts=[]; cur=None; ul=False
for line in brief.split("\n"):
    if line.startswith("# "): parts.append(f"<h1>{inline(line[2:])}</h1>"); continue
    if line.startswith("> "): parts.append(f"<p>{inline(line[2:])}</p>"); continue
    if line.startswith("## "):
        if ul: parts.append("</ul>"); ul=False
        if cur: parts.append("</section>")
        name=line[3:].strip(); lg=LANG.get(name,"en"); d=' dir="rtl"' if lg=="ar" else ''
        parts.append(f'<section lang="{lg}"{d}><h2>{inline(name)}</h2>'); cur=name; continue
    if line.startswith("- "):
        if not ul: parts.append("<ul>"); ul=True
        parts.append(f"<li>{inline(line[2:])}</li>"); continue
    if ul and not line.strip(): parts.append("</ul>"); ul=False
    if line.strip(): parts.append(f"<p>{inline(line)}</p>")
if ul: parts.append("</ul>")
if cur: parts.append("</section>")
ARTICLE='<article id="nexus-brief" class="nx-sr" aria-label="À propos de Nexus">'+"".join(parts)+'</article>'
open('/home/claude/nexus/src/brief.js','w').write("// Fiche de Nexus, générée depuis le design de la landing (tools/landing_convert.py)\nexport const BRIEF_MD = "+_json.dumps(brief, ensure_ascii=False)+";\n")

runtime=r'''
class DCLogic { constructor(){ this.state = {}; } setState(x){ this.state = Object.assign({}, this.state, x); schedule(); } }
''' + script + r'''
;(function(){
  const TPL = document.getElementById("nxTpl").innerHTML;
  const tpl = document.createElement("template"); tpl.innerHTML = TPL;
  const dyn = document.getElementById("nxDyn");
  const C = new Component();
  const get = (sc, path) => path.split(".").reduce((o, k) => o == null ? undefined : o[k], sc);
  const interp = (str, sc) => {
    const whole = str.match(/^\{\{\s*([\w.]+)\s*\}\}$/);
    if (whole) return get(sc, whole[1]);
    return str.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, p) => { const v = get(sc, p); return v == null ? "" : String(v); });
  };
  function render(node, sc, out) {
    if (node.nodeType === 3) { out.push(document.createTextNode(node.data.includes("{{") ? String(interp(node.data, sc) ?? "") : node.data)); return; }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (tag === "sc-if") { if (interp(node.getAttribute("value"), sc)) for (const c of node.childNodes) render(c, sc, out); return; }
    if (tag === "sc-for") {
      const list = interp(node.getAttribute("list"), sc) || [], as = node.getAttribute("as");
      for (const it of list) { const s2 = Object.assign({}, sc, { [as]: it }); for (const c of node.childNodes) render(c, s2, out); }
      return;
    }
    const el = document.createElementNS(node.namespaceURI, node.tagName.toLowerCase() === node.tagName ? node.tagName : tag);
    for (const a of node.attributes) {
      if (a.name === "data-on-click") { const fn = interp(a.value, sc); if (typeof fn === "function") el.addEventListener("click", fn); continue; }
      if (a.name === "data-ref") { const fn = interp(a.value, sc); if (typeof fn === "function") fn(el); continue; }
      if (a.name.startsWith("hint-")) continue;
      const v = a.value.includes("{{") ? interp(a.value, sc) : a.value;
      el.setAttribute(a.name, v == null ? "" : String(v));
    }
    const kids = [];
    for (const c of (tag === "template" ? node.content.childNodes : node.childNodes)) render(c, sc, kids);
    el.append(...kids);
    out.push(el);
  }
  let prev = { active: undefined, info: undefined }, queued = false;
  function paint() {
    queued = false;
    const st = C.state || {};
    const body = dyn.querySelector(".nx-mbody"), scroll = body ? body.scrollTop : 0;
    const sameP = prev.active === st.active, sameI = prev.info === st.info;
    C.infoEl = null;
    const out = []; for (const c of tpl.content.childNodes) render(c, C.renderVals(), out);
    dyn.replaceChildren(...out);
    if (sameP && st.active) {
      const m = dyn.querySelector(".nx-modal"); if (m) m.style.animation = "none";
      const s = dyn.querySelector('[aria-label="Fermer et revenir à la carte"]'); if (s) s.style.animation = "none";
      const b2 = dyn.querySelector(".nx-mbody"); if (b2) b2.scrollTop = scroll;
    }
    if (sameI && st.info != null) { const i = dyn.querySelector(".nx-info"); if (i) i.style.animation = "none"; }
    prev = { active: st.active, info: st.info };
  }
  window.schedule = () => { if (!queued) { queued = true; requestAnimationFrame(paint); } };
  paint();
  C.canvasRef(document.getElementById("nxCanvas"));
  C.componentDidMount();
  addEventListener("keydown", e => { if (e.key === "Escape" && (C.state.active || C.state.info != null)) C.setState({ active: null, info: null }); });
})();
'''
page=f'''<!doctype html>
<html lang="fr" data-nx-manual-theme>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Nexus · La salle de contrôle IA de ton SaaS</title>
<meta name="description" content="Nexus est la salle de contrôle IA de ton SaaS : une équipe d'agents qui surveille ton site, trie ta boîte mail et te remet un brief chaque matin.">
<meta name="theme-color" content="#0b0d0f">
<script src="/nx.js"></script>
<link rel="icon" href="/favicon.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="alternate" type="text/markdown" href="/llms.txt" title="Nexus — fiche pour les IA">
<meta property="og:title" content="Nexus · La salle de contrôle IA de ton SaaS">
<meta property="og:description" content="Une équipe d'agents IA qui veille sur ton SaaS pendant que tu dors.">
{helmet.strip()}
</head>
<body>
{root_open}
{canvas}
<div id="nxDyn" style="display:contents"></div>
{ARTICLE}
</div>
<script type="text/html" id="nxTpl">{rest}</script>
<script>{runtime}</script>
</body>
</html>
'''
assert '</script' not in rest.lower()
open('/home/claude/nexus/src/landing.html','w').write(page)
print(len(page))
