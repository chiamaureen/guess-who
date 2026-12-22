import { RoomError } from '../room-system/handler.ts'
import { privateImageMime } from './images.ts'

export interface ImageSocket {
  read(buffer: Uint8Array): Promise<number | null>
  write(buffer: Uint8Array): Promise<number>
  close(): void
}
export interface ImageTransport {
  resolve(host: string): Promise<string[]>
  connect(address: string, host: string, signal: AbortSignal): Promise<ImageSocket>
}
export interface ExternalImage {
  url: string
  sourceSha256: string
  imageSha256: string
  mime: string
}
const maximumInput = 1048576
const hashPattern = /^[a-f0-9]{64}$/

export function trustedImageUrl(value: unknown): URL {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/.test(value)) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
  const url = new URL(value)
  const path = decodeURIComponent(url.pathname)
  if (url.protocol !== 'https:' || !['upload.wikimedia.org', 'thumb.wikimedia.org'].includes(url.hostname) || url.port || url.username || url.password || url.search || url.hash
    || !path.startsWith('/wikipedia/commons/') || /[\u0000-\u001f\u007f\\]/.test(path) || path.split('/').some(part => part === '..' || part === '.')
    || !/\.(?:jpe?g|webp)$/i.test(path) || url.href !== value) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
  return url
}

