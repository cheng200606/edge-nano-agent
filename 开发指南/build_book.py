"""把分章 Markdown 合成单一合订本（与 build_html.py 共用同一份章节清单）。

用法：python build_book.py
产物：Device-Agent-开发指南-合订本.md
"""

import pathlib
import re

BASE = pathlib.Path(r"C:\教改论文\da_analysis\开发指南")

FILES = [
    "README.md",
    "00-实验单元手册.md",
    "01-从零搭骨架.md",
    "02-契约层.md",
    "03-持久化层.md",
    "04-设备接入层.md",
    "05-Agent运行时.md",
    "06-工具系统.md",
    "07-通道与API.md",
    "08-工作流引擎.md",
    "09-定时与技能.md",
    "10-Web控制台.md",
    "11-打包发布与验收.md",
    "附录A-模块地图.md",
    "附录B-排错与术语.md",
]

DIVIDER = '<div style="page-break-after: always"></div>'


def strip_links(text: str) -> str:
    """合订本内章节互链会失效，改成加粗文本。"""
    return re.sub(
        r"\[([^\]]+)\]\((?:README\.md|\d\d-[^)]+\.md|附录[^)]+\.md)\)", r"**\1**", text
    )


def main() -> None:
    parts = []
    for name in FILES:
        text = (BASE / name).read_text(encoding="utf-8").rstrip()
        parts.append(strip_links(text))
    doc = f"\n\n{DIVIDER}\n\n".join(parts) + "\n"

    out = BASE / "Device-Agent-开发指南-合订本.md"
    out.write_text(doc, encoding="utf-8")
    print("written", out, len(doc), "chars")


if __name__ == "__main__":
    main()
