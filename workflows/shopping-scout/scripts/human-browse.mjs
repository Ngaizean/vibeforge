// human-browse.mjs —— 网购参谋逛手的「人类化浏览」小工具
//
// 作用：让逛手用真实的输入（鼠标移动、点击、键盘、滚轮）浏览页面，并保持人类节奏。
// 只做行为层面的仿真：节奏、真实输入事件、数量上限、遇到验证就停。
// 不做也不允许做：改 UA / 指纹、过滑块或验证码、直调站内接口。
//
// 用法（在 browser-use 的引导代码之后；每次调用都是全新环境，每次都要重新加载）：
//   const { human } = await import(pathToFileURL(process.env.HOME + "/.agents/skills/shopping-scout/scripts/human-browse.mjs").href);
//   let h = human(browser, tab, { site: "京东" });
//   await h.arrive();                        // 页面打开后先「看」一会儿；是验证页会抛 [BLOCKED]
//   await h.read(2);                         // 像人一样往下看两屏
//   await h.clickText("全部评价");           // 鼠标先移过去，再点
//   const r = await h.clickHref("item.jd.com");   // 点页面上的链接；在京东、淘宝上会在新标签页打开
//   if (r.newTab) h = human(browser, r.newTab, { site: "京东" });   // 跟着切到新标签页
//   await h.read(1);                         // 在新标签页里继续看
//   await h.close();                         // 看完的商品页随手关掉，回列表页（h.backTo(列表页 id)）
//   await h.search("搜索框选择器", "厨房排插"); // 点搜索框、清掉旧词、填入新词、回车
//   h.status();                              // 当前计数和降级情况（写进档案用）
//
// 这个环境里实测到的限制（2026-12-12）：
// 1. 页面必须真正在显示，真实的滚动才有效。浏览器面板被关掉、或不在前台时，页面是隐藏的（不渲染），
//    滚轮和键盘带动的滚动动画不会推进：滚轮命令会一直等到 30 秒超时，之后 10~15 分钟内真实输入都送不到页面。
//    所以小工具每次翻页前先确认页面在渲染；不在渲染就改用脚本滚动并在 h.status() 里记数。
//    运行期间请把内置浏览器面板留在前台。
// 2. 真实的点击和按键只对「前台」标签页生效，发给后台标签页的会被丢掉（不会串到别的页面）。
//    所以每次真实输入前，工具先取一个「操作回合」（本机文件锁，五位逛手轮流通行），再把自己的标签页切到前台。
// 3. 通道卡住期间发出的输入不会消失，可能在恢复后「迟到」执行。所以卡住期间工具不发点击，只读页面或用脚本滚动。
// 4. 中文没法像人那样用输入法逐字打：搜索是点搜索框、清空、把词填进去、再按真实的回车。
//    能点页面上现成的关键词标签（热搜词、搜索发现、历史搜索）时优先点标签。
// 5. 鼠标移动一次要一秒以上，不要连续调。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = path.join(os.tmpdir(), "human-browse");
const LOCK = path.join(DIR, "turn.lock");
const STATE_FILE = path.join(DIR, "state.json"); // 只放全局状态（通道是否卡住）

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);
const ri = (a, b) => Math.round(rnd(a, b));

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { global: {} };
  }
}
// 先写临时文件再改名：别人任何时候读到的都是完整的一份，不会读到写了一半的
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + "." + Math.random().toString(36).slice(2, 8) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}
function saveState(s) {
  try {
    writeJsonAtomic(STATE_FILE, s);
  } catch {
    /* 状态写不进去不影响浏览 */
  }
}

// 验证页/拦截页的特征文字：出现任何一条就停手，交给主会话
const BLOCK_PATTERNS = [
  ["京东验证", "京东验证页"],
  ["请完成验证", "验证页"],
  ["请通过验证", "验证页"],
  ["拖动滑块", "滑块验证"],
  ["拖动下方滑块", "滑块验证"],
  ["滑动验证", "滑块验证"],
  ["请输入验证码", "验证码"],
  ["访问异常提示", "访问异常提示"],
  ["安全验证", "安全验证"],
  ["验证您是真人", "人机验证"],
];

class BlockedError extends Error {
  constructor(what) {
    super("[BLOCKED] 页面出现了「" + what + "」，已停手。不要点、不要拖、不要绕过，在返回里说明被拦在哪一步。");
    this.name = "BlockedError";
  }
}
class BudgetError extends Error {
  constructor(msg) {
    super("[BUDGET] " + msg);
    this.name = "BudgetError";
  }
}

class NotRenderingError extends Error {
  constructor() {
    super("[NOT-RENDERING] 页面没有在显示，重新打开浏览器面板后还是没开始渲染，真实的滚轮和键盘翻页用不了。停手：不要再翻页，把这个情况原样报给主会话，等主会话说继续再接着做。");
    this.name = "NotRenderingError";
  }
}

