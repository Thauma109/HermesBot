import type { HermesModelOption } from '@shared/ipc'
import { displayKey } from '@/components/sidebar/sidebarSources'
import type { SelectOption } from '@/components/ui/Select'

export const modelKey = ({ provider, id }: HermesModelOption) => JSON.stringify([provider ?? '', id])

export function providerModelGroups(models: Iterable<HermesModelOption>, unscopedLabel?: string) {
  const groups = new Map<string, { id: string; label: string; options: SelectOption[] }>()
  const reserved = new Set<string>()
  const repeated = new Set<string>()
  for (const model of models) {
    if (!model.id || (!model.provider && !unscopedLabel)) continue
    const key = model.provider || ''
    let group = groups.get(key)
    if (!group) {
      const label = key ? displayKey(model.root || '') || displayKey(key) : displayKey(unscopedLabel!)
      if (reserved.has(label)) repeated.add(label)
      reserved.add(label)
      group = { id: key, label, options: [] }
      groups.set(key, group)
    }
    group.options.push({ value: modelKey(model), label: model.id })
  }
  // Reserve all configured names first, including names that look like a generated label.
  for (const group of groups.values()) {
    if (group.id && repeated.has(group.label)) {
      const base = group.label + ' · ' + displayKey(group.id)
      let label = base
      for (let n = 2; reserved.has(label); n++) label = base + ' #' + n
      reserved.add(label)
      group.label = label
    }
    for (const option of group.options) option.selectedLabel = option.label + ' · ' + group.label
  }
  return [...groups.values()]
}
