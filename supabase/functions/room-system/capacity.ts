// One bucket per distinct set of topic memberships, never one row per identity.
interface Inventory {
  topics: { name: string; active: boolean }[]
  buckets: { mask: number; count: number }[]
}

export function competitionCapacity({ topics, buckets }: Inventory) {
  if (topics.length !== 8) throw new Error('Unexpected competition topic count')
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

  const failed = new Set<string>()
  function schedule(step: number, used: number, round: number, demand: number[]): boolean {
    if (step === 9) return true
    const key = [step, used, round, ...demand].join(',')
    if (failed.has(key)) return false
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
    const cycle = fresh.length || reserve ? used : 0
    for (const bit of fresh.length ? fresh : eligible) {
      const next = [...demand]
      next[bits.indexOf(bit)] += quota
      if (schedule(step + 1, cycle | bit, quota === 1 ? 0 : round | bit, next)) return true
    }
    failed.add(key)
    return false
  }

  const canStart = total >= 15 && schedule(0, 0, 0, bits.map(() => 0))
  const reason = canStart ? '' : total < 15
    ? `尚有 ${total} 位不同人物，至少需要 15 位。`
    : '現有主題無法排出三回合，每回合需要三個不同主題，分別提供 2、2、1 位不重複人物。'
  return { total, groups, canStart, reason }
}