const DEFAULT_BUDGET = {
  maxNavigations: 45, // 打开页面次数（点开的也算）
  maxClicks: 90, // 真实点击次数
  maxScrolls: 260, // 翻页段数（滚一小段算一段）
  maxMinutes: 28, // 这个平台总共逛多久
};

// 取一个「操作回合」：本机文件锁。凡是会换前台的动作（切标签页、开新标签页、关标签页）和发真实输入，都要先拿到它；用完释放。
// 几位逛手并行时是轮流动作：别人正在滚轮翻页时，谁都不能把前台换掉，否则那一页会卡住
async function withLock(fn) {
  const t0 = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      fs.mkdirSync(LOCK);
      break;
    } catch {
      try {
        const st = fs.statSync(LOCK);
        if (Date.now() - st.mtimeMs > 90000) {
          fs.rmdirSync(LOCK);
          continue;
        }
      } catch {
        /* 锁刚好被释放，重试 */
      }
      if (Date.now() - t0 > 120000) throw new Error("[LOCK] 等了两分钟也没轮到操作回合");
      await sleep(ri(250, 700));
    }
  }
  const touch = () => {
    try {
      const now = new Date();
      fs.utimesSync(LOCK, now, now);
    } catch {
      /* ignore */
    }
  };
  touch();
  const timer = setInterval(touch, 5000);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    try {
      fs.rmdirSync(LOCK);
    } catch {
      /* ignore */
    }
  }
}

// 等页面可读：轮询 readyState
async function waitReadyTab(t, maxMs = 20000) {
  const t0 = Date.now();
  for (;;) {
    try {
      const rs = await Promise.race([t.playwright.evaluate(() => document.readyState), sleep(3000).then(() => null)]);
      if (rs === "interactive" || rs === "complete") return true;
    } catch {
      /* ignore */
    }
    if (Date.now() - t0 > maxMs) return false;
    await sleep(700);
  }
}

// 新开一个标签页并打开网址。拿着回合锁做：新标签页会成为前台，别人正在滚轮翻页时不能换前台
export async function openTab(browser, url) {
  return withLock(async () => {
    const t = await browser.tabs.new();
    try {
      await t.goto(url);
    } catch {
      /* 页面正在跳转时可能报错，下面等它可读 */
    }
    await waitReadyTab(t);
    return t;
  });
}

// 取回自己的标签页（每次调用开头用）。tabs.get 会把这个标签页切到前台，所以也拿着回合锁做，免得打断别人正在进行的滚轮翻页
export async function getTab(browser, id) {
  return withLock(() => browser.tabs.get(id));
}

