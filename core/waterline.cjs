#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_CONFIG_PATH = path.join(__dirname, 'config.default.json');
const LOCAL_CONFIG_PATH = path.join(__dirname, 'config.json');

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
  if (env.AUTO_HANDOFF_LANG) merged.language = String(env.AUTO_HANDOFF_LANG).toLowerCase();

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

function inspectTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return { exists: false, bytes: 0, lines: 0 };
  }
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) return { exists: false, bytes: 0, lines: 0 };
    const bytes = stat.size;
    let lines = 0;
    // Fast newline count without parsing JSONL (capped at 16 MB for safety)
    if (bytes > 0 && bytes <= 16 * 1024 * 1024) {
      const buf = fs.readFileSync(transcriptPath);
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] === 10) lines += 1;
      }
      if (buf[buf.length - 1] !== 10) lines += 1;
    }
    return { exists: true, bytes, lines };
  } catch {
    return { exists: false, bytes: 0, lines: 0 };
  }
}

function evaluateWaterline(payload, config, eventName = '') {
  const transcriptPath = payload.transcriptPath || payload.transcript_path || '';
  const stats = inspectTranscript(transcriptPath);
  const estimatedTokens = stats.bytes > 0 ? Math.round(stats.bytes / config.bytesPerToken) : 0;
  const percent = config.maxContextTokens > 0
    ? Math.min(100, Math.round((estimatedTokens / config.maxContextTokens) * 100))
    : 0;

  const reportedSteps = Number(payload.initialNumSteps ?? payload.stepIdx ?? 0) || 0;
  const steps = Math.max(reportedSteps, stats.lines);

  const isPreCompact =
    eventName === 'precompact' ||
    String(payload.hook_event_name || payload.hookEventName || '').toLowerCase() === 'precompact';

  let level = 'ok';
  let reason = 'below_threshold';

  if (isPreCompact) {
    level = 'urgent';
    reason = 'precompact';
  } else if (percent >= config.urgentPercent || steps >= config.urgentSteps) {
    level = 'urgent';
    reason = percent >= config.urgentPercent ? 'token_estimate' : 'step_count';
  } else if (percent >= config.warnPercent || steps >= config.warnSteps) {
    level = 'warn';
    reason = percent >= config.warnPercent ? 'token_estimate' : 'step_count';
  }

  return {
    level,
    reason,
    percent,
    estimatedTokens,
    steps,
    bytes: stats.bytes,
    transcriptFound: stats.exists,
  };
}

function getStateFile(sessionId, env = process.env) {
  const dir = env.AUTO_HANDOFF_STATE_DIR || path.join(os.tmpdir(), 'auto-handoff-state');
  fs.mkdirSync(dir, { recursive: true });
  const key = crypto.createHash('sha256').update(String(sessionId || 'default')).digest('hex').slice(0, 16);
  return path.join(dir, `${key}.json`);
}

function shouldEmit(sessionId, level, env = process.env) {
  if (level === 'ok') return false;
  if (env.AUTO_HANDOFF_DISABLE_DEDUP === '1') return true;
  const rank = { ok: 0, warn: 1, urgent: 2 };
  const statePath = getStateFile(sessionId, env);
  const prev = safeReadJson(statePath);
  const prevRank = prev && prev.lastLevel ? (rank[prev.lastLevel] || 0) : 0;
  const currRank = rank[level] || 0;
  if (currRank <= prevRank) return false;
  try {
    fs.writeFileSync(
      statePath,
      JSON.stringify({ lastLevel: level, updatedAt: new Date().toISOString() }),
      'utf8'
    );
  } catch {
    // Non-fatal: still allow the reminder
  }
  return true;
}

function formatMessages(metrics, config) {
  const isEn = String(config.language || 'zh').startsWith('en');
  const approxK = Math.max(1, Math.round(metrics.estimatedTokens / 1000));
  const detail = metrics.reason === 'precompact'
    ? (isEn ? 'Auto-compaction is about to run' : '系统即将自动压缩上下文')
    : (isEn
      ? `~${metrics.percent}% (~${approxK}k est. tokens, ${metrics.steps} steps)`
      : `约 ${metrics.percent}%（估算 ~${approxK}k tokens / ${metrics.steps} 步）`);

  if (metrics.level === 'urgent') {
    return {
      agentInstruction: isEn
        ? `[Auto Handoff Waterline: URGENT - ${detail}] After answering the user, append this visible alert block at the end of your reply:\n> [!WARNING]\n> **Context waterline is high (${detail}).** Reply **"handoff"** (or **"交接"**) now so I can update \`HANDOFF.md\` and generate a copy-ready opener for a fresh chat.`
        : `[Auto Handoff 水位提醒：高水位 - ${detail}] 请在正常回答完用户当前问题后，在回复末尾附上下面这段醒目提醒：\n> [!WARNING]\n> **滴！小助理紧急敲门啦：** 这个聊天框快装不下啦（${detail}），再聊下去容易变迷糊哦～快回我一句 **「交接」**，我马上帮你写好 \`HANDOFF.md\` + 新窗口开场白，咱们舒舒服服换个新框继续！🎒`,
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
    const metrics = evaluateWaterline(payload, config, opts.event);
    const sessionId =
      payload.conversationId ||
      payload.session_id ||
      payload.transcriptPath ||
      payload.transcript_path ||
      `${host}-default`;

    if (!shouldEmit(sessionId, metrics.level, process.env)) {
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
  inspectTranscript,
  evaluateWaterline,
  shouldEmit,
  formatMessages,
  buildHostOutput,
};

if (require.main === module) {
  main();
}
