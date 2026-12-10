# memcore — 精品上下文记忆库

给 AI agent 一个**信得过**的记忆库：PostgreSQL 四区存储 + MCP 唯一写入口 + 人工升格通道。
核心主张：记忆库的瓶颈不是「存得下、找得到」，而是「信得过」——所以 memcore 把治理纪律
（append-only、无元数据不入库、AI 产物进暂存区升格靠人、全量审计）直接做进数据模型，
而不是写在提示词里求 agent 自觉。

- 语言：TypeScript（Node ≥ 20），唯一运行依赖 `pg` + 一个 PostgreSQL 17
- 形态：MCP server（agent 通道）+ CLI（人工通道）+ 三层测试脚本
- 当前版本：v0.3.0（OKF 字段 + Grounded Claims + wiki 导出，吸收 OpenWiki 格式与核对标准）

## 设计原则

1. **守则的物理化身**：每条治理规则都有对应的数据库约束强制点（见下表），
   agent 不守规矩会在 server 层被直接拒绝，而不是事后靠 prompt 补救。
2. **append-only**：任何记忆条目只增不改不删，衰减用「归档」（软删）表达。
3. **写入必须过人，agent 是报告者**：agent 默认不自动写库，工作中发现经验收尾时
   报告一句等人拍板——人说「记」走 direct 直传精品区，说「先攒着」进待定箱；
   精品区内容会被放大到所有会话，agent 自评不可信——
   运动员不能兼裁判，入库、升格、归档、出口白名单全部走人工 CLI，`--by` 必须是人名。
4. **全量审计**：每次操作（含每次检索）都落 `write_log`，出事可回放。
5. **平台级通用**：MCP server 对所有接入 agent 共享，不绑定单一 agent 配置。

## 整体架构

```mermaid
flowchart LR
    A["任意 agent<br>(MCP 客户端，报告者)"] -->|"mem_evidence / mem_stage(经人指示)<br>mem_search / mem_read / mem_report"| S["MCP server<br>(唯一 agent 写入口)"]
    S --> PG[(PostgreSQL 17)]
    H["人工 CLI promote.js<br>(--by 必须是人名)"] -->|"direct 直传 / 升格 / 归档 / 白名单"| PG

    subgraph PG 四区
        E["evidence 证据区<br>append-only，出处可回放"]
        ST["staging 暂存区<br>人的待定箱（不注入会话）"]
        CO["core 精品区<br>无工具通道"]
        WL["write_log<br>全量操作审计"]
    end
```

四张表 = 四个区，每区绑定一条守则：

| 表 | 区 | agent 权限 | 强制的守则 |
|---|---|---|---|
| `evidence` | 证据区 | 只写（无任何改删工具） | 出处可回放（来源链接 + 原文） |
| `staging_memories` | 暂存区（待定箱） | 经人指示可写 | 无元数据不入库（NOT NULL）、同内容去重 + 出现计数、**不注入任何会话** |
| `core_memories` | 精品区 | **无工具通道** | 入库/升格需人工（`promoted_by` 校验）、出口白名单（`inject`）、软删归档 |
| `write_log` | 日志 | 不可写 | 每次操作留痕（含检索） |

**归因链（v0.2.2 `created_by`）**：暂存区记录首创作者（归并时不覆盖）；
升格时精品区 `created_by` 继承首创作者、`promoted_by` 仍是升格人，两者分离；
direct 直传时两者同为直传者。归因只用于 provenance 展示与审计对账，
**不做检索隔离**——任何接入方都可召回暂存区条目（by design），撤回/删除则
没有任何工具通道。

关键数据流：

- **入库双通道**（v0.2.1）：① 人主动上传 → `promote.js --direct` 一条命令直达精品区
  （`inject` 默认 false 软着陆）；② 暂不定级 → 经人指示落暂存区（待定箱）攒
  `occurrence_count`，日后人工升格。agent 从「写者」降为「报告者」：
  发现经验收尾报告一句，人拍板分流；人确认入库后 agent 备料展示全文、经用户二次确认可受托代跑 direct（--by 用户名，归因受托执行）。
- **写路径（待定箱）**：来源是网页/文档 → 先落 `evidence` 拿 id → `mem_stage` 带
  `source_evidence_id`（缺 summary/source_desc/topic 直接被拒）；同 `content_hash+topic`
  重复出现自动归并、`occurrence_count+1`。
- **读路径**：`mem_search` 只回 summary（索引先行，不泄全文）→ 命中后 `mem_read` 拉全文；
  两区同查，返回带区分层；精品区命中刷新 `last_hit_at` / `hit_count`（衰减依据）。
- **升格路径**：人工 `promote.js --staging-id <id> --by <人名>` → 进精品区，
  `--inject` 同时决定是否进入会话开场白名单；归档 `--archive-core` 软删。

## MCP 工具面

