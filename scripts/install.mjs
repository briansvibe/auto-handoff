#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const HOOK_MARKER = 'auto-handoff';

function parseArgs(argv) {
  const opts = { target: 'antigravity', uninstall: false, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) {
      opts.target = String(argv[++i]).toLowerCase();
    } else if (a === '--uninstall') {
      opts.uninstall = true;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    }
  }
  return opts;
}

function copyDir(src, dst, dryRun) {
  if (dryRun) {
    console.log(`[dry-run] copy ${src} -> ${dst}`);
    return;
  }
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, dstPath, false);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function copyFile(src, dst, dryRun) {
  if (dryRun) {
    console.log(`[dry-run] copy ${src} -> ${dst}`);
    return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function removePath(targetPath, dryRun) {
  if (!fs.existsSync(targetPath)) return;
  if (dryRun) {
    console.log(`[dry-run] remove ${targetPath}`);
    return;
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

function readJsonOrDefault(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonWithBackup(filePath, data, dryRun) {
  if (dryRun) {
    console.log(`[dry-run] update JSON ${filePath}`);
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.auto-handoff.bak`);
  }
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function isOurHookGroup(group) {
  if (!group || !Array.isArray(group.hooks)) return false;
  return group.hooks.some((h) => typeof h?.command === 'string' && h.command.includes(HOOK_MARKER));
}

function mergeEventHook(hooksObj, eventName, commandStr) {
  const list = Array.isArray(hooksObj[eventName]) ? hooksObj[eventName].filter((g) => !isOurHookGroup(g)) : [];
  list.push({
    hooks: [
      {
        type: 'command',
        command: commandStr,
        timeout: 5,
      },
    ],
  });
  hooksObj[eventName] = list;
}

function removeEventHook(hooksObj, eventName) {
  if (!Array.isArray(hooksObj[eventName])) return;
  const filtered = hooksObj[eventName].filter((g) => !isOurHookGroup(g));
  if (filtered.length === 0) {
    delete hooksObj[eventName];
  } else {
    hooksObj[eventName] = filtered;
  }
}

function installAntigravity(home, { uninstall, dryRun }) {
  const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'auto-handoff');
  if (uninstall) {
    removePath(pluginDir, dryRun);
    console.log(`[antigravity] Uninstalled plugin at ${pluginDir}`);
    return;
  }
  removePath(pluginDir, dryRun);
  copyFile(path.join(REPO_ROOT, 'plugin.json'), path.join(pluginDir, 'plugin.json'), dryRun);
  copyFile(path.join(REPO_ROOT, 'hooks.json'), path.join(pluginDir, 'hooks.json'), dryRun);
  copyFile(path.join(REPO_ROOT, 'LICENSE'), path.join(pluginDir, 'LICENSE'), dryRun);
  copyFile(path.join(REPO_ROOT, 'README.md'), path.join(pluginDir, 'README.md'), dryRun);
  copyDir(path.join(REPO_ROOT, 'core'), path.join(pluginDir, 'core'), dryRun);
  copyDir(path.join(REPO_ROOT, 'skills'), path.join(pluginDir, 'skills'), dryRun);
  console.log(`[antigravity] Installed plugin to ${pluginDir}`);
}

function installClaude(home, { uninstall, dryRun }) {
  const coreDir = path.join(home, '.claude', 'auto-handoff');
  const skillDir = path.join(home, '.claude', 'skills', 'handoff');
  const settingsPath = path.join(home, '.claude', 'settings.json');
  const waterlineScript = path.join(coreDir, 'core', 'waterline.cjs').replace(/\\/g, '/');

  if (uninstall) {
    removePath(coreDir, dryRun);
    removePath(skillDir, dryRun);
    if (fs.existsSync(settingsPath)) {
      const settings = readJsonOrDefault(settingsPath, {});
      if (settings.hooks && typeof settings.hooks === 'object') {
        removeEventHook(settings.hooks, 'UserPromptSubmit');
        removeEventHook(settings.hooks, 'PreCompact');
        if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
        writeJsonWithBackup(settingsPath, settings, dryRun);
      }
    }
    console.log(`[claude] Uninstalled auto-handoff from ${home}/.claude`);
    return;
  }

  copyDir(path.join(REPO_ROOT, 'core'), path.join(coreDir, 'core'), dryRun);
  copyDir(path.join(REPO_ROOT, 'skills', 'handoff'), skillDir, dryRun);

  const settings = readJsonOrDefault(settingsPath, {});
  if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};
  mergeEventHook(settings.hooks, 'UserPromptSubmit', `node "${waterlineScript}" --host claude`);
  mergeEventHook(settings.hooks, 'PreCompact', `node "${waterlineScript}" --host claude --event precompact`);
  writeJsonWithBackup(settingsPath, settings, dryRun);
  console.log(`[claude] Installed skill + hooks to ${home}/.claude`);
}

function installCodex(home, { uninstall, dryRun }) {
  const coreDir = path.join(home, '.codex', 'auto-handoff');
  const skillDir = path.join(home, '.codex', 'skills', 'handoff');
  const hooksPath = path.join(home, '.codex', 'hooks.json');
  const waterlineScript = path.join(coreDir, 'core', 'waterline.cjs').replace(/\\/g, '/');

  if (uninstall) {
    removePath(coreDir, dryRun);
    removePath(skillDir, dryRun);
    if (fs.existsSync(hooksPath)) {
      const doc = readJsonOrDefault(hooksPath, {});
      if (doc.hooks && typeof doc.hooks === 'object') {
        removeEventHook(doc.hooks, 'UserPromptSubmit');
        writeJsonWithBackup(hooksPath, doc, dryRun);
      }
    }
    console.log(`[codex] Uninstalled auto-handoff from ${home}/.codex`);
    return;
  }

  copyDir(path.join(REPO_ROOT, 'core'), path.join(coreDir, 'core'), dryRun);
  copyDir(path.join(REPO_ROOT, 'skills', 'handoff'), skillDir, dryRun);

  const doc = readJsonOrDefault(hooksPath, { hooks: {} });
  if (!doc.hooks || typeof doc.hooks !== 'object') doc.hooks = {};
  mergeEventHook(doc.hooks, 'UserPromptSubmit', `node "${waterlineScript}" --host codex`);
  writeJsonWithBackup(hooksPath, doc, dryRun);
  console.log(`[codex] Installed skill + hooks to ${home}/.codex`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const home = process.env.AUTO_HANDOFF_HOME || os.homedir();
  const validTargets = new Set(['antigravity', 'claude', 'codex', 'all']);
  if (!validTargets.has(opts.target)) {
    console.error(`Unsupported --target "${opts.target}". Use antigravity, claude, codex, or all.`);
    process.exit(1);
  }

  if (opts.target === 'antigravity' || opts.target === 'all') {
    installAntigravity(home, opts);
  }
  if (opts.target === 'claude' || opts.target === 'all') {
    installClaude(home, opts);
  }
  if (opts.target === 'codex' || opts.target === 'all') {
    installCodex(home, opts);
  }
}

main();