export function human(browser, tab, opts = {}) {
  const site = opts.site || "未知平台";
  const budget = Object.assign({}, DEFAULT_BUDGET, opts.budget || {});
  // 计数按平台记在各自的状态文件里：每次调用都是全新环境，不落盘的话每次都从 0 开始，数量上限就不起作用；
  // 每个平台一个文件，是为了几个逛手同时跑时不会互相覆盖（共用一个文件时，后写的会把先写的冲掉）
  const NEW_COUNTERS = () => ({ clicks: 0, navs: 0, scrolls: 0, wheelBursts: 0, keyScrolls: 0, jsScrolls: 0, wheelHangs: 0, degradedClicks: 0, renderWaits: 0, panelReopens: 0, recoveries: 0, started: Date.now() });
  // 计数按「平台 + 任务」记（task 可不填）。同一个平台同一天跑第二个任务时不能接着上一个任务数，否则一上来就超时
  const SITE_FILE = path.join(DIR, "site-" + encodeURIComponent(site) + (opts.task ? "-" + encodeURIComponent(String(opts.task).trim().slice(0, 24)) : "") + ".json");
  let savedCounters = null;
  try {
    savedCounters = JSON.parse(fs.readFileSync(SITE_FILE, "utf8"));
  } catch {
    savedCounters = null;
  }
  // 上次的计数要同时满足：开始不到 6 小时，而且离上一次动作不到 60 分钟（隔了一个小时以上，就当成新任务从头数）
  const fresh = !!savedCounters && typeof savedCounters.started === "number" && Date.now() - savedCounters.started < 6 * 3600 * 1000 && Date.now() - (typeof savedCounters.lastSeen === "number" ? savedCounters.lastSeen : savedCounters.started) < 60 * 60 * 1000;
  const counters = fresh ? Object.assign(NEW_COUNTERS(), savedCounters) : NEW_COUNTERS();
  function saveCounters() {
    counters.lastSeen = Date.now();
    try {
      writeJsonAtomic(SITE_FILE, counters);
    } catch {
      /* ignore */
    }
  }
  let tabStuckUntil = 0; // 这个标签页暂时收不到真实按键的时刻（只影响它自己）
  // 页面没在显示（多半是浏览器面板被关掉了）时怎么办：
  //   "reopen"（默认）重新打开面板，等页面开始渲染，接着用真实滚轮；重新打开后还是不渲染就停下回报；
  //   "script" 等 3 秒还不渲染就退回脚本滚动，并在 status() 里记数。
  const scrollFallback = opts.fallbackScroll === "script" ? "script" : "reopen";
  let renderCheckedAt = 0; // 上一次确认「页面没在渲染」的时刻：一分钟内不再反复等

  // 读页面一律限时（实测偶发单条读页面命令挂 32 秒）：超时先等一等再试一次，仍不行就当这次没读到
  const evRaw = (fn, arg) => tab.playwright.evaluate(fn, arg);
  async function ev(fn, arg, { retries = 2, cap = 6000 } = {}) {
    let lastErr = null;
    for (let i = 0; i <= retries; i++) {
      try {
        return await Promise.race([evRaw(fn, arg), sleep(cap).then(() => { throw new Error("evaluate-timeout"); })]);
      } catch (e) {
        lastErr = e;
        if (i < retries) await sleep(i === 0 ? 1500 : 4000);
      }
    }
    throw lastErr;
  }
  const scrollY = () => ev(() => window.scrollY);
  const norm = (s) => (s || "").replace(/\s+/g, "");

  async function tabIds() {
    const [c, u] = await Promise.all([browser.tabs.list(), browser.user.openTabs()]);
    return { controlled: c.map((t) => t.id), user: u.map((t) => t.id), userInfos: u };
  }

  // 页面里的「输入探针」：只读的监听，记下最近一次真实输入是什么、什么时候到的
  async function installProbe() {
    try {
      await ev(() => {
        if (window.__hbProbe) return;
        const p = (window.__hbProbe = { last: {} });
        for (const t of ["wheel", "mousedown", "keydown", "mousemove"]) {
          window.addEventListener(t, (e) => { p.last[t] = { trusted: e.isTrusted, dy: e.deltaY || 0, t: Math.round(performance.now()) }; }, { passive: true, capture: true });
        }
      });
    } catch {
      /* 页面正在跳转时装不上，下次再装 */
    }
  }
  async function probe(type) {
    try {
      return await ev((t) => {
        const x = window.__hbProbe && window.__hbProbe.last[t];
        return x ? { trusted: x.trusted, dy: x.dy, age: Math.round(performance.now() - x.t) } : null;
      }, type);
    } catch {
      return null;
    }
  }

  // 遇到验证就停
  async function checkBlocked() {
    const hit = await ev((pats) => {
      const t = (document.title || "") + "\n" + (document.body ? document.body.innerText.slice(0, 2500) : "");
      for (const [k, name] of pats) if (t.indexOf(k) >= 0) return name;
      return null;
    }, BLOCK_PATTERNS);
    if (hit) throw new BlockedError(hit);
  }

  function checkBudget(kind) {
    const mins = (Date.now() - counters.started) / 60000;
    if (mins > budget.maxMinutes) throw new BudgetError("这个平台已经逛了 " + Math.round(mins) + " 分钟，该收尾写档案了");
    if (kind === "nav" && counters.navs >= budget.maxNavigations) throw new BudgetError("打开的页面太多（" + counters.navs + " 个），别再开新页面");
    if (kind === "click" && counters.clicks >= budget.maxClicks) throw new BudgetError("点击次数用完（" + counters.clicks + " 次）");
    if (kind === "scroll" && counters.scrolls >= budget.maxScrolls) throw new BudgetError("翻页次数用完（" + counters.scrolls + " 次）");
  }

  // 取一个回合，并把自己的标签页切到前台
  async function withTurn(fn) {
    return withLock(async () => {
      const list = await browser.tabs.list();
      const me = list.find((t) => t.id === tab.id);
      if (!me) throw new Error("[TAB] 标签页不见了，按规程重新 tabs.list() 并找回自己的页");
      if (!me.active) await browser.tabs.get(tab.id);
      return fn();
    });
  }

  // 真实输入通道通不通：按一下 Shift（无害），看页面有没有收到真实的按键
  async function channelOk(maxWaitMs) {
    const t0 = Date.now();
    for (;;) {
      const before = await probe("keydown");
      try {
        await tab.cua.keypress({ keys: ["Shift"] });
      } catch {
        /* 通道卡住时可能报错，按没送到处理 */
      }
      await sleep(320);
      const k = await probe("keydown");
      if (k && k.trusted && k.age < 2500 && (!before || k.age < before.age)) return true;
      if (Date.now() - t0 > maxWaitMs) return false;
      await sleep(ri(12000, 18000));
    }
  }

  // 等滚动停下来
  async function settle(maxMs = 2600) {
    let last = await scrollY();
    const t0 = Date.now();
    let same = 0;
    while (Date.now() - t0 < maxMs) {
      await sleep(150);
      const cur = await scrollY();
      if (Math.abs(cur - last) < 0.5) {
        same += 1;
        if (same >= 3) return cur;
      } else {
        same = 0;
      }
      last = cur;
    }
    return last;
  }

  // 页面醒着吗：可见并且在渲染。滚轮、键盘带动的滚动动画要靠渲染帧推进；
  // 浏览器面板没显示时页面是隐藏的，动画不动，滚轮命令会一直等到超时。
  let awakeCache = { at: 0, value: false };
  async function awake() {
    if (Date.now() - awakeCache.at < 1500) return awakeCache.value;
    let value = false;
    try {
      value = await Promise.race([
        ev(() => new Promise((res) => {
          let done = false;
          requestAnimationFrame(() => { done = true; res(document.visibilityState === "visible"); });
          setTimeout(() => { if (!done) res(false); }, 500);
        })),
        sleep(2500).then(() => false),
      ]);
    } catch {
      value = false;
    }
    awakeCache = { at: Date.now(), value };
    return value;
  }

  // 浏览器面板显示着没有：true / false；这个内置浏览器没有「可见性」能力时是 null
  async function paneVisible() {
    try {
      const cap = browser.capabilities && (await browser.capabilities.get("visibility"));
      return cap && typeof cap.get === "function" ? !!(await cap.get()) : null;
    } catch {
      return null;
    }
  }
  // 重新打开浏览器面板。面板被关掉时页面不渲染，真实的滚轮和键盘翻页都用不了；重新打开后页面就开始出帧
  async function reopenPanel() {
    counters.panelReopens += 1;
    try {
      const cap = browser.capabilities && (await browser.capabilities.get("visibility"));
      if (!cap || typeof cap.set !== "function") return false;
      await cap.set(true);
      return true;
    } catch {
      return false;
    }
  }

  // 等页面开始渲染：取一个回合、把自己的标签页放在前台，等到有渲染帧为止（刚切到前台的页面要一点时间才开始出帧）
  async function waitForRender(maxMs) {
    return withTurn(async () => {
      const t0 = Date.now();
      for (;;) {
        awakeCache.at = 0; // 不用缓存，每次都现测
        if (await awake()) return true;
        if (Date.now() - t0 > maxMs) return false;
        await sleep(500);
      }
    });
  }

  const channelStuck = () => (loadState().global.channelStuckUntil || 0) > Date.now();
  const wheelStuck = () => (loadState().global.wheelStuckUntil || 0) > Date.now();

  // 通道被标成「卡住」时，用一个无害的 Shift 探一下：页面收到了就说明已经恢复，把卡住的标记清掉。
  // 以前一卡就让所有逛手等 11~15 分钟；实测多数时候只是页面在翻页途中被切到了后台，回到前台后输入马上就通。
  // 探不到就保持卡住的标记（真卡住时发出的点击可能迟到执行，不能发）。Shift 迟到了也无害
  async function recoverChannel() {
    if (!channelStuck() && !wheelStuck()) return true;
    if (!(await awake())) return false;
    const before = await probe("keydown");
    await Promise.race([tab.cua.keypress({ keys: ["Shift"] }).catch(() => {}), sleep(5000)]);
    await sleep(320);
    const k = await probe("keydown");
    const ok = !!(k && k.trusted && k.age < 7500 && (!before || k.age < before.age));
    if (ok) {
      const st = loadState();
      st.global.channelStuckUntil = 0;
      st.global.wheelStuckUntil = 0;
      saveState(st);
      counters.recoveries += 1;
    }
    return ok;
  }
  const markStuck = (channelMs, wheelMs) => {
    const st = loadState();
    st.global.channelStuckUntil = Date.now() + channelMs;
    st.global.wheelStuckUntil = Date.now() + wheelMs;
    saveState(st);
  };

  // 用真实滚轮拨一下（px 是想滚的像素，正数向下）。
  // 通道卡住时不发：卡住期间发出的输入不会消失，可能在恢复后「迟到」执行。
  async function wheelBurst(px) {
    if (channelStuck() || wheelStuck()) {
      // 先探一下是不是已经恢复了
      if (!(await recoverChannel())) return { ok: false, why: channelStuck() ? "channel-stuck" : "wheel-known-stuck" };
    }
    if (!(await awake())) return { ok: false, why: "page-not-rendering" };
    await installProbe(); // 没调过 arrive() 时页面里还没有探针：先装上，不然滚轮发出去了也没法确认，会被误判成没送到
    await settle();
    const y0 = await scrollY();
    let done = false;
    let err = null;
    // 实测（2026-12-12）：参数 n 会变成 deltaY = 2n 的真实滚轮事件，页面实际滚动约 1.57n 像素
    const param = Math.max(1, Math.round(Math.abs(px) * 0.64)) * Math.sign(px);
    const p = tab.cua
      .scroll({ x: ri(420, 760), y: ri(260, 460), scrollX: 0, scrollY: param })
      .then(() => {
        done = true;
      })
      .catch((e) => {
        done = true;
        err = e;
      });
    await Promise.race([p, sleep(6000)]);
    if (!done) {
      // 卡住了：这段时间不再用滚轮，真实输入也会被堵一阵
      markStuck(11 * 60 * 1000, 15 * 60 * 1000);
      counters.wheelHangs += 1;
      return { ok: false, why: "wheel-hung" };
    }
    await settle(2000);
    const w = await probe("wheel");
    const moved = Math.round((await scrollY()) - y0);
    counters.wheelBursts += 1;
    counters.scrolls += 1;
    if (err || !w || !w.trusted || w.age > 6000) return { ok: false, why: "wheel-not-delivered" + (err ? ":" + String(err.message || err).slice(0, 60) : "") };
    return { ok: true, moved, how: "wheel" };
  }

  // 用键盘翻（也是真实输入）：小段用方向键，大段用 PageDown
  async function keyScroll(px) {
    if (channelStuck()) return { ok: false, why: "channel-stuck" };
    if (!(await awake())) return { ok: false, why: "page-not-rendering" };
    await installProbe();
    const y0 = await scrollY();
    const vh = await ev(() => window.innerHeight);
    const down = px > 0;
    const n = Math.min(30, Math.max(1, Math.round(Math.abs(px) / 40)));
    let how;
    if (Math.abs(px) > vh * 0.6) {
      try {
        await tab.cua.keypress({ keys: [down ? "PageDown" : "PageUp"] });
      } catch {
        /* 下方按没送到处理 */
      }
      how = down ? "PageDown" : "PageUp";
    } else {
      for (let i = 0; i < n; i++) {
        try {
          await tab.cua.keypress({ keys: [down ? "ArrowDown" : "ArrowUp"] });
        } catch {
          break;
        }
        await sleep(ri(70, 150));
      }
      how = (down ? "ArrowDown×" : "ArrowUp×") + n;
    }
    await sleep(500);
    await settle(2000);
    const k = await probe("keydown");
    const moved = Math.round((await scrollY()) - y0);
    counters.keyScrolls += 1;
    counters.scrolls += 1;
    if (!k || !k.trusted || k.age > 6000) return { ok: false, why: "key-not-delivered" };
    return { ok: true, moved, how };
  }

  // 退而求其次：脚本滚动（不是真实输入），只在真实输入都送不到时用
  async function jsScroll(px) {
    const y0 = await scrollY();
    await ev((dy) => window.scrollBy({ top: dy, left: 0, behavior: (document.visibilityState === "visible" ? "smooth" : "instant") }), px);
    await sleep(ri(500, 900));
    await settle();
    counters.jsScrolls += 1;
    counters.scrolls += 1;
    return { ok: true, moved: Math.round((await scrollY()) - y0), how: "script" };
  }

  // 滚动 px 像素（真实滚轮 → 键盘 → 脚本），每一段之间像人一样停一下
  async function scrollBy(px, { allowJs = true } = {}) {
    checkBudget("scroll");
    await checkBlocked();
    let remaining = px;
    const parts = [];
    let dull = 0; // 连续几段几乎没动（到底了，或内容还在加载）
    while (Math.abs(remaining) > 8) {
      // 读的时候一小段一小段滚（110~200 像素）；只是路过一大段不看的（比如京东商品页有一万多像素长）就一次拨多一点
      const step = Math.abs(remaining) > 2500 ? ri(520, 860) : ri(110, 200);
      const part = Math.abs(remaining) > step ? step * Math.sign(remaining) : remaining;
      remaining -= part;
      let r;
      await withTurn(async () => {
        r = await wheelBurst(part);
        if (!r.ok && r.why === "wheel-hung") r = { ok: false, why: "channel-stuck" };
        else if (!r.ok && r.why === "wheel-known-stuck") r = await keyScroll(part);
      });
      // 页面没在渲染：一分钟里只处理一次（刚切到前台的页面要一点时间才出帧，先稍等）
      if (!r.ok && r.why === "page-not-rendering" && Date.now() - renderCheckedAt > 60000) {
        counters.renderWaits += 1;
        renderCheckedAt = Date.now();
        if (scrollFallback === "reopen") {
          // 多半是浏览器面板被关掉了：重新打开，等页面开始出帧，接着用真实滚轮
          if (!(await waitForRender(1500))) {
            await reopenPanel();
            if (await waitForRender(15000)) r = await withTurn(async () => wheelBurst(part));
          }
        } else if (await waitForRender(3000)) r = await withTurn(async () => wheelBurst(part));
      }
      // 默认（reopen）：重新打开面板后还是不渲染就停下，不用脚本滚动
      if (!r.ok && r.why === "page-not-rendering" && scrollFallback === "reopen") {
        saveCounters();
        throw new NotRenderingError();
      }
      // 页面没在渲染、或真实输入送不到：改用脚本滚动（记进 h.status() 的 scriptScrolls）
      if (!r.ok && allowJs && r.why !== "channel-stuck") r = await jsScroll(part);
      parts.push(r);
      saveCounters();
      if (!r.ok) break;
      // 几乎没动：多半已经到底或者下面的内容还没加载出来，等一等再试，连续三次就停
      if (Math.abs(r.moved) < Math.abs(part) * 0.4) {
        dull += 1;
        if (dull >= 3) break;
        await sleep(ri(1500, 3000));
      } else {
        dull = 0;
      }
      // 两段之间像人读一行一样停一下
      await sleep(r.how === "script" ? ri(500, 1100) : ri(900, 2000));
    }
    return parts;
  }

  // 等页面可读：轮询 readyState，不用 waitForLoadState（刚弹出的新标签页上调用它会挂 32 秒）
  async function waitReady(t, maxMs = 20000) {
    const t0 = Date.now();
    for (;;) {
      try {
        const rs = await Promise.race([t.playwright.evaluate(() => document.readyState), sleep(3000).then(() => null)]);
        if (rs === "interactive" || rs === "complete") return true;
      } catch {
        /* ignore */
      }
      if (Date.now() - t0 > maxMs) return false;
      await sleep(700);
    }
  }

  // 点击之后看看有没有弹出新的标签页（京东、淘宝的商品页会在新标签页打开）
  async function findNewTab(before, hrefHint) {
    await sleep(ri(900, 1600));
    let after = await tabIds();
    const fresh = (id) => !before.controlled.includes(id) && !before.user.includes(id);
    for (let i = 0; i < 3; i++) {
      const c = after.controlled.find((id) => fresh(id));
      if (c) {
        try {
          const nt = await browser.tabs.get(c);
          const u = await nt.url();
          if (hrefHint && !(u || "").includes(hrefHint)) return null;
          return nt;
        } catch {
          /* ignore */
        }
      }
      const info = after.userInfos.find((t) => fresh(t.id) && (!hrefHint || (t.url || "").includes(hrefHint)));
      if (info) {
        try {
          return await browser.user.claimTab(info);
        } catch {
          /* ignore */
        }
      }
      await sleep(800);
      after = await tabIds();
    }
    return null;
  }

  const api = {
    // 页面打开后：装探针、看一眼有没有验证、先读一会儿
    async arrive() {
      await installProbe();
      await checkBlocked();
      await sleep(ri(1300, 3400));
    },

    // 打开网址（直接导航）。能用 clickSel / clickHref 从页面上点进去就别用它
    async nav(url) {
      checkBudget("nav");
      counters.navs += 1;
      saveCounters();
      // 导航也在回合里做：先把自己的标签页切到前台，别人的滚轮翻页不会被打断
      await withTurn(async () => {
        try {
          await tab.goto(url);
        } catch {
          /* 页面正在跳转时可能报错，下面等它可读 */
        }
      });
      await waitReady(tab);
      await api.arrive();
    },

    // 像人一样往下看 screens 屏：每屏分几段滚，滚完停一下「读」
    async read(screens = 1) {
      const vh = await ev(() => window.innerHeight);
      const out = [];
      for (let s = 0; s < screens; s++) {
        const parts = await scrollBy(Math.round(vh * rnd(0.78, 0.92)));
        out.push(...parts);
        if (parts.length && !parts[parts.length - 1].ok) break;
        // 读这一屏
        await sleep(ri(1600, 4200));
        // 偶尔往回看一点
        if (s > 0 && Math.random() < 0.12) out.push(...(await scrollBy(-ri(60, 140))));
      }
      return out;
    },

    // 滚到某个位置附近
    async scrollTo(y) {
      const cur = await scrollY();
      if (Math.abs(y - cur) < 40) return [];
      return scrollBy(y - cur);
    },

    // 找元素中心（只读定位）。给 sel 就按选择器找；给 text 就按文字找（includes 为 true 时包含即可）
    async locate(sel, { text, includes = false, index = 0 } = {}) {
      return ev(
        ({ sel, text, includes, index }) => {
          const norm = (s) => (s || "").replace(/\s+/g, "");
          let els = sel ? Array.from(document.querySelectorAll(sel)) : Array.from(document.querySelectorAll("a,button,span,div,li,label,i,em,p,h1,h2,h3,h4,strong,b"));
          if (text !== undefined && text !== null) {
            const nt = norm(text);
            els = els.filter((e) => {
              const whole = norm(e.textContent);
              const own = norm(Array.from(e.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join(""));
              const t = own || whole;
              return includes ? t.indexOf(nt) >= 0 && whole.length <= nt.length + 80 : t === nt;
            });
          }
          const vis = els.filter((e) => {
            const r = e.getBoundingClientRect();
            if (r.width < 4 || r.height < 4) return false;
            const cs = getComputedStyle(e);
            return cs.visibility !== "hidden" && cs.display !== "none" && cs.pointerEvents !== "none";
          });
          const list = vis.length ? vis : els;
          const inView = list.filter((e) => {
            const r = e.getBoundingClientRect();
            return r.top >= 0 && r.bottom <= window.innerHeight;
          });
          const pool = inView.length ? inView : list;
          const e = pool[Math.min(index, pool.length - 1)];
          if (!e) return null;
          const r = e.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), vw: window.innerWidth, vh: window.innerHeight, n: pool.length, inView: inView.length > 0, tag: e.tagName, href: (e.href || e.closest && e.closest("a") ? (e.href || e.closest("a").href) : "") || "", label: norm(e.textContent).slice(0, 30) };
        },
        { sel: sel || null, text: text === undefined ? null : text, includes, index }
      );
    },

    // 把元素滚进视野（用真实滚动，不用 scrollIntoView）
    async bringIntoView(center) {
      const vh = await ev(() => window.innerHeight);
      const cur = await scrollY();
      if (center.y >= vh * 0.12 && center.y <= vh * 0.88) return [];
      return api.scrollTo(Math.round(cur + center.y - vh * rnd(0.35, 0.6)));
    },

    // 真实点击：鼠标先自然地移过去，停一下，再点；确认页面真的收到了
    async clickRaw(x, y, { verify = true, hrefHint = "" } = {}) {
      checkBudget("click");
      await checkBlocked();
      // 通道卡住期间不发点击（迟到的点击可能落在不该点的地方）。先探一下是不是已经恢复了，没恢复就返回 channel-stuck
      return withTurn(async () => {
        // 通道被标成卡住时先探一下；探通了就当作下面的通道探测已通过（刚按过键，紧接着再按一次会分不清是不是新收到的）
        const recovered = (channelStuck() || wheelStuck()) ? await recoverChannel() : false;
        if ((channelStuck() || wheelStuck()) && !recovered) {
          counters.degradedClicks += 1;
          return { delivered: false, why: "channel-stuck" };
        }
        if (Date.now() < tabStuckUntil) {
          counters.degradedClicks += 1;
          return { delivered: false, why: "channel-stuck" };
        }
        // 没调过 arrive() 时页面里还没有探针：先装上
        await installProbe();
        // 探一下通道：按一下 Shift（无害），页面要收到真实的按键才继续
        const kb = recovered ? null : await probe("keydown");
        const ka = recovered ? { trusted: true, age: 0 } : (async () => {
          try {
            await tab.cua.keypress({ keys: ["Shift"] });
          } catch {
            /* ignore */
          }
          await sleep(320);
          return probe("keydown");
        })();
        const got = await ka;
        if (!(got && got.trusted && got.age < 2500 && (!kb || got.age < kb.age))) {
          // 探针没送到：这个页面暂时收不到真实按键。只给这个标签页记 30 秒，不连累别的逛手
          tabStuckUntil = Date.now() + 30000;
          counters.degradedClicks += 1;
          return { delivered: false, why: "channel-stuck" };
        }
        const before = await tabIds();
        const url0 = await tab.url();
        await tab.cua.move({ x: x + ri(-36, 36), y: y + ri(-26, 26) });
        await sleep(ri(160, 420));
        await tab.cua.move({ x: x + ri(-3, 3), y: y + ri(-2, 2) });
        await sleep(ri(140, 420));
        let ok = false;
        for (let attempt = 0; attempt < 2 && !ok; attempt++) {
          await tab.cua.click({ x: x + ri(-2, 2), y: y + ri(-2, 2) });
          await sleep(ri(380, 900));
          counters.clicks += 1;
          const m = await probe("mousedown");
          ok = !verify || (!!m && m.trusted && m.age < 5000);
          if (!ok) {
            // 没收到：多半是刚才被别的逛手抢了前台，重新切回前台再试一次
            await browser.tabs.get(tab.id);
            await sleep(ri(400, 900));
          }
        }
        if (!ok) {
          counters.degradedClicks += 1;
          return { delivered: false, why: "not-delivered" };
        }
        const nt = await findNewTab(before, hrefHint);
        // 只有真的换了页面（网址变了，或者弹出了新标签页）才算一次「打开页面」
        const url1 = await tab.url();
        if (nt || (url1 || "") !== (url0 || "")) counters.navs += 1;
        if (!nt) return { delivered: true };
        await waitReady(nt);
        return { delivered: true, newTab: nt, newTabId: nt.id };
      });
    },

    async click(x, y, opts) {
      try {
        return await api.clickRaw(x, y, opts);
      } finally {
        saveCounters();
      }
    },

    async clickAt(sel, options = {}) {
      let c = await api.locate(sel, options);
      if (!c) return { delivered: false, why: "not-found" };
      if (!c.inView) {
        await api.bringIntoView(c);
        await sleep(ri(500, 1200));
        c = await api.locate(sel, options);
        if (!c) return { delivered: false, why: "not-found" };
      }
      const hrefHint = options.hrefHint !== undefined ? options.hrefHint : "";
      const r = await api.click(c.x, c.y, { hrefHint });
      return Object.assign({ target: c.label }, r);
    },
    clickSel(sel, options = {}) {
      return api.clickAt(sel, options);
    },
    clickText(text, options = {}) {
      return api.clickAt(null, Object.assign({}, options, { text, includes: !!options.includes, index: options.index || 0 }));
    },
    clickHref(part, options = {}) {
      return api.clickAt('a[href*="' + part + '"]', Object.assign({}, options, { hrefHint: part }));
    },

    // 搜索：点搜索框、清掉原来的词、填入新词、回车
    async search(sel, text) {
      checkBudget("nav");
      const box = await api.locate(sel);
      if (!box) return { delivered: false, why: "search-box-not-found" };
      const r = await api.click(box.x, box.y, { verify: true, hrefHint: "\u0000" });
      if (!r.delivered) return r;
      await withTurn(async () => {
        // 全选 + 删除，清掉搜索框里原来的词（真实按键）
        for (const keys of [["Meta", "a"], ["Backspace"]]) {
          try {
            await tab.cua.keypress({ keys });
          } catch {
            /* ignore */
          }
          await sleep(ri(200, 450));
        }
        const left = await ev((s) => { const i = document.querySelector(s); return i ? i.value : ""; }, sel);
        if (left) {
          // 全选没生效，逐个字符退格删除（最多 40 下）
          for (let i = 0; i < Math.min(40, left.length + 1); i++) {
            try {
              await tab.cua.keypress({ keys: ["Backspace"] });
            } catch {
              break;
            }
            await sleep(ri(60, 140));
          }
        }
        let left2 = await ev((s) => { const i = document.querySelector(s); return i ? i.value : ""; }, sel);
        if (left2) {
          // 键盘清空没生效（页面在后台时按键可能送不到）：直接把搜索框清空
          try {
            await tab.playwright.locator(sel).fill("");
          } catch {
            /* ignore */
          }
          left2 = await ev((s) => { const i = document.querySelector(s); return i ? i.value : ""; }, sel);
        }
        r.cleared = left2 === "";
        await sleep(ri(250, 600));
        try {
          await tab.playwright.locator(sel).type(text, { delay: ri(110, 240) });
        } catch (e) {
          r.why = "type-failed: " + String(e.message || e).slice(0, 60);
        }
        await sleep(ri(500, 1300));
        try {
          await tab.cua.keypress({ keys: ["Enter"] });
        } catch {
          /* ignore */
        }
      });
      counters.navs += 1;
      await sleep(ri(1500, 3000));
      await waitReady(tab);
      await installProbe();
      await checkBlocked();
      saveCounters();
      return r; // 带着 cleared（搜索框有没有清干净）一起返回
    },

    // 回到列表页（商品页在新标签页打开之后）
    async backTo(tabId) {
      return withTurn(async () => {
        await browser.tabs.get(tabId);
        await sleep(ri(500, 1400));
      });
    },

    // 关掉当前标签页（关掉后前台会换给别的标签页，所以也在回合里做）
    async close() {
      try {
        await withLock(() => tab.close());
      } catch {
        /* ignore */
      }
    },

    // 新开一个自己的标签页并打开网址（在回合里做）
    openTab(url) {
      return openTab(browser, url);
    },

    // 页面现在在不在渲染（也就是浏览器面板有没有显示）。派逛手之前，主会话先用它确认面板是显示着的
    async rendering() {
      awakeCache.at = 0;
      return withTurn(async () => {
        const frames = await ev(() => new Promise((res) => {
          let n = 0;
          const t0 = performance.now();
          const tick = () => { n++; if (performance.now() - t0 < 800) requestAnimationFrame(tick); else res(n); };
          requestAnimationFrame(tick);
          setTimeout(() => res(n), 1500);
        }));
        return { ok: frames > 0, frames, visibility: await ev(() => document.visibilityState), pane: await paneVisible() };
      });
    },

    // 重新打开浏览器面板，并回报页面现在在不在渲染
    async showPanel() {
      await reopenPanel();
      return api.rendering();
    },

    // 给档案用的状态
    status() {
      const mins = Math.round((Date.now() - counters.started) / 60000);
      return {
        site,
        minutes: mins,
        navigations: counters.navs,
        clicks: counters.clicks,
        scrollParts: counters.scrolls,
        wheelBursts: counters.wheelBursts,
        keyScrolls: counters.keyScrolls,
        scriptScrolls: counters.jsScrolls,
        wheelHangs: counters.wheelHangs,
        renderWaits: counters.renderWaits,
        panelReopens: counters.panelReopens,
        recoveries: counters.recoveries,
        clicksNotDelivered: counters.degradedClicks,
        realInput: counters.jsScrolls === 0 && counters.degradedClicks === 0 ? "全部是真实输入" : "部分退回了脚本操作（见各项计数）",
      };
    },
    // 给调试用
    _internals: { withTurn, channelOk, wheelBurst, keyScroll, jsScroll, scrollY, probe, settle, checkBlocked },
  };
  return api;
}
