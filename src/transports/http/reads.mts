import type { Page, Request } from 'playwright'
import { pageIdentity } from '../../core/urls.mjs'

/** Methods a read can use: POST for reads like searches and batch lookups. */
export const READ_METHODS = ['GET', 'POST'] as const
export type ReadMethod = (typeof READ_METHODS)[number]

export const isReadMethod = (value: unknown): value is ReadMethod =>
  READ_METHODS.includes(value as ReadMethod)

export function isReadRequest(
  request: Request,
  page: Page,
  endpoint?: string,
  method: ReadMethod = 'GET',
) {
  if (
    request.method() !== method ||
    !['fetch', 'xhr'].includes(request.resourceType())
  )
    return false
  try {
    return (
      request.frame() === page.mainFrame() &&
      (!endpoint || pageIdentity(request.url()) === endpoint)
    )
  } catch {
    return false
  }
}
