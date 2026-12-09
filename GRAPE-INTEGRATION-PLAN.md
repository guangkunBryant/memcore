# memcore × grape 融合方案（源码通读后定稿）

> 日期：2026-12-10 ｜ 考察对象：gitcode.com/grape-dev/grape（server）+ grape-cli（两个仓全量源码通读）
> 方式：三个探索 agent 并行通读（server 执行链路 / CLI 与 skills / 文档与扩展面），结论交叉印证，全部带源码出处
> 前提：memcore v0.3.0（PG 17 + MCP 五工具 + Grounded Claims + tags 检索 + OKF 导出）

## 结论速览

grape 官方设计意图里**经验本该是资产**（README 三原则之一 "Experience is an asset — every run distils experience"），但它现在的经验体系有三个硬缺口，恰好全部落在 memcore 的能力射程内：

| grape 现状（源码实证） | 缺口 | memcore 对位能力 |
|---|---|---|
| 经验提炼靠正则（`context_digest.py` L36 `_REUSE_RE` 匹配「根因/教训/坑」等词） | 提炼质量=关键词运气 | mem_stage 语义化沉淀 + 人审升格 |
| 召回靠 scope 规则匹配 + 字符截断（`_build_agent_knowledge_section` L2038，无语义检索） | 问 A 答 B 的同类经验捞不回来 | mem_search tags 命中排序 + 摘要双通道 |
| 知识正文是裸 Markdown，无证据校验（OBS 文件 + DB 存 hash 仅为一致性） | 过期经验照样注入 prompt | Grounded Claims hash 自动标 stale |
| knowledge 写入对执行 agent 受限（CLI 侧 knowledge 写端点 user_only，tk_ 会话 403） | 干活的 agent 沉淀不了经验 | mem_stage 双通道设计：agent 写暂存、人审升格 |

**推荐方案：分三阶段挂接，P0 不改 grape 表结构、不改 worker，全部走函数级挂接 + env 开关。**

```mermaid
flowchart LR
    subgraph grape["grape 平台（零表结构改动）"]
        CT["complete_task<br>service.py L7770<br>任务终态单点"] -->|"P0 写钩子<br>digest+结论+events"| W
        CK["collect_knowledge_files<br>service.py L2306<br>任务物化单点"] -->|"P0 读第4源<br>memcore://evidence 文件"| M
        PB["prompt_builder L1422<br>上下文唯一入口"] -.->|"P2 语义召回段"| M
        OE["opencode 引擎<br>_assemble_env"] -.->|"P1 MCP 注入"| M
    end
    W["memcore-bridge<br>（grape 侧薄模块）"]
    M[("memcore<br>PG 17 + MCP<br>五工具+claims")]
```

## 一、grape 源码关键事实（方案的地基）

### 1.1 执行链路与「单点」结构（对 memcore 是利好）

grape 四进程（mgmt 3000 / worker 38082 / event / insight 38083）。任务链路：webhook → `run_pipeline`（`event_pipeline.py` L4024）→ `dispatch_node`（`pipeline_executor.py` L46，支持 emit/waterfall/serial/parallel 四种模式）→ `enqueue_task` 写 `agent_tasks` 表 → 认领（远端 worker HTTP claim 或本机 `local_claimer` 3s 轮询，`local_claimer.py` L488）→ 拉起 CLI agent（`agents/executor.py` L1577 `subprocess.Popen`，按引擎 opencode/codex/hermes/codearts 各有 Runtime 实现）→ 回报 `complete_task`（`engine/service.py` L7770）。

**关键结构特征**：任务终态有单点（`complete_task`），任务上下文物化有单点（`collect_knowledge_files`，`service.py` L2306），prompt 构造有单点（`build_devops_agent_prompt`，`prompt_builder.py` L1422）。**三个单点意味着 memcore 只需挂三个函数级钩子就能覆盖全平台所有 agent 类型**，不需要碰任何表结构。

### 1.2 grape 现有经验体系的真实形态

- **存储**：`agent_shared_knowledge` 表存索引/状态/审计，正文落工作区文件 + OBS 双写（`mgmt/knowledge.py` L1-15「正文落工作区文件，DB 仅存索引」，scope→路径映射 L283-293）。scope 五档：baseline（项目知识基线，`project_info/builder.py` 自动生成）/ issue / issue_agent / agent / member / manual。
- **写入**：agent 经 `POST /api/events/{seq}/knowledge`（`routes/events.py` L4606）自报，入 `knowledge_write_queue` 生产者-消费者队列异步落盘（L424-428 + 后台 worker L670）；CLI 侧 `knowledge entry create` 等端点为 user_only（grape-cli 内置契约快照 L88-98）。
- **召回**：`collect_knowledge_files` 三源收集（baseline + manual + agent 沉淀，L2306-2342）随任务物化到执行目录 `.knowledge/`（`agent.py` L5130-5154）；prompt 内联注入走 `scene_knowledge_ref` 表匹配（`prompt_builder.py` L2038-2067）+ `get_issue_summary` 拉其他 Issue 最新结论（L1664-1693）。
- **提炼**：`kernel/context_digest.py` L80 `build_digest` 用正则从结构化收尾（actions/conclusion/artifacts）里抽「验证证据/风险/可复用经验」（L36 `_REUSE_RE`：`根因|经验|教训|注意|避免|…|坑`），组织域做成「下派经验沉淀」知识 + 冷热分层（`org_context_retention.py` L4-22）。
- **明确没有的**：向量/语义检索（全部 scope 规则 + 数量截断）、证据时效校验（注入不校验内容是否仍成立）、跨仓库共享（scope 钉死在 repo_key 三维）。

