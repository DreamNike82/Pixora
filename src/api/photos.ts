import { api, ApiError } from './client'

// Документація гарантує лише { id, url, filename } (відповідь завантаження). У списку фото (GET галереї)
// поля описані як "[...]", тому адресу зображення шукаємо серед відомих варіантів назв.
export type Photo = {
  id: string
  url: string // найкраща доступна адреса для перегляду; порожній рядок — фото ще обробляється
  thumbUrl?: string // мініатюра, якщо сервер її віддає
  filename: string
  sectionId?: string | null
  status?: string // напр. PROCESSING / READY, якщо сервер віддає
  watermarked?: boolean // сервер уже наклав знак у файл — поверх нього не малюємо другий
  masterKey?: string // ключ оригіналу в S3 — потрібен бекенду для POST .../photos/process
  fileSize?: number // розмір оригіналу в байтах — також потрібен для process
  rawKeys?: string[] // назви полів з відповіді — лише якщо адресу зображення знайти не вдалося (для діагностики)
}

const VIEW_KEYS = ['watermarkedUrl', 'url', 'previewUrl', 'displayUrl', 'webUrl', 'optimizedUrl', 'publicUrl', 'imageUrl', 'fileUrl', 'signedUrl', 'src', 'thumbnailUrl', 'thumbUrl', 'thumbnail', 'originalUrl']
const THUMB_KEYS = ['thumbnailUrl', 'thumbUrl', 'thumbnail', 'smallUrl', 'previewUrl']

const pick = (raw: Record<string, any>, keys: string[]): string => {
  const nested = (raw.urls ?? raw.variants ?? {}) as Record<string, unknown>
  for (const k of keys) {
    const v = raw[k] ?? nested[k]
    if (typeof v === 'string' && v) return v
  }
  return ''
}

const KEY_FIELDS = ['masterKey', 'originalKey', 'storageKey', 's3Key', 'objectKey', 'key']
const SIZE_FIELDS = ['fileSize', 'size', 'sizeBytes', 'originalSize', 'bytes']

