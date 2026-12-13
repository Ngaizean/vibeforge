#!/usr/bin/env python3
"""Compress approved images and write gallery.json for build_report.py.

usage: prep_assets.py <warehouse_dir> [top_keywords.json]

Reads 图集审核.md (keep tables: | file | owner | kind | note |), resizes each kept
image to fit 900px as JPEG under report-assets/, and writes gallery.json with a
"group" per image: owners containing a top keyword -> 首选商品, "品类攻略" -> 品类攻略,
otherwise 其他候选.  The optional config is a JSON list of owner keywords, e.g. ["茶花"], or an
object {"top_keywords": [...], "overrides": {"<file>": "<group>"}} where overrides win.
"""
import json
import os
import re
import subprocess
import sys

wh = sys.argv[1]
_cfg = json.load(open(sys.argv[2], encoding="utf-8")) if len(sys.argv) > 2 else []
# argv[2] is either a JSON list of owner keywords, or an object:
# {"top_keywords": [...], "overrides": {"<file>": "<group>"}} (overrides win)
if isinstance(_cfg, dict):
    top_keywords = _cfg.get("top_keywords", [])
    overrides = _cfg.get("overrides", {})
else:
    top_keywords, overrides = _cfg, {}
img_dir = os.path.join(wh, "images")
out_dir = os.path.join(wh, "report-assets")
os.makedirs(out_dir, exist_ok=True)

md = open(os.path.join(wh, "图集审核.md"), encoding="utf-8").read()
row_re = re.compile(r"^\|\s*([^|\s]+?\.(?:jpg|jpeg|png))\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$", re.M)
rows = row_re.findall(md.split("## reject")[0])
for m in re.finditer(r"### keep[^（(]*[（(][^）)]*[）)](.*?)(?:### reject|## |\Z)", md, re.S):
    rows += row_re.findall(m.group(1))


def group_of(owner):
    if any(k in owner for k in top_keywords):
        return "首选商品"
    if "品类攻略" in owner:
        return "品类攻略"
    return "其他候选"


def dims(path):
    info = subprocess.run(["sips", "-g", "pixelWidth", "-g", "pixelHeight", path], capture_output=True, text=True).stdout
    w, h = re.search(r"pixelWidth:\s*(\d+)", info), re.search(r"pixelHeight:\s*(\d+)", info)
    return [int(w.group(1)), int(h.group(1))] if (w and h) else [0, 0]


items, seen, missing = [], set(), []
for file, owner, kind, note in rows:
    if file in seen:
        continue
    seen.add(file)
    src = os.path.join(img_dir, file)
    if not os.path.exists(src):
        missing.append(file)
        continue
    dst = os.path.join(out_dir, os.path.splitext(file)[0] + ".jpg")
    orig = dims(src)
    args = ["sips", "-Z", "900", "-s", "formatOptions", "82"] if max(orig) > 900 else ["sips", "-s", "formatOptions", "88"]
    subprocess.run(args + ["-s", "format", "jpeg", src, "--out", dst], capture_output=True, text=True)
    # some downloads are WebP with a .jpg name: fall back to ffmpeg when sips produces nothing usable
    if not (os.path.exists(dst) and os.path.getsize(dst) > 0):
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", src, "-vf", "scale='min(900,iw)':-2", "-frames:v", "1", "-q:v", "4", dst], capture_output=True, text=True)
    items.append({"file": file, "asset": os.path.relpath(dst, wh), "owner": owner.strip(), "group": overrides.get(file, group_of(owner)),
                  "kind": kind.strip(), "note": note.strip(), "size": dims(dst),
                  "bytes": os.path.getsize(dst) if os.path.exists(dst) else 0})

_order = {g: i for i, g in enumerate(dict.fromkeys(["首选商品", "各类首选", "其他候选", "备选与其他", "品类攻略", "原理与攻略"]))}
items.sort(key=lambda it: (_order.get(it["group"], 99), it["group"], it["file"]))
json.dump(items, open(os.path.join(wh, "gallery.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("kept rows:", len(rows), "| assets:", len(items), "| missing:", missing)
print("total: %.2f MB" % (sum(it["bytes"] for it in items) / 1048576))
for g in ("首选商品", "其他候选", "品类攻略"):
    sub = [it for it in items if it["group"] == g]
    print(g, len(sub), "张")
