# cognee vs OpenViking vs memcore 三向对比报告

> 考察日期：2026-12-05。源码版本：cognee main @ 2026-12 浅克隆（5602 文件）。
> 深读文件：`modules/session_distillation/distill.py`（1274 行全文）、
> `tasks/memify/apply_feedback_weights.py`（415 行全文）、
> `tasks/memify/review_conflicts/*`（review_entities / models / FactConflict）、
> `modules/session_distillation/lesson_store.py`（245 行全文）、
> `cognee-mcp/src/server.py`（工具面）。

---

## 一、cognee 是什么（源码确认后的画像）

cognee v1.0 是一个 **Python 重型记忆平台**：知识图谱 + 向量 RAG 双底座，四个主操作
`remember / recall / improve / forget`，外加 `cognify_status`。MCP 工具面即这 5~6 个工具。

形态关键事实：

| 维度 | cognee | memcore | OpenViking |
|---|---|---|---|
| 形态 | 图谱+向量 RAG 平台 | 轻量治理纪律层（append-only + 人工升格） | 语义检索资源树 + 记忆抽取 |
| 语言/依赖 | Python，图库+向量库+LLM 网关多依赖 | TS + 单 PostgreSQL | 平台服务 |
| LLM 内嵌 | 是（recall 默认 HYBRID_COMPLETION 跑 LLM 合成答案；蒸馏/冲突审查全靠 LLM） | 否（检索是纯 SQL，零 LLM） | 抽取/索引用，检索可不 |
| 治理哲学 | 自动蒸馏、LLM 自动审查接受 | 人工升格、append-only、审计链 | 抽取自动化 + 用户可见可管 |
| 审计 | 无 append-only write_log 式审计链 | 有（write_log 全量操作审计） | 有访问与抽取痕迹 |

## 二、cognee 四个值得移植的机制（按优先级）

### 1. 冲突状态标记 —— 正好补 memcore 的 supersede 缺口（优先级 ★★★）

cognee 的 `FactConflict` 节点（`modules/engine/models/FactConflict.py`，仅 35 行）：

- 一条冲突 = 某实体某属性上的竞争取值，状态 `resolved / unresolved`，
  每条参与事实被标 `current / superseded / conflicting`；
- **`kind: time_varying / fixed`**：区分「随时间变的值（如版本号）」和「固定事实（如出生地）」
  ——time_varying 不算冲突，只取最新；fixed 才进冲突审查。这个区分很精妙；
- **`resolution_source: "review" | "user"`**：用户显式拍板的选择，自动 review 不得覆盖
  （代码注释原话："An explicit user decision survives review while its selected fact still exists"）。

**对 memcore 的启示**：这与我们已收敛的边界完全同构——「冲突检测可自动、改写结论必须人工」。
cognee 用 `resolution_source=user` 从数据模型上保证了这一点，而不是靠提示词纪律。
memcore v0.3 的 supersede 可以照抄这个字段设计：
- `staging/core` 条目加 `status: current | superseded | conflicting`；
- 冲突检测（新条目与旧条目同主题不同结论）只**打标**，不改内容、不删；
- `resolution_source: user` 的条目自动检测永不覆盖；
- 检索时默认只回 current + 打了 conflicting 标的提示。

### 2. 反馈权重的工程模式（优先级 ★★☆）

`tasks/memify/apply_feedback_weights.py` 是教科书级的幂等记账：

- 流式更新 `w ← w + α·(rating − w)`，α∈(0,1]，截断 [0,1]；
- **显式反馈全 α，隐式反馈（用户追问/重答被检测出来）打 0.5 折**（`IMPLICIT_FEEDBACK_ALPHA_FACTOR`）；
- **幂等记账**：每条 QA 处理后把 `applied_ids + applied_score + attempts` 写回元数据，
  重试只动未成功的 id，权重永不重复叠加；**attempt cap**（FEEDBACK_WEIGHTS_MAX_ATTEMPTS）
  封顶重试成本；
- `pruned`（元素已删/跨域）与 `failed`（写失败）分开报告，pruned 的行挂起到 cap 让别的域消费。

**对 memcore 的启示**：这就是 v0.3「战绩自动积累」的参考实现。memcore 已有 write_log，
可以从中算出每条记忆的 `helpfulness`（被 search 命中→被 read→会话是否采纳），
同样用流式 α 更新 + 记账防重复。**关键照抄点**：记账字段设计（applied_ids/attempts/score）
和「pruned ≠ failed」的区分。

### 3. 防植入的安全意识（优先级 ★★☆，小而重要）

`lesson_store.py` 开头一段值得抄进设计文档：coding lesson 的身份判定只读
`system_metadata`（cognee 自己写的），**绝不读 `external_metadata`**（用户可写）——
否则「一条植入的、日期写在未来的行」就能赢下 state-key、把真 lesson 删掉。
state-key 替换规则：同 key 只在项目 scope 内替换，newest session date wins，双边无日期则后写者胜。