| 工具 | 作用 |
|---|---|
| `mem_evidence` | 写证据区（append-only，出处链） |
| `mem_stage` | 写待定箱（经人指示；硬校验元数据 + 去重归并；v0.3 支持 `tags`） |
| `mem_search` | 两区同查，只回 summary + 分层 + 命中计数；v0.3 tags 命中排序优先 |
| `mem_read` | 按 id 拉全文（含出处链）；v0.3 读 core 自动校验 claims（过期标 stale） |
| `mem_report` | 库况报告：各区数量、待定箱高频升格候选、v0.3 claims 校验统计 |

注意：MCP 工具面**不提供** direct 等价物——人工直传只能走 CLI，agent 无法代跑。
五个工具均声明 `actor` 参数（调用方标识，全程可归因到 write_log）。

命中率设计：server 在 MCP `initialize` 响应里带协议标准的 `instructions` 字段，
主流 MCP 客户端（OpenCode / Claude Code / LobeHub 等）会随握手注入给模型，
使 agent 开工即知晓「索引先行、先 search 后 read」——受控实验验证有效。

## 接入

```jsonc
// ~/.config/opencode/opencode.jsonc（其他 MCP 客户端同理）
{
  "mcp": {
    "memcore": {
      "type": "local",
      "command": ["node", "C:/path/to/memcore/dist/server.js"],
      "enabled": true
    }
  }
}
```

行为守则 skill（供 agent 会话加载）：[`skills/memory-injection-rules/SKILL.md`](skills/memory-injection-rules/SKILL.md)，
复制到 `~/.config/opencode/skills/memory-injection-rules/` 即可。

## v0.3 新增：OKF 字段 + Grounded Claims + wiki 导出

