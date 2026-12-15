#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * 通用 Chromium / Electron 渲染进程几何不变量探针（纯原生 DOM/CSSOM，零业务选择器耦合）：
 * 1. HORIZONTAL_VIEWPORT_OVERFLOW : 滚动根 scrollWidth 超出 clientWidth
 * 2. INVISIBLE_SIBLING_PUSH       : 横向 flex 中 opacity:0 / visibility:hidden 兄弟推歪可见内容
 * 3. GHOST_FLEX_GAP_INFLATION     : 单列纵向 flex/grid 中 <=1px 空壳流式子节点倍增 rowGap
 * 4. ROUNDED_PILL_SLAMMED_BOTTOM  : 视口下半区圆角交互输入栏贴死底边 (<6px) 或 CLIPPED_OUTSIDE_VIEWPORT
 * 5. FLOATING_OCCLUSION_BLEED     : 悬浮输入栏无实底护幕，后方穿过的正文块在左右侧翼裸露透出
 */
export const AUDIT_DOM_EXPRESSION = `(() => {
  const docEl = document.scrollingElement || document.documentElement;
  const clientW = docEl && docEl.clientWidth ? docEl.clientWidth : window.innerWidth;
  const vw = window.innerWidth, vh = docEl && docEl.clientHeight ? Math.min(window.innerHeight, docEl.clientHeight) : window.innerHeight;
  const violations = [];

  const describeEl = (el) => {
    if (!el || el.nodeType !== 1) return "<unknown>";
    const id = el.id ? "#" + el.id : "";
    const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\\s+/).slice(0, 3).join(".") : "";
    return el.tagName.toLowerCase() + id + cls;
  };
  const round1 = (n) => Math.round(n * 10) / 10;
  const roundRect = (r) => ({ x: round1(r.left), y: round1(r.top), w: round1(r.width), h: round1(r.height), right: round1(r.right), bottom: round1(r.bottom) });
  const isInFlow = (s) => s.display !== "none" && s.position !== "absolute" && s.position !== "fixed";
  const isPainted = (s) => Boolean(s && s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0.08);
  const parseAlpha = (bg) => {
    const m = (bg || "").match(/rgba?\\(\\s*\\d+\\s*,\\s*\\d+\\s*,\\s*\\d+(?:\\s*,\\s*([0-9.]+))?\\s*\\)/i);
    return !m ? 0 : m[1] === undefined ? 1 : parseFloat(m[1]);
  };
  const hasVisualShell = (s) => {
    const maxR = Math.max(parseFloat(s.borderTopLeftRadius) || 0, parseFloat(s.borderBottomLeftRadius) || 0, parseFloat(s.borderBottomRightRadius) || 0);
    const maxB = Math.max(parseFloat(s.borderTopWidth) || 0, parseFloat(s.borderBottomWidth) || 0);
    return maxR >= 6 || maxB >= 1 || parseAlpha(s.backgroundColor) >= 0.05 || (s.backgroundImage && s.backgroundImage !== "none") ||
      (s.boxShadow && s.boxShadow !== "none") || (s.backdropFilter && s.backdropFilter !== "none") || (s.webkitBackdropFilter && s.webkitBackdropFilter !== "none");
  };
  const hasOpaqueBackdrop = (s) => isPainted(s) && parseFloat(s.opacity || "1") >= 0.85 && ((s.backgroundImage && s.backgroundImage !== "none") || parseAlpha(s.backgroundColor) >= 0.85);
  const hasVisibleContent = (el, s, r) => r.width > 4 && r.height > 4 && isPainted(s) && (((el.innerText || el.textContent || "").trim().length > 0) || Boolean(el.querySelector("svg, img, canvas, input, textarea, button")));

  const computeClippedRect = (el) => {
    const r = el.getBoundingClientRect();
    let left = Math.max(0, r.left), top = Math.max(0, r.top), right = Math.min(vw, r.right), bottom = Math.min(vh, r.bottom);
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (!isPainted(cs)) return null;
      if (cs.overflowX !== "visible" || cs.overflowY !== "visible") {
        const pr = p.getBoundingClientRect();
        if (cs.overflowX !== "visible") { left = Math.max(left, pr.left); right = Math.min(right, pr.right); }
        if (cs.overflowY !== "visible") { top = Math.max(top, pr.top); bottom = Math.min(bottom, pr.bottom); }
      }
    }
    return right - left > 2 && bottom - top > 2 ? { left, top, right, bottom, width: right - left, height: bottom - top } : null;
  };

  const docScrollW = docEl ? docEl.scrollWidth : clientW;
  if (docScrollW > clientW + 1) {
    violations.push({ code: "HORIZONTAL_VIEWPORT_OVERFLOW", selector: describeEl(docEl || document.documentElement), detail: "文档 scrollWidth (" + docScrollW + "px) 超出 clientWidth (" + clientW + "px)", metrics: { scrollWidth: docScrollW, clientWidth: clientW, overflowPx: docScrollW - clientW } });
  }

  const allElements = Array.from(document.querySelectorAll("body *"));
  const veils = [], contentBlocks = [];
  const SEMANTIC_BLOCK_SEL = "p, pre, code, table, article, blockquote, li, img, [role='article'], [role='listitem']";

  for (const el of allElements) {
    const s = getComputedStyle(el);
    if (s.display === "none") continue;
    const r = el.getBoundingClientRect();

    if ((s.position === "fixed" || s.position === "sticky" || s.position === "absolute") && hasOpaqueBackdrop(s) && r.width >= vw * 0.4 && r.height >= 24 && r.bottom >= vh - 36) {
      veils.push({ el, rect: r });
    }
    if (el.matches(SEMANTIC_BLOCK_SEL) || (r.height >= 20 && r.height <= vh * 0.5 && hasVisualShell(s))) {
      const clipped = computeClippedRect(el);
      if (clipped && hasVisibleContent(el, s, clipped)) contentBlocks.push({ el, rect: clipped });
    }

    const isFlex = s.display === "flex" || s.display === "inline-flex";
    const isGrid = s.display === "grid" || s.display === "inline-grid";
    if (!(isFlex || isGrid) || r.width <= 20 || r.height <= 8) continue;

    const flow = [];
    for (const ch of el.children) {
      const cs = getComputedStyle(ch);
      if (isInFlow(cs)) flow.push({ el: ch, style: cs, rect: ch.getBoundingClientRect() });
    }
    if (flow.length < 2) continue;

    if (isFlex && (s.flexDirection === "row" || s.flexDirection === "row-reverse")) {
      const fwd = s.flexDirection === "row";
      for (let i = 0; i < flow.length - 1; i += 1) {
        const prev = flow[i];
        if (!(parseFloat(prev.style.opacity || "1") <= 0.02 || prev.style.visibility === "hidden") || prev.rect.width < 16) continue;
        for (let j = i + 1; j < flow.length; j += 1) {
          const curr = flow[j];
          if (!hasVisibleContent(curr.el, curr.style, curr.rect)) continue;
          const sameBand = Math.min(prev.rect.bottom, curr.rect.bottom) - Math.max(prev.rect.top, curr.rect.top) > 4;
          const pushed = fwd ? curr.rect.left >= prev.rect.right - 4 : curr.rect.right <= prev.rect.left + 4;
          if (sameBand && pushed) {
            violations.push({ code: "INVISIBLE_SIBLING_PUSH", selector: describeEl(el), invisibleChild: describeEl(prev.el), pushedChild: describeEl(curr.el), detail: "隐形兄弟 " + describeEl(prev.el) + " (" + Math.round(prev.rect.width) + "px) 推歪可见节点 " + describeEl(curr.el), metrics: { direction: s.flexDirection, invisibleWidthPx: round1(prev.rect.width) } });
            break;
          }
        }
      }
    }

    const cols = (s.gridTemplateColumns || "").trim();
    const singleTrack = (isFlex && (s.flexDirection === "column" || s.flexDirection === "column-reverse")) || (isGrid && !s.gridAutoFlow.includes("column") && (!cols || cols === "none" || cols.split(/\\s+/).length === 1));
    const rowGap = parseFloat(s.rowGap || "0") || 0;
    if (singleTrack && rowGap >= 6) {
      const ghosts = flow.filter((c) => c.rect.height <= 1 || ((parseFloat(c.style.opacity || "1") <= 0.02 || c.style.visibility === "hidden") && c.rect.height <= 4));
      const inflatedPx = ghosts.length * rowGap;
      if (ghosts.length >= 1 && ghosts.length < flow.length && inflatedPx >= 8) {
        violations.push({ code: "GHOST_FLEX_GAP_INFLATION", selector: describeEl(el), ghostSamples: ghosts.slice(0, 3).map((g) => describeEl(g.el)), detail: describeEl(el) + " 含 " + ghosts.length + " 个零高/隐形流式子节点，凭空撑大 " + Math.round(inflatedPx) + "px 纵向空白", metrics: { ghostChildCount: ghosts.length, rowGapPx: rowGap, inflatedGapPx: round1(inflatedPx) } });
      }
    }
  }

  const rawSurfaces = [];
  const inputCtrls = document.querySelectorAll("textarea, input:not([type='hidden']):not([type='checkbox']):not([type='radio']):not([type='file']):not([type='range']), [contenteditable='true'], [role='textbox']");
  for (const ctrl of inputCtrls) {
    const ir = ctrl.getBoundingClientRect();
    if (ir.width < 60 || ir.height < 14 || ir.top < vh * 0.5 || !isPainted(getComputedStyle(ctrl))) continue;
    let bestStyled = null, fallbackForm = null;
    for (let cur = ctrl; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      const cr = cur.getBoundingClientRect();
      if (cr.height > vh * 0.45 || cr.top < vh * 0.45) break;
      if (cr.width < 180 || cr.height < 28) continue;
      if (hasVisualShell(getComputedStyle(cur))) bestStyled = cur;
      if (cur.tagName === "FORM" || cur.getAttribute("role") === "search") fallbackForm = cur;
    }
    const picked = bestStyled || fallbackForm;
    if (picked && !rawSurfaces.includes(picked)) rawSurfaces.push(picked);
  }
  const inputSurfaces = rawSurfaces.filter((el) => !rawSurfaces.some((other) => other !== el && other.contains(el)));

  for (const el of inputSurfaces) {
    const s = getComputedStyle(el), rect = el.getBoundingClientRect();
    const bblR = parseFloat(s.borderBottomLeftRadius || "0") || 0, bbrR = parseFloat(s.borderBottomRightRadius || "0") || 0;
    const bottomGapPx = round1(vh - rect.bottom);

    if (rect.bottom > vh + 1 || rect.right > vw + 1 || rect.left < -1) {
      violations.push({ code: "CLIPPED_OUTSIDE_VIEWPORT", selector: describeEl(el), detail: describeEl(el) + " 越出视口边界被裁切", metrics: { rect: roundRect(rect), viewport: { vw, vh } } });
    } else if ((bblR >= 8 || bbrR >= 8) && bottomGapPx < 6) {
      violations.push({ code: "ROUNDED_PILL_SLAMMED_BOTTOM", selector: describeEl(el), detail: "圆角底部交互栏 " + describeEl(el) + " 距窗口底边仅 " + bottomGapPx + "px (< 6px 安全垫)", metrics: { bottomGapPx, borderRadiusPx: Math.max(bblR, bbrR), rect: roundRect(rect) } });
    }

    const probeY = Math.min(vh - 4, Math.max(4, rect.top + rect.height * 0.55));
    for (const blk of contentBlocks) {
      if (el.contains(blk.el) || blk.el.contains(el) || inputSurfaces.some((sf) => sf.contains(blk.el))) continue;
      const mr = blk.rect;
      const passesBehind = mr.right > rect.left + 16 && mr.left < rect.right - 16;
      const protrudesLeft = mr.left < rect.left - 4, protrudesRight = mr.right > rect.right + 4;
      if (!passesBehind || mr.top > probeY || mr.bottom < probeY || (!protrudesLeft && !protrudesRight)) continue;

      const checkX = protrudesRight ? Math.min(mr.right - 2, rect.right + 12) : Math.max(mr.left + 2, rect.left - 12);
      const veiled = veils.some((v) => !blk.el.contains(v.el) && v.rect.left <= checkX && v.rect.right >= checkX && v.rect.top <= probeY && v.rect.bottom >= probeY);
      if (!veiled) {
        violations.push({ code: "FLOATING_OCCLUSION_BLEED", selector: describeEl(el), bleedingElement: describeEl(blk.el), detail: "悬浮栏 " + describeEl(el) + " 侧翼 (" + Math.round(checkX) + "," + Math.round(probeY) + ") 裸露透出后方内容 " + describeEl(blk.el), metrics: { probePoint: { x: Math.round(checkX), y: Math.round(probeY) }, barRect: roundRect(rect), bleedRect: roundRect(mr) } });
        break;
      }
    }
  }

  let storageKeys = [], storageAccessible = true;
  try { storageKeys = Object.keys(window.localStorage || {}); } catch { storageAccessible = false; }

  return {
    ok: violations.length === 0,
    violationCount: violations.length,
    viewport: { width: vw, clientWidth: clientW, height: vh, dpr: window.devicePixelRatio || 1 },
    url: window.location.href,
    title: document.title,
    storageAccessible,
    storageKeyCount: storageKeys.length,
    storageKeysSample: storageKeys.slice(0, 20),
    violations,
  };
})()`;

