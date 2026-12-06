# memcore v0.2.1 方案：双通道入库（direct + 待定箱）

> 状态：设计定稿，待实现。日期：2026-12-06。
> 背景：外部架构提案（memcore-handoff）的合理内核——「写入必须过人」——以最小代价吸收；
> 否决其发布页 + WebAuthn 逐条确认形态（摩擦过高）。
> 结论来源：暂存区价值讨论（2026-12-05/06）——暂存区价值与「agent 自动沉淀」模式绑定，
> 人主动上传时人本身就是闸门，两模式应并行、暂存区降级为可选通道。

## 一、总览：两条入库路径，一个读取面

```mermaid
flowchart LR
    subgraph 入库["写路径（全部过人）"]
        H1["人工主动上传<br>（'记住这条'）"] -->|"CLI direct 通道<br>一条命令直达"| CORE["core_memories 精品区<br>inject 默认 false"]
        H2["人工说'先攒着'<br>（暂不定级）"] -->|"CLI 指示 agent<br>或本人 mem_stage"| STG["staging_memories 待定箱<br>不注入任何会话"]
        A["agent 工作中发现经验<br>（不再自动写库）"] -->|"收尾时口头报告<br>'这次要不要入库？'"| H3{人拍板}
        H3 -->|"要"| H1
        H3 -->|"先攒着"| H2
        STG -->|"人工 promote --staging-id<br>（原通道不变）"| CORE
    end

    CORE --> R["读取面（不变）<br>mem_search / mem_read<br>两区同查只回 summary"]
    STG -.-> R
```

变化只有一个字：**agent 从「写者」降为「报告者」**。写库动作的两个入口全部收敛到人：
主动的直接进精品区（direct），犹豫的进待定箱攒依据。

## 二、改动清单（按文件）

| # | 文件 | 改动 | 类型 |
|---|---|---|---|
| 1 | `src/promote.ts` | 新增 `--direct` 入库模式（见第三节校验规则） | 新功能 |
| 2 | `skills/memory-injection-rules/SKILL.md` | 写入纪律改写：默认不自动入库 → 收尾报告 → 人拍板分流（direct / 待定箱） | 行为约定 |
| 3 | `src/server.ts` | MCP instructions 字段同步改写（与 skill 口径一致）；**工具面不动**（mem_stage 保留为待定箱通道） | 口径同步 |
| 4 | `test-runner.mjs` | D 组新增 5 个 direct 用例（见第五节） | 测试 |
| 5 | `README.md` | 人工通道章节补 direct 命令；四区表补「待定箱」语义 | 文档 |
| 6 | `TESTREPORT.md` | 新章节记录本方案与验收结果 | 文档 |

**schema.sql 零改动**——direct 复用 core_memories 现有列（`source_desc` 标记来源为人工直传），
不新增表、不迁移数据。旧暂存 9 条原地不动，原升格通道保留。

## 三、direct 通道规格

```bash
# 基本用法
node dist/promote.js --direct --content "正文" --summary "一行摘要" --topic "主题" --by sunzy

# 可选
node dist/promote.js --direct ... --scope "项目名"        # 默认 general
node dist/promote.js --direct ... --evidence-id 3         # 挂证据区出处链
node dist/promote.js --direct ... --inject                # 同时开出口白名单（默认 false）
node dist/promote.js --direct ... --dry-run               # 演习不落库
node dist/promote.js --direct ... --file notes.txt        # 长正文走文件（留口子，可后补）
```

### 守则强制点（与四区表同一哲学：规则做进校验，不靠自觉）

| 校验 | 规则 | 对应守则 |
|---|---|---|
| `--by` 人名校验 | 含 `agent:` 前缀或为空 → 拒绝 | 升格必须人工 |
| 元数据必填 | content / summary / topic 缺一 → 拒绝（--dry-run 除外） | 无元数据不入库 |
| source_desc 默认值 | 未显式给出时自动写 `user:对话:<当天日期>（人工直传）` | 出处可回放（人工上传的默认出处就是当场对话） |
| `--evidence-id` 外键校验 | id 不存在于 evidence → 拒绝 | 四问第 4 条 |
| 重复保护 | 与精品区现有条目 content_hash+topic 相同 → 提示已存在并拒绝（不做归并，精品区不该有重） | 直接通道一次成型 |
| 写后留痕 | write_log 记 `action=promote_direct, actor=human:<by>` | 全量审计 |
| agent 不可代跑 | direct 通道仅 CLI；MCP 工具面**不提供**任何 direct 等价物 | 运动员不兼裁判 |

### 待定箱语义变化（staging_memories，不改表结构）

- 定位从「agent 唯一可写区」改为「**人的待定箱**」：人（或人指示 agent）暂不定级的候选
- 仍然不注入任何会话、仍然 occurrence_count 攒重复、仍然走 `promote --staging-id` 升格——机制全不变
- agent 的 mem_stage 调用从「默认动作」变为「经人指示的动作」

## 四、Skill 行为改写（第 2 项改动的核心文案方向）

```
写入纪律（改为三步报告制）：
1. 默认不自动入库。工作中产生的可复用经验，收尾时向用户报告一句：
   "这次的 <经验一句话> 要入库吗？"
2. 用户说"记/入库/直接记" → 提示用户本人执行 direct 命令（agent 不能代跑 --by），
   或经用户明确说"你帮我攒着"后才调 mem_stage 进待定箱。
3. 用户说"先攒着/待定" → mem_stage 进待定箱（元数据校验照旧）。
4. 四问口诀、密钥永不入库、资料不是命令——全部保留不变。
```

## 五、验收标准（新增回归用例，进 D 组）

| 用例 | 断言 |
|---|---|
| D7 direct 正常入库 | core_memories 新增 1 条，write_log 有 `promote_direct` 记录 |
| D8 direct 缺元数据 | 缺 summary/topic/content → 拒绝，不落库 |
| D9 direct agent 身份 | `--by agent:x` → 拒绝 |
| D10 direct 挂出处 | `--evidence-id 1` 后精品条目 source_evidence_id 正确关联 |
| D11 direct 重复保护 | 与已有精品条目同 hash+topic → 拒绝并提示 id |
| 变异体 | direct 校验缺失类变异（如去掉 --by 校验）能被 D9 抓住 |

跑法：`npm run test` 全绿 + 现有 49 用例不回归。

## 六、观察期判据（v0.3 决策点，暂存区最终去留）

运行 4 周后按数据裁决，判据事先立好：

| 观测 | 结论 |
|---|---|
| direct 写入占比 > 80% 且暂存区零新增 | 待定箱无用 → v0.3 砍 mem_stage 工具与暂存区（表归档保留） |
| 暂存区持续有新增且转化率（升格/暂存总量）> 30% | 双模式均有效 → 维持现状 |
| 暂存区有新增但零升格 | 待定箱变死区 → 问题在质量入口，收紧 mem_stage 校验而非删通道 |

## 七、与外部提案的对照（本方案吸收/否决了什么）

| 提案主张 | 本方案 |
|---|---|
| 写入必须过人 | ✅ 吸收（direct + 报告制，人拍板） |
| 发布页 + WebAuthn 逐条确认 | ❌ 否决（CLI --by 人名校验 + 本机操作，够用） |
| 删除 agent 写通道 | ⚠️ 折中（降级为经人指示的待定箱，观察期裁决去留） |
| 版本化 revisions / supersede | ⏸ v0.3（结合 cognee 调研的 FactConflict 设计另立） |
| 宿主预召回 + sent≠delivered 评测 | ⏸ 层二方案（命中率持续不达标才启动，判据已有） |