吸收 [OpenWiki](https://github.com/langchain-ai/openwiki) 的「格式与核对标准」（底座仍是 PG，
考察结论见 [`OPENWIKI-INTEGRATION-ASSESSMENT.md`](OPENWIKI-INTEGRATION-ASSESSMENT.md)）：

1. **OKF v0.2 兼容字段**：core 记忆带 `okf_type`（Reference/HowTo/Decision/Event/Person/Organization）、
   `tags`（受控标签，结构化检索字段——mem_search 中 tags 命中排序优先，缓解摘要措辞敏感的漏召回）、
   `verified_at`（人工升格核验时间）。存量行自动回填 `okf_type='Reference'`、`tags=[topic]`。
2. **Grounded Claims**（`claims` 表）：精品记忆的事实级证据 + 内容 hash。三档证据指针：
   - `repo://<绝对路径>#Lx-Ly` —— 源码/文件证据，校验=重读行区间重算 hash
   - `memcore://evidence/<id>` —— 库内证据，校验=重读 evidence 重算 hash
   - `ov://<OpenViking uri>` —— 无版本通道，仅存快照 hash，校验跳过（诚实标注）
   校验触发：`mem_read` 读 core 时自动跑（变了标 stale、改回标 confirmed），或主动巡检
   `npm run verify-claims`。记忆过期从「靠人翻」变成「hash 比对自动点名」。
3. **OKF wiki 导出**：`npm run export-wiki` 把 core 区导出成 OKF v0.2 wiki 目录
   （frontmatter + `.claims/*.json` sidecar + index.md），`npx openwiki visualize <dir>`
   直接可得图谱阅读器，`--export` 静态页可发团队只读共享。
4. **custom-mcp 反向接入**：OpenWiki 侧 `~/.openwiki/connectors/custom-mcp/config.json` 指向
   memcore stdio server，运维 wiki 生成时把 memcore 当只读知识源（工具发现 + 只读操作执行已实测）。
   注意：写封锁靠配置放行清单（readOnlyOperations 只列只读工具），不是协议强制。

## 人工通道（direct 直传 + 升格 CLI）

```bash
npm run build

# —— v0.2.1 新增：direct 直传精品区（人主动上传，跳过待定箱）——
node dist/promote.js --direct --content "正文" --summary "一行摘要" --topic "主题" --by sunzy
node dist/promote.js --direct --file notes.md --summary "..." --topic "..." --by sunzy   # 长正文走文件
node dist/promote.js --direct ... --evidence-id 3      # 挂证据区出处链
node dist/promote.js --direct ... --inject             # 同时开出口白名单（默认 false）
node dist/promote.js --direct ... --dry-run            # 演习不落库

# —— v0.3 新增：OKF 字段与 Grounded Claims ——
node dist/promote.js --direct ... --tags "标签1,标签2" --okf-type Decision   # OKF 字段（默认 Reference）
node dist/promote.js --direct ... --claim "事实文本|repo://C:/path/file.ts#L10-L48"  # 挂 claim（可重复）
node dist/promote.js --add-claim 5 --claim "事实|memcore://evidence/3" --by sunzy  # 给已有精品条目挂 claim
node dist/promote.js --list-claims 5                        # 看某条精品记忆的 claims
node dist/promote.js --retract-claim 2 --by sunzy           # 退役某条 claim
npm run verify-claims                                       # 全量 claims 巡检（hash 比对）
npm run export-wiki                                         # core 区导出 OKF wiki（claims sidecar）

# —— 升格与维护（原通道不变）——
node dist/promote.js --list                                  # 浏览待定箱（按出现次数排）
node dist/promote.js --staging-id 3 --by sunzy --inject      # 升格（--inject 同时开出口白名单）
node dist/promote.js --staging-id 3 --by sunzy --dry-run     # 先演习
node dist/promote.js --inject-core 5 --by sunzy              # 开/关白名单（取反）
node dist/promote.js --archive-core 5 --by sunzy             # 衰减降级（软删）
```

`--by` 必须是人名——agent 调用升格或 direct 都会被直接拒绝。direct 的守则强制点：
元数据必填、`source_desc` 默认 `user:对话:<日期>（人工直传）`、证据外键校验、
同内容重复保护、write_log 记 `promote_direct`（agent 无法代跑）。

## 部署

```bash
npm install
npm run build
# 一次性初始化（幂等：initdb / 建库 / 建表）
node dist/init-pg.js
```

- 连接串默认 `postgres://memcore:memcore@127.0.0.1:5433/memcore`，用 `MEMCORE_PG_URL` 覆盖。
- 远程部署：任意 PG 17（含 docker `postgres:17-alpine`）+ `scp dist/*.js` 即可，
  schema.sql 原样可执行；跨机共享验证见测试报告。

## 测试（三层 + 变异）

| 层 | 命令 | 覆盖 |
|---|---|---|
| 冒烟 | `npm run smoke` | 编译产物基本通路 |
| 回归 | `npm run test` | 56 用例：写通道 / 证据区 / 检索注入 / 升格 / **direct 直传** / 白名单 / 并发 / 持久化 |
| 对抗 | `npm run test:adv` | 24 用例：SQL 注入 / 越权 / 密钥拒收 / 停机韧性 / 弹窗治理 |
| 变异 | `npm run mutation` | 14 个语义变异体，验证测试本身的有效性 |

另有 `shared-test.mjs`（跨机共享）与 `remote-w.mjs`（远程停机韧性）。
全量结果见 [`TESTREPORT.md`](TESTREPORT.md)，测试计划见 [`TESTPLAN.md`](TESTPLAN.md)，
人工测试用例见 [`MANUAL-TESTCASES.md`](MANUAL-TESTCASES.md)。

> 注：测试脚本中的 `192.168.1.248` 是作者个人内网测试机地址，替换为你自己的
> `MEMCORE_PG_URL` / SSH 目标即可；`MEMCORE_PG_URL` 未设时全部用例按本机库运行。
> 测试默认隔离在独立的 `memcore_test` 库（自动建库），**TRUNCATE 永不触碰真库**；
> 显式设置 `MEMCORE_PG_URL` 可指定测试目标（远程/CI）。

## 路线图

- [x] v0.2：TS 迁移 + 命中率修复（instructions 字段）+ 三层测试全绿
- [x] v0.2.1：双通道入库（direct 直传 + 待定箱）+ agent 报告制 + curate 整理 skill
- [x] v0.2.2：created_by 归因链（首创作者/升格人分离）+ 跨 agent 端到端召回实测
  （Orca 派发 opencode2 最简真人提示词，5 条活动运营种子 5/5 全召回、要点零幻觉，
  见 TESTREPORT.md 第十一章）
- [x] v0.3：OKF v0.2 字段（okf_type/tags/verified_at）+ Grounded Claims（三档证据指针 +
  mem_read 自动校验）+ export-wiki（OKF wiki 导出）+ custom-mcp 反向接入 + 五工具 actor 声明
  （OpenWiki 特性吸收，见 OPENWIKI-INTEGRATION-ASSESSMENT.md）
- [ ] 待办：方面级召回率复测（54 轮同等规模，验证 v0.3 tags 通道对比 v0.2.2 方面级 55.6% 的实际收益）
- [ ] v0.4：scope 分权（个人暂存私有 → 团队 → general）、supersede 冲突状态标记（版本化
  revisions，参考 cognee FactConflict）、战绩自动积累（反馈权重记账）、evidence_grade 正式成列
- [ ] pgvector 检索（>1 万条再上，schema 已留口子）

机制调研与三向对比（cognee vs OpenViking vs memcore）见
[`COGNEE-COMPARISON.md`](COGNEE-COMPARISON.md)；v0.2.1 设计与暂存区去留判据见
[`DESIGN-v0.2.1.md`](DESIGN-v0.2.1.md)。

## License

[MIT](LICENSE)
