/**
 * Browser half of dsh-access-connector.
 *
 * One Settings section: shows the client listener and fleet (hub) status, and
 * lets the owner configure the hub address plus its agent token. All reads and
 * writes go through the Host's owner-only routes under `/dsh-access/*`, which
 * authenticate the same browser session that renders this page; the token is
 * write-through and is never echoed back.
 */
window.__ModuleLoader__.load({
  id: 'dsh-access-connector',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const en = {
      title: 'DSH Access',
      description: 'Let paired phones and desktops reach this DSH. Access stays off until you enable it.',
      listenerLabel: 'Client listener',
      listenerOff: 'Not enabled',
      fingerprintLabel: 'Certificate fingerprint',
      pairedLabel: 'Paired devices',
      hubLabel: 'Hub connection',
      hubConnected: 'Connected',
      hubConnecting: 'Connecting…',
      hubConfigured: 'Configured, not connected',
      hubOff: 'Not configured',
      hubConfigTitle: 'Hub server',
      hubConfigHint: 'This DSH keeps one outbound link to your hub. The token is stored in the credentials store and never shown again.',
      hostLabel: 'Host',
      portLabel: 'Port',
      tokenLabel: 'Agent token',
      tokenPlaceholder: 'Paste the token issued by the hub',
      tokenSavedPlaceholder: 'Token saved — leave blank to keep it',
      nameLabel: 'Display name',
      namePlaceholder: 'Optional, shown in the hub roster',
      secureLabel: 'Transport',
      secureAuto: 'Auto (port 443 means TLS)',
      secureOn: 'Always TLS (wss)',
      secureOff: 'Plain (ws)',
      save: 'Save and connect',
      disconnect: 'Disconnect',
      forget: 'Disconnect and forget',
      confirmForget: 'Disconnect and delete the saved host and token?',
      saved: 'Saved. Connecting to the hub…',
      disconnected: 'Disconnected. The saved configuration is kept.',
      forgotten: 'Disconnected, and the saved host and token were deleted.',
      refresh: 'Refresh',
      errHost: 'Enter the hub host.',
      errPort: 'Enter a port between 1 and 65535.',
      tokenInFile: 'The token was saved in the hub config file because the credentials store was unavailable.',
      lastError: 'Last error',
      footer: 'Changes apply to this Host process; no restart is needed.',
    }
    const zh = {
      title: 'DSH Access',
      description: '让已配对的手机与桌面端接入这台 DSH。开启前不开放任何入口。',
      listenerLabel: '客户端监听',
      listenerOff: '未启用',
      fingerprintLabel: '证书指纹',
      pairedLabel: '已配对设备',
      hubLabel: 'Hub 连接',
      hubConnected: '已连接',
      hubConnecting: '连接中…',
      hubConfigured: '已配置，未连接',
      hubOff: '未配置',
      hubConfigTitle: 'Hub 服务器',
      hubConfigHint: '这台 DSH 与 hub 保持一条出站连接。token 存放在凭证库，页面不会回显。',
      hostLabel: '主机',
      portLabel: '端口',
      tokenLabel: 'Agent token',
      tokenPlaceholder: '粘贴 hub 签发的 token',
      tokenSavedPlaceholder: 'token 已保存 —— 留空保持不变',
      nameLabel: '显示名称',
      namePlaceholder: '可选，显示在 hub 主机列表',
      secureLabel: '传输',
      secureAuto: '自动（端口 443 用 TLS）',
      secureOn: '始终 TLS（wss）',
      secureOff: '明文（ws）',
      save: '保存并连接',
      disconnect: '断开',
      forget: '断开并忘记',
      confirmForget: '断开连接，并删除已保存的主机与 token？',
      saved: '已保存，正在连接 hub…',
      disconnected: '已断开，保存的配置保留。',
      forgotten: '已断开，并删除了保存的主机与 token。',
      refresh: '刷新',
      errHost: '请填写 hub 主机。',
      errPort: '请填写 1–65535 之间的端口。',
      tokenInFile: '凭证库不可用，token 被写进了 hub 配置文件。',
      lastError: '最近错误',
      footer: '改动对当前 Host 进程立即生效，不需要重启。',
    }

    const C = {
      label: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      tertiary: 'var(--dsw-alias-label-tertiary)',
      border: 'var(--dsw-alias-border-l2)',
      card: 'var(--dsw-alias-bg-layer-1)',
      inputBg: 'var(--dsw-alias-bg-layer-2)',
      primary: 'var(--dsw-alias-button-primary-fill)',
      onPrimary: 'var(--dsw-alias-label-primary-foreground)',
      error: 'var(--dsw-alias-state-error-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      radius: 'var(--dsw-radius-md)',
      mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    }

    async function request(path, init = {}) {
      const options = { method: init.method ?? 'GET', credentials: 'same-origin' }
      if (init.body !== undefined) {
        options.headers = { 'content-type': 'application/json' }
        options.body = JSON.stringify(init.body)
      }
      const response = await fetch(path, options)
      let data
      try {
        data = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (!response.ok || data?.ok === false) throw new Error(data?.error ?? `HTTP ${response.status}`)
      return data.value
    }

    function fieldStyle() {
      return {
        width: '100%',
        boxSizing: 'border-box',
        padding: '7px 10px',
        borderRadius: C.radius,
        border: `1px solid ${C.border}`,
        background: C.inputBg,
        color: C.label,
        font: 'inherit',
        fontSize: 13,
        lineHeight: 1.5,
        outline: 'none',
      }
    }

    function labelStyle() {
      return { fontSize: 12, color: C.secondary, marginBottom: 4 }
    }

    function buttonStyle(kind, disabled) {
      const base = {
        padding: '7px 14px',
        borderRadius: C.radius,
        font: 'inherit',
        fontSize: 13,
        lineHeight: 1.4,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        border: '1px solid transparent',
        background: 'transparent',
        color: C.label,
      }
      if (kind === 'primary') return { ...base, background: C.primary, color: C.onPrimary }
      if (kind === 'danger') return { ...base, borderColor: C.border, color: C.error }
      return { ...base, borderColor: C.border }
    }

    function dotStyle(color) {
      return { width: 8, height: 8, borderRadius: 4, background: color, flex: 'none' }
    }

    function StatusRow({ t, label, value, tone, detail }) {
      return h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10, padding: '6px 0' } },
        h('span', { style: dotStyle(tone), 'aria-hidden': true }),
        h('span', { style: { flex: 'none', minWidth: 120, fontSize: 13, color: C.secondary } }, label),
        h('span', { style: { minWidth: 0, fontSize: 13, color: C.label, wordBreak: 'break-word' } }, value),
        detail ? h('span', { style: { fontSize: 12, color: C.tertiary, marginLeft: 'auto' } }, detail) : null,
      )
    }

    function Panel(props) {
      const t = typeof props.t === 'function' ? props.t : key => key
      const [status, setStatus] = React.useState(null)
      const [form, setForm] = React.useState({ host: '', port: '', name: '', token: '', secure: 'auto' })
      const [message, setMessage] = React.useState(null)
      const [loadError, setLoadError] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const filled = React.useRef(false)

      const load = React.useCallback(async () => {
        try {
          const value = await request('/dsh-access/status')
          setStatus(value)
          setLoadError('')
          if (!filled.current && value?.hub?.config) {
            filled.current = true
            const cfg = value.hub.config
            setForm({
              host: cfg.host ?? '',
              port: cfg.port ? String(cfg.port) : '',
              name: cfg.name ?? '',
              token: '',
              secure: cfg.secure === true ? 'true' : cfg.secure === false ? 'false' : 'auto',
            })
          }
        } catch (error) {
          setLoadError(String(error?.message ?? error))
        }
      }, [])

      React.useEffect(() => {
        void load()
        const timer = setInterval(() => { void load() }, 5000)
        return () => clearInterval(timer)
      }, [load])

      const hub = status?.hub
      const configured = Boolean(hub?.configured)
      const connected = Boolean(hub?.connected)
      const connecting = Boolean(hub?.connecting)

      async function save() {
        const host = form.host.trim()
        const port = Number(form.port)
        if (!host) { setMessage({ kind: 'error', text: t('errHost') }); return }
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          setMessage({ kind: 'error', text: t('errPort') })
          return
        }
        setBusy('save')
        setMessage(null)
        try {
          const body = { host, port }
          const token = form.token.trim()
          if (token !== '') body.token = token
          const name = form.name.trim()
          if (name !== '') body.name = name
          if (form.secure !== 'auto') body.secure = form.secure === 'true'
          const value = await request('/dsh-access/hub/connect', { method: 'POST', body })
          setStatus(previous => (previous ? { ...previous, hub: { ...previous.hub, ...value } } : previous))
          setForm(previous => ({ ...previous, token: '' }))
          setMessage({ kind: 'ok', text: t('saved') })
          void load()
        } catch (error) {
          setMessage({ kind: 'error', text: String(error?.message ?? error) })
        } finally {
          setBusy('')
        }
      }

      async function disconnect(forget) {
        if (forget && typeof window !== 'undefined' && !window.confirm(t('confirmForget'))) return
        setBusy(forget ? 'forget' : 'disconnect')
        setMessage(null)
        try {
          const value = await request('/dsh-access/hub/disconnect', {
            method: 'POST',
            body: forget ? { forget: true } : {},
          })
          setStatus(previous => (previous ? { ...previous, hub: { ...previous.hub, ...value } } : previous))
          if (forget) {
            filled.current = true
            setForm({ host: '', port: '', name: '', token: '', secure: 'auto' })
          }
          setMessage({ kind: 'ok', text: forget ? t('forgotten') : t('disconnected') })
          void load()
        } catch (error) {
          setMessage({ kind: 'error', text: String(error?.message ?? error) })
        } finally {
          setBusy('')
        }
      }

      const hubTone = connected ? C.success : connecting ? C.warn : configured ? C.warn : C.tertiary
      const hubText = connected ? t('hubConnected') : connecting ? t('hubConnecting') : configured ? t('hubConfigured') : t('hubOff')
      const listenerText = status?.enabled
        ? `${status.bindAddress ?? '0.0.0.0'}:${status.port ?? '?'}`
        : t('listenerOff')

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16, padding: '2px 0', maxWidth: 720 } },

        h('div', null,
          h('div', { style: { fontSize: 15, fontWeight: 600, lineHeight: 1.4, color: C.label } }, t('title')),
          h('div', { style: { fontSize: 13, color: C.secondary, marginTop: 4, lineHeight: 1.6 } }, t('description')),
        ),

        loadError !== ''
          ? h('div', { role: 'alert', style: { fontSize: 12, color: C.error, lineHeight: 1.6 } }, loadError)
          : null,

        h('div', {
          style: {
            display: 'flex', flexDirection: 'column', gap: 2,
            padding: '10px 14px', borderRadius: C.radius,
            border: `1px solid ${C.border}`, background: C.card,
          },
        },
        h(StatusRow, { t, label: t('listenerLabel'), value: listenerText, tone: status?.enabled ? C.success : C.tertiary }),
        h(StatusRow, {
          t, label: t('hubLabel'), value: hubText, tone: hubTone,
          detail: hub?.hub ? hub.hub : undefined,
        }),
        status?.enabled && status?.fingerprint
          ? h('div', { style: { display: 'flex', gap: 10, padding: '6px 0', alignItems: 'baseline' } },
            h('span', { style: { flex: 'none', minWidth: 120, fontSize: 13, color: C.secondary } }, t('fingerprintLabel')),
            h('code', {
              title: status.fingerprint,
              style: { fontSize: 11, fontFamily: C.mono, color: C.tertiary, wordBreak: 'break-all' },
            }, status.fingerprint.length > 47 ? `${status.fingerprint.slice(0, 47)}…` : status.fingerprint),
          )
          : null,
        h(StatusRow, {
          t, label: t('pairedLabel'), value: String(status?.paired ?? 0), tone: C.tertiary,
        }),
        hub?.lastError
          ? h('div', { style: { fontSize: 12, color: C.error, lineHeight: 1.6, paddingTop: 4, wordBreak: 'break-word' } },
            `${t('lastError')}: ${hub.lastError}`)
          : null,
        ),

        h('div', {
          style: {
            display: 'flex', flexDirection: 'column', gap: 10,
            padding: '14px', borderRadius: C.radius,
            border: `1px solid ${C.border}`, background: C.card,
          },
        },
        h('div', { style: { fontSize: 14, fontWeight: 600, color: C.label } }, t('hubConfigTitle')),
        h('div', { style: { fontSize: 12, color: C.secondary, lineHeight: 1.6 } }, t('hubConfigHint')),

        h('div', { style: { display: 'flex', gap: 10 } },
          h('div', { style: { flex: 1 } },
            h('div', { style: labelStyle() }, t('hostLabel')),
            h('input', {
              type: 'text', value: form.host, placeholder: 'hub.example.com',
              autoComplete: 'off', spellCheck: false,
              onChange: event => setForm(previous => ({ ...previous, host: event.target.value })),
              style: fieldStyle(),
            }),
          ),
          h('div', { style: { width: 110 } },
            h('div', { style: labelStyle() }, t('portLabel')),
            h('input', {
              type: 'number', min: 1, max: 65535, value: form.port, placeholder: '8788',
              onChange: event => setForm(previous => ({ ...previous, port: event.target.value })),
              style: fieldStyle(),
            }),
          ),
        ),

        h('div', null,
          h('div', { style: labelStyle() }, t('tokenLabel')),
          h('input', {
            type: 'password', value: form.token, autoComplete: 'new-password', spellCheck: false,
            placeholder: configured ? t('tokenSavedPlaceholder') : t('tokenPlaceholder'),
            onChange: event => setForm(previous => ({ ...previous, token: event.target.value })),
            style: fieldStyle(),
          }),
          configured && hub?.config?.tokenInFile
            ? h('div', { style: { fontSize: 12, color: C.warn, marginTop: 4, lineHeight: 1.6 } }, t('tokenInFile'))
            : null,
        ),

        h('div', { style: { display: 'flex', gap: 10 } },
          h('div', { style: { flex: 1 } },
            h('div', { style: labelStyle() }, t('nameLabel')),
            h('input', {
              type: 'text', value: form.name, placeholder: t('namePlaceholder'),
              autoComplete: 'off', spellCheck: false,
              onChange: event => setForm(previous => ({ ...previous, name: event.target.value })),
              style: fieldStyle(),
            }),
          ),
          h('div', { style: { width: 220 } },
            h('div', { style: labelStyle() }, t('secureLabel')),
            h('select', {
              value: form.secure,
              onChange: event => setForm(previous => ({ ...previous, secure: event.target.value })),
              style: fieldStyle(),
            },
            h('option', { value: 'auto' }, t('secureAuto')),
            h('option', { value: 'true' }, t('secureOn')),
            h('option', { value: 'false' }, t('secureOff')),
            ),
          ),
        ),

        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', paddingTop: 2 } },
          h('button', {
            type: 'button', onClick: save, disabled: busy !== '',
            style: buttonStyle('primary', busy !== ''),
          }, busy === 'save' ? '…' : t('save')),
          h('button', {
            type: 'button', onClick: () => void disconnect(false),
            disabled: busy !== '' || (!configured && !connected && !connecting),
            style: buttonStyle('secondary', busy !== '' || (!configured && !connected && !connecting)),
          }, t('disconnect')),
          h('button', {
            type: 'button', onClick: () => void disconnect(true),
            disabled: busy !== '' || !configured,
            style: buttonStyle('danger', busy !== '' || !configured),
          }, t('forget')),
          h('button', {
            type: 'button', onClick: () => void load(), disabled: busy !== '',
            style: buttonStyle('secondary', busy !== ''),
          }, t('refresh')),
        ),

        message
          ? h('div', {
            role: message.kind === 'error' ? 'alert' : 'status',
            style: { fontSize: 12, lineHeight: 1.6, color: message.kind === 'error' ? C.error : C.success },
          }, message.text)
          : null,

        h('div', { style: { fontSize: 11, color: C.tertiary } }, t('footer')),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('dshAccess', { en, zh }))
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-access',
          order: 60,
          label: 'DSH Access',
          locale: 'dshAccess',
        }, Panel))
      },
    }
  },
})
