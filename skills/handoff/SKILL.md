---
name: handoff
description: >-
  Prepare a clean, verifiable session handoff when switching to a fresh chat window or moving between Antigravity, Claude Code, and Codex CLI, or generate a concise one-line `/compact` focus command before compacting. Trigger when the user says "交接", "交接一下", "准备换框", "换个聊天框", "写交接本", "准备压缩", "压缩重点", "帮我压缩", "handoff", "wrap up session", or responds to a context waterline warning.
---

# Session Handoff & Compact Prep (Cross-Agent)

Use this skill in two scenarios (compatible with **Antigravity**, **Claude Code**, and **Codex CLI**):
1. **Quick Compact Focus ("准备压缩" / "帮我压缩" / "压缩重点")**: Generate a single, copy-ready `/compact ...` command tailored to the current conversation without verbose commentary.
2. **Full Session Handoff ("交接" / "handoff")**: Capture the exact working state of the current conversation into a concise, structured `HANDOFF.md` and generate a ready-to-paste opening prompt for a fresh chat.

## Security Guardrails (Mandatory)

- **NEVER** include passwords, API keys, OAuth tokens, browser cookies, `.env` values, or private credentials in `HANDOFF.md`, in `/compact` focus lines, or in the generated opener.
- Refer only to file paths where credentials live (e.g. "Cookie configured locally in `Volume/settings.json` — do not print").

## Quick Mode: Prepare a Concise `/compact` Focus Command

When the user asks to compact, prepare for `/compact`, or summarize what to keep during compaction (e.g. "帮我压缩", "准备压缩", "压缩重点"):
1. Note briefly that `/compact` is a host slash command the user sends directly.
2. Immediately output **one** clean, copy-ready command (keep the focus summary under 25 Chinese characters or 15 English words — never write a long wall of text):

```text
/compact 重点保留：<1句概括当前目标、已确认决策、关键文件路径与下一步待办>
```

3. Do **not** modify `HANDOFF.md` in Quick Mode unless the user explicitly asks to save a handoff file as well.

## Full Mode: Session Handoff (`HANDOFF.md` + New-Chat Opener)

## Step 1: Locate the Target `HANDOFF.md`

1. Check whether the active project or subdirectory already has a `HANDOFF.md` (for example, `HANDOFF.md` at the repo root or `<subproject>/HANDOFF.md`).
2. **Prefer updating the existing `HANDOFF.md`** rather than creating duplicate handoff files.
3. If no `HANDOFF.md` exists yet, propose creating `HANDOFF.md` at the current project root (and confirm with the user if workspace rules require confirmation before creating new files).

## Step 2: Gather Verified Ground Truth

Before writing, quickly verify only what is needed (do not run slow builds):
- Exact paths of files created, modified, or deleted in this session.
- If inside a Git repository, note the current branch and whether there are uncommitted changes (`git status --short`).
- Key decisions already approved by the user, plus **dropped approaches / known pitfalls** so the next chat never repeats dead ends.
- Exact pending next steps in priority order.

## Step 3: Update `HANDOFF.md`

Keep `HANDOFF.md` compact, scannable, and factual. Use this structure (preserve existing project-specific sections if updating an existing file):

```markdown
# HANDOFF — <Project Name>

> **Updated**: YYYY-MM-DD HH:mm  
> **Workspace**: `<absolute path>`

## 1. Current Goal
- One or two sentences describing what we are building or solving.

## 2. Completed in Last Session
- Bullet list of concrete completed outcomes and verified results.

## 3. Key Decisions & Pitfalls (Do Not Repeat)
- Decisions already made with the user.
- Approaches tried and ruled out (and why).

## 4. Modified / Key Files
- `<relative/or/absolute/path>` — brief role.

## 5. Next Steps (In Order)
1. First concrete action for the new chat.
2. Second concrete action.
```

## Step 4: Output a Copy-Ready Opener for the New Chat

Immediately after updating `HANDOFF.md`, print a short, copy-ready prompt inside a fenced `text` code block so the user can paste it straight into a fresh **Antigravity**, **Claude Code**, or **Codex** window:

```text
请先阅读 <HANDOFF.md 路径>（如有通用规则也先读一下 ../COMMON_RULES.md 或根目录规则文件）。
确认你已了解当前进度、已做决策和待办清单后，简短复述下一步计划，先不要急着改文件，等我确认后继续推进第 1 项待办。
```

Keep the final reply concise:
1. State which `HANDOFF.md` file was updated (with a clickable link if supported).
2. Provide the copy-ready opener block.
3. Remind the user they can now open a fresh chat window and paste it directly.
