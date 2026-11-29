import test from "node:test"
import assert from "node:assert/strict"
import {
  normalizeDeviceID,
  normalizePhoneE164,
  unixOrNow,
  GuangYaPanClient,
} from "./util"
import { GuangYaPanDriver, normalizeGuangYaPanAddition } from "./driver"

test("normalizePhoneE164 formats CN mobile numbers", () => {
  assert.equal(normalizePhoneE164("13800138000"), "+86 13800138000")
  assert.equal(normalizePhoneE164("+86 13800138000"), "+86 13800138000")
  assert.equal(normalizePhoneE164(""), "")
})

test("normalizeDeviceID validates 32-hex", () => {
  const hex = "0123456789abcdef0123456789abcdef"
  assert.equal(normalizeDeviceID(hex.toUpperCase()), hex)
  assert.equal(normalizeDeviceID("bad"), "")
  assert.equal(normalizeDeviceID(""), "")
})

test("unixOrNow converts epoch seconds", () => {
  const iso = unixOrNow(1700000000)
  assert.match(iso, /^\d{4}-\d{2}-\d{2}T/)
})

test("GuangYaPanClient.md5 matches RFC 1321 vector", () => {
  const digest = GuangYaPanClient.md5(new TextEncoder().encode("abc"))
  assert.equal(digest, "900150983cd24fb0d6963f7d28e17f72")
})

test("normalizeGuangYaPanAddition generates device_id fallback", () => {
  const a = normalizeGuangYaPanAddition({ client_id: "cid" })
  assert.equal(a.client_id, "cid")
  assert.match(a.device_id, /^[0-9a-f]{32}$/)
  assert.ok(a.device_sign.startsWith("wdi10."))
})

test("GuangYaPanDriver instantiation", () => {
  const driver = new GuangYaPanDriver({
    client_id: "cid",
    access_token: "at",
  })
  assert.ok(driver)
})

/** 用假 fetch 跑 init 的辅助：routes 为 `${method} ${path}` -> 响应体 */
async function withMockFetch(
  routes: Record<string, { status?: number; body: any }>,
  fn: () => Promise<void>,
) {
  const calls: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url))
    const key = `${init?.method || "GET"} ${u.pathname}`
    calls.push(key)
    const r = routes[key]
    if (!r) throw new Error(`unexpected fetch: ${key}`)
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 })
  }) as any
  try {
    await fn()
  } finally {
    globalThis.fetch = orig
  }
  return calls
}

test("init: phone+send_code 发短信并暂存 verification_id，不视为失败", async () => {
  const persisted: Record<string, any>[] = []
  const driver = new GuangYaPanDriver(
    {
      client_id: "cid",
      device_id: "0123456789abcdef0123456789abcdef",
      phone_number: "13800138000",
      send_code: true,
    },
    async (changes) => {
      persisted.push(changes)
    },
  )
  await withMockFetch(
    {
      "POST /v1/shield/captcha/init": { body: { captcha_token: "ct1" } },
      "POST /v1/auth/verification": { body: { verification_id: "vid1" } },
    },
    async () => {
      await driver.init()
    },
  )
  // 发送成功后自动复位 send_code，并回写 verification_id
  const last = persisted[persisted.length - 1]
  assert.equal(last.verification_id, "vid1")
  assert.equal(last.send_code, false)
})

test("init: phone+verify_code 完成登录并清空一次性字段", async () => {
  const persisted: Record<string, any>[] = []
  const driver = new GuangYaPanDriver(
    {
      client_id: "cid",
      device_id: "0123456789abcdef0123456789abcdef",
      phone_number: "+86 13800138000",
      verify_code: "123456",
      verification_id: "vid1",
    },
    async (changes) => {
      persisted.push(changes)
    },
  )
  await withMockFetch(
    {
      "POST /v1/auth/verification/verify": {
        body: { verification_token: "vt1" },
      },
      "POST /v1/auth/signin": {
        body: { access_token: "at1", refresh_token: "rt1" },
      },
      "GET /v1/user/me": { body: { sub: "u1" } },
    },
    async () => {
      await driver.init()
    },
  )
  const last = persisted[persisted.length - 1]
  assert.equal(last.access_token, "at1")
  assert.equal(last.refresh_token, "rt1")
  assert.equal(last.verify_code, "")
  assert.equal(last.verification_id, "")
})

