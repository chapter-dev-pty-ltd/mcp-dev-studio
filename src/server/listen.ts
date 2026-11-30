// Start the studio on the first free port from `first`, trying 20 in a row.
import type { Server } from 'node:http'

interface Listener {
  listen(port: number, host: string, cb: (err?: Error) => void): Server
}

export async function listenFrom(make: (port: number) => Listener, first: number, tries = 20): Promise<{ server: Server; port: number } | undefined> {
  for (let port = first; port < first + tries; port++) {
    // Express 5 calls listen's callback on errors too (a busy port included), so check for one.
    const server = await new Promise<Server | undefined>((ok) => {
      const s = make(port).listen(port, '127.0.0.1', (err?: Error) => ok(err ? undefined : s))
    })
    if (server) return { server, port }
  }
  return undefined
}
