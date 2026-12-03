import { startTransition, useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useMutationState, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { inboxRoute } from '../router'
import { useAppContext } from '../lib/app-context'
import { useInboxSnoozes } from '../lib/use-inbox-snoozes'
import { activeInboxThreads, inboxTabFor } from '../lib/inbox'
import { GitHubTokenControls } from '../components/github-token-controls'
import { ApprovalBadge, EMPTY_REVIEW_DRAFT, PullRequestPreview, PullRequestStateBadge } from '../components/pull-request-preview'
import { buildThreadPreview, fetchNotifications, fetchPullRequestDetails, fetchViewer, latestReviewAuthors, markThreadRead, parsePullRequestApiUrl, resolveNotificationWebUrl, sortNotificationThreadsOldestFirst } from '../lib/github'
import { formatDateTime, formatRelativeTime, formatStaleness } from '../lib/format'
import { clearPreviewCaches, deleteInboxSnooze, loadInboxSnapshot, loadPreviewSnapshot, saveInboxSnapshot, savePreviewSnapshot } from '../lib/storage'
import type { InboxShow, InboxSnapshot, InboxSnooze, InboxTab, NotificationThread, PullRequestData, ReviewDraft, ThreadPreview } from '../lib/types'

const PREVIEW_CACHE_TTL_MS = 60_000
const TAB_LABELS: Record<InboxTab, string> = { 'for-me': 'For me', watching: 'Watching', drafts: 'Drafts', snoozed: 'Snoozed' }

type MarkReadRequest = { threads: NotificationThread[]; token: string; show: InboxShow; viewerId?: string; restored: InboxSnooze[] }

class MarkReadError extends Error {
  constructor(readonly failedThreads: NotificationThread[], message: string) {
    super(message)
  }
}

function markSnapshotRead(snapshot: InboxSnapshot, threads: NotificationThread[]): InboxSnapshot {
  const ids = new Set(threads.map((thread) => thread.id))
  const now = new Date().toISOString()
  return {
    ...snapshot,
    threads: snapshot.show === 'unread'
      ? snapshot.threads.filter((thread) => !ids.has(thread.id))
      : snapshot.threads.map((thread) => ids.has(thread.id) ? { ...thread, unread: false, lastReadAt: now } : thread),
    savedAt: now,
  }
}

async function fetchInboxSnapshot(token: string, show: InboxShow, pages: number): Promise<InboxSnapshot> {
  const page = await fetchNotifications(token, show, pages)
  const snapshot: InboxSnapshot = { ...page, show, savedAt: new Date().toISOString(), source: 'network' }
  await saveInboxSnapshot(snapshot)
  return snapshot
}

function isRefreshOverdue(savedAt: string | undefined, autoRefreshSeconds: number): boolean {
  if (!savedAt) return true
  const savedAtMs = new Date(savedAt).getTime()
  if (Number.isNaN(savedAtMs)) return true
  return (Date.now() - savedAtMs) >= Math.max(autoRefreshSeconds, 30) * 1000
}

function prStateIconClass(pr?: PullRequestData) {
  if (!pr) return 'pr-state-icon gray'
  if (pr.merged) return 'pr-state-icon purple'
  if (pr.state.toUpperCase() === 'CLOSED') return 'pr-state-icon red'
  if (pr.isDraft) return 'pr-state-icon gray'
  if (pr.state.toUpperCase() === 'OPEN') return 'pr-state-icon green'
  return 'pr-state-icon gray'
}

function prStateIconLabel(pr?: PullRequestData) {
  if (!pr) return 'PR state unknown'
  if (pr.merged) return 'Merged pull request'
  if (pr.state.toUpperCase() === 'CLOSED') return 'Closed pull request'
  if (pr.isDraft) return 'Draft pull request'
  if (pr.state.toUpperCase() === 'OPEN') return 'Open pull request'
  return `${pr.state} pull request`
}

function formatBadgeText(value: string) {
  const normalized = value
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()
  return normalized ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : value
}

function notificationReasonTone(reason: string): 'amber' | 'gray' | 'blue' {
  if (reason === 'review_requested') return 'amber'
  if (reason === 'subscribed') return 'gray'
  return 'blue'
}

function formatSubjectType(value: string) {
  if (value === 'PullRequest') return 'Pull Request'
  return formatBadgeText(value)
}

async function loadThreadPreview(token: string, thread: NotificationThread): Promise<ThreadPreview> {
  const cached = await loadPreviewSnapshot(thread.id)
  const cachedMatches = cached && cached.preview.thread.updatedAt === thread.updatedAt && (cached.preview.thread.lastReadAt ?? null) === (thread.lastReadAt ?? null)
  const hasReviewRequests = !cached?.preview.pullRequest || cached.preview.pullRequest.reviewRequests !== undefined
  if (cached && cachedMatches && hasReviewRequests && (Date.now() - new Date(cached.savedAt).getTime()) <= PREVIEW_CACHE_TTL_MS) {
    return cached.preview
  }

  try {
    const parsed = parsePullRequestApiUrl(thread.subjectUrl)
    let pr: PullRequestData | undefined
    if (thread.subjectType === 'PullRequest' && parsed) {
      pr = await fetchPullRequestDetails(token, parsed.owner, parsed.repo, parsed.number)
    }
    const resolvedWebUrl = await resolveNotificationWebUrl(token, thread)
    const preview = buildThreadPreview({ ...thread, webUrl: resolvedWebUrl || thread.webUrl }, pr)
    await savePreviewSnapshot(thread.id, { savedAt: new Date().toISOString(), preview })
    return preview
  } catch (error) {
    if (cached && cachedMatches) return cached.preview
    throw error
  }
}

function TokenSetupCard() {
  return (
    <div className="card" style={{ padding: 24, maxWidth: 860 }}>
      <div className="stack">
        <h1 className="title" style={{ fontSize: 28 }}>Local-only GitHub token setup</h1>
        <p className="subtitle">GitHub OAuth via minimal auth broker. Final token stays in browser storage only.</p>
        <div className="notice">
          GitHub login endpoints need tiny proxy because they are not browser-CORS friendly. Proxy should stay stateless and open source.
        </div>
        <GitHubTokenControls showConnectedUser={false} />
      </div>
    </div>
  )
}

export function InboxPage() {
  const { token, preferences, setShow } = useAppContext()
  const { show, selected, tab } = inboxRoute.useSearch()
  const isSnoozedTab = tab === 'snoozed'
  const navigate = useNavigate({ from: inboxRoute.fullPath })
  const queryClient = useQueryClient()
  const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const [stalenessNow, setStalenessNow] = useState(() => Date.now())
  const [reviewDrafts, setReviewDrafts] = useState<Readonly<Record<string, ReviewDraft>>>({})
  const [rangeSelection, setRangeSelection] = useState<{ token: string; tab: InboxTab; show: InboxShow; anchor: string; end: string; ids: string[] }>()

  useEffect(() => { setRangeSelection(undefined) }, [token, tab, show])

  useEffect(() => { setReviewDrafts({}) }, [token])

  useEffect(() => {
    if (preferences.show !== show) {
      setShow(show)
    }
  }, [preferences.show, setShow, show])

  const viewerQuery = useQuery({
    queryKey: ['viewer', token],
    enabled: Boolean(token),
    staleTime: 10 * 60_000,
    queryFn: () => fetchViewer(token),
  })

  const notificationsQuery = useQuery({
    queryKey: ['notifications', token, show],
    enabled: Boolean(token),
    queryFn: async () => {
      try {
        const pages = queryClient.getQueryData<InboxSnapshot>(['notifications', token, show])?.pagesLoaded ?? 1
        return await fetchInboxSnapshot(token, show, pages)
      } catch (error) {
        const cached = await loadInboxSnapshot(show)
        if (cached) return { ...cached, source: 'cache' as const }
        throw error
      }
    },
  })

  const snoozes = useInboxSnoozes(token, viewerQuery.data, preferences.autoRefreshSeconds, (threadIds) => {
    if (!selectedThread || !threadIds.includes(selectedThread.id)) return
    const index = threads.findIndex((thread) => thread.id === selectedThread.id)
    const next = threads.slice(index + 1).find((thread) => !threadIds.includes(thread.id))
      ?? threads.slice(0, index).reverse().find((thread) => !threadIds.includes(thread.id))
    navigate({ search: (prev) => 'tab' in prev && prev.tab === tab ? { ...prev, selected: next?.id ?? '' } : prev, replace: true, resetScroll: false })
  })
  const isInitializingSnoozes = Boolean(token && ((!viewerQuery.isSuccess && !viewerQuery.isError) || snoozes.isLoading))
  const activeThreads = useMemo(() => isInitializingSnoozes ? [] : activeInboxThreads(
    notificationsQuery.data?.threads ?? [], [...snoozes.snoozes, ...snoozes.restored],
  ), [isInitializingSnoozes, notificationsQuery.data?.threads, snoozes.restored, snoozes.snoozes])
  const snoozedThreads = useMemo(() => sortNotificationThreadsOldestFirst(snoozes.snoozes.map(({ thread, snoozedAt, pullRequest }) => ({
    ...thread, unread: false, lastReadAt: snoozedAt, webUrl: pullRequest.url,
  }))), [snoozes.snoozes])
  const activePreviewQueries = useQueries({
    queries: activeThreads.map((thread) => ({
      queryKey: ['preview', token, thread.id],
      enabled: Boolean(token),
      queryFn: () => loadThreadPreview(token, thread),
      staleTime: PREVIEW_CACHE_TTL_MS,
    })),
  })
  const snoozedPreviewQueries = useQueries({
    queries: (isSnoozedTab ? snoozedThreads : []).map((thread) => ({
      queryKey: ['preview', token, thread.id, 'snoozed', thread.lastReadAt],
      enabled: Boolean(token),
      queryFn: () => loadThreadPreview(token, thread),
      staleTime: PREVIEW_CACHE_TTL_MS,
    })),
  })
  const candidates = isSnoozedTab ? snoozedThreads : activeThreads
  const pagePreviewQueries = isSnoozedTab ? snoozedPreviewQueries : activePreviewQueries
  const previewByThreadId = new Map(candidates.map((thread, index) => [thread.id, pagePreviewQueries[index]]))
  const threads = isSnoozedTab ? candidates : candidates.filter((thread, index) => {
    if (thread.subjectType !== 'PullRequest') return tab === 'watching'
    const preview = pagePreviewQueries[index]
    return !preview.isPending && inboxTabFor(thread, preview.data?.pullRequest, viewerQuery.data?.login) === tab
  })
  const isLoadingThreads = isInitializingSnoozes || (!isSnoozedTab && (notificationsQuery.isLoading || candidates.some((thread, index) => thread.subjectType === 'PullRequest' && pagePreviewQueries[index].isPending)))
  const selectedThread = threads.find((thread) => thread.id === selected) ?? threads[0]
  const selectedThreadId = selectedThread?.id ?? ''
  const previewQuery = selectedThread ? previewByThreadId.get(selectedThread.id) : undefined
  const selectedSnooze = isSnoozedTab ? snoozes.snoozes.find((record) => record.thread.id === selectedThread?.id) : undefined
  const pendingReadIds = useMutationState({
    filters: { mutationKey: ['mark-read', token], status: 'pending' },
    select: (mutation) => (mutation.state.variables as MarkReadRequest).threads.map((thread) => thread.id),
  }).flat()
  const activeRange = rangeSelection?.token === token && rangeSelection.tab === tab && rangeSelection.show === show && rangeSelection.end === selectedThreadId ? rangeSelection : undefined
  const selectedIds = new Set(activeRange?.ids ?? (selectedThread ? [selectedThread.id] : []))
  const selectedThreads = threads.filter((thread) => selectedIds.has(thread.id))
  const unreadSelection = isSnoozedTab ? [] : selectedThreads.filter((thread) => thread.unread && !pendingReadIds.includes(thread.id))
  const selectionMarkingRead = selectedThreads.some((thread) => pendingReadIds.includes(thread.id))
  const snoozeSelection = selectedThreads.flatMap((thread) => {
    const pr = previewByThreadId.get(thread.id)?.data?.pullRequest
    return pr ? [{ thread, pr }] : []
  })
  const selectedUrls = selectedThreads.map((thread) => previewByThreadId.get(thread.id)?.data?.thread.webUrl ?? thread.webUrl).filter((url): url is string => Boolean(url))
  const openSelection = () => selectedUrls.forEach((url) => window.open(url, '_blank', 'noopener,noreferrer'))
  const selectThread = (id: string, extend = false) => {
    const anchor = activeRange?.anchor ?? selectedThreadId
    const anchorIndex = threads.findIndex((thread) => thread.id === anchor)
    const endIndex = threads.findIndex((thread) => thread.id === id)
    setRangeSelection(extend && anchorIndex >= 0 ? {
      token, tab, show, anchor, end: id,
      ids: threads.slice(Math.min(anchorIndex, endIndex), Math.max(anchorIndex, endIndex) + 1).map((thread) => thread.id),
    } : undefined)
    startTransition(() => { navigate({ search: (prev) => ({ ...prev, selected: id }), resetScroll: false }) })
  }

  useEffect(() => {
    const visibleIds = new Set(threads.map((thread) => thread.id))
    for (const id of Object.keys(rowRefs.current)) {
      if (!visibleIds.has(id)) {
        delete rowRefs.current[id]
      }
    }
  }, [threads])

  useEffect(() => {
    if (!isLoadingThreads && selected !== selectedThreadId) {
      navigate({ search: (prev) => ({ ...prev, selected: selectedThreadId }), replace: true, resetScroll: false })
    }
  }, [isLoadingThreads, navigate, selected, selectedThreadId])

  const loadMoreMutation = useMutation({
    mutationFn: async () => {
      const nextPage = notificationsQuery.data?.nextPage
      if (!nextPage) return
      await queryClient.fetchQuery({
        queryKey: ['notifications', token, show],
        staleTime: 0,
        queryFn: () => fetchInboxSnapshot(token, show, nextPage),
      })
    },
  })

  const refreshMutation = useMutation({
    mutationKey: ['refresh-inbox', token],
    mutationFn: async () => {
      await clearPreviewCaches()
      await Promise.all([notificationsQuery.refetch(), queryClient.invalidateQueries({ queryKey: ['preview', token] })])
    },
  })

  const runRefresh = (manual = false) => {
    if (refreshMutation.isPending || notificationsQuery.isFetching || snoozes.isSnoozing || queryClient.isMutating({ mutationKey: ['mark-read', token] })) return
    if (manual) {
      snoozes.refresh()
      if (viewerQuery.isError) void viewerQuery.refetch()
    }
    refreshMutation.mutate()
  }

  const [readErrors, setReadErrors] = useState<{ request: MarkReadRequest; message: string }[]>([])
  const markReadMutation = useMutation({
    mutationKey: ['mark-read', token],
    scope: { id: 'mark-read' },
    mutationFn: async ({ threads: requestedThreads, token: accountToken, viewerId, restored }: MarkReadRequest) => {
      const failures: { thread: NotificationThread; error: unknown }[] = []
      for (const thread of requestedThreads) {
        try {
          await markThreadRead(accountToken, thread.id)
          const record = restored.find((item) => item.thread.id === thread.id)
          if (viewerId && record) await deleteInboxSnooze(viewerId, record)
        } catch (error) {
          failures.push({ thread, error })
        }
      }
      if (viewerId && restored.length) await queryClient.invalidateQueries({ queryKey: ['inbox-snoozes', viewerId] })
      await clearPreviewCaches()
      if (failures.length) throw new MarkReadError(failures.map(({ thread }) => thread), failures.map(({ thread, error }) => `${thread.subjectTitle}: ${error instanceof Error ? error.message : String(error)}`).join('; '))
    },
    onMutate: async ({ threads: requestedThreads, token: accountToken, show: accountShow }) => {
      const ids = new Set(requestedThreads.map((thread) => thread.id))
      setReadErrors((errors) => errors.flatMap(({ request, message }) => {
        const remaining = request.token === accountToken ? request.threads.filter((thread) => !ids.has(thread.id)) : request.threads
        return remaining.length ? [{ request: { ...request, threads: remaining }, message }] : []
      }))
      await queryClient.cancelQueries({ queryKey: ['notifications', accountToken] })
      const previous = queryClient.getQueryData<InboxSnapshot>(['notifications', accountToken, accountShow])

      if (previous) {
        const currentIndex = threads.findIndex((item) => item.id === selectedThreadId)
        const visibleAfterRead = accountShow === 'unread' ? threads.filter((item) => !ids.has(item.id)) : threads
        const next = markSnapshotRead(previous, requestedThreads)
        queryClient.setQueryData(['notifications', accountToken, accountShow], next)
        void saveInboxSnapshot(next)

        if (accountShow === 'unread' && ids.has(selectedThreadId)) {
          const fallback = threads.slice(currentIndex + 1).find((item) => !ids.has(item.id)) ?? visibleAfterRead.at(-1)
          navigate({ search: (prev) => 'tab' in prev && prev.tab === tab ? { ...prev, selected: fallback?.id ?? '' } : prev, replace: true, resetScroll: false })
        }
      }

      return { previousThreads: previous?.threads.filter((item) => ids.has(item.id)) ?? [] }
    },
    onError: async (error, request, context) => {
      const { threads: requestedThreads, token: accountToken, show: accountShow } = request
      const failedThreads = error instanceof MarkReadError ? error.failedThreads : requestedThreads
      const failedIds = new Set(failedThreads.map((thread) => thread.id))
      setReadErrors((errors) => [...errors, { request: { ...request, threads: failedThreads }, message: error.message }])
      const previousThreads = context?.previousThreads.filter((thread) => failedIds.has(thread.id)) ?? []
      const current = queryClient.getQueryData<InboxSnapshot>(['notifications', accountToken, accountShow])
      if (previousThreads.length && current) {
        const restored = { ...current, threads: sortNotificationThreadsOldestFirst([...current.threads.filter((thread) => !failedIds.has(thread.id)), ...previousThreads]) }
        queryClient.setQueryData(['notifications', accountToken, accountShow], restored)
        await saveInboxSnapshot(restored)
      }
    },
    onSettled: async (_data, _error, { token: accountToken }) => {
      window.setTimeout(() => {
        if (!queryClient.isMutating({ mutationKey: ['mark-read', accountToken] })) {
          void queryClient.invalidateQueries({ queryKey: ['notifications', accountToken] })
        }
      }, 5000)
    },
  })
  const markRead = (requestedThreads: NotificationThread[]) => {
    if (!requestedThreads.length) return
    markReadMutation.mutate({ threads: requestedThreads, token, show, viewerId: viewerQuery.data?.id, restored: snoozes.restored.filter((record) => requestedThreads.some((thread) => thread.id === record.thread.id)) })
  }

  useEffect(() => {
    const timer = window.setInterval(() => {
      setStalenessNow(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!token) return
    if (isRefreshOverdue(notificationsQuery.data?.savedAt, preferences.autoRefreshSeconds)) {
      runRefresh()
    }

    const timer = window.setInterval(() => {
      runRefresh()
    }, Math.max(preferences.autoRefreshSeconds, 30) * 1000)
    return () => window.clearInterval(timer)
  }, [notificationsQuery.data?.savedAt, preferences.autoRefreshSeconds, notificationsQuery.isFetching, refreshMutation.isPending, snoozes.isSnoozing, token])

  useEffect(() => {
    if (!selectedThread) return
    rowRefs.current[selectedThread.id]?.focus()
  }, [selectedThread?.id])

  useEffect(() => {
    const onVisibilityOrFocus = () => {
      if (document.hidden) return
      if (selectedThread) {
        window.setTimeout(() => rowRefs.current[selectedThread.id]?.focus(), 0)
      }
      if (token && isRefreshOverdue(notificationsQuery.data?.savedAt, preferences.autoRefreshSeconds)) {
        runRefresh()
      }
    }

    window.addEventListener('focus', onVisibilityOrFocus)
    document.addEventListener('visibilitychange', onVisibilityOrFocus)
    return () => {
      window.removeEventListener('focus', onVisibilityOrFocus)
      document.removeEventListener('visibilitychange', onVisibilityOrFocus)
    }
  }, [selectedThread?.id, notificationsQuery.data?.savedAt, preferences.autoRefreshSeconds, notificationsQuery.isFetching, refreshMutation.isPending, snoozes.isSnoozing, token])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName
      if (tag && ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const currentIndex = selectedThread ? threads.findIndex((thread) => thread.id === selectedThread.id) : -1
      const move = (delta: number) => {
        const nextIndex = Math.max(0, Math.min(threads.length - 1, (currentIndex === -1 ? 0 : currentIndex) + delta))
        const next = threads[nextIndex]
        selectThread(next.id)
      }

      if ((event.key === 'j' || event.key === 'ArrowDown') && threads.length) {
        event.preventDefault()
        move(1)
      } else if ((event.key === 'k' || event.key === 'ArrowUp') && threads.length) {
        event.preventDefault()
        move(-1)
      } else if ((event.key === 'o' || event.key === 'O') && threads.length) {
        event.preventDefault()
        openSelection()
      } else if ((event.key === 'm' || event.key === 'M') && threads.length) {
        event.preventDefault()
        if (unreadSelection.length && !snoozes.isSnoozing && !notificationsQuery.isFetching) {
          markRead(unreadSelection)
        }
      } else if (event.key === 'r' || event.key === 'R' || event.code === 'KeyR') {
        event.preventDefault()
        runRefresh(true)
      }
    }

    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [threads, selectedThread, selectThread, openSelection, unreadSelection, markRead, snoozes.isSnoozing, notificationsQuery.isFetching, runRefresh])

  const staleness = formatStaleness(notificationsQuery.data?.savedAt, preferences.autoRefreshSeconds)

  if (!token) return <TokenSetupCard />

  return (
    <div className="stack" style={{ gap: 24 }}>
      <div className="space-between" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div className="stack" style={{ gap: 6 }}>
          <h1 className="title">Inbox</h1>
          <p className="subtitle">GitHub notifications inbox. Exact PR changes, compact triage, local-only token.</p>
          <div className="split">
            <span className={`badge staleness-${staleness.tone}`}>{staleness.label}</span>
            <span className="muted small">Auto refresh: every {Math.floor(preferences.autoRefreshSeconds / 60)} min</span>
            {notificationsQuery.data?.source === 'cache' ? <span className="badge amber">Showing cached snapshot</span> : null}
          </div>
        </div>
        <div className="controls">
          <button className="btn success" onClick={() => runRefresh(true)} disabled={refreshMutation.isPending || notificationsQuery.isFetching || snoozes.isSnoozing || pendingReadIds.length > 0}>Refresh Inbox</button>
        </div>
      </div>

      <div className="controls" role="group" aria-label="Inbox categories">
        {(Object.keys(TAB_LABELS) as InboxTab[]).map((category) => (
          <button key={category} type="button" className={category === tab ? 'btn' : 'btn secondary'} aria-pressed={category === tab}
            onClick={() => { if (category !== tab) navigate({ search: (prev) => ({ ...prev, tab: category, selected: '' }), resetScroll: false }) }}>
            {TAB_LABELS[category]}{category === 'snoozed' ? ` (${snoozes.snoozes.length})` : ''}
          </button>
        ))}
      </div>
      <div className="controls">
        {isSnoozedTab ? (
          <button type="button" className="btn secondary" disabled={!snoozes.snoozes.length || snoozes.isRestoring} onClick={snoozes.clearAll}>Clear all</button>
        ) : (
          <label className="split">
            <span>Show:</span>
            <select className="form-control" value={show} onChange={(event) => navigate({ search: (prev) => ({ ...prev, show: event.target.value === 'all' ? 'all' : 'unread' }) })}>
              <option value="unread">Unread</option>
              <option value="all">All active</option>
            </select>
          </label>
        )}
        <span className="muted small">{threads.length} loaded</span>
        <span className="muted small">Keys: j/k move, o open GitHub, {isSnoozedTab ? '' : 'm mark read, '}r refresh.</span>
      </div>

      {notificationsQuery.isError ? <div className="error">{notificationsQuery.error instanceof Error ? notificationsQuery.error.message : 'Failed to load notifications'}</div> : null}

      {viewerQuery.isError ? <div className="notice" role="status">Could not identify your account. Inbox snoozing is unavailable. Refresh Inbox to retry.</div> : null}
      {snoozes.error ? <div className="error" role="alert">{snoozes.error}</div> : null}
      {isSnoozedTab ? <div className="notice">Snoozes end on a new comment, submitted review, or review request. Clear all ends snoozes without changing GitHub read status.</div> : null}

      {!isSnoozedTab && readErrors.filter(({ request }) => request.token === token).map(({ request, message }) => (
        <div key={request.threads.map((thread) => thread.id).join(',')} className="error controls" role="alert">
          <span>Could not mark selected threads as read. {message}</span>
          <button type="button" className="btn secondary" disabled={notificationsQuery.isFetching || snoozes.isSnoozing} onClick={() => markReadMutation.mutate(request)}>Retry</button>
        </div>
      ))}

      <div className="grid-main">
        <div className="inbox-list">
          {isLoadingThreads && !threads.length ? <div className="card empty loading">Loading inbox…</div> : null}
          {!isLoadingThreads && !threads.length ? <div className="card empty">{isSnoozedTab ? 'No snoozed threads.' : 'No inbox threads in this tab.'}</div> : null}
          {threads.map((thread) => {
            const prefetchedPreview = previewByThreadId.get(thread.id)?.data
            const pr = prefetchedPreview?.pullRequest
            const isClosed = Boolean(pr && !pr.merged && pr.state.toUpperCase() === 'CLOSED')
            const isDraft = Boolean(pr?.isDraft && !pr.merged && pr.state.toUpperCase() === 'OPEN')
            const viewerLogin = viewerQuery.data?.login
            const approvedByViewer = Boolean(viewerLogin && pr && latestReviewAuthors(pr, 'APPROVED').includes(viewerLogin))
            const hasApproval = approvedByViewer || pr?.reviewDecision === 'APPROVED'
            const reasonTone = notificationReasonTone(thread.reason)
            return (
              <div key={thread.id} className="inbox-row">
                <button
                  type="button"
                  ref={(value) => { rowRefs.current[thread.id] = value }}
                  className={`card inbox-item reason-${reasonTone} ${isClosed ? 'pr-closed' : isDraft ? 'pr-draft' : ''} ${selectedIds.has(thread.id) ? 'selected' : ''}`}
                  aria-pressed={selectedIds.has(thread.id)}
                  onMouseDown={(event) => { if (event.shiftKey) event.preventDefault() }}
                  onClick={(event) => selectThread(thread.id, event.shiftKey)}
                >
                  <div className="stack" style={{ gap: 6, textAlign: 'left' }}>
                    <div className="split">
                      {thread.subjectType === 'PullRequest' ? <span className={prStateIconClass(pr)} title={prStateIconLabel(pr)} aria-label={prStateIconLabel(pr)} /> : null}
                      <span style={{ fontSize: 14, fontWeight: 700 }}>{thread.repoFullName}</span>
                      {snoozes.restored.some((record) => record.thread.id === thread.id) ? <span className="badge blue">Woken locally</span> : null}
                      {thread.unread ? <span className="unread-dot" role="img" aria-label="Unread" title="Unread" /> : null}
                      <span className={`badge ${reasonTone}`}>{thread.reason === 'subscribed' ? 'Watching / subscribed' : formatBadgeText(thread.reason)}</span>
                      {isClosed ? <span className="badge red">Closed</span> : isDraft ? <span className="badge gray">Draft</span> : pr?.state.toUpperCase() === 'OPEN' ? <span className="badge green">Open</span> : null}
                      {hasApproval ? <ApprovalBadge approvedByViewer={approvedByViewer} /> : null}
                      {thread.subjectType !== 'PullRequest' ? <span className="badge gray">{formatSubjectType(thread.subjectType)}</span> : null}
                    </div>
                    <div className="inbox-item-title">{thread.subjectTitle}</div>
                    <time className="muted small" dateTime={thread.updatedAt} title={formatDateTime(thread.updatedAt)}>Updated {formatRelativeTime(thread.updatedAt, stalenessNow)}</time>
                  </div>
                </button>
              </div>
            )
          })}
          {!isSnoozedTab && notificationsQuery.data?.nextPage ? (
            <button type="button" className="btn secondary" disabled={notificationsQuery.isFetching || pendingReadIds.length > 0 || snoozes.isSnoozing || loadMoreMutation.isPending} onClick={() => loadMoreMutation.mutate()}>
              {loadMoreMutation.isPending ? 'Loading…' : 'Load more'}
            </button>
          ) : null}
        </div>

        <div className="inbox-preview-column">
          {selectedThreads.length ? <div className="card controls inbox-actions" role="group" aria-label="Inbox actions" style={{ padding: 16 }}>
            <span className="small">{selectedThreads.length} selected</span>
            <span className="muted small">Shift-click to select a range.</span>
            {unreadSelection.length || selectionMarkingRead ? <button type="button" className="btn warn" onClick={() => markRead(unreadSelection)} disabled={!unreadSelection.length || snoozes.isSnoozing || notificationsQuery.isFetching}>{selectionMarkingRead && !unreadSelection.length ? 'Marking…' : 'Mark read'}</button> : null}
            {!isSnoozedTab && snoozeSelection.length ? <button type="button" className="btn secondary" onClick={() => snoozes.snooze(snoozeSelection)} disabled={!snoozes.canSnooze || snoozeSelection.length !== selectedThreads.length || pendingReadIds.length > 0 || notificationsQuery.isFetching}>{snoozes.isSnoozing ? 'Snoozing…' : 'Mark read and Snooze'}</button> : null}
            {selectedUrls.length === 1 ? <a className="btn" href={selectedUrls[0]} target="_blank" rel="noreferrer">Open in GitHub</a> : selectedUrls.length > 1 ? <button type="button" className="btn" onClick={openSelection} title="Open selected threads in new tabs. Your browser may require pop-up permission.">Open in GitHub</button> : null}
          </div> : null}

          <div className="card preview-pane">
            {!selectedThread ? <div className="empty">Select thread to preview.</div> : null}
            {selectedThread ? (
              <PreviewSection
                key={selectedThread.id}
                thread={selectedThread}
                reviewDraft={reviewDrafts[selectedThread.id] ?? EMPTY_REVIEW_DRAFT}
                onReviewDraftChange={(draft: ReviewDraft): void => setReviewDrafts((current) => ({ ...current, [selectedThread.id]: draft }))}
                preview={previewQuery?.data}
                viewerLogin={viewerQuery.data?.login}
                isLoading={Boolean(previewQuery?.isLoading)}
                error={previewQuery?.error instanceof Error ? previewQuery.error.message : ''}
                onRestore={selectedSnooze ? () => snoozes.restore(selectedSnooze) : undefined}
                restoring={snoozes.isRestoring}
              />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}

function PreviewSection({
  thread,
  preview,
  viewerLogin,
  isLoading,
  error,
  onRestore,
  restoring,
  reviewDraft,
  onReviewDraftChange,
}: {
  thread: NotificationThread
  preview?: ThreadPreview
  viewerLogin?: string
  isLoading: boolean
  error: string
  onRestore?: () => void
  restoring: boolean
  reviewDraft: ReviewDraft
  onReviewDraftChange: (draft: ReviewDraft) => void
}) {
  const pr = preview?.pullRequest

  return (
    <div className="stack" style={{ gap: 16 }}>
      <div className="stack" style={{ gap: 12 }}>
        {onRestore ? <div className="controls" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn secondary" onClick={onRestore} disabled={restoring} aria-label={`Restore ${thread.subjectTitle}`}>Restore</button>
        </div> : null}
        <div className="stack" style={{ gap: 4 }}>
          <div className="split small muted">
            <span style={{ fontWeight: 700, color: '#111827' }}>{thread.repoFullName}{pr ? ` #${pr.number}` : ''}</span>
            {pr ? <PullRequestStateBadge pullRequest={pr} /> : null}
            <span>Updated {formatDateTime(thread.updatedAt)}</span>
          </div>
          <div style={{ fontSize: 24, fontWeight: 800 }}>{thread.subjectTitle}</div>
        </div>
      </div>

      {isLoading ? <div className="loading">Loading preview…</div> : null}
      {error ? <div className="error">{error}</div> : null}

      {preview ? (
        pr ? (
          <PullRequestPreview
            pullRequest={pr}
            changesSince={thread.lastReadAt ?? null}
            viewerLogin={viewerLogin}
            reviewDraft={reviewDraft}
            onReviewDraftChange={onReviewDraftChange}
          />
        ) : (
          <div className="notice">No enriched PR preview yet for this notification. Works best for pull request notifications with accessible subject URL.</div>
        )
      ) : null}
    </div>
  )
}
