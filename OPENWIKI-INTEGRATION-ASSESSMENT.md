# OpenWiki 作为 memcore 记忆底座的可行性考察

> 2026-12-09。背景：记忆底层拟依赖 OpenWiki，考察两问——①底层能否从 PG 换成 OpenWiki；②能否依赖 OpenWiki 的特性集成 memcore 功能。
> 证据口径：[源码]=本次实读 langchain-ai/openwiki HEAD `2fa8776`（浅克隆）；[前调]=2026-11-24 调研（HEAD `41c92c4`，静态源码阅读）；[实测]=npm registry 实查。

## 1. OpenWiki 能力快照

- [实测] npm `openwiki` latest 仍为 **0.9.0**（2026-11-05 发布），前调结论未过时。
- [源码] 形态：LangChain 出品的本地 CLI（DeepAgents 驱动），把代码仓库/知识源**生成**成 Markdown wiki（`openwiki/` 目录），个人模式落 `~/.openwiki`（`src/config/openwiki-home.ts:14`）。
- [源码] 存储=**纯文件**：`fs/promises writeFile` 写页面（`src/generation/run-state.ts:2`、`src/claims/brains/code/store.ts:280`），证据存 `.claims/` sidecar（`store.ts:116,357`），历史靠 git。
- [源码] MCP 共 10 工具（`src/integrations/core/protocol.ts:15-24`）：4 个只读检索 + 6 个 **wiki 生成会话生命周期**（begin/submit_plan/next_page/inspect_claims/submit_page/finish）——后者是「生成一页 wiki」的流水线，**不是任意记录写入口**。
- [源码] 检索=进程内全量扫描：`searchWiki`（`src/retrieval/wiki.ts:507`）遍历所有页面 → marked 分节 → 词项排序，**无索引、无数据库**。
- [源码] 服务面：全仓仅 3 处 http server（可视化 loopback、OAuth 回调），**无 REST API、无服务端、无多用户、无权限**。

## 2. memcore v0.2.2 底层依赖清单（PG 承载什么）

| 能力 | PG 侧实现 | 压测验证 |
| --- | --- | --- |
| 多 agent 并发写 | 事务 + 行级锁（54 轮 3 agent 并发落库 147 条，零冲突零丢失） | ✅ |
| write_log 审计 | actor/action/ts/table/row_id 逐条落表 | ✅ |
| content_hash 归并 | UPSERT + occurrence_count 原子自增（W1 重写 3/3 触发） | ✅ |
| hit_count 计次 | 命中即 UPDATE（core #12 压测期 8 次） | ✅ |
| 检索 | ILIKE 多词 AND（已知脆弱，v0.3 待改） | ✅ |
| 人工升格门禁 | status 字段 + promote CLI（agent 只报告不拍板） | ✅ |
| 证据链 | evidence 区 + source_evidence_id 单链 | ✅ |

## 3. 问题一：底层从 PG 换成 OpenWiki——**技术上能塞、架构上不成立**

逐项对照：

| memcore 依赖 | OpenWiki 对应物 | 缺口判定 |
| --- | --- | --- |
| 并发写 | 单进程页队列（`OPENWIKI_PAGE_CONCURRENCY` 仅限同一 run 内 1..8 worker），无跨进程/跨 agent 写协调 | **硬缺口**：3 agent 并发写 = 文件互踩，需自造文件锁/合并层 |
| write_log 审计 | git log 可算半个审计，但无 actor/action 语义；高频写（hit_count 每次 +1）会刷爆 git 历史 | **硬缺口** |
| hash 归并 / 计数 | 无对应机制，每次状态变更都要改文件再提交 | **硬缺口** |
| 检索 | 进程内全量扫 md，无索引；条目量上千后延迟线性涨 | 形态错位 |
| 升格门禁 | 可映射「staging/ 目录 → core/ 目录移动」，勉强可用 | 可映射 |
| MCP 写入口 | 6 个生命周期工具是 wiki 生成会话专用，语义不匹配「存一条记忆」 | **硬缺口** |

**结论**：字面执行「底层换 OpenWiki」= 在文件系统上重造一遍数据库，且丢掉 54 轮压测刚验证过的并发+审计+归并三件套。OpenWiki 的生态位是「知识内容生产与核对层」（前调 §5 同结论），不是「并发记忆存储层」。**不推荐整体替换。**

## 4. 问题二：依赖 OpenWiki 特性集成——**可行且有真收益，推荐三条集成点**

