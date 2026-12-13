// human-browse.selftest.mjs —— human-browse.mjs 的离线自测（不连浏览器）
//
// 改过 human-browse.mjs 之后一定先跑它，再上线。2026-12-13 的教训：一次热修没测点击这条路，
// 把对象方法写成了裸函数名，线上一点就报错，还在跑的逛手因此点不动了。
//
// 用法（在终端里；每个场景一个独立进程，模拟「每次调用都是全新环境」）：
//   cd ~/.agents/skills/shopping-scout/scripts
//   for s in A B C D E F G H I J K L M N O P Q R U V W X Y Z; do
//     T=$(mktemp -d); HB_MOD=$PWD/human-browse.mjs TMPDIR=$T node human-browse.selftest.mjs $s || echo "场景 $s 没过"
//   done
// （A、B 要共用同一个 TMPDIR 才能验证计数跨进程保留：B 读的是 A 落盘的结果，跑的时候把 A、B 放在同一个 T 下。）
// 注意：默认每个场景各用一个新目录，所以按上面这样跑时 B 会报「计数接着上次」没过——A、B 要放在同一个目录里跑才对。
//
// 场景：A 点击并落盘 ｜ B 新环境里计数接着上次 ｜ C 按文字/选择器/链接点击与新标签页 ｜ D 验证页停手
//       ｜ E 探针没送到时不发点击 ｜ F/G 搜索清空（键盘清不掉时用 fill 兜底 / 能清掉就不动用）｜ H 页面不渲染时退回脚本滚动
//       ｜ I 通道卡住时先在回合外等 ｜ J 两个平台交错动作，计数互不覆盖 ｜ K/L 不先 arrive 就翻页、就点击
//       ｜ M rendering() 判断页面在不在渲染 ｜ N 重新打开面板后页面还是不渲染时停下 ｜ O 面板显示时照常翻页
//       ｜ P 面板被关掉时自动重新打开并用真实滚轮 ｜ Q 打不开面板时停下不用脚本滚动 ｜ R showPanel()
//       ｜ U 隔了一小时的旧计数从头数 ｜ V 不同任务的计数各记各的 ｜ W 开新标签页、导航、关标签页都拿着回合锁 ｜ X 取回标签页也拿着回合锁
//       ｜ Y 滚轮挂住后一探就恢复 ｜ Z 真卡住时探不到就不发点击
// 测试里的状态目录用的是 TMPDIR 环境变量指向的位置，不会碰真实的状态文件。

