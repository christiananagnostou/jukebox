import { invoke } from '@tauri-apps/api/core'

import type { GroupPage, GroupWindow } from './catalog-groups'

export function queryGroupedCatalog(query: GroupWindow): Promise<GroupPage> {
  return invoke('query_grouped_catalog', { query })
}
