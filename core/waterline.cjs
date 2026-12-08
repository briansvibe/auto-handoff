#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_CONFIG_PATH = path.join(__dirname, 'config.default.json');
const LOCAL_CONFIG_PATH = path.join(__dirname, 'config.json');
const COMPACT_CARRYOVER_RATIO = 0.1;
const COMPACT_SHRINK_RATIO = 0.75;
const CROSS_SIGNAL_DEBOUNCE_MS = 15000;

function safeReadJson(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function loadConfig(env = process.env) {
  const base = safeReadJson(DEFAULT_CONFIG_PATH) || {
    maxContextTokens: 200000,
    bytesPerToken: 3.8,
    warnPercent: 70,
    urgentPercent: 85,
    warnSteps: 240,
    urgentSteps: 340,
    maxCompacts: 2,
    language: 'zh',
  };
  const local = safeReadJson(LOCAL_CONFIG_PATH) || {};
  const userHome = safeReadJson(path.join(os.homedir(), '.auto-handoff.json')) || {};
  const merged = { ...base, ...local, ...userHome };

  if (env.AUTO_HANDOFF_MAX_TOKENS) merged.maxContextTokens = Number(env.AUTO_HANDOFF_MAX_TOKENS) || merged.maxContextTokens;
  if (env.AUTO_HANDOFF_WARN_PCT) merged.warnPercent = Number(env.AUTO_HANDOFF_WARN_PCT) || merged.warnPercent;
  if (env.AUTO_HANDOFF_URGENT_PCT) merged.urgentPercent = Number(env.AUTO_HANDOFF_URGENT_PCT) || merged.urgentPercent;
  if (env.AUTO_HANDOFF_WARN_STEPS) merged.warnSteps = Number(env.AUTO_HANDOFF_WARN_STEPS) || merged.warnSteps;
  if (env.AUTO_HANDOFF_URGENT_STEPS) merged.urgentSteps = Number(env.AUTO_HANDOFF_URGENT_STEPS) || merged.urgentSteps;
  if (env.AUTO_HANDOFF_MAX_COMPACTS !== undefined && env.AUTO_HANDOFF_MAX_COMPACTS !== '') {
    const parsed = Number(env.AUTO_HANDOFF_MAX_COMPACTS);
    if (Number.isFinite(parsed) && parsed >= 0) {
      merged.maxCompacts = Math.floor(parsed);
    }
  }
  if (env.AUTO_HANDOFF_LANG) merged.language = String(env.AUTO_HANDOFF_LANG).toLowerCase();

  if (!Number.isFinite(Number(merged.maxCompacts)) || Number(merged.maxCompacts) < 0) {
    merged.maxCompacts = 2;
  } else {
    merged.maxCompacts = Math.floor(Number(merged.maxCompacts));
  }

  return merged;
}

function parseArgs(argv) {
  const opts = { host: '', event: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      opts.host = String(argv[++i]).toLowerCase();
    } else if (arg === '--event' && argv[i + 1]) {
      opts.event = String(argv[++i]).toLowerCase();
    }
  }
  return opts;
}

function detectHost(explicitHost, payload) {
  if (explicitHost) return explicitHost;
  if (payload && (payload.conversationId || payload.transcriptPath || payload.hookEventName === 'PreInvocation')) {
    return 'antigravity';
  }
  if (payload && (payload.hook_event_name || payload.session_id || payload.transcript_path)) {
    return 'claude';
  }
  return 'antigravity';
}

function extractUserPrompt(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const candidates = [
    payload.prompt,
    payload.userPrompt,
    payload.user_prompt,
    payload.message,
    payload.input,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function isCompactCommand(promptText) {
  if (!promptText || typeof promptText !== 'string') return false;
  return /^\/compact(?:\s|$)/i.test(promptText.trim());
}

function countCompactMarkers(text) {
  if (!text) return 0;
  const matches = text.match(
    /"subtype"\s*:\s*"compact_boundary"|"type"\s*:\s*"compact(?:ion|_boundary)"|"compactBoundary"\s*:\s*true/gi
  );
  return matches ? matches.length : 0;
}

function inspectTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return { exists: false, bytes: 0, lines: 0, compactMarkers: 0 };
  }
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) return { exists: false, bytes: 0, lines: 0, compactMarkers: 0 };
    const bytes = stat.size;
    let lines = 0;
    let compactMarkers = 0;
    // Fast newline & marker scan without JSONL parsing (capped at 16 MB for safety)
    if (bytes > 0 && bytes <= 16 * 1024 * 1024) {
      const buf = fs.readFileSync(transcriptPath);
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] === 10) lines += 1;
      }
      if (buf[buf.length - 1] !== 10) lines += 1;
      if (buf.includes('compact')) {
        compactMarkers = countCompactMarkers(buf.toString('utf8'));
      }
    }
    return { exists: true, bytes, lines, compactMarkers };
  } catch {
    return { exists: false, bytes: 0, lines: 0, compactMarkers: 0 };
  }
}

