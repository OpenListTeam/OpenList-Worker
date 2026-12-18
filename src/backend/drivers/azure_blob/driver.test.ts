import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { test } from "node:test"
import { AzureBlobDriver } from "./driver"

const key = Buffer.from("azure-test-key")
const endpoint = "https://example.blob.core.windows.net"

for (const scenario of [
  {
    name: "list signs the container and decoded delimiter at the mount root",
    run: (driver: AzureBlobDriver) => driver.list("/Azure", "/"),
    method: "GET",
    path: "/backups",
    query: "\ncomp:list\ndelimiter:/\nrestype:container",
  },
  {
    name: "list signs the decoded prefix exactly once",
    prefix: "备份 +%2F/",
    run: (driver: AzureBlobDriver) =>
      driver.list("/Azure/备份 +%2F", "/备份 +%2F"),
    method: "GET",
    path: "/backups",
    query: "\ncomp:list\ndelimiter:/\nprefix:备份 +%2F/\nrestype:container",
  },
  {
    name: "mkdir signs an encoded blob path and an empty zero-length field",
    run: (driver: AzureBlobDriver) => driver.mkdir("/Azure/a #?", "/a #?"),
    method: "PUT",
    path: "/backups/a%20%23%3F/",
    query: "",
    folder: true,
  },
  {
    name: "put signs the byte length without a trailing query newline",
    run: (driver: AzureBlobDriver) =>
      driver.put("/Azure/file", "/file", new Uint8Array([1, 2, 3])),
    method: "PUT",
    path: "/backups/file",
    query: "",
    length: "3",
  },
  {
    name: "copy signs the encoded source header and destination path",
    run: (driver: AzureBlobDriver) =>
      driver.copy(
        "/Azure/src",
        "/Azure/dst",
        ["a #?.txt"],
        "/src/a #?.txt",
        "/dst/a #?.txt",
      ),
    method: "PUT",
    path: "/backups/dst/a%20%23%3F.txt",
    copySource: endpoint + "/backups/src/a%20%23%3F.txt",
    query: "",
  },
]) {
  test(scenario.name, async (t) => {
    const driver = new AzureBlobDriver({
      endpoint: endpoint + "/",
      container_name: "backups",
      access_key: key.toString("base64"),
    })
    await driver.init()
    const fetchMock = t.mock.method(globalThis, "fetch", async () =>
      scenario.method === "GET"
        ? new Response("<EnumerationResults><Blobs/></EnumerationResults>")
        : new Response(null, { status: scenario.copySource ? 202 : 201 }),
    )
    await scenario.run(driver)
    assert.equal(fetchMock.mock.callCount(), 1)
    const [input, init] = fetchMock.mock.calls[0].arguments
    assert.ok(input)
    const req = new Request(input, init)
    const url = new URL(req.url)
    assert.equal(req.method, scenario.method)
    assert.equal(url.origin + url.pathname, endpoint + scenario.path)
    if (scenario.method === "GET") {
      assert.equal(url.searchParams.get("delimiter"), "/")
      assert.equal(url.searchParams.get("comp"), "list")
      assert.equal(url.searchParams.get("restype"), "container")
      if (scenario.prefix === undefined) {
        assert.equal(url.searchParams.has("prefix"), false)
      } else {
        assert.equal(url.searchParams.get("prefix"), scenario.prefix)
      }
    } else {
      assert.equal(req.headers.get("content-length"), scenario.length ?? "0")
      assert.equal(
        req.headers.get("x-ms-copy-source"),
        scenario.copySource ?? null,
      )
    }
    const type = scenario.method === "PUT" ? "application/octet-stream" : ""
    const stringToSign = [
      scenario.method,
      "", // Content-Encoding
      "", // Content-Language
      scenario.length ?? "",
      "", // Content-MD5
      type,
      "", // Date
      "", // If-Modified-Since
      "", // If-Match
      "", // If-None-Match
      "", // If-Unmodified-Since
      "", // Range
      ...(scenario.method === "PUT" ? ["x-ms-blob-type:BlockBlob"] : []),
      ...(scenario.copySource
        ? ["x-ms-copy-source:" + scenario.copySource]
        : []),
      "x-ms-date:" + req.headers.get("x-ms-date"),
      ...(scenario.folder ? ["x-ms-meta-hdi_isfolder:true"] : []),
      "x-ms-version:2021-08-06",
      "/example" + scenario.path + scenario.query,
    ].join("\n")
    const signature = createHmac("sha256", key)
      .update(stringToSign)
      .digest("base64")
    assert.equal(
      req.headers.get("authorization"),
      "SharedKey example:" + signature,
    )
  })
}
