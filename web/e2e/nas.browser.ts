import { expect, test, type Locator, type Page } from '@playwright/test'
import type { ControlConfig, DeviceTraffic, Diagnostics, Overview, ProfileOverlay, TrafficConnections } from '../src/types'

const initialConfig: ControlConfig = {
  schema_version: 1,
  revision: 'initial',
  gateway: { mode: 'same_lan', interface: 'eth0', lan_ip: '192.168.50.241', lan_prefix_len: 24, upstream_interface: 'eth0' },
  dhcp: { enabled: false, range_start: '', range_end: '', lease_time: '12h', domain: 'lan', bypass_gateway: '192.168.50.1', bypass_dns: [] },
  dns: { listen: '192.168.50.241', upstream: '127.0.0.1#1053', ipv6: false },
  mihomo: { store_fake_ip: true, sniffer_enabled: false },
  transparent: { mode: 'tun', tun_stack: 'mixed', strict_route: false, tun_ipv6: 'off' },
  local_system_proxy: { enabled: false },
  lan_proxy: { enabled: true, socks_port: 7891 },
  device_policy: { enabled: false, protected_ipv4: [] },
}

const overview: Overview = {
  schema_version: 1, revision: initialConfig.revision, topology: 'same_lan', drift: false, warnings: [],
  status: {
    gateway: 'running', runtime_state: 'active', interface: 'eth0', lan_ip: '192.168.50.241', data_plane: 'tun_iif',
    routing: 'applied', dhcp: 'stopped', dhcp_enabled: false, dns: 'running', mihomo: 'running', tun: 'ready',
    forwarding: 'enabled', dns_ipv6: false, tun_ipv6_requested: 'off', ipv6_packet: 'disabled', native_ipv6_available: false, client_count: 0,
  },
  doctor: [], doctor_healthy: true, leases: [], policies: [], providers: { proxy_providers: [], rule_providers: [] },
  recovery: { stage: 'idle', required: false },
  sleep_prevention: { enabled: false, active: false },
  ui_preferences: { schema_version: 1, language: 'zh-Hans' },
}

