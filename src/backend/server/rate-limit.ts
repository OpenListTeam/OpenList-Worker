/**
 * 边缘限流（Cloudflare Cache API 实现）。
 *
 * 为什么需要：本项目所有依赖配置的 API 都会读一次完整 config（D1/KV）。
 * 公开端点（/api/public/*、/api/auth/login）没有任何限流，脚本刷 10 万次
 * 就能把当天的 Worker 请求配额与 D1 读配额打满，全站直接不可用。
 *
 * 为什么用 Cache API 而不是 KV / D1 做计数器：
 *   - KV 免费额度只有 1000 次写/天，做计数器一上午就烧完，反而更糟；
 *   - D1 写 10 万行/天，且每次计数都是一次往返，与目的（省配额）冲突；
 *   - Cache API 读写走当前边缘节点的缓存层，**不消耗 D1/KV 配额**，也不产生
 *     额外的 Worker subrequest。代价是计数只在同一 colo 内共享——对防刷足够
 *     （脚本通常命中同一入口节点），且永远不会因为限流本身把配额烧掉。
 *
 * 语义：固定窗口计数（window 秒一个桶）。窗口切换时换 key，旧 key 靠
 * Cache-Control 自然过期，不需要清理逻辑。
 *
 * 降级：运行时没有 caches（EdgeOne / Node / 本地）时直接放行 —— 宁可少一层
 * 防护，也不能让限流把正常请求拦死。
 */

import type { Context } from "hono"

export interface RateLimitRule {
  /** 规则名，进 key，避免不同规则互相污染计数 */
  name: string
  /** 命中条件 */
  match: (pathname: string, method: string) => boolean
  /** 窗口内允许的次数 */
  limit: number
  /** 窗口长度（秒），同时作为缓存 TTL */
  windowSec: number
}

/**
 * 默认规则。
 *
 * 阈值取「正常用户绝不会碰到、脚本很快撞上」的量级：
 *   - 登录类：10 次/分钟。正常人手输密码不会超过几次，爆破必被拦。
 *   - 公开只读：300 次/分钟。前端首屏会打十几个 public 接口，留足余量；
 *     单 IP 每分钟 300 已经远超任何正常浏览行为。
 *
 * 刻意**不**对 /api/fs/* 等登录后接口设默认限流：正常 WebDAV / 播放器
 * 会产生大量并发 Range 请求，误伤代价远大于收益。
 */
export const DEFAULT_RATE_LIMIT_RULES: RateLimitRule[] = [
  {
    name: "auth-login",
    match: (p, m) =>
      m === "POST" &&
      (p === "/api/auth/login" ||
        p === "/api/auth/login/hash" ||
        p === "/api/auth/login/ldap"),
    limit: 10,
    windowSec: 60,
  },
  {
    name: "auth-2fa",
    match: (p, m) => m === "POST" && p.startsWith("/api/auth/2fa/"),
    limit: 10,
    windowSec: 60,
  },
  {
    name: "public-api",
    match: (p) => p.startsWith("/api/public/"),
    limit: 300,
    windowSec: 60,
  },
  {
    // 公开下载端点：/d、/sd、/p 没有 Auth 中间件，sign_all 关闭时匿名即可访问
    // （与 Go 行为一致）。路径一旦泄露就能被脚本刷，同时消耗网盘侧流量与
    // Worker 请求配额。阈值取 600/分钟（10/秒）：视频播放的 Range 请求、
    // 批量下载都在其内，纯脚本刷则必然撞上。
    name: "raw-download",
    match: (p) =>
      p.startsWith("/p/") || p.startsWith("/d/") || p.startsWith("/sd/"),
    limit: 600,
    windowSec: 60,
  },
]

export interface RateLimitResult {
  ok: boolean
  /** 被限流时建议的 Retry-After 秒数 */
  retryAfter: number
  /** 命中时给出规则名，便于日志定位 */
  rule?: string
}

/** 取客户端 IP。Cloudflare 注入 cf-connecting-ip；其他平台回退 XFF 首段。 */
export function clientIp(c: Context): string {
  const h = c.req.header.bind(c.req)
  const cf = h("cf-connecting-ip")
  if (cf) return cf.trim()
  const xff = h("x-forwarded-for")
  if (xff) return (xff.split(",")[0] || "").trim() || "unknown"
  return "unknown"
}

/**
 * 检查并累加计数。
 *
 * 返回值不影响业务本身：调用方拿 ok=false 时回 429 + Retry-After 即可。
 */
export async function checkRateLimit(
  c: Context,
  rule: RateLimitRule,
): Promise<RateLimitResult> {
  const cache: any = (globalThis as any).caches?.default
  if (!cache || typeof cache.match !== "function") {
    return { ok: true, retryAfter: 0 }
  }

  const ip = clientIp(c)
  const bucket = Math.floor(Date.now() / (rule.windowSec * 1000))
  // 用固定内部域名做 key：Cache API 只接受 http(s) URL。
  // ip / 规则名都可能含特殊字符，必须编码后进 path。
  const key =
    `https://openlist-ratelimit.internal/${rule.name}/` +
    `${encodeURIComponent(ip)}/${bucket}`

  try {
    const hit = await cache.match(key)
    let count = 0
    if (hit) {
      const text = await hit.text()
      count = Number.parseInt(text, 10)
      if (!Number.isFinite(count) || count < 0) count = 0
    }
    if (count >= rule.limit) {
      return { ok: false, retryAfter: rule.windowSec, rule: rule.name }
    }
    // 覆盖写回计数。TTL 用窗口长度，过期后自动消失。
    await cache.put(
      key,
      new Response(String(count + 1), {
        headers: {
          "Content-Type": "text/plain",
          "Cache-Control": `public, max-age=${rule.windowSec}`,
        },
      }),
    )
    return { ok: true, retryAfter: 0, rule: rule.name }
  } catch {
    // Cache API 异常（额度、序列化、平台差异）一律放行：
    // 限流是加固手段，不能成为新的故障点。
    return { ok: true, retryAfter: 0 }
  }
}

/** 依次匹配规则；未命中返回 null。 */
export function matchRule(
  pathname: string,
  method: string,
  rules: RateLimitRule[] = DEFAULT_RATE_LIMIT_RULES,
): RateLimitRule | null {
  for (const r of rules) {
    try {
      if (r.match(pathname, method.toUpperCase())) return r
    } catch {
      // 单条规则写错不应影响其他规则
    }
  }
  return null
}
