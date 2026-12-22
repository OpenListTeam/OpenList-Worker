import test from "node:test"
import assert from "node:assert/strict"
import { AliyundriveOpen } from "./driver"
import { AliyunOpenClient } from "./util"
import { AliyundriveOpenAddition, AliyunFileItem } from "./types"

function setup(addition: Partial<AliyundriveOpenAddition> = {}) {
  const driver = new AliyundriveOpen({
    refresh_token: "dummy",
    drive_type: "resource",
    ...addition,
  })
  const files: AliyunFileItem[] = []
  const calls: any[][] = []
  let failRenameTo: string | null = null
  const client = (driver as any).client

  client.listFiles = async (parentId: string) => {
    calls.push(["list", parentId])
    return files.map((f) => ({ ...f }))
  }
  client.putFile = async (
    parentId: string,
    filename: string,
    content: Uint8Array,
    mode: string = "auto_rename",
  ) => {
    calls.push(["putFile", filename, mode])
    let finalName = filename
    if (files.some((f) => f.name === finalName)) {
      if (mode === "refuse") throw new Error("file exists")
      finalName = `${filename}_(1)`
    }
    files.push({
      file_id: `new-${finalName}`,
      name: finalName,
      type: "file",
      size: content.length,
    })
    return `new-${finalName}`
  }
  client.remove = async (fileId: string) => {
    calls.push(["remove", fileId])
    const i = files.findIndex((f) => f.file_id === fileId)
    if (i >= 0) files.splice(i, 1)
  }
  client.rename = async (fileId: string, newName: string) => {
    calls.push(["rename", fileId, newName])
    if (newName === failRenameTo) {
      failRenameTo = null
      throw new Error("rename failed")
    }
    if (files.some((f) => f.name === newName)) throw new Error("name exists")
    const f = files.find((x) => x.file_id === fileId)
    if (!f) throw new Error("file not found")
    f.name = newName
  }
  client.getProofCode = async () => "proof"

  return {
    driver,
    client,
    files,
    calls,
    failRenameTo: (name: string | null) => {
      failRenameTo = name
    },
  }
}

test("put replaces same-name file by default (temp upload + swap)", async () => {
  const { driver, files, calls } = setup()
  files.push({ file_id: "old-1", name: "a.txt", type: "file", size: 3 })

  await driver.put("/a.txt", "/a.txt", new Uint8Array([1, 2]))

  assert.equal(files.length, 1)
  assert.equal(files[0].name, "a.txt")
  assert.equal(files[0].size, 2)
  assert.ok(files[0].file_id.startsWith("new-.ol-tmp-"))
  // temp uploaded with refuse, old renamed aside, new renamed into place
  const putCall = calls.find((c) => c[0] === "putFile")!
  assert.equal(putCall[2], "refuse")
  assert.ok(calls.some((c) => c[0] === "rename" && c[2] === "a.txt"))
})

test("put with overwrite_mode=auto_rename keeps legacy behavior", async () => {
  const { driver, files, calls } = setup({ overwrite_mode: "auto_rename" })
  files.push({ file_id: "old-1", name: "a.txt", type: "file", size: 3 })

  await driver.put("/a.txt", "/a.txt", new Uint8Array([1, 2]))

  assert.equal(files.length, 2)
  assert.ok(files.some((f) => f.name === "a.txt_(1)"))
  assert.ok(!calls.some((c) => c[0] === "remove" || c[0] === "rename"))
  const putCall = calls.find((c) => c[0] === "putFile")!
  assert.equal(putCall[1], "a.txt")
})

test("put with no same-name file uploads directly with refuse", async () => {
  const { driver, files, calls } = setup()

  await driver.put("/a.txt", "/a.txt", new Uint8Array([1, 2]))

  assert.equal(files.length, 1)
  assert.equal(files[0].name, "a.txt")
  assert.ok(!calls.some((c) => c[0] === "remove" || c[0] === "rename"))
  const putCall = calls.find((c) => c[0] === "putFile")!
  assert.equal(putCall[1], "a.txt")
  assert.equal(putCall[2], "refuse")
})

test("put refuses to overwrite a folder", async () => {
  const { driver, files, calls } = setup()
  files.push({ file_id: "dir-1", name: "a.txt", type: "folder" })

  await assert.rejects(
    () => driver.put("/a.txt", "/a.txt", new Uint8Array([1])),
    /cannot overwrite folder/,
  )
  assert.equal(files.length, 1)
  assert.equal(files[0].type, "folder")
  assert.ok(!calls.some((c) => c[0] === "putFile"))
})

test("put keeps temp file when final rename fails", async () => {
  const { driver, files, failRenameTo } = setup()
  files.push({ file_id: "old-1", name: "a.txt", type: "file", size: 3 })
  failRenameTo("a.txt")

  await assert.rejects(() =>
    driver.put("/a.txt", "/a.txt", new Uint8Array([1])),
  )

  // old file was removed (recycle bin), new content is still available as tmp
  assert.equal(files.length, 1)
  assert.ok(files[0].name.startsWith(".ol-tmp-"))
  assert.equal(files[0].size, 1)
  assert.ok(!files.some((f) => f.file_id === "old-1"))
})

test("remove() trashes files via the /recyclebin/trash endpoint", async () => {
  const client = new AliyunOpenClient({
    refresh_token: "dummy",
    drive_type: "resource",
  })
  client.driveId = "drive-1"
  const paths: string[] = []
  client.openApiRequest = (async (path: string) => {
    paths.push(path)
    return {}
  }) as any

  await client.remove("fid-1")

  assert.deepEqual(paths, ["/openFile/recyclebin/trash"])
})

test("remove() uses /openFile/delete when remove_way=delete", async () => {
  const client = new AliyunOpenClient({
    refresh_token: "dummy",
    drive_type: "resource",
    remove_way: "delete",
  })
  client.driveId = "drive-1"
  const paths: string[] = []
  client.openApiRequest = (async (path: string) => {
    paths.push(path)
    return {}
  }) as any

  await client.remove("fid-1")

  assert.deepEqual(paths, ["/openFile/delete"])
})

test("rapidUpload replaces same-name file when overwrite_mode=replace", async () => {
  const { driver, files, calls } = setup()
  files.push({ file_id: "old-1", name: "a.txt", type: "file", size: 200000 })
  const client = (driver as any).client
  client.openApiRequest = async (path: string, body: any) => {
    calls.push(["api", path, body])
    if (path === "/openFile/create") {
      files.push({
        file_id: "rapid-new",
        name: body.name,
        type: "file",
        size: body.size,
      })
      return { rapid_upload: true, file_id: "rapid-new", upload_id: "u1" }
    }
    return {}
  }

  const ok = await driver.rapidUpload("/a.txt", "/a.txt", {
    size: 200000,
    sha1: "a".repeat(40),
    readRange: async () => new Uint8Array(8),
  })

  assert.equal(ok, true)
  assert.equal(files.length, 1)
  assert.equal(files[0].file_id, "rapid-new")
  assert.equal(files[0].name, "a.txt")
  assert.ok(!files.some((f) => f.name.startsWith(".ol-tmp-")))
})
