#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { BANNED_TERMS, countLines, maskTerm, resolveCapacityRule } from "./health-gate.mjs";

const BARE_CODEX_EXEC_RE =
  /(?:^|\b(?:cmd(?:\.exe)?\s+\/[ck]|powershell(?:\.exe)?\s+[^\r\n]*?-(?:Command|c)|pwsh(?:\.exe)?\s+[^\r\n]*?-(?:Command|c))\s+["']?)\s*(?:&\s*)?["']?(?:[^\s"';|&]*?[\\/])?codex(?:\.exe)?["']?(?:\s+(?:-[A-Za-z]\s+(?:"[^"]*"|'[^']*'|\S+)|--[A-Za-z0-9-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?))*\s+exec(?:\s|$)/i;
const HELP_OR_VERSION_RE = /(?:^|\s|["'])(?:--help|-h|--version|-V)(?:\s|$|["'])/;

const emit = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
  process.exit(0);
};

function extractPluginRelPath(rawPath, baseCwd) {
  if (!rawPath) return null;
  const abs = path.resolve(baseCwd || process.cwd(), rawPath).replace(/\\/g, "/");
  const lower = abs.toLowerCase();
  const idx = lower.lastIndexOf("/plugins/codex-fusion/");
  if (idx === -1) return null;
  const offset = idx + "/plugins/codex-fusion/".length;
  return { absPath: abs, relPath: abs.slice(offset), relLower: lower.slice(offset) };
}

function simulateNextContent(toolName, args, absPath) {
  if (toolName === "write_file") {
    const incoming = String(args.Content ?? args.content ?? "");
    if (args.Append === true && fs.existsSync(absPath)) {
      try { return fs.readFileSync(absPath, "utf8") + incoming; } catch { return incoming; }
    }
    return incoming;
  }
  if (toolName === "edit_file") {
    const edits = Array.isArray(args.Edits)
      ? args.Edits
      : args.Target !== undefined
        ? [{ Target: args.Target, Replacement: args.Replacement ?? "" }]
        : [];
    if (fs.existsSync(absPath)) {
      try {
        let text = fs.readFileSync(absPath, "utf8");
        for (const item of edits) {
          const t = String(item?.Target ?? ""), r = String(item?.Replacement ?? "");
          if (t && text.includes(t)) text = text.split(t).join(r);
        }
        return text;
      } catch {}
    }
    return edits.map((e) => String(e?.Replacement ?? "")).join("\n");
  }
  return null;
}

let raw = "";
try { raw = fs.readFileSync(0, "utf8"); } catch { emit({ decision: "allow" }); }
if (!raw?.trim()) emit({ decision: "allow" });

let payload;
try { payload = JSON.parse(raw); } catch { emit({ decision: "allow" }); }

const toolName = String(payload?.toolCall?.name ?? "").toLowerCase();
const args = payload?.toolCall?.args ?? {};

if (toolName === "run_command") {
  const cmdLine = String(args.CommandLine ?? args.commandLine ?? args.command ?? "");
  if (!cmdLine) emit({ decision: "allow" });
  for (const seg of cmdLine.split(/[;|&\r\n]+/)) {
    const trimmed = seg.trim();
    if (!trimmed || trimmed.includes("codex-bridge.mjs")) continue;
    if (BARE_CODEX_EXEC_RE.test(trimmed) && !HELP_OR_VERSION_RE.test(trimmed)) {
      emit({
        decision: "deny",
        reason: "检测到裸调 codex exec（易命中旧版 CLI 或丢失单代理护栏）。请统一通过 codex-bridge.mjs 调用。",
      });
    }
  }
  emit({ decision: "allow" });
}

if (toolName === "write_file" || toolName === "edit_file") {
  const target = extractPluginRelPath(String(args.Path ?? args.path ?? ""), payload?.cwd);
  if (!target) emit({ decision: "allow" });
  const nextContent = simulateNextContent(toolName, args, target.absPath);
  if (nextContent === null) emit({ decision: "allow" });

  for (const term of BANNED_TERMS) {
    if (nextContent.includes(term)) {
      emit({ decision: "deny", reason: `插件文件 ${target.relPath} 命中禁用妥协词汇（${maskTerm(term)}）。请直接定位根因并落地根治方案。` });
    }
  }
  const rule = resolveCapacityRule(target.relLower);
  if (rule) {
    if (rule.forbidFrontmatter && /^---\r?\n/.test(nextContent)) {
      emit({ decision: "deny", reason: `插件常驻规则 ${target.relPath} 要求纯 Markdown，请移除顶部 YAML frontmatter。` });
    }
    const bytes = Buffer.byteLength(nextContent, "utf8"), lines = countLines(nextContent);
    if (bytes > rule.maxBytes || lines > rule.maxLines) {
      emit({ decision: "deny", reason: `定制文件 ${target.relPath} 超出容量红线（${bytes}B/${rule.maxBytes}B，${lines}行/${rule.maxLines}行）。请执行三向分流修剪。` });
    }
  }
}

emit({ decision: "allow" });