### 1.3 MCP 支持现状（决定 P1 的必要性）

- **ACP 引擎会话的 `mcpServers` 参数硬编码空数组**（`hwcloud_acp.py` L675、`hermes_acp.py` L599、`codearts_acp.py` L306 等七处）——grape 目前没有任何把 MCP server 配置传给执行 agent 的通道。
- codex 引擎事件流已能解析 `mcp_tool_call`（`engine/codex.py` L32）；opencode 原生支持 MCP 配置文件——**即 agent 侧能力已备，缺的只是 grape 喂配置的口子**。
- 插件系统有 mcp-stdio / mcp-remote transport（`contracts/plugin.schema.json`），且插件市场有无代码转换向导（`plugin_market/mcp_converter.py` L43 `discover_tools` 直接对 MCP 端点跑 tools/list）——但 **mcp 型插件 `compat.engines` 当前钉死 `["codex"]`**（L6），且插件经服务端 `plugin_runner` 代跑而非注入 agent 会话。
- grape-cli 是契约驱动的无状态薄代理：**给 server OpenAPI 加 `mem_*` 端点，CLI 零改动自动长出 `grape mem search/read/...` 命令**（`registry.py` 第一设计原则 R7）。

## 二、融合方案（三阶段）

### 设计原则

1. **memcore 保持独立服务**（PG + MCP，进程与 grape 解耦），grape 侧只加一个薄桥接模块 `memcore_bridge.py`——grape 升级不背 memcore 的包，memcore 升级不背 grape 的表。
2. **零表结构改动**：P0 全部走函数级挂接 + env 开关（对齐 grape 现有 `GRAPE_LOCAL_CLAIMER` 式热切换惯例）。
3. **双库分工不合并**：grape knowledge 继续做「本仓库任务上下文」（文件随任务走，生命周期跟 Issue），memcore 做「跨仓库、跨 agent、长周期、带证据校验的精品经验」。**不双写正文**——grape 侧照旧，memcore 只收 digest 提炼后的候选经验，避免两库内容漂移。
4. **归因与安全对齐 grape 口径**：actor 用 `agent:{AGENT_NAME}`（任务 env 已注入）；memcore 凭据走 `env_extra` 加密信封通道（`agent.py` L4650），不走平台 token；memcore 纪律不变——agent 只能 mem_stage 进暂存区，升格走人工。

### P0：写入钩子 + 读取物化（1-2 天，零 worker 改动）

**写入（经验捕获）**：在 `service.complete_task`（L7770）终态收口链挂一个后置钩子：

- 输入现成：`build_digest` 已产出 `reusable` 字段（正则提炼的可复用经验）+ 结构化收尾 + repo_key/agent_type/issue_id/skill_name 全在任务行里。
- 桥接逻辑：`reusable` 非空才触发 → 调 memcore `mem_evidence`（原始收尾 + events 上下文落证据区）→ `mem_stage`（候选经验进暂存区，summary=conclusion 一行，tags=[repo_key, agent_type, skill_name]）。
- **灰度开关**：`MEMCORE_BRIDGE_URL`（空=关闭）+ `MEMCORE_BRIDGE_REPOS`（per-repo 白名单，对齐 `KNOWLEDGE_MAX_FILES` 的 per-repo JSON 覆盖模式）。
- 失败策略：memcore 不可达只记日志不阻断终态（try/except 包裹，与 `verify_coding_delivery_safe` 同款容错姿势，L7880）。

**读取（经验召回）**：在 `collect_knowledge_files`（L2306）增加第 4 源 `memcore`：

- 桥接按 repo_key + agent_type 调 `mem_search`，取 top-N（env `MEMCORE_RECALL_TOPN` 默认 3，预算可控）→ 只取 **core 区（已人审）+ claims 全部非 stale** 的条目 → 写成 `.knowledge/memcore/<id>-<slug>.md` 物化文件，`knowledge_files` JSON 本就是通用 dict，**worker 端 `_materialize_files` 零改动即随任务下发**。
- 文件头注入 claims 校验状态与 mem_read 提示词（教 agent 用 mem_search 深挖）。

**为什么 P0 是这两个钩子**：complete_task 与 collect_knowledge_files 是全平台覆盖面最大的两个单点；knowledge_files 物化通道让 agent「不经 MCP 也能读到记忆」（P1 之前 agent 还没有 MCP 通道），P0 就闭环「沉淀→人审→召回」全链路。

