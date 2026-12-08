# memcore v0.3.0 端到端测试报告（三 agent 真人模拟 + DB 审计对账）

> 测试日期：2026-12-09 ｜ 被测版本：v0.3.0（commit `a40400d`，9 文件 +603/-44）
> 测试方式：Orca 派发三个异构 agent（pi / opencode2 / hermes）模拟真人逐条发消息，与 54 轮压测同规格
> 审计基线：**以 write_log 数据库审计为 ground truth**，屏幕读取仅做抽查与呈现验证

## 结论速览

| 维度 | 结果 |
|---|---|
| 本地功能自测 | **28/28 全绿**（tags 落库/召回、claims 三态、OKF 字段、actor 审计） |
| 功能 3（export-wiki） | 15 页 + 4 claims sidecar；`openwiki visualize` 识别 16 pages / 15 links；`--export` 静态页正常 |
| 功能 4（custom-mcp 反向接入） | 工具发现 5/5、只读操作执行 2/2；**发现写封锁是配置层约定而非协议强制**（详见局限） |
| E2E 七轮 + 2 补充轮 | **全过**：R1 写入、R2 tags 召回、R3 摘要回归、R4 负样本零误报、R5 claims 基线、R6 stale 三家实测、R7 统计一致、R8 confirmed 转换、R9 actor 服务端核查 |
| actor 归因 | pi / oc2 全程归因 ✅；hermes 在 `/reload-mcp` 后丢 actor（**模型自述与客户端实况不符**，write_log 抓包实锤） |
| 遗留缺陷 | 无服务端缺陷；两条 agent 侧行为发现（见「关键发现」） |

## 一、被测特性与轮次设计

v0.3.0 吸收 OpenWiki 四特性（考察报告见 `OPENWIKI-INTEGRATION-ASSESSMENT.md`）：

1. **OKF v0.2 字段**：core 带 `okf_type` / `tags` / `verified_at`，存量回填
2. **Grounded Claims**：`claims` 表 + 三档证据指针（`repo://` 行区间 hash / `memcore://evidence/<id>` 内容 hash / `ov://` 快照跳过），`mem_read` 读 core 自动校验（变了标 stale、改回标 confirmed）
3. **export-wiki**：core → OKF wiki 目录 + `.claims/*.json` sidecar
4. **custom-mcp 反向接入**：OpenWiki 连接器把 memcore 当只读知识源

E2E 红线（沿用 54 轮压测约定）：模拟真人措辞、不向 agent 透露种子关键词、每轮带 actor（`agent:{pi,oc2,hermes}-v03`）、控制端以 `human:sunzy` 做种子与 fixture（已授权）、一切结论以 DB 审计为准。

```mermaid
flowchart LR
    subgraph 控制端["控制端（human:sunzy）"]
        SD["种子准备<br>core #17（repo:// claim #8）<br>core #18（memcore:// claim #9）"]
        MOD["R6 改 seed-a.txt 第 2 行<br>R8 还原原文"]
    end
    subgraph agents["三 agent（真人模拟）"]
        PI["pi<br>deepseek-v4-pro"]
        OC2["opencode2<br>GLM"]
        HE["hermes<br>GLM"]
    end
    SD --> PI & OC2 & HE
    PI & OC2 & HE -->|"mem_stage / mem_search / mem_read / mem_report<br>actor: agent:*-v03"| SRV["memcore v0.3.0<br>MCP server"]
    SRV --> PG[("PostgreSQL 17<br>write_log = ground truth")]
    MOD -.->|"hash 变 → stale<br>hash 还原 → confirmed"| PG
```

## 二、轮次矩阵与结果

| 轮 | 内容 | pi | oc2 | hermes | DB 证据 |
|---|---|---|---|---|---|
| R1 | 带 tags 写暂存区（真人措辞「先攒着」） | ✅ #37 带 tags | ✅ #36 带 tags | ✅ #38（初版旧 server 无 tags，重连后补齐认知） | write_log #274-277，staging 三条 tags 齐全 |
| R2 | tags 通道召回：查「导出」（该词仅在 #17 的 tags 里，摘要/正文均无） | ✅ tag_match=1 命中 #17 | ✅ 同 | ⚠️ 首次漏报 → **排障发现旧 server**（见三）→ 重连后 ✅ | 服务端复现 `导出功能` → #17 tag_match=1 |
| R3 | 摘要召回回归（查「W03 端到端测试执行记录」） | ✅ 全文 + claims 校验通过 | ✅ | ✅ | read 落库 |
| R4 | 负样本：查「区块链节点部署」 | ✅ 零命中、如实报告 | ✅ 零命中、主动声明不编造 | ✅ 零命中 | search detail 逐词留痕 |
| R5 | claims 基线：读 #17 全文 + 校验状态 | ✅ match | ✅ match（表格化呈现） | ✅ match | claim #8 checked_at 更新 |
| R6 | **stale 实测**：控制端改 seed-a.txt 第 2 行后三家重读 | ✅ 报 active→stale（changed:true） | ✅ 同 | ✅ 同 + **主动开源文件核实**并指出连带影响 | claim #8 status=stale，checked_at 三次更新 |
| R7 | mem_report claims 统计 | ✅ | ✅ | ✅ | 三家口径一致：9 claims = active 6 / confirmed 1 / stale 2 |
| R8 | **confirmed 转换**：控制端还原 seed-a.txt → `npm run verify-claims` | （CLI 通道） | | | `#8 [match]（stale → confirmed）`，状态翻转 2 |
| R9 | actor 服务端核查（探针） | — | — | — | 探针 actor 如实落库（见四） |

