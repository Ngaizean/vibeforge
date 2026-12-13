#!/usr/bin/env python3
"""Sanity-check a report built by build_report.py.

usage: check_report.py <report.html> [banned_word ...]

Prints structural counts (size, embedded images/video, figures, gallery items, cards,
tables, lightbox), scans the visible text for process jargon (default list plus any
extra words passed on the command line), leftover "**" markdown and lists product links.
"""
import re
import sys

path = sys.argv[1]
extra = sys.argv[2:]
html = open(path, encoding="utf-8").read()
print("size MB: %.2f" % (len(html.encode("utf-8")) / 1048576))
print("img data urls:", html.count("data:image/jpeg;base64,"))
print("video data urls:", html.count("data:video/mp4;base64,"))
print("inline figures:", html.count('<figure class="fig"'))
print("gallery items:", html.count('class="gitem"'))
print("candidate cards:", html.count('<section class="card cand'))
print("h2:", len(re.findall(r"<h2 id=\"sec\d\"", html)), "| h3:", html.count("<h3"),
      "| h3.sub:", html.count('<h3 class="sub"'), "| h4:", html.count("<h4>"))
print("tables:", html.count("<table>"), "| table rows:", html.count("<tr"), "| warn rows:", html.count('<tr class="warn"'))
print("lightbox:", 'class="lightbox"' in html, "| keys handler:", "ArrowLeft" in html)
print("external refs (http src/href in tags):", len(re.findall(r'(?:src|href)="https?://', html)))

body = re.sub(r"<script.*?</script>", "", html, flags=re.S)
body = re.sub(r"<style.*?</style>", "", body, flags=re.S)
body = re.sub(r"data:[a-z]+/[a-z0-9]+;base64,[A-Za-z0-9+/=]+", "DATA", body)
text = re.sub(r"<[^>]+>", "\n", body)
text = re.sub(r"\n\s*\n+", "\n", text)
banned = ["复核", "采集", "档案", "verified", "审核", "逛手", "导购", "补查", "核验", "风控", "侦察", "仓库", "摘句级", "证据"] + extra
for w in banned:
    count = text.count(w)
    if count:
        i = text.find(w)
        print("BANNED? %s x%d -> ...%s..." % (w, count, text[max(0, i - 25): i + 25].replace("\n", " ")))
md_left = [m.group(0) for m in re.finditer(r"[^\n]{0,30}\*\*[^\n]{0,30}", text)]
print("leftover ** in text:", len(md_left), md_left[:5])
links = re.findall(r'<a href="(https?://[^"]+)"', html)
print("product links:", len(links))
for link in sorted(set(links)):
    print("  ", link)
print("visible chars:", len(text))