### P1：执行期 MCP 直连（2-4 天，per-engine 小改动）

让执行中的 agent 能主动查/写 memcore（而不只吃 P0 物化的静态文件）：

- **opencode 引擎（首选，改动最小）**：opencode 原生吃 MCP 配置文件。在 worker 的 `_assemble_env` / `get_env` 注入 `OPENCODE_CONFIG` 指向预生成的 memcore MCP 配置（stdio 指向本机 dist/server.js），agent 即获得 mem_search/mem_read 工具。
- **ACP 引擎**：放开各 `*_acp.py` 的 `mcpServers` 空数组硬编码，按任务 env 决定是否传 memcore（hwcloud 保持强制空——其协议不接受该字段）。codex 已能解析 `mcp_tool_call` 事件，天然兼容。
- **actor 链**：任务 env 的 `AGENT_NAME` → memcore actor=`agent:{AGENT_NAME}`，write_log 归因与 grape 任务审计可互相反查。
- **配套 skill**：发一个 `memcore-guidance` 技能包（照 grape-cli-guidance 形态：SKILL.md + references），经平台技能库注入，教 agent「开工先 mem_search 同类经验、收尾 mem_stage 结论、claims stale 的条目先核对再引用」。

### P2：插件化与 CLI 面（按需）

- **插件市场上架**：用官方转换向导 `POST /api/plugin-market/convert`（`source_type: "mcp_url"`）把 memcore 的 MCP 端点一键转成插件包，配 credentials 注入位 + permissions 出网白名单；绑定到 agent-defaults 后按 agent 类型自动可用。**前置**：mcp 型 `compat.engines` 需从 `["codex"]` 放开（源码 L6 钉死，需提 issue/PR 或走 cli adapter 曲线）。
- **CLI 契约扩展**：若希望「人/外部 agent 经 grape-cli 用记忆」，给 server OpenAPI 加 5 个 `mem_*` 只读端点（桥接 memcore），CLI 零改动长出 `grape mem search/read` 命令——注意 `x-token-scope` 标 dual，别重蹈 knowledge 组「读 dual/写 user_only」不对称的覆辙。

### 证据指针的 grape 适配（可靠性关键点）

memcore claims 三档证据中 `repo://` 用绝对路径，**在 grape 场景会快速失效**（任务 worktree 执行完即归档清理，`cleanup.py` L1740）。适配约定：

- 任务期沉淀的 claims 一律用 **`memcore://evidence/<id>`** 档（原始收尾 JSON + events 上下文已落证据区，hash 校验链路完整）；
- 指向代码事实的 claim 用 **`repo://<主仓检出路径>#Lx-Ly`**（grape 主仓常驻，非任务 worktree）或 GitCode 永久链接 + `ov://` 快照档（诚实标注无版本通道）；
- `promote.ts` 已有的「证据不可读拒绝挂载」守卫天然兜底。

### 风险与对策

| 风险 | 对策 |
|---|---|
| 记忆注入撑爆 prompt 预算 | top-N env 可配（默认 3）+ 只注入 core 区 + grape 已有 `_KNOWLEDGE_INJECT_MAX_CHARS` 截断先例 |
| 低质经验污染暂存区 | memcore 双通道设计天然隔离：agent 只进 staging，人审才进 core；grape 侧只召回 core |
| claims 在 grape 动态环境快速 stale | 上文「证据指针 grape 适配」约定 + stale 条目不进召回（P0 读侧过滤） |
| 多 worker 并发写 memcore | mem_stage 的 ON CONFLICT 原子归并已保证（v0.2 起实测）；PG 单点用 grape 同款「多实例共享 DB」先例（knowledge-obs-design.md） |
| grape 升级冲掉钩子 | 钩子集中在 3 个函数，桥接独立成模块；向上游提 PR 是长期解（grape 是 MIT 开源） |

## 三、验收口径（方案落地的测试红线）

沿用两轮压测同款红线：三 agent 真人模拟 + write_log 审计对账。P0 验收四问：

1. 带 `reusable` 的任务完成后，memcore write_log 出现对应 `agent:{AGENT_NAME}` 的 stage/evidence 记录？
2. 人审升格后，同 repo_key 新任务的 `.knowledge/memcore/` 物化出该条目且 claims 非 stale？
3. claims 指向的事实变更后，下次召回该条目被 stale 过滤排除？
4. memcore 宕机时任务终态与知识物化不阻断（容错实测）？

## 四、不建议的路线（含理由）

- **把 memcore 正文双写进 grape knowledge**：两库内容必然漂移，且 knowledge 条目 ≤10KB 上限装不下带证据链的记忆。
- **经插件 runner 代跑 memcore**：那是服务端侧调用（谁的任务在跑都分不清），丢失 agent 运行时直连的语义，P2 插件化前无意义。
- **A2A / custom_fields 承载记忆**：前者是任务交办协议，后者只进 env 不进 prompt，都不适合。
- **在 grape-cli 本地加记忆缓存**：违背其「无状态薄代理」第一设计原则。