async function stubNAS(page: Page, conflict = false) {
  let config = initialConfig
  let operationID: string | null = null
  let operationKind = 'apply-runtime-settings'
  const writes: string[] = []
  let sample = 0
  const requests: { revision: string | null; key: string | null }[] = []
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === '/api/v1/events') return route.fulfill({ status: 204 })
    if (path === '/api/v1/device-traffic') {
      sample += 1
      const traffic: DeviceTraffic = {
        schema_version: 1, revision: config.revision, scope: 'active_sessions', sampled_at: new Date().toISOString(),
        gateway_rates: { upload: sample * 850_000, download: sample * 2_400_000 },
        gateway_local: {
          ip: '192.168.50.241', mac: '', online: true, identity_source: 'gateway_local',
          upload: 0, download: 0, upload_rate: 0, download_rate: 0, active_connections: 0,
        },
        devices: [], totals: { devices: 0, active_connections: 0, upload: 0, download: 0, upload_rate: 0, download_rate: 0 },
        unidentified_device_connections: 0, unclassified_connections: 0, unmatched_connections: 0,
      }
      return route.fulfill({ json: traffic })
    }
    if (request.method() !== 'GET') {
      writes.push(path)
      if (path === '/api/v1/config/runtime/apply') {
        const key = await request.headerValue('Idempotency-Key')
        requests.push({ revision: await request.headerValue('If-Match'), key })
        if (conflict) {
          config = { ...config, revision: 'external' }
          return route.fulfill({ status: 409, json: { error: { code: 'revision_conflict', message: 'Fixture revision conflict' } } })
        }
        config = { ...request.postDataJSON(), revision: 'applied' }
        operationID = key
        operationKind = 'apply-runtime-settings'
        return route.fulfill({ status: 202, json: { id: key, kind: 'apply-runtime-settings', state: 'running' } })
      }
      if (path === '/api/v1/gateway/stop' || path === '/api/v1/gateway/reload') {
        operationID = await request.headerValue('Idempotency-Key')
        operationKind = path.split('/').at(-1)!
        return route.fulfill({ status: 202, json: { id: operationID, kind: operationKind, state: 'running' } })
      }
      return route.fulfill({ status: 405, json: {} })
    }
    if (path.startsWith('/api/v1/operations/')) {
      if (!operationID || path !== `/api/v1/operations/${operationID}`) return route.fulfill({ status: 404, json: {} })
      return route.fulfill({ json: {
        id: operationID, kind: operationKind, state: 'succeeded',
        config_revision: config.revision, gateway_restarted: true,
      } })
    }
    const data: Record<string, unknown> = {
      '/api/product': { platform: 'qnap', name: 'OpenSurge for QNAP', network_driver: 'qnet', host_takeover: true, experimental: false },
      '/api/v1/overview': { ...overview, revision: config.revision },
      '/api/v1/config': config,
      '/api/v1/network/defaults': { gateway_ipv4: '192.168.50.241', lan_prefix_len: 24, snapshot: { interface: 'eth0', router: '192.168.50.1', dns: [] } },
      '/api/v1/network/dns-runtime': { configured: true, listen: '192.168.50.241:53', gateway_upstream: '127.0.0.1#1053', resolver_upstreams: ['192.168.50.1'] },
      '/api/v1/qnap-host-routing': { supported: true, host_ipv4: '192.168.50.240', desired: false, enabled: false, dns_mode: 'auto', protect_tailscale: true },
      '/api/v1/sources': { revision: config.revision, sources: [] },
      '/api/v1/profile-overlay': {
        schema_version: 1, revision: config.revision, yaml: '', desired: false, applied: false, validation: '',
        document: {
          schema_version: 1, enabled: false, rules: { prepend: [], append_before_match: [] },
          proxies: { add: [], replace: [] }, proxy_providers: { add: {}, replace: {} },
          proxy_groups: { add: [], replace: [], patch: [] }, rule_providers: { add: {}, replace: {} },
          dns: { merge: {}, append: {} },
        },
      } satisfies ProfileOverlay,
      '/api/v1/traffic-connections': { connections: [] } satisfies TrafficConnections,
      '/api/v1/diagnostics': {
        schema_version: 1, revision: config.revision, connections: { upload_total: 0, download_total: 0, connections: [] },
        logs: {}, operations: [], recovery: overview.recovery,
      } satisfies Diagnostics,
      '/api/v1/policies': { groups: [] },
      '/api/v1/proxy-health': { schema_version: 1, test_url: '', proxies: [] },
      '/api/v1/operations': { operations: [] },
    }
    return route.fulfill({ status: path in data ? 200 : 404, json: data[path] ?? {} })
  })
  return { writes, requests }
}

async function expectAlignedCards(cards: Locator, count: number, columns?: number, equalRows = false) {
  await expect(cards).toHaveCount(count)
  const boxes = await cards.evaluateAll(elements => elements.map(element => {
    const { x, y, width, height } = element.getBoundingClientRect()
    return { x, y, width, height }
  }))
  if (columns !== undefined) expect(new Set(boxes.map(box => box.x)).size).toBe(columns)
  for (const box of boxes) {
    expect(Math.abs(box.width - boxes[0].width)).toBeLessThanOrEqual(1)
    for (const peer of boxes.filter(peer => equalRows || peer.y === box.y)) {
      expect(Math.abs(box.height - peer.height)).toBeLessThanOrEqual(1)
    }
  }
}

async function expectNoPageOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)
}