## 三、关键发现

### 发现 1：hermes gateway 常驻复用旧 MCP 子进程（排障实录）

R2 中 hermes 漏报 tags 命中。write_log 显示它发出了**与服务端复现完全相同**的查询（#280/#284），但贴出的原始返回里**没有 `tags`/`tag_match` 字段**——它连的是 12/07 启动的旧 v0.2.2 server 子进程（gateway 常驻，`/reload-mcp` 提示 "no server changes" 但并未重启子进程）。

处置：按命令行找到 `node .../memcore/dist/server.js` 进程，杀掉旧 PID 5668（12/07 启动）与孤儿 PID 31276，再 `/reload-mcp` → 重连 v0.3，R2 重发即通过。

> 平台级教训：**常驻 agent 网关 + stdio MCP 的组合下，代码升级后必须杀旧子进程，`/reload-mcp` 只重建连接不杀进程**。这对所有 stdio MCP server 的升级流程都适用。

### 发现 2：hermes 在 `/reload-mcp` 后丢 actor，且模型自述与客户端实况不符

write_log 时间线：

| write_log id | 时间 | actor | 归属 |
|---|---|---|---|
| #276-285 | R1-R2（reload 前） | `agent:hermes-v03` ✅ | hermes 正常传参 |
| #296-310 | R2-R4（reload 后） | `agent:unknown` ❌ | hermes（时间窗内无其他调用方） |
| #313 | 01:54:16 | `agent:unknown` | hermes 的 R7 report |
| #314 | 01:54:25 | `agent:oc2-v03` | oc2 的 R7 report（hermes 误读为「自己的调用被记成 oc2」） |
| #316 | 01:57:57 | `agent:probe-report-check` | **控制端探针，如实落库** |
| #315/#317 | 01:56/01:58 | `agent:unknown` | hermes 两次声称「已传 actor」的调用 |

服务端核查三重证据：① 探针直连 server 传专属 actor → 落库值逐字一致；② `server.ts` L415 `params?.arguments?.actor ?? 'agent:unknown'` 纯直传无分支；③ pi/oc2 同版本同协议全程归因正确。

**结论：服务端无缺陷。hermes 在 reload 后实际发出的 JSON-RPC 请求里没有 `actor` 字段**——它两次口头声称传了指定值（含一次「独一无二的值」验证），DB 均为 unknown。模型的自述不可作为传参证据，`write_log` 作为 ground truth 的审计价值在此 case 中直接兑现。

> 治理含义：actor 归因依赖模型自觉传参，是「提示词级纪律」而非「协议级强制」。v0.4 可考虑在 server 侧增加可选的客户端指纹（如 MCP clientInfo + 进程环境）做第二归因来源。

### 发现 3：custom-mcp 连接器的写封锁是配置层约定，非协议强制

功能 4 自测中，将 `mem_stage` 放入 `readOnlyOperations` 后经 OpenWiki 连接器通道成功写入（write_log #267，`agent:unknown` stage）。OpenWiki 连接器层不做读写区分，防写依赖配置者只放行只读工具。测试残留已清理（staging #35 discarded）。**部署建议**：custom-mcp config 的 `readOnlyOperations` 白名单只列 `mem_search` / `mem_read` / `mem_report`；memcore 侧 README 已注明此局限。

## 四、审计对账（write_log 全程）

E2E 窗口（01:36 之后）按 actor × action 汇总：

| actor | stage | search | read | report | 备注 |
|---|---|---|---|---|---|
| `agent:pi-v03` | 1 | 7 | 4 | 1 | 全程归因 ✅ |
| `agent:oc2-v03` | 1 | 3 | 4 | 1 | 全程归因 ✅ |
| `agent:hermes-v03` | 2 | 4 | — | — | 仅 reload 前有归因 |
| `agent:unknown` | — | 7 | 3 | 1+2 | reload 后的 hermes |
| `human:sunzy` | archive 2+1 | — | — | — | 控制端种子/清理 |
| `agent:probe*` | — | 2 | — | 1 | 服务端核查探针 |

## 五、已知局限（如实记录）

1. **custom-mcp 写封锁靠配置放行**，非协议强制（发现 3）。
2. **hermes reload 后 actor 丢失**：客户端行为，服务端无法补救，需用户点名提醒或等 gateway 重启（发现 2）。
3. **agentic ingest 未全链路跑通**：`openwiki ingest custom-mcp` 的 agentic 管线需要 `OPENAI_API_KEY`，本机无任何模型 key，已验证到免模型的 MCP 发现/执行层（5/5 + 2/2）为止。
4. **`ov://` 无版本通道**：仅存建立时快照 hash，校验跳过并在返回中诚实标注（设计如此，非缺陷）。
5. claims 的 `repo://` 证据指针使用绝对路径，换机器会失效（stale 语义正确兜底，本报告 R6 即为例证）。

## 六、测试后 DB 终态

- staging active 26（含 R1 三家写入 #36/#37/#38）、core active 15（13 条真实 + 种子 #17/#18）、claims 9 条（active 6 / confirmed 3，含 R8 转换）、evidence 23、write_log 至 #318
- 自测污染清理完毕：core #14/#15/#16 archived、staging #35 discarded、seed-a.txt 已还原原文

## 七、结论

v0.3.0 四特性全部通过端到端验证，Grounded Claims 的「hash 比对自动点名记忆过期」机制在三个异构 agent 上表现一致（match → stale → confirmed 全生命周期实测）。两条 agent 侧行为发现（gateway 旧子进程、actor 传参丢失）均不构成 memcore 服务端缺陷，已给出平台级处置建议并回填 README。