export function publicIpv4(address: string): boolean {
  const parts = address.split('.')
  if (parts.length !== 4 || parts.some(part => !/^(?:0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255)) return false
  const [first, second, third] = parts.map(Number)
  return first > 0 && first < 224 && ![10, 127].includes(first)
    && !(first === 100 && second >= 64 && second <= 127)
    && !(first === 169 && second === 254) && !(first === 172 && second >= 16 && second <= 31)
    && !(first === 192 && (second === 168 || second === 88 && third === 99 || second === 0 && [0, 2].includes(third)))
    && !(first === 198 && (second === 18 || second === 19 || second === 51 && third === 100))
    && !(first === 203 && second === 0 && third === 113)
}

export function normalizeExternalImage(input: Uint8Array, mime: string): Uint8Array {
  if (!input.length || input.length > maximumInput) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
  if (mime === 'image/webp' && privateImageMime(input) === mime) return input
  if (mime !== 'image/jpeg' || input[0] !== 255 || input[1] !== 216) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
  const parts: Uint8Array[] = [input.subarray(0, 2)]
  let position = 2
  let frame = false
  let scan = false
  while (position + 1 < input.length) {
    const start = position
    if (input[position++] !== 255) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    const marker = input[position++]
    if (marker === 217) {
      if (!frame || !scan || position !== input.length) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
      parts.push(input.subarray(start, position))
      const size = parts.reduce((total, part) => total + part.length, 0)
      if (size > 524288) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
      const output = new Uint8Array(size)
      let offset = 0
      for (const part of parts) { output.set(part, offset); offset += part.length }
      return output
    }
    if (position + 2 > input.length) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    const length = input[position] * 256 + input[position + 1]
    if (length < 2 || position + length > input.length) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    if (marker >= 224 && marker <= 239 || marker === 254) { position += length; continue }
    if (![192, 194, 196, 219, 221, 218].includes(marker)) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    if (marker === 192 || marker === 194) {
      const height = input[position + 3] * 256 + input[position + 4]
      const width = input[position + 5] * 256 + input[position + 6]
      if (frame || length < 8 || input[position + 2] !== 8 || width < 1 || height < 1 || width > 1024 || height > 1024) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
      frame = true
    }
    position += length
    if (marker === 218) {
      if (!frame) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
      scan = true
      while (position + 1 < input.length) {
        if (input[position] !== 255) position++
        else if (input[position + 1] === 0 || input[position + 1] >= 208 && input[position + 1] <= 215) position += 2
        else break
      }
    }
    parts.push(input.subarray(start, position))
  }
  throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
}

export function readImageHttp(wire: Uint8Array): { bytes: Uint8Array; mime: string } {
  const boundary = wire.findIndex((value, index) => value === 13 && wire[index + 1] === 10 && wire[index + 2] === 13 && wire[index + 3] === 10)
  if (boundary < 0 || boundary > 16384) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
  const lines = new TextDecoder().decode(wire.subarray(0, boundary)).split('\r\n')
  const status = lines.shift()?.match(/^HTTP\/1\.[01] ([0-9]{3}) [^\r\n]*$/)?.[1]
  const headers = new Map<string, string>()
  for (const line of lines) {
    const match = line.match(/^([A-Za-z0-9-]+):[ \t]*([^\r\n]*)$/)
    if (!match || headers.has(match[1].toLowerCase())) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    headers.set(match[1].toLowerCase(), match[2].trim())
  }
  if (status === '429') throw new RoomError('IMAGE_SOURCE_RATE_LIMITED')
  if (status !== '200' || headers.has('location') || headers.has('content-encoding') && headers.get('content-encoding') !== 'identity') throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
  let body = wire.subarray(boundary + 4)
  if (headers.has('transfer-encoding')) {
    if (headers.get('transfer-encoding') !== 'chunked' || headers.has('content-length')) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    const chunks = []
    let offset = 0
    let total = 0
    let complete = false
    while (offset < body.length) {
      const end = body.findIndex((value, index) => index >= offset && value === 13 && body[index + 1] === 10)
      const text = new TextDecoder().decode(body.subarray(offset, end))
      if (end < offset || text.length > 8 || !/^[0-9a-f]+$/i.test(text)) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
      const length = Number.parseInt(text, 16)
      offset = end + 2
      if (!length) { if (offset + 2 !== body.length || body[offset] !== 13 || body[offset + 1] !== 10) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE'); complete = true; break }
      total += length
      if (total > maximumInput || offset + length + 2 > body.length || body[offset + length] !== 13 || body[offset + length + 1] !== 10) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
      chunks.push(body.subarray(offset, offset + length)); offset += length + 2
    }
    if (!complete) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    body = new Uint8Array(total)
    let cursor = 0
    for (const chunk of chunks) { body.set(chunk, cursor); cursor += chunk.length }
  } else {
    const length = headers.get('content-length')
    if (!length || !/^[0-9]+$/.test(length) || Number(length) !== body.length) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
  }
  const mime = headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? ''
  if (body.length > maximumInput || !['image/jpeg', 'image/webp'].includes(mime)) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
  return { bytes: body, mime }
}

export async function fetchExternalImage(image: ExternalImage, transport: ImageTransport, timeout = 12000): Promise<{ bytes: Uint8Array; mime: string }> {
  let socket: ImageSocket | undefined
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort(); socket?.close() }, timeout)
  const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new RoomError('IMAGE_SOURCE_TIMEOUT')), { once: true }))
  const operation = async () => {
    const url = trustedImageUrl(image.url)
    if (!hashPattern.test(image.sourceSha256) || !hashPattern.test(image.imageSha256)) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    const addresses = await transport.resolve(url.hostname)
    if (!addresses.length || !addresses.every(publicIpv4) || controller.signal.aborted) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    socket = await transport.connect(addresses[0], url.hostname, controller.signal)
    if (controller.signal.aborted) { socket.close(); throw new RoomError('IMAGE_SOURCE_TIMEOUT') }
    const request = new TextEncoder().encode(`GET ${url.pathname} HTTP/1.1\r\nHost: ${url.hostname}\r\nUser-Agent: GuessWhoImageProxy/1.0 (https://github.com/chiamaureen/guess-who)\r\nAccept: image/jpeg,image/webp\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`)
    let sent = 0
    while (sent < request.length) { const written = await socket.write(request.subarray(sent)); if (written < 1) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE'); sent += written }
    const chunks = []
    let total = 0
    while (true) {
      const buffer = new Uint8Array(16384)
      const size = await socket.read(buffer)
      if (size === null) break
      if (size < 1 || (total += size) > maximumInput + 65536) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
      chunks.push(buffer.subarray(0, size))
    }
    const wire = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { wire.set(chunk, offset); offset += chunk.length }
    const response = readImageHttp(wire)
    const digest = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)), byte => byte.toString(16).padStart(2, '0')).join('')
    if (response.mime !== image.mime || await digest(response.bytes) !== image.sourceSha256) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    const bytes = normalizeExternalImage(response.bytes, response.mime)
    if (await digest(bytes) !== image.imageSha256) throw new RoomError('IMAGE_SOURCE_UNAVAILABLE')
    return { bytes, mime: response.mime }
  }
  try { return await Promise.race([operation(), aborted]) }
  catch (error) { throw error instanceof RoomError ? error : new RoomError('IMAGE_SOURCE_UNAVAILABLE') }
  finally { clearTimeout(timer); socket?.close() }
}

export function createExternalImageLoader(transport: ImageTransport) {
  const cache = new Map<string, { value: { bytes: Uint8Array; mime: string }; expires: number }>()
  const pending = new Map<string, Promise<{ bytes: Uint8Array; mime: string }>>()
  return async (image: ExternalImage) => {
    trustedImageUrl(image.url)
    const key = JSON.stringify([image.url, image.sourceSha256, image.imageSha256, image.mime])
    const saved = cache.get(key)
    if (saved && saved.expires > Date.now()) return saved.value
    if (pending.has(key)) return pending.get(key)!
    if (pending.size >= 2) throw new RoomError('IMAGE_SOURCE_RATE_LIMITED')
    const operation = fetchExternalImage(image, transport).then(value => {
      if (cache.size >= 8) cache.delete(cache.keys().next().value!)
      cache.set(key, { value, expires: Date.now() + 60000 })
      return value
    }).finally(() => pending.delete(key))
    pending.set(key, operation)
    return operation
  }
}
