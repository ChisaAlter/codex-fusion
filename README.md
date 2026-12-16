# Agent Fusion · 双 Agent 协作

<p align="center">
  <img src="./assets/logo.svg" alt="codex-fusion logo" width="96" height="96" />
</p>

`codex-fusion` 让主控负责实现与验证，让独立的评审 Agent 检查高风险变更。两边可以使用不同的 CLI、不同的模型，也可以使用同一个模型的独立会话。常规改动只跑主控，架构任务可以先独立设计再整合。评审只阻断明确的 P0，默认最多两轮。

支持 **Codex、Claude Code、Gemini CLI、OpenCode、ACP v1 和自定义命令**。使用 Node.js 22.13+、Git 和所选 Agent 的 CLI，项目本身没有 npm 依赖。运行前在各自 CLI 中完成登录和模型配置。

## 先预览，再运行

```bash
git clone https://github.com/ChisaAlter/codex-fusion.git
cd codex-fusion
node skills/codex-fusion/scripts/fusion.mjs --config examples/fusion.json --mode run --risk design --dry-run
```

`--dry-run` 输出角色、模型、读写权限和条件步骤，跳过 CLI 调用、工作区写入和记账。`onBlock` 表示仅首轮阻断后才会执行。示例采用 Codex 主控、Claude Code 评审。[示例配置](./examples/fusion.json)

### 已经在编辑器或 Agent 里工作

当前宿主负责实现。把需求、改动边界、重点文件和验证结果写入简报，使用 `review` 审查工作区。省略配置时使用本机 Codex，也可以只配置 `agents.reviewer`。

```bash
node skills/codex-fusion/scripts/fusion.mjs --mode review \
  --config examples/fusion.json --cwd /path/to/repo --session checkout-42 \
  --brief /tmp/checkout-42/brief.md --out /tmp/checkout-42/r1.md
```

- 独立设计使用 `--mode exec --tier xhigh` 和只含需求约束的简报。主控先形成自己的方案，再读取对方的结果。
- 联合验收在 `review` 命令追加 `--image prototype.png --image actual.png`，按原型、实机顺序传 2~6 张图片。脚本检查文件头与 SHA-256，至少要有两份不同内容。图像能力还取决于所选模型。
- 需要复核时沿用 `--session`，追加 `--prev-review /tmp/checkout-42/r1.md` 并指定另一份 `--out`。复核只检查原阻断项和修补引入的致命错误。

### 由 CLI 启动可写主控

```bash
node skills/codex-fusion/scripts/fusion.mjs --mode run --risk high \
  --config examples/fusion.json --cwd /path/to/repo --session checkout-42 \
  --brief /tmp/checkout-42/requirements.md --out /tmp/checkout-42/report.md
```

| `--risk` | 执行顺序 |
| --- | --- |
| `normal`（默认） | 主控实现和验证。可用 `workflow.default_review` 开启常规任务评审 |
| `high` | 主控实现和验证 → 独立评审 |
| `design` | 双方各自收到同一简报 → 主控读两份方案后实现和验证 → 独立评审 |

开启审查时，首次 `BLOCK` 且预算允许，主控按报告修复一次，再由评审闭集核销。第一轮报告保存为 `<out>.r1.md`。超时或无效裁决会停止当前运行，按同一任务重试时仅重跑评审。需要图文验收时，在实现后采集新截图，使用上面的 `review` 命令。

## 替换 Agent 和模型

编辑 JSON 文件，用 `--config` 或 `CODEX_FUSION_CONFIG` 指定路径。配置只从显式指定的文件加载。`primary` 和 `reviewer` 负责实现和评审，`design` 与 `visual` 分别负责独立设计和图文联合审查，省略时沿用 `reviewer`。

