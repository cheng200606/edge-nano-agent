import re, html, pathlib

BASE = pathlib.Path(r"C:\教改论文\da_analysis\开发指南")
FILES = [
    ("README.md", "总览与路线图"),
    ("00-实验单元手册.md", "00 实验单元手册"),
    ("01-从零搭骨架.md", "01 工程骨架"),
    ("02-契约层.md", "02 契约层"),
    ("03-持久化层.md", "03 持久化层"),
    ("04-设备接入层.md", "04 设备接入层"),
    ("05-Agent运行时.md", "05 Agent 运行时"),
    ("06-工具系统.md", "06 工具系统"),
    ("07-通道与API.md", "07 通道与 API"),
    ("08-工作流引擎.md", "08 工作流引擎"),
    ("09-定时与技能.md", "09 定时与技能"),
    ("10-Web控制台.md", "10 Web 控制台"),
    ("11-打包发布与验收.md", "11 打包与验收"),
    ("附录A-模块地图.md", "附录 A 模块地图"),
    ("附录B-排错与术语.md", "附录 B 排错与术语"),
]

CSS = """
:root{
  --bg:#ffffff; --fg:#1d232b; --muted:#5b6673; --line:#e4e8ee;
  --accent:#0b6bcb; --code-bg:#f6f8fa; --table-head:#f2f5f9;
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--fg);
  font:16px/1.75 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}
.layout{display:grid;grid-template-columns:280px minmax(0,1fr);max-width:1400px;margin:0 auto;}
nav{position:sticky;top:0;height:100vh;overflow:auto;padding:28px 20px;border-right:1px solid var(--line);}
nav .brand{font-weight:700;font-size:17px;margin-bottom:4px}
nav .sub{color:var(--muted);font-size:12px;margin-bottom:20px}
nav a{display:block;color:var(--muted);text-decoration:none;font-size:14px;padding:5px 8px;border-radius:6px}
nav a:hover{background:var(--code-bg);color:var(--accent)}
nav a.active{background:#eaf2fc;color:var(--accent);font-weight:600}
main{padding:40px 56px 120px;max-width:980px}
h1{font-size:30px;line-height:1.3;margin:56px 0 8px;padding-top:16px;border-top:1px solid var(--line)}
section:first-child h1{border-top:none;margin-top:0}
h2{font-size:22px;margin:36px 0 10px}
h3{font-size:18px;margin:28px 0 8px}
h4{font-size:16px;margin:22px 0 6px}
p,li{color:var(--fg)}
a{color:var(--accent)}
blockquote{margin:16px 0;padding:10px 16px;border-left:3px solid #b9cde6;background:#f7fafd;color:#33414f}
blockquote p{margin:0}
code{font-family:"Cascadia Mono",Consolas,"SF Mono",monospace;font-size:.9em;background:var(--code-bg);
  padding:1px 5px;border-radius:4px}
pre{background:var(--code-bg);border:1px solid var(--line);border-radius:10px;padding:14px 16px;overflow:auto;line-height:1.6}
pre code{background:none;padding:0;font-size:13px}
table{border-collapse:collapse;width:100%;margin:16px 0;font-size:14px;display:block;overflow:auto}
th,td{border:1px solid var(--line);padding:8px 10px;text-align:left;vertical-align:top}
th{background:var(--table-head);font-weight:600}
tr:nth-child(even) td{background:#fcfdfe}
hr{border:none;border-top:1px solid var(--line);margin:36px 0}
ul,ol{padding-left:26px}
li{margin:3px 0}
.meta{color:var(--muted);font-size:13px;margin-bottom:18px}
.tag{display:inline-block;background:#eef4fb;color:#22537f;border-radius:999px;padding:1px 9px;font-size:12px;margin-right:6px}
@media (max-width:980px){
  .layout{display:block}
  nav{position:static;height:auto;border-right:none;border-bottom:1px solid var(--line)}
  main{padding:24px 20px 80px}
}
@media print{
  nav{display:none}
  .layout{display:block}
  main{max-width:none;padding:0}
  h1{page-break-before:always}
  section:first-child h1{page-break-before:avoid}
  pre,table,blockquote{page-break-inside:avoid}
}
"""


def convert(md_text: str) -> str:
    import markdown
    return markdown.markdown(
        md_text,
        extensions=["tables", "fenced_code", "sane_lists", "attr_list", "toc"],
        extension_configs={"toc": {"permalink": False}},
    )


def strip_links(text: str) -> str:
    # 合订 HTML 里章节互相链接会失效，改成纯文本强调
    return re.sub(
        r"\[([^\]]+)\]\((?:README\.md|\d\d-[^)]+\.md|附录[^)]+\.md)\)", r"**\1**", text
    )


sections = []
nav_items = []
for idx, (fname, label) in enumerate(FILES):
    text = (BASE / fname).read_text(encoding="utf-8")
    text = strip_links(text)
    body = convert(text)
    anchor = f"ch{idx}"
    sections.append(f'<section id="{anchor}">{body}</section>')
    nav_items.append(f'<a href="#{anchor}" data-target="{anchor}">{html.escape(label)}</a>')

doc = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Device Agent 从零实现指南</title>
<style>{CSS}</style>
</head>
<body>
<div class="layout">
<nav>
  <div class="brand">Device Agent</div>
  <div class="sub">从零实现指南 · 基于 0.5.1 还原工程</div>
  {''.join(nav_items)}
</nav>
<main>
{''.join(sections)}
</main>
</div>
<script>
const links=[...document.querySelectorAll('nav a')];
const secs=[...document.querySelectorAll('section')];
const io=new IntersectionObserver(es=>{{
  es.forEach(e=>{{
    if(e.isIntersecting){{
      const id=e.target.id;
      links.forEach(a=>a.classList.toggle('active',a.dataset.target===id));
    }}
  }});
}},{{rootMargin:'-20% 0px -70% 0px'}});
secs.forEach(s=>io.observe(s));
</script>
</body>
</html>
"""
out = BASE / "Device-Agent-开发指南.html"
out.write_text(doc, encoding="utf-8")
print("written", out, len(doc))
