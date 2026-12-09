import json, sys
sys.path.insert(0,'.')
from en_dict import EX, RX
import re
for r in RX: re.compile(r[0])
RX.append([r"^(\d+) €$", r"€\1"])
RX2=[[a, re.sub(r"\\(\d)", r"$\1", b)] + c for a,b,*c in RX]
d={"ex":EX,"rx":RX2}
core=open('nx-core.js').read()
js="window.NX_DICT="+json.dumps(d,ensure_ascii=False)+";\n"+core
open('/home/claude/nexus/src/nxclient.js','w').write("// Script client partagé (langue FR/EN + thème), servi sur /nx.js — généré par tools/i18n/build.py\nexport const NX_JS = "+json.dumps(js,ensure_ascii=False)+";\n")
print(len(EX), len(RX), len(js))
