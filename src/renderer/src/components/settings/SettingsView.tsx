import * as RadixDialog from '@radix-ui/react-dialog'
import { Server, Settings, SlidersHorizontal, X } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { SwitchPill } from '@/components/ui/Controls'
import { HermesGatewaySettingsPanel } from '@/components/hermes/HermesGatewaySettingsPanel'
import { HermesAccountsSettingsPanel } from '@/components/hermes/HermesAccountsSettingsPanel'
import { IconButton } from '@/components/ui/IconButton'
import { ScrollFade } from '@/components/ui/ScrollFade'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { cn } from '@/lib/cn'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { HERMES_BUSY_SEND_MODES, HERMES_TIMELINE_COLORS, usePrefsStore, type Locale, type ThemePref } from '@/store/prefsStore'
import { HermesBubblePreferences } from './HermesBubblePreferences'
import { IntelligentUiSettings } from './IntelligentUiSettings'

function AppearanceSettings() {
  const t = useT()
  const {
    theme, locale, setTheme, setLocale, hermesModelPickerEnabled, setHermesModelPickerEnabled,
    hermesNotificationsEnabled, setHermesNotificationsEnabled,
    hermesBusySendMode, setHermesBusySendMode,
    hermesTimelineColor, setHermesTimelineColor
  } = usePrefsStore(useShallow((s) => ({
    theme: s.theme,
    locale: s.locale,
    setTheme: s.setTheme,
    setLocale: s.setLocale,
    hermesModelPickerEnabled: s.hermesModelPickerEnabled,
    setHermesModelPickerEnabled: s.setHermesModelPickerEnabled,
    hermesNotificationsEnabled: s.hermesNotificationsEnabled,
    setHermesNotificationsEnabled: s.setHermesNotificationsEnabled,
    hermesBusySendMode: s.hermesBusySendMode,
    setHermesBusySendMode: s.setHermesBusySendMode,
    hermesTimelineColor: s.hermesTimelineColor,
    setHermesTimelineColor: s.setHermesTimelineColor
  })))
  return (
    <div className="card-surface divide-y-[0.5px] divide-[var(--settings-edge)]">
      <HermesBubblePreferences />
      <IntelligentUiSettings />
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
        <div>
          <p className="text-[13.5px] font-medium text-ink">{t('聊天时间线颜色')}</p>
          <p className="mt-0.5 text-[12px] text-ink-secondary">{t('默认黑白灰，也可跟随当前 Bot 主题色。')}</p>
        </div>
        <SegmentedControl
          aria-label={t('聊天时间线颜色')}
          size="sm"
          value={hermesTimelineColor}
          onValueChange={setHermesTimelineColor}
          options={HERMES_TIMELINE_COLORS.map((opt) => ({ ...opt, label: t(opt.label) }))}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
        <p className="text-[13.5px] font-medium text-ink">{t('Bot 工作时的发送方式')}</p>
        <SegmentedControl aria-label={t('Bot 工作时的发送方式')} size="sm" value={hermesBusySendMode}
          onValueChange={setHermesBusySendMode} options={HERMES_BUSY_SEND_MODES.map((opt) => ({ ...opt, label: t(opt.label) }))} />
      </div>
      <div className="flex items-center justify-between gap-3 px-4 py-3.5">
        <div>
          <p className="text-[13.5px] font-medium text-ink">{t('允许在聊天中切换模型')}</p>
          <p className="mt-0.5 text-[12px] text-ink-secondary">{t('本机设置。关闭后，聊天仍显示会话的模型。')}</p>
        </div>
        <SwitchPill aria-label={t('允许在聊天中切换模型')} checked={hermesModelPickerEnabled} onCheckedChange={setHermesModelPickerEnabled} />
      </div>
      <div className="flex items-center justify-between gap-3 px-4 py-3.5">
        <div>
          <p className="text-[13.5px] font-medium text-ink">{t('桌面通知')}</p>
          <p className="mt-0.5 text-[12px] text-ink-secondary">{t('应用在后台时，提醒回复完成或命令待审批。')}</p>
        </div>
        <SwitchPill aria-label={t('桌面通知')} checked={hermesNotificationsEnabled}
          disabled={!getBridge()?.hermes} onCheckedChange={setHermesNotificationsEnabled} />
      </div>
      <div className="flex items-center justify-between gap-3 px-4 py-3.5">
        <p className="text-[13.5px] font-medium text-ink">{t('Appearance')}</p>
        <SegmentedControl<ThemePref>
          size="sm"
          value={theme}
          onValueChange={setTheme}
          options={[
            { value: 'system', label: t('Match system') },
            { value: 'light', label: t('Light') },
            { value: 'dark', label: t('Dark') }
          ]}
        />
      </div>
      <div className="flex items-center justify-between gap-3 px-4 py-3.5">
        <p className="text-[13.5px] font-medium text-ink">{t('Language')}</p>
        <SegmentedControl<Locale>
          size="sm"
          value={locale}
          onValueChange={setLocale}
          options={[
            { value: 'zh', label: '简体中文' },
            { value: 'en', label: 'English' }
          ]}
        />
      </div>
    </div>
  )
}