const pickKey = (raw: Record<string, any>): string | undefined => {
  for (const k of KEY_FIELDS) if (typeof raw[k] === 'string' && raw[k]) return raw[k]
  return undefined
}
const pickSize = (raw: Record<string, any>): number | undefined => {
  for (const k of SIZE_FIELDS) {
    const n = Number(raw[k])
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

export function normalizePhoto(raw: Record<string, any>): Photo {
  const url = pick(raw, VIEW_KEYS)
  return {
    id: String(raw.id),
    url,
    thumbUrl: pick(raw, THUMB_KEYS) || undefined,
    filename: raw.filename ?? raw.fileName ?? raw.originalName ?? raw.originalFilename ?? raw.name ?? 'photo',
    sectionId: raw.sectionId ?? raw.section?.id ?? null,
    status: raw.status ?? raw.processingStatus ?? undefined,
    watermarked: typeof raw.watermarkedUrl === 'string' && raw.watermarkedUrl ? true : undefined,
    masterKey: pickKey(raw),
    fileSize: pickSize(raw),
    rawKeys: url ? undefined : Object.keys(raw),
  }
}

export type ProcessResult = {
  started: number // скільки фото успішно поставлено в обробку
  skipped: string[] // фото без masterKey — сервер не віддав ключ оригіналу
  failed: { name: string; error: string }[]
  serverError?: string // сервер відповів 5xx — решту запитів не надсилали, щоб не навантажувати його
}

export const isPending = (p: Photo) => !p.url && (!p.rawKeys || /PROCESS|PENDING|UPLOAD|QUEUE/i.test(p.status ?? ''))

// Vercel не пропускає тіло запиту більше ~4.5 MB, тому великі файли йдуть через presigned URL у S3
const DIRECT_UPLOAD_LIMIT = 4_000_000

export const photosApi = {
  // POST /api/admin/galleries/[id]/photos — multipart/form-data: file (JPEG, PNG), sectionId (опційно)
  uploadDirect: (galleryId: string, file: File, sectionId?: string) => {
    const formData = new FormData()
    formData.append('file', file)
    if (sectionId) formData.append('sectionId', sectionId)
    return api<Record<string, any>>(`/api/admin/galleries/${galleryId}/photos`, { method: 'POST', formData }).then(async (raw) => {
      const photo = normalizePhoto(raw)
      photo.fileSize ??= file.size
      // Водяний знак і ресайз. Збій не робить завантаження невдалим.
      await photosApi.process(galleryId, [photo]).catch(() => {})
      return photo
    })
  },

  // POST .../photos/upload-url { filename, contentType, size } → { uploadUrl, photoId }, далі PUT файла у S3.
  // Примітка: upload-url у документації не приймає sectionId, тому великі файли потрапляють без розділу.
  uploadViaS3: async (galleryId: string, file: File): Promise<Photo> => {
    const init = await api<Record<string, any>>(
      `/api/admin/galleries/${galleryId}/photos/upload-url`,
      { method: 'POST', body: { filename: file.name, contentType: file.type, size: file.size } },
    )
    const uploadUrl: string = init.uploadUrl
    const photoId = String(init.photoId ?? init.id)
    // Ключ оригіналу бекенд може повернути у відповіді upload-url — він потрібен для process
    const masterKey = pickKey(init)

    // Запит іде напряму в S3, без наших кук
    const res = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file })
    if (!res.ok) throw new Error(`Не вдалося завантажити «${file.name}» (S3: ${res.status})`)

    const photo: Photo = { id: photoId, url: '', filename: file.name, masterKey, fileSize: file.size }
    // Водяний знак і ресайз. Збій тут не робить завантаження невдалим.
    await photosApi.process(galleryId, [photo]).catch(() => {})

    return photo
  },

  upload: (galleryId: string, file: File, sectionId?: string) =>
    file.size > DIRECT_UPLOAD_LIMIT
      ? photosApi.uploadViaS3(galleryId, file)
      : photosApi.uploadDirect(galleryId, file, sectionId),

  // POST .../photos/process — бекенд приймає ОДНЕ фото за запит: { photoId, masterKey, originalName, fileSize }.
  // Тому йдемо по черзі (по 3 паралельно) і збираємо результат: скільки запущено і які фото відхилено.
  process: async (galleryId: string, photos: Photo[]): Promise<ProcessResult> => {
    const result: ProcessResult = { started: 0, skipped: [], failed: [] }
    const queue: Photo[] = []
    for (const p of photos) {
      if (!p.masterKey) result.skipped.push(p.filename)
      else queue.push(p)
    }
    const worker = async () => {
      while (queue.length > 0 && !result.serverError) {
        const p = queue.shift()!
        try {
          await api(`/api/admin/galleries/${galleryId}/photos/process`, {
            method: 'POST',
            body: { photoId: p.id, masterKey: p.masterKey, originalName: p.filename, fileSize: p.fileSize ?? 0 },
          })
          result.started++
        } catch (e) {
          const message = e instanceof Error ? e.message : 'помилка'
          result.failed.push({ name: p.filename, error: message })
          // 5xx = збій на бекенді: однакові повтори для інших фото лише засмітять його
          if (e instanceof ApiError && e.status >= 500) result.serverError = message
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker))
    return result
  },

  remove: (galleryId: string, photoId: string) =>
    api<{ success: boolean }>(`/api/admin/galleries/${galleryId}/photos/${photoId}`, { method: 'DELETE' }),

  // DELETE .../photos/batch { photoIds } → { success, deletedCount }
  batchRemove: (galleryId: string, photoIds: string[]) =>
    api<{ success: boolean; deletedCount: number }>(`/api/admin/galleries/${galleryId}/photos/batch`, {
      method: 'DELETE',
      body: { photoIds },
    }),
}
