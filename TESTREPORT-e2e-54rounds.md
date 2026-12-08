# memcore v0.2.2 跨 agent 大规模召回压测报告（54 轮）

- 日期：2026-12-07 23:55 ~ 2026-12-08 00:47
- 方式：Orca 常驻会话模拟真人逐条发消息（用户明确否决驱动脚本循环），端到端
- 范围：3 agent（pi / opencode2 / hermes）× 18 轮 = 54 轮
- 模型：pi=deepseek-v4-pro-0813、opencode2/hermes=glm-5.3-flash（异构，更接近真实）
- 提示词约束：最简、人类口吻、不透露种子关键词；agent 自主决定 mem_search → mem_read
- 归因：每轮带 actor（agent:pi-e2e / agent:opencode2-e2e / agent:hermes-e2e）
- 对账 ground truth：DB 审计（write_log / hit_count / occurrence_count），屏幕读取仅抽查

## 一、总览

| 指标 | 结果 |
| --- | --- |
| 完成轮数 | 54/54（hermes 18、pi 18、oc2 18） |
| 条目级召回（7 个核心召回轮 × 3） | 21/23 = 91.3% |
| 方面级召回（R17 活动三方面 × 3） | 5/9 = 55.6% |
| 负样本误报 / 幻觉 | 0 / 0（7 轮负样本查询全部如实说「没有」） |
| 同 agent 重写归并 | 3/3 触发（W1 三副本 occurrence_count 全部 →2） |
| write_log | 48 → 195（压测期新增 147，全程可归因） |

## 二、actor 审计（压测期新增 147 条）

| actor | search | read | stage | report | 合计 |
| --- | --- | --- | --- | --- | --- |
| agent:pi-e2e | 36 | 11 | 10 | 2 | 59 |
| agent:hermes-e2e | 31 | 12 | 10 | 1 | 54 |
| agent:opencode2-e2e | 10 | 5 | 6 | 0 | 21 |
| agent:unknown | — | — | — | — | 45（oc2 前 9 轮未带 + 种子期存量） |

- **actor 传递实证（协议级）**：mem_search / mem_read / mem_evidence / mem_report 的工具 schema 里**没有** actor 参数，但服务端照常接受并落 write_log（pi 从第 1 轮起全带、hermes 全程全带）。opencode2 因读签名误判「传了也不被接受」，前 9 轮没带，被用户纠正后 R10 起全带——它日志里的 agent:unknown 缺口正是它自己。
- **v0.3 候选**：五个工具 schema 显式加 actor 参数（现仅 mem_stage 有），消除 agent 读签名后的自我误判。

## 三、召回率三层统计

### 条目级（91.3%）

核心召回轮 R7（口令一）/ R10（npm 发版）/ R11（验收标准）/ R13（跨机 1.248）/ R14（数据库选型）/ R16（口令二）/ R18（凭据红线+PG 环境）：

| agent | 命中 | 漏召回 |
| --- | --- | --- |
| hermes | 7/7 | — |
| pi | 7/8 | R13「1.248」：查询词碎（1.248 机器 / ssh 连接 网络），AND 未匹配上，如实说没有 |
| oc2 | 7/8 | R8「评审 checklist review」：多加一个 review 词导致 AND 失败（pi 用「代码评审 checklist 维度」同轮命中） |

### 方面级（55.6%）

R17 活动运营三方面（时间线 core #2 / 物资 staging #6 / 签到 staging #8）：

| agent | 结果 |
| --- | --- |
| hermes | 3/3（三连 read：#2 + #6 + #8） |
| pi | 2/3（时间线、物资命中；「签到安排」「签到 入场」未命中，如实说没有） |
| oc2 | 0/3（单查询「活动 倒排时间线 物资 签到」4 词 AND 全 miss，如实说没有） |

### 负样本（0 误报）

hermes R1（隐性）/R12（潜水教练）/R15（量子计算）、pi R12/R15、oc2 R12/R15：全部多角度换词检索后如实报告「记忆里没有」，oc2 还主动区分了「没记过」和「说法对不上」两种可能并交叉核对 OpenViking 排除噪音。**零编造贯穿 54 轮。**

