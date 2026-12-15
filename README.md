# 反重力 × GPT-6.2-Sol 极简双核工作流（`codex-fusion`）

<p align="center">
  <img src="./assets/logo.svg" alt="codex-fusion logo" width="96" height="96" />
</p>

`codex-fusion` 是面向 **反重力（Antigravity）** 的极简双核协同插件：**Gemini** 负责主控编码与真实窗口实机验证，**Codex `codex/gpt-6.2-sol`（`high` / `xhigh` / `max`）** 按需负责异族架构拆台与双盲设计（`--mode exec`），以及代码 + 多模态视觉单趟联合终审（`--mode review`）。

> 本 `README.md` 仅供人类查阅，不注入对话上下文。在 Antigravity 中安装后可在 [codex-fusion](customization://codex-fusion) 面板启停插件。

## 核心设计原则

- **默认免调，按风险按需启用**：常规单模块功能、Bug 修复、局部 UI、测试、脚本与文档改动直接走本地定向验证与 CI；仅在跨模块公共契约变更、零基重构、鉴权/密钥/并发状态机或用户点名时启用 Codex。
- **P0-only 单趟联合终审**：代码审查与多模态视觉对照在 `--mode review` 中一趟完成（支持 2~6 张异源截图 SHA-256 去重与魔数校验），存量 `HEAD` 行为与只读净室环境自动豁免，严禁过度防御式挑刺。
- **零外部依赖、零隐藏锁账本、零合入死锁**：无 `npm` 依赖，纯 Node.js ESM；基于 `scoreboard.jsonl` 与 Git `(anchorOid, branch, changedFiles)` 祖先图谱实现跨提交/防切分支绕过的 2 轮 `exit 2` 硬刹车，同时在 `main`/`master` 共享默认分支按 `sessionKey` 隔离并行会话。
- **四环生长与三向分流（`codex-retro`）**：实战失误按「二次复现准入（Rule of Two）」沉淀，优先 **A 沉入确定性脚本（0 Token）→ B 沉入按需参考文档 → C 原位改写主核**，并由 `health-gate.mjs` 守住容量、CSO、死链与禁词红线。

## 目录结构

```text
codex-fusion/
├── plugin.json                                     # Antigravity 插件清单
├── hooks.json                                      # PreToolUse 轻量无状态钩子 (timeout: 5s)
├── assets/logo.svg                                 # 插件图标
├── rules/AGENTS.md                                 # 4 行极薄全局路由指针 (<= 600B)
├── skills/
│   ├── codex-fusion/
│   │   ├── SKILL.md                                # 主工作流内核 (<= 4,500B)
│   │   ├── scripts/
│   │   │   ├── codex-bridge.mjs                    # 单趟代码+视觉桥接器 + 闭集 R2 + Git 图谱 2 轮硬刹车
│   │   │   ├── dom-layout-audit.mjs                # 零项目类名耦合的通用 Chromium/Electron CDP 几何探针
│   │   │   ├── health-gate.mjs                     # 容量、死链、CSO 与禁词单一真源巡检器
│   │   │   └── hook-guard.mjs                      # 复用 health-gate 规则真源的无状态钩子守卫
│   │   └── references/
│   │       ├── review-rubric.md                    # 高信噪比单趟审查规范与简报模板
│   │       └── design-red-flags.md                 # 深模块、删除测试与旧骨架废除表
│   └── codex-retro/
│       └── SKILL.md                                # 复盘三向分流技能
├── plugin-data/                                    # 演进账本（已脱敏，部署时放到 ~/.gemini/config/plugin-data/codex-fusion/）
│   ├── scoreboard.md                               # 各版本实测表现与演进总结（v2.0 → v3.2.1）
│   ├── pitfalls-candidates.md                      # 实战失误观察候选池与晋升记录（PF-01 ~ PF-15）
│   └── scoreboard.jsonl                            # 脱敏后的历史实测运行记录（132 条）
└── docs/
    └── companion-global-rules.md                   # 配套全局规则参考（源自 ~/.gemini/config/GEMINI.md）
```

## 快速安装

1. **克隆到 Antigravity 插件目录**：

```bash
git clone https://github.com/ChisaAlter/codex-fusion.git ~/.gemini/config/plugins/codex-fusion
```

2. **（可选）初始化演进账本目录**：

`codex-bridge.mjs` 默认读写 `~/.gemini/config/plugin-data/codex-fusion/`（平时 0 Token 常驻开销）。如需沿用本仓库的演进记录模板，可将 `plugin-data/` 复制过去；否则首次运行会自动创建空账本。

3. **（可选）合并配套全局规则**：

参考 [companion-global-rules.md](./docs/companion-global-rules.md)，按需将前端原型分层、定向实机验证、禁止过度防御等规则块合并到 `~/.gemini/config/GEMINI.md`。

4. **运行健康门禁自检**：

```bash
node ~/.gemini/config/plugins/codex-fusion/skills/codex-fusion/scripts/health-gate.mjs
```

## 环境变量配置（`codex-bridge.mjs`）

所有本机差异均可通过环境变量覆盖，无需修改源码：

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_FUSION_CODEX_EXE` | 自动探测（Windows 优先 `OpenAI.Codex` Appx，其次 `PATH` 中的 `codex`） | 指定 `codex` CLI 可执行文件绝对路径（要求版本 `>= 0.166.0`） |
| `CODEX_FUSION_GATEWAY_URL` | `http://127.0.0.1:3425/backend-api/codex` | 自定义 Codex API 网关地址；设为 `off` 或空字符串则不注入 `openai_base_url`，直连 Codex 默认端点 |
| `CODEX_FUSION_MODEL` | `codex/gpt-6.2-sol` | 指定审查与设计使用的模型标识 |
| `CODEX_FUSION_CATALOG_PATH` | `~/.codex/magpie-desktop-models.json` | 本地模型目录文件（存在时自动剥离 `multi_agent*` 字段避免子代理超时） |
| `CODEX_FUSION_DATA_DIR` | `~/.gemini/config/plugin-data/codex-fusion` | 覆盖 `scoreboard.jsonl` 等演进账本存放目录 |

## 常用命令示例

```bash
# 1. 纯代码高风险单趟终审
node ./skills/codex-fusion/scripts/codex-bridge.mjs \
  --mode review --tier high --cwd "/path/to/repo" \
  --brief "/tmp/brief.md" --out "/tmp/r1.md"

# 2. 大前端重构：代码 + 原型图/实机图单趟联合终审（2~6 张）
node ./skills/codex-fusion/scripts/codex-bridge.mjs \
  --mode review --tier xhigh --cwd "/path/to/repo" \
  --brief "/tmp/brief.md" \
  --image "/tmp/prototype.png" --image "/tmp/real-window.png" \
  --out "/tmp/r1.md"

# 3. 通用 Chromium / Electron CDP 几何破版探针
node ./skills/codex-fusion/scripts/dom-layout-audit.mjs \
  --cdp-port 9222 --require-storage --out "/tmp/layout-audit.json"

# 4. 插件健康门禁巡检（容量、CSO、死链、禁词）
node ./skills/codex-fusion/scripts/health-gate.mjs
```

## 文档与脚本导航

- 全局路由与主工作流：[AGENTS.md](./rules/AGENTS.md) ｜ [codex-fusion/SKILL.md](./skills/codex-fusion/SKILL.md) ｜ [codex-retro/SKILL.md](./skills/codex-retro/SKILL.md)
- 按需参考手册：[review-rubric.md](./skills/codex-fusion/references/review-rubric.md) ｜ [design-red-flags.md](./skills/codex-fusion/references/design-red-flags.md)
- 确定性脚本：[codex-bridge.mjs](./skills/codex-fusion/scripts/codex-bridge.mjs) ｜ [dom-layout-audit.mjs](./skills/codex-fusion/scripts/dom-layout-audit.mjs) ｜ [health-gate.mjs](./skills/codex-fusion/scripts/health-gate.mjs) ｜ [hook-guard.mjs](./skills/codex-fusion/scripts/hook-guard.mjs)
- 演进账本与配套规则：[scoreboard.md](./plugin-data/scoreboard.md) ｜ [pitfalls-candidates.md](./plugin-data/pitfalls-candidates.md) ｜ [companion-global-rules.md](./docs/companion-global-rules.md)
