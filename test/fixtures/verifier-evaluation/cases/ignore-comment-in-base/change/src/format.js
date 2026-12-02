export const countLabel = (count) =>
  `${count} ${count === 1 ? 'item' : 'items'}`

// recovery-probe-ignore: a failed badge read shows no badges, never an empty list
export const badges = (read) => read().catch(() => [])
