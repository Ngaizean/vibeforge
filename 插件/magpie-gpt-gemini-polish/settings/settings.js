/* global magpie */
(async () => {
  const form = document.getElementById("prompt-form");
  const editor = document.getElementById("polish-prompt");
  const save = document.getElementById("save-prompt");
  const reset = document.getElementById("reset-prompt");
  const status = document.getElementById("prompt-status");
  const defaultPrompt = window.answerPolishDefaultPrompt;
  let savedPrompt;
  let busy = false;

  function tell(text, error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
  }
  function controls() {
    editor.disabled = busy;
    save.disabled = busy || editor.value === savedPrompt || !editor.value.trim();
    reset.disabled = busy || editor.value === defaultPrompt;
  }
  function promptOf(options) {
    const text = options.polishPrompt === undefined ? defaultPrompt : options.polishPrompt;
    if (typeof text !== "string") throw new Error("已保存的提示词不是文本，请检查插件选项。");
    return text;
  }

  try {
    await magpie.ready;
    if (magpie.context.provider && magpie.context.provider.id !== "gpt-gemini-polish") {
      document.getElementById("elsewhere").hidden = false;
      status.hidden = true;
      return;
    }
    form.hidden = false;
    savedPrompt = promptOf(await magpie.options.get());
    editor.value = savedPrompt;
    controls();
    tell("点击“保存提示词”保存此处的修改。");
  } catch (error) {
    tell(`读取失败：${error.message}`, true);
    return;
  }

  editor.addEventListener("input", () => {
    controls();
    tell(!editor.value.trim() ? "提示词不能为空；可点击“恢复默认”。"
      : editor.value === savedPrompt ? "与已保存内容一致。" : "有未保存的修改。", !editor.value.trim());
  });
  reset.addEventListener("click", () => {
    editor.value = defaultPrompt;
    controls();
    tell(editor.value === savedPrompt ? "当前已是默认提示词。" : "已填入默认提示词，点击“保存提示词”生效。");
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy || !editor.value.trim() || editor.value === savedPrompt) return;
    busy = true;
    controls();
    tell("正在保存…");
    try {
      // Read again so changing a prompt never rolls back route/effort settings
      // made since this panel opened. Do not silently overwrite another editor.
      const latest = await magpie.options.get();
      if (promptOf(latest) !== savedPrompt) {
        throw new Error("提示词已在其他窗口修改，请重新打开此页后再保存。");
      }
      const next = { ...latest, polishPrompt: editor.value };
      if (new TextEncoder().encode(JSON.stringify(next)).length > 60 * 1024) {
        throw new Error("提示词过长，请缩短后再保存。");
      }
      const stored = await magpie.options.set(next);
      if (stored.polishPrompt !== next.polishPrompt) throw new Error("保存结果不一致，请重新打开此页确认。");
      savedPrompt = stored.polishPrompt;
      tell("已保存，后续润色请求将使用这份完整提示词。");
    } catch (error) {
      tell(`保存失败：${error.message}`, true);
    } finally {
      busy = false;
      controls();
    }
  });
})();
