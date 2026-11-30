import { useEffect, useState } from 'react'
import { api } from '../api'
import { t } from '../i18n'
import { parseProxyShareLinks, type ProxyShareLinkError } from '../proxyShareLinks'
import type { ProfileOverlay, ProfileOverlayDocument, ProfileOverlayPreview, Source, HostHostsSync } from '../types'

type EditorMode = 'guided' | 'yaml'
type PreviewTab = 'changes' | 'source' | 'overlay' | 'effective' | 'dns' | 'final'

const nativeHostsBegin = '# >>> OPENSURGE NATIVE MIHOMO HOSTS >>>'
const nativeHostsEnd = '# <<< OPENSURGE NATIVE MIHOMO HOSTS <<<'

export function ProfileOverlayPanel({ overlay, sources, onSaved, onDirtyChange }: { overlay: ProfileOverlay | null; sources: Source[]; onSaved: (saved: ProfileOverlay) => void | Promise<void>; onDirtyChange?: (dirty: boolean) => void }) {
  const [document, setDocument] = useState<ProfileOverlayDocument | null>(null)
  const [yaml, setYAML] = useState('')
  const [baseline, setBaseline] = useState<ProfileOverlay | null>(null)
  const [mode, setMode] = useState<EditorMode>('guided')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [previewSource, setPreviewSource] = useState('')
  const [preview, setPreview] = useState<ProfileOverlayPreview | null>(null)
  const [previewTab,setPreviewTab]=useState<PreviewTab>('changes')
  const [hostSync,setHostSync]=useState<HostHostsSync|null>(null)
  const [hostSyncBusy,setHostSyncBusy]=useState(false)

  useEffect(() => { void api.hostHostsSync?.().then(setHostSync).catch(() => {}) }, [])
  const documentDirty = Boolean(document && baseline && JSON.stringify(document) !== JSON.stringify(baseline.document))
  const yamlDirty = Boolean(baseline && yaml !== baseline.yaml)
  const dirty = mode === 'guided' ? documentDirty : yamlDirty
  const conflict = Boolean(dirty && overlay && baseline && overlay.revision !== baseline.revision)
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])
  useEffect(() => {
    if (!overlay || dirty || overlay.revision === baseline?.revision) return
    setBaseline(overlay)
    setDocument(structuredClone(overlay.document))
    setYAML(overlay.yaml)
    setError('')
  }, [overlay, dirty, baseline?.revision])

  // Imported snapshots can remain in the library as optional drafts. They do
  // not become the composition base until one is desired/applied.
  const standalone = !sources.some(source => source.desired || source.applied)
  const previewableSources = sources.filter(source => source.kind === 'mihomo_profile' && source.valid)
  const compatible = sources.filter(source => source.overlay_compatible !== false).length
  const expertOperations = document ? expertOperationCount(document) : 0

  if (!overlay || !document) {
    return <section className="section profile-overlay-panel"><div className="profile-overlay-loading"><span className="button-spinner" aria-hidden="true" />{t('正在读取全局附加配置…')}</div></section>
  }

  const saveHostSyncPatch = async (patch: Partial<Pick<HostHostsSync, 'enabled' | 'auto_update' | 'interval_minutes'>>) => {
    setHostSyncBusy(true)
    setError('')
    try {
      setHostSync(await api.saveHostHostsSync(patch))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setHostSyncBusy(false)
    }
  }

  const update = (change: (current: ProfileOverlayDocument) => void) => {
    setDocument(current => {
      if (!current) return current
      const next = structuredClone(current)
      change(next)
      return next
    })
    setMessage('')
  }

  const save = async () => {
    if (!baseline || conflict) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const saved = mode === 'guided'
        ? await api.saveProfileOverlayDocument(normalizeGuidedDocumentForSave(document), baseline.revision)
        : await api.saveProfileOverlayYAML(yaml, baseline.revision)
      setBaseline(saved)
      setDocument(structuredClone(saved.document))
      setYAML(saved.yaml)
      setMessage(t(saved.document.enabled
        ? standalone
          ? '附加配置草稿已保存。无需导入来源；可以进入策略页预览、选择或测速，也可以直接启动，启动前会生成并校验同一配置。'
          : '附加配置草稿已保存。停止态可在策略页预览或直接启动；若网关正在运行，请从来源卡片应用。'
        : '附加配置已停用并保存；下次通过 App 启动或从来源卡片应用配置时，会移除附加内容。'))
      await onSaved(saved)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const openPreview = async () => {
    if (!previewSource) return
    setBusy(true)
    setError('')
    try {
      const result = await api.sourcePreview(previewSource)
      setPreview(result)
      setPreviewTab('changes')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const changeMode = (next: EditorMode) => {
    if (next === mode) return
    if (dirty) {
      setError(t('请先保存或撤销当前编辑，再切换编辑模式。'))
      return
    }
    setMode(next)
    setError('')
  }

  const reset = () => {
    setBaseline(overlay)
    setDocument(structuredClone(overlay.document))
    setYAML(overlay.yaml)
    setError('')
    setMessage('')
  }

  const status = t(!document.enabled ? '未启用' : !overlay.desired ? '草稿待应用' : overlay.applied ? '运行中' : '下次启动生效')
  const statusTone = !document.enabled ? 'off' : !overlay.desired ? 'draft' : overlay.applied ? 'live' : 'ready'

  return <>
    <details className={`section profile-overlay-panel ${document.enabled ? 'enabled' : ''}`}>
      <summary className="profile-overlay-hero">
        <div className="profile-overlay-symbol" aria-hidden="true">⌘</div>
        <div><small>ADVANCED · GLOBAL EXTENSION</small><h2>{t('高级：全局附加配置')}</h2><p>{t('既可以跨订阅保留个人规则与节点，也可以不导入订阅而独立组成完整策略。')}</p></div>
        <div className="profile-overlay-controls"><span className={`overlay-status ${statusTone}`}>{status}</span><i aria-hidden="true">⌄</i></div>
      </summary>
      <div className="profile-overlay-body">
        {conflict && <p className="notice warn" role="alert">{t('附加配置已更新。本地修改已保留，请撤销后读取最新版本。')}</p>}
        <div className="overlay-enable-row">
          <div><strong>{t('全局应用')}</strong><small>{t('保存先产生草稿；有来源时与来源组合，无来源时与 OpenSurge 内置最小配置组合。')}</small></div>
          <button className={`overlay-switch ${document.enabled ? 'on' : ''}`} type="button" role="switch" aria-checked={document.enabled} onClick={() => update(current => { current.enabled = !current.enabled })}><i aria-hidden="true" /><span>{t(document.enabled ? '已启用' : '已停用')}</span></button>
        </div>

        <div className="overlay-summary" aria-label={t('附加配置摘要')}>
          <OverlayMetric value={parseLines(lines(document.rules.prepend)).length} label="自定义规则" />
          <OverlayMetric value={document.proxies.add.length} label="自定义节点" />
          <OverlayMetric value={hostsEntryCount(document.dns.merge['hosts-file'])} label="Hosts 条目" />
          <OverlayMetric value={expertOperations} label="专家操作" />
          <OverlayMetric value={standalone ? t('内置配置') : `${compatible}/${sources.length}`} label={standalone ? '合成基底' : '来源兼容'} />
        </div>

        {mode === 'guided' ? <div className="overlay-guided-editor">
          <RuleOperationsEditor value={document.rules.prepend} onChange={prepend => update(current => { current.rules.prepend = prepend })} />
          <ManualProxyEditor proxies={document.proxies.add} onChange={proxies => update(current => { current.proxies.add = proxies })} />
          <HostsFileEditor merge={document.dns.merge} onChange={merge=>update(current=>{current.dns.merge=merge})}/>
          <section className="overlay-editor-section open host-hosts-sync">
            <header>
              <span>04</span>
              <div><strong>{t('NAS 宿主机 Hosts 同步')}</strong><small>{t('从只读映射的 NAS /etc/hosts 导入；独立于手工附加配置，并在成功校验后进入最终 Mihomo 配置。')}</small></div>
            </header>
            <div className="overlay-section-body">
              {hostSync ? <>
                <div className="host-sync-settings">
                  <article className="host-sync-setting-card">
                    <span><strong>{t('启用宿主 Hosts')}</strong><small>{t('控制宿主 Hosts 是否参与最终 Mihomo 配置')}</small></span>
                    <button className={`overlay-switch ${hostSync.enabled ? 'on' : ''}`} type="button" role="switch" aria-label={t('启用宿主 Hosts')} aria-checked={hostSync.enabled} disabled={hostSyncBusy} onClick={() => void saveHostSyncPatch({ enabled: !hostSync.enabled })}><i aria-hidden="true" /><span>{t(hostSync.enabled ? '已启用' : '已停用')}</span></button>
                  </article>
                  <article className="host-sync-setting-card">
                    <span><strong>{t('定时更新')}</strong><small>{t('内容变化时自动校验并应用；网关运行中会安全重载')}</small></span>
                    <button className={`overlay-switch ${hostSync.auto_update ? 'on' : ''}`} type="button" role="switch" aria-label={t('定时更新')} aria-checked={hostSync.auto_update} disabled={hostSyncBusy} onClick={() => void saveHostSyncPatch({ auto_update: !hostSync.auto_update })}><i aria-hidden="true" /><span>{t(hostSync.auto_update ? '已启用' : '已停用')}</span></button>
                  </article>
                  <article className="host-sync-setting-card host-sync-interval">
                    <span><strong>{t('更新间隔')}</strong><small>{t('定时更新启用后按此间隔检查')}</small></span>
                    <select aria-label={t('更新间隔')} value={hostSync.interval_minutes} disabled={hostSyncBusy} onChange={event => void saveHostSyncPatch({ interval_minutes: Number(event.target.value) })}><option value={5}>5 min</option><option value={15}>15 min</option><option value={30}>30 min</option><option value={60}>1 h</option><option value={360}>6 h</option><option value={1440}>24 h</option></select>
                  </article>
                  <article className="host-sync-setting-card host-sync-mount-card">
                    <span><strong>{t('宿主映射状态')}</strong><small>{hostSync.path}</small></span>
                    <span className={`host-sync-mount-state ${hostSync.mapped ? 'ok' : 'warn'}`} title={hostSync.mount_error || undefined}>{t(hostSync.mapped ? '已检测到映射' : '未检测到映射')}</span>
                  </article>
                </div>
                <div className="host-sync-status">
                  <span><small>{t('已同步条目')}</small><strong>{hostSync.last_entries}</strong></span>
                  <span><small>{t('上次应用')}</small><strong>{hostSync.last_sync_at ? new Date(hostSync.last_sync_at).toLocaleString() : t('尚未应用')}</strong></span>
                  <button type="button" className="primary" disabled={hostSyncBusy || !hostSync.mapped || !hostSync.enabled} onClick={async () => { setHostSyncBusy(true); setError(''); try { const next = await api.syncHostHostsNow(); setHostSync(next); setMessage(t('NAS 宿主机 Hosts 已同步并应用到最终配置。')) } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setHostSyncBusy(false) } }}>{t(hostSyncBusy ? '正在同步…' : '立即同步')}</button>
                </div>
                {hostSync.last_error && <div className="notice warn"><strong>{t('宿主 Hosts 读取失败')}</strong><p>{hostSync.last_error}</p><p>{t('挂载要求与重建容器步骤请查看教程中的“NAS Hosts 只读挂载”。')}</p></div>}
              </> : <div className="empty">{t('正在读取宿主 Hosts 同步状态…')}</div>}
            </div>
          </section>
        </div> : null}

        <section className={`overlay-expert-editor ${mode === 'yaml' ? 'open' : ''}`}>
          <button className="overlay-expert-toggle" type="button" aria-expanded={mode === 'yaml'} onClick={() => changeMode(mode === 'yaml' ? 'guided' : 'yaml')}>
            <span><strong>{t('专家 Overlay YAML')}</strong><small>{t(expertOperations ? '当前包含 {{count}} 项专家操作。Provider、策略组、DNS 和低优先级规则在此维护。' : 'Provider、策略组、DNS 和低优先级规则仅在此维护。', { count: expertOperations })}</small></span><i aria-hidden="true">⌄</i>
          </button>
          {mode === 'yaml' ? <div className="overlay-yaml-editor"><label htmlFor="profile-overlay-yaml">{t('附加配置 YAML')}</label><textarea id="profile-overlay-yaml" spellCheck={false} rows={24} value={yaml} onChange={event => { setYAML(event.target.value); setMessage('') }} /><p><strong>{t('边界：')}</strong>{t('不能设置 mixed-port、TUN、Controller、LAN binding，也不能覆盖 DNS 的监听、IPv6、模式或 Fake-IP 地址段。')}</p></div> : null}
        </section>

        <div className="overlay-source-compatibility">
          <div><strong>{t(standalone ? '独立配置' : '来源兼容性')}</strong><small>{t(standalone ? 'mihomo YAML 来源是可选项；附加节点、策略组与规则会直接叠加到内置最小配置。' : '保存草稿后，每个订阅独立检查名称冲突和高级引用。')}</small></div>
          <div className="compatibility-chips">{standalone ? <span className="ok">✓ {t('无需导入来源')}</span> : sources.map(source => <span key={source.id} className={source.overlay_compatible === false ? 'bad' : 'ok'} title={source.overlay_validation ? t(source.overlay_validation) : undefined}>{source.overlay_compatible === false ? '!' : '✓'} {source.name}</span>)}</div>
        </div>

        {standalone && <div className="overlay-preview-row standalone"><div><strong>{t('最终配置预览')}</strong><small>{t('策略页会加载真实合成配置，可直接选择节点并检测延迟；直接启动也会先生成并校验同一配置。')}</small></div><a className={dirty ? 'disabled' : ''} aria-disabled={dirty} href={dirty ? undefined : '/policies'}>{t('前往策略页预览')}</a>{dirty ? <small>{t('请先保存草稿，再预览或启动这份配置。')}</small> : <small>{t('无需先导入 mihomo YAML；策略页不是启动前置步骤。')}</small>}</div>}
        {previewableSources.length > 0 && <div className="overlay-preview-row">
              <label>{t('最终配置预览')}<select aria-label={t('选择要预览的来源')} value={previewSource} onChange={event => setPreviewSource(event.target.value)}><option value="">{t('选择一个来源')}</option>{previewableSources.map(source => <option key={source.id} value={source.id}>{source.name}{source.overlay_compatible === false ? t(' · 存在冲突') : ''}</option>)}</select></label>
              <button type="button" disabled={busy || !previewSource || dirty} onClick={() => void openPreview()}>{t('查看组合结果')}</button>
              {dirty ? <small>{t('保存草稿后才能生成权威预览。')}</small> : <small>{t('预览包含原始来源、附加层、有效来源和 OpenSurge 最终配置。')}</small>}
            </div>}

        {error ? <div className="overlay-feedback error" role="alert"><span aria-hidden="true">!</span><div><strong>{t('附加配置未完成')}</strong><p>{error}</p></div></div> : null}
        {message ? <div className="overlay-feedback success" role="status"><span aria-hidden="true">✓</span><div><strong>{t('草稿已保存')}</strong><p>{message}</p></div></div> : null}

        <footer className="overlay-save-bar"><span className={dirty ? 'dirty' : ''}><i aria-hidden="true">{dirty ? '•' : '✓'}</i>{dirty ? t('有未保存的附加配置修改') : t(overlay.validation)}</span><div><button type="button" disabled={busy || !dirty} onClick={reset}>{t('撤销修改')}</button><button className="primary" type="button" disabled={busy || !dirty || conflict} onClick={() => void save()}>{busy ? <><span className="button-spinner" aria-hidden="true" />{t('正在保存…')}</> : t('保存附加配置草稿')}</button></div></footer>
      </div>
    </details>
    {preview ? <ProfileOverlayPreviewDialog preview={preview} tab={previewTab} onTabChange={setPreviewTab} onClose={() => setPreview(null)} /> : null}
  </>
}

function OverlayMetric({ value, label }: { value: number | string; label: string }) {
  return <span><strong>{value}</strong><small>{t(label)}</small></span>
}

function RuleOperationsEditor({ value, onChange }: { value: string[]; onChange: (value: string[]) => void }) {
  return <section className="overlay-editor-section open"><header><span>01</span><div><strong>{t('高优先级自定义规则')}</strong><small>{t('固定插入订阅规则之前，先命中的规则优先生效。')}</small></div></header><div className="overlay-section-body"><label>{t('自定义规则（每行一条）')}<textarea
    aria-label={t('高优先级自定义规则')}
    rows={7}
    placeholder={'DOMAIN-SUFFIX,example.com,DIRECT\nRULE-SET,private,DIRECT'}
    value={lines(value)}
    onChange={event => onChange(editorLines(event.target.value))}
    onBlur={event => onChange(parseLines(event.currentTarget.value))}
  /></label></div></section>
}

function ManualProxyEditor({ proxies, onChange }: { proxies: Array<Record<string, unknown>>; onChange: (proxies: Array<Record<string, unknown>>) => void }) {
  const [shareLinks, setShareLinks] = useState('')
  const [shareError, setShareError] = useState('')
  const [name, setName] = useState('')
  const [type, setType] = useState('http')
  const [server, setServer] = useState('')
  const [port, setPort] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const parsedPort = Number(port)
  const canAddManual = Boolean(name.trim() && server.trim() && Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535)

  const addShareLinks = () => {
    const result = parseProxyShareLinks(shareLinks)
    if (result.errors.length) {
      setShareError(result.errors.map(shareLinkErrorMessage).join('\n'))
      return
    }
    const existing = new Set(proxies.map(proxy => String(proxy.name ?? '')))
    const duplicate = result.proxies.find(proxy => existing.has(String(proxy.name ?? '')))
    if (duplicate) {
      setShareError(t('节点名称 {{name}} 已存在。', { name: String(duplicate.name) }))
      return
    }
    const incoming = new Set<string>()
    const repeated = result.proxies.find(proxy => {
      const candidate = String(proxy.name ?? '')
      if (incoming.has(candidate)) return true
      incoming.add(candidate)
      return false
    })
    if (repeated) {
      setShareError(t('分享链接中包含重复节点名称 {{name}}。', { name: String(repeated.name) }))
      return
    }
    onChange([...proxies, ...result.proxies])
    setShareLinks('')
    setShareError('')
  }

  const addManual = () => {
    if (!canAddManual) return
    const proxy: Record<string, unknown> = { name: name.trim(), type, server: server.trim(), port: parsedPort }
    if (username.trim()) proxy.username = username.trim()
    if (password) proxy.password = password
    if (type === 'socks5') proxy.udp = true
    onChange([...proxies, proxy])
    setName(''); setServer(''); setPort(''); setUsername(''); setPassword('')
  }

  return <section className="overlay-editor-section open"><header><span>02</span><div><strong>{t('自定义节点')}</strong><small>{t('优先粘贴分享链接；这里只添加节点，不会创建新的订阅或 YAML 配置来源。')}</small></div></header><div className="overlay-section-body">
    <ResourceList resources={proxies} onRemove={index => onChange(proxies.filter((_, current) => current !== index))} empty="尚未新增节点" />
    <div className="overlay-share-form"><label>{t('节点分享链接（每行一条）')}<textarea aria-label={t('节点分享链接')} rows={5} value={shareLinks} onChange={event => { setShareLinks(event.target.value); setShareError('') }} placeholder={'ss://…\nvmess://…\nvless://…\ntrojan://…\nhysteria2://…'} /></label><div><small>{t('支持 SS、VMess、VLESS、Trojan、Hysteria2、HTTP 和 SOCKS5 分享链接。复杂或非标准节点可使用专家 Overlay YAML。')}</small><button type="button" disabled={!shareLinks.trim()} onClick={addShareLinks}>{t('解析并添加')}</button></div>{shareError ? <p className="field-error multiline" role="alert">{shareError}</p> : null}</div>
    <div className="overlay-manual-proxy"><h4>{t('手工添加 HTTP / SOCKS5')}</h4><div className="overlay-resource-form proxy"><label>{t('名称')}<input aria-label={t('附加节点名称')} value={name} onChange={event => setName(event.target.value)} placeholder={t('例如 LAN-Proxy')} /></label><label>{t('类型')}<select aria-label={t('附加节点类型')} value={type} onChange={event => setType(event.target.value)}><option value="http">HTTP</option><option value="socks5">SOCKS5</option></select></label><label>{t('服务器')}<input aria-label={t('附加节点服务器')} value={server} onChange={event => setServer(event.target.value)} placeholder="192.168.1.10" /></label><label>{t('端口')}<input aria-label={t('附加节点端口')} inputMode="numeric" value={port} onChange={event => setPort(event.target.value)} placeholder="1080" /></label><label>{t('用户名（可选）')}<input aria-label={t('附加节点凭据')} value={username} onChange={event => setUsername(event.target.value)} /></label><label>{t('密码（可选）')}<input aria-label={t('附加节点密码')} type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} /></label><button type="button" disabled={!canAddManual} onClick={addManual}>{t('添加节点')}</button></div></div>
  </div></section>
}