| OpenWiki 特性 | 集成方式 | memcore 收益 |
| --- | --- | --- |
| **OKF v0.2**（frontmatter: type/tags/sources/verified） | memcore 记忆体加 OKF 兼容字段，导出/导入双兼容 | 记忆可移植到任何 OKF-aware 工具 |
| **Grounded Claims**（`src/claims/core/types.ts:19-33`：Claim{id, evidence[]}，Confirm 操作按证据当前版本核对 → 事实过期自动定位） | 升格进 core 时生成 claims sidecar，evidence 指向 `memcore://evidence/<id>` 或 `repo://path#Lx-Ly` | memcore 现在没有的**事实级可核对性**：记忆过期不再靠人翻，hash 比对自动点名 |
| **custom-mcp 连接器**（`src/connectors/sources/mcp.ts`：吃任意只读 MCP） | 反向接入：OpenWiki 生成运维 wiki 时把 memcore 的 search/read 当知识源 | memcore 经验自动反哺文档生成 |

推荐架构：**PG 底座不动（事务/审计/并发），格式与核对机制向 OpenWiki 对齐，加一条导出管线**——core 区定期导出 OKF wiki（claims 指回 evidence id），wiki 产物可再交 OpenViking 托管共享。

## 5. 管线对比图

### 现状 vs 字面替换（注入管线对比）

```mermaid
flowchart LR
    subgraph 现状["现状（PG 底座，54 轮压测验证）"]
        A1[pi / opencode2 / hermes] -->|MCP 并发写| B1[(PG 17<br/>evidence/staging/core<br/>write_log 审计)]
        B1 -->|ILIKE 检索| A1
        C1[人工 promote CLI] --> B1
    end
    subgraph 字面替换["字面替换（不推荐）"]
        A2[多 agent] -->|??| B2[Markdown 文件 + git<br/>~/.openwiki]
        B2 -.->|需自造| D2[文件锁 / git 合并<br/>审计层 / 计数层]
    end
```

### 推荐落地管线

```mermaid
flowchart LR
    subgraph 底座["底座层（不动）"]
        PG[(PG 17<br/>并发写 / 审计 / 归并 / 计数)]
    end
    subgraph 格式层["格式吸收（v0.3）"]
        F1[OKF frontmatter 兼容字段]
        F2[core 升格生成 claims sidecar<br/>evidence → memcore://evidence/id]
    end
    subgraph 产出层["导出管线（新增）"]
        E1[memcore-export CLI<br/>core 区 → OKF wiki]
        E2[wiki 交 OpenViking 托管共享]
    end
    subgraph 反向["反向接入（可选）"]
        R1[OpenWiki custom-mcp<br/>吃 memcore 只读 MCP] --> R2[运维 wiki 自动引用记忆]
    end
    PG --> F1 --> E1 --> E2
    PG --> F2
    PG -.->|search/read| R1
```

## 6. 落地路线（v0.3 候选，按优先级）

1. **Claims 吸收**（收益最大）：core 升格时生成 `.claims` sidecar，事实带证据 hash；recall 时校验过期 → memcore 获得「记忆保质期」能力。
2. **OKF 字段对齐**：记忆体加 type/tags/sources/verified 兼容字段，导出零转换。
3. **memcore-export CLI**：core 区 → OKF wiki 目录，跑 `openwiki visualize` 即得图谱阅读器。
4. **custom-mcp 反向接入**：OpenWiki 侧把 memcore 注册为只读知识源（等 OpenWiki personal 模式连接器成熟）。
5. **不替换 PG**；ILIKE→OR 重排等 v0.3 原有项照旧。

## 7. 结论速览

- **底层 PG → OpenWiki：不推荐。** OpenWiki 无服务端、无写 API（MCP 6 个写工具是 wiki 生成会话专用）、无并发控制、无权限；并发写/审计/归并/计数四类 memcore 核心能力全部要自研重造，等于丢掉压测验证过的优势在文件系统上重造数据库。
- **依赖 OpenWiki 特性集成：推荐。** Grounded Claims（事实过期自动定位）+ OKF v0.2（可移植格式）+ custom-mcp（反向接入）三特性都能落地，其中 Claims 是 memcore 目前缺失的「记忆保质期」能力，v0.3 首选。
- 给领导的一句话：**OpenWiki 当记忆的「格式与核对标准」来依赖，不当「存储引擎」来依赖；PG 底座 + OpenWiki 特性吸收 = 并发可靠性与事实可核对性兼得。**
