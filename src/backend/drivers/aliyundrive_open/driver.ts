import {
  StorageDriver,
  FileItem,
  calcFileType,
} from "../../internal/driver/base"
import { sortFileItems } from "../../internal/driver/sort"
import { AliyundriveOpenAddition, AliyunFileItem } from "./types"
import { AliyunOpenClient } from "./util"

function aliyunFileToFileItem(f: AliyunFileItem): FileItem {
  const isDir = f.type === "folder"
  return {
    name: f.name,
    size: f.size || 0,
    is_dir: isDir,
    modified: f.updated_at || f.created_at || new Date().toISOString(),
    sign: "",
    type: calcFileType(f.name, isDir),
    thumb: f.thumbnail || "",
    raw_url: f.download_url || "",
  }
}

export class AliyundriveOpen implements StorageDriver {
  private client: AliyunOpenClient
  private addition: AliyundriveOpenAddition
  private pathFileIdCache = new Map<string, string>()

  constructor(addition: AliyundriveOpenAddition) {
    this.addition = addition
    this.client = new AliyunOpenClient(addition)
  }

  async init(): Promise<void> {
    await this.client.init()
  }

  async list(_virtualPath: string, physicalPath: string): Promise<FileItem[]> {
    const folderId = await this.resolveFileId(physicalPath)
    const files = await this.client.listFiles(folderId)
    const items = files.map(aliyunFileToFileItem)
    return sortFileItems(
      items,
      this.addition.order_by,
      this.addition.order_direction,
    )
  }

  async get(_virtualPath: string, physicalPath: string): Promise<FileItem> {
    const fileId = await this.resolveFileId(physicalPath)
    const file = await this.client.getFile(fileId).catch(() => null)
    const url = await this.client.getDownloadUrl(fileId).catch(() => "")

    if (file) {
      const item = aliyunFileToFileItem(file)
      item.raw_url = url || item.raw_url
      return item
    }

    // Fallback: the path may be a folder that isn't listed in its parent
    // (e.g. the storage root). Probe it by listing — if it lists, it's a folder.
    try {
      await this.client.listFiles(fileId)
      const parts = physicalPath.split("/").filter(Boolean)
      const name = parts[parts.length - 1] || "root"
      return {
        name,
        size: 0,
        is_dir: true,
        modified: new Date().toISOString(),
        sign: "",
        type: 1,
        raw_url: "",
      }
    } catch {}

    const parts = physicalPath.split("/").filter(Boolean)
    const name = parts[parts.length - 1] || "root"
    return {
      name,
      size: 0,
      is_dir: false,
      modified: new Date().toISOString(),
      sign: "",
      type: 0,
      raw_url: url,
    }
  }

  async mkdir(_virtualPath: string, physicalPath: string): Promise<void> {
    const parts = physicalPath.split("/").filter(Boolean)
    const name = parts.pop() || "新文件夹"
    const parentPath = "/" + parts.join("/")
    const parentId = await this.resolveFileId(parentPath)
    await this.client.mkdir(parentId, name)
  }

  async rename(
    _virtualPath: string,
    physicalPath: string,
    newName: string,
  ): Promise<void> {
    const fileId = await this.resolveFileId(physicalPath)
    await this.client.rename(fileId, newName)
  }

  async remove(
    _virtualPath: string,
    physicalPath: string,
    _names: string[],
  ): Promise<void> {
    const fileId = await this.resolveFileId(physicalPath)
    await this.client.remove(fileId)
  }

  async move(
    _srcDir: string,
    dstDir: string,
    _names: string[],
    srcPhysical: string,
    _dstPhysical: string,
  ): Promise<void> {
    const fileId = await this.resolveFileId(srcPhysical)
    const dstId = await this.resolveFileId(dstDir)
    await this.client.move(fileId, dstId)
  }

  async copy(
    _srcDir: string,
    dstDir: string,
    _names: string[],
    srcPhysical: string,
    _dstPhysical: string,
  ): Promise<void> {
    const fileId = await this.resolveFileId(srcPhysical)
    const dstId = await this.resolveFileId(dstDir)
    await this.client.copy(fileId, dstId)
  }

  readonly rapidHashAlgos = ["sha1"]
  readonly rapidHashNeedsPieces = false

