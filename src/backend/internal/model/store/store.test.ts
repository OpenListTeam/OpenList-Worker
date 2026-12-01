import assert from "node:assert/strict"
import { test } from "node:test"
import type { Driver } from "./types"
import { readDriver, readFormat, getStoreBackend } from "./backend"
import { readPersistedSecret, writePersistedSecret } from "./json"
import { mapFormat } from "./format/map"
import { keyFormat } from "./format/key"
import { sqlFormat } from "./format/sql"
import { d1Driver } from "./driver/d1"
import {
  TABLE_NAMES,
  DDL_TABLE_NAMES,
  TABLE_KEY,
  keyOf,
  TABLES,
  TABLE_SQL_NAMES,
  getTablePrefix,
  tableSqlName,
  D1_SCHEMA,
  MYSQL_SCHEMA,
  POSTGRES_SCHEMA,
  KV_SCHEMA_POSTGRES,
  buildDdl,
  serializeColumn,
  deserializeColumn,
  rowToEntity,
  entityToRow,
} from "./schema"
import { toPgSql } from "./driver/postgres"

/** 基于局部 Map 的内存 KV 驱动（隔离测试）。 */
function createMockKvDriver(): Driver {
  const store = new Map<string, string>()
  return {
    name: "mock-kv",
    isAvailable: async () => true,
    init: async () => {},
    get: async (key) => store.get(key) ?? null,
    put: async (key, value) => {
      store.set(key, value)
    },
    delete: async (key) => {
      store.delete(key)
    },
    list: async (prefix) =>
      [...store.keys()].filter((k) => k.startsWith(prefix)),
    health: async () => ({ connected: true }),
  }
}

