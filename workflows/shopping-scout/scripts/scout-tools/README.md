# scout-tools

> 位置说明：这个目录在工作区里放在 `scripts/scout-tools/` 下运行；仓库里收在 `workflows/shopping-scout/scripts/scout-tools/`。下文命令里的相对路径以工作区根为准。

网购参谋（shopping-scout）在无法启动已保存工作流（`CreateWorkflow` 那一组工具不可用）时的手工补产工具：五平台档案、导购排序、图片审核都由主会话用子代理完成后，用这里的脚本出报告。

## 用法

```
# 1) 图片审核员写好 图集审核.md（keep/reject 表）之后：压缩可用图并生成 gallery.json
python3 -I scripts/scout-tools/prep_assets.py "<购物侦察仓库/品类>" groups.json

# 2) 报告源稿写好之后：生成自包含 HTML（正文配图 + 精选画廊 + 可选视频）
python3 -I scripts/scout-tools/build_report.py "<购物侦察仓库/品类>" "<输出.html>" report.cfg.json

# 3) 结构与用词检查；4) 在档案里查某个说法的原文
python3 -I scripts/scout-tools/check_report.py "<输出.html>"
python3 -I scripts/scout-tools/find_texts.py "<档案.md>" 关键词1 关键词2
```

`groups.json` 两种写法：品类只有一个首选时用关键词列表 `["茶花"]`（归属含该词的图进「首选商品」，含「品类攻略」的进攻略组，其余进「其他候选」）；清单模式要给不同商品的照片自定义分组时用对象：

```json
{"top_keywords": [], "overrides": {"jd-xxx-01.jpg": "首选商品", "tb-yyy-01.jpg": "首选商品", "zh-zzz-01.jpg": "品类攻略"}}
```

`report.cfg.json` 示例：

```json
{"title": "XX选购建议", "subtitle": "一句话副标题", "date_text": "2026 年 12 月 7 日晚",
 "lede": "场景描述 · 五平台对比", "gallery": [["首选商品", ["jd-xxx-01.jpg"]], ["其他候选", ["tb-yyy-01.jpg"]], ["品类攻略", ["zh-zzz-01.jpg"]]],
 "video_poster": "首选-poster.jpg", "video_default_caption": "首选商品主图视频",
 "card_badge_mode": "first", "badge_text": "首选"}
```

- `card_badge_mode`：`first`（默认，只有第三节第一张候选卡片带徽标）｜`group_first`（每个 `###` 小标题后的第一张卡片都带徽标，清单模式用）｜`none`。
- `gallery` 里的分组名可以随意起（清单模式可用「各类首选」「备选与其他」「原理与攻略」）。

## 源稿约定（build_report.py 识别的 Markdown 子集）

- `## 标题` 为五个大节（按出现顺序编号并生成目录锚点）；第三节里 `### 小节标题`、`#### 候选标题` 会把每个候选包成卡片，带徽标的卡片高亮；第二节整体包成结论卡片。
- 独立一行的 `配图：<文件名> — 图注` 渲染成图片，相邻的配图自动并排；`视频：<路径或 videos/ 下的文件名> — 图注` 内嵌视频。
- 表格（首行为表头 + `|---|` 分隔行）渲染成表格，含 ⚠ 的行会高亮；7 列以上的表自动加宽；加粗、链接 `[文字](url)`、有序/无序列表（最多两层）支持。
- 相邻的加粗开头行要写成 `- **标签**：…` 列表，否则会被并成一段。
- 第五节只保留标题后的第一段作为开场，其余由脚本按配置生成精选画廊；之后的非图片行会作为说明文字保留。
- 图片只从 `gallery.json`（即图集审核.md 里 keep 的图）取，文件名必须与 images/ 里的一致；正文配图与画廊重复的图只内嵌一次。

## 手工编排流程（2026-12 实跑三轮验证，约 40~70 分钟）

1. 追问：品类有歧义或尺寸、预算等硬约束未知时先 `notify.sh` 再 `AskUserQuestion`；用户不答就按稳妥假设开跑并在报告开头说明假设。
2. 侦察：五位平台逛手 + 品类顾问并行（Agent，general-purpose）。每个逛手的任务说明里写全：浏览器引导与红线（只看不买、不登录、不绕过风控、只用自己的标签页）、站点知识、需求 JSON、仓库路径、图片命名与下载纪律、返回的 JSON 结构。
3. 导购：读全部档案给出排序（Ranking + 每个卖点「必要还是噱头」+ 顾虑 + 下单前要确认的点）；店铺性质是硬权重。导购的结论要复核：按它自己的第一把尺检查排序是否自洽，有问题就 `SendMessage` 让它修订。
4. 主会话亲验 + 图片审核员并行：重新打开首选与次选页面核价格库存；逐张看关键图；下载主图视频（超 7MB 用 ffmpeg 转 720p）。
5. 撰写员写 `报告源稿.md` → 主会话通读，对照核验记录改事实与措辞 → `prep_assets.py` → `build_report.py` → `check_report.py` → 本地 `http.server` + 内置浏览器截图核验（首屏、结论、卡片、表格、视频、画廊、点击放大与键盘翻页）→ 复制到工作区根 `scout-report-<品类>.html`（不要覆盖以前的报告）。

