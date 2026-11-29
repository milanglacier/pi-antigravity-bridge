# Antigravity CLI 配额行为调查报告与应对说明

> 调查基线：`pi-antigravity-bridge` v0.1.19 · Antigravity CLI (`agy`) 1.5.19 · 更新日期：2026-11-29

## 1. 背景与核心结论

近期社区用户反馈，升级 Antigravity CLI 至 `1.5.17` 及后续版本后，部分会话的订阅配额消耗明显加快。经核查上游官方回复、官方文档以及 `agy 1.5.19` 实测，确认原因与当前影响如下：

1. **官方已确认自定义 Agent 适用更高配额费率**：Antigravity CLI 上游协作者在 [antigravity-cli#1890](https://github.com/google-antigravity/antigravity-cli/issues/1890#issuecomment-7228660501) 中明确表示，使用自定义 Agent（包括 `--agent` 指定的 Agent、`.agents/agents/*`、插件 Agent 及其派生的子 Agent）时，适用更高费率是有意设计；默认 Agent 与官方内置 Agent 继续沿用标准费率。
2. **Gemini 4 Neon 实测归一化倍率约为 4×**：在 `agy 1.5.19` 同一账号、同一 `gemini-4-neon-xhigh` 模型、同一无工具短任务的单轮对照测试中，按官方标价折算后，自定义 Agent 会话在周配额与 5 小时配额上的扣减速率均为默认 Agent 的约 **4 倍**（周配额 **4.002×**，5 小时配额 **4.000×**）。该数据仅反映该版本、模型与测试样本下的实测结果。
3. **对 Pi Antigravity Bridge 的影响因工具模式而异**：
   - **`hybrid`（默认模式）与 `agy-tools`**：默认配置下省略 `--agent`，直接由 AGY 默认 Agent 运行主会话，走标准费率路径；单独开启 Pi MCP 桥接仍保持默认 Agent。
   - **`pi-tools`（可选模式）**：始终通过 `--agent pi-bridge` 启动自定义 Agent 以禁用 AGY 内置工具，因此走自定义 Agent 费率路径。
4. **我们的处理**：本项目严格遵守官方公开 ACP 契约与服务条款，不会修改官方 `agy` 程序，也不会篡改发往上游的计费分类字段。我们已将默认工具模式调整为 `hybrid`，让新用户和未显式固定模式的用户开箱即走标准费率路径；需要完整 Pi 工具链的用户仍可按需切换至 `pi-tools`。

---

## 2. 官方额度行为核查

### 2.1 官方已确认的分类规则

根据上游协作者在 [antigravity-cli#1890](https://github.com/google-antigravity/antigravity-cli/issues/1890#issuecomment-7228660501) 的公开答复以及客户端行为核查：

- **标准费率路径**：不传入 `--agent` 参数运行默认 Agent，或使用官方内置 Agent。客户端发出的常规生成请求归类为默认 Agent 请求（`agent`）。
- **自定义 Agent 费率路径**：通过 `--agent`、项目/全局自定义 Agent 配置或插件 Agent 启动的会话及其子 Agent。客户端在检测到自定义 Agent 会话后，会将常规生成请求标记为自定义 Agent 请求（`custom_agent`）。
- **官方给出的标准费率用法建议**：运行 `agy` 时省略 `--agent`，通过工作区或全局的 `AGENTS.md`、`GEMINI.md` 与 Skills 原生发现机制提供上下文指令与技能。

### 2.2 实测对照数据

为量化该差异，在 `agy 1.5.19` 环境下使用同一账号、同一模型 `gemini-4-neon-xhigh`，分别以默认 Agent（无 `--agent`）与自定义 Agent（带 `--agent`）执行同一无工具短任务各一轮。两组均未命中缓存（缓存读取为 0），输出 token 包含思考 token，结合 [Gemini API 官方定价](https://aistudio.google.com/docs/pricing#gemini-4-neon) 折算 API 等价金额后，账号配额扣减对照如下：

| 对照组 | 未缓存输入 token | 输出 token（含思考） | API 等价金额 | 周配额扣减（百分点） | 5 小时配额扣减（百分点） | 归一化扣减倍率 |
|---|---:|---:|---:|---:|---:|---|
| 默认 Agent（无 `--agent`） | 15,923 | 1,995 | $0.077694 | 0.012940 | 0.051796 | 1.00×（基准） |
| 自定义 Agent（带 `--agent`） | 460 | 3,050 | $0.047130 | 0.031416 | 0.125680 | 周 **4.002×** / 5 小时 **4.000×** |

观测要点：

- 即使在该单轮短任务中自定义 Agent 组的输入 token 明显更少，其实际单轮绝对配额扣减仍为默认组的约 **2.43×**。
- 在多轮长对话或频繁工具调用场景中，随着上下文规模拉齐，单位用量的费率倍率差异会更加明显。

### 2.3 尚未由官方公开确认的事项

以下细节尚未在 Google 公开文档中给出明确规格，特此说明范围限制，避免过度推断：

- **跨模型、跨配额池与跨版本适用范围**：官方尚未发布完整的内部费率表。上述约 4× 结果仅在 `agy 1.5.19` 与 `gemini-4-neon-xhigh` 样本上测得，Claude、GPT-OSS 等第三方模型配额池（`3p` 池）或不同订阅等级、后续版本是否全部适用相同倍率，仍待官方进一步确认。
- **单请求实时配额扣减与 5 小时窗口结算细则**：官方 ACP 接口仅返回 token 用量，交互式 `/usage` 提供账号窗口余额快照（参见 [套餐说明](https://antigravity.google/docs/plans/) 与 [`/usage` 文档](https://antigravity.google/docs/cli/commands/usage/)），状态栏的 `cost` 字段为按标价估算值。目前公开接口未提供单次请求的实时订阅配额扣减明细，也未公布 5 小时窗口的刷新粒度与结算延迟机制。
- **默认 Agent 的工具可见性独立控制**：官方 [权限规则](https://antigravity.google/docs/permissions/) 可控制工具执行审批，但是否支持在不启用自定义 Agent 的前提下将内置工具从模型可见列表中彻底隐藏，目前尚未见公开支持接口。

---

## 3. 对 Pi Antigravity Bridge 各模式与场景的影响

下表依据当前源码核查整理，说明不同工具模式与请求类型是否向 `agy acp` 传入 `--agent`：

| 模式或请求场景 | 默认是否传入 `--agent` | 对应 AGY 路径 | 原因与说明 |
|---|---|---|---|
| `hybrid`（默认模式） | 否 | 默认 Agent 路径 | 基础工具（`read`、`edit`、`write`、`bash`、`powershell`、`grep`、`find`、`ls`）由 AGY 原生执行，其余 Pi 扩展工具经标准 ACP MCP 提供。单独开启 Pi MCP 桥接仍走默认 Agent。 |
| `agy-tools`（默认配置） | 否 | 默认 Agent 路径 | 直接启动原版 `agy acp`，由 AGY 执行原生文件、终端、搜索、Subagents 与沙箱工具。单独开启 Pi MCP 桥接仍走默认 Agent。 |
| `pi-tools`（可选模式） | 是（`--agent pi-bridge`） | 自定义 Agent 路径 | 为彻底禁用 AGY 内置工具并将全部工具执行交由 Pi 处理，需加载包含 `tools: []` 的托管 Agent 配置。即使关闭全部 Pi 桥接开关，该模式仍会传入 `--agent`。 |
| 隔离辅助请求（`/compact` 摘要、`/tree` 分支摘要等） | 是（`--agent pi-bridge`） | 自定义 Agent 路径 | 当前版本为隔离主会话上下文并禁用工具调用，辅助单轮请求独立使用无工具的托管 Agent 配置，不受主会话模式影响。 |

### 在 `agy-tools` / `hybrid` 模式下会触发自定义 Agent 的 3 种配置

在 `agy-tools` 或 `hybrid` 模式下，只要满足以下任一条件，Bridge 就会生成并加载托管/自定义 Agent（传入 `--agent`），从而进入自定义 Agent 路径：

1. **显式设置了 `agyCustomAgent`**：在配置文件中指定了自定义 Agent 名称。
2. **关闭了 AGY 原生继承开关**：将 `agyInheritCustomizations` 或 `agyInheritMcp` 设为 `false`（两者默认为 `"auto"`，在 `agy-tools` 与 `hybrid` 下默认开启）。
3. **开启了 Pi Skills 或 `AGENTS.md` 桥接且产生了额外挂载内容**：将 `bridgePiSkills` 或 `bridgePiAgentsMd` 设为 `true`（两者默认为 `"auto"`，在 `agy-tools` 与 `hybrid` 下默认关闭），且存在 AGY 原生发现路径之外的 Pi 技能或规则文件时，Bridge 会打包生成本地挂载插件并通过 `--agent` 加载。

> **验证范围说明**：在 `agy 1.5.19` 实测中，已确认默认配置的 `hybrid` 会话省略 `--agent` 启动（worker 日志确认 `agentScript=false`）并通过本地 HTTP MCP 完成了工具发现（`tools/list`）；该模式下完整 MCP 工具执行（`tools/call`）与端到端配额对照仍在持续验证中。

---

## 4. 我们的处理方式与后续计划

### 4.1 坚持官方公开接口与合规边界

- **不修改 `agy` 本体，不篡改上游请求分类**：根据 [Google Antigravity 附加服务条款](https://antigravity.google/terms/)（第 6 条关于滥用、第三方工具接入与账户封禁风险的约定）以及 [Google 通用服务条款](https://policies.google.com/terms)，通过代理或补丁强行覆写计费类别属于非受支持行为并存在账号风险，本项目明确不采用此类方案。
- **遵循官方 ACP 契约**：所有会话创建、工具挂载与配置选项均通过官方公开的 [ACP 协议](https://antigravity.google/docs/ide/extensions/acp/) 与标准 MCP 通道完成，认证凭据全程由本机官方 `agy` 独立管理。

### 4.2 默认模式调整与兼容性处理

- **默认模式切换为 `hybrid`**：未显式配置 `toolMode` 时，默认由 AGY 原生执行基础工具并通过标准 MCP 保留 Pi 专属扩展工具，使主会话直接走 AGY 默认 Agent 的标准费率路径。
- **保留 `pi-tools` 完整能力**：经核查 `agy 1.5.19` 公开 ACP 协议，会话级公开配置项仅包含 `model`、`thought_level` 与 `mode`，目前不存在可在默认 Agent 中关闭 AGY 内置工具可见性的受支持接口。强依赖完整 Pi 工具链、Pi 审批流与 Pi 扩展生态的用户仍可通过 `/agy mode pi-tools` 或配置文件显式启用 `pi-tools`（已在 `~/.pi/agent/antigravity.json` 中显式写入 `"toolMode": "pi-tools"` 的用户会保留原设置）。

### 4.3 后续演进方向

1. **增强状态可见性**：计划在 `/agy status` 等状态展示中明确提示当前会话运行于默认 Agent 还是自定义 Agent 路径，方便用户即时核对。
2. **评估辅助请求优化**：在保证不污染主会话的前提下，研究 `/compact` 等隔离辅助请求能否安全减少对自定义 Agent 路径的依赖。
3. **跟进官方能力更新**：持续跟踪 Antigravity CLI 后续版本发布，若官方新增在默认 Agent 下受支持的工具可见性控制能力，或调整自定义 Agent 计费策略，将第一时间跟进适配。

---

## 5. 给用户的实用配置建议

### 5.1 优先按标准费率路径使用（默认 `hybrid` 或 `agy-tools`）

新安装与未显式配置 `toolMode` 的环境默认已处于 `hybrid` 模式。若此前曾手动保存过 `"toolMode": "pi-tools"`，可执行以下命令切回 `hybrid` 模式：

```text
/agy mode hybrid
```

若完全使用 Antigravity 原生工具生态（含 Subagents 与沙箱），可切换至 `agy-tools` 模式：

```text
/agy mode agy-tools
```

也可以直接编辑全局配置文件 `~/.pi/agent/antigravity.json`（或受信项目根目录的 `.pi/antigravity.json`）：

```json
{
  "toolMode": "hybrid",
  "bridgePiMcp": "auto",
  "bridgePiSkills": "auto",
  "bridgePiAgentsMd": "auto",
  "agyInheritCustomizations": "auto",
  "agyInheritMcp": "auto"
}
```

或通过环境变量临时指定：`PI_AGY_TOOL_MODE=hybrid`。

**切换注意事项**：

- 在已有 `pi-tools` 会话中执行 `/agy mode hybrid` 后，配置会立即持久化，下一次提问时会自动拆解旧绑定并创建新的 AGY 会话（期间会回放既有对话历史）。若当前会话已较长，建议切换模式后执行 `/new` 开启新会话，以减少历史回放带来的额外输入 token 消耗。
- 若在 `hybrid` 或 `agy-tools` 模式下需要使用 Pi 侧已配置的 MCP 工具，可执行 `/agy bridge mcp on`；单独开启 Pi MCP 桥接通过标准 ACP `mcpServers` 通道工作，不会触发自定义 Agent。

### 5.2 在标准费率路径下加载项目规则与技能

为保持默认 Agent 路径，请将 `bridgePiSkills` 与 `bridgePiAgentsMd` 保持为 `"auto"`（或 `"off"`），改由 Antigravity 原生配置发现机制加载规则与技能（参见 [官方配置发现文档](https://antigravity.google/docs/customization-discovery/)）：

- **项目规则**：放置在项目根目录的 `AGENTS.md` 或 `GEMINI.md`。
- **技能（Skills）**：放置在项目 `.agents/skills/` 或用户目录 `~/.gemini/config/skills/`。
- **双向共享给 Pi**：若希望 Pi 本身也能发现这些 Antigravity 技能，可在配置文件中设置 `"shareAgySkillsToPi": true`，该项仅向 Pi 侧反向注册技能，不影响 AGY 侧的默认 Agent 启动路径。

### 5.3 继续使用 `pi-tools` 模式时的注意事项

若工作流强依赖 Pi 自身的 `read` / `edit` / `write` / `bash` 工具实现、自定义工具审批 Hooks 或完整 Pi 工具沙箱，可继续使用 `pi-tools` 模式。建议结合交互式 `agy` 中的 `/usage` 命令定期观察 5 小时与周配额余量，合理规划模型与思考档位。

### 5.4 关于个人 OAuth 与其他官方认证方式

根据上游协作者在 [antigravity-cli#1493](https://github.com/google-antigravity/antigravity-cli/issues/1493#issuecomment-6814901159) 与 [antigravity-cli#1542](https://github.com/google-antigravity/antigravity-cli/issues/1542#issuecomment-6941368658) 中对条款第 6 条的说明：

- 个人 Google 账号订阅 OAuth（`oauth-personal`）适用于由人类用户直接交互驱动的 ACP 客户端会话。
- 若存在无人值守批处理、自动化调度或外层 Agent 框架编排等需求，官方支持改用 Gemini API Key（`gemini-api-key`）或 Google Cloud（`agent-platform`）认证方式，并遵循对应的 API 或云服务条款。

---

## 6. 参考资料

- [Antigravity CLI Issue #1890：自定义 Agent 配额费率官方回复](https://github.com/google-antigravity/antigravity-cli/issues/1890#issuecomment-7228660501)
- [Antigravity CLI Issue #1493：非编辑器 ACP 客户端与服务条款边界说明](https://github.com/google-antigravity/antigravity-cli/issues/1493#issuecomment-6814901159)
- [Antigravity CLI Issue #1542：外层框架提示词与历史包装条款边界说明](https://github.com/google-antigravity/antigravity-cli/issues/1542#issuecomment-6941368658)
- [Google Antigravity 文档：Other editors (ACP)](https://antigravity.google/docs/ide/extensions/acp/)
- [Google Antigravity 文档：Customization discovery](https://antigravity.google/docs/customization-discovery/)
- [Google Antigravity 文档：Permissions](https://antigravity.google/docs/permissions/)
- [Google Antigravity 文档：Plans](https://antigravity.google/docs/plans/)
- [Google Antigravity 文档：`/usage` 命令说明](https://antigravity.google/docs/cli/commands/usage/)
- [Google Antigravity 附加服务条款](https://antigravity.google/terms/)
- [Gemini API 定价：Gemini 4 Neon](https://aistudio.google.com/docs/pricing#gemini-4-neon)
- [Pi Antigravity Bridge 使用说明](../README.md)
