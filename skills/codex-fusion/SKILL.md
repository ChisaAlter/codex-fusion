---
name: codex-fusion
description: >-
  适用于高风险架构重构、跨模块公共契约/IPC/Schema 变更、鉴权密钥与并发状态机，
  或用户明确要求独立设计、交叉审查、图文联合验收的场景。常规中小需求默认直通。
---

# Agent Fusion 双 Agent 工作流

## 路由

当前对话的 Agent 担任主控。脚本路径相对于本技能目录，使用 [fusion.mjs](./scripts/fusion.mjs)。有配置文件时通过 `--config <file.json>` 或 `CODEX_FUSION_CONFIG` 选择评审与模型。缺省使用本机 Codex。已有 Antigravity 私有网关配置的用户也可沿用 [codex-bridge.mjs](./scripts/codex-bridge.mjs)。

| 风险 | 使用场景 | 主控动作 |
|---|---|---|
| 常规 | 单模块功能、Bug 修复、局部 UI、测试、脚本与文档 | 直接实现，定向验证与 CI |
| 高风险 | 跨模块公共契约、较大重构或用户要求 | 定稿后一次 `review` |
| 独立设计 | 零基重设计、鉴权密钥与并发状态机 | 双方先独立设计，主控整合并实现，最后一次 `review` |

## 主控流程

1. 需要双盲设计时，读 [设计手册](./references/design-red-flags.md)。主控先独立形成方案，传给设计 Agent 的简报仅含需求和约束。调用 `node scripts/fusion.mjs --mode exec --tier xhigh --cwd <repo> --brief <requirements.md> --out <peer.md>`，再选一个基底整合。
2. 实现并本地定向验证。大前端重构锁定原型，在真实窗口核验并调用 [布局探针](./scripts/dom-layout-audit.mjs)。
3. 按 [审查规范](./references/review-rubric.md) 整理简报。调用 `node scripts/fusion.mjs --mode review --session <task-id> --cwd <repo> --brief <brief.md> --out <r1.md>`。图文联合审查按顺序追加 `--image <原型> --image <实机>`，共 2~6 张。每个任务独立目录和 ID，复核沿用同一 ID。
4. 仅明确的 P0 缺陷阻断。读取 JSON 的 `verdict` 和报告。审查退出码 `0` 表示 PASS，`3` 表示 BLOCK，`1` 表示执行或裁决错误，`2` 表示已达上限。小建议由主控判断并定向复验。
5. 首轮 P0 修补牵动核心逻辑时，最多一次闭集复核，追加 `--prev-review <r1.md>` 并将输出改为 `--out <r2.md>`。复核只检查原阻断项与修补引入的致命错误。超时、无效裁决也计入默认两轮预算。达到上限后向用户报告并交由用户裁决。

独立 CLI 的 `--mode run` 会启动可写主控，适用于用户要求把实现交由已配置主控执行的情形。主控或评审已经处于该流程中时，按收到的职责完成当前步骤，避免递归启动工作流。
