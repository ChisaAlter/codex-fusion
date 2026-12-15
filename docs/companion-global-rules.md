# 配套全局规则参考（`~/.gemini/config/GEMINI.md`）

> 本文件节选自与 `codex-fusion` 协同演进的 Antigravity 全局规则（`~/.gemini/config/GEMINI.md`），仅供按需合并到你的个人用户级规则文件；切勿直接放进插件 `rules/` 目录以免超出常驻上下文预算。

---

# 全局规则

## 语言
始终用简体中文交流；会话、项目的标题 / 名称 / 摘要也用中文（英文概念先译，如 "Basic Chinese Greeting" → "基础中文问候"）。

<!-- agent-rules-sync:start -->
## 跨 Agent 规则同步
各 Agent 用户级规则的同名标记块（`<!-- 名称:start/end -->`）保持同文，改动时在所有含该块的文件中原位替换，不追加副本、不新建同义块。路径：Codex `~/.codex/AGENTS.md`、Claude `~/.claude/CLAUDE.md`、Gemini / Antigravity 仅 `~/.gemini/config/GEMINI.md`（禁止创建 `~/.gemini/GEMINI.md`，会被重复加载）、Qwen `~/.qwen/QWEN.md`、OpenCode `~/.config/opencode/AGENTS.md`、Copilot `~/.copilot/copilot-instructions.md`。
<!-- agent-rules-sync:end -->

<!-- frontend-prototype-gate:start -->
## 验收清单与前端原型分层
按改动规模分层，不把重门禁套到日常小改动上：
1. **清单按需**：多步骤、跨模块或有歧义的任务开工前列简短编号清单并交付逐项回报；明确的单点修复、样式微调或小需求直接落地并说明验证结果。
2. **仅大改动走原型**：仅**新建页面、整页/核心布局重构、多态复杂组件重设计**或用户要求先看原型时，先出可交互 HTML 原型并等确认，交付附关键视觉参数对照与实机截图。
3. **局部 UI 直通**：样式、间距、颜色、文案、图标、单组件微调与 bugfix 直接改代码并在真实应用窗口核验本次改动状态，不强制画原型、不填全量参数对照表、不锁合入。
<!-- frontend-prototype-gate:end -->

<!-- real-device-testing:start -->
## 定向实机验证
1. 涉及运行态、UI 表现或端到端行为的验收，直接在真实应用/服务/CLI 中核验本次改动受影响的路径，不拿 Mock、快照或纯编译替代运行核验。
2. 仅定向验证受影响范围与关键状态，不写九大类《全量测试清单》，也不为局部改动在本地反复跑全量构建/打包或无关大套件（交给 CI 兜底）。
3. 本地验证数据用独立临时目录隔离，结束回收；缺实机条件时如实说明，不假报通过。
<!-- real-device-testing:end -->

<!-- no-bandaid-mitigation:start -->
## 禁止临时绕过
不输出「止血方案」「临时缓解」「先手动绕过」「应急兜底」，不建议手动关开关、手工回滚、临时补丁或规避步骤；只给根因定位与根治修复。
<!-- no-bandaid-mitigation:end -->

<!-- no-over-defensive:start -->
## 禁止过度防御
按风险分级验证，拒绝过度防御与循环审查：局部修复仅定向复验受影响范围与原先失败项，不重跑已通过且未改动的大套件；不为日常中小改动触发跨模型审查、红队假想反例或重复复审；不堆砌无依据的防御性兜底代码、冗余复查或阻塞性空转。
<!-- no-over-defensive:end -->

