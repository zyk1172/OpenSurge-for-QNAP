// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProfileOverlay, ProfileOverlayDocument, ProfileOverlayPreview, Source } from '../types'
import { activateLanguage, prepareLanguage } from '../i18n'
import '../i18n.profile-overlay.en'
import '../i18n.qnap-host.en'

vi.mock('../api', () => ({
  api: {
    saveProfileOverlayDocument: vi.fn(),
    saveProfileOverlayYAML: vi.fn(),
    sourcePreview: vi.fn(),
    hostHostsSync: vi.fn(),
    saveHostHostsSync: vi.fn(),
    syncHostHostsNow: vi.fn(),
  },
}))

import { api } from '../api'
import { ProfileOverlayPanel } from './ProfileOverlayPanel'

const document: ProfileOverlayDocument = {
  schema_version: 1,
  enabled: false,
  rules: { prepend: [], append_before_match: [] },
  proxies: { add: [], replace: [] },
  proxy_providers: { add: {}, replace: {} },
  proxy_groups: { add: [], replace: [], patch: [] },
  rule_providers: { add: {}, replace: {} },
  dns: { merge: {}, append: {} },
}

const overlay: ProfileOverlay = {
  schema_version: 1,
  revision: 'overlay-revision',
  yaml: 'schema-version: 1\nenabled: false\n',
  document,
  desired: true,
  applied: false,
  validation: '附加配置结构有效',
}

const source: Source = {
  id: 'home',
  name: 'Home',
  kind: 'mihomo_profile',
  origin: 'file:home.yaml',
  digest: 'source-digest',
  size: 100,
  valid: true,
  validation: 'valid',
  desired: true,
  applied: false,
  versions: [],
  diff: { proxies_added: [], proxies_removed: [], groups_added: [], groups_removed: [], proxy_providers_added: [], proxy_providers_removed: [], rule_providers_added: [], rule_providers_removed: [], rule_count_delta: 0 },
  imported_at: '2026-08-24T00:00:00Z',
  inventory: { proxies: ['edge'], proxy_providers: [], proxy_groups: ['Main'], rule_providers: [], rule_count: 2, terminal_match: true, warnings: [] },
  effective_inventory: { proxies: ['edge'], proxy_providers: [], proxy_groups: ['Main'], rule_providers: [], rule_count: 2, terminal_match: true, warnings: [] },
  overlay_compatible: true,
  overlay_validation: 'compatible',
}

const hostSync = {
  schema_version: 1,
  enabled: false,
  auto_update: false,
  interval_minutes: 30,
  path: '/run/opensurge/host-hosts',
  mapped: true,
  last_entries: 45,
  last_sync_at: '2026-09-19T03:27:14Z',
}

const preview: ProfileOverlayPreview = {
  schema_version: 1,
  source_id: 'home',
  source_yaml: 'rules:\n  - MATCH,DIRECT\n',
  overlay_yaml: 'schema-version: 1\nenabled: true\n',
  effective_profile_yaml: 'rules:\n  - DOMAIN,first.example,DIRECT\n  - MATCH,DIRECT\n',
  final_mihomo_yaml: 'mixed-port: 7890\nrules:\n  - DOMAIN,first.example,DIRECT\n  - MATCH,DIRECT\n',
  original_inventory: source.inventory,
  effective_inventory: { ...source.inventory, rule_count: 3 },
  diff: { ...source.diff, rule_count_delta: 1 },
  validation: '结构组合通过',
}