for (const [width, columns] of [[320, 1], [390, 2], [768, 2], [1024, 2], [1440, 4]]) {
  test(`NAS card hierarchy at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await stubNAS(page)
    await page.goto('/dashboard')
    await expect(page.getByRole('heading', { name: 'QNAP 网关总览' })).toBeVisible()
    await expectAlignedCards(page.getByRole('region', { name: '网关运行概览' }).locator('article'), 4, columns)
    await expectNoPageOverflow(page)

    await page.goto('/network')
    await expectAlignedCards(page.getByRole('region', { name: 'DNS 实际运行状态' }).locator('article'), 4)
    await expectAlignedCards(page.locator('.ui-card-grid--settings > .ui-setting-card'), 4, undefined, true)
    await expectNoPageOverflow(page)
    const height = await page.getByRole('spinbutton', { name: 'LAN SOCKS 端口' }).evaluate(control => control.getBoundingClientRect().height)
    expect(height).toBeGreaterThanOrEqual(width <= 860 ? 44 : 40)

    await page.goto('/sources')
    await expectAlignedCards(page.locator('.ui-import-card'), 2, width >= 768 ? 2 : 1, true)
    await expectNoPageOverflow(page)
  })
}

test('mobile drawer contains keyboard focus and returns it on Escape', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await stubNAS(page)
  await page.goto('/dashboard')
  const open = page.getByRole('button', { name: '打开导航' })
  await expect(page.locator('#main-navigation')).toBeHidden()
  await open.press('Enter')
  const drawer = page.getByRole('dialog', { name: '主导航' })
  const close = drawer.getByRole('button', { name: '关闭导航' })
  await expect(close).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(drawer.getByRole('link', { name: 'GitHub' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(close).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await expect(open).toBeFocused()
})

for (const [label, action, confirmLabel] of [
  ['停止网关', 'stop', '确认停止'],
  ['重启网关', 'reload', '确认重启'],
]) {
  test(`NAS ${action} only submits after confirmation`, async ({ page }) => {
    const { writes } = await stubNAS(page)
    await page.goto('/dashboard')
    const trigger = page.getByRole('button', { name: label, exact: true })
    const dialog = page.getByRole('dialog', { name: `${label}？` })
    await trigger.click()
    await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused()
    expect(writes).toEqual([])
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(trigger).toBeFocused()
    expect(writes).toEqual([])
    await trigger.click()
    await dialog.getByRole('button', { name: confirmLabel }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('complementary', { name: '当前操作进度' }).getByText('后台操作已完成')).toBeVisible()
    await expect(trigger).toBeEnabled()
    expect(writes).toEqual([`/api/v1/gateway/${action}`])
  })
}

test('diagnostics keeps read failures separate from legitimate empty results', async ({ page }) => {
  await stubNAS(page)
  let fail = true
  await page.route('**/api/v1/diagnostics', route => fail
    ? route.fulfill({ status: 503, json: { error: { message: 'Fixture diagnostics unavailable' } } })
    : route.fallback())
  await page.goto('/diagnostics')
  await expect(page.getByRole('alert').filter({ hasText: '诊断数据暂不可用' })).toContainText('Fixture diagnostics unavailable')
  await expect(page.getByText('暂无日志', { exact: true })).toHaveCount(0)
  await expect(page.getByText('0 条活动连接', { exact: true })).toHaveCount(0)
  fail = false
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByText('0 条活动连接', { exact: true })).toBeVisible()
  await expect(page.getByText('暂无日志', { exact: true })).toBeVisible()
  await expect(page.getByText('诊断数据暂不可用', { exact: true })).toHaveCount(0)
})

test('mobile traffic exposes every filter, recovers search results and keeps detail focus inside', async ({ page }) => {
  await stubNAS(page)
  await page.route('**/api/v1/traffic-connections', route => route.fulfill({ json: {
    connections: [{
      id: 'direct-connection', upload: 2048, download: 4096, rule: 'Match', chains: ['DIRECT'],
      metadata: { host: 'query.example.net', sourceIP: '192.168.50.30', destinationPort: '443', network: 'tcp' },
    }],
  } satisfies TrafficConnections }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/traffic')
  const filters = page.getByRole('group', { name: '连接筛选' })
  const all = filters.getByRole('button', { name: /^全部/ })
  const tabs = filters.locator('.traffic-v3-tabs')
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await expect(all).toBeVisible()
    expect(await tabs.evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(await tabs.evaluate(element => element.clientWidth))
    await expectAlignedCards(page.getByRole('region', { name: '流量分析概览' }).locator('article'), 4, undefined, true)
    await expectNoPageOverflow(page)
  }

  const search = filters.getByRole('textbox', { name: /搜索域名/ })
  await search.fill('query.example')
  await expect(page.getByText('“关注”中没有匹配的连接。')).toBeVisible()
  await page.getByRole('button', { name: '查看全部连接' }).click()
  await expect(all).toBeFocused()
  await expect(search).toHaveValue('query.example')
  const connection = page.getByRole('region', { name: '实时连接，最新在前' }).getByRole('button', { name: /query\.example\.net/ })
  await connection.press('Enter')
  const dialog = page.getByRole('dialog', { name: '连接详情' })
  const close = dialog.getByRole('button', { name: '关闭', exact: true }).first()
  const last = dialog.getByRole('button', { name: '创建覆盖规则' })
  await expect(close).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(last).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(close).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(connection).toBeFocused()
})

test('keeps a conflicting network draft without a gateway stop request', async ({ page }) => {
  const { writes, requests } = await stubNAS(page, true)
  await page.goto('/network')
  const port = page.getByRole('spinbutton', { name: 'LAN SOCKS 端口' })
  await port.fill('8123')

  page.once('dialog', dialog => dialog.dismiss())
  await page.getByRole('button', { name: '总览', exact: true }).click()
  await expect(page).toHaveURL(/\/network$/)
  await expect(port).toHaveValue('8123')

  const save = page.getByRole('button', { name: '保存并重启网关', exact: true })
  await save.click()
  await expect(page.getByText('Fixture revision conflict').first()).toBeVisible()
  await expect(port).toHaveValue('8123')
  expect(writes).toEqual(['/api/v1/config/runtime/apply'])
  expect(requests).toEqual([{ revision: '"initial"', key: expect.any(String) }])
})

test('confirms the persisted runtime config before showing success', async ({ page }) => {
  const { writes } = await stubNAS(page)
  await page.goto('/network')
  const port = page.getByRole('spinbutton', { name: 'LAN SOCKS 端口' })
  await port.fill('8123')
  await page.getByRole('button', { name: '保存并重启网关', exact: true }).click()
  await expect(page.getByText('配置已保存并重启网关。')).toBeVisible()
  await expect(page.locator('.ui-copy-list').getByText('socks5h://192.168.50.241:8123')).toBeVisible()
  expect(writes).toEqual(['/api/v1/config/runtime/apply'])
})

test('live speeds update off the overview and switch between charts and compact values', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await stubNAS(page)
  await page.goto('/network')
  await page.getByRole('button', { name: '打开导航' }).click()
  const monitor = page.locator('#main-navigation').getByRole('region', { name: '网关实时网速' })
  const toggle = monitor.getByRole('button')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(monitor.locator('.speed-download .speed-lane-line')).toHaveAttribute('d', /^M/)
  const first = await monitor.locator('.speed-download strong').innerText()
  await expect(monitor.locator('.speed-download strong')).not.toHaveText(first)
  await expect(monitor.locator('.speed-lane-halo').first()).toHaveCSS('animation-name', 'none')
  await toggle.press('Escape')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.bottom-right-stack .speed-monitor')).toHaveCount(0)
  await expectNoPageOverflow(page)
})

test('expanded speed charts fit below every desktop navigation item', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 760 })
  await stubNAS(page)
  await page.goto('/traffic')
  await expect(page.getByRole('heading', { name: '连接与分流分析' })).toBeVisible()
  const sidebar = page.locator('#main-navigation')
  const monitor = sidebar.getByRole('region', { name: '网关实时网速' })
  const toggle = monitor.getByRole('button')
  const lastItem = sidebar.getByRole('button', { name: 'Cloudflare 优选', exact: true })

  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(lastItem).toBeInViewport({ ratio: 1 })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(monitor.locator('.speed-lane svg').first()).toBeInViewport({ ratio: 1 })
  expect((await monitor.boundingBox())!.height).toBeLessThanOrEqual(128)
  await expect(lastItem).toBeInViewport({ ratio: 1 })
  await lastItem.click({ trial: true })
  await sidebar.getByRole('button', { name: '教程', exact: true }).click()
  await expect(page).toHaveURL(/\/tutorial$/)
})

for (const [width, height] of [[1024, 480], [740, 390]]) {
  test(`speed charts and navigation remain reachable at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await stubNAS(page)
    await page.goto('/traffic')
    if (width <= 860) await page.getByRole('button', { name: '打开导航' }).click()
    const sidebar = page.locator('#main-navigation')
    const monitor = sidebar.getByRole('region', { name: '网关实时网速' })
    await monitor.getByRole('button').click()
    await expect(monitor.getByRole('button')).toHaveAttribute('aria-expanded', 'true')
    const chart = monitor.locator('.speed-download svg')
    await chart.scrollIntoViewIfNeeded()
    await expect(chart).toBeInViewport({ ratio: 1 })
    const github = sidebar.getByRole('link', { name: 'GitHub' })
    await github.scrollIntoViewIfNeeded()
    await expect(github).toBeInViewport({ ratio: 1 })
    const lastItem = sidebar.getByRole('button', { name: 'Cloudflare 优选', exact: true })
    await lastItem.scrollIntoViewIfNeeded()
    await expect(lastItem).toBeInViewport({ ratio: 1 })
    await lastItem.click({ trial: true })
    await sidebar.getByRole('button', { name: '教程', exact: true }).click()
    await expect(page).toHaveURL(/\/tutorial$/)
  })
}