function HostsFileEditor({ merge, onChange }: { merge: Record<string, unknown>; onChange: (merge: Record<string, unknown>) => void }) {
  const content = typeof merge['hosts-file'] === 'string' ? merge['hosts-file'] as string : ''
  const { standard, native } = splitHostsInputs(content)
  const useHosts = booleanSetting(merge['use-hosts'], true)
  const useSystemHosts = booleanSetting(merge['use-system-hosts'], true)
  const updateField = (field: string, value: unknown) => onChange({ ...merge, [field]: value })
  const updateHostsInputs = (nextStandard: string, nextNative: string) => {
    const next = { ...merge }
    const combined = joinHostsInputs(nextStandard, nextNative)
    if (combined.trim()) {
      next['hosts-file'] = combined
      if (typeof next['use-hosts'] !== 'boolean') next['use-hosts'] = true
    } else {
      delete next['hosts-file']
    }
    onChange(next)
  }

  return <section className="overlay-editor-section open"><header><span>03</span><div><strong>{t('Hosts 与本地解析')}</strong><small>{t('既支持传统 Hosts 文件，也支持可使用通配符的 Mihomo 原生 hosts 映射。')}</small></div></header><div className="overlay-section-body">
    <div className="overlay-enable-row">
      <div><strong>{t('使用配置 Hosts')}</strong><small>{t('对应 mihomo dns.use-hosts；关闭后保留已导入内容，但 DNS 不使用这些映射。')}</small></div>
      <button className={`overlay-switch ${useHosts ? 'on' : ''}`} type="button" role="switch" aria-checked={useHosts} onClick={() => updateField('use-hosts', !useHosts)}><i aria-hidden="true" /><span>{t(useHosts ? '已启用' : '已停用')}</span></button>
    </div>
    <div className="overlay-enable-row">
      <div><strong>{t('读取系统 Hosts')}</strong><small>{t('对应 mihomo dns.use-system-hosts；NAS Docker 中读取的是容器内 /etc/hosts。')}</small></div>
      <button className={`overlay-switch ${useSystemHosts ? 'on' : ''}`} type="button" role="switch" aria-checked={useSystemHosts} onClick={() => updateField('use-system-hosts', !useSystemHosts)}><i aria-hidden="true" /><span>{t(useSystemHosts ? '已启用' : '已停用')}</span></button>
    </div>
    <div className="overlay-share-form">
      <label>{t('Mihomo Hosts 配置（支持通配符）')}<textarea aria-label={t('Mihomo Hosts 配置（支持通配符）')} rows={9} spellCheck={false} value={native} onChange={event => updateHostsInputs(standard, event.target.value)} placeholder={"'*.example.com': 192.0.2.10\n'+.example.net': 192.0.2.11\n'.sub.example.org': target.example\nmulti.example: [192.0.2.20, 192.0.2.21]"} /></label>
      <div><small>{t('直接填写 Mihomo 顶层 hosts 映射；支持 *.、+.、. 等域名通配符，也支持域名重定向和多 IP。通配符键建议加引号。')}</small><small>{t('可只填写映射内容，也可以粘贴完整 hosts: 段；高级 Hosts 在同名键上优先于传统 Hosts 文件。')}</small></div>
    </div>
    <div className="overlay-share-form">
      <label>{t('传统 Hosts 文件内容')}<textarea aria-label={t('传统 Hosts 文件内容')} rows={8} spellCheck={false} value={standard} onChange={event => updateHostsInputs(event.target.value, native)} placeholder={'# IP hostname [alias ...]\n0.0.0.0 ads.example.com\n192.168.2.10 nas.home\n2001:db8::10 nas-v6.home'} /></label>
      <div><small>{t('支持空行、# 注释、IPv4、IPv6 和一行多个主机名；重复的主机/IP 会自动去重，同一主机的多个 IP 会合并。')}</small><label><span>{t('导入本地 Hosts 文件')}</span><input type="file" accept="text/plain,.hosts" aria-label={t('导入本地 Hosts 文件')} onChange={event => { const file = event.currentTarget.files?.[0]; if (!file) return; void file.text().then(text => updateHostsInputs(text, native)); event.currentTarget.value = '' }} /></label></div>
    </div>
  </div></section>
}