import vm from "node:vm";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MOD = process.env.HB_MOD;
if (!MOD) throw new Error("HB_MOD 没设");
const scenario = process.argv[2];
const SITE = "自测-" + scenario;
const out = [];
const check = (name, cond, detail) => { out.push(!!cond); console.log((cond ? "  ✓ " : "  ✗ ") + name + (detail !== undefined ? "  → " + JSON.stringify(detail) : "")); };
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function makeWorld(o = {}) {
  const listeners = [], start = Date.now(), st = { clicks: [], moves: 0, keypresses: [], newTab: false, searchValue: "旧词", fillCalls: 0, url: "https://example.com/list" };
  const fire = (type, e) => { for (const l of listeners) if (l.t === type) l.fn(e); };
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const input = { value: "旧词", getBoundingClientRect: () => rect(10, 10, 200, 30) };
  const link = { textContent: "第一个商品", href: "https://item.jd.com/1.html", childNodes: [{ nodeType: 3, textContent: "第一个商品" }], getBoundingClientRect: () => rect(100, 200, 80, 20) };
  const els = { "#search": [input], 'a[href*="item.jd.com"]': [link] };
  const document = {
    title: "测试页", readyState: "complete", visibilityState: o.visible === false ? "hidden" : "visible",
    body: { innerText: o.blockedText ? o.blockedText + " 普通内容" : "普通内容" },
    querySelector: (s) => (els[s] ? els[s][0] : null), querySelectorAll: (s) => els[s] || (s.startsWith("a,button") ? [link] : []),
  };
  const window = { addEventListener: (t, fn) => listeners.push({ t, fn }), scrollY: 0, innerHeight: 800, innerWidth: 1200, scrollBy: ({ top }) => { window.scrollY += top; } };
  const world = { renders: o.visible !== false, pane: o.pane !== false };
  Object.defineProperty(document, "visibilityState", { get: () => (world.renders ? "visible" : "hidden") });
  const ctx = { window, document, performance: { now: () => Date.now() - start }, requestAnimationFrame: (cb) => (world.renders ? setTimeout(cb, 16) : 0), setTimeout, getComputedStyle: () => ({ visibility: "visible", display: "block", pointerEvents: "auto" }) };
  const run = (t) => async (fn, arg) => { const f = vm.runInNewContext("(" + fn.toString() + ")", ctx); return await f(arg); };
  const tab = {
    id: "T1", url: async () => st.url, goto: async (u) => { st.url = u; }, close: async () => {},
    cua: {
      keypress: async ({ keys }) => {
        st.keypresses.push(keys);
        if (o.keyDelivers !== false && !o.noKeys) fire("keydown", { isTrusted: true });
        if (keys[0] === "Backspace" && o.clearByKey !== false) { input.value = ""; st.searchValue = ""; }
      },
      move: async () => { st.moves += 1; fire("mousemove", { isTrusted: true }); },
      click: async ({ x, y }) => { fire("mousedown", { isTrusted: true }); st.clicks.push([x, y]); if (o.opensNewTab) st.newTab = true; },
      scroll: ({ scrollY: sy }) => { if (o.hangFirstWheel && !st.hung) { st.hung = true; return new Promise(() => {}); } fire("wheel", { isTrusted: true, deltaY: (sy || 0) * 2 }); window.scrollY += Math.abs(sy || 0) * 1.57; return Promise.resolve(); },
    },
    playwright: { evaluate: run(), locator: () => ({ fill: async (v) => { input.value = v; st.searchValue = v; st.fillCalls += 1; }, type: async (t) => { input.value += t; st.searchValue += t; } }) },
  };
  const tab2 = { id: "T2", url: async () => "https://item.jd.com/1.html", playwright: { evaluate: run() } };
  const browser = {
    tabs: { list: async () => [{ id: "T1", active: true }].concat(st.newTab ? [{ id: "T2", active: false }] : []), get: async (id) => (id === "T2" ? tab2 : tab) },
    user: { openTabs: async () => [], claimTab: async () => {} },
  };
  st.finalY = () => Math.round(window.scrollY);
  // 假的「可见性」能力：set(true) 相当于重新打开面板，页面随后开始渲染
  if (o.pane !== false) browser.capabilities = { get: async () => ({ get: async () => world.pane, set: async (v) => { world.pane = v; if (v && !o.paneStuck) world.renders = true; } }) };
  st.world = world;
  return { browser, tab, st };
}

const { human } = await import(pathToFileURL(MOD).href);
const stateFile = () => path.join(os.tmpdir(), "human-browse", "state.json");
const saved = (site) => { try { return JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "human-browse", "site-" + encodeURIComponent(site) + ".json"), "utf8")); } catch { return {}; } };
const w = makeWorld(JSON.parse(process.env.HB_WORLD || "{}"));

