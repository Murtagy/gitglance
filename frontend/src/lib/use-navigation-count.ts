import { useCallback, useSyncExternalStore } from 'react'
import { notifyManager, useQueryClient } from '@tanstack/react-query'
import type { InfiniteData } from '@tanstack/react-query'
import { useAppContext } from './app-context'
import { activeInboxThreads, inboxTabFor } from './inbox'
import type { InboxSnapshot, InboxSnooze, ReviewRequestsPage, ReviewSnooze, ThreadPreview, Viewer } from './types'

// Counts follow loaded query data across routes, without starting background list requests.
export function useNavigationCount(section: 'inbox' | 'reviews'): number | undefined {
  const queryClient = useQueryClient()
  const { token, preferences } = useAppContext()
  return useSyncExternalStore(
    useCallback((onChange) => queryClient.getQueryCache().subscribe(notifyManager.batchCalls(onChange)), [queryClient]),
    () => {
      if (!token) return undefined
      const viewer = queryClient.getQueryData<Viewer>(['viewer', token])
      if (!viewer) return undefined
      if (section === 'reviews') {
        const requests = queryClient.getQueryData<InfiniteData<ReviewRequestsPage>>(['review-requests', token])
        const snoozes = queryClient.getQueryData<ReviewSnooze[]>(['review-snoozes', viewer.id])
        if (!requests || !snoozes) return undefined
        const hiddenIds = new Set(snoozes.map((snooze) => snooze.pullRequest.id))
        return new Set(requests.pages.flatMap((page) => page.pullRequests.filter((pr) => !hiddenIds.has(pr.id)).map((pr) => pr.id))).size
      }
      const inbox = queryClient.getQueryData<InboxSnapshot>(['notifications', token, preferences.show])
      const snoozes = queryClient.getQueryData<InboxSnooze[]>(['inbox-snoozes', viewer.id])
      if (!inbox || !snoozes) return undefined
      return activeInboxThreads(inbox.threads, snoozes).filter((thread) => {
        const preview = queryClient.getQueryData<ThreadPreview>(['preview', token, thread.id])
        return inboxTabFor(thread, preview?.pullRequest, viewer.login) === 'for-me'
      }).length
    },
  )
}
