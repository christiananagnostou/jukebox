import { invoke } from '~/services/native-command'

import type { GroupPage, GroupWindow } from './catalog-groups'

export function queryGroupedCatalog(query: GroupWindow): Promise<GroupPage> {
  return invoke('query_grouped_catalog', { query })
}