if (scenario === "A" || scenario === "I") {
  if (scenario === "I") { fs.mkdirSync(path.dirname(stateFile()), { recursive: true }); fs.writeFileSync(stateFile(), JSON.stringify({ global: { channelStuckUntil: Date.now() + 2500 } })); }
  const h = human(w.browser, w.tab, { site: SITE });
  await h.arrive();
  const t0 = Date.now();
  const r = await h.click(300, 400);
  const waited = Date.now() - t0;
  check("点击成功送达", r.delivered === true, r);
  check("真实点击恰好发出 1 次", w.st.clicks.length === 1, w.st.clicks);
  check("点击坐标落在目标 2 像素内", w.st.clicks[0] && Math.abs(w.st.clicks[0][0] - 300) <= 2 && Math.abs(w.st.clicks[0][1] - 400) <= 2);
  check("点之前鼠标先移动过", w.st.moves >= 2, w.st.moves);
  check("status 里点击数 = 1", h.status().clicks === 1, h.status());
  check("计数落盘（本平台的状态文件里 clicks = 1）", saved(SITE).clicks === 1, saved(SITE));
  if (scenario === "I") check("通道卡住时先在回合外等到恢复（≥3 秒）再点", waited >= 3000, waited + "ms");
}
if (scenario === "B") {
  const h = human(w.browser, w.tab, { site: "自测-A" }); // 新进程 = 全新环境
  const s = h.status();
  check("新环境里计数接着上次的（clicks = 1）", s.clicks === 1, s);
  check("已逛时长是累计的（≥0 分钟）", typeof s.minutes === "number" && s.minutes >= 0, s.minutes);
}
if (scenario === "C") {
  const h = human(w.browser, w.tab, { site: SITE });
  await h.arrive();
  const r1 = await h.clickText("第一个商品");
  check("按文字点击送达并认出新标签页", r1.delivered === true && r1.newTabId === "T2", { delivered: r1.delivered, newTabId: r1.newTabId, target: r1.target });
  check("打开页面数记了 1 次", h.status().navigations === 1, h.status().navigations);
  const r2 = await h.clickSel("#search", { hrefHint: "\u0000" });
  check("按选择器点击送达", r2.delivered === true, r2);
  const r3 = await h.clickHref("item.jd.com");
  check("按链接点击送达", r3.delivered === true, { delivered: r3.delivered, why: r3.why });
  check("三次点击、status 里 clicks = 3", w.st.clicks.length === 3 && h.status().clicks === 3, { sent: w.st.clicks.length, status: h.status().clicks });
}
if (scenario === "D") {
  const h = human(makeWorld({ blockedText: "访问异常提示" }).browser, makeWorld({ blockedText: "访问异常提示" }).tab, { site: SITE });
  let err = null;
  try { await h.click(300, 400); } catch (e) { err = e; }
  check("验证页上点击会停下并抛 [BLOCKED]", err && err.name === "BlockedError" && /\[BLOCKED\]/.test(err.message), err ? err.message : "没抛错");
}
if (scenario === "E") {
  const x = makeWorld({ keyDelivers: false });
  const h = human(x.browser, x.tab, { site: SITE });
  await h.arrive();
  const r1 = await h.click(300, 400);
  check("探针没送到：不发点击，返回 channel-stuck", r1.delivered === false && r1.why === "channel-stuck" && x.st.clicks.length === 0, { r1, sent: x.st.clicks.length });
  const n = x.st.keypresses.length;
  const r2 = await h.click(300, 400);
  check("30 秒内再点：直接返回，不再发按键", r2.delivered === false && r2.why === "channel-stuck" && x.st.keypresses.length === n && x.st.clicks.length === 0, { r2, keypresses: x.st.keypresses.length });
  check("status 的 clicksNotDelivered = 2", h.status().clicksNotDelivered === 2, h.status().clicksNotDelivered);
}
if (scenario === "F" || scenario === "G") {
  const x = makeWorld({ clearByKey: scenario === "G" });
  const h = human(x.browser, x.tab, { site: SITE });
  await h.arrive();
  const r = await h.search("#search", "新词");
  check("搜索完成", r.delivered === true && r.cleared === true, r);
  check("搜索框最后是「新词」", x.st.searchValue === "新词", x.st.searchValue);
  check("按过回车", x.st.keypresses.some((k) => k[0] === "Enter"), x.st.keypresses);
  if (scenario === "F") check("键盘清不掉时用 fill 清空兜底", x.st.fillCalls === 1, x.st.fillCalls);
  if (scenario === "G") check("键盘能清掉时不动用 fill", x.st.fillCalls === 0, x.st.fillCalls);
}
if (scenario === "H") {
  const x = makeWorld({ visible: false });
  const h = human(x.browser, x.tab, { site: SITE, fallbackScroll: "script" });
  await h.arrive();
  const parts = await h.read(1);
  const s = h.status();
  check("明确指定 script：页面不渲染时全部退回脚本滚动，且每段都成功", parts.length >= 3 && parts.every((p) => p.ok && p.how === "script"), parts.map((p) => p.how + ":" + p.moved));
  check("status：scriptScrolls = scrollParts，滚轮段数为 0", s.scriptScrolls === s.scrollParts && s.wheelBursts === 0 && s.scrollParts >= 3, s);
  check("翻页计数落盘", saved(SITE).scrolls === s.scrollParts, { 落盘: saved(SITE).scrolls, 本次: s.scrollParts });
}
if (scenario === "J") {
  const a = makeWorld(), b = makeWorld({ visible: false });
  const ha = human(a.browser, a.tab, { site: SITE + "-甲" });
  const hb = human(b.browser, b.tab, { site: SITE + "-乙" });
  await ha.arrive(); await hb.arrive();
  await ha.click(300, 400);
  await hb.read(1);
  await ha.click(300, 400);
  const sa = human(a.browser, a.tab, { site: SITE + "-甲" }).status(); // 重新取，等于下一次全新调用
  const sb = human(b.browser, b.tab, { site: SITE + "-乙" }).status();
  check("两个平台的计数各记各的，互不覆盖", sa.clicks === 2 && sa.scrollParts === 0 && sb.clicks === 0 && sb.scrollParts >= 3, { 甲: sa.clicks + " 次点击/" + sa.scrollParts + " 段翻页", 乙: sb.clicks + " 次点击/" + sb.scrollParts + " 段翻页" });
  const files = fs.readdirSync(path.join(os.tmpdir(), "human-browse"));
  check("没有残留的临时文件", files.filter((f) => f.endsWith(".tmp")).length === 0, files);
}
if (scenario === "K" || scenario === "L") {
  const x = makeWorld();
  const h = human(x.browser, x.tab, { site: SITE });   // 故意不先调 arrive()
  if (scenario === "K") {
    const parts = await h.read(1);
    const s = h.status();
    const sum = parts.reduce((a, p) => a + (p.ok ? p.moved : 0), 0);
    check("不先 arrive 也能用真实滚轮翻页", parts.length >= 3 && parts.every((p) => p.ok && p.how === "wheel"), parts.map((p) => p.how + ":" + p.moved));
    check("没有多滚一遍脚本（脚本段数为 0）", s.scriptScrolls === 0 && s.wheelBursts === s.scrollParts, s);
    check("页面实际滚动的距离 = 各段真实滚轮滚过的距离之和", Math.abs(x.st.finalY() - sum) <= 6, { 页面位置: x.st.finalY(), 各段之和: sum });
  } else {
    const r = await h.click(300, 400);
    check("不先 arrive 也能真实点击并确认送达", r.delivered === true && x.st.clicks.length === 1, { r, sent: x.st.clicks.length });
  }
}
if (scenario === "M" || scenario === "N" || scenario === "O") {
  // N：面板能重新打开，但页面还是不渲染（比如窗口被别的东西挡住）；O：面板显示着
  const x = makeWorld(scenario === "O" ? {} : { visible: false, paneStuck: scenario === "N" });
  const h = human(x.browser, x.tab, { site: SITE });
  if (scenario === "M") {
    const a = await human(x.browser, x.tab, { site: SITE }).rendering();
    const b = await human(makeWorld().browser, makeWorld().tab, { site: SITE }).rendering();
    check("页面不显示时：rendering() 报告没在渲染", a.ok === false && a.frames === 0, a);
    check("页面显示时：rendering() 报告在渲染", b.ok === true && b.frames >= 10, b);
  } else if (scenario === "N") {
    let err = null;
    try { await h.read(1); } catch (e) { err = e; }
    const s = h.status();
    check("面板重新打开了但页面还是不渲染：停下来并抛出 [NOT-RENDERING]", err && err.name === "NotRenderingError" && /^\[NOT-RENDERING\]/.test(err.message), err ? err.message.slice(0, 40) : "没抛错");
    check("停下之前没有用脚本滚动，面板试过重新打开 1 次", s.scriptScrolls === 0 && s.scrollParts === 0 && s.panelReopens === 1, s);
  } else {
    const parts = await h.read(1);
    const s = h.status();
    check("不许脚本滚动 + 页面显示：照常用真实滚轮", parts.length >= 3 && parts.every((p) => p.ok && p.how === "wheel") && s.scriptScrolls === 0, parts.map((p) => p.how + ":" + p.moved));
  }
}
if (scenario === "P" || scenario === "Q" || scenario === "R") {
  const x = makeWorld({ visible: false });     // 页面一开始不渲染（相当于面板被关掉了）
  const h = human(x.browser, x.tab, { site: SITE });
  if (scenario === "P") {
    const before = await h.rendering();
    const parts = await h.read(1);
    const s = h.status();
    check("一开始报告没在渲染", before.ok === false, before);
    check("默认模式：重新打开面板后用真实滚轮翻页", parts.length >= 3 && parts.every((p) => p.ok && p.how === "wheel"), parts.map((p) => p.how + ":" + p.moved));
    check("没有用脚本滚动，面板被重新打开过 1 次", s.scriptScrolls === 0 && s.panelReopens === 1, s);
  } else if (scenario === "Q") {
    const y = makeWorld({ visible: false, pane: false });   // 没有「可见性」能力，打不开面板
    const h2 = human(y.browser, y.tab, { site: SITE });
    let err = null;
    try { await h2.read(1); } catch (e) { err = e; }
    const s = h2.status();
    check("打不开面板时：停下来并抛出 [NOT-RENDERING]，没有脚本滚动", err && err.name === "NotRenderingError" && s.scriptScrolls === 0, { err: err ? err.name : "没抛错", s });
  } else {
    const a = await h.rendering();
    const b = await h.showPanel();
    check("rendering() 带上面板状态", a.ok === false && a.pane === true, a);
    check("showPanel()：重新打开面板后页面开始渲染", b.ok === true && b.frames >= 10 && b.pane === true, b);
  }
}
if (scenario === "U" || scenario === "V" || scenario === "W" || scenario === "X" || scenario === "Y" || scenario === "Z") {
  const lockPath = path.join(os.tmpdir(), "human-browse", "turn.lock");
  const siteFile = (task) => path.join(os.tmpdir(), "human-browse", "site-" + encodeURIComponent(SITE + (task ? "-" + task : "")) + ".json");
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  if (scenario === "U") {
    // 旧计数：两小时前开始、两小时前最后一次动作 → 应当从头数
    fs.writeFileSync(siteFile(""), JSON.stringify({ clicks: 5, navs: 1, scrolls: 9, started: Date.now() - 2 * 3600 * 1000, lastSeen: Date.now() - 2 * 3600 * 1000 }));
    const a = human(makeWorld().browser, makeWorld().tab, { site: SITE }).status();
    check("隔了两小时的旧计数不再接着数（新任务从头开始）", a.clicks === 0 && a.navigations === 0 && a.minutes === 0, a);
    // 旧计数：20 分钟前开始、5 分钟前还有动作 → 应当接着数
    fs.writeFileSync(siteFile(""), JSON.stringify({ clicks: 5, navs: 1, scrolls: 9, started: Date.now() - 20 * 60 * 1000, lastSeen: Date.now() - 5 * 60 * 1000 }));
    const b = human(makeWorld().browser, makeWorld().tab, { site: SITE }).status();
    check("5 分钟前还在动的计数接着数", b.clicks === 5 && b.minutes === 20, b);
  } else if (scenario === "V") {
    const x = makeWorld();
    // 任务名故意很长、只有最后一个字不同：编码后前 60 个字符完全相同（2026-12-13 踩过的坑）
    const longA = "车载快充车充线主会话亲自核对价格的第一次"; const longB = longA.slice(0, -1) + "二";
    const h1 = human(x.browser, x.tab, { site: SITE, task: longA });
    await h1.arrive();
    await h1.click(300, 400);
    const h2 = human(x.browser, x.tab, { site: SITE, task: longB });
    const h3 = human(x.browser, x.tab, { site: SITE, task: longA });
    check("同一个平台、名字很长的不同任务计数各记各的", h2.status().clicks === 0 && h3.status().clicks === 1, { 任务乙: h2.status().clicks, 任务甲: h3.status().clicks });
  } else if (scenario === "Y" || scenario === "Z") {
    // 第一次滚轮命令挂住（页面在翻页途中被切到了后台）
    const x = makeWorld({ hangFirstWheel: true });
    const h = human(x.browser, x.tab, { site: SITE });
    await h.arrive();
    try { await h.read(1); } catch (e) { /* 这里只关心后面的恢复 */ }
    const st = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "human-browse", "state.json"), "utf8")).global;
    check("滚轮挂住后，通道被标成卡住", (st.channelStuckUntil || 0) > Date.now(), st);
    const y = makeWorld(scenario === "Z" ? { noKeys: true } : {});
    const h2 = human(y.browser, y.tab, { site: SITE });
    await h2.arrive();
    const r = await h2.click(300, 400);
    const after = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "human-browse", "state.json"), "utf8")).global;
    if (scenario === "Y") {
      check("真卡住已过去时：一探就恢复，点击照常发出", r.delivered === true && y.st.clicks.length === 1, { r, sent: y.st.clicks.length });
      check("卡住的标记已清掉，记了 1 次恢复", !(after.channelStuckUntil > Date.now()) && !(after.wheelStuckUntil > Date.now()) && h2.status().recoveries === 1, { after, recoveries: h2.status().recoveries });
      const parts = await h2.read(1);
      check("恢复后翻页用的又是真实滚轮", parts.length >= 3 && parts.every((p) => p.ok && p.how === "wheel"), parts.map((p) => p.how + ":" + p.moved));
    } else {
      check("真卡住时：探不到就不发点击，返回 channel-stuck", r.delivered === false && r.why === "channel-stuck" && y.st.clicks.length === 0, { r, sent: y.st.clicks.length });
      check("卡住的标记保持不变", (after.channelStuckUntil || 0) > Date.now(), after);
    }
  } else if (scenario === "X") {
    const x = makeWorld();
    let getLock = null;
    x.browser.tabs.get = async () => { getLock = fs.existsSync(lockPath); return x.tab; };
    const mod = await import(pathToFileURL(MOD).href);
    const t = await mod.getTab(x.browser, x.tab.id);
    check("取回标签页时拿着回合锁，取完释放", getLock === true && t === x.tab && !fs.existsSync(lockPath), { 取的时候有锁: getLock });
  } else {
    const x = makeWorld();
    const h = human(x.browser, x.tab, { site: SITE });
    let newTabLock = null;
    x.browser.tabs.new = async () => { newTabLock = fs.existsSync(lockPath); const t2 = makeWorld().tab; t2.id = "T-new"; return t2; };
    const t2 = await h.openTab("https://example.com/second");
    check("开新标签页时拿着回合锁，开完释放", newTabLock === true && !fs.existsSync(lockPath), { 开的时候有锁: newTabLock });
    check("返回的是新标签页，网址已打开", !!t2 && t2.id === "T-new" && (await t2.url()).includes("second"));
    const mod = await import(pathToFileURL(MOD).href);
    const t3 = await mod.openTab(x.browser, "https://example.com/third");
    check("还没有 h 实例时也能用 openTab（引导代码里导入的那个）", !!t3 && (await t3.url()).includes("third") && !fs.existsSync(lockPath));
    let navLock = null;
    const origGoto = x.tab.goto; x.tab.goto = async (u) => { navLock = fs.existsSync(lockPath); await origGoto(u); };
    await h.nav("https://example.com/nav");
    check("导航时拿着回合锁", navLock === true && (await x.tab.url()).includes("nav"));
    let closeLock = null; x.tab.close = async () => { closeLock = fs.existsSync(lockPath); };
    await h.close();
    check("关标签页时拿着回合锁，关完释放", closeLock === true && !fs.existsSync(lockPath));
  }
}
const bad = out.filter((x) => !x).length;
console.log(bad ? `场景 ${scenario}：${bad} 项没过` : `场景 ${scenario}：全过`);
process.exit(bad ? 1 : 0);
