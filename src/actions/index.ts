import type { ActionHandler } from 'deepspace/worker'
import type { Env } from '../../worker'
import { billActions } from './bill-actions'

/** Every POST /api/actions/<name>. See bill-actions.ts for the trust model. */
export const actions: Record<string, ActionHandler<Env>> = {
  ...billActions,
}
