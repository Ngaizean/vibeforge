import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { DEFAULT_POLISH_PROMPT, DEFAULT_POLISH_PROMPT_NUMBERS, DEFAULT_POLISH_PROMPT_OFF } from "../prompt.mjs";

const source = readFileSync(new URL("../settings/settings.js", import.meta.url), "utf8");
const defaults = readFileSync(new URL("../settings/default-prompt.js", import.meta.url), "utf8");

async function openPanel(initial = {}, provider = "gpt-gemini-polish") {
  let stored = structuredClone(initial);
  const writes = [];
  const elements = new Map();
  for (const id of ["prompt-form", "guard-mode", "polish-prompt", "save-prompt", "reset-prompt", "prompt-status", "elsewhere"]) {
    elements.set(id, {
      value: "", hidden: true, disabled: true, textContent: "", dataset: {}, listeners: {},
      addEventListener(type, callback) { this.listeners[type] = callback; },
    });
  }
  const magpie = {
    ready: Promise.resolve(), context: provider ? { provider: { id: provider } } : {},
    options: {
      async get() { return structuredClone(stored); },
      async set(next) { stored = structuredClone(next); writes.push(stored); return structuredClone(stored); },
    },
  };
  const sandbox = { window: {}, magpie, TextEncoder,
    document: { getElementById: id => elements.get(id) } };
  runInNewContext(defaults, sandbox);
  await runInNewContext(source, sandbox);
  return {
    magpie, writes, el: id => elements.get(id),
    stored: () => stored,
    externalChange(next) { stored = { ...stored, ...next }; },
    async type(value) {
      elements.get("polish-prompt").value = value;
      await elements.get("polish-prompt").listeners.input();
    },
    async mode(value) {
      elements.get("guard-mode").value = value;
      await elements.get("guard-mode").listeners.change();
    },
    submit: () => elements.get("prompt-form").listeners.submit({ preventDefault() {} }),
    reset: () => elements.get("reset-prompt").listeners.click(),
  };
}

test("panel prefills the exact runtime default without saving on open", async () => {
  const panel = await openPanel();
  assert.equal(panel.el("guard-mode").value, "numbers");
  assert.equal(panel.el("polish-prompt").value, DEFAULT_POLISH_PROMPT_NUMBERS);
  assert.equal(panel.el("save-prompt").disabled, true);
  assert.equal(panel.el("prompt-form").hidden, false);
  assert.equal(panel.writes.length, 0);
});

test("the provider menu opens the same editor as a dedicated Magpie page", async () => {
  const page = await openPanel({ polishPrompt: "保存的全文。" }, null);
  assert.equal(page.el("prompt-form").hidden, false);
  assert.equal(page.el("polish-prompt").value, "保存的全文。");
  await page.type("修改后的全文。");
  await page.submit();
  assert.equal(page.stored().polishPrompts.numbers, "修改后的全文。");
  assert.equal(page.stored().polishPrompt, undefined);
});

test("panel persists a whole multiline replacement while preserving current route settings", async () => {
  const panel = await openPanel({ answerTarget: "group/old", polishEffort: "provider" });
  panel.externalChange({ answerTarget: "group/new", customOption: { enabled: true } });
  const prompt = "新提示词。\n\n保留缩进与空行。  \n";
  await panel.type(prompt);
  await panel.submit();
  assert.equal(panel.stored().polishPrompts.numbers, prompt);
  assert.equal(panel.stored().polishPrompt, undefined);
  assert.equal(panel.stored().answerTarget, "group/new");
  assert.equal(panel.stored().polishEffort, "provider");
  assert.deepEqual(panel.stored().customOption, { enabled: true });
  const reopened = await openPanel(panel.stored());
  assert.equal(reopened.el("polish-prompt").value, prompt);
  assert.match(panel.el("prompt-status").textContent, /^已保存/);
});

test("restore default edits the draft and only persists when Save is pressed", async () => {
  const panel = await openPanel({ polishPrompt: "定制提示词。", editorTarget: "group/editor" });
  await panel.reset();
  assert.equal(panel.el("polish-prompt").value, DEFAULT_POLISH_PROMPT_NUMBERS);
  assert.equal(panel.stored().polishPrompt, "定制提示词。");
  await panel.submit();
  assert.equal(panel.stored().polishPrompts.numbers, DEFAULT_POLISH_PROMPT_NUMBERS);
  assert.equal(panel.stored().polishPrompt, undefined);
  assert.equal(panel.stored().editorTarget, "group/editor");
});

test("failed save preserves the draft and offers retry without claiming success", async () => {
  const panel = await openPanel();
  panel.magpie.options.set = async () => { throw new Error("暂时无法保存"); };
  await panel.type("我的提示词。");
  await panel.submit();
  assert.equal(panel.el("polish-prompt").value, "我的提示词。");
  assert.equal(panel.el("save-prompt").disabled, false);
  assert.match(panel.el("prompt-status").textContent, /^保存失败/);
  assert.equal(panel.stored().polishPrompt, undefined);
});

test("each guard mode shows and saves its own prompt", async () => {
  const panel = await openPanel({
    guardMode: "off",
    polishPrompts: { full: "完整自定义。", off: "自由自定义。" },
  });
  assert.equal(panel.el("guard-mode").value, "off");
  assert.equal(panel.el("polish-prompt").value, "自由自定义。");
  await panel.mode("full");
  assert.equal(panel.el("polish-prompt").value, "完整自定义。");
  await panel.mode("numbers");
  assert.equal(panel.el("polish-prompt").value, DEFAULT_POLISH_PROMPT_NUMBERS);
  await panel.type("数字自定义。");
  await panel.submit();
  assert.equal(panel.stored().polishPrompts.full, "完整自定义。");
  assert.equal(panel.stored().polishPrompts.numbers, "数字自定义。");
  assert.equal(panel.stored().polishPrompts.off, "自由自定义。");
});

test("empty drafts and prompts edited in another window do not overwrite saved text", async () => {
  const panel = await openPanel();
  await panel.type(" \n");
  await panel.submit();
  assert.equal(panel.writes.length, 0);
  await panel.type("本窗口内容。");
  panel.externalChange({ polishPrompt: "另一窗口内容。" });
  await panel.submit();
  assert.equal(panel.writes.length, 0);
  assert.match(panel.el("prompt-status").textContent, /其他窗口修改/);
});

test("other providers have no editable prompt or options reads", async () => {
  const panel = await openPanel({}, "codex");
  assert.equal(panel.el("prompt-form").hidden, true);
  assert.equal(panel.el("elsewhere").hidden, false);
  assert.equal(panel.el("prompt-form").listeners.submit, undefined);
  assert.equal(panel.writes.length, 0);
});
