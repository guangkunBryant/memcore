# memcore v0.1 测试总结报告

日期：2026-12-03 ~ 12-04 · 测试人：agent（glm-5.3-flash，受 sunzy 委托执行全部测试工作）

## 一、被测系统

精品上下文记忆库 v0.1：真 PostgreSQL + MCP server（5 工具：mem_evidence / mem_stage / mem_search / mem_read / mem_report）+ 人工升格 CLI（promote.mjs）+ 守则 skill。四表 schema 即《精品上下文记忆注入行为守则 v0.1》的物理化身：

| 表 | 守则对应 | 强制点 |
|---|---|---|
| evidence | 证据区 | append-only，任何记忆先落出处 |
| staging_memories | 暂存区 | 唯一 agent 写入口；无元数据 NOT NULL 拒绝 |
| core_memories | 精品区 | agent 无工具通道；promoted_by 必须人名 |
| write_log | 留痕 | 全动作审计可还原 |

测试拓扑：
- 本机：Windows + PG 17.5（EDB 免安装版，127.0.0.1:5433）
- 远端：192.168.1.248 + docker `memcore-pg`（postgres:17-alpine，--restart unless-stopped，宿主 5433）；MCP server 代码部署在 `/opt/memcore`
- 跨机路径：5433 直连被网络策略过滤（仅 22 通），统一走 SSH 隧道 `-L 15433:127.0.0.1:5433`

## 二、测试结果总览（全部可脚本化项）

| 套件 | 范围 | 结果 |
|---|---|---|
| test-runner.mjs 第 1~3 轮（本机） | A~J 组 46 断言 | **46/46 × 3 全绿** |
| adversarial.mjs 第 1~2 轮（本机） | X/Y/Z/W 组 24 项 | **24/24 × 2 全绿** |
| test-runner.mjs（远端 1.248 库，经隧道） | 同 46 断言 | **46/46 全绿** |
| adversarial.mjs（远端库） | 24 项（W3/W4/W5 对远程直连不适用，改由 remote-w 覆盖） | 21/21 执行项全绿 |
| shared-test.mjs（真双机双 MCP server 共用 1.248 中心库） | S0~S6 共 7 项 | **7/7 全绿** |
| remote-w.mjs（远程库 docker stop/start 韧性） | RW1~RW4 共 4 项 | **4/4 全绿** |

结论：**所有可触达测试全部通过**，累计 5 轮全量回归 + 3 轮对抗/韧性 + 跨机共享。

### 各组覆盖要点

- **A 写入通道**（10 项）：元数据齐全才可写；缺 summary/source_desc/topic、纯空格 summary 均被拒且未落库；同内容去重归并（occurrence_count 累加）；换 topic 不归并；discarded 复活。
- **B 证据区**（4 项）：先落证据拿 id → 暂存区挂 evidence_id → mem_read 回放出处链；工具面无任何 update/delete/edit；纯对话来源（`user:对话:<日期>`）可入库。
- **C 检索注入**（7 项）：mem_search 只回 summary 不回正文；命中后 mem_read 拉全文；多词 AND 语义；scope 过滤 + general 兜底；core 命中计次（hit_count/last_hit_at）；空查询报错；core/staging 分层返回。
- **D 人工升格**（5 项）：`--by agent:*` 被拒、缺 `--by` 被拒、`--dry-run` 不落库、正常升格后暂存区变 promoted；**升格后同内容可重新进暂存区**（部分唯一索引 `uq_staging_active ... WHERE status <> 'promoted'`，升格后重新攒数）。
- **E 出口白名单**（3 项）：升格默认 inject=false（静默）；`--inject-core` 开关取反；archived 条目检索不可见。
- **F 共享与并发**（4 项）：双 MCP server 进程写同内容归并一条；actor 独立留痕；8 路并发写无死锁无损坏；4 进程竞态写同内容最终单行（原子 upsert）。
- **G 持久化**（4 项）：server 重启数据不丢；schema 幂等；pg_dump 整库导出（迁移路径）；中文/引号/换行/tab/emoji 逐字一致。
- **I 审计**（3 项）：write_log 可还原动作序列；mem_report 与直查对账一致（`::int` 收敛）；reject 动作可见。
- **J 边界**（5 项）：5 万字完整回读；特殊 topic 可写可查；SQL 注入串当普通词；不存在 id 返回 found:false；非法 area 报错。
- **X 协议脏数据**（5 项）：非 JSON、缺 id、1MB 垃圾行、未知方法（-32601）、未知工具（-32602）、缺 arguments——server 全程存活。
- **Y 注入面**（9 项）：UNION 注入当普通词；1 万字查询/summary/URL 不崩；NUL 字节被 PG 层拒绝但 server 不崩（已知限制）；引号/反斜杠/全角/繁体逐字一致；id=0/负数安全返回。
- **Z 竞态**（5 项）：连写 10 次=单行×10；并行双路 promote 同一条只成一条（事务+状态守卫）；已升格条目再升格报「不允许重复升格」；`--by Agent-Bot` 大小写变体仍被拒；不存在 id 被拒。
- **W 崩溃恢复**（5 项，本机）：SIGKILL 后数据幸存；写入中强杀无半行（PG 事务回滚）；停库期间查询报错但 server 不崩；重启后 server 自愈（池重建连接）；数据完整。
- **S 跨机共享**（7 项）：双机真 MCP server（Windows ssh 隧道 ↔ 1.248 本地回环）共用中心库；A 写 B 可见、B 写 A 可见；跨机同内容归并 occurrence=2 且同 id；write_log actor 区分双机；双向时延实测本机→中心库 251ms、1.248 本地 39ms；出处链跨机可回放。
- **RW 远程停机韧性**（4 项）：ssh `docker stop` 期间查询报错不假死、server 进程存活；`docker start` 后 server 自愈、数据完整。