export function SettingsView() {
  const t = useT()
  const settingsOpen = useBotStore((s) => s.settingsOpen)
  const tab = useBotStore((s) => s.settingsTab === 'general' || s.settingsTab === 'hermes-gateway' ? s.settingsTab : 'hermes-accounts')
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const nav = [
    { id: 'hermes-accounts', label: t('网关'), line: t('连接与 Bot 同步'), icon: Server },
    { id: 'hermes-gateway', label: t('网关配置'), line: t('模型、工具与渠道'), icon: SlidersHorizontal },
    { id: 'general', label: t('应用偏好'), line: t('外观、气泡与通知'), icon: Settings }
  ] as const
  const activeNav = nav.find(item => item.id === tab) ?? nav[0]

  return (
    <RadixDialog.Root open={settingsOpen} onOpenChange={(open) => setSettingsOpen(open)}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="no-drag fixed inset-0 z-40 bg-black/18 dark:bg-black/55 data-[state=closed]:animate-scrim-out data-[state=open]:animate-scrim-in" />
        <RadixDialog.Content
          data-settings-look="simple"
          className={cn(
            'no-drag fixed top-1/2 left-1/2 z-50 mt-3 flex h-[min(740px,calc(100vh-76px))] w-[min(980px,calc(100vw-48px))] -translate-x-1/2 -translate-y-1/2 overflow-hidden',
            'rounded-[14px] border-[0.5px] border-ink/12 bg-main text-ink shadow-dialog outline-none',
            'data-[state=closed]:animate-dialog-sink data-[state=open]:animate-dialog-rise'
          )}
        >
          <RadixDialog.Description className="sr-only">{t('Hermes Bot 设置面板')}</RadixDialog.Description>
          <nav
            aria-label={t('设置导航')}
            className="flex w-[220px] shrink-0 flex-col gap-1 px-3 py-3 shadow-[inset_-0.5px_0_0_var(--settings-edge)]"
          >
            <div className="px-2 pt-1 pb-2.5">
              <p className="text-[13.5px] font-semibold tracking-tight text-ink">Hermes Bot</p>
              <p className="text-[11.5px] text-ink-muted">{t('桌面控制台')}</p>
            </div>
            {nav.map(({ id, icon: Icon, label, line }) => {
              const active = tab === id
              return (
                <button
                  key={id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'press flex h-11 w-full shrink-0 items-center gap-2.5 rounded-lg px-2 text-left transition-colors',
                    active ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
                  )}
                  onClick={() => setSettingsOpen(true, id)}
                >
                  <span
                    className={cn(
                      'grid size-6 shrink-0 place-items-center rounded-[6px]',
                      active ? 'bg-ink text-main' : 'bg-ink/[0.06] text-ink-secondary'
                    )}
                  >
                    <Icon className="size-3.5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] leading-4 font-medium">{label}</span>
                    <span className="block truncate text-[11px] leading-3.5 text-ink-muted">{line}</span>
                  </span>
                </button>
              )
            })}
          </nav>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <header className="flex h-13 shrink-0 items-center justify-between px-8 pt-2">
              <RadixDialog.Title className="truncate text-[16px] font-semibold tracking-tight text-ink">
                {activeNav.label}
              </RadixDialog.Title>
              <RadixDialog.Close asChild>
                <IconButton label={t('Close')} size="sm" className="-mr-2">
                  <X />
                </IconButton>
              </RadixDialog.Close>
            </header>
            <ScrollFade fadeColor="main" viewportClassName="px-8 pb-10 pt-2">
              <div className="max-w-[640px]">
                {tab === 'general' ? <AppearanceSettings /> :
                  tab === 'hermes-gateway' ? <HermesGatewaySettingsPanel /> : <HermesAccountsSettingsPanel />}
              </div>
            </ScrollFade>
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}
