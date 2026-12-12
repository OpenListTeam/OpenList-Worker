import { sealStoredSecret, unsealStoredSecret } from "../model/db"
import { d1Driver } from "../model/store/driver/d1"
import type { MultipartSnapshot } from "./multipart"

export const GOOGLE_UPLOAD_PREFIX = "mp_gdrive_"
export const googleDriveUploadExpired = {
  code: 410,
  message: "Google Drive upload session expired. Select the file again.",
  data: null,
}
const SESSION_LIFETIME = 7 * 24 * 60 * 60 * 1000
const GOOGLE_TIMEOUT = 60_000
const CHUNK_ALIGNMENT = 256 * 1024

export interface GoogleDriveUpload {
  id: string
  owner: number
  path: string
  target: string
  storage_revision: string
  size: number
  chunk_size: number
  mime_type: string
  url: string
  uploaded: number
}

export function googleDriveChunkSize(requested: number, limit: number): number {
  return (
    Math.floor(Math.min(requested, limit) / CHUNK_ALIGNMENT) * CHUNK_ALIGNMENT
  )
}

export function googleDriveStorageRevision(
  storage: { id: number; modified?: string },
  physicalDir: string,
): string {
  return JSON.stringify([storage.id, storage.modified ?? "", physicalDir])
}

export function googleDriveSnapshot(s: GoogleDriveUpload): MultipartSnapshot {
  const total = Math.ceil(s.size / s.chunk_size)
  const completed = s.uploaded === s.size
  const frontier = completed ? total : Math.floor(s.uploaded / s.chunk_size)
  return {
    upload_id: s.id,
    state: completed ? "completed" : "receiving",
    attempt: 0,
    path: s.path,
    size: s.size,
    chunk_size: s.chunk_size,
    total_chunks: total,
    max_concurrency: 1,
    received: frontier ? [[0, frontier - 1]] : [],
    received_bytes: completed ? s.size : frontier * s.chunk_size,
    frontier,
    storage_progress: Math.floor((s.uploaded * 100) / s.size),
  }
}

export async function getGoogleDriveUpload(
  env: unknown,
  id: string,
  owner: number,
): Promise<GoogleDriveUpload | undefined> {
  const [session] = await d1Driver.query!(
    "SELECT * FROM google_drive_uploads WHERE id = ? AND owner = ? AND expires_at > ?",
    [id, owner, Date.now()],
    env,
  )
  return session
}

export async function openGoogleDriveUpload(
  env: unknown,
  input: {
    owner: number
    path: string
    target: string
    storageRevision: string
    size: number
    chunkSize: number
    maxPartSize: number
    mimeType: string
    identity: string
  },
  create: () => Promise<string>,
): Promise<MultipartSnapshot & { resumed: boolean }> {
  const {
    owner,
    path,
    target,
    storageRevision,
    size,
    chunkSize,
    maxPartSize,
    mimeType,
    identity,
  } = input
  // Match unfinished uploads for this owner, destination and selected file.
  const key = JSON.stringify([
    owner,
    path,
    target,
    storageRevision,
    size,
    identity || crypto.randomUUID(),
  ])
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  )
  const resumeKey = Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("")
  const [existing] = await d1Driver.query!(
    `SELECT * FROM google_drive_uploads
     WHERE resume_key = ? AND owner = ? AND uploaded < size AND expires_at > ?
       AND chunk_size <= ?`,
    [resumeKey, owner, Date.now(), maxPartSize],
    env,
  )
  if (existing) {
    const sealedUrl = await sealStoredSecret(existing.url, env)
    if (sealedUrl !== existing.url) {
      await d1Driver.execute!(
        "UPDATE google_drive_uploads SET url = ? WHERE id = ? AND url = ?",
        [sealedUrl, existing.id, existing.url],
        env,
      )
    }
    return { ...googleDriveSnapshot(existing), resumed: true }
  }

  // Keep each upload ID valid for retries, even after a new upload starts.
  const id = GOOGLE_UPLOAD_PREFIX + crypto.randomUUID()
  const url = await sealStoredSecret(await create(), env)
  const now = Date.now()
  await d1Driver.execute!(
    `DELETE FROM google_drive_uploads
     WHERE expires_at <= ? OR (resume_key = ? AND uploaded < size AND chunk_size > ?)`,
    [now, resumeKey, maxPartSize],
    env,
  )
  // Concurrent init requests may create two Google sessions. Both callers use
  // the same saved session, and Google expires the unused one.
  const [session] = await d1Driver.query!(
    `INSERT INTO google_drive_uploads (id, resume_key, owner, path, target, storage_revision, size, chunk_size, mime_type, url, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(resume_key) WHERE uploaded < size
     DO UPDATE SET resume_key = excluded.resume_key
     WHERE google_drive_uploads.chunk_size <= ? RETURNING *`,
    [
      id,
      resumeKey,
      owner,
      path,
      target,
      storageRevision,
      size,
      chunkSize,
      mimeType,
      url,
      now + SESSION_LIFETIME,
      maxPartSize,
    ],
    env,
  )
  if (!session)
    throw new Error("Google Drive upload session could not be saved")
  return { ...googleDriveSnapshot(session), resumed: session.id !== id }
}

function googleProgress(response: Response, size: number): number {
  if (response.status === 200 || response.status === 201) return size
  if (response.status !== 308)
    throw new Error(`Google Drive upload failed (${response.status})`)
  const range = response.headers.get("Range")
  if (!range) return 0
  const match = /^bytes=0-(\d+)$/.exec(range)
  const offset = match ? Number(match[1]) + 1 : NaN
  if (!Number.isSafeInteger(offset) || offset >= size) {
    throw new Error("Invalid Google Drive upload range")
  }
  return offset
}