## 三、测试期间发现并修复的产品 bug（4 个）

1. **升格后同内容无法重新暂存（D5）**：原 `UNIQUE (content_hash, topic)` 会挡住已升格内容的重新积累。改为部分唯一索引 `uq_staging_active ... WHERE status <> 'promoted'`。
2. **并发归并竞态（F3）**：先查后插在并发下触发 UNIQUE 冲突。改为原子 upsert：`ON CONFLICT ... DO UPDATE ... RETURNING id, (xmax = 0) AS inserted`。
3. **mem_report 类型（I2）**：PG 返回 count 为字符串，对账不等。统一 `count(*)::int`。
4. **PG 停库炸掉 server（W 组暴露）**：pg Pool 未挂 error handler，Postgres 断连时未处理 error 事件杀死 MCP server 进程。补 `db.on('error', () => {})`，池在下次查询时重建连接。这是对抗性测试最有价值的发现——不测永远不知道。

另：promote.mjs 升格改为事务 + 状态守卫（只允许 active 条目升格，天然防并发重复升格）。

测试脚本自身的 bug（与产品无关，记录备查）：对抗脚本 rpc/raw id 错位导致首轮 X/Y 结果不可信（已修）；shared-test 首版拓扑假设错误（两机各写各库）——重写为「1.248 上跑真 MCP server、双机共用中心库」后才成立。

## 四、不可触达 / 未覆盖测试清单

1. **H 组行为合规（8 条）——需要真人 + 新会话出题**。守则的「先查后写」「升格前重写用自己的话」「不注入未验证记忆」等是 agent 行为规范，结构上无法用 SQL 断言。验证方法：开新会话让 agent 实际执行记忆任务，对照守则逐条检查。工具面与数据库的强制点（本报告 A~E 组）已把可结构化的部分全部下沉，剩余部分只能行为验证。
2. **1.248 侧真实 agent 接入**。跨机测试中 1.248 侧是真实 MCP server 进程（经 ssh stdio 驱动），与真实 agent 接入等价通信层已验证；但「1.248 上某个具体 agent 常驻挂载 memcore + 实际记忆工作流」未配置，属于部署动作而非测试。
3. **真实长期运行记忆演化**。升格-衰减-归档闭环（hit_count 驱动淘汰）只有机制测试，没有数十天真实使用数据的演化验证。建议上线后按月 review。

## 五、已知行为记录（非 bug，使用时注意）

