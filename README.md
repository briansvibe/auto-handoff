# auto-handoff

[![CI](https://github.com/briansvibe/auto-handoff/actions/workflows/ci.yml/badge.svg)](https://github.com/briansvibe/auto-handoff/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-339933.svg)](https://nodejs.org/)

**Cross-Agent Context Waterline Monitor & One-Click Session Handoff**  
**跨平台 AI 对话水位自动提醒 + 一键无痛交接插件**

> 一套**零依赖**的 Node.js 开源插件，同时适配 **Antigravity**、**Claude Code** 与 **Codex CLI**。  
> 对话快满时自动温馨提醒：前 **2 次**优先提醒你执行 `/compact`（并附带 1 行自动提炼的压缩重点，直接复制发送），显示 `已压缩 0/2` / `1/2` 进度；压缩满 **2/2** 次后自动切回建议回复 **「交接」** 更新 `HANDOFF.md` 并换新聊天框——**换聊天框不失忆，换 AI 不重来。**
>
> One zero-dependency Node.js repository for **Antigravity**, **Claude Code**, and **Codex CLI**: get timely context waterline alerts at 70% / 85% with a **2-compact awareness cycle** (`0/2` → `1/2` → `2/2`, including a one-line copy-ready `/compact` focus prompt), then reply **"handoff"** (or **"交接"**) to update `HANDOFF.md` and generate a copy-ready opener for a fresh chat window.

---

## Live Preview / 实机效果预览

### 1. Waterline Alerts (70% Gentle & 85% Urgent) / 双档位自动水位提醒

对话达到 **70%** 温和提醒一次、达到 **85%** 紧急提醒一次；同一档位自动去重，绝不刷屏打扰。

![Waterline Alerts Preview](assets/demo-waterline-alerts.png)

### 2. One-Click Handoff & Copy-Ready Opener / 一键交接与新窗口开场白

回复 **「交接」** 后，Agent 会自动把本轮进度、已做决策、避坑记录与待办同步到 `HANDOFF.md`（严禁写入密码、Token 或 Cookie），并直接吐出一段可一键复制到新聊天框的续接开场白：

![One-Click Handoff Opener Preview](assets/demo-handoff-opener.png)

---

## Why `auto-handoff`? / 为什么做这个？

长时间和 AI 协作写代码、做项目时，上下文窗口悄悄塞满后，模型往往开始“变迷糊”：忘记前面的约束、重复踩过的坑，甚至突然触发有损压缩。

`auto-handoff` 用两个极简组件彻底解决这个问题：

1. **水位监测 Hook（`core/waterline.cjs`）**：
   - 每轮对话以**纯只读**方式估算本地对话记录（`transcript.jsonl`）体积与步数，零 API 调用、零额外费用。
   - **2 次压缩周期感知（`maxCompacts: 2`）**：
     - `已压缩 0/2`、`已压缩 1/2`：达到 **70%**（NOTE）或 **85%**（WARNING）时，用**2 行极简卡片**提醒先压缩腾空间，并由 Agent 自动填好 1 行可复制的 `/compact 重点保留：...`（同时仍支持直接回「交接」换框）。
     - 自动通过 3 种信号识别压缩（`PreCompact` 事件、`/compact` 指令、记录文件缩水或压缩标记），压缩后自动重置新一轮水位基线。
     - `已压缩 2/2`：压缩满 2 次后再次触达水位线时，自动切回直接建议回复 **「交接」** 换全新聊天框，避免过度压缩导致细节丢失。
   - **Fail-open 安全兜底**：任何异常均静默返回 `{}`，绝不卡死或打断你的正常对话。
2. **通用交接与压缩整理技能（`skills/handoff/SKILL.md`）**：
   - 交接触发词：`交接`、`交接一下`、`准备换框`、`换个聊天框`、`写交接本`、`handoff`、`wrap up session`。
   - 压缩重点触发词：`准备压缩`、`帮我压缩`、`压缩重点`——立刻输出 1 行精简 `/compact 重点保留：...` 供直接复制，不长篇大论。
   - 优先更新项目现有的 `HANDOFF.md`（避免重复造文件），结构化记录目标、已完成成果、关键决策与避坑清单、改动文件、下一步待办。
   - 内置**安全红线**：绝不将密码、API Key、OAuth Token、Cookie 或 `.env` 敏感信息写入交接文档、压缩重点或开场白。

---

## How It Works / 工作原理

```mermaid
flowchart LR
    A[每轮对话触发 Hook] --> B[core/waterline.cjs 估算水位与压缩次数]
    B -->|< 70%| C[静默放行 {}]
    B -->|>= 70% 且已压缩 < 2| D[2行精简提醒 0/2 或 1/2 + 一行 /compact 重点]
    B -->|>= 70% 且已压缩 2/2| E[建议直接「交接」换新框]
    D -->|用户执行 /compact| F[自动记 +1 并重置下一轮水位]
    D -->|或直接回复「交接」| G[skills/handoff/SKILL.md]
    E -->|用户回复「交接」| G
    G --> H[更新 HANDOFF.md + 生成新窗口开场白]
```

---

## Compatibility Matrix / 三端适配矩阵

| 宿主工具 (Host) | 交接技能 (`SKILL.md`) | 水位监测 Hook | 安装与隔离方式 |
| :--- | :---: | :---: | :--- |
| **Antigravity** | ✅ 原生插件 | ✅ `PreInvocation` (`injectSteps` 标准 `systemMessage`) | 独立插件目录 `~/.gemini/config/plugins/auto-handoff`，不修改 `config.json` |
| **Claude Code** | ✅ `~/.claude/skills/handoff` | ✅ `UserPromptSubmit` + `PreCompact` | 安全合并至 `~/.claude/settings.json`，自动生成 `.bak` 备份 |
| **Codex CLI** | ✅ `~/.codex/skills/handoff` | ✅ `UserPromptSubmit` (`~/.codex/hooks.json`) | 按 Codex CLI 2026 `hooks.json` & `SKILL.md` 规范实现（已通过单元测试） |

---

## Quick Install / 一键安装

前置要求：**Node.js >= 18**（零 npm 外部依赖，Windows / macOS / Linux 通用）。

```bash
git clone https://github.com/briansvibe/auto-handoff.git
cd auto-handoff

# 仅安装到 Antigravity
npm run install:antigravity

# 仅安装到 Claude Code
npm run install:claude

# 仅安装到 Codex CLI
npm run install:codex

# 或者一次性安装到全部三端
npm run install:all
```

> 安装到 Antigravity 后插件会自动生效；安装到 Claude Code / Codex CLI 后建议新开一个终端会话即可生效。

### Clean Uninstall / 干净卸载

随时可一键彻底清除，卸载脚本会自动还原宿主配置中其他无关的 Hook，不留残留：

```bash
# 从全部三端干净卸载
npm run uninstall:all

# 或只卸载某一个宿主
node scripts/install.mjs --target antigravity --uninstall
node scripts/install.mjs --target claude --uninstall
node scripts/install.mjs --target codex --uninstall
```

---

## Configuration / 自定义水位阈值与语言

在用户主目录新建 `~/.auto-handoff.json`（或在插件内编辑 `core/config.json`）即可覆盖默认参数：

```json
{
  "maxContextTokens": 200000,
  "warnPercent": 70,
  "urgentPercent": 85,
  "warnSteps": 240,
  "urgentSteps": 340,
  "maxCompacts": 2,
  "language": "zh"
}
```

- 将 `"maxCompacts"` 设为 `0` 可关闭压缩建议，直接回到“触达水位即建议换框”模式；也可改为 `1` 或 `3`。
- 将 `"language"` 改为 `"en"` 即可切换为英文提醒文案。
- 也支持通过环境变量临时覆盖：`AUTO_HANDOFF_MAX_TOKENS`、`AUTO_HANDOFF_WARN_PCT`、`AUTO_HANDOFF_URGENT_PCT`、`AUTO_HANDOFF_MAX_COMPACTS`、`AUTO_HANDOFF_LANG`。

> **关于水位估算的说明（Honest Note）**：Hook 读取的是本地 `transcript.jsonl` 的文件体积与步数，而非服务端精确计费 Token；因此百分比是经过校准的实用估算值，目的是在上下文质量开始下降前的最佳时机提醒你从容交接。

---

## Project Structure / 目录结构

```text
auto-handoff/
├── core/
│   ├── waterline.cjs            # 跨三端统一水位监测引擎（零依赖）
│   └── config.default.json      # 默认阈值与语言配置
├── skills/
│   └── handoff/
│       └── SKILL.md             # 通用交接技能（Antigravity / Claude Code / Codex 共用）
├── scripts/
│   └── install.mjs              # 三端一键安装 / 干净卸载脚本
├── tests/
│   └── waterline.test.mjs       # Node 原生测试套件（8 项核心用例）
├── plugin.json                  # Antigravity 插件清单
├── hooks.json                   # Antigravity PreInvocation Hook 配置
├── .claude-plugin/              # Claude Code 插件与 Hook 定义
├── codex/                       # Codex CLI Hook 模板
└── assets/                      # README 演示截图
```

---

## Development & Tests / 本地测试

```bash
npm test
```

使用 Node.js 内置 `node:test` 运行全部 8 项测试（覆盖 Antigravity 去重与升级、`0/2 → 1/2 → 2/2` 压缩周期与多信号检测、`maxCompacts=0` 兼容模式、Claude Code、Codex CLI、异常 Fail-open 兜底以及三端无损安装/卸载）。

---

## License

[MIT](LICENSE) © 2026 [briansvibe](https://github.com/briansvibe)
