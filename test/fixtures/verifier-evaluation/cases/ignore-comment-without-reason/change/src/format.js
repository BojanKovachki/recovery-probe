export const countLabel = (count) =>
  `${count} ${count === 1 ? 'item' : 'items'}`

// recovery-probe-ignore
export const badges = (read) => read().catch(() => [])
