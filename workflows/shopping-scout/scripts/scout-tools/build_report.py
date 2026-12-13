#!/usr/bin/env python3
"""Build a self-contained HTML shopping report.

usage: build_report.py <warehouse_dir> <output_html> <config.json>

config.json keys: title, subtitle, date_text, lede, gallery [[group, [files]]],
report_md (optional), video_poster (optional), video_default_caption (optional),
card_badge_mode "first" (default: only the first candidate card) | "group_first" (first card after
each ### heading, for list-mode reports) | "none", badge_text (default "首选").

Reads 报告源稿.md (Markdown source), gallery.json (approved images with groups),
report-assets/ (compressed JPEGs) and videos/首选-720x960.mp4, then writes one
HTML file with every image and the video embedded as base64 data URLs.
"""
import base64
import html
import json
import os
import re
import sys

wh, out_path, cfg_path = sys.argv[1:4]
CFG = json.load(open(cfg_path, encoding="utf-8"))
TITLE, SUBTITLE, DATE_TEXT = CFG["title"], CFG["subtitle"], CFG["date_text"]
md = open(os.path.join(wh, CFG.get("report_md", "报告源稿.md")), encoding="utf-8").read()
items = json.load(open(os.path.join(wh, "gallery.json"), encoding="utf-8"))
by_file = {it["file"]: it for it in items}
by_stem = {os.path.splitext(it["file"])[0]: it for it in items}

GALLERY_SEL = [(g, list(files)) for g, files in CFG.get("gallery", [])]

warnings = []
inline_refs = {}  # original file -> figure id (for gallery de-duplication)


def find_item(name):
    name = name.strip().strip("*`")
    if name in by_file:
        return by_file[name]
    stem = os.path.splitext(name)[0]
    if stem in by_stem:
        return by_stem[stem]
    for k, it in by_stem.items():
        if k.startswith(stem) or stem.startswith(k):
            return it
    return None


def data_url(path):
    with open(path, "rb") as f:
        return "data:image/jpeg;base64," + base64.b64encode(f.read()).decode("ascii")


def inline(s):
    s = html.escape(s, quote=False)
    s = s.replace("&lt;br&gt;", "<br>")
    s = re.sub(r"\[([^\]]+)\]\((https?://[^)\s]+)\)",
               r'<a href="\2" target="_blank" rel="noopener noreferrer">\1</a>', s)
    s = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", s)
    s = re.sub(r"`([^`]+)`", r"<code>\1</code>", s)
    return s


FIG_RE = re.compile(r"^(?:[-*•]\s+)?配图[：:]\s*(.+?\.(?:jpg|jpeg|png))\s*(?:—+|-+|–+|:|：)?\s*(.*)$")
VID_RE = re.compile(r"^(?:[-*•]\s+)?视频[：:]\s*(.+?\.mp4)\s*(?:—+|-+|–+)?\s*(.*)$")
BUL_RE = re.compile(r"^\s*[-*•]\s+(.*)$")
NUM_RE = re.compile(r"^\s*(\d+)[.、)]\s+(.*)$")
GROUP_NAMES = ("首选商品", "其他候选", "品类攻略")

lines = md.splitlines()
out = []
para = []
fig_buf = []
fig_n = 0
sec_idx = 0
cur_sec = 0
card_open = False
card_count = 0
group_first = True
BADGE_MODE = CFG.get("card_badge_mode", "first")
video_used = False
last_fig_id = None
gallery_done = False
gap_lines = []
opening_text = ""
opening_done = False


def flush_para():
    if para:
        text = ""
        prev = ""
        for ln in para:
            if text and re.search(r"[A-Za-z0-9]$", prev) and re.match(r"[A-Za-z0-9]", ln):
                text += " " + ln
            else:
                text += ln
            prev = ln
        text = text.strip()
        m_only = re.match(r"^\*\*([^*]+?)\*\*$", text)
        if m_only:
            out.append("<h4>%s</h4>" % inline(m_only.group(1)))
        else:
            out.append("<p>%s</p>" % inline(text))
        para.clear()


def flush_figs():
    if fig_buf:
        out.append('<div class="figrow n%d">%s</div>' % (len(fig_buf), "".join(fig_buf)))
        fig_buf.clear()


def flush_all():
    flush_figs()
    flush_para()


def close_card():
    global card_open
    flush_all()
    if card_open:
        out.append("</section>")
        card_open = False


