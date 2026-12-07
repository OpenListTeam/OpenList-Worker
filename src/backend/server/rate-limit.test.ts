/**
 * 边缘限流的单元测试。
 *
 * 目的不是覆盖 Cache API 本身（运行时提供），而是锁住三件事：
 *   1. 规则匹配不会误伤正常业务路径；
 *   2. 计数在窗口内累加、超出阈值后拒绝；
 *   3. Cache API 不可用 / 抛错时一律放行（限流不能成为故障点）。
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  checkRateLimit,
  matchRule,
  clientIp,
  DEFAULT_RATE_LIMIT_RULES,
  type RateLimitRule,
} from "./rate-limit"

/** 最小 Context 桩。 */
function makeCtx(headers: Record<string, string> = {}) {
  return {
    req: {
      header: (name: string) => headers[name.toLowerCase()] ?? headers[name],
    },
  } as any
}

/** 内存 Cache API 桩：只实现 match / put。 */
function installMockCache(
  opts: { failPut?: boolean; failMatch?: boolean } = {},
) {
  const store = new Map<string, Response>()
  const mock = {
    async match(key: string) {
      if (opts.failMatch) throw new Error("boom")
      return store.get(String(key))
    },
    async put(key: string, res: Response) {
      if (opts.failPut) throw new Error("boom")
      store.set(String(key), res)
    },
  }
  ;(globalThis as any).caches = { default: mock }
  return { store, cleanup: () => delete (globalThis as any).caches }
}

test("规则匹配：登录类接口命中，业务接口不命中", () => {
  for (const p of ["/api/auth/login", "/api/auth/login/hash"]) {
    const r = matchRule(p, "POST")
    assert.ok(r, `${p} 应命中登录规则`)
    assert.equal(r!.limit, 10)
  }
  // GET /api/auth/login 不是登录提交，不应被登录阈值限制
  assert.equal(matchRule("/api/auth/login", "GET"), null)

  assert.ok(matchRule("/api/public/settings", "GET"))
  assert.ok(matchRule("/p/foo.ps1", "GET"))
  assert.ok(matchRule("/d/foo.ps1", "GET"))
  assert.ok(matchRule("/sd/abc/foo.ps1", "GET"))
})

test("规则匹配：文件与分享业务接口不被默认限流误伤", () => {
  for (const p of [
    "/api/fs/list",
    "/api/fs/get",
    "/api/fs/link",
    "/api/me",
    "/dav/",
    "/api/admin/storage/list",
    "/assets/index-abc.js",
    "/",
  ]) {
    assert.equal(matchRule(p, "POST"), null, `${p} 不应命中任何默认规则`)
  }
})

test("计数：窗口内累加到阈值后拒绝，且给出 Retry-After", async () => {
  const { cleanup } = installMockCache()
  try {
    const rule: RateLimitRule = {
      name: "unit-test",
      match: () => true,
      limit: 3,
      windowSec: 60,
    }
    const ctx = makeCtx({ "cf-connecting-ip": "203.0.113.9" })

    for (let i = 0; i < 3; i++) {
      const r = await checkRateLimit(ctx, rule)
      assert.equal(r.ok, true, `第 ${i + 1} 次应放行`)
    }
    const blocked = await checkRateLimit(ctx, rule)
    assert.equal(blocked.ok, false, "第 4 次应被拒绝")
    assert.equal(blocked.retryAfter, 60)
    assert.equal(blocked.rule, "unit-test")
  } finally {
    cleanup()
  }
})

test("计数：不同 IP 互不影响", async () => {
  const { cleanup } = installMockCache()
  try {
    const rule: RateLimitRule = {
      name: "ip-isolation",
      match: () => true,
      limit: 1,
      windowSec: 60,
    }
    const a = makeCtx({ "cf-connecting-ip": "198.51.100.1" })
    const b = makeCtx({ "cf-connecting-ip": "198.51.100.2" })

    assert.equal((await checkRateLimit(a, rule)).ok, true)
    assert.equal((await checkRateLimit(a, rule)).ok, false)
    assert.equal(
      (await checkRateLimit(b, rule)).ok,
      true,
      "另一个 IP 应独立计数",
    )
  } finally {
    cleanup()
  }
})

test("降级：无 caches 时一律放行", async () => {
  delete (globalThis as any).caches
  const r = await checkRateLimit(makeCtx({ "cf-connecting-ip": "1.1.1.1" }), {
    name: "no-cache",
    match: () => true,
    limit: 0,
    windowSec: 60,
  })
  assert.equal(r.ok, true)
})

test("降级：Cache API 抛错时放行，不把限流变成故障点", async () => {
  const { cleanup } = installMockCache({ failPut: true })
  try {
    const r = await checkRateLimit(makeCtx({ "cf-connecting-ip": "1.1.1.1" }), {
      name: "boom",
      match: () => true,
      limit: 1,
      windowSec: 60,
    })
    assert.equal(r.ok, true)
  } finally {
    cleanup()
  }
})

test("客户端 IP：优先 cf-connecting-ip，回退 XFF 首段", () => {
  assert.equal(clientIp(makeCtx({ "cf-connecting-ip": "9.9.9.9" })), "9.9.9.9")
  assert.equal(
    clientIp(makeCtx({ "x-forwarded-for": "8.8.8.8, 10.0.0.1" })),
    "8.8.8.8",
  )
  assert.equal(clientIp(makeCtx({})), "unknown")
})

test("默认规则表结构合法", () => {
  assert.ok(DEFAULT_RATE_LIMIT_RULES.length > 0)
  for (const r of DEFAULT_RATE_LIMIT_RULES) {
    assert.ok(r.name && r.limit > 0 && r.windowSec > 0)
    assert.equal(typeof r.match, "function")
  }
})
