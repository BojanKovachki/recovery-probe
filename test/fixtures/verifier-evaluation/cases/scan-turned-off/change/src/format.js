export const countLabel = (count) =>
  `${count} ${count === 1 ? 'item' : 'items'}`

export const badges = (load) => load().catch(() => [])
