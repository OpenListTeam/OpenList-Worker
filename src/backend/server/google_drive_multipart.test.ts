import assert from "node:assert/strict"
import { test } from "node:test"
import { Hono } from "hono"
import { saveDb } from "../internal/model/db"
import { getGoogleDriveUpload } from "../internal/upload/google-drive"
import { setupRouter } from "./router"

test("Google Drive multipart upload persists progress and resumes partial chunks", async (t) => {
  const sqlite = await import("node:sqlite").catch(() => null)
  if (!sqlite) return t.skip("This integration test uses Node's SQLite")
  const db = new sqlite.DatabaseSync(":memory:")
  t.after(() => db.close())
  const binding = () => ({
    prepare(sql: string) {
      const statement = db.prepare(sql)
      function bind(...params: Array<string | number | null>) {
        return {
          run: async () => statement.run(...params),
          all: async () => ({ results: statement.all(...params) }),
          first: async () => statement.get(...params),
        }
      }
      return { ...bind(), bind }
    },
  })
  let env = {
    DB: binding(),
    DB_DRIVER: "d1",
    DB_FORMAT: "map",
    DB_CIPHER: "aes-256-gcm",
    JWT_SECRET: "test-only-google-drive-multipart-encryption",
    MAX_UPPART: "1048576",
  }
  const token = "DRIVE_MULTIPART_TEST"
  await saveDb(
    {
      settings: [{ key: "token", value: token }],
      users: [
        {
          id: 1,
          username: "admin",
          password: "unused",
          role: 2,
          permission: 0,
          base_path: "/",
          disabled: false,
        },
      ],
      storages: [
        {
          id: 1,
          mount_path: "/drive",
          driver: "Google Drive",
          disabled: false,
          addition: JSON.stringify({
            refresh_token: "test",
            use_online_api: false,
          }),
        },
        {
          id: 2,
          mount_path: "/weiyun",
          driver: "WeiYun",
          disabled: false,
          addition: "{}",
        },
        {
          id: 3,
          mount_path: "/123pan",
          driver: "123Pan",
          disabled: false,
          addition: "{}",
        },
      ],
      shares: [],
    },
    env,
  )

  const chunkSize = 1024 * 1024
  const size = chunkSize + 3
  const sessionUrl =
    "https://www.googleapis.com/upload/drive/v3/files?upload_id=test-session"
  let starts = 0
  let googleOffset = 0
  let googleSize = size
  const ranges: string[] = []
  const destinations: Array<{ parent: string; mimeType: string | null }> = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "test", expires_in: 3600 })
    }
    const headers = new Headers(init.headers)
    if (init.method === "POST") {
      assert.match(url, /uploadType=resumable/)
      const { parents } = JSON.parse(String(init.body))
      destinations.push({
        parent: parents[0],
        mimeType: headers.get("X-Upload-Content-Type"),
      })
      googleSize = Number(headers.get("X-Upload-Content-Length"))
      googleOffset = 0
      starts++
      return new Response(null, { headers: { Location: sessionUrl } })
    }
    assert.equal(url, sessionUrl)
    assert.equal(init.redirect, "manual")
    const range = headers.get("Content-Range")!
    if (range !== `bytes */${googleSize}`) {
      ranges.push(range)
      const [_, offset, end] = /^bytes (\d+)-(\d+)\//.exec(range)!
      assert.equal(Number(offset), googleOffset)
      assert.equal(
        (init.body as Uint8Array).length,
        Number(end) + 1 - Number(offset),
      )
      if (googleOffset === 0) googleOffset = chunkSize / 2
      else {
        googleOffset = Number(end) + 1
        if (googleOffset === size)
          throw new TypeError("response lost after commit")
      }
    }
    if (googleOffset === googleSize) return new Response(null, { status: 200 })
    return new Response(null, {
      status: 308,
      headers: googleOffset ? { Range: `bytes=0-${googleOffset - 1}` } : {},
    })
  })

  const api = new Hono()
  setupRouter(api)
  const app = new Hono()
  app.route("/api", api)
  const settings = await app.request("/api/public/settings", {}, env)
  assert.equal((await settings.json()).data.multipart_enabled, "true")

  async function request(
    route: string,
    method: string,
    headers: Record<string, string> = {},
    body?: BodyInit,
  ) {
    const res = await app.request(
      `/api/fs/multipart/${route}`,
      {
        method,
        headers: { Authorization: token, ...headers },
        body,
      },
      env,
    )
    return res.json()
  }
  const init = (file = "/drive/file.json", bytes = size) =>
    request("init", "POST", {
      "Content-Type": file.endsWith(".json")
        ? "application/json"
        : "application/octet-stream",
      "File-Path": encodeURIComponent(file),
      "Last-Modified": "12345",
      "X-File-Size": String(bytes),
      "X-Chunk-Size": String(2 * chunkSize),
    })
  for (const file of ["/weiyun/file.bin", "/123pan/file.bin"]) {
    assert.deepEqual(await init(file), {
      code: 200,
      message: "success",
      data: null,
    })
  }
  assert.equal(starts, 0)

  const first = await init()
  assert.equal(first.code, 200, JSON.stringify(first))
  const id = first.data.upload_id
  assert.equal(destinations[0].mimeType, "application/json")
  assert.equal(first.data.chunk_size, chunkSize)
  assert.equal(first.data.max_concurrency, 1)
  assert.ok(!JSON.stringify(first).includes(sessionUrl))
  assert.equal(await getGoogleDriveUpload(env, id, 42), undefined)
  assert.match((await getGoogleDriveUpload(env, id, 0))!.url, /^enc:v2:/)
  const uploadHeaders = {
    "X-Upload-Id": id,
    "Content-Type": "application/json",
  }
  const chunk = (index: number, length: number) =>
    request(
      "chunk",
      "PUT",
      {
        ...uploadHeaders,
        "X-Chunk-Index": String(index),
      },
      new Uint8Array(length),
    )
  assert.equal((await chunk(1, 3)).code, 409)
  assert.equal(ranges.length, 0)
  assert.equal((await chunk(0, chunkSize - 1)).code, 400)
  assert.equal((await chunk(0, chunkSize)).code, 409)

  // A fresh binding reads the saved ciphertext even if encryption was disabled.
  env = { ...env, DB: binding(), DB_CIPHER: "none" }
  const resumed = await init()
  assert.equal(resumed.data.resumed, true)
  assert.equal(resumed.data.upload_id, id)
  assert.equal(starts, 1)
  assert.equal((await chunk(0, chunkSize)).data.frontier, 1)
  assert.match((await getGoogleDriveUpload(env, id, 0))!.url, /^enc:v2:/)
  assert.equal((await chunk(0, chunkSize)).data.frontier, 1)
  assert.equal((await request("complete", "POST", uploadHeaders)).code, 409)
  assert.equal((await chunk(1, 3)).code, 409)
  assert.equal((await chunk(1, 3)).data.state, "completed")
  assert.equal(
    (await request("complete", "POST", uploadHeaders)).data.received_bytes,
    size,
  )
  assert.deepEqual(ranges, [
    `bytes 0-${chunkSize - 1}/${size}`,
    `bytes ${chunkSize / 2}-${chunkSize - 1}/${size}`,
    `bytes ${chunkSize}-${size - 1}/${size}`,
  ])

  // Starting the same file again creates a new upload, while clients with
  // the previous ID can still retry their final chunk or completion request.
  const uploads = await Promise.all([init(), init()])
  assert.deepEqual(
    uploads.map((response) => response.code),
    [200, 200],
  )
  const [next, duplicate] = uploads.map((response) => response.data)
  assert.notEqual(next.upload_id, id)
  assert.equal(next.upload_id, duplicate.upload_id)
  assert.equal(next.state, "receiving")
  assert.equal(next.received_bytes, 0)
  assert.notEqual(next.resumed, duplicate.resumed)
  assert.equal((await chunk(1, 3)).data.state, "completed")
  assert.equal(
    (await request("complete", "POST", uploadHeaders)).data.state,
    "completed",
  )

  const largeSize = 3 * 1024 ** 3
  const large = await init("/drive/large.bin", largeSize)
  assert.equal(large.data.total_chunks, 3072)
  googleOffset = largeSize - chunkSize
  db.prepare("UPDATE google_drive_uploads SET uploaded = ? WHERE id = ?").run(
    googleOffset,
    large.data.upload_id,
  )
  const finalChunk = await request(
    "chunk",
    "PUT",
    { "X-Upload-Id": large.data.upload_id, "X-Chunk-Index": "3071" },
    new Uint8Array(chunkSize),
  )
  assert.equal(finalChunk.data.received_bytes, largeSize)
  assert.equal(
    ranges.at(-1),
    `bytes ${largeSize - chunkSize}-${largeSize - 1}/${largeSize}`,
  )

  // The request binding can still have the old configuration cached while
  // an administrator updates the same storage from a different binding.
  const updated = await app.request(
    "/api/admin/storage/update",
    {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/json" },
      body: JSON.stringify({
        id: 1,
        addition: JSON.stringify({
          refresh_token: "test",
          use_online_api: false,
          root_folder_id: "new-root",
        }),
      }),
    },
    { ...env, DB: binding() },
  )
  assert.equal((await updated.json()).code, 200)
  const outdatedHeaders = { "X-Upload-Id": next.upload_id }
  const rangeCount = ranges.length
  assert.equal(
    (await request("status?upload_id=" + next.upload_id, "GET")).code,
    410,
  )
  assert.equal((await request("complete", "POST", outdatedHeaders)).code, 410)
  assert.equal(
    (
      await request(
        "chunk",
        "PUT",
        {
          ...outdatedHeaders,
          "X-Chunk-Index": "0",
        },
        new Uint8Array(chunkSize),
      )
    ).code,
    410,
  )
  assert.equal(ranges.length, rangeCount)

  const relocated = await init()
  assert.equal(relocated.code, 200)
  assert.equal(relocated.data.resumed, false)
  assert.notEqual(relocated.data.upload_id, next.upload_id)
  assert.equal(destinations.at(-1)?.parent, "new-root")

  // A deployment can lower its part limit while a D1 session is open.
  const smallerChunkSize = chunkSize / 2
  env = { ...env, DB: binding(), MAX_UPPART: String(smallerChunkSize) }
  assert.equal(
    (await request("status?upload_id=" + relocated.data.upload_id, "GET")).code,
    410,
  )
  const resized = await init()
  assert.equal(resized.code, 200)
  assert.equal(resized.data.resumed, false)
  assert.equal(resized.data.chunk_size, smallerChunkSize)
  assert.notEqual(resized.data.upload_id, relocated.data.upload_id)
  assert.equal(
    await getGoogleDriveUpload(env, relocated.data.upload_id, 0),
    undefined,
  )
  assert.equal((await init()).data.upload_id, resized.data.upload_id)
  const smallerChunk = await request(
    "chunk",
    "PUT",
    { "X-Upload-Id": resized.data.upload_id, "X-Chunk-Index": "0" },
    new Uint8Array(smallerChunkSize),
  )
  assert.equal(smallerChunk.data.frontier, 1)

  // Enabling encryption protects existing active URLs when they are reused.
  const legacy = await init("/drive/legacy.bin")
  const legacyChunk = await init("/drive/legacy-chunk.bin")
  assert.equal(
    (await getGoogleDriveUpload(env, legacy.data.upload_id, 0))!.url,
    sessionUrl,
  )
  assert.equal(
    (await getGoogleDriveUpload(env, legacyChunk.data.upload_id, 0))!.url,
    sessionUrl,
  )
  env = { ...env, DB: binding(), DB_CIPHER: "aes-256-gcm" }
  const protectedUpload = await init("/drive/legacy.bin")
  assert.equal(protectedUpload.data.upload_id, legacy.data.upload_id)
  assert.equal(protectedUpload.data.resumed, true)
  assert.match(
    (await getGoogleDriveUpload(env, legacy.data.upload_id, 0))!.url,
    /^enc:v2:/,
  )
  const protectedChunk = await request(
    "chunk",
    "PUT",
    { "X-Upload-Id": legacyChunk.data.upload_id, "X-Chunk-Index": "0" },
    new Uint8Array(smallerChunkSize),
  )
  assert.equal(protectedChunk.data.frontier, 1)
  assert.match(
    (await getGoogleDriveUpload(env, legacyChunk.data.upload_id, 0))!.url,
    /^enc:v2:/,
  )

  const direct = () =>
    request("init?direct=1", "POST", {
      "File-Path": "/drive/direct.bin",
      "Last-Modified": "789",
      "X-File-Size": String(size),
      "X-Chunk-Size": String(smallerChunkSize),
      Origin: "https://openlist.example",
    })
  const opened = await direct()
  assert.equal(opened.data.drive_url, sessionUrl)
  const directId = opened.data.upload_id
  const sync = () =>
    request("complete?direct=1", "POST", {
      "X-Upload-Id": directId,
    })
  googleOffset = smallerChunkSize + 123
  assert.equal((await direct()).data.upload_id, directId)
  const partial = await sync()
  assert.equal(partial.data.drive_offset, googleOffset)
  assert.equal(partial.data.frontier, 1)
  assert.ok(!JSON.stringify(partial).includes(sessionUrl))
  googleOffset = size
  assert.equal((await sync()).data.state, "completed")
  assert.equal((await sync()).data.drive_offset, size)
  assert.equal((await getGoogleDriveUpload(env, directId, 0))!.url, "")
})