## 踩过的坑

- 京东、天猫的规格（尺寸、承重、阻燃等级）都写在详情长图里，页面文字读不到：逛手要把长图下载下来逐张看。京东长图地址去掉末尾的 `.avif` 就是 jpg（带浏览器 UA 和 Referer）；天猫详情页常被「访问异常提示」拦截，不硬绕。
- 京东评价弹层的按钮用 Playwright 点击常超时：用 evaluate 取坐标后 `tab.cua.click`。滑过的页面截图前用 `window.scrollTo({behavior:"instant"})`，平滑滚动会让截图停在旧位置。
- 图片审核员会把相邻两张图的描述写反，也会收进无关截图：主会话必须亲眼核对要用的图，尤其是尺寸图。
- 主图上的活动条幅写着活动起止日期：活动价不是长期价，报告里要提醒。
- 一次性脚本别放 /tmp（重启即失）：可复用的放这里，检查类脚本用 `check_report.py` / `find_texts.py`。

## 补充（2026-12-12）

- 多个视频各有封面：`videos/<视频文件名去掉扩展名>.jpg`（如 `B3043-720.mp4` 配 `B3043-720.jpg`）优先，没有同名封面才用配置里的 `video_poster`。用 ffmpeg 抽首帧：`ffmpeg -ss 0.5 -i x-720.mp4 -frames:v 1 -q:v 3 x-720.jpg`。
- 京东新版商品页的主图不在普通 `img` 元素里（按 `img` 取到的大图多半是推荐位的别的商品），要用 `performance.getEntriesByType("resource")` 找 `pcpubliccms/s1440x1440_jfs/…` 的地址，去掉末尾 `.avif` 下载；详情区的规格图也可能拿不到，规格以「规格参数」页签的文字为准（点一下导航里的「规格参数」再读）。
- 京东参数页的「特殊功能：无」不能当作没有过载保护的依据，要认机身上的红色过载按钮和主图、视频里的说法。

## 逛手的人类化浏览（2026-12-12）

手工编排时，逛手的行为规范不再是每个任务现写，统一用两样东西：

- `~/.agents/skills/shopping-scout/scripts/human-browse.mjs`：人类化浏览小工具。真实输入（鼠标移动、点击、键盘、滚轮）+ 人类节奏 + 数量上限 + 遇到验证自动停。逛手在 browser-use 引导代码之后 `import` 它，动页面只用它的方法（`h.arrive / h.read / h.clickText / h.clickSel / h.clickHref / h.search / h.close / h.backTo`），收尾把 `h.status()` 写进档案。
- `scripts/scout-tools/逛手任务说明-公共模板.md`：公共任务说明的模板。每个新品类把它复制成仓库里的 `_公共任务说明.md`，填上需求和仓库路径，各平台的任务说明让逛手先读它。

主会话自己核对价格时同样用它：`h.read(1)` 翻页、`h.clickText("差评")` 点标签；不要手写 `tab.cua.scroll`。只想读信息、不需要「像人」的时候，`domSnapshot()` / `evaluate` 照旧。

这个环境的实测限制（写进了 SKILL.md 和小工具）：

- **滚轮卡死的真正原因是页面没在显示**：浏览器面板被关掉或 ZCode 窗口不在前台时，页面是隐藏的（渲染帧数为 0），滚轮和键盘的滚动动画不推进，`tab.cua.scroll` 等到 30 秒超时，之后 10~15 分钟真实输入都送不到。小工具翻页前先确认页面在渲染，不在渲染就用脚本滚动并记数。判断办法：页面里数一秒内的 `requestAnimationFrame` 回调次数、看 `document.visibilityState`。
- 真实的点击和按键只对前台标签页生效，发给后台标签页的会被丢掉；小工具用本机文件锁让多位逛手轮流动作，动作前把自己的标签页切到前台。
- 通道卡住期间发出的输入不会消失，可能迟到执行；小工具在卡住期间不发点击，返回 `channel-stuck`。
- 刚弹出的新标签页上立刻调 `waitForLoadState` 会挂 32 秒；读页面命令偶发也会挂这么久。小工具里读页面一律限时 6 秒并重试，新标签页用轮询 `readyState` 代替。
- 京东、淘宝的搜索结果点开会在新标签页打开（成为用户标签页，需要 `browser.user.claimTab` 认领）；小工具的 `clickHref` 会自动认领并返回 `newTab`。
- 滚轮命令的参数 n 对应真实滚轮事件 deltaY = 2n，页面实际滚动约 1.57n 像素。