function ResourceList({ resources, onRemove, empty }: { resources: Array<Record<string, unknown>>; onRemove: (index: number) => void; empty: string }) {
  if (!resources.length) return <p className="overlay-empty">{t(empty)}</p>
  return <ul className="overlay-resource-list">{resources.map((resource, index) => <li key={`${String(resource.name)}-${index}`}><span><strong>{String(resource.name || t('未命名'))}</strong><small>{String(resource.type || 'resource')}{resource.server ? ` · ${String(resource.server)}:${String(resource.port ?? '')}` : ''}</small></span><button type="button" aria-label={t('移除 {{name}}', { name: String(resource.name) })} onClick={() => onRemove(index)}>{t('移除')}</button></li>)}</ul>
}

function ProfileOverlayPreviewDialog({ preview, tab, onTabChange, onClose }: { preview: ProfileOverlayPreview; tab: PreviewTab; onTabChange: (tab: PreviewTab) => void; onClose: () => void }) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [onClose])
  const tabs: Array<{ key: PreviewTab; label: string }> = [
    { key: 'changes', label: '变化摘要' },
    { key: 'source', label: '原始来源' },
    { key: 'overlay', label: '附加配置' },
    { key: 'effective', label: '有效来源' },
    { key: 'dns', label: 'Hosts 与 DNS' },
    { key: 'final', label: '最终 mihomo' },
  ]
  const content = {
    changes: '',
    source: preview.source_yaml,
    overlay: preview.overlay_yaml,
    effective: preview.effective_profile_yaml,
    dns: preview.effective_dns_yaml,
    final: preview.final_mihomo_yaml,
  }
  return <dialog className="profile-overlay-preview-dialog" open aria-modal="true" aria-labelledby="overlay-preview-title">
    <header>
      <div><small>COMPOSITION PREVIEW</small><h2 id="overlay-preview-title">{t('最终配置预览')}</h2><p>{t(preview.validation)}</p></div>
      <button type="button" autoFocus aria-label={t('关闭最终配置预览')} onClick={onClose}>×</button>
    </header>
    <nav aria-label={t('配置预览层级')}>
      {tabs.filter(item => item.key !== 'dns' || preview.effective_dns_yaml).map(item => <button
        key={item.key} type="button" className={tab === item.key ? 'active' : ''} onClick={() => onTabChange(item.key)}
      >{t(item.label)}</button>)}
    </nav>
    {tab === 'changes' ? <div className="overlay-preview-changes">
      <OverlayMetric value={`+${preview.diff.proxies_added.length}/-${preview.diff.proxies_removed.length}`} label="节点" />
      <OverlayMetric value={`+${preview.diff.groups_added.length}/-${preview.diff.groups_removed.length}`} label="策略组" />
      <OverlayMetric value={signed(preview.diff.rule_count_delta)} label="规则" />
      <OverlayMetric value={preview.effective_inventory.rule_count} label="最终规则数" />
      <div><strong>{t('组合顺序')}</strong><p>{t('OpenSurge 系统与设备规则 → 高优先级自定义规则 → 订阅规则 → 专家低优先级规则 → 最终 MATCH')}</p></div>
    </div> : <>
      {tab === 'dns' && Boolean(preview.dns_self_references?.length) && <p className="notice warn">
        {t('以下解析配置指向 Mihomo 自身的 DNS 监听地址，可能导致循环。')} <code>{preview.dns_self_references?.join(', ')}</code>
      </p>}
      <pre tabIndex={0}>{content[tab]}</pre>
    </>}
    <footer><span>{t('预览可能包含节点参数，仅通过本机认证控制面展示。')}</span><button type="button" onClick={onClose}>{t('完成')}</button></footer>
  </dialog>
}