function getStateFile(sessionId, env = process.env) {
  const dir = env.AUTO_HANDOFF_STATE_DIR || path.join(os.tmpdir(), 'auto-handoff-state');
  fs.mkdirSync(dir, { recursive: true });
  const key = crypto.createHash('sha256').update(String(sessionId || 'default')).digest('hex').slice(0, 16);
  return path.join(dir, `${key}.json`);
}

function loadSessionState(sessionId, env = process.env) {
  const statePath = getStateFile(sessionId, env);
  const raw = safeReadJson(statePath) || {};
  return {
    statePath,
    state: {
      lastLevel: raw.lastLevel || 'ok',
      compactCount: Number.isFinite(Number(raw.compactCount)) ? Math.max(0, Math.floor(Number(raw.compactCount))) : 0,
      lastBytes: Number.isFinite(Number(raw.lastBytes)) ? Math.max(0, Number(raw.lastBytes)) : 0,
      lastSteps: Number.isFinite(Number(raw.lastSteps)) ? Math.max(0, Number(raw.lastSteps)) : 0,
      baselineBytes: Number.isFinite(Number(raw.baselineBytes)) ? Math.max(0, Number(raw.baselineBytes)) : 0,
      baselineSteps: Number.isFinite(Number(raw.baselineSteps)) ? Math.max(0, Number(raw.baselineSteps)) : 0,
      lastCompactMarkerCount: Number.isFinite(Number(raw.lastCompactMarkerCount))
        ? Math.max(0, Math.floor(Number(raw.lastCompactMarkerCount)))
        : 0,
      lastCompactSource: raw.lastCompactSource || '',
      lastCompactAt: Number.isFinite(Number(raw.lastCompactAt)) ? Number(raw.lastCompactAt) : 0,
      updatedAt: raw.updatedAt || '',
    },
  };
}

function saveSessionState(statePath, state) {
  try {
    fs.writeFileSync(
      statePath,
      JSON.stringify({ ...state, updatedAt: new Date().toISOString() }),
      'utf8'
    );
  } catch {
    // Non-fatal: never block the conversation
  }
}

