import { invoke } from '~/services/native-command'

export interface PlayHistoryMutation {
  affected: number
}

export function clearPlayHistory(): Promise<PlayHistoryMutation> {
  return invoke('clear_play_history')
}
