import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WATERLINE_SCRIPT = path.join(REPO_ROOT, 'core', 'waterline.cjs');
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'install.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSizedTranscript(dir, name, byteSize, lineCount = 20) {
  const filePath = path.join(dir, name);
  const perLine = Math.max(10, Math.floor(byteSize / lineCount));
  const chunk = `${'a'.repeat(perLine - 1)}\n`;
  fs.writeFileSync(filePath, chunk.repeat(lineCount), 'utf8');
  return filePath;
}

function runWaterline(args, stdinObj, envOverrides = {}) {
  const input = typeof stdinObj === 'string' ? stdinObj : JSON.stringify(stdinObj);
  const res = spawnSync(process.execPath, [WATERLINE_SCRIPT, ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ...envOverrides },
  });
  assert.equal(res.status, 0, `Expected exit 0, got ${res.status}, stderr=${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

test('Antigravity: silent below threshold, warns at 70%, deduplicates, escalates at 85%', () => {
  const tmp = makeTempDir('auto-handoff-agy-');
  const stateDir = path.join(tmp, 'state');
  const env = {
    AUTO_HANDOFF_STATE_DIR: stateDir,
    AUTO_HANDOFF_MAX_TOKENS: '1000',
    AUTO_HANDOFF_WARN_PCT: '70',
    AUTO_HANDOFF_URGENT_PCT: '85',
    AUTO_HANDOFF_LANG: 'zh',
  };

  // ~50% (500 tokens * 3.8 = 1900 bytes) -> ok
  const tLow = writeSizedTranscript(tmp, 'low.jsonl', 1900, 10);
  const outLow = runWaterline(['--host', 'antigravity'], {
    conversationId: 'conv-1',
    transcriptPath: tLow,
    initialNumSteps: 10,
  }, env);
  assert.deepEqual(outLow, {});

  // ~75% (750 tokens * 3.8 = 2850 bytes) -> warn once
  const tWarn = writeSizedTranscript(tmp, 'warn.jsonl', 2850, 20);
  const outWarn = runWaterline(['--host', 'antigravity'], {
    conversationId: 'conv-1',
    transcriptPath: tWarn,
    initialNumSteps: 20,
  }, env);
  assert.equal(outWarn.injectSteps.length, 1);
  assert.match(outWarn.injectSteps[0].systemMessage.systemMessage, /小助理来报个信/);

  // Same level again -> deduplicated (silent)
  const outWarnDup = runWaterline(['--host', 'antigravity'], {
    conversationId: 'conv-1',
    transcriptPath: tWarn,
    initialNumSteps: 25,
  }, env);
  assert.deepEqual(outWarnDup, {});

  // ~90% (900 tokens * 3.8 = 3420 bytes) -> escalates to urgent
  const tUrgent = writeSizedTranscript(tmp, 'urgent.jsonl', 3420, 30);
  const outUrgent = runWaterline(['--host', 'antigravity'], {
    conversationId: 'conv-1',
    transcriptPath: tUrgent,
    initialNumSteps: 30,
  }, env);
  assert.equal(outUrgent.injectSteps.length, 1);
  assert.match(outUrgent.injectSteps[0].systemMessage.systemMessage, /高水位/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Claude Code: UserPromptSubmit and PreCompact return hookSpecificOutput', () => {
  const tmp = makeTempDir('auto-handoff-claude-');
  const stateDir = path.join(tmp, 'state');
  const env = {
    AUTO_HANDOFF_STATE_DIR: stateDir,
    AUTO_HANDOFF_MAX_TOKENS: '1000',
    AUTO_HANDOFF_LANG: 'en',
  };

  const tWarn = writeSizedTranscript(tmp, 'claude.jsonl', 2850, 15);
  const outPrompt = runWaterline(['--host', 'claude'], {
    session_id: 'claude-sess-1',
    transcript_path: tWarn,
    hook_event_name: 'UserPromptSubmit',
  }, env);
  assert.equal(outPrompt.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(outPrompt.hookSpecificOutput.additionalContext, /WARN/);

  const outPreCompact = runWaterline(['--host', 'claude', '--event', 'precompact'], {
    session_id: 'claude-sess-1',
    transcript_path: tWarn,
    hook_event_name: 'PreCompact',
  }, env);
  assert.equal(outPreCompact.hookSpecificOutput.hookEventName, 'PreCompact');
  assert.match(outPreCompact.hookSpecificOutput.additionalContext, /URGENT/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Codex CLI: UserPromptSubmit returns hookSpecificOutput', () => {
  const tmp = makeTempDir('auto-handoff-codex-');
  const stateDir = path.join(tmp, 'state');
  const env = {
    AUTO_HANDOFF_STATE_DIR: stateDir,
    AUTO_HANDOFF_MAX_TOKENS: '1000',
  };

  const tUrgent = writeSizedTranscript(tmp, 'codex.jsonl', 3500, 15);
  const outCodex = runWaterline(['--host', 'codex'], {
    session_id: 'codex-sess-1',
    transcript_path: tUrgent,
    hook_event_name: 'UserPromptSubmit',
  }, env);
  assert.equal(outCodex.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(outCodex.hookSpecificOutput.additionalContext, /高水位/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Fail-open: malformed stdin and missing transcript never crash', () => {
  const outBadJson = runWaterline(['--host', 'antigravity'], '{not-valid-json');
  assert.deepEqual(outBadJson, {});

  const outMissing = runWaterline(['--host', 'antigravity'], {
    conversationId: 'missing-1',
    transcriptPath: '/nonexistent/path/transcript.jsonl',
  });
  assert.deepEqual(outMissing, {});
});

test('Compact lifecycle: 0/2 -> 1/2 -> 2/2 via /compact command, then recommends handoff', () => {
  const tmp = makeTempDir('auto-handoff-compact-');
  const stateDir = path.join(tmp, 'state');
  const env = {
    AUTO_HANDOFF_STATE_DIR: stateDir,
    AUTO_HANDOFF_MAX_TOKENS: '1000',
    AUTO_HANDOFF_WARN_PCT: '70',
    AUTO_HANDOFF_URGENT_PCT: '85',
    AUTO_HANDOFF_MAX_COMPACTS: '2',
    AUTO_HANDOFF_LANG: 'zh',
  };

  // Cycle 0 (0/2): ~75% -> recommends /compact with focus placeholder & shows 0/2
  const t1 = writeSizedTranscript(tmp, 'c1.jsonl', 2850, 20);
  const out0 = runWaterline(['--host', 'antigravity'], {
    conversationId: 'compact-sess-1',
    transcriptPath: t1,
    initialNumSteps: 20,
  }, env);
  assert.equal(out0.injectSteps.length, 1);
  assert.match(out0.injectSteps[0].systemMessage.systemMessage, /已压缩 0\/2/);
  assert.match(out0.injectSteps[0].systemMessage.systemMessage, /\/compact 重点保留：/);

  // User runs /compact (1st time) -> silent, count becomes 1, baseline resets
  const outCmd1 = runWaterline(['--host', 'antigravity'], {
    conversationId: 'compact-sess-1',
    transcriptPath: t1,
    prompt: '/compact 重点保留：重构方案与测试清单',
    initialNumSteps: 21,
  }, env);
  assert.deepEqual(outCmd1, {});

  // Immediately after 1st compact on append-only transcript -> carryover ~10% -> silent
  const outAfter1 = runWaterline(['--host', 'antigravity'], {
    conversationId: 'compact-sess-1',
    transcriptPath: t1,
    initialNumSteps: 22,
  }, env);
  assert.deepEqual(outAfter1, {});

  // Cycle 1 (1/2): append ~2470 bytes (65% new + 10% carryover = ~75%) -> reminds with 1/2 & /compact
  const t2 = writeSizedTranscript(tmp, 'c2.jsonl', 2850 + 2470, 35);
  const out1 = runWaterline(['--host', 'antigravity'], {
    conversationId: 'compact-sess-1',
    transcriptPath: t2,
    initialNumSteps: 35,
  }, env);
  assert.equal(out1.injectSteps.length, 1);
  assert.match(out1.injectSteps[0].systemMessage.systemMessage, /已压缩 1\/2/);
  assert.match(out1.injectSteps[0].systemMessage.systemMessage, /\/compact 重点保留：/);

  // User runs /compact (2nd time) -> silent, count becomes 2, baseline resets
  const outCmd2 = runWaterline(['--host', 'antigravity'], {
    conversationId: 'compact-sess-1',
    transcriptPath: t2,
    prompt: '/compact 重点保留：第二轮进度',
    initialNumSteps: 36,
  }, env);
  assert.deepEqual(outCmd2, {});

  // Cycle 2 (2/2): append ~2470 bytes -> limit reached, switches back to recommending handoff (no /compact prompt)
  const t3 = writeSizedTranscript(tmp, 'c3.jsonl', 2850 + 2470 + 2470, 50);
  const out2 = runWaterline(['--host', 'antigravity'], {
    conversationId: 'compact-sess-1',
    transcriptPath: t3,
    initialNumSteps: 50,
  }, env);
  assert.equal(out2.injectSteps.length, 1);
  const msg2 = out2.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg2, /已压缩 2\/2/);
  assert.match(msg2, /交接/);
  assert.doesNotMatch(msg2, /\/compact 重点保留：/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Compact detection via transcript shrink and JSONL compact_boundary marker', () => {
  const tmp = makeTempDir('auto-handoff-detect-');
  const stateDir = path.join(tmp, 'state');
  const env = {
    AUTO_HANDOFF_STATE_DIR: stateDir,
    AUTO_HANDOFF_MAX_TOKENS: '1000',
    AUTO_HANDOFF_MAX_COMPACTS: '2',
    AUTO_HANDOFF_LANG: 'en',
  };

  // Start at 75% -> 0/2 alert
  const tBig = writeSizedTranscript(tmp, 'big.jsonl', 2850, 20);
  const out0 = runWaterline(['--host', 'antigravity'], {
    conversationId: 'shrink-sess',
    transcriptPath: tBig,
  }, env);
  assert.match(out0.injectSteps[0].systemMessage.systemMessage, /compacted 0\/2/);
  assert.match(out0.injectSteps[0].systemMessage.systemMessage, /\/compact Keep focus on:/);

  // Transcript shrinks from 2850 -> 500 bytes -> auto-detected as compact #1
  const tSmall = writeSizedTranscript(tmp, 'small.jsonl', 500, 5);
  const outShrink = runWaterline(['--host', 'antigravity'], {
    conversationId: 'shrink-sess',
    transcriptPath: tSmall,
  }, env);
  assert.deepEqual(outShrink, {});

  // Grows back to 75% -> now shows compacted 1/2
  const out1 = runWaterline(['--host', 'antigravity'], {
    conversationId: 'shrink-sess',
    transcriptPath: tBig,
  }, env);
  assert.match(out1.injectSteps[0].systemMessage.systemMessage, /compacted 1\/2/);

  // Transcript gets a compact_boundary marker -> auto-detected as compact #2
  const tMarker = path.join(tmp, 'marker.jsonl');
  fs.writeFileSync(
    tMarker,
    `${fs.readFileSync(tBig, 'utf8')}{"type":"system","subtype":"compact_boundary"}\n`,
    'utf8'
  );
  const outMarker = runWaterline(['--host', 'antigravity'], {
    conversationId: 'shrink-sess',
    transcriptPath: tMarker,
  }, env);
  assert.deepEqual(outMarker, {});

  // Append more bytes past 70% -> now shows compacted 2/2 and recommends handoff
  fs.appendFileSync(tMarker, `${'b'.repeat(2499)}\n`, 'utf8');
  const out2 = runWaterline(['--host', 'antigravity'], {
    conversationId: 'shrink-sess',
    transcriptPath: tMarker,
  }, env);
  const msg2 = out2.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg2, /compacted 2\/2/);
  assert.match(msg2, /handoff/i);
  assert.doesNotMatch(msg2, /\/compact Keep focus on:/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('maxCompacts=0 disables compact suggestions and recommends handoff directly', () => {
  const tmp = makeTempDir('auto-handoff-zero-');
  const stateDir = path.join(tmp, 'state');
  const env = {
    AUTO_HANDOFF_STATE_DIR: stateDir,
    AUTO_HANDOFF_MAX_TOKENS: '1000',
    AUTO_HANDOFF_MAX_COMPACTS: '0',
    AUTO_HANDOFF_LANG: 'zh',
  };

  const tWarn = writeSizedTranscript(tmp, 'warn.jsonl', 2850, 20);
  const out = runWaterline(['--host', 'antigravity'], {
    conversationId: 'zero-sess',
    transcriptPath: tWarn,
  }, env);
  const msg = out.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg, /交接/);
  assert.doesNotMatch(msg, /已压缩/);
  assert.doesNotMatch(msg, /\/compact/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Installer and uninstaller handle all 3 hosts cleanly without clobbering existing hooks', () => {
  const fakeHome = makeTempDir('auto-handoff-home-');

  // Seed existing Claude settings with a pre-existing custom hook
  const claudeSettingsPath = path.join(fakeHome, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(claudeSettingsPath), { recursive: true });
  fs.writeFileSync(
    claudeSettingsPath,
    JSON.stringify({
      theme: 'dark',
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo keep-me' }] }],
      },
    }),
    'utf8'
  );

  // Install all
  const inst = spawnSync(process.execPath, [INSTALL_SCRIPT, '--target', 'all'], {
    encoding: 'utf8',
    env: { ...process.env, AUTO_HANDOFF_HOME: fakeHome },
  });
  assert.equal(inst.status, 0, inst.stderr);
  assert.ok(fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'auto-handoff', 'plugin.json')));
  assert.ok(fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'handoff', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(fakeHome, '.codex', 'skills', 'handoff', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(fakeHome, '.codex', 'hooks.json')));

  const mergedClaude = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  assert.equal(mergedClaude.theme, 'dark');
  assert.equal(mergedClaude.hooks.UserPromptSubmit.length, 2);
  assert.equal(mergedClaude.hooks.PreCompact.length, 1);

  // Uninstall all
  const uninst = spawnSync(process.execPath, [INSTALL_SCRIPT, '--target', 'all', '--uninstall'], {
    encoding: 'utf8',
    env: { ...process.env, AUTO_HANDOFF_HOME: fakeHome },
  });
  assert.equal(uninst.status, 0, uninst.stderr);
  assert.ok(!fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'auto-handoff')));
  assert.ok(!fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'handoff')));
  assert.ok(!fs.existsSync(path.join(fakeHome, '.codex', 'skills', 'handoff')));

  const restoredClaude = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  assert.equal(restoredClaude.theme, 'dark');
  assert.equal(restoredClaude.hooks.UserPromptSubmit.length, 1);
  assert.equal(restoredClaude.hooks.UserPromptSubmit[0].hooks[0].command, 'echo keep-me');
  assert.equal(restoredClaude.hooks.PreCompact, undefined);

  fs.rmSync(fakeHome, { recursive: true, force: true });
});
