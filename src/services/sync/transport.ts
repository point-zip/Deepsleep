import { getToolsConfig } from '../providers/store.js'
import type { SyncConfig } from './store.js'
import {
  readFile,
  readManifest,
  readSession,
  writeFile,
  writeManifest,
  writeSession,
} from './api.js'
import { decryptBlob, decryptBytes, encryptBlob, encryptBytes, syncKey } from './crypto.js'
import { resolveSyncToken } from './token.js'
import {
  readS3File,
  readS3Manifest,
  readS3Session,
  writeS3File,
  writeS3Manifest,
  writeS3Session,
} from './s3.js'

/** 需要版本条件的远端对象；ETag 用于 manifest 的条件写入 */
export type RemoteObject = { bytes: Uint8Array<ArrayBuffer>; etag: string }

/**
 * 同步通道：会话清单 + 会话正文 + 图片原件，服务器与 S3 的接口形状完全一致。
 * 只有清单带版本条件；会话正文按 id 覆盖写，先后顺序由清单里的 updatedAt 合并保证。
 * 所有内容在上传前加密、下载后解密，服务器与对象存储只看到密文。
 */
export type SyncTransport = {
  readManifest(signal?: AbortSignal): Promise<RemoteObject | null>
  writeManifest(
    bytes: Uint8Array<ArrayBuffer>,
    etag: string | null,
    signal?: AbortSignal
  ): Promise<{ etag: string }>
  readSession(id: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null>
  writeSession(id: string, bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal): Promise<void>
  readFile(id: string, signal?: AbortSignal): Promise<Blob | null>
  writeFile(id: string, blob: Blob, signal?: AbortSignal): Promise<void>
}

/** 服务器通道每次请求先确保 Key 已校验，并使用它的 SHA-256 作为凭据 */
const serverConfig = async (config: SyncConfig) => ({
  serverUrl: config.serverUrl,
  token: await resolveSyncToken(),
})

const remote = (config: SyncConfig) => {
  if (config.transport !== 's3') {
    return {
      readManifest: async (signal?: AbortSignal) =>
        readManifest(await serverConfig(config), signal),
      writeManifest: async (
        bytes: Uint8Array<ArrayBuffer>,
        etag: string | null,
        signal?: AbortSignal
      ) => writeManifest(await serverConfig(config), bytes, etag, signal),
      readSession: async (id: string, signal?: AbortSignal) =>
        readSession(await serverConfig(config), id, signal),
      writeSession: async (id: string, bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal) =>
        writeSession(await serverConfig(config), id, bytes, signal),
      readFile: async (id: string, signal?: AbortSignal) =>
        readFile(await serverConfig(config), id, signal),
      writeFile: async (id: string, blob: Blob, signal?: AbortSignal) =>
        writeFile(await serverConfig(config), id, blob, signal),
    }
  }
  return {
    readManifest: (signal?: AbortSignal) => readS3Manifest(config.s3, signal),
    writeManifest: (bytes: Uint8Array<ArrayBuffer>, etag: string | null, signal?: AbortSignal) =>
      writeS3Manifest(config.s3, bytes, etag, signal),
    readSession: (id: string, signal?: AbortSignal) => readS3Session(config.s3, id, signal),
    writeSession: (id: string, bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal) =>
      writeS3Session(config.s3, id, bytes, signal),
    readFile: (id: string, signal?: AbortSignal) => readS3File(config.s3, id, signal),
    writeFile: (id: string, blob: Blob, signal?: AbortSignal) =>
      writeS3File(config.s3, id, blob, signal),
  }
}

export const createTransport = (config: SyncConfig): SyncTransport => {
  const channel = remote(config)
  // 只有自建服务器才加密：它用工具服务 Key 区分用户，加密后服务器看不到内容。
  // S3 本身就是用户自己的存储，不依赖 Key，明文存取。
  const key = config.transport === 's3' ? null : () => syncKey(getToolsConfig().apiKey)

  if (!key) {
    return {
      readManifest: (signal) => channel.readManifest(signal),
      writeManifest: (bytes, etag, signal) => channel.writeManifest(bytes, etag, signal),
      readSession: (id, signal) => channel.readSession(id, signal),
      writeSession: (id, bytes, signal) => channel.writeSession(id, bytes, signal),
      readFile: (id, signal) => channel.readFile(id, signal),
      writeFile: (id, blob, signal) => channel.writeFile(id, blob, signal),
    }
  }

  return {
    readManifest: async (signal) => {
      const object = await channel.readManifest(signal)
      if (!object) {
        return null
      }
      const bytes = await decryptBytes(await key(), object.bytes)
      return { bytes, etag: object.etag }
    },
    writeManifest: async (bytes, etag, signal) =>
      channel.writeManifest(await encryptBytes(await key(), bytes), etag, signal),
    readSession: async (id, signal) => {
      const bytes = await channel.readSession(id, signal)
      return bytes ? decryptBytes(await key(), bytes) : null
    },
    writeSession: async (id, bytes, signal) =>
      channel.writeSession(id, await encryptBytes(await key(), bytes), signal),
    readFile: async (id, signal) => {
      const blob = await channel.readFile(id, signal)
      return blob ? decryptBlob(await key(), blob) : null
    },
    writeFile: async (id, blob, signal) =>
      channel.writeFile(id, await encryptBlob(await key(), blob), signal),
  }
}