```json
{
  "agents": {
    "primary": { "runtime": "claude-code", "model": "sonnet" },
    "reviewer": { "runtime": "codex", "effort": "high" },
    "design": { "runtime": "opencode", "model": "provider/model" },
    "visual": { "runtime": "gemini" }
  },
  "workflow": {
    "default_review": false,
    "blind_design": true,
    "max_review_rounds": 2
  }
}
```

将 `provider/model` 换为本机已配置的模型 ID。所有 CLI 都可以省略 `model` 使用自身默认模型。`executable` 可指定可执行文件或 JS 入口，含目录的相对路径按配置文件所在目录解析。Windows 可直接填写 `.exe` 或 npm 包的 `.js` 入口。`workflow.blind_design` 控制 `design` 的前置双方案，`max_review_rounds` 可以设为 1 或 2。

| `runtime` | 执行方式 | 评审约束 |
| --- | --- | --- |
| `host` | 当前宿主，仅可作为 `primary`，也是默认主控 | 宿主调用 `exec` 或 `review` |
| `codex` | `codex exec`，CLI ≥ 0.166.0 | `read-only` 沙箱，使用末次消息文件 |
| `claude-code` | `claude -p`，通过流式 JSON 传文本和图片 | `plan`，工具限 Read、Glob、Grep |
| `gemini` | `gemini` 非交互 JSON，图片经 `--acp` 传入 | `plan`，视觉任务需要支持 ACP 的版本 |
| `opencode` | `opencode run --format json` | `plan` Agent，使用 `--file` 传图 |
| `acp` | 通过标准输入输出与 ACP v1 Agent 通信 | 默认请求 `plan`，校验图片能力和 `end_turn` |
| `command` | 外部进程读取一份 JSON，返回一份 JSON | 由外部适配器落实 `readOnly` |

`run` 实现阶段分别使用 Codex `workspace-write`、Claude Code `acceptEdits`、Gemini `auto_edit`、OpenCode `build`。各 CLI、插件和自定义命令依照其实际权限执行。请使用信任的配置文件。模型授权、可用工具和图像格式支持由对应运行时决定。

### 接入 ACP 或其他 Agent

标准 ACP 客户端为每次调用建立独立会话。`readMode` 可改为服务端提供的只读模式 ID，`writeMode` 省略时采用服务端默认值。需要交互授权的工具请求会被取消。模型切换优先使用 `session/set_config_option`，也支持 `session/set_model`。

```json
{ "agents": { "reviewer": { "runtime": "acp", "executable": "gemini", "args": ["--acp"], "readMode": "plan" } } }
```

自定义 CLI、API 或本地模型可以用 `command` 接入。`args` 是原样传给进程的字符串数组，工作目录为 `--cwd`，进程直接启动。凭据由适配器从环境读取。

```json
{ "agents": { "reviewer": { "runtime": "command", "executable": "./my-agent.mjs", "model": "local-model" } } }
```

标准输入包含 `version: 1`、`role`、`mode`、`model`、`tier`、`readOnly`、`instructions`、`prompt` 和 `images`。图片项含临时文件绝对路径 `path` 与类型 `mime`，调用结束后清理。标准输出返回 `{"text":"报告正文","usage":{"input_tokens":120}}`，`usage` 可省略。审查报告末行须包含裁决，其他模式返回非空正文即可。

```text
<!-- gpt-review-verdict: {"verdict":"PASS","important":0,"pre_existing":0,"nit":0,"spec_gaps":0} -->
```

## 裁决与重试

| 退出码 | 含义 |
| --- | --- |
| `0` | 执行成功，启用审查时要求有效 `PASS` |
| `1` | 参数、进程、超时、缺失裁决或协议错误 |
| `2` | 本轮开始前已达到审查上限，交由用户决定 |
| `3` | 有效 `BLOCK`，或 `important` / `spec_gaps` 大于 0 |

