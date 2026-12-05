// db.ts —— 共享的 PG 连接（真 PostgreSQL，pg 驱动）
// 连接串优先级：环境变量 MEMCORE_PG_URL > 默认本地集群（init-pg 创建的那个）
import pg, { type Client, type Pool } from 'pg';

export const PG_URL: string =
  process.env.MEMCORE_PG_URL || 'postgres://memcore:memcore@127.0.0.1:5433/memcore';

export async function connect(): Promise<Client> {
  const client = new pg.Client(PG_URL);
  await client.connect();
  return client;
}

// server 用（连接池，长驻）
export function pool(): Pool {
  const p = new pg.Pool({ connectionString: PG_URL, max: 5 });
  return p;
}
