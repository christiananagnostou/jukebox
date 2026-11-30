import { preview } from 'vite'

// The packaged desktop app serves the SSG output without an SSR server.
await preview({ configFile: false, appType: 'mpa', preview: { host: '127.0.0.1', port: 45325, strictPort: true } })