test("init: captcha 失效时自动刷新并重试发短信", async () => {
  const driver = new GuangYaPanDriver({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    phone_number: "13800138000",
    send_code: true,
    captcha_token: "old-ct",
  })
  let captchaInits = 0
  let verificationCalls = 0
  const orig = globalThis.fetch
  globalThis.fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url))
    const key = `${init?.method || "GET"} ${u.pathname}`
    if (key === "POST /v1/shield/captcha/init") {
      captchaInits++
      return new Response(JSON.stringify({ captcha_token: "new-ct" }))
    }
    if (key === "POST /v1/auth/verification") {
      // 第一次模拟 captcha 失效，刷新后第二次成功
      verificationCalls++
      if (verificationCalls === 1) {
        return new Response(
          JSON.stringify({
            error: "captcha_invalid",
            error_description: "captcha_token expired",
          }),
          { status: 400 },
        )
      }
      return new Response(JSON.stringify({ verification_id: "vid2" }))
    }
    throw new Error(`unexpected fetch: ${key}`)
  }) as any
  try {
    await driver.init()
  } finally {
    globalThis.fetch = orig
  }
  // ensureCaptchaToken(false) 因已有旧 token 而跳过；发码失败后 force 刷新一次
  assert.equal(captchaInits, 1)
})

test("init: 无任何凭据时抛出可读错误", async () => {
  const driver = new GuangYaPanDriver({ client_id: "cid" })
  await assert.rejects(() => driver.init(), /login failed/)
})

test("init: 缺 client_id 直接失败", async () => {
  const driver = new GuangYaPanDriver({ access_token: "at" })
  await assert.rejects(() => driver.init(), /client_id is required/)
})

test("init: verify_code 错误时抛 verify code failed 且不触发 signin", async () => {
  const driver = new GuangYaPanDriver({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    phone_number: "13800138000",
    verify_code: "000000",
    verification_id: "vid1",
  })
  await withMockFetch(
    {
      "POST /v1/auth/verification/verify": {
        status: 400,
        body: {
          error: "verification_code_mismatch",
          error_description: "短信验证码不正确或已过期",
        },
      },
    },
    async () => {
      // signin 路由未注册：若错误路径继续调用 signin，withMockFetch 会抛
      // unexpected fetch，断言会先于此失败
      await assert.rejects(() => driver.init(), /verify code failed/)
    },
  )
})

test("init: 过期 verification_id 同样不触发 signin", async () => {
  const driver = new GuangYaPanDriver({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    phone_number: "13800138000",
    verify_code: "123456",
    verification_id: "vid-expired",
  })
  await withMockFetch(
    {
      "POST /v1/auth/verification/verify": {
        status: 400,
        body: {
          error: "verification_id_expired",
          error_description: "verification_id 已过期，请重新发送验证码",
        },
      },
    },
    async () => {
      await assert.rejects(() => driver.init(), /verify code failed/)
    },
  )
})

test("init: captcha 持续失效达到重试上限后报错，重试次数封顶", async () => {
  const driver = new GuangYaPanDriver({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    phone_number: "13800138000",
    send_code: true,
  })
  let captchaInits = 0
  let verificationCalls = 0
  const orig = globalThis.fetch
  globalThis.fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url))
    const key = `${init?.method || "GET"} ${u.pathname}`
    if (key === "POST /v1/shield/captcha/init") {
      captchaInits++
      return new Response(
        JSON.stringify({ captcha_token: "ct-" + captchaInits }),
      )
    }
    if (key === "POST /v1/auth/verification") {
      // 一直返回 captcha 失效
      verificationCalls++
      return new Response(
        JSON.stringify({
          error: "captcha_invalid",
          error_description: "captcha_token expired",
        }),
        { status: 400 },
      )
    }
    throw new Error(`unexpected fetch: ${key}`)
  }) as any
  try {
    // 初次发码 + 2 次刷新重试共 3 次；之后停止，绝不无限循环
    await assert.rejects(
      () => driver.init(),
      /after 2 captcha refreshes/,
    )
  } finally {
    globalThis.fetch = orig
  }
  assert.equal(captchaInits, 3)
  assert.equal(verificationCalls, 3)
})

// ===== #214 修复：下载直链端点迁移（新 /userres/v1 优先，旧网关兜底）+ 可观测性 =====

