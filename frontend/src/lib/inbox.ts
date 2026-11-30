import { isViewerRequested, sortNotificationThreadsOldestFirst } from './github'
import type { InboxSnooze, InboxTab, NotificationThread, PullRequestData } from './types'

export function inboxTabFor(thread: NotificationThread, pr?: PullRequestData, viewerLogin?: string): Exclude<InboxTab, 'snoozed'> {
  if (thread.subjectType !== 'PullRequest') return 'watching'
  const isOpen = pr && !pr.merged && pr.state.toUpperCase() === 'OPEN'
  const isAuthor = viewerLogin && pr?.author?.login?.toLowerCase() === viewerLogin.toLowerCase()
  if (isAuthor || (isOpen && isViewerRequested(pr, viewerLogin))) return 'for-me'
  return isOpen && pr.isDraft ? 'drafts' : 'watching'
}

export function activeInboxThreads(threads: NotificationThread[], records: InboxSnooze[]): NotificationThread[] {
  const merged = new Map(threads.map((thread) => [thread.id, thread]))
  const hiddenIds = new Set<string>()
  for (const record of records) {
    if (!record.restoredAt) {
      hiddenIds.add(record.thread.id)
      continue
    }
    // Own comments and reviews can wake a PR while GitHub keeps its notification read.
    const thread = merged.get(record.thread.id) ?? record.thread
    const updatedAt = new Date(thread.updatedAt) > new Date(record.restoredAt) ? thread.updatedAt : record.restoredAt
    merged.set(thread.id, { ...thread, unread: true, lastReadAt: record.snoozedAt, updatedAt })
  }
  return sortNotificationThreadsOldestFirst([...merged.values()].filter((thread) => !hiddenIds.has(thread.id)))
}