def split_cells(row):
    row = row.strip()
    if row.startswith("|"):
        row = row[1:]
    if row.endswith("|"):
        row = row[:-1]
    return [c.strip() for c in re.split(r"(?<!\\)\|", row)]


def parse_table(i):
    rows = []
    while i < len(lines) and lines[i].strip().startswith("|"):
        rows.append(lines[i].strip())
        i += 1
    head = ""
    body_rows = rows
    hdr = []
    has_head = len(rows) >= 2 and bool(re.match(r"^\|?\s*:?-{2,}", rows[1]))
    if has_head:
        hdr = split_cells(rows[0])
        body_rows = rows[2:]
    ncol = len(hdr) if hdr else (len(split_cells(rows[0])) if rows else 0)
    is_rank = bool(hdr) and hdr[0].strip() in ("名次", "排名")
    is_rate = bool(hdr) and "推荐度" in hdr[-1]

    def cell(tag, c, idx):
        cls = ""
        if idx == 0 and is_rank:
            cls = ' class="rank"'
        elif idx == ncol - 1 and is_rate:
            cls = ' class="rate"'
        return "<%s%s>%s</%s>" % (tag, cls, inline(c), tag)

    if has_head:
        head = "<thead><tr>" + "".join(cell("th", c, k) for k, c in enumerate(hdr)) + "</tr></thead>"
    body = ""
    for r in body_rows:
        cls = ' class="warn"' if "⚠" in r else ""
        body += "<tr%s>" % cls + "".join(cell("td", c, k) for k, c in enumerate(split_cells(r))) + "</tr>"
    return '<div class="twrap%s"><table>%s<tbody>%s</tbody></table></div>' % (" wide" if ncol >= 7 else "", head, body), i


def parse_list(i):
    top_ord = bool(NUM_RE.match(lines[i]))
    res = ["<%s>" % ("ol" if top_ord else "ul")]
    in_li = nested_open = nested_ord = False
    while i < len(lines):
        line = lines[i]
        if not line.strip() or FIG_RE.match(line.strip()) or VID_RE.match(line.strip()):
            break
        mb, mn = BUL_RE.match(line), NUM_RE.match(line)
        if not (mb or mn):
            break
        indent = len(line) - len(line.lstrip())
        content = (mn.group(2) if mn else mb.group(1)).strip()
        if indent < 2:
            if nested_open:
                res.append("</li></%s>" % ("ol" if nested_ord else "ul"))
                nested_open = False
            if in_li:
                res.append("</li>")
            res.append("<li>" + inline(content))
            in_li = True
        else:
            if not in_li:
                break
            if not nested_open:
                nested_ord = bool(mn)
                res.append("<%s><li>" % ("ol" if nested_ord else "ul"))
                nested_open = True
            else:
                res.append("</li><li>")
            res.append(inline(content))
        i += 1
    if nested_open:
        res.append("</li></%s>" % ("ol" if nested_ord else "ul"))
    if in_li:
        res.append("</li>")
    res.append("</%s>" % ("ol" if top_ord else "ul"))
    return "".join(res), i


def is_gallery_entry(s):
    if s.startswith("### ") or BUL_RE.match(s) or NUM_RE.match(s):
        return True
    m = re.match(r"^\*\*(.+?\.(?:jpg|jpeg|png))\*\*", s)
    if m:
        return True
    core = s.strip("*").strip()
    if core in GROUP_NAMES:
        return True
    return False


def note_html():
    if not gap_lines:
        return []
    res = ['<div class="gapnotes">%s</div>' % "".join('<p class="gapnote">%s</p>' % inline(g) for g in gap_lines)]
    gap_lines.clear()
    return res


def emit_gallery():
    global gallery_done
    parts = ['<section class="gallery">']
    count = 0
    for group, files in GALLERY_SEL:
        cards = []
        for f in files:
            it = by_file.get(f)
            if not it:
                warnings.append("gallery file missing: " + f)
                continue
            cap = it["note"]
            if f in inline_refs:
                img = '<img data-ref="%s" alt="%s">' % (inline_refs[f], html.escape(cap, quote=True))
            else:
                img = '<img src="%s" alt="%s" loading="lazy">' % (
                    data_url(os.path.join(wh, it["asset"])), html.escape(cap, quote=True))
            cards.append('<button class="gitem" type="button" data-cap="%s">%s<span class="gcap">%s</span></button>'
                         % (html.escape(it["owner"] + "：" + cap, quote=True), img, html.escape(cap)))
            count += 1
        if cards:
            parts.append('<h3 class="ggroup">%s<span class="gcount">%d 张</span></h3><div class="ggrid">%s</div>'
                         % (group, len(cards), "".join(cards)))
    parts.append("</section>")
    gallery_done = True
    return "".join(parts), count