/** 基于局部 Map 的简易 SQL 驱动（隔离测试，支持 sqlFormat 用到的 SQL）。 */
function createMockSqlDriver(name = "mock-sql"): Driver {
  // table -> rows (对象数组)
  const tables = new Map<string, any[]>()
  // schema_info: k -> v
  const schemaInfo = new Map<string, string>()

  const ensureTable = (name: string) => {
    if (!tables.has(name)) tables.set(name, [])
    return tables.get(name)!
  }

  return {
    name,
    isAvailable: async () => true,
    init: async () => {},
    get: async () => null,
    put: async () => {},
    delete: async () => {},
    list: async () => [],
    async query(sql: string, params: any[]): Promise<any[]> {
      const trimmed = sql.trim()
      // SELECT v FROM schema_info WHERE k = ?
      if (/^SELECT v FROM schema_info WHERE k = \?/i.test(trimmed)) {
        const k = String(params[0])
        return schemaInfo.has(k) ? [{ v: schemaInfo.get(k) }] : []
      }
      // SELECT `key` AS k FROM `table`（差集删除时读取现有主键）
      const keySel = trimmed.match(/^SELECT `?(\w+)`? AS k FROM `?(\w+)`?/i)
      if (keySel) {
        const [, col, table] = keySel
        return ensureTable(table).map((r: any) => ({ k: r[col] }))
      }
      // SELECT * FROM `table`
      const m = trimmed.match(/^SELECT \* FROM `?(\w+)`?/i)
      if (m) return ensureTable(m[1]).map((r) => ({ ...r }))
      throw new Error(`mock-sql unsupported query: ${sql}`)
    },
    async execute(_sql: string, _params: any[]): Promise<void> {
      // 单条 execute 在测试中不直接调用，保留空实现
    },
    async batch(
      statements: Array<{ sql: string; params: any[] }>,
    ): Promise<void> {
      for (const { sql, params } of statements) {
        const trimmed = sql.trim()
        // 模拟 D1 的单条语句绑定参数上限（limits: 100 per query）。
        // 越过它 D1 只会报 "too many SQL variables at offset N"，
        // 这里直接让测试失败，防止再生成超限语句（issue #180）。
        if (params.length > 100) {
          throw new Error(
            `mock-sql: too many SQL variables (${params.length} > 100): ${trimmed.slice(0, 120)}`,
          )
        }
        // DELETE FROM `table`（整表清空）
        const delAll = trimmed.match(/^DELETE FROM `?(\w+)`?$/i)
        if (delAll) {
          tables.set(delAll[1], [])
          continue
        }
        // DELETE FROM `table` WHERE `key` NOT IN (?, ?, ...)（UPSERT 后清理已删行）
        const delNotIn = trimmed.match(
          /^DELETE FROM `?(\w+)`? WHERE `?(\w+)`? NOT IN \(([^)]*)\)/i,
        )
        if (delNotIn) {
          const [, table, keyCol] = delNotIn
          const keep = new Set(params.map((p) => String(p)))
          const rows = ensureTable(table)
          tables.set(
            table,
            rows.filter((r: any) => keep.has(String(r[keyCol]))),
          )
          continue
        }
        // DELETE FROM `table` WHERE `key` IN (?, ?, ...)（大表差集分片删除）
        const delIn = trimmed.match(
          /^DELETE FROM `?(\w+)`? WHERE `?(\w+)`? IN \(([^)]*)\)/i,
        )
        if (delIn) {
          const [, table, keyCol] = delIn
          const drop = new Set(params.map((p) => String(p)))
          tables.set(
            table,
            ensureTable(table).filter((r: any) => !drop.has(String(r[keyCol]))),
          )
          continue
        }
        // schema_info 的 UPSERT 必须先于通用 INSERT 匹配，否则会被当作数据行。
        // SQLite 方言：INSERT OR REPLACE INTO `schema_info` (`k`, `v`) VALUES (?, ?)
        if (/^INSERT OR REPLACE INTO `?schema_info`?/i.test(trimmed)) {
          schemaInfo.set(String(params[0]), String(params[1]))
          continue
        }
        // MySQL 方言：INSERT INTO `schema_info` (...) VALUES (...) ON DUPLICATE KEY UPDATE ...
        if (
          /^INSERT INTO `?schema_info`?/i.test(trimmed) &&
          /ON DUPLICATE KEY UPDATE/i.test(trimmed)
        ) {
          schemaInfo.set(String(params[0]), String(params[1]))
          continue
        }
        // PostgreSQL 方言：INSERT INTO `schema_info` (...) VALUES (...) ON CONFLICT (`k`) DO UPDATE ...
        if (
          /^INSERT INTO `?schema_info`?/i.test(trimmed) &&
          /ON CONFLICT/i.test(trimmed)
        ) {
          schemaInfo.set(String(params[0]), String(params[1]))
          continue
        }
        // 数据行 UPSERT（SQLite）：INSERT OR REPLACE INTO `table` (...) VALUES (...)
        const upSqlite = trimmed.match(
          /^INSERT OR REPLACE INTO `?(\w+)`? \(([^)]+)\) VALUES \(([^)]+)\)/i,
        )
        // 数据行 UPSERT（MySQL）：INSERT INTO `table` (...) VALUES (...) ON DUPLICATE KEY UPDATE ...
        const upMysql = trimmed.match(
          /^INSERT INTO `?(\w+)`? \(([^)]+)\) VALUES \(([^)]+)\)/i,
        )
        const ins = upSqlite || upMysql
        if (ins) {
          const table = ins[1]
          const cols = ins[2].split(",").map((c) => c.trim().replace(/`/g, ""))
          const row: any = {}
          cols.forEach((c, i) => {
            row[c] = params[i]
          })
          // UPSERT 语义：按首列（主键）替换同键行
          const pkCol = cols[0]
          const rows = ensureTable(table)
          const idx = rows.findIndex(
            (r: any) => String(r[pkCol]) === String(row[pkCol]),
          )
          if (idx >= 0) rows[idx] = row
          else rows.push(row)
          continue
        }
        throw new Error(`mock-sql unsupported statement: ${sql}`)
      }
    },
    health: async () => ({ connected: true }),
  }
}

const SAMPLE_DB = {
  settings: [{ key: "site_title", value: "OpenList" }],
  storages: [{ id: 1, mount_path: "/x", driver: "local" }],
  users: [
    { id: 1, username: "admin", role: 2, permission: 0, disabled: false },
  ],
  shares: [],
  metas: [{ id: 1, path: "/a", read_users: [1, 2], read_users_sub: false }],
  plugins: [],
}

test("schema: columnar tables match Go backend structure", () => {
  // 往返表 6 张（sshkeys 不参与，避免清空 Go 的 x_ssh_public_keys）
  assert.equal(TABLE_NAMES.length, 6)
  // DDL 表 7 张（含 sshkeys，保持与 Go 共享库的结构一致）
  assert.equal(DDL_TABLE_NAMES.length, 7)
  assert.equal(TABLE_KEY.settings, "key")
  assert.equal(TABLE_KEY.users, "id")
  assert.equal(keyOf("settings", { key: "site_title" }), "site_title")
  assert.equal(keyOf("users", { id: 2 }), "2")

  // 列式表：每个字段独立成列，不再是「data JSON」宽表
  assert.ok(TABLES.users.columns.some((c) => c.name === "username"))
  assert.ok(TABLES.users.columns.some((c) => c.name === "base_path"))
  assert.ok(TABLES.storages.columns.some((c) => c.name === "mount_path"))
  assert.ok(TABLES.metas.columns.some((c) => c.name === "read_users"))
  assert.ok(TABLES.plugins.columns.some((c) => c.name === "script_content"))
  assert.ok(TABLES.sshkeys.columns.some((c) => c.name === "key_str"))
  // 不应再有宽表的 data 列
  assert.ok(!TABLES.users.columns.some((c) => c.name === "data"))
  // DDL 幂等生成（schema_info + 7 张业务表）
  assert.ok(D1_SCHEMA.length >= 8)
  assert.ok(MYSQL_SCHEMA.length >= 8)
})

test("schema: SQL table names align with Go GORM naming", () => {
  // 复数名映射（对齐 Go 的 GORM snake_case + 复数）
  assert.equal(TABLE_SQL_NAMES.settings, "setting_items")
  assert.equal(TABLE_SQL_NAMES.shares, "sharing_dbs")
  assert.equal(TABLE_SQL_NAMES.storages, "storages")
  assert.equal(TABLE_SQL_NAMES.users, "users")
  assert.equal(TABLE_SQL_NAMES.metas, "metas")

  // 表前缀固定 x_（对齐 Go 的默认值）
  assert.equal(getTablePrefix({}), "x_")
  assert.equal(getTablePrefix({ TABLE_PREFIX: "abc_" }), "x_")

  // 完整表名 = 前缀 + 复数名
  assert.equal(tableSqlName("settings", {}), "x_setting_items")
  assert.equal(tableSqlName("shares", {}), "x_sharing_dbs")
  assert.equal(tableSqlName("settings", { TABLE_PREFIX: "abc_" }), "x_setting_items")

  // DDL 里应包含带前缀的复数表名
  assert.ok(D1_SCHEMA.some((d) => d.includes("x_setting_items")))
  assert.ok(D1_SCHEMA.some((d) => d.includes("x_sharing_dbs")))
})

test("schema: column serialization roundtrip", () => {
  const boolCol = { name: "disabled", type: "bool" as const }
  assert.equal(serializeColumn(boolCol, true), 1)
  assert.equal(deserializeColumn(boolCol, 1), true)
  assert.equal(deserializeColumn(boolCol, 0), false)

  const numCol = { name: "id", type: "number" as const }
  assert.equal(deserializeColumn(numCol, "42"), 42)

  const jsonCol = { name: "read_users", type: "json" as const }
  assert.deepEqual(
    deserializeColumn(jsonCol, serializeColumn(jsonCol, [1, 2])),
    [1, 2],
  )

  const entity = { id: 1, username: "admin", read_users: [1, 2] }
  const { columns, values } = entityToRow("users", entity)
  assert.ok(columns.includes("username"))
  const row: any = {}
  columns.forEach((c, i) => (row[c] = values[i]))
  assert.equal(rowToEntity("users", row).username, "admin")
})

test("backend factory: readDriver/readFormat backward compat", () => {
  assert.equal(readDriver({}), "auto")
  assert.equal(readDriver({ DB_DRIVER: "d1" }), "d1")
  assert.equal(readDriver({ DB_DRIVER: "MYSQL" }), "mysql")
  assert.equal(readDriver({ DB_DRIVER: "cfkv" }), "cfkv")
  // DB_DRIVER=json → auto（旧整对象语义）
  assert.equal(readDriver({ DB_DRIVER: "json" }), "auto")

  // 默认格式 map
  assert.equal(readFormat({}), "map")
  assert.equal(readFormat({ DB_FORMAT: "sql" }), "sql")
  assert.equal(readFormat({ DB_FORMAT: "KEY" }), "key")
})

test("backend factory: auto detection falls back to memory", async () => {
  const b = await getStoreBackend({})
  assert.equal(b.name, "memory")
})

test("backend factory: postgres 别名归一化（pg / postgresql / pgsql）", () => {
  assert.equal(readDriver({ DB_DRIVER: "postgres" }), "postgres")
  // readEnv 会转小写，因此大小写混写同样命中
  assert.equal(readDriver({ DB_DRIVER: "PostgreSQL" }), "postgres")
  assert.equal(readDriver({ DB_DRIVER: "pg" }), "postgres")
  assert.equal(readDriver({ DB_DRIVER: "PGSQL" }), "postgres")
})

test("map format: roundtrip via mock KV driver", async () => {
  const driver = createMockKvDriver()
  assert.equal(await mapFormat.save(SAMPLE_DB, driver), true)
  assert.deepEqual(await mapFormat.load(driver), SAMPLE_DB)
})

test("key format: roundtrip via mock KV driver (per-table keys)", async () => {
  const driver = createMockKvDriver()
  assert.equal(await keyFormat.save(SAMPLE_DB, driver), true)
  assert.deepEqual(await keyFormat.load(driver), SAMPLE_DB)
})

test("key format: load/save issue one global list each (issue #125 quota)", async () => {
  // 回归防护：key 格式有 6 张表，旧实现 load/save 各逐表 list（6 次）。
  // Cloudflare 免费版 list 配额仅 1000 次/天，必须收敛为每次 1 次全局 list。
  const base = createMockKvDriver()
  let listCalls = 0
  const driver: Driver = {
    name: "mock-kv-counting",
    isAvailable: base.isAvailable,
    init: base.init,
    get: base.get,
    put: base.put,
    delete: base.delete,
    list: async (prefix: string) => {
      listCalls += 1
      return await base.list(prefix)
    },
    health: base.health,
  }

  assert.equal(await keyFormat.save(SAMPLE_DB, driver), true)
  assert.equal(listCalls, 1) // save：清空旧数据只 1 次全局 list

  const loaded = await keyFormat.load(driver)
  assert.deepEqual(loaded, SAMPLE_DB)
  assert.equal(listCalls, 2) // load：再 1 次全局 list（行为与逐表一致）
})

test("sql format: roundtrip via mock SQL driver (columnar)", async () => {
  const driver = createMockSqlDriver()
  assert.equal(await sqlFormat.save(SAMPLE_DB, driver), true)
  assert.deepEqual(await sqlFormat.load(driver), SAMPLE_DB)
})

test("sql format: MySQL dialect uses ON DUPLICATE KEY UPDATE (no INSERT OR REPLACE)", async () => {
  // 回归防护：MySQL 不支持 INSERT OR REPLACE，若方言分支失效，
  // mock 驱动会在收到该语句时抛错，从而让本测试失败。
  const driver = createMockSqlDriver("mysql")
  assert.equal(await sqlFormat.save(SAMPLE_DB, driver), true)
  assert.deepEqual(await sqlFormat.load(driver), SAMPLE_DB)
})

test("schema: PostgreSQL 方言用双引号 + BOOLEAN/BIGINT（不得出现反引号）", () => {
  assert.ok(POSTGRES_SCHEMA.length >= 8)
  const ddl = buildDdl("postgres").join("\n")

  assert.match(ddl, /CREATE TABLE IF NOT EXISTS "x_users"/)
  assert.match(ddl, /"id" BIGINT PRIMARY KEY/)
  // PG 有原生 BOOLEAN；TINYINT / INTEGER 的 0-1 风格不适用
  assert.match(ddl, /"disabled" BOOLEAN/)
  assert.match(ddl, /"username" TEXT/)
  // PG 不接受反引号标识符
  assert.doesNotMatch(ddl, /`/)

  // KV 表：PG 主键用 TEXT（无索引长度限制），值列 TEXT
  assert.match(KV_SCHEMA_POSTGRES.join("\n"), /"key" TEXT PRIMARY KEY/)
  assert.match(KV_SCHEMA_POSTGRES.join("\n"), /"value" TEXT NOT NULL/)
})

