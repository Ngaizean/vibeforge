#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const SETUP_DEFAULTS = Object.freeze({
  answerProvider: "codex",
  answerPattern: "codex/*",
  editorTarget: "antigravity/gemini-3.8-flash",
  answerId: "polish-bridge-answer",
  editorId: "polish-bridge-editor",
  answerName: "Answer Pool",
  editorName: "Polish Pool",
});

const pluginDirectory = dirname(fileURLToPath(import.meta.url));

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function numbered(value, number) {
  return number === 1 ? value : `${value} ${number}`;
}

function numberedId(value, number) {
  return number === 1 ? value : `${value}-${number}`;
}

export function parseGroupsOutput(output) {
  const groups = [];
  for (const line of String(output).split(/\r?\n/)) {
    const reference = line.match(/\b(?:auto|group)\/([A-Za-z0-9][A-Za-z0-9._-]*)\b/);
    if (!reference) continue;
    const name = line.match(/^\s*(.*?)\s+(?:auto|group)\/\S+\s+\S+/)?.[1]?.trim() ?? "";
    groups.push({ id: reference[1], name });
  }
  return groups;
}

export function parseProviderModelsOutput(output, provider) {
  const prefix = `${provider}/`;
  const pattern = new RegExp(`^\\s*${escapeRegExp(prefix)}([^\\s]+)\\s+`);
  return [...new Set(String(output).split(/\r?\n/)
    .map(line => line.match(pattern)?.[0]?.trim().split(/\s+/)[0])
    .filter(Boolean))];
}

export function selectGroupPair(existingGroups, state = {}) {
  const byId = new Map(existingGroups.map(group => [group.id, group]));
  if (state.answerGroupId && state.editorGroupId &&
      byId.has(state.answerGroupId) && byId.has(state.editorGroupId)) {
    return {
      reused: true,
      answer: { id: state.answerGroupId, name: byId.get(state.answerGroupId).name || state.answerGroupName },
      editor: { id: state.editorGroupId, name: byId.get(state.editorGroupId).name || state.editorGroupName },
    };
  }

  const usedIds = new Set(existingGroups.map(group => group.id));
  const usedNames = new Set(existingGroups.map(group => group.name).filter(Boolean));
  for (let number = 1; ; number++) {
    const answer = {
      id: numberedId(SETUP_DEFAULTS.answerId, number),
      name: numbered(SETUP_DEFAULTS.answerName, number),
    };
    const editor = {
      id: numberedId(SETUP_DEFAULTS.editorId, number),
      name: numbered(SETUP_DEFAULTS.editorName, number),
    };
    if (![answer, editor].some(group => usedIds.has(group.id) || usedNames.has(group.name))) {
      return { reused: false, answer, editor };
    }
  }
}

export function answerMembers({ autoCapture, answerModels, answerPattern = SETUP_DEFAULTS.answerPattern }) {
  if (autoCapture) return [answerPattern];
  const models = [...new Set(answerModels ?? [])];
  if (!models.length) throw new Error("no-answer-models-found");
  return models;
}

export function buildCreateCommands(pair, { autoCapture, answerModels, editorTarget }) {
  const answer = answerMembers({ autoCapture, answerModels });
  return [
    ["group", "add", pair.answer.id, `models=${answer.join(",")}`, "routing=smart"],
    ["group", "set", pair.answer.id, `name=${pair.answer.name}`],
    ["group", "add", pair.editor.id, `models=${editorTarget}`, "routing=smart"],
    ["group", "set", pair.editor.id, `name=${pair.editor.name}`],
  ];
}

export function buildCaptureCommand(groupId, autoCapture, answerPattern = SETUP_DEFAULTS.answerPattern) {
  return ["group", "set", groupId, autoCapture ? `models+=${answerPattern}` : `models-=${answerPattern}`];
}

export function buildPluginOptions(pair, autoCapture) {
  return {
    answerTarget: `group/${pair.answer.id}`,
    editorTarget: `group/${pair.editor.id}`,
    autoCaptureAnswerModels: Boolean(autoCapture),
  };
}

export function defaultStatePath() {
  const configDirectory = process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie");
  return join(configDirectory, "gpt-gemini-polish.setup.json");
}

