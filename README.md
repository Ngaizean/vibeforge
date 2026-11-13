# vibeforge

> AI vibe 产物收藏馆 —— 从购物参谋 skill 到动态工作流，所有 AI 协作的产品与工作结果。
> Everything I've built with AI vibes.

## 目录结构

```
vibeforge/
├── 插件/                     # Magpie 插件
│   └── magpie-gpt-gemini-polish/  # Answer Polish：完成答复后的文字润色桥
└── workflows/                 # 动态工作流（每个工作流一个子目录）
    └── shopping-scout/        # 网购参谋：五平台并行侦察选品
        ├── shopping-scout.dwf.ts        # 工作流本体（真正的运行时根源）
        ├── SKILL.md                     # skill 操作手册（主会话如何调用/处理登录与风控）
        ├── references/
        │   └── workflow-template.md     # 脚本全文同步副本（定制变体用）
        └── scripts/
            └── notify.sh                # 求助必达通知（macOS 通知+语音）
```

## Magpie 插件

[`插件/magpie-gpt-gemini-polish`](./插件/magpie-gpt-gemini-polish) 是一个面向 Magpie 的答复润色桥：先由用户配置的路由组完成任务，再把最终文字交给另一个路由组整理表达。工具调用、工具结果、推理过程和中间消息不会送入润色模型；代码、链接、引用和数学公式会受到保护。

安装与配置说明见 [`插件/magpie-gpt-gemini-polish/README.md`](./插件/magpie-gpt-gemini-polish/README.md)。

## shopping-scout（网购参谋）

用 ZCode 动态工作流驱动内置浏览器，京东/淘宝/小红书/知乎/B站五平台并行侦察帮用户选品比价：

- **双模式**：具体品类（如"2000元以内洗地机"）选单品；抽象需求（如"买洗车用品"）自动分解为多子类并配单（含套装 vs 分件判断）
- **产出**：图/文/视频一体的自包含 HTML 报告——首选主图视频内嵌可播放、图片克制穿插、精选画廊、每个宣传卖点附"必要还是噱头"点评、候选横向对比总表
- **纪律**：像真人一样逛站（人类节奏、绝不直调数据接口）、只读不下单、滑块等人模式（绝不绕过验证码）、店铺性质硬权重（非官方旗舰低价款显著警示）

### 迁移使用

1. 四个文件按相同路径放入目标机器（`~/.zcode/workflows/` 与 `~/.agents/skills/` 为 ZCode 标准扫描位置，放入即生效）
2. `chmod +x scripts/notify.sh`
3. 前提：ZCode（含动态工作流 + 内置浏览器插件）+ macOS（notify.sh 依赖 osascript/say）
4. 对话里说一句购物需求即可，首次运行会走完整登录确认协议

## 红线声明

所有浏览器自动化**只采集信息，绝不下单、不加购、不收藏、不碰任何账号设置与支付**；最终购买永远由用户本人完成。
