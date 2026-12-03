import { useEffect } from 'react'
import { Link, Outlet, createRootRoute, createRoute, createRouter, createHashHistory, useRouterState } from '@tanstack/react-router'
import { QueryClient, useIsFetching, useIsMutating, useQuery } from '@tanstack/react-query'
import { useAppContext } from './lib/app-context'
import { useNavigationCount } from './lib/use-navigation-count'
import { useReviewRequests } from './lib/use-review-requests'
import { loadReviewSnoozes } from './lib/storage'
import { fetchViewer } from './lib/github'
import type { InboxShow, InboxTab } from './lib/types'
import { InboxPage } from './routes/inbox'
import { SettingsPage } from './routes/settings'
import { ReviewsPage } from './routes/reviews'

function updateFavicon(hasForMeEntries: boolean, syncing: boolean) {
  const backgroundFill = hasForMeEntries ? '%23facc15' : 'white'
  const backgroundStroke = hasForMeEntries ? '%23a16207' : '%23111827'
  const badge = syncing
    ? "%3Ccircle cx='47' cy='17' r='8' fill='%233b82f6' stroke='white' stroke-width='3'/%3E"
    : ''
  const href = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Ccircle cx='32' cy='32' r='22' fill='${backgroundFill}' stroke='${backgroundStroke}' stroke-width='4'/%3E%3Cpath d='M32 16c-6.6 0-12 5.4-12 12v7.2c0 2.2-.8 4.4-2.3 6l-2.9 3.2c-.7.8-.1 2 1 2h32.4c1.1 0 1.7-1.2 1-2l-2.9-3.2c-1.5-1.6-2.3-3.8-2.3-6V28c0-6.6-5.4-12-12-12Z' fill='%23111827'/%3E%3Cpath d='M27 49a5 5 0 0 0 10 0' fill='none' stroke='%23111827' stroke-width='3.5' stroke-linecap='round'/%3E${badge}%3C/svg%3E`
  let link = document.querySelector("link[rel='icon']") as HTMLLinkElement | null
  if (!link) {
    link = document.createElement('link')
    link.rel = 'icon'
    document.head.appendChild(link)
  }
  link.href = href
}

function RootLayout() {
  const { token, preferences } = useAppContext()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  useReviewRequests(token, preferences.autoRefreshSeconds)
  const viewerQuery = useQuery({
    queryKey: ['viewer', token],
    enabled: Boolean(token),
    staleTime: 10 * 60_000,
    queryFn: () => fetchViewer(token),
  })
  useQuery({
    queryKey: ['review-snoozes', viewerQuery.data?.id],
    enabled: Boolean(token && viewerQuery.data) && pathname !== '/reviews',
    queryFn: () => loadReviewSnoozes(viewerQuery.data!.id),
    refetchInterval: Math.max(preferences.autoRefreshSeconds, 120) * 1000,
    refetchOnWindowFocus: 'always',
  })
  const inboxCount = useNavigationCount('inbox')
  const reviewsCount = useNavigationCount('reviews')
  const fetchingInbox = useIsFetching({ queryKey: ['notifications', token] })
  const refreshingInbox = useIsMutating({ mutationKey: ['refresh-inbox', token] })
  const syncing = fetchingInbox > 0 || refreshingInbox > 0

  useEffect(() => { updateFavicon((inboxCount ?? 0) > 0, syncing) }, [inboxCount, syncing])

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="container" style={{ padding: 0 }}>
          <div className="topbar-row">
            <nav>
              <Link className={pathname === '/' ? 'active' : ''} to="/" search={{ show: 'unread', selected: '', tab: 'for-me' }}>Inbox{inboxCount === undefined ? '' : ` (${inboxCount})`}</Link>
              <Link className={pathname === '/reviews' ? 'active' : ''} to="/reviews" search={{ selected: '' }}>Reviews{reviewsCount === undefined ? '' : ` (${reviewsCount})`}</Link>
              <Link className={pathname === '/settings' ? 'active' : ''} to="/settings">Settings</Link>
              {token ? <span className="muted small">Browser-local GitHub token active</span> : <span className="muted small">No token loaded</span>}
            </nav>
            <div className="build-meta small">
              <a className="btn secondary" href="https://ko-fi.com/A0A6DPF5O" target="_blank" rel="noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <img src="https://storage.ko-fi.com/cdn/logomarkLogo.png" alt="Ko-fi" style={{ width: 16, height: 16, display: 'block' }} />
                <span>Thank you</span>
              </a>
            </div>
          </div>
        </div>
      </header>
      <main className="container">
        <Outlet />
      </main>
    </div>
  )
}

export const rootRoute = createRootRoute({ component: RootLayout })

export const inboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: InboxPage,
  validateSearch: (search: Record<string, unknown>): { show: InboxShow; selected: string; tab: InboxTab } => ({
    show: search.show === 'all' ? 'all' : 'unread',
    selected: typeof search.selected === 'string' ? search.selected : '',
    tab: search.tab === 'watching' || search.tab === 'drafts' || search.tab === 'snoozed' ? search.tab : 'for-me',
  }),
})

export const reviewsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/reviews',
  component: ReviewsPage,
  validateSearch: (search: Record<string, unknown>) => ({
    selected: typeof search.selected === 'string' ? search.selected : '',
  }),
})

export const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: SettingsPage,
})

const routeTree = rootRoute.addChildren([inboxRoute, reviewsRoute, settingsRoute])

export function buildRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
    history: createHashHistory(),
  })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof buildRouter>
  }
}