**对 memcore 的启示**：任何「自动替换/自动裁决」逻辑的输入必须来自系统自己写的字段，
agent 可写的字段只能作为展示。memcore 的 write_log / evidence 是系统字段，
未来如果做 supersede 自动标记，判定依据只能用系统字段。

### 4. MCP 工具面细节（优先级 ★☆☆，低成本高体验）

cognee-mcp 的 `recall` 工具有三个 memcore 可以直接抄的细节：

- **`include_references`**：检索结果附 `refs: data_id=..., dataset_id=...`，
  模型要「忘掉某条」时拿着 id 调 forget。memcore 的 mem_search 现在只回 summary 不回 id，
  若回 id（仅审计字段，不泄内容），agent 可自服务 `mem_archive <id>`（归档而非删除）；
- **empty-state 诊断**：检索为空时返回 `state: none | indexing | ...` 而不是空串，
  模型能区分「没这条记忆」和「索引还没建好」；
- **tool_mode 裁剪**（`apply_tool_mode`）：按场景裁剪暴露的工具集，防止工具面过载。

另外 `review_entities.py` 的 **调用预算控制**（每次 LLM 调用 ≤ token 上限一半、
25 subjects/call、失败对半拆分重试一次深度）与 **写后可见**（ReviewScope 共享原地更新，
下一次调用看到上一次写入的标记）是编排层的良好范式，v0.3 若做批量冲突检测可参考。

## 三、cognee 明确**不**值得抄的部分

1. **自动蒸馏进精品区**：curator 提案 → writer/rejecter 双 LLM 审查自动接受。
   这正是我们否决过的「运动员兼裁判」——memcore 精品区被放大到所有会话，
   LLM 自评不可信。cognee 的蒸馏门控（net helpfulness ≥ 0 + confidence 阈值 + watermark）
   可以借鉴其**门控参数结构**，但裁决必须留给人工。
2. **recall 内嵌 LLM 合成**：每次检索跑一遍 graph completion，成本高且不可审计；
   memcore 纯 SQL 检索 + 模型自己读 summary 的模式更便宜、更可审计。
3. **图谱底座**：实体抽取+图谱 cognify 是重量级能力，memcore 的场景（工程经验/约定/
   口令类记忆）不需要图结构；强行引入等于把 5 千文件的平台塞进治理层。

## 四、能否用 cognee 直接替代 memcore？—— **不能，结论明确**

理由：

1. **治理哲学相反**。memcore 的核心价值是治理纪律：append-only、人工升格、
   全量审计链、归档替代删除。cognee 的核心是自动化：LLM 蒸馏、LLM 审查、自动替换
   state-key、自动冲突 review。用 cognee 替代等于放弃我们验证过的「人工裁决」原则。
2. **形态错配**。cognee 需要图库+向量库+LLM 网关；memcore 唯一依赖是单 PG，
   1.248 一台机 scp 两个文件就部署完。运维成本差两个数量级。
3. **审计缺失**。cognee 没有 memcore 式的 append-only write_log——出了「答错口令」
   这类事故，无法回放「哪次 search、读了哪条、何时」。
4. **污染记忆问题 cognee 反而更糟**：LLM 合成答案把多条记忆揉成一个回答，
   像「验收口令复核」这种污染记忆会被蒸馏固化进 lesson，更难剥离。

**正确姿势**：memcore 保持自己的治理骨架，把 cognee 当机制供应商——
上文的冲突状态标记、反馈权重记账、防植入原则、MCP 细节，都是可逐个移植的独立机制。

## 五、对照 OpenViking 的一点观察

- OpenViking 的强项是**语义检索与资源树组织**（embedding + 摘要 + 目录化），
  cognee 的强项是**结构化图谱与自动蒸馏**，memcore 的强项是**治理纪律**。
  三者恰好互补而非重叠：OpenViking 管「找得到」，memcore 管「信得过」，cognee 展示了
  「自动进化」的天花板与代价。
- cognee 的 `resolution_source=user` 与 OpenViking 的隐私/凭据托管思路一致：
  平台不覆盖人的显式决定。这可以作为三平台共同的设计公理写进 memcore 设计文档。

## 六、给《memcore 平台化治理设计》的输入清单

1. v0.3 supersede 设计直接采用 FactConflict 式字段：`status(current/superseded/conflicting)`
   + `kind(time_varying/fixed)` + `resolution_source(user/review)`；
2. 战绩自动积累采用 apply_feedback_weights 式记账：流式 α、applied_ids/attempts 幂等、
   attempt cap、pruned/failed 分报；
3. 一切自动裁决只读系统字段（防植入原则）；
4. mem_search 增加 refs（id）与 empty-state 诊断（低成本，可进 v0.2.x）；
5. 明确不引入：LLM 自动蒸馏、检索内嵌 LLM、图谱底座。