gallery_count = 0
i = 0
while i < len(lines):
    s = lines[i].strip()
    if not s:
        if cur_sec == 5 and not gallery_done and not opening_done and para:
            opening_done = True
            opening_text = "".join(para)
        flush_all()
        i += 1
        continue
    if re.match(r"^#{1,6}\s", s):
        level = len(s) - len(s.lstrip("#"))
        text = s[level:].strip()
        if level == 1:
            i += 1
            continue
        if level == 2:
            if cur_sec == 5 and not gallery_done:
                g, gallery_count = emit_gallery()
                out.append(g)
                out.extend(note_html())
            close_card()
            sec_idx += 1
            cur_sec = sec_idx
            out.append('<h2 id="sec%d"><span class="num">%d</span>%s</h2>' % (sec_idx, sec_idx, inline(text)))
            if sec_idx == 2:
                out.append('<section class="card conclusion">')
                card_open = True
            card_count = 0
        else:
            flush_all()
            if cur_sec == 3:
                close_card()
                if level == 3:
                    group_first = True
                if level == 4:
                    card_count += 1
                    top = (BADGE_MODE == "first" and card_count == 1) or (BADGE_MODE == "group_first" and group_first)
                    if BADGE_MODE == "none":
                        top = False
                    group_first = False
                    out.append('<section class="card cand%s">' % (" top" if top else ""))
                    card_open = True
            if level == 3:
                out.append('<h3 class="sub">%s</h3>' % inline(text))
            else:
                out.append("<h3>%s</h3>" % inline(text))
        i += 1
        continue
    if cur_sec == 5 and not gallery_done:
        if not opening_done:
            para.append(s)
            i += 1
            continue
        if is_gallery_entry(s):
            i += 1
            continue
        gap_lines.append(s.strip())
        i += 1
        continue
    m = FIG_RE.match(s)
    if m:
        flush_para()
        fname, cap = m.group(1), m.group(2).strip()
        it = find_item(fname)
        if it is None:
            warnings.append("配图 file not found: " + fname)
        else:
            fig_n += 1
            last_fig_id = "fig%d" % fig_n
            inline_refs.setdefault(it["file"], last_fig_id)
            caption = cap or it["note"]
            fig_buf.append('<figure class="fig" id="%s"><img src="%s" alt="%s" loading="lazy"><figcaption>%s</figcaption></figure>'
                           % (last_fig_id, data_url(os.path.join(wh, it["asset"])),
                              html.escape(caption, quote=True), inline(caption)))
        i += 1
        continue
    m = VID_RE.match(s)
    if m:
        flush_all()
        vpath = m.group(1).strip()
        vcap = m.group(2).strip()
        real = vpath if os.path.isabs(vpath) and os.path.exists(vpath) else os.path.join(wh, "videos", os.path.basename(vpath))
        if os.path.exists(real):
            with open(real, "rb") as f:
                vdata = "data:video/mp4;base64," + base64.b64encode(f.read()).decode("ascii")
            # 每个视频可以有自己的封面：videos/<视频文件名去掉扩展名>.jpg（如 B3043-720.mp4 配 B3043-720.jpg）；
            # 没有同名封面时退回配置里的 video_poster
            own_poster = os.path.join(wh, "videos", os.path.basename(real).rsplit(".", 1)[0] + ".jpg")
            poster_path = own_poster if os.path.exists(own_poster) else os.path.join(wh, "videos", CFG.get("video_poster", ""))
            poster = (' poster="%s"' % data_url(poster_path)) if os.path.exists(poster_path) else (' data-poster-ref="%s"' % last_fig_id if last_fig_id else "")
            cap_text = vcap if vcap else CFG.get("video_default_caption", "首选商品主图视频")
            out.append('<figure class="videobox"><video controls preload="metadata" playsinline%s><source src="%s" type="video/mp4">当前查看器不支持视频播放。</video><figcaption>%s</figcaption></figure>'
                       % (poster, vdata, inline(cap_text)))
            video_used = True
        else:
            warnings.append("video not found: " + vpath)
        i += 1
        continue
    if re.match(r"^(---+|\*\*\*+)$", s):
        flush_all()
        i += 1
        continue
    if s.startswith("|"):
        flush_all()
        chunk, i = parse_table(i)
        out.append(chunk)
        continue
    if BUL_RE.match(s) or NUM_RE.match(s):
        flush_para()
        flush_figs()
        chunk, i = parse_list(i)
        out.append(chunk)
        continue
    if s.startswith(">"):
        flush_all()
        quote = []
        while i < len(lines) and lines[i].strip().startswith(">"):
            quote.append(lines[i].strip()[1:].strip())
            i += 1
        out.append("<blockquote>%s</blockquote>" % inline("".join(quote)))
        continue
    para.append(s)
    i += 1

