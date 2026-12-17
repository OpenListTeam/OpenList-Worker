import assert from "node:assert/strict"
import { test } from "node:test"
import { Hono } from "hono"
import { saveDb } from "../internal/model/db"
import { search } from "../internal/op/search"
import { fsRouter } from "./fs"

const env = {}
const app = new Hono().route("/api/fs", fsRouter)

function seed(meta?: Record<string, unknown>, guestDisabled = false) {
  return saveDb(
    {
      settings: [],
      users: [
        {
          id: 2,
          username: "guest",
          role: 1,
          permission: 0,
          base_path: "/",
          disabled: guestDisabled,
        },
      ],
      storages: ["Azure", "Indexed"].map((name, i) => ({
        id: i + 1,
        mount_path: "/" + name,
        driver: "AzureBlob",
        disable_index: name === "Azure",
        status: "work",
        addition: JSON.stringify({
          endpoint: "https://example.blob.core.windows.net",
          access_key: btoa("test-key"),
          container_name: name.toLowerCase(),
        }),
      })),
      metas: meta ? [{ id: 1, path: "/Azure", ...meta }] : [],
      shares: [],
    },
    env,
  )
}

async function list(password = "") {
  const res = await app.request(
    "/api/fs/list",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "/Azure", password }),
    },
    env,
  )
  return res.json() as Promise<{ code: number; data: { total: number } }>
}

function blobs() {
  return new Response(
    "<EnumerationResults><Blobs><Blob><Name>demo.txt</Name></Blob></Blobs></EnumerationResults>",
  )
}

test("disable_index allows ordinary directory listing", async (t) => {
  await seed()
  t.mock.method(globalThis, "fetch", async () => blobs())
  const result = await list()
  assert.equal(result.code, 200)
  assert.equal(result.data.total, 1)
})

test("search and index builds skip disabled mounts before contacting the driver", async (t) => {
  await seed()
  const fetch = t.mock.method(globalThis, "fetch", async () => blobs())
  const direct = await search(
    { parent: "/Azure/sub", user: { id: 2, role: 1, permission: 0 } },
    env,
  )
  assert.equal(direct.total, 0)
  assert.equal(fetch.mock.callCount(), 0)
  const index = await search({ parent: "/" }, env)
  assert.deepEqual(
    index.content.map((item) => item.parent),
    ["/Indexed"],
  )
  assert.equal(fetch.mock.callCount(), 1)
})

test("disable_index preserves login, reader and directory password checks", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => blobs())
  await seed(undefined, true)
  assert.equal((await list()).code, 401)
  await seed({ read_users: [3] })
  assert.equal((await list()).code, 403)
  await seed({ password: "required" })
  assert.equal((await list()).code, 403)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal((await list("required")).code, 200)
  assert.equal(fetch.mock.callCount(), 1)
})