function shareLinkErrorMessage(error: ProxyShareLinkError) {
  if (error.reason === 'unsupported') return t('第 {{line}} 行：不支持 {{scheme}} 分享链接。', { line: error.line, scheme: error.scheme || t('未知协议') })
  if (error.reason === 'missing_server') return t('第 {{line}} 行：分享链接缺少服务器。', { line: error.line })
  if (error.reason === 'missing_port') return t('第 {{line}} 行：分享链接缺少有效端口。', { line: error.line })
  if (error.reason === 'missing_credentials') return t('第 {{line}} 行：分享链接缺少凭据。', { line: error.line })
  return t('第 {{line}} 行：分享链接格式无效。', { line: error.line })
}

function expertOperationCount(document: ProfileOverlayDocument) {
  const guidedDNSFields = new Set(['hosts-file', 'use-hosts', 'use-system-hosts'])
  return document.rules.append_before_match.length
    + document.proxies.replace.length
    + Object.keys(document.proxy_providers.add).length
    + Object.keys(document.proxy_providers.replace).length
    + document.proxy_groups.add.length
    + document.proxy_groups.replace.length
    + document.proxy_groups.patch.length
    + Object.keys(document.rule_providers.add).length
    + Object.keys(document.rule_providers.replace).length
    + Object.keys(document.dns.merge).filter(field => !guidedDNSFields.has(field)).length
    + Object.keys(document.dns.append).length
}

