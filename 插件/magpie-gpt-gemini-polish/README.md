# Magpie 答复润色桥（Answer Polish）

一个面向 [Magpie](https://usemagpie.ai) 的组合模型插件：一个目标负责完成任务，另一个目标只负责把已经完成的最终答复整理得更清楚。

One Magpie target does the work, a second one edits the final answer for readability — with mechanical guards that keep numbers, code and links byte-identical.

项目仓库：[Ngaizean/vibeforge](https://github.com/Ngaizean/vibeforge)，本插件位于 [`插件/magpie-gpt-gemini-polish`](https://github.com/Ngaizean/vibeforge/tree/main/%E6%8F%92%E4%BB%B6/magpie-gpt-gemini-polish) 子目录。

## 设计目标

这个项目解决的是“主模型能完成任务，但最终表达读起来费劲”的问题。它位于 Magpie 网关层，因此适用于通过 Magpie 使用 Responses API 的客户端。

```text
客户端
  → 组合模型插件
      → 答复生成目标：完整执行任务
      → 检查最终 Responses
      → 答复润色目标：只编辑最终正文
  ← 返回保持协议结构的结果
```

编辑模型不会接收工具定义、工具参数、工具结果、推理数据或完整会话。它只接收最后一条用户问题的文字和 GPT 最终答复中可编辑的正文。

## 处理规则

插件只在 Responses 已完成、正常结束、包含最终 assistant 正文，且输出中没有工具类项目时调用 Gemini。以下情况直接透传 GPT 原文：

- 工具调用、工具结果或服务器工具项目存在；
- 输出是结构化 JSON；
- Responses 未完成或结束原因异常；
- 上下文压缩请求；
- 没有可编辑的最终正文。

代码块、缩进代码、行内代码、Markdown 链接、自动链接、网址、文件链接、邮件链接、引用标记、数学公式、组件围栏和 Responses annotations 会先被替换为随机占位符。Gemini 返回后，插件检查每个占位符是否恰好保留一次，并按数值核对数字事实（格式漂移放行，数值变化拒绝）。插件的任务定位是"精炼"：提示词要求把冗长答复改写得更短更直接，但压缩的只是表达——数字、条件、结论必须全部保留；任何检查失败都会先带着违规清单重试，仍失败才完整返回 GPT 原文。

流式响应会在最终正文开始后暂存相关事件，等待 Gemini 完成。推理、过程提示、工具相关事件和其他输出项目保持原样。编辑期间每 10 秒发送一次 SSE 注释保活；响应缓冲超过 32 MiB 时放弃编辑并继续发送原文。

## 安装

从开源仓库安装：

```sh
git clone https://github.com/Ngaizean/vibeforge.git
/Applications/magpie.app/Contents/MacOS/magpie plugin add /绝对路径/vibeforge/插件/magpie-gpt-gemini-polish
/Applications/magpie.app/Contents/MacOS/magpie plugin login gpt-gemini-polish
```

也可以直接把本地项目目录传给 `magpie plugin add`。请传入包含 `package.json`、`README.md` 和 `index.mjs` 的项目目录，不要只传入 `index.mjs`。Magpie 需要项目目录才能读取插件名称、版本、头像和 README。

本机安装：

```sh
/Applications/magpie.app/Contents/MacOS/magpie plugin add /绝对路径/magpie-gpt-gemini-polish
/Applications/magpie.app/Contents/MacOS/magpie plugin login gpt-gemini-polish
```

安装后在 Magpie 的模型选择器中选择组合模型：

| 显示名称 | 模型标识 |
| --- | --- |
| Answer Polish | `gpt-gemini-polish/answer-polish` |

插件复用 Magpie 中已有的供应商、路由组和账号，不需要新账号或新密钥。默认网关为 `http://127.0.0.1:3425`。

## 初始化路由组

可以运行项目中的初始化器，创建两个原生 Magpie 路由组：

```sh
node /绝对路径/magpie-gpt-gemini-polish/setup.mjs --no-auto-capture
```

初始化器会读取现有路由组和当前已暴露的 Codex 模型，然后创建：

```text
Answer Pool
Polish Pool
```

如果名称或内部标识已经被其他路由组占用，初始化器会使用带序号的新名称和标识，不会覆盖原路由组。初始化结果会保存下来，重复运行时优先复用之前创建的路由组。

默认只把初始化时已有的 Codex 模型放入答复生成池。需要自动纳入以后新增的 Codex 模型时，使用：

```sh
node /绝对路径/magpie-gpt-gemini-polish/setup.mjs --auto-capture
```

这个选项使用 `codex/*` 匹配规则。再次使用 `--no-auto-capture` 时，只会移除自动匹配规则，不会删除池中已有或用户手动添加的模型。

初始化完成后，用户可以直接在 Magpie 的路由组页面管理两个池子的成员。插件会把实际创建的两个内部标识保存为 `answerTarget` 和 `editorTarget`。

## 目标配置

插件不在内部登录供应商，也不要求两端使用特定厂商。两端都使用 Magpie 的完整目标标识：

```text
answerTarget = group/polish-bridge-answer
editorTarget = group/polish-bridge-editor
```

`answerTarget` 是生成待润色答复的目标，`editorTarget` 是整理最终答复的目标。`{model}` 会被当前组合模型名替换；如果目标是路由组，也可以直接写固定目标：

```text
answerTarget = group/my-answer-route
editorTarget = group/my-editor-route
```

池子的成员在 Magpie 路由组页面管理。需要更换绑定的目标、保护档位或指定润色推理强度时，使用命令行传入 JSON（该命令替换整份选项；修改已有配置时应一并保留 `polishPrompts` 等字段）：

```sh
/Applications/magpie.app/Contents/MacOS/magpie plugin options /绝对路径/magpie-gpt-gemini-polish \
  '{"answerTarget":"group/my-answer-route","editorTarget":"group/my-editor-route","polishEffort":"low"}'
```

目标由 Magpie 负责解析账号、路由和供应商。答复生成目标需要支持 Responses API、工具调用和流式事件；答复润色目标需要支持 `/v1/chat/completions` 文本请求。插件不读取或保存这些目标的账号凭证。

`Answer Polish` 为答复生成模型提供 `low`、`medium`、`high`、`xhigh`、`max` 和 `ultra` 六档推理强度。Codex 中选择的档位会随请求传给 `answerTarget`，由其中的供应商模型处理。路由组里的模型需要支持相应档位；不支持的供应商可能降级或拒绝请求。`fast` 属于服务速度档位，不属于推理强度，插件会随原始请求透传。

润色模型另有独立的 `polishEffort` 选项，默认是 `provider`，表示不发送推理强度参数，完全跟随供应商和模型自身设置。用户明确选择后，可设置为 `low`、`medium` 或 `high`。插件不发送 `temperature`，因此也不会覆盖润色模型的温度默认值。

## 选项一览

全部选项通过 Magpie 管理的插件选项设置（`magpie plugin options` 或插件页的 Options 按钮），未列出的字段保持默认：

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `answerTarget` | `group/polish-bridge-answer` | 答复生成目标，支持 `{model}` 模板 |
| `editorTarget` | `group/polish-bridge-editor` | 答复润色目标，支持 `{model}` 模板 |
| `polishEffort` | `provider` | 润色请求的推理强度：`provider` 或 `low`/`medium`/`high` |
| `guardMode` | `numbers` | 保护档位：`numbers`（不遮蔽，只按数值核对数字）/ `off`（完全放开）/ `full`（遮蔽占位符 + 全套校验） |
| `polishPrompts` | `{}` | 按档位保存自定义提示词：`full`、`numbers`、`off`；空对象使用各档默认值 |
| `polishRetries` | `1` | 润色稿被拒后带着违规清单重试的次数（0–2） |
| `fallbackEditorTarget` | 空 | 主编辑目标重试仍失败后，再试一次的备用编辑目标 |
| `allowAddedNumerals` | `false` | 是否放行"润色稿新增原文没有的数字"；删改原有数字始终拒绝 |
| `polishTimeoutSeconds` | `180` | 单次润色请求的超时（10–600 秒） |
| `debugRejections` | `false` | 把被拒的润色稿连同差异写入 `debugDir` |
| `debugDir` | `~/.config/magpie/polish-debug/` | 调试文件目录 |

重试请求会在用户消息里附加 `上一稿的问题` 字段，写明具体违规（如"丢失或改写了数字：1,235；新增了原文没有的数字：72"），编辑模型按清单修正。`unsupported-annotation` 属于结构性失败，重试无意义，不做重试直接回退。

例如启用备用编辑模型（重试仍失败时换 DeepSeek 再润一次）：

```sh
magpie plugin options /绝对路径/magpie-gpt-gemini-polish \
  '{"fallbackEditorTarget":"deepseek/deepseek-flash","polishPrompts":{"off":"…自由重写…"}}'
```

## 调试被拒绝的润色稿

润色稿未通过校验时（见[校验规则](#校验规则)），插件默认只留一行日志，稿子本身不落盘。把插件选项 `debugRejections` 设为 `true` 后，每份被拒的稿子会连同原因写入调试目录，用来事后判断拒绝是否合理：

```sh
magpie plugin options /绝对路径/magpie-gpt-gemini-polish '{"debugRejections":true}'
```

目录默认是 `~/.config/magpie/polish-debug/`，可用 `debugDir` 换到任意路径。每份 JSON 包含拒绝原因、第几次尝试（`attempt`）、实际使用的编辑目标（`editor`）、压缩率（`lengthRatio`，润色稿与遮蔽稿/原文的长度比，只作观测不是拒绝规则）、用户问题、原文、发给润色模型的遮蔽稿、润色稿，以及结构化差异：`numbers-changed` 附带 `added`/`removed` 两组数字清单，分别列出润色稿新增和丢失的数字。数字按数值比较后，出现在清单里的都是真正的差异：`added` 多为模型顺手补充的说明（如“约 3 天”扩写成“约 72 小时”），`removed` 则是改写时抹掉或改错了事实；格式漂移（`1,234` 与 `1234`、`98.50%` 与 `98.5%`）在比较时已按同一数值归一，不会进入清单。`protected-content-changed` 附带被改动的占位符及出现次数，`unknown-placeholder` 附带残留占位符样本，`unsupported-annotation` 附带标注区间。`editor-incomplete` 记录截断的部分稿；HTTP 错误、超时、网络错误和非 JSON 响应会记录原因与尝试目标，但不会记录不存在的编辑稿。

调试文件包含答复全文，注意不要提交进仓库或对外分享。调试关闭时一切照旧；开启后写入失败也只是少一份记录，不影响润色流程和返回内容。

## 校验规则

`guardMode` 决定校验的适用范围：`numbers` 与 `off` 不做遮蔽，占位符与标注两类校验不适用（`numbers` 仍核对数字，`off` 全部放开）；以下校验在 `full` 档全部生效，`numbers` 档仅保留数字校验：

润色稿必须通过以下全部校验才会替换原文，任何一条失败都整体回退到未润色的原始答复：

- `empty-polish`：润色稿为空或纯空白。
- `protected-content-changed`：每个占位符必须在润色稿中原样出现恰好一次，丢失或复制都算。
- `unknown-placeholder`：恢复占位符后不允许残留任何 `⟦KEEP…⟧` 字样的文本。
- `numbers-changed`：剔除行首列表/章节编号后按数值比较（`1,234` 与 `1234`、`98.50%` 与 `98.5%`、`50%` 与 `50％` 视为相同），且两个方向语义不同：**丢失**按 distinct 覆盖——同一数值重复提及的次数可以随叙述合并减少（“任务 128”出现 18 次压缩后出现 3 次不算改动），但整值丢失、改值始终拒绝；**新增**按次数——超出原文次数的出现都是编造，默认拒绝，`allowAddedNumerals` 开启后放行。
- `editor-incomplete`：润色请求的 `finish_reason` 必须是 `stop`，被截断的稿不收。
- `unsupported-annotation`：答复自带的引用标注区间必须完整落在某个保护区内，否则无法在润色稿中重定位。

除 `unsupported-annotation` 外，校验失败会先按 `polishRetries` 带着违规清单重试；编辑请求 HTTP 错误、超时、网络错误或返回非 JSON 也会进入同一接力流程；仍失败且设置了 `fallbackEditorTarget` 时换备用编辑目标再试一次；全部失败才回退原文。用户主动取消请求会立即中止。进入润色之前还有几类整体跳过：答复未完成、要求结构化输出、含工具调用或没有正文文本的轮次不做润色。

## 自定义完整润色提示词

打开 **Magpie → 供应商 → 右键 Answer Polish → Answer Polish 润色提示词**，进入 Magpie 内的编辑页面；也可以从侧边栏的 **Answer Polish 设置** 进入同一个编辑器。编辑框会显示当前完整提示词；尚未自定义时，预填插件默认值。修改后点击 **保存提示词**，后续请求就会使用保存的内容。**恢复默认** 会将默认提示词填回编辑框，再点击 **保存提示词** 生效。

默认提示词按 `guardMode` 档位区分（`full` 防守型、`numbers` 重写型、`off` 自由型），编辑框可以切换档位并显示对应默认值或已保存内容。自定义提示词保存在 `polishPrompts.full`、`polishPrompts.numbers`、`polishPrompts.off`，互不覆盖。旧配置中的单个 `polishPrompt` 仍按全局提示词兼容，面板保存时会迁移为三档配置。

编辑框里的全文就是插件发送给润色模型的唯一系统提示词。自定义内容整体替换默认值，不在前后追加固定的隐藏指令；换行和首尾空白原样保留。默认提示词的唯一源码是 [`prompt.mjs`](./prompt.mjs)，包含三档独立的忠于原意、表达风格、占位符保留和只输出正文等要求，这些文字都可以修改。

用户问题与待润色正文仍以数据形式放在另一条用户消息中。工具旁路、代码和链接占位符、数字检查与失败回退是程序逻辑，不属于注入提示词。若自定义提示词导致占位符或数字被破坏，程序会返回原文。回答模型收到的请求及两端供应商默认采样参数保持原有行为。

提示词以 `polishPrompts` 保存到 Magpie 管理的插件选项。面板只修改当前档位，保留现有路由、保护档位、推理强度和其他选项；重新运行路由组初始化器也会保留它。清空提示词不能保存，避免无意移除编辑要求。保存由 Magpie 的插件选项接口处理并重新加载插件，无需重新登录模型账号。

插件使用 Magpie 原生页面、供应商菜单与面板扩展。0.1.3078 的供应商编辑器在订阅账号分支提前返回，没有挂载 `provider` 面板，因此此版本通过供应商右键菜单或侧边栏进入；不需要修改 Magpie。支持该面板的宿主也会在供应商设置中显示同一个编辑器。宿主把菜单动作和面板提供给所有供应商：菜单名称明确标注 Answer Polish，其他供应商的面板只显示提示，不提供编辑入口。提示词使用编辑器内的保存按钮，独立于供应商页面底部的保存按钮。

如果需要移除，请先切回普通模型，再执行：

```sh
/Applications/magpie.app/Contents/MacOS/magpie plugin rm /绝对路径/magpie-gpt-gemini-polish
```

## 项目结构

- `index.mjs`：注册 Magpie 供应商、组合模型和本机认证入口。
- `transport.mjs`：转发 GPT Responses，筛选候选最终回答，处理整包和流式响应。
- `polish.mjs`：润色请求、用户问题提取、内容保护、annotations 位置修复和完整性校验。
- `prompt.mjs`：完整默认提示词和自定义提示词校验。
- `settings/`：供应商设置面板；`default-prompt.js` 由默认提示词源码生成。
- `scripts/build-panel.mjs`：生成面板使用的默认提示词，无第三方构建依赖。
- `setup.mjs`：初始化原生 Magpie 路由组，处理命名冲突和模型纳入策略。
- `test/plugin.test.mjs`：协议和边界测试。
- `test/setup.test.mjs`：初始化器的冲突、快照和自动纳入测试。
- `test/settings.test.mjs`：提示词面板的保存、恢复、失败处理和配置保留测试。
- `test/debug.test.mjs`：数值规范化、数字分级、重试反馈、备用编辑目标和调试落盘测试。

插件不保存回答正文。Magpie 网关没有跨客户端统一的聊天展示层，因此无法像 DeepSeek Harness 的“说人话”插件那样把原文折叠、把润色版放在原文位置下方。这里选择让编辑失败时原文完整回退，并把所有编辑结果只保留在当前请求内，避免额外扩大敏感内容的本地存储范围。Magpie 自己保存的供应商配置仍按宿主规则持久化。

数字检查和占位符检查可以阻止许多机械性损坏，但不能数学上证明自然语言语义完全一致。重要结论仍应以普通 GPT 原文或原客户端记录为准。

## 开发与验证

项目不依赖第三方运行包，测试使用 Node.js 22 或更新版本：

```sh
npm run build
npm run check
npm test
```

修改 `prompt.mjs` 后运行 `npm run build`，并提交生成的 `settings/default-prompt.js`；测试会检查前端默认值与运行时一致。`npm pack` 会自动执行构建。

本地测试覆盖流式和整包 Responses、推理与过程内容透传、各种工具类输出旁路、结构化输出旁路、上下文压缩旁路、代码和富文本保护、引用位置修复、数字完整性、网络失败、超时、取消和并发隔离，以及完整提示词替换和保存链路。

## 隐私与费用

GPT 和 Gemini 仍由 Magpie 中配置的远端服务提供。插件只把最后用户问题和最终答复正文发送给编辑模型，不发送完整上下文、工具定义或工具日志。日志只记录 `polished` 或固定的回退原因，不记录提示词、回答正文或密钥。

一次组合请求会产生一次答复生成请求和一次答复编辑请求。组合模型自身标价设为零，实际费用和用量由两个目标背后的供应商承担。

## 发布与分发

想把这个插件带给更多 Magpie 用户时，按 magpie 社区的习惯走这几步：

- **打标签**：GitHub 仓库加上 `magpie-plugin` 主题标签，magpie 会把它收进 Plugins › Discover › Unofficial 列表，`package.json` 里 `magpie.icon` 指向的图片作为卡片图。
- **发 npm**：`npm publish` 后，其他用户一条命令安装：`magpie plugin add magpie-gpt-gemini-polish`。社区插件的包名习惯放在 `@magpie-community/` 域下。
- **`magpie.options` 即示例**：`package.json` 的 `magpie.options` 是 Magpie 选项编辑器的预填示例，改默认值时同步更新它。
- **发布前自检**：`npm run build && npm run check && npm test` 全绿，`npm pack` 会自动构建并校验 `files` 清单。

## 许可证

MIT License，见 [LICENSE](./LICENSE)。