if cur_sec == 5 and not gallery_done:
    g, gallery_count = emit_gallery()
    out.append(g)
    out.extend(note_html())
close_card()

CSS = r"""
:root{--bg:#f4f5f7;--card:#fff;--ink:#1f2430;--muted:#6b7280;--line:#e5e7eb;--accent:#c2410c;--accent-soft:#fff4ec;--teal:#0f766e;--warn:#b45309;--warnbg:#fff7ed;--radius:14px;--shadow:0 1px 2px rgba(16,24,40,.05),0 6px 20px rgba(16,24,40,.06)}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.8 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",sans-serif;-webkit-font-smoothing:antialiased;word-break:break-word}
a{color:var(--teal);text-decoration:none;border-bottom:1px solid rgba(15,118,110,.3)}
a:hover{border-bottom-color:var(--teal)}
code{background:#eef0f3;padding:1px 6px;border-radius:6px;font-size:.9em}
.wrap{max-width:900px;margin:0 auto;padding:0 22px}
.hero{background:linear-gradient(135deg,#111827 0%,#0f766e 100%);color:#fff;padding:44px 0 26px}
.hero .kicker{margin:0 0 10px;font-size:13px;letter-spacing:.12em;opacity:.8}
.hero h1{margin:0;font-size:30px;line-height:1.35;font-weight:700}
.hero h1 span{display:block;font-size:19px;font-weight:500;margin-top:8px;opacity:.92}
.hero .lede{margin:14px 0 0;font-size:15px;opacity:.85}
.toc{display:flex;flex-wrap:wrap;gap:8px;margin-top:22px}
.toc a{color:#fff;border:1px solid rgba(255,255,255,.35);border-radius:999px;padding:5px 14px;font-size:14px;background:rgba(255,255,255,.08)}
.toc a:hover{background:rgba(255,255,255,.18);border-bottom-color:rgba(255,255,255,.35)}
main{padding:18px 0 40px}
h2{display:flex;align-items:center;gap:12px;font-size:24px;margin:38px 0 16px;line-height:1.4}
h2 .num{flex:none;width:36px;height:36px;border-radius:50%;background:var(--accent);color:#fff;font-size:18px;display:inline-flex;align-items:center;justify-content:center}
h3{font-size:18px;margin:0 0 10px;line-height:1.5}
h4{font-size:16px;margin:18px 0 8px}
p{margin:0 0 12px}
strong{font-weight:650}
ul,ol{margin:0 0 12px;padding-left:22px}
li{margin:4px 0}
li ul,li ol{margin:4px 0 4px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);padding:20px 22px;margin:0 0 16px}
.card.conclusion{border-left:5px solid var(--accent)}
.card.cand{padding-top:18px}
.card.cand.top{border:2px solid var(--accent);background:linear-gradient(180deg,var(--accent-soft) 0%,#fff 160px)}
.card.cand.top h3::before{content:%s;display:inline-block;background:var(--accent);color:#fff;font-size:12px;line-height:1;padding:4px 8px;border-radius:6px;margin-right:8px;vertical-align:middle;position:relative;top:-2px}
blockquote{margin:0 0 12px;padding:10px 14px;border-left:4px solid var(--teal);background:#ecfdf5;border-radius:0 8px 8px 0;color:#064e3b}
.twrap{overflow-x:auto;margin:0 0 16px;border:1px solid var(--line);border-radius:12px;background:#fff}
table{border-collapse:collapse;width:100%;font-size:14px;line-height:1.6;min-width:640px}
.twrap.wide table{min-width:980px;font-size:13.5px}
th.rank,td.rank{text-align:center;white-space:nowrap;font-weight:650}
th.rate,td.rate{white-space:nowrap;letter-spacing:1px;color:var(--accent)}
@media (min-width:1180px){.twrap.wide{width:calc(100% + 200px);margin-left:-100px}}
@media (max-width:1179px){.twrap.wide{width:100%;margin-left:0}}
th,td{border:1px solid var(--line);padding:9px 10px;text-align:left;vertical-align:top}
th{background:#f3f4f6;font-weight:650;white-space:nowrap}
tr.warn td{background:var(--warnbg);color:#7c2d12}
tr.warn td:first-child{box-shadow:inset 4px 0 0 var(--warn)}
.figrow{display:grid;gap:12px;margin:14px 0 16px;justify-content:center;align-items:start}
.figrow.n1{grid-template-columns:minmax(0,440px)}
.figrow.n2{grid-template-columns:repeat(2,minmax(0,1fr))}
.figrow.n3{grid-template-columns:repeat(3,minmax(0,1fr))}
.figrow.n4{grid-template-columns:repeat(2,minmax(0,1fr))}
.fig{margin:0;background:#fafafa;border:1px solid var(--line);border-radius:12px;overflow:hidden}
.fig img{display:block;width:100%;height:auto;background:#fff}
.fig figcaption{padding:8px 12px;font-size:13px;line-height:1.55;color:var(--muted)}
.videobox{margin:16px 0 4px;background:#111;border-radius:12px;overflow:hidden;max-width:420px;margin-left:auto;margin-right:auto}
.videobox video{display:block;width:100%;height:auto;background:#000}
.videobox figcaption{padding:8px 12px;font-size:13px;color:#cbd5e1}
.gallery{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);padding:18px 20px 22px}
.ggroup{margin:18px 0 10px;font-size:17px;display:flex;align-items:baseline;gap:8px}
.ggroup:first-child{margin-top:4px}
.gcount{font-size:12px;color:var(--muted);font-weight:400}
.ggrid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.gitem{appearance:none;border:1px solid var(--line);background:#fff;border-radius:12px;overflow:hidden;padding:0;cursor:zoom-in;text-align:left;transition:transform .12s ease,box-shadow .12s ease;display:flex;flex-direction:column}
.gitem:hover{transform:translateY(-2px);box-shadow:0 8px 20px rgba(16,24,40,.12)}
.gitem img{display:block;width:100%;aspect-ratio:1/1;object-fit:cover;background:#f3f4f6}
.gitem .gcap{font-size:12px;line-height:1.45;color:var(--muted);padding:7px 9px 9px}
.gapnotes{margin-top:16px}
.gapnote{margin:8px 0 0;font-size:13px;line-height:1.65;color:var(--muted);background:#f9fafb;border:1px dashed var(--line);border-radius:10px;padding:10px 12px}
h3.sub{font-size:20px;margin:26px 0 12px;padding-left:12px;border-left:4px solid var(--teal)}
.card h3{margin-bottom:12px}
.gtip{margin:0 0 12px;font-size:13px;color:var(--muted)}
footer{border-top:1px solid var(--line);padding:22px 0 40px;font-size:13px;color:var(--muted)}
.lightbox{position:fixed;inset:0;background:rgba(10,14,20,.92);z-index:50;display:flex;align-items:center;justify-content:center;flex-direction:column;padding:24px}
.lightbox[hidden]{display:none}
.lightbox img{max-width:92vw;max-height:78vh;border-radius:10px;background:#fff;box-shadow:0 20px 60px rgba(0,0,0,.5)}
.lightbox .lbcap{color:#e5e7eb;font-size:14px;margin-top:12px;max-width:820px;text-align:center}
.lightbox .lbcnt{color:#9ca3af;font-size:13px;margin-top:4px}
.lightbox button{position:absolute;background:rgba(255,255,255,.12);color:#fff;border:0;border-radius:50%;width:44px;height:44px;font-size:22px;cursor:pointer;display:flex;align-items:center;justify-content:center}
.lightbox button:hover{background:rgba(255,255,255,.25)}
.lightbox .lbclose{top:18px;right:18px}
.lightbox .lbprev{left:14px;top:50%;transform:translateY(-50%)}
.lightbox .lbnext{right:14px;top:50%;transform:translateY(-50%)}
@media (max-width:720px){.hero h1{font-size:24px}.ggrid{grid-template-columns:repeat(3,minmax(0,1fr))}.figrow.n3{grid-template-columns:repeat(2,minmax(0,1fr))}h2{font-size:21px}.card{padding:16px}}
@media (max-width:480px){.ggrid{grid-template-columns:repeat(2,minmax(0,1fr))}.figrow.n2,.figrow.n3,.figrow.n4{grid-template-columns:minmax(0,1fr)}}
"""