export async function evaluateOverCdp(wsUrl, expression, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); try { ws.close(); } catch {} fn(arg); } };
    const timer = setTimeout(() => finish(reject, new Error(`CDP 超时 (${timeoutMs}ms): ${wsUrl}`)), timeoutMs);
    ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } })));
    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id !== 1) return;
        if (msg.error) return finish(reject, new Error(`CDP 报错: ${JSON.stringify(msg.error)}`));
        if (msg.result?.exceptionDetails) return finish(reject, new Error(`探针异常: ${msg.result.exceptionDetails.text || "exception"}`));
        finish(resolve, msg.result?.result?.value);
      } catch (err) { finish(reject, err); }
    });
    ws.addEventListener("close", () => finish(reject, new Error(`CDP 连接提前关闭: ${wsUrl}`)));
    ws.addEventListener("error", (err) => finish(reject, new Error(`CDP 连接失败 (${wsUrl}): ${err?.message || "error"}`)));
  });
}

export async function resolveCdpPageTarget(cdpPort, urlMatch = null, targetId = null) {
  const endpoint = `http://127.0.0.1:${Number(cdpPort)}/json/list`;
  const res = await fetch(endpoint);
  if (!res.ok) throw new Error(`访问 CDP 列表失败 (${res.status}): ${endpoint}`);
  let pages = ((await res.json()) || []).filter((t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url || "").startsWith("devtools://"));
  if (targetId) pages = pages.filter((t) => t.id === targetId);
  if (urlMatch) { const re = new RegExp(urlMatch, "i"); pages = pages.filter((t) => re.test(`${t.url || ""} ${t.title || ""}`)); }
  if (pages.length === 0) throw new Error(`端口 ${cdpPort} 未匹配到可调试页面目标`);
  if (pages.length > 1) throw new Error(`端口 ${cdpPort} 存在 ${pages.length} 个候选页面，请用 --url-match 或 --target-id 指定唯一窗口: ${pages.map((p) => `[${p.id}] ${p.url}`).join("; ")}`);
  return { targetId: pages[0].id || null, url: pages[0].url || "", wsUrl: pages[0].webSocketDebuggerUrl };
}

