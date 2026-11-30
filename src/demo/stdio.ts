// Entry point for the demo server over stdio: `node dist/demo/stdio.js`.
// --demo spawns this as a real child process, so the demo goes through the
// exact same transport, reconnect and hot-refresh paths as a user's server.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createDemoServer } from './server.js'

await createDemoServer().connect(new StdioServerTransport())