test('NAS controls provide visible motion on hover and activation', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await stubNAS(page)
  await page.goto('/dashboard')
  const heading = page.getByRole('heading', { name: 'QNAP 网关总览' })
  await expect(heading.locator('..').locator('..')).toHaveCSS('animation-name', 'none')
  const toggle = page.getByRole('region', { name: '网关实时网速' }).getByRole('button')
  await toggle.hover()
  await expect(toggle).toHaveCSS('translate', '0px -2px')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  expect(await toggle.evaluate(control => control.getAnimations().some(animation => animation.effect?.getTiming().duration === 360))).toBe(true)
})

test('overview metrics and gateway status stay visible during repeated navigation', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await stubNAS(page)
  await page.goto('/dashboard')
  const frame = page.getByRole('region', { name: '网关运行概览' })
  for (let visit = 0; visit < 3; visit++) {
    await expect(frame).toHaveCSS('isolation', 'isolate')
    await expect(frame).toHaveCSS('animation-name', 'none')
    await expect(frame).toHaveCSS('opacity', '1')
    const cards = frame.locator('article')
    await expect(cards).toHaveCount(4)
    const forwarding = page.getByLabel('核心服务状态').getByText('IPv4 转发').locator('../..')
    await expect(forwarding.getByText('已启用')).toBeVisible()
    await expect(forwarding.getByLabel('running', { exact: true })).toBeVisible()
    await expect.poll(() => cards.evaluateAll(elements => elements.every(card => {
      const { x, y, width, height } = card.getBoundingClientRect()
      const hit = document.elementFromPoint(x + width / 2, y + height / 2)
      return card.contains(hit)
    }))).toBe(true)
    if (visit < 2) {
      await page.getByRole('button', { name: '网络设置', exact: true }).click()
      await expect(page).toHaveURL(/\/network$/)
      await page.getByRole('button', { name: '总览', exact: true }).click()
    }
  }
})