function booleanSetting(value: unknown, fallback: boolean) {
  return typeof value === 'boolean' ? value : fallback
}

function splitHostsInputs(value: unknown) {
  const content = typeof value === 'string' ? value : ''
  const begin = content.indexOf(nativeHostsBegin)
  const end = content.indexOf(nativeHostsEnd)
  if (begin < 0 || end < 0 || end < begin) return { standard: content, native: '' }

  let standardBefore = content.slice(0, begin)
  if (standardBefore.endsWith('\n\n')) standardBefore = standardBefore.slice(0, -2)
  const standardAfter = content.slice(end + nativeHostsEnd.length)

  let native = content.slice(begin + nativeHostsBegin.length, end)
  if (native.startsWith('\r\n')) native = native.slice(2)
  else if (native.startsWith('\n')) native = native.slice(1)
  if (native.endsWith('\r\n')) native = native.slice(0, -2)
  else if (native.endsWith('\n')) native = native.slice(0, -1)

  return { standard: `${standardBefore}${standardAfter}`, native }
}

function joinHostsInputs(standard: string, native: string) {
  const cleanStandard = standard.replace(/^\uFEFF/, '')
  const cleanNative = native.replace(/^\uFEFF/, '')
  if (!cleanNative.trim()) return cleanStandard
  const prefix = cleanStandard ? `${cleanStandard}\n\n` : ''
  return `${prefix}${nativeHostsBegin}\n${cleanNative}\n${nativeHostsEnd}`
}

function hostsEntryCount(value: unknown) {
  const { standard, native } = splitHostsInputs(value)
  let count = 0
  for (const raw of standard.split('\n')) {
    const line = raw.replace(/#.*/, '').trim()
    if (!line) continue
    const fields = line.split(/\s+/)
    if (fields.length >= 2) count += fields.length - 1
  }
  for (const raw of native.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line === 'hosts:' || line.startsWith('- ')) continue
    if (line.includes(':')) count += 1
  }
  return count
}

function lines(values: string[]) {
  return values.join('\n')
}

function editorLines(value: string) {
  return value.split(/\r?\n/)
}

function parseLines(value: string) {
  return [...new Set(editorLines(value).map(line => line.trim()).filter(Boolean))]
}

function normalizeGuidedDocumentForSave(document: ProfileOverlayDocument) {
  const next = structuredClone(document)
  next.rules.prepend = parseLines(lines(next.rules.prepend))
  return next
}

function signed(value: number) {
  return value >= 0 ? `+${value}` : String(value)
}