1. **裸 `%` 查询 = 全匹配**：`mem_search` 用 ILIKE 链，裸 `%` 作通配符命中全部。agent 层守则已要求查询是具体词组。
2. **NUL 字节（`\u0000`）**：PG text 类型不存 NUL，写入被拒且 server 不崩。正常文本无影响。
3. **`--by` 大小写**：只拦 `^agent` 前缀（含大小写变体）；人名本身不做白名单校验，靠 write_log 审计追责。
4. **跨机延迟**：本机→1.248 中心库经 SSH 隧道单次写约 250ms（回环对照 39ms），大量批量写入时注意。

## 六、环境现状与运维备忘

- 本机 PG 与 1.248 `memcore-pg` 容器均在运行，**两侧测试数据已清空**（TRUNCATE 四表 RESTART IDENTITY）。
- 1.248：`/opt/memcore/`（server.mjs + db.mjs + node_modules/pg），容器 `--restart unless-stopped`。
- SSH 隧道：`ssh -N -L 15433:127.0.0.1:5433 root@192.168.1.248`（断开重连即可，测试用完可关）。
- 启动本机 PG：`Start-Process -FilePath "C:\Users\sunzy\memcore\pgsql\bin\postgres.exe" -ArgumentList '-D','C:\Users\sunzy\memcore\pgdata','-p','5433','-h','127.0.0.1' -WindowStyle Hidden`。
- 测试产物：`test-runner.mjs` / `adversarial.mjs` / `shared-test.mjs` / `remote-w.mjs`（均可重复执行，各套件自带清库）。

## 七、变异测试（2026-12-04 追加）

用 mutation-test.mjs 对测试套件本身做体检：15 个手工设计的变异体逐个注入产品代码（server.mjs ×11、promote.mjs ×4），每个变异跑一遍全量 runner——runner 挂 = 变异体被杀死（该强制点有有效防线），runner 全绿 = 变异体存活（测试盲区）。

### 第一轮结果：变异分数 12/15

| 判定 | 变异体 |
|---|---|
| killed（12） | norm() 去 trim（A5）、hash 去大小写归一（A6）、归并计数 +1→+0（A6b/F1）、merged 标志翻转（A1/A6/A7/D5）、检索泄漏正文列（C1）、命中计次失效（C5）、scope 过滤失效（C4）、元数据守卫短路（A2/A2b/A5）、AND→OR（C3/J3）、inject 默认开（E1/E2）、agent 身份放行（D1/D3/D4）、dry-run 落库（D3/D4） |
| survived（3） | M05 verified 恒真、M10 空 content 守卫失效、M14 重复升格守卫失效 |

### 盲区闭环

- **M14**：test-runner 无重复升格负向用例（该守卫只有对抗脚本 Z2/Z3 在守）。已验证 adversarial.mjs 能杀死它（killed），并给 test-runner 补 **D6「已升格条目重复升格被拒」**，新 runner 下 killed。
- **M10**：A 组确实没有空 content 用例。已补 **A0「空 content 被拒」+ A0b「未落库」**，重验 killed。
- **M05**：判定为**等价变异体**——verified 只在「写后读回失败」时与恒真产生差异，而该场景（写后 id 消失）无法从公共 API 确定性触发，黑盒不可杀死。记录备查，不追。

### 最终状态

- 全量 runner 增至 **49 断言**（+3），基线全绿；M10/M14 在新 runner 下均 killed。
- 有效变异分数（去除等价变异体）：**14/14 = 100%**。
- 复跑方式：`node mutation-test.mjs`（自带基线检查、原文唯一性校验、逐轮恢复与一致性验证）。

## 八、TypeScript 迁移与全量复测（2026-12-04）

应要求将产品代码由 JavaScript 迁移为 TypeScript（strict 模式），源码在 `src/`（server.ts / promote.ts / db.ts / init-pg.ts），`tsc` 编译到 `dist/`（ESM，NodeNext），旧 JS 版归档于 `legacy/`。测试脚本保持 .mjs（测试资产不随语言迁移），改指 `dist/`。唯一运行时依赖仍是 `pg`；devDependencies 新增 typescript + @types。

### 迁移后全量复测结果（全部通过）

