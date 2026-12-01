/**
 * PostgreSQL 驱动（Node.js 容器模式）
 *
 * 通过 `pg` 动态加载，仅在 Node.js 运行时可用 —— Cloudflare Workers /
 * EdgeOne Edge Functions / ESA 都无法建立原生 TCP 连接，因此在那些环境里
 * `isAvailable()` 恒为 false（不参与 auto 探测；显式指定则直接报错）。
 *
 * ## 环境变量
 *
 * 连接串（优先）：
 *   - POSTGRES_URLS / POSTGRES_URL / PG_URL / DATABASE_URL
 *     例：postgres://user:pass@host:5432/dbname?sslmode=require
 *
 * 分项（无连接串时使用）：
 *   - POSTGRES_HOST, POSTGRES_PORT(5432), POSTGRES_USER, POSTGRES_PASS, POSTGRES_NAME
 *
 * SSL：
 *   - POSTGRES_SSL = true | require | no-verify  → 启用 TLS（不校验证书链）
 *   - POSTGRES_SSL = false | disable            → 关闭 TLS
 *   - 未设置 → 由连接串的 sslmode（或 PGSSLMODE）决定，否则默认关闭
 *
 * ## 为什么驱动内部要做 SQL 方言转换
 *
 * 上层（format/sql.ts）生成 SQL 时统一使用**反引号标识符 + `?` 占位符**
 * （SQLite 与 MySQL 都原生支持，这两条路径也早已被大量用例覆盖）。
 * PostgreSQL 两者都不接受：标识符要双引号，占位符要 `$1..$n`。
 *
 * 与其把方言差异散落到每个生成点（容易漏，且三处方言判断会逐渐漂移），
 * 不如在**驱动边界**做一次性翻译（见 toPgSql）。这是本文件唯一「非标准」
 * 的地方，其余部分与 mysql.ts 保持同构。
 */
import type { Driver } from "../types"
import { buildDdl, getTablePrefix, KV_SCHEMA_POSTGRES } from "../schema"

function isNode(): boolean {
  return typeof process !== "undefined" && process.release?.name === "node"
}

/** 解析 SSL 开关：true / false / undefined（未显式设置）。 */
function parseSslFlag(raw: any): boolean | undefined {
  const v = String(raw ?? "").trim().toLowerCase()
  if (!v) return undefined
  if (
    ["1", "true", "yes", "on", "require", "no-verify", "allow", "prefer"].includes(
      v,
    )
  ) {
    return true
  }
  if (["0", "false", "no", "off", "disable"].includes(v)) return false
  return undefined
}

/**
 * 读取连接配置：字符串（连接串）或 pg 的 config 对象；无配置返回 null。
 *
 * `env` 与 `process.env` 的整体回退语义与 store/config.ts 的 readEnv 一致。
 */
function getPostgresConfig(env: any): any | null {
  const e = env || (typeof process !== "undefined" ? process.env : {}) || {}

  const url =
    e?.POSTGRES_URLS ||
    e?.POSTGRES_URL ||
    e?.PG_URL ||
    e?.DATABASE_URL ||
    undefined
  if (url) return String(url)

  const host = e?.POSTGRES_HOST
  if (!host) return null

  const sslFlag = parseSslFlag(e?.POSTGRES_SSL)
  const config: any = {
    host: String(host),
    port: Number(e?.POSTGRES_PORT || 5432),
    user: e?.POSTGRES_USER || "",
    password: e?.POSTGRES_PASS || "",
    database: e?.POSTGRES_NAME || "",
  }
  // 自建 PG 常用自签证书，默认不校验证书链（与 sslmode=require 语义一致）
  if (sslFlag === true) config.ssl = { rejectUnauthorized: false }
  else if (sslFlag === false) config.ssl = false
  return config
}

/**
 * 用 POSTGRES_SSL 覆盖连接串里的 SSL 设置。
 *
 * pg 会自行解析连接串中的 sslmode；只有在显式设置了 POSTGRES_SSL 时才覆盖，
 * 避免「连接串写 sslmode=require、环境变量又关掉」的矛盾。
 */
function withSslOverride(config: any, env: any): any {
  const sslFlag = parseSslFlag(
    (env || (typeof process !== "undefined" ? process.env : {}))?.POSTGRES_SSL,
  )
  if (sslFlag === undefined) return config
  return {
    ...config,
    ssl: sslFlag ? { rejectUnauthorized: false } : false,
  }
}

let _pool: any = null
let _poolKey: string | null = null

async function getPool(env: any): Promise<any | null> {
  const config = getPostgresConfig(env)
  if (!config) return null
  const key = JSON.stringify(config)
  if (_pool && _poolKey === key) return _pool

  // 动态 import，避免打包到 Workers（pg 依赖 Node 的 net/tls）
  const specifier = "pg"
  const mod: any = await import(specifier)
  const { Pool } = mod?.default ?? mod
  _pool = new Pool(withSslOverride(config, env))
  // 连接池级别的错误（空闲连接被服务端断开等）不应让进程崩溃
  _pool.on?.("error", (err: any) => {
    console.warn("[DB] PostgreSQL pool error (ignored):", err?.message || err)
  })
  _poolKey = key
  return _pool
}

/**
 * 把「反引号 + `?`」方言的 SQL 翻译成 PostgreSQL 语法。
 *
 *   `ident`  →  "ident"
 *   ?        →  $1, $2, ...（按出现顺序编号）
 *
 * 单引号字符串字面量内部的字符原样保留。生成的 SQL 里值都是参数化的，
 * 理论上不会出现 `?` 或反引号落在字面量中；这里仍做保护，避免将来有人
 * 在 SQL 里写死字面量时被误改。
 */