const FILE_LIST_ROUTE_BODY = {
  code: 0,
  msg: "success",
  data: {
    total: 1,
    list: [
      {
        fileId: "f1",
        parentId: "",
        fileName: "a.txt",
        fileSize: 3,
        resType: 1,
        ctime: 1700000000,
        utime: 1700000000,
      },
    ],
  },
}

const NEW_DL = "/userres/v1/get_res_download_url"
const OLD_DL = "/nd.bizuserres.s/v1/get_res_download_url"

test("getDownloadURL: 新端点成功时不回退旧端点", async () => {
  const client = new GuangYaPanClient({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    access_token: "at",
  })
  const calls: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = (async (url: any) => {
    const u = new URL(String(url))
    calls.push(u.pathname)
    if (u.pathname === NEW_DL) {
      return new Response(
        JSON.stringify({ msg: "success", data: { signedURL: "https://cdn/new" } }),
      )
    }
    throw new Error(`unexpected fetch: ${u.pathname}`)
  }) as any
  try {
    const url = await client.getDownloadURL("f1")
    assert.equal(url, "https://cdn/new")
  } finally {
    globalThis.fetch = orig
  }
  assert.deepEqual(calls, [NEW_DL])
})

test("getDownloadURL: 新端点不可用(404)时立即回退旧端点成功", async () => {
  const client = new GuangYaPanClient({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    access_token: "at",
  })
  const calls: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = (async (url: any) => {
    const u = new URL(String(url))
    calls.push(u.pathname)
    if (u.pathname === NEW_DL) {
      // 404 非瞬时错误：postAPI 不重试，getDownloadURL 立即换端点
      return new Response(JSON.stringify({ detail: "Not Found" }), {
        status: 404,
      })
    }
    if (u.pathname === OLD_DL) {
      return new Response(
        JSON.stringify({ msg: "success", data: { signedURL: "https://cdn/old" } }),
      )
    }
    throw new Error(`unexpected fetch: ${u.pathname}`)
  }) as any
  try {
    const url = await client.getDownloadURL("f1")
    assert.equal(url, "https://cdn/old")
  } finally {
    globalThis.fetch = orig
  }
  assert.deepEqual(calls, [NEW_DL, OLD_DL])
})

test("getDownloadURL: 408 瞬时错误在单端点内退避重试后成功", async () => {
  const client = new GuangYaPanClient({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    access_token: "at",
  })
  let calls = 0
  const orig = globalThis.fetch
  globalThis.fetch = (async (url: any) => {
    const u = new URL(String(url))
    if (u.pathname === NEW_DL) {
      calls++
      if (calls <= 2) {
        // 光鸭网关 408：{"detail":"请求超时，请稍后重试"}
        return new Response(JSON.stringify({ detail: "请求超时，请稍后重试" }), {
          status: 408,
        })
      }
      return new Response(
        JSON.stringify({ msg: "success", data: { signedURL: "https://cdn/x" } }),
      )
    }
    throw new Error(`unexpected fetch: ${u.pathname}`)
  }) as any
  try {
    const url = await client.getDownloadURL("f1")
    assert.equal(url, "https://cdn/x")
  } finally {
    globalThis.fetch = orig
  }
  assert.equal(calls, 3)
})

test("getDownloadURL: 非 2xx 错误信息附带响应体，便于定位", async () => {
  const client = new GuangYaPanClient({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    access_token: "at",
  })
  const orig = globalThis.fetch
  globalThis.fetch = (async (url: any) => {
    const u = new URL(String(url))
    if (u.pathname === NEW_DL) {
      return new Response(JSON.stringify({ msg: "quota exceeded" }), {
        status: 400,
      })
    }
    if (u.pathname === OLD_DL) {
      return new Response(JSON.stringify({ msg: "quota exceeded" }), {
        status: 400,
      })
    }
    throw new Error(`unexpected fetch: ${u.pathname}`)
  }) as any
  try {
    await assert.rejects(
      () => client.getDownloadURL("f1"),
      /request failed: status=400 body=.*quota exceeded/,
    )
  } finally {
    globalThis.fetch = orig
  }
})