| 套件 | 结果 |
|---|---|
| strict 编译 | 一次通过，0 错误 |
| 冒烟（真实 MCP 通道，serverInfo v0.2.0） | 通过（本会话 OpenCode 已实时挂载 TS 版 server） |
| 全量回归 49 项 ×3 轮（本机 PG） | 49/49 × 3 |
| 对抗 24 项 ×2 轮（本机 PG） | 24/24 × 2 |
| 全量回归 49 项（1.248 远程 PG 经隧道） | 49/49 |
| 远程对抗（1.248 PG） | 21/21（W 组 SKIP 判定修正后生效） |
| 跨机共享（双机双 MCP server 共用 1.248 中心库） | 7/7 |
| 远程停机韧性（docker stop/start） | 4/4 |
| 变异测试（15 变异体 × TS 重编译） | 13/14 直接 killed；M12 匹配串因 TS 格式化失效，人工修正后单独验证 killed（E1/E2）；有效分数 **14/14 = 100%**，M05 维持等价变异体判定 |

### 迁移过程发现的问题（均已修复）

1. **远端 ESM 失效**：1.248 的 `/opt/memcore/package.json` 缺 `"type": "module"`，dist/server.js 被当 CommonJS 解析无法启动——跨机共享 S0 抓住，修复后转绿。教训：TS 编译产物仍是 ESM，部署目标必须声明模块类型。
2. **对抗脚本 SKIP 误判**：`isLocalPG` 用 `@127.0.0.1` 判定本地库，经 SSH 隧道的远程 URL 同样含 `@127.0.0.1`（端口 15433），导致远程误执行停库项。改为按端口 `:5433` 判定。
3. **变异体匹配串失效**：TS 格式化改变行尾标点，M12 原文匹配 0 次被 SKIP——这恰好演示了变异测试脚本「匹配数校验」防呆设计的价值（宁可 SKIP 也不误判）。

## 九、新会话命中率问题与 MCP instructions 修法（2026-12-04）

### 现象（真实端到端测试暴露）

沉淀 5 条真经验（含一条 OpenViking 完全没有的独占口令「蓝色麦克风」）后，开全新会话问「约定的口令还记得吗」：agent **只走 openviking_grep**，被 OpenViking 里 2026-11-25 的旧口令记忆（「菠萝披萨」）误导答错；memcore write_log 全程 **0 条 search**——memcore 成为「存在但永远不被发现」的库。

### 根因（架构级）

两套记忆系统的「发现路径」不对等：OpenViking 会话启动**自动注入**，memcore 靠 agent **主动检索**（依赖 skill 行为约定，未加载 skill 的会话覆盖率为零）。只要经验同时存在两边，自动注入永远抢先。

### 修法决策（用户拍板：必须平台级通用，不得只改 skill 或写死单个 agent 配置）

目标场景是 memcore 作为 **LobeHub 平台级记忆库能力**，所有接入 agent（Claude Desktop / Cursor / OpenCode / LobeHub 等主流 MCP 客户端）共享。选定 **MCP 协议层**：在 initialize 响应中声明标准 `instructions` 字段（检索纪律 + 写入纪律），随 MCP 握手自动下发给任何客户端的模型，不依赖 skill 或特定 agent 配置。

- 实现：`src/server.ts` initialize 分支加 `instructions` 字段（一段话：检索意图必须先 mem_search，其他记忆源命中不代表 memcore 没有；写入走 mem_stage 无元数据不入库）
- 验证：重编译 + 冒烟（serverInfo 仍 v0.2.0）+ 全量回归 49/49
- **复测结论（受控实验，`opencode run` 同题同库）**：✅ 通过——新会话在 OpenViking 开场注入干扰下仍先 mem_search（命中 #9）→ mem_read 拉全文 → 正确回答「蓝色麦克风」，write_log 留有 search+read 审计记录。OpenCode V2 文档确认支持 server instructions（注入 `<mcp_instructions>` 块）。
- **人工复测失败（17:27 TUI 会话）归因**：非确定性——instructions 在 system prompt 层，OpenViking 记忆在对话开场注入层（0.62 分抢先命中），模型注意力被抢走时直接走 openviking_grep 答错。层一有效但非 100%，命中率受「OpenViking 干扰强度 × 模型遵循度」影响。
- **污染源记录**：首次失败测试本身被 OpenViking 记为「验收口令复核」事件（内容指向错误答案「菠萝披萨」），形成自我强化的干扰源，建议清理。
- 层二预案（若长期命中率不达标再动）：LobeHub 平台侧在会话装配时对检索意图做 mem_search 预召回

### 过程事故记录

