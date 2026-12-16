import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GATE_MODES } from './review-history.mjs';

function imageType(buf) {
  if (buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 10 && /^GIF8[79]a$/.test(buf.toString('ascii', 0, 6))) return 'image/gif';
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export function validateAndFreezeImages(rawImages, tempRoot) {
  if (!rawImages?.length) return [];
  const dir = path.join(tempRoot, "imgs");
  fs.mkdirSync(dir, { recursive: true });
  return rawImages.map((raw, idx) => {
    const abs = path.resolve(raw);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`--image 文件不存在: ${abs}`);
    const ext = path.extname(abs).toLowerCase();
    if (![".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) throw new Error(`不支持的图像格式 "${ext}": ${abs}`);
    const buf = fs.readFileSync(abs);
    const mime = imageType(buf);
    if (!mime || mime !== 'image/' + (ext === '.jpg' ? 'jpeg' : ext.slice(1))) {
      throw new Error('图片格式与扩展名不匹配 ' + abs);
    }
    const dst = path.join(dir, `img-${idx + 1}${ext}`);
    fs.writeFileSync(dst, buf);
    return { fsPath: dst, mime, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
  });
}

export function extractReviewVerdict(outFilePath) {
  if (!outFilePath || !fs.existsSync(outFilePath)) return null;
  return parseVerdict(fs.readFileSync(outFilePath, 'utf8'));
}

export function parseVerdict(text) {
  const lastLine = text.trim().split(/\r?\n/).at(-1).trim();
  const match = lastLine.match(/^<!--\s*gpt-review-verdict:\s*(\{[^\r\n]+\})\s*-->$/i);
  if (!match) return null;
  let result;
  try { result = JSON.parse(match[1]); } catch { return null; }
  const { verdict, important, spec_gaps, pre_existing = 0, nit = 0 } = result;
  if (!['PASS', 'BLOCK'].includes(verdict)) return null;
  if (![important, spec_gaps, pre_existing, nit].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  return { verdict: important || spec_gaps ? 'BLOCK' : verdict, important, pre_existing, nit, spec_gaps };
}

export function buildDeveloperInstructions(mode, isRound2Verify, imageCount, isLargeChange = false) {
  if (!GATE_MODES.has(mode)) return null;
  const highSignalRules = [
    "P0-only 高信噪比审查铁律（禁止过度防御与循环找茬）：",
    "1. 与改动前 HEAD 一致且非本次目标的历史行为一律归 PRE_EXISTING（不阻断），严禁标 IMPORTANT 或 spec_gaps；",
    "2. 请只读检查工作区，不修改文件或委派其他 Agent。严禁因无法启动 GUI 或宿主系统设置而判 spec_gaps；",
    "3. 仅对确定性 P0 阻断缺陷（置信度 >= 90：必现运行时崩溃、数据丢失/损坏、真实安全或鉴权绕过、跨文件调用签名断裂、用户显式核心需求未实现、或肉眼立见的严重 UI 不可用/遮挡/贴底 <6px）标 IMPORTANT；",
    "4. 严禁因超出任务威胁模型的红队极端构造（如同进程恶意读取诊断信息、刻意拼错大小写绕过 lint、构造特殊符号链接等假想反例）、非 P0 防御性加固、主观风格或微调细节判 BLOCK，此类仅记 NIT（<= 3，不阻断）；无确定性 P0 缺陷时必须输出 PASS；",
    ...(isLargeChange && !isRound2Verify ? ["5. 当前为大范围变更：请优先聚焦简报列出的核心协议/状态/安全文件，跳过纯机械重命名与单测文件，确保单趟在时限内收敛输出最终裁决。"] : []),
    '所有计数均为非负整数。最后一行必须且只能输出单行 JSON 注释：<!-- gpt-review-verdict: {"verdict":"PASS","important":0,"pre_existing":0,"nit":0,"spec_gaps":0} -->（仅存在确定性 P0 时 important/spec_gaps > 0 且 verdict 填 "BLOCK"）。',
  ].join("\n");

  if (isRound2Verify) {
    return [
      `你是第 2 轮（最终闭集轮）P0 核销审查官${imageCount >= 2 ? `（含 ${imageCount} 张更新后对照图）` : ""}。`,
      "输入顶部附有【第 1 轮阻断报告】。你的职责严格锁定为：① 核销第 1 轮列出的确定性 P0 阻断项是否已修妥；② 检查本次修补自身是否引入直接崩溃。",
      "严禁移动球门：禁止在第 1 轮已存在代码或新边缘假设上发散新议题！第 1 轮 P0 已修妥且无新引入致命错误时必须输出 PASS。",
      highSignalRules,
    ].join("\n\n");
  }
  if (imageCount >= 2) {
    return [
      `你是代码 + 多模态视觉单趟联合终审官（已挂载 ${imageCount} 张图：图 1 为锁定原型基准，图 2+ 为真实应用窗口截图）。`,
      "在同一趟审查中核验：① 本次变更的核心逻辑正确性；② 图 2+ 相对图 1 是否存在肉眼立见的严重几何破版（遮挡不可用、裁切丢失、底栏贴底 <6px、隐形节点推歪对齐），忽略像素级微小差异。",
      highSignalRules,
    ].join("\n\n");
  }
  return ["你是高信噪比单趟代码终审官。聚焦审查本次代码变更的确定性 P0 缺陷与核心需求完成度。", highSignalRules].join("\n\n");
}
