import type { HermesGroupChat } from '@shared/ipc'
import { arr, obj, str, type JsonRecord } from './hermesDashboard'

// Desktop mirrors a bounded projection under the default Profile. The mirror
// can contain other machines' rooms on older installs. Match the gateway's
// installation first, or a served non-default profile if there is no ID.
export function classicGroupChats(result: JsonRecord): HermesGroupChat[] | undefined {
  const profiles = arr(result.profiles).map(obj).filter(row => !row.unserved)
  const owner = profiles.find(row => row.name === 'default')
  const snapshot = obj(obj(owner?.ui_meta)['hermes-bots-groups'])
  // An empty mirror can receive its first room after the app starts.
  // Only a missing or invalid room map means this source is unavailable.
  if (!snapshot.rooms || typeof snapshot.rooms !== 'object' || Array.isArray(snapshot.rooms)) return undefined
  const legacy = Number(snapshot.version || 0) < 3
  const deleted = obj(snapshot.deleted)
  const served = new Set(profiles.flatMap(row => [row.name, ...arr(row.previous_names)]).map(str))
  const installation = str(result.install_id)

  return Object.entries(obj(snapshot.rooms)).flatMap(([key, raw]) => {
    const room = obj(raw)
    if (obj(room.engine).kind === 'gateway' || !arr(room.log).length) return []
    const byId = !legacy && key.startsWith('id:')
    const name = legacy ? key : str(room.name).trim() || (key.startsWith('name:') ? key.slice(5) : '')
    // v1 used wall-clock timestamps for deletions, not comparable revisions.
    const removed = Number(snapshot.version) >= 2 ? Number(deleted[key]) : 0
    if (!name || (Object.hasOwn(deleted, key) && (byId || removed >= Number(room.revision || 0)))) return []
    const members = arr(room.members).map(obj).filter(member => str(member.name))
    const hosted = members.some(member => {
      const profile = str(member.name)
      return installation && str(member.installId)
        ? installation === member.installId
        : profile !== 'default' && served.has(profile)
    })
    if (!hosted) return []

    const recentMessages = arr(room.log).flatMap((value, index) => {
      const entry = obj(value)
      const from = obj(entry.from)
      const text = str(entry.text) || (arr(entry.images).length ? '[图片]' : '')
      if (!text) return []
      const author = from.kind === 'user' ? '我' : str(from.name) || 'Bot'
      const createdAt = typeof entry.at === 'number' && entry.at > 0 && entry.at < 8.64e15 ? entry.at : undefined
      return [{ seq: index + 1, author, text, createdAt }]
    })

    // A slash is outside the gateway's room ID alphabet. These rows must
    // never be routed to groups.log, even if a live room has the same name.
    return [{
      profile: 'default', roomId: 'classic/' + key, name, recentMessages,
      updatedAt: recentMessages.at(-1)?.createdAt,
      members: members.map((member, index) => ({
        id: String(index), profile: str(member.name),
        name: str(member.display_name) || str(member.handle) || str(member.name)
      }))
    }]
  })
}
