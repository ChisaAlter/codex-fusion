---
name: codex-retro
description: >-
  适用于研发经验沉淀、踩坑复盘与工作流健康巡检。当用户发起 /learn、要求复盘总结失误，
  或演进账本累计满 10 条 scoreboard 记录需执行周期修剪巡检时触发。
---

# 四环生长与三向分流协议（`codex-retro`）

本技能驱动 `codex-fusion` 持续进化且严控体积，严禁把踩坑长文直接追加进全局 `GEMINI.md` 或 `rules/AGENTS.md`。

## 1. 读取零上下文账本
读取 `CODEX_FUSION_DATA_DIR`，默认 `~/.gemini/config/plugin-data/codex-fusion/`。
- `scoreboard.jsonl` 与 `scoreboard.md`：按角色、运行时、模型和档位核查耗时、Token 与真缺陷命中率。旧账本按 `verdict.verdict` 统计通过率，`ok` 在 v3 只表示进程成功。
- `pitfalls-candidates.md`：核查候选失误的累计计数 `count` 与证据。

## 2. 二次复现准入（Rule of Two）
- **单次进观察池**：首次偶发失误剥离具体文件名/行号/SHA，提炼通用模式记入 `pitfalls-candidates.md`（`count = 1`）；驻留超 30 天仍 `count == 1` 的条目巡检归档。
- **晋升门槛**：满 **`count >= 2`** 或用户显式发起 `/learn` 指定沉淀时，执行下方三向单向分流。

## 3. 三向单向分流（A → B → C，命中上层禁写下层文字）

| 通道 | 判定标准 | 落盘动作 | 常驻开销 |
| :--- | :--- | :--- | :---: |
| **A 沉入代码（首选）** | 命令参数、编码、清理回收、容量红线、禁用语法等可确定性拦截项 | 写入对应的工作流脚本、`hook-guard.mjs`、`hooks.json` 或业务仓库 Lint，**并整句删掉旧文字叮嘱** | **0 Token** |
| **B 沉入参考（次选）** | 仅关乎代码审查或特定技术栈（窗口材质/并发锁序/IPC）的语义判断 | 合入 [review-rubric.md](../codex-fusion/references/review-rubric.md)、[design-red-flags.md](../codex-fusion/references/design-red-flags.md) 或同目录 `references/*.md`（单文件 `<= 8000B`, `<= 180行`） | **平时 0 Token** |
| **C 微调主核（最严）** | 普遍影响选档判据、路由边界或技能激活词 | 修订 [codex-fusion/SKILL.md](../codex-fusion/SKILL.md)（`<= 4500B`, `<= 110行`）：**原位正向改写 + 一进一出**（守 CSO，禁文末堆砌） | 严控预算内 |

## 4. 调档校准与 `health-gate` 必跑收口
1. **自适应调档**：满 10 单复核 `scoreboard.jsonl`——某类任务 `high` 漏检则上调默认至 `xhigh`；某场景 `max` 连续 5 次较 `xhigh` 零额外真发现且耗时翻倍则回调至 `xhigh`。
2. **同步账本**：更新 `pitfalls-candidates.md` 晋升状态与 `scoreboard.md` 人类可读摘要表。
3. **健康门禁验绿**：修改任何定制文档或脚本后，必跑：
   在插件根目录运行 `node skills/codex-fusion/scripts/health-gate.mjs`
   确认退出码为 `0`、字节与行数 100% 达标且零死链后收口。