JS = r"""
(function(){
  function srcOf(id){
    var el=document.getElementById(id); if(!el) return '';
    var im=(el.tagName==='IMG')?el:el.querySelector('img');
    return im?(im.getAttribute('src')||''):'';
  }
  function resolve(){
    document.querySelectorAll('img[data-ref]').forEach(function(im){
      var s=srcOf(im.getAttribute('data-ref')); if(s) im.src=s;
    });
    var v=document.querySelector('video[data-poster-ref]');
    if(v){var s=srcOf(v.getAttribute('data-poster-ref')); if(s) v.setAttribute('poster',s);}
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',resolve); else resolve();
  var items=Array.prototype.slice.call(document.querySelectorAll('.gitem'));
  var lb=document.getElementById('lb');
  if(!lb||!items.length) return;
  var img=lb.querySelector('img'),cap=document.getElementById('lbcap'),cnt=document.getElementById('lbcnt'),cur=0;
  function show(i){
    cur=(i+items.length)%items.length;
    var it=items[cur],th=it.querySelector('img');
    img.src=(th.currentSrc||th.src||''); img.alt=th.alt||'';
    cap.textContent=it.getAttribute('data-cap')||'';
    cnt.textContent=(cur+1)+' / '+items.length;
    lb.hidden=false; document.body.style.overflow='hidden';
  }
  function hide(){lb.hidden=true; document.body.style.overflow='';}
  items.forEach(function(it,i){it.addEventListener('click',function(){show(i);});});
  lb.addEventListener('click',function(e){ if(e.target===lb) hide(); });
  lb.querySelector('.lbclose').addEventListener('click',hide);
  lb.querySelector('.lbprev').addEventListener('click',function(e){e.stopPropagation();show(cur-1);});
  lb.querySelector('.lbnext').addEventListener('click',function(e){e.stopPropagation();show(cur+1);});
  document.addEventListener('keydown',function(e){
    if(lb.hidden) return;
    if(e.key==='Escape') hide(); else if(e.key==='ArrowLeft') show(cur-1); else if(e.key==='ArrowRight') show(cur+1);
  });
})();
"""

