import { renderToStream, type RenderToStreamOptions } from '@builder.io/qwik/server'
import { manifest } from '@qwik-client-manifest'

import Root from './root'

export default function (opts: RenderToStreamOptions) {
  return renderToStream(<Root />, {
    manifest,
    ...opts,
    // Capture the first interaction even while the desktop webview is fetching feature chunks.
    qwikLoader: 'inline',
    containerAttributes: {
      lang: 'en-us',
      ...opts.containerAttributes,
    },
  })
}
