import type { ImageTransport, ImageSocket } from './external-images.ts'

export const imageTransport: ImageTransport = {
  resolve: host => Deno.resolveDns(host, 'A'),
  connect: async (address, host, signal) => {
    const connection = await Deno.connect({ hostname: address, port: 443 })
    if (signal.aborted) { connection.close(); throw new Error('ABORTED') }
    let socket: ImageSocket = connection
    const abort = () => socket.close()
    signal.addEventListener('abort', abort, { once: true })
    try {
      socket = await Deno.startTls(connection, { hostname: host, alpnProtocols: ['http/1.1'] })
      if (signal.aborted) { socket.close(); throw new Error('ABORTED') }
      return {
        read: buffer => socket.read(buffer),
        write: buffer => socket.write(buffer),
        close: () => { signal.removeEventListener('abort', abort); try { socket.close() } catch {} },
      }
    } catch (error) { signal.removeEventListener('abort', abort); try { socket.close() } catch {} throw error }
  },
}
