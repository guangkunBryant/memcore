// test-db.mjs —— 测试专用库隔离层（事故教训 2026-12-06：回归测试 TRUNCATE 把真库数据清掉）
// 规则：测试脚本默认连 memcore_test（同实例独立库，自动建库 + 幂等刷 schema）；
// 显式设置 MEMCORE_PG_URL 时视为测试者有意指定的目标（远程/CI 中心库），原样尊重不重定向。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export const TEST_URL = 'postgres://memcore:memcore@127.0.0.1:5433/memcore_test';
// 兼容旧环境变量用法；未设置时一律用测试库，绝不碰真库
export const TEST_PG_URL = process.env.MEMCORE_PG_URL || TEST_URL;

// 确保测试库存在且 schema 就绪（幂等，可重复调用）
export async function ensureTestDb() {
  if (process.env.MEMCORE_PG_URL) return; // 显式目标：测试者自管
  const admin = new pg.Client({ connectionString: 'postgres://memcore:memcore@127.0.0.1:5433/memcore' });
  await admin.connect();
  try {
    const exists = (await admin.query("SELECT 1 FROM pg_database WHERE datname='memcore_test'")).rows.length > 0;
    if (!exists) await admin.query('CREATE DATABASE memcore_test');
  } finally {
    await admin.end();
  }
  const db = new pg.Client({ connectionString: TEST_URL });
  await db.connect();
  try {
    const schema = readFileSync(fileURLToPath(new URL('./schema.sql', import.meta.url)), 'utf8');
    await db.query(schema); // CREATE TABLE IF NOT EXISTS 全幂等
  } finally {
    await db.end();
  }
}
