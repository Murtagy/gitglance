import { useInfiniteQuery } from '@tanstack/react-query'
import { fetchReviewRequests } from './github'

export function useReviewRequests(token: string, refreshSeconds?: number) {
  return useInfiniteQuery({
    queryKey: ['review-requests', token],
    enabled: Boolean(token),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => fetchReviewRequests(token, pageParam),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    refetchInterval: refreshSeconds === undefined ? false : Math.max(refreshSeconds, 30) * 1000,
    refetchOnWindowFocus: true,
  })
}