async function sendToGoogle(
  url: string,
  mimeType: string,
  range: string,
  body?: Uint8Array<ArrayBuffer>,
) {
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      "Content-Range": range,
      "Content-Type": mimeType,
    },
    body: body ?? "",
    redirect: "manual",
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT),
  })
  await response.body?.cancel()
  return response
}

export async function putGoogleDriveChunk(
  env: unknown,
  session: GoogleDriveUpload,
  index: number,
  body: Uint8Array,
): Promise<{ code: number; message: string; data: MultipartSnapshot | null }> {
  const { id, owner, size, chunk_size: chunkSize } = session
  const start = index * chunkSize
  const end = Math.min(start + chunkSize, size)
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    start >= size ||
    body.length !== end - start
  ) {
    return {
      code: 400,
      message: "Invalid Google Drive upload chunk",
      data: null,
    }
  }
  const retry = {
    code: 409,
    message: "Retry Google Drive upload chunk",
    data: null,
  }
  const success = (uploaded: number) => ({
    code: 200,
    message: "success",
    data: googleDriveSnapshot({ ...session, uploaded }),
  })
  if (session.uploaded >= end) return success(session.uploaded)
  if (session.uploaded < start) return retry

  const now = Date.now()
  // The lock spans two upstream requests at most. The expiry also makes a
  // retry possible when an isolate ends before it can release the lock.
  const lock = now + 2 * GOOGLE_TIMEOUT + 5000
  const [current] = await d1Driver.query!(
    `UPDATE google_drive_uploads SET locked_until = ?
     WHERE id = ? AND owner = ? AND locked_until <= ? AND expires_at > ?
       AND uploaded >= ? AND uploaded < ? RETURNING *`,
    [lock, id, owner, now, now, start, end],
    env,
  )
  if (!current) return retry

  let uploaded = current.uploaded
  let expired = false
  let sealedUrl: string | null = null
  try {
    const url = await unsealStoredSecret(current.url, env)
    const storedUrl = await sealStoredSecret(current.url, env)
    if (storedUrl !== current.url) sealedUrl = storedUrl

    // The last request may have reached Drive before the Worker recorded it.
    const status = await sendToGoogle(url, current.mime_type, `bytes */${size}`)
    expired = status.status === 404 || status.status === 410
    if (expired) return googleDriveUploadExpired
    if (status.status === 429 || status.status >= 500) return retry
    uploaded = googleProgress(status, size)
    if (uploaded >= end) return success(uploaded)
    if (uploaded < start) return retry

    const response = await sendToGoogle(
      url,
      current.mime_type,
      `bytes ${uploaded}-${end - 1}/${size}`,
      body.slice(uploaded - start),
    )
    expired = response.status === 404 || response.status === 410
    if (expired) return googleDriveUploadExpired
    if (response.status === 429 || response.status >= 500) return retry
    uploaded = googleProgress(response, size)
    return uploaded >= end ? success(uploaded) : retry
  } catch (error) {
    if (
      error instanceof TypeError ||
      (error instanceof DOMException && error.name === "TimeoutError")
    ) {
      return retry
    }
    throw error
  } finally {
    if (expired) {
      await d1Driver.execute!(
        "DELETE FROM google_drive_uploads WHERE id = ? AND locked_until = ?",
        [id, lock],
        env,
      )
    } else {
      await d1Driver.execute!(
        `UPDATE google_drive_uploads
         SET uploaded = ?, locked_until = 0,
             url = CASE WHEN size = ? THEN '' ELSE COALESCE(?, url) END
         WHERE id = ? AND locked_until = ?`,
        [uploaded, uploaded, sealedUrl, id, lock],
        env,
      )
    }
  }
}

// Only expose the single-file capability on an explicit, authorized init.
export async function directDriveUrl(env: unknown, id: string, owner: number) {
  const session = await getGoogleDriveUpload(env, id, owner)
  if (!session?.url || session.uploaded === session.size) return
  const url = new URL(await unsealStoredSecret(session.url, env))
  if (
    url.origin === "https://www.googleapis.com" &&
    url.pathname === "/upload/drive/v3/files" &&
    url.searchParams.get("upload_id") &&
    !url.username &&
    !url.password
  )
    return url.href
}

// Browser CORS may hide Range or even the final response. Only Drive's
// status query can advance the persisted offset after a direct PUT.
export async function syncDriveProgress(env: unknown, s: GoogleDriveUpload) {
  const { id, owner, size } = s
  if (s.uploaded < size) {
    const url = await unsealStoredSecret(s.url, env)
    const status = await sendToGoogle(url, s.mime_type, `bytes */${size}`)
    if (status.status === 404 || status.status === 410) {
      await d1Driver.execute!(
        "DELETE FROM google_drive_uploads WHERE id = ? AND owner = ? AND uploaded < size AND locked_until <= ?",
        [id, owner, Date.now()],
        env,
      )
      return googleDriveUploadExpired
    }
    const offset = googleProgress(status, size)
    const [updated] = await d1Driver.query!(
      `UPDATE google_drive_uploads SET uploaded = MAX(uploaded, ?),
       url = CASE WHEN size = ? THEN '' ELSE url END
       WHERE id = ? AND owner = ? AND locked_until <= ? RETURNING *`,
      [offset, offset, id, owner, Date.now()],
      env,
    )
    if (!updated) throw new Error("Drive session busy")
    s = updated
  }
  return {
    code: 200,
    message: "success",
    data: { ...googleDriveSnapshot(s), drive_offset: s.uploaded },
  }
}