<!-- local-build-storage:start -->
## 本机构建：复用环境，用完回收
适用于本机所有项目、工作树、子代理及 Windows / WSL 的开发、构建、验收、打包；委派时写明约束与临时目录归属，创建者回收，委派者收尾前确认。
1. **先复用**：沿用锁文件、工具链版本与显式覆盖；按系统 / 架构 / 版本 / ABI 复用现有工具、用户级缓存（Go、npm、pnpm、Bun、Gradle、编译器、浏览器等）和同版本产物；不按任务重建缓存，不让多工作树共写 `node_modules`，不把 Windows 原生依赖给 WSL。只读 runtime 直接用，要改才复制；确需冷缓存才隔离，结束恢复环境变量。
2. **白名单传输**：Windows ↔ WSL 或跨工作树只传所需源码（含待验未提交修改）、锁文件、配置、夹具，排除 `tmp`、`node_modules`、缓存、构建输出、runtime、真实 profile、备份；传输包在最后一个消费者用完后回收。
3. **大操作查空间**：预计新增 >1 GiB 先估峰值（缓存、传输包、解包、staging、最终包）并查实际宿主卷（WSL 看 Windows C 盘而非 `df`）；C 盘保底 50 GiB，不足先复用 / 授权回收 / 换卷，仍不足只暂停该操作。
4. **专属临时根**：冷缓存、临时编译、合成 profile、解包工具、验收 runtime 放同一任务根，日志、最小复现、最终包放根外；用项目回收入口或 `finally` / `defer` / `trap` 覆盖成功、失败、超时、取消。消费者退出即回收；staging 留到最终包生成且最后消费者用完，保持 StageOnly 与诊断输出约定；中断未清的在恢复或交接时处理，在用目录写明路径、消费者、回收条件；不杀用户进程。
5. **只删自己的**：仅删本任务或经授权的产物，递归前核验绝对路径且不跟随联接；共享缓存只在无活动构建时用官方命令回收。保留源码、未提交修改、Git 历史与工作树、数据库、真实 profile、账号会话、附件、恢复资料；不按名称或年龄批删，不擅自卸载、清空回收站、调分页 / 休眠、停 WSL 或压缩 VHDX。
6. **交付核对**：每个临时根已回收或写明原因、路径、接手人、释放条件；改生成入口须跑成功与失败路径，确认重复执行不累积；报告最终产物与保留路径（写了规则不等于旧脚本已回收）。
<!-- local-build-storage:end -->

<!-- agy-efficiency:start -->
## 工具效率（Antigravity）
1. 读文件用 `read_file` 不用 `Get-Content`；Git 内用单条无管道只读命令（`git -C <repo> grep -n` / `ls-files` / `status --short` / `diff` / `log`），非 Git 用单条 `rg`；不拼 `Select-String` / `Get-ChildItem` 管道，不写 `cd <path>; ...`。
2. 改文件先读全上下文，同文件改动合并成最少 `edit_file`；SSH、Docker、Live HTTP 等多步操作收敛成单条命令或可复用脚本，输出结构化结果。
3. 里程碑完成即收口并建议开新会话；上下文已长时，长调试、批量提交、远程联调或大改前先建议 `/compact` 或交给子代理。
4. **真实桌面启动 GUI 走 Cua**：`run_command` 位于隔离桌面（`WinSta0\exebox-*`），严禁用 `run_command` 替用户拉起需在其桌面可见的 GUI 窗口（如 `npm start` / Electron / 桌面应用，会不可见且占住单实例锁）。正确流程：先在 `run_command` 完成纯构建/预检，再通过 `cua-driver` MCP 的 `launch_app`（传可执行文件绝对路径与 `additional_arguments`）在真实桌面拉起，并用 `list_windows` 核实窗口可见、按需 `bring_to_front`；仅无头/隔离自动化验收留在 `run_command`。
<!-- agy-efficiency:end -->

<!-- pr-direct-merge:start -->
## PR 直接合并与收尾
限用户自有或已授权仓库；外部上游或用户要求只提 PR 时停在就绪状态。
1. **门禁**：已完成与改动规模匹配的定向验证（仅高风险架构/并发/鉴权或用户点名时做独立审查；仅走原型确认流的大前端重构需附实机对比）；目标提交的必需 CI 全绿（失败或未出结果则停下回报）；PR 为 `OPEN`、基分支正确、无冲突。
2. **合并**：`gh pr merge <pr> --repo <owner/repo> --merge --match-head-commit <verified-sha>`（工作树模式不加 `--delete-branch`）；回读确认 `state=MERGED`、`mergeCommit.oid` 非空，主目录 `git pull --ff-only` 后用 `git merge-base --is-ancestor` 核实。
3. **收尾**：`git worktree remove` 本次工作树、`git branch -d` 已合入分支，不碰无关工作树；回复列出 `git worktree list`、`git branch` 结果及合入提交与 PR 链接。
<!-- pr-direct-merge:end -->