test("schema: PostgreSQL 布尔列写 true/false，其它方言仍是 0/1", () => {
  const pg = entityToRow("users", { id: 1, disabled: false }, "boolean")
  assert.equal(pg.values[pg.columns.indexOf("disabled")], false)

  const pgTrue = entityToRow("users", { id: 1, disabled: true }, "boolean")
  assert.equal(pgTrue.values[pgTrue.columns.indexOf("disabled")], true)

  // 默认（int）：MySQL / SQLite 既有落库形态不变
  const intRow = entityToRow("users", { id: 1, disabled: false })
  assert.equal(intRow.values[intRow.columns.indexOf("disabled")], 0)

  // 读回：PG 返回的布尔值同样能被识别
  assert.equal(deserializeColumn({ name: "disabled", type: "bool" }, true), true)
  assert.equal(deserializeColumn({ name: "disabled", type: "bool" }, false), false)

  // 与 Go 共享库时列可能是 timestamptz，node-postgres 返回 Date → 归一化为 ISO
  const d = new Date("2026-12-01T00:00:00.000Z")
  assert.equal(
    deserializeColumn({ name: "modified", type: "date" }, d),
    "2026-12-01T00:00:00.000Z",
  )
})

test("postgres driver: toPgSql 把反引号与 ? 翻译成 PG 语法", () => {
  assert.equal(
    toPgSql(
      "INSERT INTO `x_users` (`id`, `username`) VALUES (?, ?) " +
        "ON CONFLICT (`id`) DO UPDATE SET `username` = EXCLUDED.`username`",
    ),
    'INSERT INTO "x_users" ("id", "username") VALUES ($1, $2) ' +
      'ON CONFLICT ("id") DO UPDATE SET "username" = EXCLUDED."username"',
  )

  // 占位符编号按出现顺序递增
  assert.equal(
    toPgSql("DELETE FROM `x_metas` WHERE `id` NOT IN (?, ?, ?)"),
    'DELETE FROM "x_metas" WHERE "id" NOT IN ($1, $2, $3)',
  )

  // 单引号字面量内部的 ? 与反引号不得被改写
  assert.equal(
    toPgSql("SELECT '?' AS q, `a` FROM t WHERE `b` = ?"),
    `SELECT '?' AS q, "a" FROM t WHERE "b" = $1`,
  )

  // sqlFormat.load 的第一步
  assert.equal(
    toPgSql("SELECT v FROM schema_info WHERE k = ?"),
    "SELECT v FROM schema_info WHERE k = $1",
  )
})

