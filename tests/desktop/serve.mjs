import { preview } from 'vite'

// The packaged desktop app serves the SSG output without an SSR server.
const server = await preview({ configFile: false, appType: 'mpa', preview: { host: '127.0.0.1', port: 0 } })
const { port } = server.httpServer.address()
console.log(`Desktop fixture: http://127.0.0.1:${port}`)
