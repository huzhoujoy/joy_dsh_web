/**
 * Narrow-viewport bottom tab bar (the `shell.nav` occupant).
 *
 * Two tabs mirror what a phone user switches between: the session list (the
 * sidebar drawer) and the current conversation. The frame mounts this seat
 * only below the drawer breakpoint, so the wide layout never renders it. The
 * list tab is current while the drawer is open; the conversation tab is
 * current while it is closed and no global panel is selected.
 */
import clsx from 'clsx'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconNewChatOutlineRegular, IconPanelLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import css from './MobileTabBar.module.css'

/** Injected share of the bottom tab bar: shell actions plus the drawer presentation source. */
export type MobileTabBarInjected = {
  toggleSidebar: () => void
  /** Select a global panel, or null to return to the Conversation. */
  selectPanel: (id: MainPanelId | null) => void
  hooks: {
    /** Resolved sidebar presentation; the drawer is open while `drawer && !collapsed`. */
    listOpen: HostObservable<{ readonly drawer: boolean; readonly collapsed: boolean }>
  }
}

/** Composed props of the bottom tab bar: runtime seats, locale, and injected actions. */
export type MobileTabBarProps =
  & PropsRuntime<'shell.nav'>
  & PropsLocale<'sidebar'>
  & InjectFace<MobileTabBarInjected>

/**
 * Render the bottom tab bar.
 * @param props - composed slot props (panel info, shell actions, drawer source, locale).
 * @returns the tab bar element tree.
 */
export function MobileTabBar({
  useListOpen, usePanelInfo, toggleSidebar, selectPanel, t,
}: MobileTabBarProps) {
  const sidebar = useListOpen(state => state)
  const panelId = usePanelInfo(info => info.activePanelId)
  const listActive = sidebar.drawer && !sidebar.collapsed
  const conversationActive = !listActive && panelId === null
  return (
    <nav className={css.bar} aria-label={t('mobile.tabs.label')}>
      <button
        type="button"
        className={clsx(css.tab, listActive && css.tabActive)}
        aria-current={listActive ? 'page' : undefined}
        onClick={() => { toggleSidebar() }}
      >
        <span className={css.tabIcon} aria-hidden="true"><IconPanelLeftOutlineRegular size={18} /></span>
        <span className={css.tabLabel}>{t('mobile.tab.sessions')}</span>
      </button>
      <button
        type="button"
        className={clsx(css.tab, conversationActive && css.tabActive)}
        aria-current={conversationActive ? 'page' : undefined}
        onClick={() => {
          if (panelId !== null) selectPanel(null)
          if (listActive) toggleSidebar()
        }}
      >
        <span className={css.tabIcon} aria-hidden="true"><IconNewChatOutlineRegular size={18} /></span>
        <span className={css.tabLabel}>{t('mobile.tab.conversation')}</span>
      </button>
    </nav>
  )
}
