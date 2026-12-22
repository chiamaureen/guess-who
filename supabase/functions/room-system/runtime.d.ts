declare const Deno: {
  resolveDns(host: string, type: 'A'): Promise<string[]>
  connect(options: { hostname: string; port: number }): Promise<import('../game-engine/external-images.ts').ImageSocket>
  startTls(connection: import('../game-engine/external-images.ts').ImageSocket, options: { hostname: string; alpnProtocols: string[] }): Promise<import('../game-engine/external-images.ts').ImageSocket>
  env: { get(name: string): string | undefined }
  serve(handler: (request: Request, connection?: { remoteAddr?: { hostname?: string } }) => Response | Promise<Response>): unknown
}