test("sql format: PostgreSQL 方言生成 ON CONFLICT ... DO UPDATE SET（带 EXCLUDED）", async () => {
  const base = createMockSqlDriver("postgres")
  const seen: string[] = []
  const driver: Driver = {
    ...base,
    batch: async (statements) => {
      for (const s of statements) seen.push(s.sql)
      return base.batch!(statements)
    },
  }

  assert.equal(await sqlFormat.save(SAMPLE_DB, driver), true)
  assert.deepEqual(await sqlFormat.load(driver), SAMPLE_DB)

  const insert = seen.find((s) => /INSERT INTO `x_users`/.test(s))
  assert.ok(insert, "必须为 users 表生成 UPSERT 语句")
  assert.match(String(insert), /ON CONFLICT \(`id`\) DO UPDATE SET/)
  assert.match(String(insert), /`username` = EXCLUDED\.`username`/)
  // 主键不得出现在 UPDATE 子句里（写回自身无意义）
  assert.doesNotMatch(String(insert), /`id` = EXCLUDED\.`id`/)
  // 不能混用 MySQL 语法
  assert.doesNotMatch(String(insert), /ON DUPLICATE KEY|VALUES\(`/)

  // schema_info 的初始化标记也要走 PG 方言（冲突列是 k）
  const mark = seen.find((s) => /INSERT INTO `schema_info`/.test(s))
  assert.ok(mark)
  assert.match(
    String(mark),
    /ON CONFLICT \(`k`\) DO UPDATE SET `v` = EXCLUDED\.`v`/,
  )
})

test("sql format: 大表不使用超限的 NOT IN，改用差集分片删除（issue #180）", async () => {
  // 回归：默认配置有 114 条 settings，旧实现把它们塞进一条
  // `DELETE ... WHERE key NOT IN (?, ×114)`，撞上 D1 的
  // "Maximum bound parameters per query = 100"，导致
  // /api/public/init/setup 直接 500（too many SQL variables at offset 350）。
  // mock 驱动会在任何语句参数 >100 时抛错，因此旧实现必然失败。
  const driver = createMockSqlDriver()
  const settings = Array.from({ length: 150 }, (_, i) => ({
    key: `s${i}`,
    value: String(i),
  }))

  const big = { ...SAMPLE_DB, settings }
  assert.equal(await sqlFormat.save(big, driver), true)
  assert.deepEqual(await sqlFormat.load(driver), big)

  // 删掉 50 条后再次保存：被移除的行必须真的从表里消失（差集语义不变）
  const shrunk = { ...SAMPLE_DB, settings: settings.slice(0, 100) }
  assert.equal(await sqlFormat.save(shrunk, driver), true)
  assert.deepEqual(await sqlFormat.load(driver), shrunk)
})

test("d1 driver: 单条语句绑定参数 >100 时提前报错（而不是 SQLITE_ERROR）", async () => {
  // 回归辅助：D1 对超限只回 "too many SQL variables at offset N"，
  // 无法定位是哪条语句；驱动层应提前抛出可读错误。
  const db = {
    prepare(_sql: string) {
      const stmt: any = {
        bind() {
          return stmt
        },
        async run() {
          return { success: true }
        },
        async first() {
          return null
        },
        async all() {
          return { results: [] }
        },
      }
      return stmt
    },
    async batch() {
      return []
    },
  }

  // 2 个参数的语句是合法的，应正常提交
  await d1Driver.batch!(
    [{ sql: "DELETE FROM `x` WHERE `k` NOT IN (?, ?)", params: [1, 2] }],
    { DB: db },
  )

  await assert.rejects(
    () =>
      d1Driver.batch!(
        [
          {
            sql: `DELETE FROM \`x\` WHERE \`k\` NOT IN (${Array(101).fill("?").join(", ")})`,
            params: Array(101).fill(1),
          },
        ],
        { DB: db },
      ),
    /over the platform limit of 100 per query/,
  )
})