export function toPgSql(sql: string): string {
  let out = ""
  let inLiteral = false
  let index = 0
  for (const ch of sql) {
    if (ch === "'") {
      // '' 是转义的单引号：连续两次切换后状态不变，语义正确
      inLiteral = !inLiteral
      out += ch
      continue
    }
    if (!inLiteral) {
      if (ch === "`") {
        out += '"'
        continue
      }
      if (ch === "?") {
        index += 1
        out += `$${index}`
        continue
      }
    }
    out += ch
  }
  return out
}

let _schemaInitedPrefix: string | null = null

async function ensureSchema(pool: any, env?: any): Promise<void> {
  const prefix = getTablePrefix(env)
  if (_schemaInitedPrefix === prefix) return
  // KV 表（map/key 格式）+ 列式表（sql 格式）一并创建。
  // DDL 由 schema.ts 以 postgres 方言生成（双引号 + BOOLEAN/BIGINT）。
  for (const ddl of [...KV_SCHEMA_POSTGRES, ...buildDdl("postgres", env)]) {
    await pool.query(ddl)
  }
  _schemaInitedPrefix = prefix
}

/** 执行一条语句并返回 rows（PG 的 query 返回 { rows, rowCount }）。 */
async function runQuery(pool: any, sql: string, params: any[]): Promise<any[]> {
  const res = await pool.query(toPgSql(sql), params ?? [])
  return res?.rows ?? []
}

export const postgresDriver: Driver = {
  name: "postgres",

  async isAvailable(env?: any): Promise<boolean> {
    if (!isNode()) return false
    return getPostgresConfig(env) != null
  },

  async init(env?: any): Promise<void> {
    const pool = await getPool(env)
    if (pool) await ensureSchema(pool, env)
  },

  async get(key: string, env?: any): Promise<string | null> {
    const pool = await getPool(env)
    if (!pool) throw new Error("PostgreSQL pool not available")

    await ensureSchema(pool, env)
    const rows = await runQuery(
      pool,
      'SELECT "value" FROM "kv" WHERE "key" = ?',
      [key],
    )
    return rows?.[0]?.value ?? null
  },

  async put(key: string, value: string, env?: any): Promise<void> {
    const pool = await getPool(env)
    if (!pool) throw new Error("PostgreSQL pool not available")

    await ensureSchema(pool, env)
    await runQuery(
      pool,
      'INSERT INTO "kv" ("key", "value") VALUES (?, ?) ' +
        'ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"',
      [key, value],
    )
  },

  async delete(key: string, env?: any): Promise<void> {
    const pool = await getPool(env)
    if (!pool) throw new Error("PostgreSQL pool not available")

    await ensureSchema(pool, env)
    await runQuery(pool, 'DELETE FROM "kv" WHERE "key" = ?', [key])
  },

  async list(prefix: string, env?: any): Promise<string[]> {
    const pool = await getPool(env)
    if (!pool) throw new Error("PostgreSQL pool not available")

    await ensureSchema(pool, env)
    const rows = await runQuery(
      pool,
      'SELECT "key" FROM "kv" WHERE "key" LIKE ? ORDER BY "key"',
      [`${prefix}%`],
    )
    return (rows || []).map((r: any) => r.key)
  },

  async query(sql: string, params: any[], env?: any): Promise<any[]> {
    const pool = await getPool(env)
    if (!pool) throw new Error("PostgreSQL pool not available")

    await ensureSchema(pool, env)
    return runQuery(pool, sql, params)
  },

  async execute(sql: string, params: any[], env?: any): Promise<void> {
    const pool = await getPool(env)
    if (!pool) throw new Error("PostgreSQL pool not available")

    await ensureSchema(pool, env)
    await runQuery(pool, sql, params)
  },

  async batch(
    statements: Array<{ sql: string; params: any[] }>,
    env?: any,
  ): Promise<void> {
    const pool = await getPool(env)
    if (!pool) throw new Error("PostgreSQL pool not available")

    await ensureSchema(pool, env)
    // 事务保证「UPSERT + 删除已移除行」要么全成要么全不成，
    // 与 D1 batch / MySQL 事务的语义保持一致。
    const conn = await pool.connect()
    try {
      await conn.query("BEGIN")
      for (const stmt of statements) {
        await conn.query(toPgSql(stmt.sql), stmt.params ?? [])
      }
      await conn.query("COMMIT")
    } catch (err) {
      try {
        await conn.query("ROLLBACK")
      } catch {
        // 回滚失败时保留原始异常，避免掩盖真正原因
      }
      throw err
    } finally {
      conn.release()
    }
  },

  async health(env?: any): Promise<any> {
    if (!isNode()) {
      return {
        configured: false,
        connected: false,
        platform: "PostgreSQL (pg)",
        mode: "postgres",
        error: "PostgreSQL backend requires Node.js runtime",
      }
    }

    const config = getPostgresConfig(env)
    if (!config) {
      return {
        configured: false,
        connected: false,
        platform: "PostgreSQL (pg)",
        mode: "postgres",
        error:
          "PostgreSQL config not found (expected POSTGRES_URL / POSTGRES_HOST / DATABASE_URL)",
      }
    }

    try {
      const pool = await getPool(env)
      await pool.query("SELECT 1")
      return {
        configured: true,
        connected: true,
        platform: "PostgreSQL (pg)",
        mode: "postgres",
      }
    } catch (err: any) {
      return {
        configured: true,
        connected: false,
        platform: "PostgreSQL (pg)",
        mode: "postgres",
        error: err?.message || String(err),
      }
    }
  },
}