test("getDownloadURL: HTTP 200 业务层失败换端点后仍失败则抛出 msg", async () => {
  const client = new GuangYaPanClient({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    access_token: "at",
  })
  const calls: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = (async (url: any) => {
    const u = new URL(String(url))
    calls.push(u.pathname)
    if (u.pathname === NEW_DL || u.pathname === OLD_DL) {
      return new Response(JSON.stringify({ msg: "文件不存在", data: null }))
    }
    throw new Error(`unexpected fetch: ${u.pathname}`)
  }) as any
  try {
    await assert.rejects(
      () => client.getDownloadURL("f1"),
      /get download url failed.*msg=文件不存在/,
    )
  } finally {
    globalThis.fetch = orig
  }
  // 业务失败不重试：每个端点恰好一次
  assert.deepEqual(calls, [NEW_DL, OLD_DL])
})

test("getDownloadURL: msg 成功但链接缺失时重试后拿到直链", async () => {
  const client = new GuangYaPanClient({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    access_token: "at",
  })
  let calls = 0
  const orig = globalThis.fetch
  globalThis.fetch = (async (url: any) => {
    const u = new URL(String(url))
    if (u.pathname === NEW_DL) {
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({ msg: "success", data: {} }))
      }
      return new Response(
        JSON.stringify({ msg: "success", data: { signedURL: "https://cdn/late" } }),
      )
    }
    throw new Error(`unexpected fetch: ${u.pathname}`)
  }) as any
  try {
    const url = await client.getDownloadURL("f1")
    assert.equal(url, "https://cdn/late")
  } finally {
    globalThis.fetch = orig
  }
  assert.equal(calls, 2)
})

test("getDownloadURL: 所有端点持续无链接时抛出带上下文的错误", async () => {
  const client = new GuangYaPanClient({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    access_token: "at",
  })
  const orig = globalThis.fetch
  globalThis.fetch = (async (url: any) => {
    const u = new URL(String(url))
    if (u.pathname === NEW_DL || u.pathname === OLD_DL) {
      return new Response(JSON.stringify({ msg: "success", data: {} }))
    }
    throw new Error(`unexpected fetch: ${u.pathname}`)
  }) as any
  try {
    await assert.rejects(
      () => client.getDownloadURL("f1"),
      /get download url failed.*msg=success/,
    )
  } finally {
    globalThis.fetch = orig
  }
})

test("driver.get: 直链解析失败时返回 raw_url_error 而不是空链接", async () => {
  const driver = new GuangYaPanDriver({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    access_token: "at",
  })
  await withMockFetch(
    {
      "POST /userres/v1/file/get_file_list": { body: FILE_LIST_ROUTE_BODY },
      [`POST ${NEW_DL}`]: { body: { msg: "文件不存在", data: null } },
      [`POST ${OLD_DL}`]: { body: { msg: "文件不存在", data: null } },
    },
    async () => {
      const item = await driver.get("/x", "/a.txt")
      assert.equal(item.raw_url || "", "")
      assert.match(item.raw_url_error || "", /get download url failed.*msg=文件不存在/)
      assert.match(item.raw_url_error || "", /\[GuangYaPan\]/)
    },
  )
})

test("driver.get: 正常场景返回 raw_url 且无 raw_url_error", async () => {
  const driver = new GuangYaPanDriver({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    access_token: "at",
  })
  await withMockFetch(
    {
      "POST /userres/v1/file/get_file_list": { body: FILE_LIST_ROUTE_BODY },
      [`POST ${NEW_DL}`]: {
        body: { msg: "success", data: { signedURL: "https://cdn/ok" } },
      },
    },
    async () => {
      const item = await driver.get("/x", "/a.txt")
      assert.equal(item.raw_url, "https://cdn/ok")
      assert.equal(item.raw_url_error || "", "")
    },
  )
})

test("driver.get: 新端点被网关下线(408)时回退旧端点拿到直链", async () => {
  const driver = new GuangYaPanDriver({
    client_id: "cid",
    device_id: "0123456789abcdef0123456789abcdef",
    access_token: "at",
  })
  await withMockFetch(
    {
      "POST /userres/v1/file/get_file_list": { body: FILE_LIST_ROUTE_BODY },
      [`POST ${NEW_DL}`]: {
        status: 408,
        body: { detail: "请求超时，请稍后重试" },
      },
      [`POST ${OLD_DL}`]: {
        body: { msg: "success", data: { signedURL: "https://cdn/fallback" } },
      },
    },
    async () => {
      const item = await driver.get("/x", "/a.txt")
      assert.equal(item.raw_url, "https://cdn/fallback")
      assert.equal(item.raw_url_error || "", "")
    },
  )
})