/**
 * 构造一个最小可用的 D1 绑定桩（只实现 kv 表相关的 prepare 语义）。
 *
 * 用于回归验证：密钥读写必须能走 d1 驱动，而不是只在 KV 绑定存在时才成功。
 */
function createMockD1Binding() {
  const store = new Map<string, string>()
  return {
    /** 暴露底层 Map，便于断言密钥确实落盘（而不是仅存在于内存缓存）。 */
    store,
    prepare(sql: string) {
      let params: any[] = []
      const stmt = {
        bind(...args: any[]) {
          params = args
          return stmt
        },
        async first() {
          if (/SELECT\s+value\s+FROM\s+kv\s+WHERE\s+key\s*=\s*\?/i.test(sql)) {
            return { value: store.get(String(params[0])) ?? null }
          }
          return null
        },
        async all() {
          if (/SELECT\s+key\s+FROM\s+kv\s+WHERE\s+key\s+LIKE\s*\?/i.test(sql)) {
            const prefix = String(params[0]).replace(/%$/, "")
            return {
              results: [...store.keys()]
                .filter((k) => k.startsWith(prefix))
                .map((k) => ({ key: k })),
            }
          }
          return { results: [] }
        },
        async run() {
          if (/INSERT\s+OR\s+REPLACE\s+INTO\s+kv\s*\(key,\s*value\)/i.test(sql)) {
            store.set(String(params[0]), String(params[1]))
          } else if (/DELETE\s+FROM\s+kv\s+WHERE\s+key\s*=\s*\?/i.test(sql)) {
            store.delete(String(params[0]))
          }
          return { success: true }
        },
      }
      return stmt
    },
    async batch(stmts: any[]) {
      for (const s of stmts) await s.run()
      return []
    },
  }
}

