import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  answerMembers,
  buildCaptureCommand,
  buildCreateCommands,
  makeSetupPlan,
  parseGroupsOutput,
  parseProviderModelsOutput,
  selectGroupPair,
} from "../setup.mjs";

const groupsOutput = [
  "  Answer Pool             group/polish-bridge-answer  smart  codex/gpt-6-astra",
  "  Polish Pool             group/polish-bridge-editor  smart  antigravity/gemini-3.8-flash",
  "  Other Pool              group/polish-bridge-answer-2  order  codex/gpt-6-astra",
].join("\n");

test("parses native group identifiers without adopting nested members", () => {
  assert.deepEqual(parseGroupsOutput(groupsOutput), [
    { id: "polish-bridge-answer", name: "Answer Pool" },
    { id: "polish-bridge-editor", name: "Polish Pool" },
    { id: "polish-bridge-answer-2", name: "Other Pool" },
  ]);
});

test("parses currently exposed provider models for snapshot initialization", () => {
  const models = parseProviderModelsOutput([
    "✓ 8 models from chatgpt.com",
    "             codex/gpt-6.1-sol  GPT-6.1-Sol",
    "             codex/gpt-6-astra  GPT-6-Astra",
    "             codex/gpt-6.1-sol  duplicate",
    "             antigravity/gemini-3.8-flash  Gemini",
  ].join("\n"), "codex");
  assert.deepEqual(models, ["codex/gpt-6.1-sol", "codex/gpt-6-astra"]);
});

test("collision handling never reuses an unrelated group", () => {
  const pair = selectGroupPair([
    { id: "polish-bridge-answer", name: "Other Group" },
    { id: "unrelated", name: "答复润色桥 · 答复润色池" },
  ]);
  assert.deepEqual(pair, {
    reused: false,
    answer: { id: "polish-bridge-answer-2", name: "Answer Pool 2" },
    editor: { id: "polish-bridge-editor-2", name: "Polish Pool 2" },
  });
});

test("a saved pair is reused by stable id after display names change", () => {
  const pair = selectGroupPair([
    { id: "saved-answer", name: "用户改过的回答池" },
    { id: "saved-editor", name: "用户改过的润色池" },
  ], {
    answerGroupId: "saved-answer",
    editorGroupId: "saved-editor",
    answerGroupName: "旧回答池",
    editorGroupName: "旧润色池",
  });
  assert.equal(pair.reused, true);
  assert.equal(pair.answer.id, "saved-answer");
  assert.equal(pair.editor.id, "saved-editor");
  assert.equal(pair.answer.name, "用户改过的回答池");
});

test("auto capture uses a pattern while disabled capture uses a snapshot", () => {
  assert.deepEqual(answerMembers({ autoCapture: true, answerModels: ["codex/gpt-6-astra"] }),
    ["codex/*"]);
  assert.deepEqual(answerMembers({
    autoCapture: false,
    answerModels: ["codex/gpt-6-astra", "codex/gpt-6.1-sol", "codex/gpt-6-astra"],
  }), ["codex/gpt-6-astra", "codex/gpt-6.1-sol"]);
});

test("initialization commands create only unique ids and preserve the user's pool settings", () => {
  const commands = buildCreateCommands({
    answer: { id: "polish-bridge-answer-2", name: "Answer Pool 2" },
    editor: { id: "polish-bridge-editor-2", name: "Polish Pool 2" },
  }, {
    autoCapture: false,
    answerModels: ["codex/gpt-6-astra"],
    editorTarget: "antigravity/gemini-3.8-flash",
  });
  assert.deepEqual(commands[0], [
    "group", "add", "polish-bridge-answer-2", "models=codex/gpt-6-astra", "routing=smart",
  ]);
  assert.deepEqual(commands[2], [
    "group", "add", "polish-bridge-editor-2", "models=antigravity/gemini-3.8-flash", "routing=smart",
  ]);
});

test("changing the toggle changes only the auto capture pattern", () => {
  assert.deepEqual(buildCaptureCommand("polish-bridge-answer", true),
    ["group", "set", "polish-bridge-answer", "models+=codex/*"]);
  assert.deepEqual(buildCaptureCommand("polish-bridge-answer", false),
    ["group", "set", "polish-bridge-answer", "models-=codex/*"]);
});

test("setup plan stores stable targets and synchronizes an existing pair", () => {
  const plan = makeSetupPlan({
    groupsOutput: "  old answer  group/saved-answer  smart  codex/gpt-6-astra\n"
      + "  old editor  group/saved-editor  smart  antigravity/gemini-3.8-flash",
    modelsOutput: "  codex/gpt-6-astra  GPT-6-Astra",
    state: {
      answerGroupId: "saved-answer",
      editorGroupId: "saved-editor",
      autoCaptureAnswerModels: false,
    },
    autoCapture: true,
  });
  assert.equal(plan.pair.reused, true);
  assert.deepEqual(plan.create, []);
  assert.deepEqual(plan.sync, [["group", "set", "saved-answer", "models+=codex/*"]]);
  assert.deepEqual(plan.options, {
    answerTarget: "group/saved-answer",
    editorTarget: "group/saved-editor",
    autoCaptureAnswerModels: true,
  });
});

for (const initial of [null, { polishPrompt: "用户完整提示词。\n保留换行。", polishEffort: "high" }]) {
test(initial ? "rerunning setup preserves a saved prompt and unrelated plugin options"
  : "setup accepts a fresh installation with no saved plugin options", t => {
  const dir = mkdtempSync(join(tmpdir(), "polish-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, "magpie");
  const saved = join(dir, "options.json");
  writeFileSync(saved, JSON.stringify(initial));
  writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "groups") console.log("");
else if (args[0] === "provider") console.log("  codex/test-model  Test");
else if (args[0] === "plugin" && args[1] === "options") {
  if (args[3]) fs.writeFileSync(${JSON.stringify(saved)}, args[3]);
  else console.log(fs.readFileSync(${JSON.stringify(saved)}, "utf8"));
}
`, { mode: 0o755 });
  const run = spawnSync(process.execPath, [
    fileURLToPath(new URL("../setup.mjs", import.meta.url)),
    "--magpie", binary, "--state", join(dir, "state.json"), "--no-auto-capture",
  ], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const options = JSON.parse(readFileSync(saved, "utf8"));
  assert.equal(options.polishPrompt, initial?.polishPrompt);
  assert.equal(options.polishEffort, initial?.polishEffort);
  assert.equal(options.answerTarget, "group/polish-bridge-answer");
  assert.equal(options.editorTarget, "group/polish-bridge-editor");
});
}