标准输出为 JSON。`ok` 和 `status` 表示本次工作流结果，`processStatus` 保留底层退出码。`run` 的 `steps` 逐步记录耗时、角色、模型及各 CLI 返回的原始用量。`BLOCK`、评审进程失败和无效裁决会计入预算，`PASS` 重置连续失败数。仅只读步骤遇到指定瞬态网络错误时在同次调用内重试一次。

- 每个任务使用独立输出目录和稳定的 `--session`。会话标识依次取自参数、`CODEX_FUSION_SESSION`、Antigravity 的 `/brain/<id>/`，最后按简报绝对路径与输出目录生成。主分支 `main/master` 按会话隔离，特性分支通过 Git 基线、祖先关系和最多 80 个变更路径关联，统计窗口为 3 小时。
- `CODEX_FUSION_DATA_DIR` 默认指向 `~/.gemini/config/plugin-data/codex-fusion`，首次运行自动创建 `scoreboard.jsonl`。运行期间同一改动链互斥，结束后释放。历史账本的 `ok` 仅表示进程成功，统计时请以裁决为准。
- `--tier high|xhigh|max` 对应每次进程 240 / 360 / 540 秒。支持 `effort` 配置的运行时为 Codex 和 Claude Code。小改动与复核默认使用 `high`，首审达到 40 个文件或 1500 行增删时自动从 `high` 升到 `xhigh`，`--force-tier` 可固定档位。

## Antigravity 与 v3 迁移

```bash
git clone https://github.com/ChisaAlter/codex-fusion.git ~/.gemini/config/plugins/codex-fusion
```

插件标识、[路由](./rules/AGENTS.md)、[主技能](./skills/codex-fusion/SKILL.md)、[复盘技能](./skills/codex-retro/SKILL.md) 和原 [codex-bridge.mjs](./skills/codex-fusion/scripts/codex-bridge.mjs) 入口保留。旧入口无配置时沿用 `codex/gpt-6.2-sol`、`http://127.0.0.1:3425/backend-api/codex`、`~/.codex/magpie-desktop-models.json` 和旧上下文参数。新入口及显式配置默认使用本机 CLI 连接设置。Codex 仍支持 `CODEX_FUSION_CODEX_EXE`、`CODEX_FUSION_MODEL`、`CODEX_FUSION_GATEWAY_URL`（`off` 关闭网关注入）与 `CODEX_FUSION_CATALOG_PATH`。

v4 的阻断退出码改为 `3`，接入 CI 时请同步更新判断。`custom-review` 和 `visual-gate` 沿用相同裁决协议。旧 `review-uncommitted` 命令仅调用 Codex 原生审查并返回进程执行结果，自动化门禁请使用 `review`。

## 验证与资料

```bash
node --test tests/fusion.test.mjs
node skills/codex-fusion/scripts/health-gate.mjs
node skills/codex-fusion/scripts/dom-layout-audit.mjs --cdp-port 9222 --require-storage --out /tmp/layout-audit.json
```

自动化测试使用临时 Git 仓库和本地替身进程。最后一条命令用于已开放 CDP 端口的 Chromium / Electron 窗口。

[评审简报](./skills/codex-fusion/references/review-rubric.md) · [独立设计手册](./skills/codex-fusion/references/design-red-flags.md) · [历史表现](./plugin-data/scoreboard.md) · [经验候选池](./plugin-data/pitfalls-candidates.md) · [Antigravity 全局规则参考](./docs/companion-global-rules.md)

角色拆分参考 Aider 的 Architect / Editor，能力协商与消息传输参考 ACP。各 CLI 的参数和输出格式以对应项目的实现为依据。[Aider](https://github.com/Aider-AI/aider/blob/main/aider/coders/architect_coder.py) · [Agent Client Protocol](https://github.com/agentclientprotocol/agent-client-protocol) · [Codex](https://github.com/openai/codex) · [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-python) · [Gemini CLI](https://github.com/google-gemini/gemini-cli) · [OpenCode](https://github.com/anomalyco/opencode)
