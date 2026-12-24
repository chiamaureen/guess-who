// One bucket per distinct set of topic memberships, never one row per identity.
interface Inventory {
  cycleTopics?: string[]
  topics: { id: string; name: string; active: boolean }[]
  buckets: { mask: number; count: number }[]
}

export interface SelectionInput {
  starter: 'A' | 'B'
  systemTopicId?: string | null
  round: number
  turn: 'A' | 'B' | null
  picks: Partial<Record<'A' | 'B', string>>
  inventory: Inventory
}

function planner({ topics, buckets, cycleTopics = [] }: Inventory, rounds: number) {
  if (![8, 10].includes(topics.length)) throw new Error('Unexpected competition topic count')
  const bits = topics.map((_, index) => 1 << index)
  // Hall's condition: every subset of topics must have at least as many
  // distinct people in its union as the number of slots assigned to it.
  const union = Array.from({ length: 1 << bits.length }, (_, subset) =>
    buckets.reduce((sum, bucket) => sum + ((bucket.mask & subset) ? bucket.count : 0), 0))
  const total = union[union.length - 1]
  const groups = topics.map(({ name, active }, i) => {
    const available = union[bits[i]]
    const eligibility = !active ? 'disabled' : !available ? 'empty' : available === 1 ? 'random' : 'team'
    return { name, available, eligibility }
  })

  const initialCycle = topics.reduce((mask, topic, i) => cycleTopics.includes(topic.id) ? mask | bits[i] : mask, 0)
  const locked = new Set<string>()
  const witness: number[] = []
  const cycles: number[] = []
  const failed = new Set<string>()
  function schedule(prefix: number[], step: number, used: number, round: number, demand: number[]): boolean {
    if (step === rounds * 3) return true
    const key = [step, used, round, ...demand].join(',')
    if (step >= prefix.length && failed.has(key)) return false
    const quota = step % 3 === 2 ? 1 : 2
    const remaining = union.map((count, subset) =>
      count - demand.reduce((sum, n, i) => sum + ((bits[i] & subset) ? n : 0), 0))
    // Additional slots for a topic must fit every subset that includes it.
    const room = bits.map(bit => remaining.reduce((min, n, subset) =>
      (subset & bit) ? Math.min(min, n) : min, 15))
    const eligible = bits.filter((bit, i) => !(round & bit) && room[i] >= quota)
    const fresh = eligible.filter(bit => !(used & bit))
    // Preserve unused singletons for the random slot when only repeat
    // topics can supply the two team picks.
    const reserve = quota === 2 && bits.some((bit, i) => !(used & bit) && room[i] === 1)
    if (step === prefix.length - 1 && fresh.length && (used & prefix[step])) {
      locked.add(topics[bits.indexOf(prefix[step])].id)
    }
    const cycle = fresh.length || reserve ? used : 0
    for (const bit of fresh.length ? fresh : eligible) {
      if (step < prefix.length && bit !== prefix[step]) continue
      const next = [...demand]
      next[bits.indexOf(bit)] += quota
      witness[step] = bit
      cycles[step] = cycle | bit
      if (schedule(prefix, step + 1, cycle | bit, quota === 1 ? 0 : round | bit, next)) return true
    }
    if (step >= prefix.length) failed.add(key)
    return false
  }

  const feasible = (ids: string[]) => total >= rounds * 5 &&
    schedule(ids.map(id => bits[topics.findIndex(topic => topic.id === id)]), 0, initialCycle, 0, bits.map(() => 0))
  return { total, groups, feasible, witness, union, cycles, locked }
}

export function competitionCapacity(inventory: Inventory) {
  // Capacity describes a fresh match, independent of the current match's cycle.
  const { total, groups, feasible } = planner({ ...inventory, cycleTopics: [] }, 3)
  const canStart = feasible([])
  const reason = canStart ? '' : total < 15
    ? `尚有 ${total} 位不同人物，至少需要 15 位。`
    : '現有主題無法排出三回合，每回合需要三個不同主題，分別提供 2、2、1 位不重複人物。'
  return { total, groups, canStart, reason }
}

export function selectionBoard({ round, starter, turn, picks, inventory, systemTopicId = null }: SelectionInput) {
  const { groups, feasible, locked } = planner(inventory, 4 - round)
  const options = inventory.topics.map(({ id, name }, i) => {
    const pickedBy = picks.A === id ? 'A' : picks.B === id ? 'B' : null
    const { eligibility } = groups[i]
    let reason = ''
    if (pickedBy) reason = '本回合已選'
    else if (id === systemTopicId) reason = '系統抽選'
    else if (eligibility === 'disabled') reason = '未開放'
    else if (eligibility === 'empty') reason = '無可用人物'
    else if (eligibility === 'random') reason = '僅供隨機'
    else if (!turn) reason = '已完成選擇'
    else if (!feasible([...Object.values(picks), id])) reason = locked.has(id) ? '本輪已使用' : '無法排滿剩餘回合'
    return { id, name, pickedBy, reason }
  })
  return { round, starter, turn, options, systemTopicId }
}

function shuffled<T>(values: T[]) {
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[values[i], values[j]] = [values[j], values[i]]
  }
  return values
}

// Keep a feasible assignment for all remaining rounds, but persist only five slots.
// A membership mask is interchangeable with any other person in the same bucket.
export function prepareRound({ inventory, picks, round }: SelectionInput, second: string) {
  const { feasible, witness, union, cycles } = planner(inventory, 4 - round)
  const prefix = [...Object.values(picks), second]
  const third = shuffled(inventory.topics.map(t => t.id)).find(id => feasible([...prefix, id]))
  if (!third) throw new Error('No feasible third topic')
  const slots = witness.flatMap((bit, i) => i % 3 === 2 ? [bit] : [bit, bit])
  // Removing a person must leave enough people for every subset of pending slots.
  const slack = union.map((count, subset) => count - slots.filter(bit => bit & subset).length)
  const counts = new Map(inventory.buckets.map(b => [b.mask, b.count]))
  const plan = slots.slice(0, 5).map(bit => {
    const masks = inventory.buckets.filter(b => b.mask & bit).map(b => b.mask)
    const mask = shuffled(masks).find(m => counts.get(m) && slack.every((n, subset) =>
      n > 0 || !(subset & m) || !!(subset & bit)))
    if (!mask) throw new Error('No feasible membership bucket')
    counts.set(mask, counts.get(mask)! - 1)
    for (let i = 0; i < slack.length; i++) {
      if ((i & mask) && !(i & bit)) slack[i]--
    }
    return { topic_id: inventory.topics[Math.log2(bit)].id, mask }
  })
  const cycle_topics = inventory.topics.filter((_, i) => cycles[2] & (1 << i)).map(t => t.id)
  return { plan: shuffled(plan), cycle_topics }
}