describe('ProfileOverlayPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.hostHostsSync).mockResolvedValue(hostSync)
    vi.mocked(api.saveHostHostsSync).mockImplementation(async patch => ({ ...hostSync, ...patch }))
    vi.mocked(api.syncHostHostsNow).mockResolvedValue({ ...hostSync, enabled: true })
  })
  afterEach(() => { cleanup(); activateLanguage('zh-Hans') })

  it('renders the guided editor and preview in English', async () => {
    await prepareLanguage('en')
    activateLanguage('en')
    vi.mocked(api.sourcePreview).mockResolvedValue(preview)
    render(<ProfileOverlayPanel overlay={overlay} sources={[source]} onSaved={vi.fn()} />)

    expect(screen.getByRole('heading', { name: 'Advanced: Global Profile Overlay' })).toBeTruthy()
    const panel = documentQuery('details.profile-overlay-panel')
    expect(panel.open).toBe(false)
    await userEvent.click(screen.getByRole('heading', { name: 'Advanced: Global Profile Overlay' }))
    expect(panel.open).toBe(true)
    expect(screen.getByText('Hosts & local resolution')).toBeTruthy()
    expect(screen.getByLabelText('Native Mihomo Hosts (wildcards supported)')).toBeTruthy()
    await userEvent.selectOptions(screen.getByLabelText('Select a source to preview'), 'home')
    await userEvent.click(screen.getByRole('button', { name: 'View composed result' }))
    const dialog = await screen.findByRole('dialog', { name: 'Final configuration preview' })
    expect(within(dialog).getByText('Composition order')).toBeTruthy()
    expect(globalThis.document.body.textContent).not.toMatch(/[\u3400-\u9fff]/)
  })

  it('updates host sync controls with patch-only payloads', async () => {
    render(<ProfileOverlayPanel overlay={overlay} sources={[source]} onSaved={vi.fn()} />)
    const panel = documentQuery('details.profile-overlay-panel')
    panel.open = true

    await userEvent.click(await screen.findByRole('switch', { name: '启用宿主 Hosts' }))
    await waitFor(() => expect(api.saveHostHostsSync).toHaveBeenCalledWith({ enabled: true }))

    await userEvent.click(screen.getByRole('switch', { name: '定时更新' }))
    await waitFor(() => expect(api.saveHostHostsSync).toHaveBeenCalledWith({ auto_update: true }))

    await userEvent.selectOptions(screen.getByLabelText('更新间隔'), '60')
    await waitFor(() => expect(api.saveHostHostsSync).toHaveBeenCalledWith({ interval_minutes: 60 }))
  })

  it('guides a user from enabling and adding a rule to a saved draft', async () => {
    const onSaved = vi.fn()
    vi.mocked(api.saveProfileOverlayDocument).mockImplementation(async candidate => ({
      ...overlay,
      revision: 'saved-revision',
      document: candidate,
      yaml: 'schema-version: 1\nenabled: true\n',
      desired: false,
    }))

    render(<ProfileOverlayPanel overlay={overlay} sources={[source]} onSaved={onSaved} />)

    expect(screen.getByRole('heading', { name: '高级：全局附加配置' })).toBeTruthy()
    expect(screen.getByText('1/1')).toBeTruthy()
    await userEvent.click(screen.getByRole('heading', { name: '高级：全局附加配置' }))
    await userEvent.click(screen.getByRole('switch', { name: '已停用' }))
    await userEvent.type(screen.getByLabelText('高优先级自定义规则'), 'DOMAIN,first.example,DIRECT')
    await userEvent.click(screen.getByRole('button', { name: '保存附加配置草稿' }))

    await waitFor(() => expect(api.saveProfileOverlayDocument).toHaveBeenCalled())
    const saved = vi.mocked(api.saveProfileOverlayDocument).mock.calls[0][0]
    expect(saved.enabled).toBe(true)
    expect(saved.rules.prepend).toEqual(['DOMAIN,first.example,DIRECT'])
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ revision: 'saved-revision' }))
    expect(await screen.findByText(/停止态可在策略页预览或直接启动/)).toBeTruthy()
  })

  it('preserves line breaks while editing high-priority rules and normalizes them on save', async () => {
    vi.mocked(api.saveProfileOverlayDocument).mockImplementation(async candidate => ({ ...overlay, document: candidate }))
    render(<ProfileOverlayPanel overlay={overlay} sources={[source]} onSaved={vi.fn()} />)

    await userEvent.click(screen.getByRole('heading', { name: '高级：全局附加配置' }))
    const editor = screen.getByLabelText('高优先级自定义规则') as HTMLTextAreaElement

    await userEvent.type(editor, 'DOMAIN,first.example,DIRECT')
    await userEvent.type(editor, '{enter}')
    expect(editor.value).toBe('DOMAIN,first.example,DIRECT\n')

    await userEvent.type(editor, '{enter}DOMAIN-SUFFIX,second.example,DIRECT{enter}DOMAIN,first.example,DIRECT')
    expect(editor.value).toContain('DOMAIN,first.example,DIRECT\n\nDOMAIN-SUFFIX,second.example,DIRECT')

    const saveButton = screen.getByRole('button', { name: '保存附加配置草稿' }) as HTMLButtonElement
    expect(saveButton.disabled).toBe(false)
    await userEvent.click(saveButton)

    await waitFor(() => expect(api.saveProfileOverlayDocument).toHaveBeenCalled())
    const saved = vi.mocked(api.saveProfileOverlayDocument).mock.calls[0][0]
    expect(saved.rules.prepend).toEqual([
      'DOMAIN,first.example,DIRECT',
      'DOMAIN-SUFFIX,second.example,DIRECT',
    ])
  })

  it('stores wildcard native Hosts separately from traditional Hosts text in the overlay draft', async () => {
    vi.mocked(api.saveProfileOverlayDocument).mockImplementation(async candidate => ({ ...overlay, document: candidate }))
    render(<ProfileOverlayPanel overlay={overlay} sources={[source]} onSaved={vi.fn()} />)

    await userEvent.click(screen.getByRole('heading', { name: '高级：全局附加配置' }))
    expect(screen.getByText('Hosts 与本地解析')).toBeTruthy()
    const switches = screen.getAllByRole('switch')
    const configuredHosts = switches.find(element => element.textContent === '已启用' && element.parentElement?.textContent?.includes('使用配置 Hosts'))
    const systemHosts = switches.find(element => element.textContent === '已启用' && element.parentElement?.textContent?.includes('读取系统 Hosts'))
    expect(configuredHosts).toBeTruthy()
    expect(systemHosts).toBeTruthy()

    await userEvent.click(systemHosts!)
    await userEvent.type(screen.getByLabelText('Mihomo Hosts 配置（支持通配符）'), "'*.example.com': 192.0.2.10\n'+.example.net': target.example")
    await userEvent.type(screen.getByLabelText('传统 Hosts 文件内容'), '0.0.0.0 ads.example.test\n192.168.2.10 nas.home')
    await userEvent.click(screen.getByRole('button', { name: '保存附加配置草稿' }))

    await waitFor(() => expect(api.saveProfileOverlayDocument).toHaveBeenCalled())
    const saved = vi.mocked(api.saveProfileOverlayDocument).mock.calls[0][0]
    expect(saved.dns.merge['use-hosts']).toBe(true)
    expect(saved.dns.merge['use-system-hosts']).toBe(false)
    const persisted = String(saved.dns.merge['hosts-file'])
    expect(persisted).toContain('0.0.0.0 ads.example.test')
    expect(persisted).toContain('# >>> OPENSURGE NATIVE MIHOMO HOSTS >>>')
    expect(persisted).toContain("'*.example.com': 192.0.2.10")
    expect(persisted).toContain("'+.example.net': target.example")
  })

  it('preserves native Hosts when importing a traditional Hosts file', async () => {
    const seededDocument = structuredClone(document)
    seededDocument.dns.merge['hosts-file'] = "# >>> OPENSURGE NATIVE MIHOMO HOSTS >>>\n'*.keep.example': 192.0.2.30\n# <<< OPENSURGE NATIVE MIHOMO HOSTS <<<"
    vi.mocked(api.saveProfileOverlayDocument).mockImplementation(async candidate => ({ ...overlay, document: candidate }))
    render(<ProfileOverlayPanel overlay={{ ...overlay, document: seededDocument }} sources={[source]} onSaved={vi.fn()} />)

    await userEvent.click(screen.getByRole('heading', { name: '高级：全局附加配置' }))
    expect((screen.getByLabelText('Mihomo Hosts 配置（支持通配符）') as HTMLTextAreaElement).value).toContain('*.keep.example')
    await userEvent.type(screen.getByLabelText('传统 Hosts 文件内容'), '0.0.0.0 new.example')
    expect((screen.getByLabelText('Mihomo Hosts 配置（支持通配符）') as HTMLTextAreaElement).value).toContain('*.keep.example')
  })

  it('treats the built-in configuration as a complete base when no source exists', async () => {
    vi.mocked(api.saveProfileOverlayDocument).mockImplementation(async candidate => ({
      ...overlay,
      revision: 'standalone-revision',
      document: candidate,
      yaml: 'schema-version: 1\nenabled: true\n',
      desired: false,
    }))
    render(<ProfileOverlayPanel overlay={overlay} sources={[]} onSaved={vi.fn()} />)

    await userEvent.click(screen.getByRole('heading', { name: '高级：全局附加配置' }))
    expect(screen.getByText('内置配置')).toBeTruthy()
    expect(screen.getByText(/无需导入来源/)).toBeTruthy()
    expect(screen.queryByLabelText('选择要预览的来源')).toBeNull()
    const policiesLink = screen.getByRole('link', { name: '前往策略页预览' })
    expect(policiesLink.getAttribute('href')).toBe('/policies')

    await userEvent.click(screen.getByRole('switch', { name: '已停用' }))
    await userEvent.type(screen.getByLabelText('高优先级自定义规则'), 'DOMAIN,standalone.example,DIRECT')
    expect(policiesLink.getAttribute('href')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: '保存附加配置草稿' }))

    expect(await screen.findByText(/无需导入来源；可以进入策略页预览、选择或测速，也可以直接启动/)).toBeTruthy()
  })

  it('previews an unused source draft while retaining the standalone overlay', async () => {
    vi.mocked(api.sourcePreview).mockResolvedValue({
      ...preview,
      effective_dns_yaml: 'hosts: {printer.lan: 192.168.50.7}',
      dns_self_references: ['nameserver'],
    })
    const unusedSource = { ...source, desired: false, applied: false }
    render(<ProfileOverlayPanel overlay={overlay} sources={[unusedSource]} onSaved={vi.fn()} />)

    await userEvent.click(screen.getByRole('heading', { name: '高级：全局附加配置' }))
    expect(screen.getByText('内置配置')).toBeTruthy()
    expect(screen.getByText(/无需导入来源/)).toBeTruthy()
    expect(screen.getByRole('link', { name: '前往策略页预览' }).getAttribute('href')).toBe('/policies')
    await userEvent.selectOptions(screen.getByLabelText('选择要预览的来源'), unusedSource.id)
    await userEvent.click(screen.getByRole('button', { name: '查看组合结果' }))
    const dialog = await screen.findByRole('dialog', { name: '最终配置预览' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hosts 与 DNS' }))
    expect(within(dialog).getByText(/可能导致循环/)).toBeTruthy()
    expect(within(dialog).getByText(/printer.lan/)).toBeTruthy()
  })

  it('previews every composition layer and the final mihomo config', async () => {
    vi.mocked(api.sourcePreview).mockResolvedValue(preview)
    render(<ProfileOverlayPanel overlay={overlay} sources={[source]} onSaved={vi.fn()} />)

    await userEvent.click(screen.getByRole('heading', { name: '高级：全局附加配置' }))
    await userEvent.selectOptions(screen.getByLabelText('选择要预览的来源'), 'home')
    await userEvent.click(screen.getByRole('button', { name: '查看组合结果' }))

    const dialog = await screen.findByRole('dialog', { name: '最终配置预览' })
    expect(within(dialog).getByText(/高优先级自定义规则.*订阅规则.*专家低优先级规则.*最终 MATCH/)).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: '原始来源' }))
    expect(within(dialog).getByText(/rules:\s+- MATCH,DIRECT/)).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: '最终 mihomo' }))
    expect(within(dialog).getByText(/mixed-port: 7890/)).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: '完成' }))
    expect(screen.queryByRole('dialog', { name: '最终配置预览' })).toBeNull()
  })

  it('adds proxies from share links without exposing another YAML import', async () => {
    vi.mocked(api.saveProfileOverlayDocument).mockImplementation(async candidate => ({ ...overlay, document: candidate }))
    const onSaved = vi.fn()
    render(<ProfileOverlayPanel overlay={overlay} sources={[source]} onSaved={onSaved} />)

    await userEvent.click(screen.getByRole('heading', { name: '高级：全局附加配置' }))
    expect(screen.queryByText('代理 Provider')).toBeNull()
    expect(screen.queryByText('策略组扩展')).toBeNull()
    expect(screen.queryByLabelText(/YAML.*文件|文件.*YAML/)).toBeNull()

    await userEvent.type(screen.getByLabelText('节点分享链接'), 'vless://user-id@proxy.example:443?security=tls&type=ws&path=%2Fedge#Personal')
    await userEvent.click(screen.getByRole('button', { name: '解析并添加' }))
    expect(screen.getByText('Personal')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '保存附加配置草稿' }))

    await waitFor(() => expect(api.saveProfileOverlayDocument).toHaveBeenCalled())
    expect(vi.mocked(api.saveProfileOverlayDocument).mock.calls[0][0].proxies.add).toEqual([
      expect.objectContaining({ name: 'Personal', type: 'vless', server: 'proxy.example', port: 443, uuid: 'user-id', tls: true, network: 'ws' }),
    ])
  })

  it('keeps existing provider and tail-rule operations in expert YAML', async () => {
    const expertDocument: ProfileOverlayDocument = {
      ...structuredClone(document),
      rules: { prepend: [], append_before_match: ['DOMAIN,late.example,DIRECT'] },
      proxy_providers: { add: { Airport: { type: 'http', url: 'https://example.com/proxies.yaml' } }, replace: {} },
    }
    render(<ProfileOverlayPanel overlay={{ ...overlay, document: expertDocument }} sources={[source]} onSaved={vi.fn()} />)

    await userEvent.click(screen.getByRole('heading', { name: '高级：全局附加配置' }))
    expect(screen.getByText('2', { selector: '.overlay-summary strong' })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /专家 Overlay YAML/ }))
    expect(screen.getByLabelText('附加配置 YAML')).toBeTruthy()
  })
})

function documentQuery(selector: string) {
  const element = globalThis.document.querySelector(selector)
  if (!(element instanceof HTMLDetailsElement)) throw new Error(`missing ${selector}`)
  return element
}
