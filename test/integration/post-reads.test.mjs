import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chromium } from 'playwright'
import { discoverHttp } from '../../dist/workflows/discover/http.mjs'
import { checkDesktop } from '../../dist/desktop.mjs'
import { listen } from '../helpers/ports.mjs'

// A screen that loads its list with a POST search, as many APIs do. `?retries=1` makes it try once more.
const page = `<!doctype html><meta charset="utf-8"><main><h1>Search</h1><section id="content"></section></main><script>
  const retries=Number(new URLSearchParams(location.search).get('retries')||0);let failures=0;
  const content=document.querySelector('#content');
  function load(){fetch('/api/search',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({q:'all'})})
    .then(r=>{if(!r.ok)throw Error();return r.json()})
    .then(items=>{content.innerHTML='<ul>'+items.map(i=>'<li>'+i+'</li>').join('')+'</ul>'})
    .catch(()=>{if(failures++<retries){setTimeout(load,30);return}content.textContent='No items'})}
  load();
  </script>`

test(
  'discover and check fail a read sent as a POST',
  { timeout: 300000 },
  async () => {
    const server = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      if (req.method === 'POST' && req.url === '/api/search') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(['Item 0', 'Item 1', 'Item 2', 'Item 3']))
        return
      }
      if (
        req.method === 'GET' &&
        (req.url === '/' || req.url.startsWith('/?'))
      ) {
        res.setHeader('Content-Type', 'text/html')
        res.end(page)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const base = `http://127.0.0.1:${await listen(server)}`
    const endpoint = base + '/api/search'
    const browser = await chromium.launch()
    const tab = await browser.newPage()
    try {
      await tab.goto(base + '/')
      const discovered = await discoverHttp(tab, {
        endpoint,
        method: 'POST',
        faults: ['http-error'],
        times: 1,
        repeats: 1,
        settleMs: 200,
        baselineTimeoutMs: 1200,
        recoveryTimeoutMs: 1600,
      })
      assert.equal(discovered.error, undefined, JSON.stringify(discovered))
      assert.equal(discovered.findings[0].kind, 'suspected-defect')
      assert.deepEqual(
        discovered.coverage.find((c) => c.endpoint === endpoint),
        {
          method: 'POST',
          endpoint,
          supported: true,
          tested: true,
          reason: undefined,
        },
      )
      assert.match(discovered.limitation, /^Synthetic POST /)

      /** @type {import('../../dist/desktop.mjs').DesktopConfig} */
      const config = {
        pageUrl: base + '/',
        endpoint,
        method: 'POST',
        readySelector: '#content ul',
        recovery: 'automatic',
        timeoutMs: 800,
        faults: ['http-error'],
      }
      const lost = await checkDesktop(tab, config)
      assert.equal(lost.method, 'POST')
      assert.equal(lost.results[0].applied, 1)
      assert.equal(lost.results[0].code, 'RECOVERY_NOT_OBSERVED')
      // Left at GET, the check never sees the read, so it has no healthy baseline.
      const { method: _, ...getConfig } = config
      const asGet = await checkDesktop(tab, getConfig)
      assert.equal(asGet.results[0].code, 'BASELINE_FAILED')
      assert.match(asGet.results[0].reason, /no successful response/)

      await tab.goto(base + '/?retries=1')
      const recovered = await checkDesktop(tab, config)
      assert.equal(
        recovered.results[0].outcome,
        'pass',
        JSON.stringify(recovered),
      )
      assert.ok(recovered.results[0].successfulResponsesAfterFault > 0)
    } finally {
      await browser.close()
      await new Promise((r) => server.close(r))
    }
  },
)
