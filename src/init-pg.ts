// init-pg.ts —— 一次性初始化本地 PostgreSQL 集群（用 EDB 免安装版）
// 用法：先把 postgresql-17-binaries.zip 解压到 C:\Users\sunzy\memcore\pgsql（含 bin、share 等），
// 然后跑 node dist/init-pg.js。幂等：已初始化/已启动则跳过。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BIN = join(ROOT, 'pgsql', 'bin');
const PGDATA = join(ROOT, 'pgdata');
const PORT = 5433;
const env = { ...process.env, PGPASSWORD: 'memcore' };
const run = (exe: string, args: string[]): { code: number | null; out: string } => {
  const r = spawnSync(join(BIN, exe), args, { encoding: 'utf8', env });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
};

if (!existsSync(join(BIN, 'pg_ctl.exe'))) {
  console.error('未找到 pgsql/bin/pg_ctl.exe —— 先解压 zip 到 memcore\\pgsql');
  process.exit(1);
}

// 1. initdb（幂等）
if (!existsSync(join(PGDATA, 'PG_VERSION'))) {
  const r = run('initdb.exe', ['-D', PGDATA, '-U', 'memcore', '--pwfile=' + join(ROOT, 'pgpass.txt'), '-E', 'UTF8', '--locale=C']);
  if (r.code !== 0) {
    console.error('initdb 失败:', r.out);
    process.exit(1);
  }
  console.log('initdb 完成');
} else {
  console.log('initdb 已存在，跳过');
}

// 2. 启动（幂等：pg_ctl 自己判断 status）
const st = run('pg_ctl.exe', ['-D', PGDATA, 'status']);
if (st.code !== 0) {
  const r = run('pg_ctl.exe', ['-D', PGDATA, '-l', join(ROOT, 'pg.log'), '-o', `-p ${PORT} -h 127.0.0.1`, 'start']);
  if (r.code !== 0) {
    console.error('启动失败:', r.out);
    process.exit(1);
  }
  console.log('postgres 已启动 (127.0.0.1:' + PORT + ')');
} else {
  console.log('postgres 已在运行');
}

// 3. 建库（幂等）
const c = run('psql.exe', ['-h', '127.0.0.1', '-p', String(PORT), '-U', 'memcore', '-d', 'postgres', '-tAc', "SELECT 1 FROM pg_database WHERE datname='memcore'"]);
if (!c.out.includes('1')) {
  const r = run('createdb.exe', ['-h', '127.0.0.1', '-p', String(PORT), '-U', 'memcore', 'memcore']);
  if (r.code !== 0) {
    console.error('createdb 失败:', r.out);
    process.exit(1);
  }
  console.log('数据库 memcore 已创建');
} else {
  console.log('数据库 memcore 已存在');
}

// 4. 建表（幂等，schema.sql 全部 IF NOT EXISTS）
const s = run('psql.exe', ['-h', '127.0.0.1', '-p', String(PORT), '-U', 'memcore', '-d', 'memcore', '-f', join(ROOT, 'schema.sql')]);
if (s.code !== 0) {
  console.error('建表失败:', s.out);
  process.exit(1);
}
console.log('schema 就绪。连接串: postgres://memcore:memcore@127.0.0.1:' + PORT + '/memcore');