test('NAS source, diagnostics and traffic panels retain stable paint contexts after navigation', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await stubNAS(page)
  await page.goto('/sources')
  const panel = page.locator('.source-import-panel')
  const grid = panel.locator('.ui-card-grid-frame')
  await expect(panel).toHaveCSS('isolation', 'isolate')
  await expect(grid).toHaveCSS('isolation', 'isolate')
  await expect(panel).toHaveCSS('opacity', '1')
  await expect(panel.locator('.ui-import-card')).toHaveCount(2)
  for (const [nav, region] of [['诊断', '诊断概览'], ['流量分析', '流量分析概览']]) {
    await page.getByRole('button', { name: nav, exact: true }).click()
    const frame = page.getByRole('region', { name: region })
    await expect(frame).toHaveCSS('isolation', 'isolate')
    await expect(frame).toHaveCSS('opacity', '1')
    await expect(frame.locator('article')).toHaveCount(4)
    await expect.poll(() => frame.locator('article').evaluateAll(cards => cards.every(card => {
      const { x, y, width, height } = card.getBoundingClientRect()
      return card.contains(document.elementFromPoint(x + width / 2, y + height / 2))
    }))).toBe(true)
  }
  await page.getByRole('button', { name: '代理与规则源', exact: true }).click()
  await expect(panel).toHaveCSS('opacity', '1')
  await expect(grid).toHaveCSS('isolation', 'isolate')
})

test('speed monitor lives above sidebar controls without covering the workspace', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await stubNAS(page)
  await page.goto('/dashboard')
  const monitor = page.locator('#main-navigation .speed-monitor')
  const controls = page.locator('#main-navigation .sidebar-bottom-controls')
  await expect(monitor).toBeVisible()
  await expect(controls).toBeVisible()
  await expect(page.locator('.speed-monitor')).toHaveCount(1)
  const assertPosition = async () => {
    await expect.poll(async () => {
      const m = await monitor.boundingBox()
      const c = await controls.boundingBox()
      const sidebar = await page.locator('#main-navigation').boundingBox()
      return Boolean(m && c && sidebar && m.y + m.height <= c.y + 1 && m.x >= sidebar.x && m.x + m.width <= sidebar.x + sidebar.width + 1)
    }).toBe(true)
  }
  await assertPosition()
  await page.getByRole('button', { name: 'Toggle compact navigation' }).click()
  await expect(monitor.getByRole('button')).toHaveAttribute('aria-expanded', 'false')
  await assertPosition()
  await expectNoPageOverflow(page)
})