body_html = "".join(out)
tip = "" if "点击" in opening_text else '<p class="gtip">精选 %d 张：点击缩略图放大，← → 键切换，Esc 关闭。</p>' % gallery_count
body_html = body_html.replace('<section class="gallery">', '<section class="gallery">' + tip, 1)

CSS = CSS.replace('.card.cand.top h3::before{content:%s;', '.card.cand.top h3::before{content:%s;' % json.dumps(CFG.get("badge_text", "首选"), ensure_ascii=False))
doc = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>%s</title>
<style>%s</style>
</head>
<body>
<header class="hero"><div class="wrap">
<p class="kicker">购物建议报告 · %s</p>
<h1>%s<span>%s</span></h1>
<p class="lede">%s</p>
<nav class="toc"><a href="#sec1">① 先看懂这些</a><a href="#sec2">② 直接说结论</a><a href="#sec3">③ 候选逐个看</a><a href="#sec4">④ 下单前提醒</a><a href="#sec5">⑤ 产品图集</a></nav>
</div></header>
<main class="wrap">
%s
</main>
<footer><div class="wrap">价格、库存与评价为 %s 在各平台页面看到的情况，下单前以商品页和结算页为准；购买请由你本人完成。本报告为单个自包含 HTML 文件，图片与视频均已内嵌，可离线查看。</div></footer>
<div class="lightbox" id="lb" hidden>
  <button class="lbclose" type="button" aria-label="关闭">×</button>
  <button class="lbprev" type="button" aria-label="上一张">‹</button>
  <img alt="">
  <div class="lbcap" id="lbcap"></div>
  <div class="lbcnt" id="lbcnt"></div>
  <button class="lbnext" type="button" aria-label="下一张">›</button>
</div>
<script>%s</script>
</body>
</html>
""" % (html.escape(TITLE), CSS, html.escape(DATE_TEXT), html.escape(TITLE),
       html.escape(SUBTITLE), html.escape(CFG.get("lede", "")), body_html, html.escape(DATE_TEXT), JS)

with open(out_path, "w", encoding="utf-8") as f:
    f.write(doc)

print("written:", out_path)
print("size: %.2f MB" % (os.path.getsize(out_path) / 1048576))
print("inline figures: %d | gallery items: %d | video embedded: %s" % (fig_n, gallery_count, video_used))
print("sections: %d" % sec_idx)
for w in warnings:
    print("WARN:", w)
