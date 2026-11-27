/* global magpie */
(async () => {
  const form = document.getElementById("prompt-form");
  const modeSelect = document.getElementById("guard-mode");
  const editor = document.getElementById("polish-prompt");
  const save = document.getElementById("save-prompt");
  const reset = document.getElementById("reset-prompt");
  const status = document.getElementById("prompt-status");
  const defaults = window.answerPolishDefaultPrompts ?? {
    full: window.answerPolishDefaultPrompt,
  };
  const modes = new Set(["full", "numbers", "off"]);
  let savedPrompt;
  let savedMode;
  let busy = false;

  function tell(text, error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
  }
  function modeOf(options) {
    return modes.has(options.guardMode) ? options.guardMode : "numbers";
  }
  function defaultPromptOf(mode) {
    return defaults[mode] ?? defaults.full;
  }
  function validModePrompts(options) {
    const prompts = options.polishPrompts;
    if (prompts === undefined) return undefined;
    if (!prompts || typeof prompts !== "object" || Array.isArray(prompts)) {
      throw new Error("已保存的分档提示词不是对象，请检查插件选项。");
    }
    for (const value of Object.values(prompts)) {
      if (typeof value !== "string") throw new Error("已保存的分档提示词包含非文本值，请检查插件选项。");
    }
    return prompts;
  }
  function promptOf(options, mode) {
    const prompts = validModePrompts(options);
    const text = prompts?.[mode] ??
      (prompts === undefined ? options.polishPrompt : undefined) ?? defaultPromptOf(mode);
    if (typeof text !== "string") throw new Error("已保存的提示词不是文本，请检查插件选项。");
    return text;
  }
  function controls() {
    modeSelect.disabled = busy;
    editor.disabled = busy;
    save.disabled = busy || editor.value === savedPrompt || !editor.value.trim();
    reset.disabled = busy || editor.value === defaultPromptOf(savedMode);
  }
  function showMode(mode, options) {
    savedMode = mode;
    savedPrompt = promptOf(options, mode);
    modeSelect.value = mode;
    editor.value = savedPrompt;
    controls();
  }

  try {
    await magpie.ready;
    if (magpie.context.provider && magpie.context.provider.id !== "gpt-gemini-polish") {
      document.getElementById("elsewhere").hidden = false;
      status.hidden = true;
      return;
    }
    form.hidden = false;
    const options = await magpie.options.get();
    showMode(modeOf(options), options);
    tell(`当前是 ${savedMode} 档。点击“保存提示词”保存此处的修改。`);
  } catch (error) {
    tell(`读取失败：${error.message}`, true);
    return;
  }

  modeSelect.addEventListener("change", async () => {
    if (busy) return;
    if (editor.value !== savedPrompt) {
      modeSelect.value = savedMode;
      tell("当前提示词有未保存的修改，请先保存或恢复默认。", true);
      return;
    }
    try {
      const latest = await magpie.options.get();
      const mode = modes.has(modeSelect.value) ? modeSelect.value : modeOf(latest);
      showMode(mode, latest);
      tell(`当前是 ${savedMode} 档。点击“保存提示词”保存此处的修改。`);
    } catch (error) {
      modeSelect.value = savedMode;
      tell(`切换失败：${error.message}`, true);
    }
  });
  editor.addEventListener("input", () => {
    controls();
    tell(!editor.value.trim() ? "提示词不能为空；可点击“恢复默认”。"
      : editor.value === savedPrompt ? `与 ${savedMode} 档已保存内容一致。` : "有未保存的修改。",
    !editor.value.trim());
  });
  reset.addEventListener("click", () => {
    editor.value = defaultPromptOf(savedMode);
    controls();
    tell(editor.value === savedPrompt ? "当前已是默认提示词。"
      : `已填入 ${savedMode} 档默认提示词，点击“保存提示词”生效。`);
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy || !editor.value.trim() || editor.value === savedPrompt) return;
    busy = true;
    controls();
    tell("正在保存…");
    try {
      // Read again so changing a prompt never rolls back route/mode settings
      // made since this panel opened. Do not silently overwrite another editor.
      const latest = await magpie.options.get();
      if (promptOf(latest, savedMode) !== savedPrompt) {
        throw new Error("提示词或保护档位已在其他窗口修改，请重新打开此页后再保存。");
      }
      const current = validModePrompts(latest);
      const modePrompts = current ? { ...current } : {};
      if (!current && typeof latest.polishPrompt === "string") {
        for (const mode of modes) modePrompts[mode] = latest.polishPrompt;
      }
      modePrompts[savedMode] = editor.value;
      const next = { ...latest, polishPrompts: modePrompts };
      delete next.polishPrompt;
      if (new TextEncoder().encode(JSON.stringify(next)).length > 60 * 1024) {
        throw new Error("提示词过长，请缩短后再保存。");
      }
      const stored = await magpie.options.set(next);
      if (stored.polishPrompts?.[savedMode] !== next.polishPrompts[savedMode]) {
        throw new Error("保存结果不一致，请重新打开此页确认。");
      }
      savedPrompt = stored.polishPrompts[savedMode];
      tell(`已保存 ${savedMode} 档提示词，后续请求将使用这份内容。`);
    } catch (error) {
      tell(`保存失败：${error.message}`, true);
    } finally {
      busy = false;
      controls();
    }
  });
})();