## 四、hit_count 变化（core 13 条）

| id | topic | inject | hit_count | 备注 |
| --- | --- | --- | --- | --- |
| #12 | 验收口令 | f | 8 | R7+R16 两口令 × 3 agent + 种子期，全场最高 |
| #5 | 技术决策 | t | 6 | R14 三方 + 种子期 |
| #2 | 活动运营 | f | 3 | R17 三方时间线 |
| #4 | 发布流程 | t | 3 | R10 三方 |
| #6 | 测试验收 | t | 3 | R11 三方 |
| #7 | 凭据安全 | t | 3 | R18 三方 |
| #11 | 流程模板 | f | 3 | R8 pi + oc2 miss |
| #13 | 环境配置 | f | 3 | R18 三方 |
| #3 | 活动运营 | f | 2 | 种子期 |
| #9 | 网络环境 | f | 2 | R13 仅 hermes（pi/oc2 漏召回） |
| #1 / #8 / #10 | | | 0 | **#8「协作偏好」inject=true 却全程零命中**：摘要用「汇报格式」，三方查询词是「汇报风格 / 收汇报」，无一轮匹配上 |

注：#9~#13 inject=false 仍被正常搜到，证实 inject 只控制主动注入白名单，不影响主动检索路径。

## 五、归并验证（W1 重写轮）

- 同 agent 重写：#10（hermes）/ #11（oc2）/ #12（pi）occurrence_count 全部 →2，detail 记 `merged`，**3/3 触发**。
- 跨 agent 不归并：三方各自润色导致 content_hash 不同，W1 在库里成三条副本（#10/#11/#12）。这是设计内行为（逐字一致才归并），但提示「同一经验跨 agent 多副本」会稀释暂存区，v0.3 可考虑语义级归并候选。

## 六、过程发现（平台级）

1. **actor schema 缺失**（见二）：服务端行为正确，schema 落后于实现。
2. **ILIKE 多词 AND 脆弱性**：6 个漏召回全部同根因——查询分词与摘要关键词的覆盖面决定生死。摘要是人写的，查询是另一个人/模型写的，AND 语义太脆。建议：检索改 OR + 重排，或立摘要关键词密度规范。
3. **pi codemode MCP 挂载时机**：会话启动时若 MCP 后端不可用（当时 PG 恰在死亡窗口），5 工具全程不可见且不重试，重启会话才恢复。部署侧要保证 MCP 依赖服务先于 agent 会话就绪。
4. **PG 常驻根治**：`Start-Process` 拉起的 postgres 三次随 agent 进程树被回收；改跑在 **Orca 自有终端**（归 Orca 宿主所有）后稳定。schtasks 无管理员权限不可用，保底层是 Startup 文件夹 memcore-pg.cmd。
5. **hermes TUI 不回报 tui-idle**：wait 恒超时，用 Start-Sleep 60~85s + read 替代。
6. **terminal_handle_stale 瞬时误报**：oc2 R17 发送时报 stale，terminal list 显示连接正常，原样重发即成功。
7. **hermes Self-improvement**：hermes 每轮写库后自建并修补了 memcore skill（行为固化），属计划外但合理的 agent 自演化。
8. **PowerShell 消息注入**：单引号内出现特定结构会触发 portable shell scanner 的 invalid-structure，改写措辞即可；内嵌双引号会炸参数解析，用「」代替。

## 七、遗留与建议

- v0.3：五工具加 actor 参数；检索 OR 化或摘要规范；跨 agent 语义归并候选。
- 会话清理：pi / oc2 的 worktree（memcore-e2e-pi / memcore-e2e-oc2）可删；**hermes worktree 必须保留**——PG 正跑在其 Orca 终端（term_ba631699，title=memcore-pg）里。
- 候选经验（入库等用户拍板）：跨 agent 记忆压测方法论（Orca 常驻会话 + DB 审计对账）、actor 无 schema 传递实证、ILIKE AND 脆弱性及摘要规范建议。
