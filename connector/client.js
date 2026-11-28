/**
 * Browser half of dsh-access-connector — M0 skeleton.
 *
 * Registers one Settings section that states the current stage. It reads no
 * Host data yet: the panel proves the bundle's Client half loads, the locale
 * namespace resolves, and the section appears beside the shipped entries.
 */
window.__ModuleLoader__.load({
  id: 'dsh-access-connector',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const en = {
      title: 'DSH Access',
      description: 'Let paired phones and desktops reach this DSH. Access is off until you enable it.',
      statusLabel: 'Client listener',
      statusValue: 'Not enabled',
      stage: 'M0 skeleton — no listener, no pairing, no exposed port.',
      hint: 'Installing this bundle changes nothing yet. Enabling, pairing, device keys and audit arrive in M1.',
      footer: 'Connector 0.0.1',
    }
    const zh = {
      title: 'DSH Access',
      description: '让已配对的手机与桌面端接入这台 DSH。开启前不开放任何入口。',
      statusLabel: '客户端监听',
      statusValue: '未启用',
      stage: 'M0 骨架 —— 无监听、无配对、不开放端口。',
      hint: '当前安装此 bundle 不改变任何行为。开启、配对、设备密钥与审计在 M1 落地。',
      footer: '连接插件 0.0.1',
    }

    function Panel(props) {
      const t = typeof props.t === 'function' ? props.t : key => key
      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 14, padding: '2px 0', maxWidth: 640 },
      },
      h('div', null,
        h('div', { style: { fontSize: 15, fontWeight: 600, lineHeight: 1.4 } }, t('title')),
        h('div', { style: { fontSize: 13, opacity: 0.72, marginTop: 4, lineHeight: 1.6 } }, t('description')),
      ),
      h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 10,
          padding: '10px 12px', borderRadius: 8,
          border: '1px solid rgba(127, 127, 127, 0.28)',
        },
      },
      h('span', {
        'aria-hidden': true,
        style: { width: 8, height: 8, borderRadius: 4, background: '#9aa4b2', flex: 'none' },
      }),
      h('div', { style: { flex: 1, fontSize: 13 } }, t('statusLabel')),
      h('div', { style: { fontSize: 13, fontWeight: 600, opacity: 0.85 } }, t('statusValue')),
      ),
      h('div', { style: { fontSize: 12, opacity: 0.62, lineHeight: 1.7 } }, t('stage')),
      h('div', { style: { fontSize: 12, opacity: 0.62, lineHeight: 1.7 } }, t('hint')),
      h('div', { style: { fontSize: 11, opacity: 0.45 } }, t('footer')),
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
