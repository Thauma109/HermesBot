import type { Bot, BotAccount, BotGroup, ChatMessage } from '@/types'

/**
 * Initial workspace starts empty; Hermes accounts and bots are added via Settings or Add Bot.
 */
export interface SeedData {
  groups: BotGroup[]
  bots: Bot[]
  accounts: Record<string, BotAccount>
  messages: Record<string, ChatMessage[]>
}

export function createSeed(_now = Date.now()): SeedData {
  return {
    groups: [{ id: 'g-work', name: 'Workspace' }],
    bots: [],
    accounts: {},
    messages: {}
  }
}