function evaluateWaterline(payload, config, eventName = '', prevState = null) {
  const transcriptPath = payload.transcriptPath || payload.transcript_path || '';
  const stats = inspectTranscript(transcriptPath);
  const reportedSteps = Number(payload.initialNumSteps ?? payload.stepIdx ?? 0) || 0;
  const rawSteps = Math.max(reportedSteps, stats.lines);

  const isPreCompact =
    eventName === 'precompact' ||
    String(payload.hook_event_name || payload.hookEventName || '').toLowerCase() === 'precompact';
  const promptText = extractUserPrompt(payload);
  const isPromptCompact = !isPreCompact && isCompactCommand(promptText);

  const state = prevState
    ? { ...prevState }
    : {
        lastLevel: 'ok',
        compactCount: 0,
        lastBytes: 0,
        lastSteps: 0,
        baselineBytes: 0,
        baselineSteps: 0,
        lastCompactMarkerCount: 0,
        lastCompactSource: '',
        lastCompactAt: 0,
      };

  const now = Date.now();
  let compactDetected = false;
  let compactSignal = '';

  const isRecentCrossSignal = (incomingSource) =>
    state.lastLevel === 'ok' &&
    Boolean(state.lastCompactSource) &&
    state.lastCompactSource !== incomingSource &&
    state.lastCompactAt > 0 &&
    now - state.lastCompactAt < CROSS_SIGNAL_DEBOUNCE_MS;

  if (isPromptCompact) {
    compactDetected = true;
    compactSignal = 'prompt';
    state.compactCount += 1;
    state.baselineBytes = stats.bytes;
    state.baselineSteps = rawSteps;
    state.lastLevel = 'ok';
    state.lastCompactSource = 'prompt';
    state.lastCompactAt = now;
  } else if (isPreCompact) {
    compactDetected = true;
    compactSignal = 'precompact';
    if (!isRecentCrossSignal('precompact')) {
      state.compactCount += 1;
      state.lastCompactSource = 'precompact';
      state.lastCompactAt = now;
    }
    state.baselineBytes = stats.bytes;
    state.baselineSteps = rawSteps;
  } else if (stats.compactMarkers > state.lastCompactMarkerCount) {
    const delta = stats.compactMarkers - state.lastCompactMarkerCount;
    compactDetected = true;
    compactSignal = 'marker';
    if (!isRecentCrossSignal('marker')) {
      state.compactCount += delta;
      state.lastCompactSource = 'marker';
      state.lastCompactAt = now;
    }
    state.baselineBytes = stats.bytes;
    state.baselineSteps = rawSteps;
    state.lastLevel = 'ok';
  } else if (state.lastBytes > 0 && stats.exists && stats.bytes < state.lastBytes * COMPACT_SHRINK_RATIO) {
    compactDetected = true;
    compactSignal = 'shrink';
    if (!isRecentCrossSignal('shrink')) {
      state.compactCount += 1;
      state.lastCompactSource = 'shrink';
      state.lastCompactAt = now;
    }
    state.baselineBytes = stats.bytes;
    state.baselineSteps = rawSteps;
    state.lastLevel = 'ok';
  }

  state.lastBytes = stats.bytes;
  state.lastSteps = rawSteps;
  state.lastCompactMarkerCount = Math.max(state.lastCompactMarkerCount, stats.compactMarkers);

  // Calculate effective bytes/steps since last compaction
  let effectiveBytes = stats.bytes;
  let effectiveSteps = rawSteps;

  if (state.compactCount > 0 && state.baselineBytes > 0) {
    if (stats.bytes < state.baselineBytes) {
      effectiveBytes = stats.bytes;
    } else {
      const carryoverBytes = Math.round(config.maxContextTokens * config.bytesPerToken * COMPACT_CARRYOVER_RATIO);
      effectiveBytes = (stats.bytes - state.baselineBytes) + carryoverBytes;
    }
  }

  if (state.compactCount > 0 && state.baselineSteps > 0) {
    effectiveSteps = rawSteps < state.baselineSteps ? rawSteps : Math.max(0, rawSteps - state.baselineSteps);
  }

  const estimatedTokens = effectiveBytes > 0 ? Math.round(effectiveBytes / config.bytesPerToken) : 0;
  const percent = config.maxContextTokens > 0
    ? Math.min(100, Math.round((estimatedTokens / config.maxContextTokens) * 100))
    : 0;

  let level = 'ok';
  let reason = 'below_threshold';

  if (isPromptCompact) {
    level = 'ok';
    reason = 'compact_command';
  } else if (isPreCompact) {
    level = 'urgent';
    reason = 'precompact';
  } else if (percent >= config.urgentPercent || effectiveSteps >= config.urgentSteps) {
    level = 'urgent';
    reason = percent >= config.urgentPercent ? 'token_estimate' : 'step_count';
  } else if (percent >= config.warnPercent || effectiveSteps >= config.warnSteps) {
    level = 'warn';
    reason = percent >= config.warnPercent ? 'token_estimate' : 'step_count';
  }

  return {
    level,
    reason,
    percent,
    estimatedTokens,
    steps: effectiveSteps,
    bytes: effectiveBytes,
    rawBytes: stats.bytes,
    transcriptFound: stats.exists,
    compactCount: state.compactCount,
    compactDetected,
    compactSignal,
    nextState: state,
  };
}

function shouldEmit(sessionId, level, env = process.env, preloaded = null) {
  const loaded = preloaded || loadSessionState(sessionId, env);
  const statePath = loaded.statePath;
  const state = { ...loaded.state };

  if (level === 'ok') {
    saveSessionState(statePath, state);
    return false;
  }

  if (env.AUTO_HANDOFF_DISABLE_DEDUP === '1') {
    saveSessionState(statePath, { ...state, lastLevel: level });
    return true;
  }

  const rank = { ok: 0, warn: 1, urgent: 2 };
  const prevRank = rank[state.lastLevel] || 0;
  const currRank = rank[level] || 0;

  if (currRank <= prevRank) {
    saveSessionState(statePath, state);
    return false;
  }

  state.lastLevel = level;
  saveSessionState(statePath, state);
  return true;
}

