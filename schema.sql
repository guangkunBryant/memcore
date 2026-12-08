-- memcore：精品上下文记忆库 v0.1
-- 守则的物理化身：无元数据不入库=NOT NULL，有出处=外键，升格需人工=promoted_by 校验，
-- append-only=evidence 禁 UPDATE/DELETE（应用层保证），写留痕=write_log
-- 底座：PostgreSQL 17（本机免安装集群或远程 docker 皆可）；连接串可用 MEMCORE_PG_URL 覆盖

CREATE TABLE IF NOT EXISTS evidence (
  id          SERIAL PRIMARY KEY,
  source_url  TEXT NOT NULL,                -- 出处链接；纯对话来源写 'user:对话:<日期>'
  source_type TEXT NOT NULL,                -- web | chat | doc | tool | other
  content     TEXT,                         -- 原始素材（可空，只留链接也行）
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  -- append-only：本表不允许 UPDATE/DELETE（server.mjs 不提供任何改删工具）
);

CREATE TABLE IF NOT EXISTS staging_memories (   -- 暂存区：AI 自动沉淀只许进这里
  id                 SERIAL PRIMARY KEY,
  content            TEXT NOT NULL,
  summary            TEXT NOT NULL,             -- 一行摘要（索引先行的载体）
  topic              TEXT NOT NULL,             -- 主题归类
  scope              TEXT NOT NULL DEFAULT 'general',  -- 适用范围：general | 项目名 | 环境名
  source_evidence_id INTEGER REFERENCES evidence(id),  -- 四问第4条：有出处
  source_desc        TEXT NOT NULL,             -- 来源描述（缺了 INSERT 直接被拒）
  content_hash       TEXT NOT NULL,             -- 归并去重用
  occurrence_count   INTEGER NOT NULL DEFAULT 1,-- 再出现 +1，攒够才谈升格
  created_by         TEXT NOT NULL DEFAULT 'agent:unknown', -- 首创作者归因（provenance 展示用，不做检索隔离）；归并时保留首创作者
  status             TEXT NOT NULL DEFAULT 'active',   -- active | discarded
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
  -- 归并唯一性只约束「未升格」的行：promoted 行不挡同内容重新暂存（升格后可重新攒数）
);
ALTER TABLE staging_memories DROP CONSTRAINT IF EXISTS staging_memories_content_hash_topic_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_staging_active
  ON staging_memories (content_hash, topic) WHERE status <> 'promoted';
ALTER TABLE staging_memories ADD COLUMN IF NOT EXISTS created_by TEXT NOT NULL DEFAULT 'agent:unknown';

CREATE TABLE IF NOT EXISTS core_memories (      -- 精品区：仅人工通道写入（promote.mjs）
  id                 SERIAL PRIMARY KEY,
  content            TEXT NOT NULL,
  summary            TEXT NOT NULL,             -- 会话开场只灌这一列（索引先行）
  topic              TEXT NOT NULL,
  scope              TEXT NOT NULL DEFAULT 'general',
  source_evidence_id INTEGER REFERENCES evidence(id),
  source_desc        TEXT NOT NULL,
  promoted_by        TEXT NOT NULL,             -- 必须是人名；agent 调用会被 promote.mjs 拒绝
  created_by         TEXT NOT NULL DEFAULT 'unknown', -- 原始创作者归因（direct=人工直传者；升格=继承暂存区首创作者）；provenance 展示用，不做访问控制
  promoted_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  inject             BOOLEAN NOT NULL DEFAULT false,  -- 出口白名单：默认静默
  last_hit_at        TIMESTAMPTZ,               -- 检索命中即刷新（衰减依据）
  hit_count          INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'active',   -- active | archived（衰减降级，软删）
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE core_memories ADD COLUMN IF NOT EXISTS created_by TEXT NOT NULL DEFAULT 'unknown';

CREATE TABLE IF NOT EXISTS write_log (          -- 操作日志：谁/何时/动了什么（agent 碰不到）
  id    SERIAL PRIMARY KEY,
  ts    TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor TEXT NOT NULL,                          -- 'agent:<name>' | 'human:<name>' | 'system'
  action TEXT NOT NULL,                         -- stage | promote | archive | search | report
  table_name TEXT NOT NULL,
  row_id  INTEGER,
  detail  TEXT
);

-- ============ v0.3.0：OKF 字段 + Grounded Claims（吸收 OpenWiki 格式与核对标准） ============
-- OKF v0.2 兼容字段：okf_type（Reference/HowTo/...）、tags（受控词表，结构化检索字段）、
-- verified_at（人工升格核验时间）。存量行回填：okf_type='Reference'，tags=[topic]。
ALTER TABLE staging_memories ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE core_memories   ADD COLUMN IF NOT EXISTS okf_type TEXT;
ALTER TABLE core_memories   ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE core_memories   ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
UPDATE core_memories SET okf_type = 'Reference' WHERE okf_type IS NULL;
UPDATE core_memories SET tags = ARRAY[topic] WHERE tags = '{}';

-- Grounded Claims：事实级证据 + 内容 hash（机制同 OpenWiki .claims sidecar）。
-- evidence_uri 三档：
--   repo://<绝对路径>#Lx-Ly   —— 源码/文件证据，校验=重读行区间重算 hash
--   memcore://evidence/<id>   —— 库内证据，校验=重读 evidence.content 重算 hash
--   ov://<OpenViking uri>     —— 无版本通道，仅存建立时快照 hash，校验跳过（诚实标注）
CREATE TABLE IF NOT EXISTS claims (
  id            SERIAL PRIMARY KEY,
  core_id       INTEGER NOT NULL REFERENCES core_memories(id),
  fact          TEXT NOT NULL,                  -- 这条记忆依赖的具体事实
  evidence_uri  TEXT NOT NULL,                  -- 证据指针（见上三档）
  evidence_hash TEXT,                           -- 建立时的证据内容 hash（快照）
  status        TEXT NOT NULL DEFAULT 'active', -- active | stale | confirmed | retracted
  checked_at    TIMESTAMPTZ,                    -- 最近一次校验时间
  created_by    TEXT NOT NULL DEFAULT 'human:unknown',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_claims_core ON claims (core_id);