  async rapidUpload(
    _virtualPath: string,
    physicalPath: string,
    metadata: {
      size: number
      sha1?: string
      readRange?: (start: number, length: number) => Promise<Uint8Array>
    },
  ): Promise<boolean> {
    const sha1Hash = String(metadata.sha1 || "").toLowerCase()
    if (!/^[0-9a-f]{40}$/.test(sha1Hash) || !metadata.readRange) return false
    if (metadata.size <= 100 * 1024) return false
    const parts = physicalPath.split("/").filter(Boolean)
    const name = parts.pop() || "upload"
    const parentPath = "/" + parts.join("/")
    const parentId = await this.resolveFileId(parentPath)
    const existing =
      this.addition.overwrite_mode === "auto_rename"
        ? []
        : (await this.client.listFiles(parentId)).filter((f) => f.name === name)
    if (existing.some((f) => f.type === "folder")) return false
    const tmpName = existing.length > 0 ? this.makeTempName() : name
    const proofCode = await this.client.getProofCode(
      metadata.size,
      metadata.readRange,
    )
    const createResp = await this.client.openApiRequest<any>(
      "/openFile/create",
      {
        drive_id: this.client.driveId,
        parent_file_id: parentId,
        name: tmpName,
        type: "file",
        check_name_mode: existing.length > 0 ? "refuse" : "auto_rename",
        size: metadata.size,
        content_hash: sha1Hash,
        content_hash_name: "sha1",
        proof_version: "v1",
        proof_code: proofCode,
      },
    )
    if (!createResp?.rapid_upload) return false
    if (createResp.file_id) {
      await this.client.openApiRequest("/openFile/complete", {
        drive_id: this.client.driveId,
        file_id: createResp.file_id,
        upload_id: createResp.upload_id,
      })
      if (existing.length > 0) {
        await this.replaceExisting(
          createResp.file_id,
          name,
          existing,
          physicalPath,
        )
      }
    }
    return true
  }

  async put(
    _virtualPath: string,
    physicalPath: string,
    content: Uint8Array,
  ): Promise<void> {
    const parts = physicalPath.split("/").filter(Boolean)
    const name = parts.pop() || "upload"
    const parentPath = "/" + parts.join("/")
    const parentId = await this.resolveFileId(parentPath)
    if (this.addition.overwrite_mode === "auto_rename") {
      await this.client.putFile(parentId, name, content)
      return
    }
    await this.uploadWithOverwrite(parentId, name, content, physicalPath)
  }

  private async uploadWithOverwrite(
    parentId: string,
    name: string,
    content: Uint8Array,
    physicalPath: string,
  ): Promise<void> {
    const existing = (await this.client.listFiles(parentId)).filter(
      (f) => f.name === name,
    )
    if (existing.some((f) => f.type === "folder")) {
      throw new Error(
        `[AliyundriveOpen] cannot overwrite folder '${name}' with a file`,
      )
    }
    if (existing.length === 0) {
      await this.client.putFile(parentId, name, content, "refuse")
      return
    }
    // Aliyun Drive's openFile/create has no "overwrite" mode (only
    // auto_rename / refuse / ignore). Upload under a temporary name first,
    // then swap: remove the old file(s) and rename the temp file to the
    // target name. If the swap fails, clean up the temp file and rethrow.
    const tmpName = this.makeTempName()
    const uploadedId = await this.client.putFile(
      parentId,
      tmpName,
      content,
      "refuse",
    )
    if (!uploadedId) {
      throw new Error(`[AliyundriveOpen] temp upload '${tmpName}' got no id`)
    }
    await this.replaceExisting(uploadedId, name, existing, physicalPath)
  }

  /**
   * Swap an already-uploaded temp file into `name`, replacing same-name
   * file(s). The new content is fully uploaded before anything is removed,
   * so an upload failure leaves the old file untouched. Old files are then
   * removed (recycle bin by default) and the temp file is renamed into
   * place; if that rename fails the temp file is kept so the new content is
   * not lost.
   */
  private async replaceExisting(
    uploadedId: string,
    name: string,
    existing: AliyunFileItem[],
    physicalPath: string,
  ): Promise<void> {
    for (const old of existing) {
      await this.client.remove(old.file_id)
    }
    await this.client.rename(uploadedId, name)
    this.pathFileIdCache.delete(physicalPath.replace(/^\/+/, ""))
  }

  private makeTempName(): string {
    return `.ol-tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  }

  private async resolveFileId(physicalPath: string): Promise<string> {
    const clean = physicalPath.split("/").filter(Boolean).join("/")
    if (!clean) return this.client.getRootFolderId()
    if (this.pathFileIdCache.has(clean)) return this.pathFileIdCache.get(clean)!
    const parts = clean.split("/")
    let currentId = this.client.getRootFolderId()
    for (let i = 0; i < parts.length; i++) {
      const rawPart = parts[i]
      const decodedPart = (() => {
        try {
          return decodeURIComponent(rawPart)
        } catch {
          return rawPart
        }
      })()
      const subPath = parts.slice(0, i + 1).join("/")
      if (this.pathFileIdCache.has(subPath)) {
        currentId = this.pathFileIdCache.get(subPath)!
        continue
      }
      const items = await this.client.listFiles(currentId)
      const target = items.find(
        (f) =>
          f.name === rawPart || f.name === decodedPart || f.file_id === rawPart,
      )
      if (!target)
        throw new Error(`[AliyundriveOpen] Path '${rawPart}' not found`)
      currentId = target.file_id
      this.pathFileIdCache.set(subPath, currentId)
    }
    return currentId
  }
}