function formatMessages(metrics, config) {
  const isEn = String(config.language || 'zh').startsWith('en');
  const approxK = Math.max(1, Math.round(metrics.estimatedTokens / 1000));
  const maxCompacts = Number.isFinite(Number(config.maxCompacts)) ? Math.max(0, Math.floor(Number(config.maxCompacts))) : 2;
  const compactCount = Number.isFinite(Number(metrics.compactCount)) ? Math.max(0, Math.floor(Number(metrics.compactCount))) : 0;
  const shownCount = maxCompacts > 0 ? Math.min(compactCount, maxCompacts) : 0;
  const isPreCompact = metrics.reason === 'precompact';
  const canCompact = maxCompacts > 0 && !isPreCompact && compactCount < maxCompacts;

  const progressZh = maxCompacts > 0 ? `（已压缩 ${shownCount}/${maxCompacts}）` : '';
  const progressEn = maxCompacts > 0 ? ` (compacted ${shownCount}/${maxCompacts})` : '';

  const detail = isPreCompact
    ? (isEn ? 'Auto-compaction is about to run' : '系统即将自动压缩上下文')
    : (isEn
      ? `~${metrics.percent}% (~${approxK}k est. tokens, ${metrics.steps} steps)`
      : `约 ${metrics.percent}%（估算 ~${approxK}k tokens / ${metrics.steps} 步）`);

  if (canCompact) {
    if (metrics.level === 'urgent') {
      return {
        agentInstruction: isEn
          ? `[Auto Handoff Waterline: URGENT - ${detail}${progressEn}] After answering the user, append this concise 2-line alert at the end of your reply (replace the <...> placeholder with one <=15-word focus summary of this chat; do not add extra commentary):\n> [!WARNING]\n> **Context waterline is high (${detail}${progressEn}).** Compact now to stay sharp, or reply **"handoff"** for a fresh chat.\n> 💡 Copy & send: \`/compact Keep focus on: <current goal, key decisions, and next step in <=15 words>\``
          : `[Auto Handoff 水位提醒：高水位 - ${detail}${progressZh}] 请在正常回答完用户当前问题后，在回复末尾附上下面这段 2 行精简提醒（把尖括号里的占位符替换成你根据当前对话提炼的 1 句 25 字以内重点，不要展开解释）：\n> [!WARNING]\n> **滴！小助理紧急敲门啦${progressZh}：** 对话快装满啦（${detail}），建议立刻先压缩，或回 **「交接」** 换新框。\n> 💡 复制发送：\`/compact 重点保留：<用25字以内概括当前任务、已确认结论和下一步>\``,
      };
    }

    return {
      agentInstruction: isEn
        ? `[Auto Handoff Waterline: WARN - ${detail}${progressEn}] After answering the user, append this concise 2-line alert at the end of your reply (replace the <...> placeholder with one <=15-word focus summary of this chat; do not add extra commentary):\n> [!NOTE]\n> **Context waterline reached ${detail}${progressEn}.** Compact to free space, or reply **"handoff"** for a fresh chat.\n> 💡 Copy & send: \`/compact Keep focus on: <current goal, key decisions, and next step in <=15 words>\``
        : `[Auto Handoff 水位提醒：温和提醒 - ${detail}${progressZh}] 请在正常回答完用户当前问题后，在回复末尾附上下面这段 2 行精简提醒（把尖括号里的占位符替换成你根据当前对话提炼的 1 句 25 字以内重点，不要展开解释）：\n> [!NOTE]\n> **滴～小助理来报个信${progressZh}：** 水位约 ${metrics.percent}%，建议先压缩腾空间，或回 **「交接」** 直接换新框。\n> 💡 复制发送：\`/compact 重点保留：<用25字以内概括当前任务、已确认结论和下一步>\``,
    };
  }

  // Compaction limit reached (e.g. 2/2), PreCompact, or maxCompacts === 0 -> recommend fresh chat handoff
  if (metrics.level === 'urgent') {
    if (maxCompacts > 0 && !isPreCompact) {
      return {
        agentInstruction: isEn
          ? `[Auto Handoff Waterline: URGENT - ${detail}${progressEn}] After answering the user, append this visible alert block at the end of your reply:\n> [!WARNING]\n> **Context waterline is high (${detail}${progressEn}).** This chat has already been compacted ${maxCompacts}/${maxCompacts} times—reply **"handoff"** now to update \`HANDOFF.md\` and switch to a fresh chat.`
          : `[Auto Handoff 水位提醒：高水位 - ${detail}${progressZh}] 请在正常回答完用户当前问题后，在回复末尾附上下面这段醒目提醒：\n> [!WARNING]\n> **滴！小助理紧急敲门啦${progressZh}：** 这个聊天框已经压缩满 ${maxCompacts} 次且快装不下啦（${detail}），再压容易丢细节，快回我一句 **「交接」** 换个新框继续！🎒`,
      };
    }

    return {
      agentInstruction: isEn
        ? `[Auto Handoff Waterline: URGENT - ${detail}${progressEn}] After answering the user, append this visible alert block at the end of your reply:\n> [!WARNING]\n> **Context waterline is high (${detail}${progressEn}).** Reply **"handoff"** (or **"交接"**) now so I can update \`HANDOFF.md\` and generate a copy-ready opener for a fresh chat.`
        : `[Auto Handoff 水位提醒：高水位 - ${detail}${progressZh}] 请在正常回答完用户当前问题后，在回复末尾附上下面这段醒目提醒：\n> [!WARNING]\n> **滴！小助理紧急敲门啦${progressZh}：** 这个聊天框快装不下啦（${detail}），再聊下去容易变迷糊哦～快回我一句 **「交接」**，我马上帮你写好 \`HANDOFF.md\` + 新窗口开场白，咱们舒舒服服换个新框继续！🎒`,
    };
  }

  if (maxCompacts > 0) {
    return {
      agentInstruction: isEn
        ? `[Auto Handoff Waterline: WARN - ${detail}${progressEn}] After answering the user, append this brief alert block at the end of your reply:\n> [!NOTE]\n> **Context waterline reached ${detail}${progressEn}.** Compaction limit (${maxCompacts}/${maxCompacts}) reached—reply **"handoff"** at your next checkpoint to switch to a fresh chat.`
        : `[Auto Handoff 水位提醒：温和提醒 - ${detail}${progressZh}] 请在正常回答完用户当前问题后，在回复末尾附上下面这段简短提醒：\n> [!NOTE]\n> **滴～小助理来报个信${progressZh}：** 这个聊天框已经压缩满 ${maxCompacts} 次啦，忙完手头这一小步，建议直接回 **「交接」** 换个新窗口继续～✨`,
    };
  }

  return {
    agentInstruction: isEn
      ? `[Auto Handoff Waterline: WARN - ${detail}] After answering the user, append this brief alert block at the end of your reply:\n> [!NOTE]\n> **Context waterline reached ${detail}.** Whenever you hit a good checkpoint, reply **"handoff"** to prepare \`HANDOFF.md\` for a fresh chat.`
      : `[Auto Handoff 水位提醒：温和提醒 - ${detail}] 请在正常回答完用户当前问题后，在回复末尾附上下面这段简短提醒：\n> [!NOTE]\n> **滴～小助理来报个信：** 咱们这个聊天框已经聊得差不多啦（${detail}），忙完手头这一小步，随时回我一句 **「交接」**，我帮你把进度打包好带去新窗口～✨`,
  };
}