test("secret persistence: write/read works with explicit DB_DRIVER=d1", async () => {
  // 回归：此前 readPersistedSecret/writePersistedSecret 只走 getKvBinding，
  // 而 getKvBinding 不识别 D1，导致 DB_DRIVER=d1 时密钥既读不到也写不进，
  // 每次冷启动都会生成新的随机 JWT_SECRET，使多实例签发/验签密钥不一致，
  // 表现为下载与播放报 "sign verify failed"（401）。
  const d1 = createMockD1Binding()
  const env = { DB_DRIVER: "d1", DB_FORMAT: "key", DB: d1 }

  const written = await writePersistedSecret(
    env,
    "openlist_jwt_secret",
    "stable-secret-value-with-enough-length",
  )
  assert.equal(written, true)
  assert.equal(
    d1.store.get("openlist_jwt_secret"),
    "stable-secret-value-with-enough-length",
  )

  // 写进去必须能读回来（修复前该断言会失败）
  assert.equal(
    await readPersistedSecret(env, "openlist_jwt_secret"),
    "stable-secret-value-with-enough-length",
  )

  // 不存在的键返回 null，且不得抛错
  assert.equal(await readPersistedSecret(env, "missing-key"), null)
})

test("secret persistence: degrades gracefully when no backend is available", async () => {
  // 未配置任何存储时：读返回 null、写返回 false，不得抛错。
  const env = { DB_DRIVER: "kv" }
  assert.equal(await readPersistedSecret(env, "openlist_jwt_secret"), null)
  assert.equal(
    await writePersistedSecret(env, "openlist_jwt_secret", "x"),
    false,
  )
})

test("getKvBinding: 同一 env 只解析一次（含 mode=none），重复调用返回同一缓存对象", async () => {
  // 回归：此前只有「成功」的绑定会被缓存，`mode=none` 直接 return，于是每次
  // 调用都会重新探测 env.KV / globalThis.KV、重试 Blob SDK 初始化，并重新打印
  // 一次告警。登录失败计数、注销黑名单、审计日志读写都在这条路径上
  // （serverless 日志被同一行刷屏的来源之一）。
  const { getKvBinding } = await import("./json")
  const env: any = { DB_DRIVER: "auto" }

  const warns: string[] = []
  const origWarn = console.warn
  console.warn = (...args: any[]) => {
    warns.push(String(args[0]))
  }
  try {
    const first = await getKvBinding(env)
    const second = await getKvBinding(env)
    // 关键断言：同一 env 的第二次调用命中缓存（同一对象引用），
    // 因此既不重复探测，也不重复告警。
    assert.equal(second, first, "同一 env 应返回同一缓存对象")
  } finally {
    console.warn = origWarn
  }

  assert.ok(
    warns.filter((w) => w.includes("getKvBinding")).length <= 1,
    "「未探测到 KV 绑定」的告警每个进程最多打印一次",
  )
})
