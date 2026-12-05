import { invoke as nativeInvoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core'

import type { NativeCommand } from './native-commands'

export const invoke: <T>(command: NativeCommand, args?: InvokeArgs, options?: InvokeOptions) => Promise<T> =
  nativeInvoke