function readState(path) {
  if (!existsSync(path)) return {};
  try {
    const state = JSON.parse(readFileSync(path, "utf8"));
    return state && typeof state === "object" ? state : {};
  } catch {
    throw new Error(`invalid-setup-state:${path}`);
  }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function run(binary, args) {
  const result = spawnSync(binary, args, { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    const label = args[0] === "plugin" && args[1] === "options" && args.length > 3
      ? `${args.slice(0, 3).join(" ")} <options>` : args.join(" ");
    throw new Error(`magpie-command-failed:${label}${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout || "";
}

function parseArgs(argv) {
  const options = {
    autoCapture: undefined,
    dryRun: false,
    magpie: process.env.MAGPIE_BIN || "/Applications/magpie.app/Contents/MacOS/magpie",
    plugin: pluginDirectory,
    state: process.env.MAGPIE_POLISH_STATE || defaultStatePath(),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--auto-capture") options.autoCapture = true;
    else if (arg === "--no-auto-capture") options.autoCapture = false;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--magpie") options.magpie = argv[++i];
    else if (arg === "--plugin") options.plugin = argv[++i];
    else if (arg === "--state") options.state = argv[++i];
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown-option:${arg}`);
  }
  return options;
}

function help() {
  return [
    "初始化答复生成池和答复润色池",
    "",
    "用法：node setup.mjs [选项]",
    "",
    "选项：",
    "  --auto-capture      让答复池自动纳入以后新增的 Codex 模型",
    "  --no-auto-capture   只初始化当前已有的 Codex 模型（默认）",
    "  --dry-run           只显示计划，不修改 Magpie",
    "  --magpie <路径>     指定 Magpie 命令路径",
    "  --plugin <路径>     指定插件项目目录",
    "  --state <路径>      指定初始化状态文件",
  ].join("\n");
}

export function makeSetupPlan({ groupsOutput, modelsOutput, state = {}, autoCapture = false,
  editorTarget = SETUP_DEFAULTS.editorTarget }) {
  const groups = parseGroupsOutput(groupsOutput);
  const pair = selectGroupPair(groups, state);
  const answerModels = parseProviderModelsOutput(modelsOutput, SETUP_DEFAULTS.answerProvider);
  const create = pair.reused ? [] : buildCreateCommands(pair, { autoCapture, answerModels, editorTarget });
  const sync = pair.reused && state.autoCaptureAnswerModels !== undefined &&
    Boolean(state.autoCaptureAnswerModels) !== Boolean(autoCapture)
    ? [buildCaptureCommand(pair.answer.id, autoCapture)]
    : [];
  return {
    pair,
    answerModels,
    create,
    sync,
    options: buildPluginOptions(pair, autoCapture),
  };
}

function printCommands(commands) {
  for (const args of commands) console.log(["magpie", ...args].join(" "));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(help());
    return;
  }
  const state = readState(options.state);
  const autoCapture = options.autoCapture ?? Boolean(state.autoCaptureAnswerModels);
  const groupsOutput = run(options.magpie, ["groups"]);
  const modelsOutput = run(options.magpie, ["provider", "models", SETUP_DEFAULTS.answerProvider]);
  const plan = makeSetupPlan({
    groupsOutput,
    modelsOutput,
    state,
    autoCapture,
  });
  const allCommands = [...plan.create, ...plan.sync];

  console.log(`${plan.pair.reused ? "复用" : "准备使用"}答复生成池：${plan.pair.answer.name} (${plan.pair.answer.id})`);
  console.log(`${plan.pair.reused ? "复用" : "准备使用"}答复润色池：${plan.pair.editor.name} (${plan.pair.editor.id})`);
  console.log(`自动纳入后续 Codex 模型：${autoCapture ? "开" : "关"}`);
  if (options.dryRun) {
    printCommands(allCommands);
    console.log(`magpie plugin options ${options.plugin} ${JSON.stringify(plan.options)}`);
    return;
  }

  // Read before changing the groups; a failed read must not erase saved prompts.
  const savedOptions = JSON.parse(run(options.magpie, ["plugin", "options", options.plugin])) ?? {};
  if (!savedOptions || typeof savedOptions !== "object" || Array.isArray(savedOptions)) {
    throw new Error("invalid-plugin-options");
  }
  for (const args of allCommands) run(options.magpie, args);
  const nextState = {
    version: 1,
    answerGroupId: plan.pair.answer.id,
    answerGroupName: plan.pair.answer.name,
    editorGroupId: plan.pair.editor.id,
    editorGroupName: plan.pair.editor.name,
    autoCaptureAnswerModels: autoCapture,
  };
  saveState(options.state, nextState);
  run(options.magpie, ["plugin", "options", options.plugin, JSON.stringify({ ...savedOptions, ...plan.options })]);
  console.log("初始化完成。");
  console.log(`answerTarget = ${plan.options.answerTarget}`);
  console.log(`editorTarget = ${plan.options.editorTarget}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => {
    console.error(`初始化失败：${error.message}`);
    process.exitCode = 1;
  });
}