export async function runDomLayoutAudit({ cdpPort = null, wsUrl = null, urlMatch = null, targetId = null, requireStorage = false, outPath = null } = {}) {
  const resolved = wsUrl ? { targetId, wsUrl } : cdpPort ? await resolveCdpPageTarget(cdpPort, urlMatch, targetId) : null;
  if (!resolved?.wsUrl) throw new Error("必须指定 --cdp-port <port> 或 --ws-url <ws://...>");
  const report = await evaluateOverCdp(resolved.wsUrl, AUDIT_DOM_EXPRESSION);
  report.cdpTargetId = resolved.targetId;
  if (requireStorage && (!report.storageAccessible || Number(report.storageKeyCount ?? 0) === 0)) {
    report.violations.push({ code: "EMPTY_PERSISTENT_STORAGE", selector: "window.localStorage", detail: !report.storageAccessible ? "无法访问 localStorage" : "检测到空白 localStorage（须使用真实持久化用户状态而非空配置目录）" });
    report.violationCount = report.violations.length;
    report.ok = false;
  }
  if (outPath) { const abs = path.resolve(outPath); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, JSON.stringify(report, null, 2) + "\n", "utf8"); }
  return report;
}

function parseArgs(argv) {
  const opts = { cdpPort: null, wsUrl: null, urlMatch: null, targetId: null, requireStorage: false, outPath: null, printExpr: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i], next = () => { if (i + 1 >= argv.length) throw new Error(`参数 ${arg} 缺少取值`); return argv[++i]; };
    if (arg === "--cdp-port") opts.cdpPort = Number(next());
    else if (arg === "--ws-url") opts.wsUrl = next();
    else if (arg === "--url-match") opts.urlMatch = next();
    else if (arg === "--target-id") opts.targetId = next();
    else if (arg === "--require-storage") opts.requireStorage = true;
    else if (arg === "--out") opts.outPath = next();
    else if (arg === "--print-expr") opts.printExpr = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  (async () => {
    try {
      const opts = parseArgs(process.argv.slice(2));
      if (opts.help) { process.stdout.write("Usage: node dom-layout-audit.mjs --cdp-port <port> [--url-match <re>] [--target-id <id>] [--require-storage] [--out <file>]\n"); process.exit(0); }
      if (opts.printExpr) { process.stdout.write(AUDIT_DOM_EXPRESSION + "\n"); process.exit(0); }
      const report = await runDomLayoutAudit(opts);
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      process.exit(report.ok ? 0 : 1);
    } catch (err) {
      process.stdout.write(JSON.stringify({ ok: false, errorSummary: err instanceof Error ? err.message : String(err) }, null, 2) + "\n");
      process.exit(1);
    }
  })();
}