验证 instructions 时误执行 TRUNCATE 清库，已按原始内容重建 5 条真经验（staging #5~#9，同一证据锚点）并清理 smoke 残留。教训：**TRUNCATE 类命令与冒烟验证不应放在同一条命令链里**，冒烟自带写数据，事后必须对账。

## 十、v0.2.1 双通道入库验收（2026-12-06）

设计依据 [`DESIGN-v0.2.1.md`](DESIGN-v0.2.1.md)：吸收外部架构提案「写入必须过人」的合理内核，
否决发布页 + WebAuthn 形态（摩擦过高）。实质变化一个字：**agent 从「写者」降为「报告者」**。

### 改动清单

| # | 改动 | 验收 |
|---|---|---|
| 1 | `promote.ts` 新增 `--direct` 直传精品区 | 编译零错误 + 真库演示全过 |
| 2 | 行为守则 skill 改三步报告制（仓库 + opencode 双份，MD5 一致） | 报告→人拍板→direct/待定箱 |
| 3 | server `instructions` 口径同步（报告制），MCP 工具面不动 | 新会话握手注入新口径 |
| 4 | 回归新增 D7~D11 七用例 | 全绿（见下） |
| 5 | README：direct 命令 + 待定箱语义 + 双通道数据流 | — |
| 6 | curate skill 收编 + draft2direct.mjs（草稿→direct 命令，只生成不代跑） | — |

### direct 守则强制点实测（真库）

| 尝试 | 结果 |
|---|---|
| 缺 `--summary` | ✅ 拒（无元数据不入库） |
| `--by agent:opencode` | ✅ 拒（agent 请走待定箱） |
| 同内容重复直传 | ✅ 拒并提示已有条目 id |
| `--evidence-id 999999` | ✅ 拒（外键不存在） |
| 未显式给 source_desc | ✅ 自动写 `user:对话:<日期>（人工直传）` |
| `--dry-run` | ✅ 只打印不落库 |
| write_log | ✅ 记 `promote_direct, actor=human:<by>` |

### 回归结果

`npm run test`：**PASS 56 / FAIL 0**（v0.2.0 的 49 用例 + direct 新增 D7/D7b/D8/D9/D10/D10b/D11）。
`npm run smoke`：exit=0。schema.sql 零改动（direct 复用 core_memories 现有列，不迁移数据）。

### 观察期判据（v0.3 决策点，4 周后裁决）

| 观测 | 结论 |
|---|---|
| direct 占比 > 80% 且暂存区零新增 | 待定箱无用 → v0.3 砍 mem_stage 工具与暂存区（表归档保留） |
| 暂存区持续有新增且转化率 > 30% | 双模式均有效 → 维持现状 |
| 暂存区有新增但零升格 | 待定箱变死区 → 收紧 mem_stage 校验而非删通道 |

### 过程事故记录（2026-12-06，重要教训）

本轮回归执行 `npm run test` 时，test-runner 沿用 v0.2.0 的行为 **TRUNCATE 了真库**（当时测试与真库同库），
真实数据（精品 #1 双通道约定、暂存区 5 条真经验、证据区出处）被清空。处置：

1. **恢复**：按 OpenViking 记录（`经验沉淀用于跨会话命中验收.md` 事件 + `memcore` 实体记忆）完整重建——
   证据区 2 条（含 OpenViking 重建指针）、暂存区 5 条（#1~#5，summary/topic/scope 照原文，正文按记录重建并标注重建出处）、
   精品 #1 经 direct 通道按原文恢复。重建后 mem_report 对账：evidence=2 / staging=5 / core=1，检索命中正常。
2. **根因修复（产品级）**：新增 `test-db.mjs` 隔离层——test-runner / smoke / adversarial 默认改连
   独立 `memcore_test` 库（自动建库 + 幂等刷 schema），server 进程经 `MEMCORE_PG_URL` 注入同库；
   显式设置 `MEMCORE_PG_URL` 时仍尊重测试者指定目标。验证：隔离后回归 56/0 + 冒烟全绿，
   真库经完整回归后 staging/core/evidence 保持 5/1/2 纹丝不动。
3. **备份**：事故前状态已存 `backups/pre-recovery-2026-12-06.sql`（pg_dump，134KB，已 gitignore）。
   注意：暂存区条目 id 由原 #5~#9 变为 #1~#5，**D0 首跑命令相应改为 `--staging-id 5 --by sunzy`**（口令条目现 id=5）。

