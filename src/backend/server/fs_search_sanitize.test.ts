/**
 * 搜索结果脱敏（上游 issue #204）。
 *
 * `/fs/search` 直接序列化 `search()` 返回的 FileItem，而驱动会把下载直链
 * 所需的鉴权头挂在 `raw_url_headers` 上（WebDAV Basic、云盘 Cookie、自定义 UA）。
 * guest 启用时未认证访客即可调用搜索，等于把上游存储凭据交给对方 ——
 * 持有后可绕过 OpenList 直连后端。
 *
 * 这里锁定两件事：
 *   1. 脱敏后不再出现 raw_url_headers / raw_url_error；
 *   2. 前端依赖的字段（name/size/raw_url/sign…）必须原样保留，
 *      且不得就地把驱动对象改掉（避免污染同一次请求内的其他调用方）。
 */

import assert from "node:assert/strict"
import { test } from "node:test"

import { stripInternalItemFields, stripInternalSearchFields } from "./fs"

const item = () => ({
  name: "a.mkv",
  size: 1024,
  is_dir: false,
  modified: "2026-01-01T00:00:00Z",
  sign: "s",
  type: 2,
  raw_url: "https://upstream/signed",
  raw_url_headers: {
    Authorization: "Basic dXNlcjpwYXNz",
    Cookie: "token=secret",
  },
  raw_url_error: "upstream 500 at https://internal.host/x",
  related: [
    {
      name: "b.srt",
      size: 10,
      is_dir: false,
      modified: "2026-01-01T00:00:00Z",
      sign: "s2",
      type: 4,
      raw_url: "https://upstream/b",
      raw_url_headers: { Authorization: "Basic c2VjcmV0" },
    },
  ],
})

test("脱敏：搜索结果不再携带 raw_url_headers / raw_url_error", () => {
  const out: any = stripInternalSearchFields({ content: [item()], total: 1 })
  assert.equal(out.content.length, 1)
  const first = out.content[0]
  assert.equal("raw_url_headers" in first, false, "凭据头必须被剥离")
  assert.equal("raw_url_error" in first, false, "内部错误原文必须被剥离")
  // related 里的同结构也要剥离
  assert.equal("raw_url_headers" in first.related[0], false)
})

test("脱敏：前端依赖的字段原样保留", () => {
  const out: any = stripInternalSearchFields({ content: [item()], total: 1 })
  const first = out.content[0]
  for (const k of [
    "name",
    "size",
    "is_dir",
    "modified",
    "sign",
    "type",
    "raw_url",
  ]) {
    assert.ok(k in first, `${k} 不应被误删`)
  }
  assert.equal(first.raw_url, "https://upstream/signed")
  assert.equal(out.total, 1)
})

test("脱敏：不修改传入对象（驱动结果可能被同请求其他分支复用）", () => {
  const original = item()
  stripInternalSearchFields({ content: [original], total: 1 })
  assert.ok(original.raw_url_headers, "原对象必须保持不变")
})

test("脱敏：非对象/无 content 的输入原样返回", () => {
  assert.equal(stripInternalSearchFields(null), null)
  assert.deepEqual(stripInternalSearchFields({ total: 0 }), { total: 0 })
  assert.equal(stripInternalItemFields(undefined), undefined)
  assert.equal(stripInternalItemFields("x"), "x")
})
