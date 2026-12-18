import type { Browser, BrowserContext, Page } from 'playwright'

// Tool discovery and non-browser checks work without the optional peer.
export async function loadChromium() {
  try {
    return (await import('playwright')).chromium
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND' ||
      !(error as Error).message.includes("Cannot find package 'playwright'")
    )
      throw error
    throw new Error(
      'Browser checks need Playwright. Run npm install --save-dev recovery-probe playwright && npx playwright install chromium in the project, then restart the server from that directory.',
      { cause: error },
    )
  }
}

/** Where to open the page and the login state to open it with. */
export interface BrowserSession {
  pageUrl: string
  storageState?: string
  headless?: boolean
  startupTimeoutMs?: number
}

export async function openWeb(
  config: BrowserSession,
): Promise<{ browser: Browser; context: BrowserContext; page: Page }> {
  const url = new URL(config.pageUrl)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error('pageUrl must be HTTP(S), without embedded credentials')
  const chromium = await loadChromium()
  const browser = await chromium.launch({ headless: config.headless !== false })
  try {
    const context = await browser.newContext({
      serviceWorkers: 'block',
      ...(config.storageState ? { storageState: config.storageState } : {}),
    })
    const page = await context.newPage()
    await page.goto(config.pageUrl, {
      waitUntil: 'domcontentloaded',
      timeout: config.startupTimeoutMs ?? 30000,
    })
    return { browser, context, page }
  } catch (error) {
    await browser.close()
    throw error
  }
}