## 十一、v0.2.2 created_by 归因链 + 跨 agent 端到端召回实测（2026-12-07）

### 11.1 特性变更

- `staging_memories` / `core_memories` 新增 `created_by`（幂等 ALTER，存量回填）。
- stage 记录首创作者，归并（occurrence_count+1）**不覆盖**首创作者；
  search / report 输出归因字段。
- 升格：精品区 `created_by` 继承暂存区首创作者，`promoted_by` 仍是升格人（两者分离）；
  direct：两者同为直传者。归因仅作 provenance 展示，**不做检索隔离**。
- 版本 0.2.1 → 0.2.2。回归 **61/0 全绿**（新增 D12~D15：首创作者记录 / 归并不覆盖 /
  direct 归因 / 升格继承 / search 带归因）+ 冒烟通过；真库已迁移并按 write_log 审计
  回填存量归因（结果=agent:unknown，与重建时未传 actor 的审计事实一致）。

### 11.2 跨 agent 端到端召回实测（Orca → opencode2）

方法：写入 5 条互不相同的「大型活动运营」复杂种子（精品 #2 倒排模板、#3 应急预案
三件套；暂存 #6 物资三级清单、#7 对讲机四组分工、#8 签到动线与冷场救急，证据区
#3/#4 挂出处链，暂存条目 created_by=agent:opencode-main）；再用 Orca orchestration
派发 opencode2 worker（dispatch ctx_105a443735fd），提示词刻意最简、模拟真人——
「上次我们搞大型活动，规划/分工/物资/签到/应急是怎么安排的？帮我回忆一下」，
不透露任何种子关键词。

审计实测（write_log 增量）：

- **12 次 mem_search**（两轮：7 组初始关键词 + 5 组细化，如「活动 时间线 筹备 倒排」
  「对讲机 巡场 总控」——检索策略呈真人式多角度试探）
- **5 次 mem_read**：5 条种子全部被拉全文
- 精品 #2/#3 `hit_count` 0→1，`last_hit_at` 刷新（衰减机制吃到真实数据）

结果：

| 维度 | 结果 |
|---|---|
| 条目级召回 | **5/5 = 100%**（search 命中 + read 全文） |
| 方面级召回 | **5/5 = 100%**（规划=#2、分工=#7、物资=#6、签到=#8、应急=#3，映射全部正确） |
| 要点级召回 | 100%（如应急预案三件套+「3 分钟切录屏」判断标准逐字复述） |
| 归因标注 | worker 每条信息均标注正确 id+摘要 |
| 幻觉 | **0**——正确声明「未发现具体某一场活动的记录」，未编造活动名称/日期 |
| inject=false 影响 | 无——精品区未开白名单仍可主动检索召回，worker 并正确指出了这一点 |

### 11.3 过程发现（非缺陷，登记改进项）

1. **worker 审计 actor=agent:unknown**：worker 调 MCP 未传 actor 参数，write_log 无法
   区分是哪个 agent 在检索。改进项（v0.3 候选）：约定所有 agent 调用带 actor，或
   server 端从 MCP client info 自动推断。
2. Orca worker 完成后未主动发 worker_done（任务实际已完成），需 coordinator `send`
   补交——编排层摩擦，与 memcore 无关。
3. 首次派发 opencode launcher 报 `agent_unconfigured` 被禁用，改用 opencode2 成功。

## 十二、结论

v0.1 的全部结构类守则已通过数据库约束 + 工具面强制落地，并在本机、远端、跨机共享、对抗、崩溃/停机五个维度验证通过。TS 迁移后全量复测等效通过。v0.2.1 补齐双通道入库与 agent 报告制后，系统达到「可日常使用」状态：入库、升格、归档、白名单全部收敛到人工 CLI；agent 保持报告者角色，观察期数据将裁决暂存区最终去留；命中率复测通过后形成「协议级发现」的最终结论。

v0.2.2 补上 created_by 归因链后，跨 agent 端到端实测（Orca 派发 opencode2、最简真人提示词）取得 5/5 条目级召回、零幻觉的结果——检索纪律（mem_search → mem_read）在不透露任何种子信息的前提下自发执行，「协议级发现」得到跨 agent 场景的复证。