function buildHostOutput(host, eventName, metrics, config) {
  if (metrics.level === 'ok') return {};
  const { agentInstruction } = formatMessages(metrics, config);

  if (host === 'antigravity') {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: agentInstruction,
          },
        },
      ],
    };
  }

  const hookEventName = eventName === 'precompact' ? 'PreCompact' : 'UserPromptSubmit';
  return {
    hookSpecificOutput: {
      hookEventName,
      additionalContext: agentInstruction,
    },
  };
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const raw = await readStdin();
    if (!raw || !raw.trim()) {
      process.stdout.write('{}\n');
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      process.stdout.write('{}\n');
      return;
    }

    const host = detectHost(opts.host, payload);
    const config = loadConfig(process.env);
    const sessionId =
      payload.conversationId ||
      payload.session_id ||
      payload.transcriptPath ||
      payload.transcript_path ||
      `${host}-default`;

    const loaded = loadSessionState(sessionId, process.env);
    const metrics = evaluateWaterline(payload, config, opts.event, loaded.state);

    // For PreCompact, emit urgent now, but reset lastLevel to 'ok' afterward so the post-compact cycle can remind cleanly
    const isPreCompact = metrics.reason === 'precompact';
    const emit = shouldEmit(sessionId, metrics.level, process.env, {
      statePath: loaded.statePath,
      state: metrics.nextState,
    });

    if (isPreCompact) {
      saveSessionState(loaded.statePath, { ...metrics.nextState, lastLevel: 'ok' });
    }

    if (!emit) {
      process.stdout.write('{}\n');
      return;
    }

    const output = buildHostOutput(host, opts.event, metrics, config);
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    // Fail open: never block or crash the user's conversation
    process.stdout.write('{}\n');
  }
}

module.exports = {
  loadConfig,
  detectHost,
  extractUserPrompt,
  isCompactCommand,
  countCompactMarkers,
  inspectTranscript,
  evaluateWaterline,
  shouldEmit,
  formatMessages,
  buildHostOutput,
};

if (require.main === module) {
  main();
}
