import { SyncError } from './errors.js'

/**
 * 端到端加密：会话正文、清单与图片在上传前用工具服务的 API Key 加密，
 * 服务器只保存密文，拿不到明文，也无法由 SHA-256 反推密钥。
 *
 * 密钥由 API Key 经 HKDF-SHA256 派生，AES-GCM 加密；
 * 每个对象用独立随机 nonce，密文前带版本与 nonce。
 */

const VERSION = 1
const NONCE_BYTES = 12
/** 密文结构：版本(1) | nonce(12) | ciphertext */
const HEADER_BYTES = 1 + NONCE_BYTES
const encoder = new TextEncoder()

const deriveKey = async (apiKey: string): Promise<CryptoKey> => {
  const material = await crypto.subtle.importKey('raw', encoder.encode(apiKey), 'HKDF', false, [
    'deriveKey',
  ])
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode('deepsleep-sync-v1'),
      info: encoder.encode('sync-payload'),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

/** 按 Key 缓存派生结果，一次会话只派生一次 */
const keyCache = new Map<string, Promise<CryptoKey>>()

export const syncKey = (apiKey: string): Promise<CryptoKey> => {
  const cached = keyCache.get(apiKey)
  if (cached) {
    return cached
  }
  const derived = deriveKey(apiKey)
  keyCache.set(apiKey, derived)
  return derived
}

/** 加密任意二进制内容，返回带版本与 nonce 的密文 */
export const encryptBytes = async (
  key: CryptoKey,
  bytes: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> => {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, bytes)
  const output = new Uint8Array(HEADER_BYTES + cipher.byteLength)
  output[0] = VERSION
  output.set(nonce, 1)
  output.set(new Uint8Array(cipher), HEADER_BYTES)
  return output
}

/** 解密；不是本格式或认证失败时抛协议错误 */
export const decryptBytes = async (
  key: CryptoKey,
  bytes: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> => {
  if (bytes.byteLength <= HEADER_BYTES || bytes[0] !== VERSION) {
    throw new SyncError('protocol', 'unsupported encrypted payload')
  }
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(1, HEADER_BYTES) },
      key,
      bytes.subarray(HEADER_BYTES)
    )
    return new Uint8Array(plain)
  } catch {
    throw new SyncError('unauthorized', 'cannot decrypt sync payload')
  }
}

export const encryptBlob = async (key: CryptoKey, blob: Blob): Promise<Blob> => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return new Blob([await encryptBytes(key, bytes)], { type: 'application/octet-stream' })
}

export const decryptBlob = async (key: CryptoKey, blob: Blob): Promise<Blob> => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return new Blob([await decryptBytes(key, bytes)], {
    type: blob.type && blob.type !== 'application/octet-stream' ? blob.type : '',
  })
}
