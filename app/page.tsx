export const dynamic = 'force-dynamic'

import Link from 'next/link'
import { BookmarkIcon, Upload, Sparkles, Search, ArrowRight, Bookmark } from 'lucide-react'
import prisma from '@/lib/db'
import BookmarkCard from '@/components/bookmark-card'
import type { BookmarkWithMedia } from '@/lib/types'

const RECENT_QUERY = {
  take: 6,
  orderBy: [{ tweetCreatedAt: 'desc' as const }, { importedAt: 'desc' as const }],
  include: {
    mediaItems: { select: { id: true, type: true, url: true, thumbnailUrl: true } },
    categories: {
      include: {
        category: { select: { id: true, name: true, slug: true, color: true } },
      },
    },
  },
}

const TOP_CATS_QUERY = {
  include: { _count: { select: { bookmarks: true } } },
  orderBy: { bookmarks: { _count: 'desc' as const } },
  take: 10,
} as const

async function queryDashboard() {
  return Promise.all([
    prisma.bookmark.count(),
    prisma.category.count(),
    prisma.mediaItem.count(),
    prisma.bookmark.count({ where: { categories: { none: {} } } }),
    prisma.bookmark.findMany(RECENT_QUERY),
    prisma.category.findMany(TOP_CATS_QUERY),
    prisma.bookmark.count({ where: { source: 'bookmark' } }),
    prisma.bookmark.count({ where: { source: 'like' } }),
  ])
}

type QueryResult = Awaited<ReturnType<typeof queryDashboard>>

function buildDashboardData(result: QueryResult) {
  const [totalBookmarks, totalCategories, totalMedia, uncategorizedCount, recentRaw, catsRaw, bookmarkSourceCount, likeSourceCount] = result

  const recentBookmarks: BookmarkWithMedia[] = recentRaw.map((b) => ({
    id: b.id,
    tweetId: b.tweetId,
    text: b.text,
    authorHandle: b.authorHandle,
    authorName: b.authorName,
    tweetCreatedAt: b.tweetCreatedAt?.toISOString() ?? null,
    importedAt: b.importedAt.toISOString(),
    rawJson: b.rawJson,
    entities: b.entities,
    mediaItems: b.mediaItems,
    categories: b.categories.map((bc) => ({
      id: bc.category.id,
      name: bc.category.name,
      slug: bc.category.slug,
      color: bc.category.color,
      confidence: null,
    })),
  }))

  return {
    totalBookmarks,
    bookmarkSourceCount,
    likeSourceCount,
    totalCategories,
    totalMedia,
    uncategorizedCount,
    recentBookmarks,
    topCategories: catsRaw.map((c) => ({
      name: c.name,
      slug: c.slug,
      color: c.color,
      count: c._count.bookmarks,
    })),
  }
}

const EMPTY_DASHBOARD = {
  totalBookmarks: 0,
  bookmarkSourceCount: 0,
  likeSourceCount: 0,
  totalCategories: 0,
  totalMedia: 0,
  uncategorizedCount: 0,
  recentBookmarks: [] as BookmarkWithMedia[],
  topCategories: [] as { name: string; slug: string; color: string; count: number }[],
}

async function getDashboardData() {
  try {
    const result = await queryDashboard()
    return buildDashboardData(result)
  } catch {
    return EMPTY_DASHBOARD
  }
}

function getGreeting(): string {
  const hour = new Date().getHours()
  if (hour < 12) return 'Good morning'
  if (hour < 17) return 'Good afternoon'
  return 'Good evening'
}

function formatDate(): string {
  return new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  })
}

interface StatCardProps {
  label: string
  value: number
  borderColor: string
  detail?: React.ReactNode
  /** 0-100: draws a progress bar under the text. */
  percent?: number
  href?: string
}

function StatCard({ label, value, borderColor, detail, percent, href }: StatCardProps) {
  const inner = (
    <>
      <p className="text-[22px] md:text-2xl leading-tight font-bold text-zinc-100 tracking-tight tabular-nums">{value.toLocaleString()}</p>
      <p className="text-[13px] text-zinc-300">{label}</p>
      {detail && <p className="text-xs text-zinc-400">{detail}</p>}
      {percent !== undefined && (
        <div className="mt-2 h-1 rounded-full bg-zinc-700 overflow-hidden">
          <div className="h-full bg-emerald-500" style={{ width: `${percent}%` }} />
        </div>
      )}
    </>
  )
  const cls = `bg-zinc-900 border border-zinc-800 rounded-2xl p-3 md:p-4 hover:border-zinc-700 transition-all duration-200 border-t-2 ${borderColor} ${href ? 'cursor-pointer hover:bg-zinc-800/60' : ''}`
  if (href) {
    return <Link href={href} className={cls}>{inner}</Link>
  }
  return <div className={cls}>{inner}</div>
}

const ACTION = 'flex max-md:flex-1 items-center justify-center gap-2 px-2 md:px-4 min-h-11 md:min-h-10 text-sm font-medium whitespace-nowrap rounded-xl border transition-colors'

export default async function DashboardPage() {
  const data = await getDashboardData()

  if (data.totalBookmarks === 0) {
    return <EmptyState />
  }

  const categorizedCount = data.totalBookmarks - data.uncategorizedCount
  const categorizedPercent = Math.round((100 * categorizedCount) / data.totalBookmarks)

  return (
    <div className="px-4 py-5 md:px-8 md:py-7 max-w-7xl mx-auto space-y-7">

      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-4 mb-5">
        <div>
          <p className="text-xs text-zinc-500 uppercase tracking-widest font-medium">{formatDate()}</p>
          <h1 className="text-2xl md:text-3xl font-bold text-zinc-100">{getGreeting()}</h1>
        </div>
        {/* Quick Actions: one row of three on a phone */}
        <div className="flex gap-2">
          <Link href="/import" className={`${ACTION} bg-indigo-600 hover:bg-indigo-500 text-white border-transparent`}>
            <Upload size={15} className="max-md:hidden" />
            Import More
          </Link>
          <Link href="/categorize" className={`${ACTION} bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border-zinc-700`}>
            <Sparkles size={15} className="max-md:hidden" />
            AI Categorize
          </Link>
          <Link href="/ai-search" className={`${ACTION} bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border-zinc-700`}>
            <Search size={15} className="max-md:hidden" />
            AI Search
          </Link>
        </div>
      </div>

      {/* Stat Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 md:gap-3">
        <StatCard
          label="saved posts"
          value={data.totalBookmarks}
          detail={data.likeSourceCount > 0 && `${data.bookmarkSourceCount.toLocaleString()} bookmarks · ${data.likeSourceCount.toLocaleString()}\u00a0likes`}
          borderColor="border-t-indigo-500"
        />
        <StatCard
          label="Categorized"
          value={categorizedCount}
          detail={`${categorizedPercent}% of saved`}
          percent={categorizedPercent}
          borderColor="border-t-emerald-500"
        />
        <StatCard
          label="Uncategorized"
          value={data.uncategorizedCount}
          detail={<span className="text-indigo-400">open the queue →</span>}
          borderColor="border-t-amber-500"
          href="/bookmarks?uncategorized=true"
        />
        <StatCard label="Media Items" value={data.totalMedia} borderColor="border-t-violet-500" />
      </div>

      {/* Recently Added */}
      {data.recentBookmarks.length > 0 && (
        <section>
          <div className="flex items-center justify-between mb-3.5">
            <h2 className="text-lg font-semibold text-zinc-100">Recently Added</h2>
            <Link
              href="/bookmarks"
              className="flex items-center gap-1.5 text-sm text-indigo-400 hover:text-indigo-300 transition-colors font-medium"
            >
              View all
              <ArrowRight size={14} />
            </Link>
          </div>
          <div className="masonry-grid">
            {data.recentBookmarks.map((bookmark, index) => (
              <div key={bookmark.id} className="masonry-item">
                {/* The first card is on a phone's first screen; it is the page's largest paint. */}
                <BookmarkCard bookmark={bookmark} priority={index === 0} />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Top Categories */}
      {data.topCategories.length > 0 && (
        <section className="pb-8">
          <div className="flex items-center justify-between mb-3.5">
            <h2 className="text-lg font-semibold text-zinc-100">Top Categories</h2>
            <Link
              href="/categories"
              className="flex items-center gap-1.5 text-sm text-indigo-400 hover:text-indigo-300 transition-colors font-medium"
            >
              Manage
              <ArrowRight size={14} />
            </Link>
          </div>
          {/* Chips; on a phone, a list of 44 px rows with the count at the right edge */}
          <div className="flex md:flex-wrap md:gap-2 max-md:flex-col max-md:border-t max-md:border-zinc-800">
            {data.topCategories.map((cat) => (
              <Link
                key={cat.slug}
                href={`/categories/${cat.slug}`}
                className="flex items-center gap-2 px-1 min-h-11 border-b border-zinc-800 md:px-3.5 md:min-h-10 md:rounded-xl md:bg-zinc-900 md:border hover:border-zinc-600 hover:bg-zinc-800/80 transition-all duration-200 text-sm group"
              >
                <Bookmark
                  size={13}
                  className="shrink-0 transition-colors"
                  style={{ color: cat.color, fill: cat.color }}
                />
                <span className="text-zinc-300 group-hover:text-zinc-100 transition-colors font-medium">{cat.name}</span>
                <span className="ml-auto text-zinc-400 text-xs tabular-nums">
                  {cat.count.toLocaleString()}
                </span>
              </Link>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

function EmptyState() {
  return (
    <div className="p-6 md:p-8 min-h-screen flex items-center justify-center">
      <div className="text-center max-w-md mx-auto">
        <div className="flex items-center justify-center w-20 h-20 rounded-3xl bg-indigo-500/10 mx-auto mb-6">
          <BookmarkIcon size={36} className="text-indigo-400 opacity-80" />
        </div>
        <h2 className="text-2xl font-bold text-zinc-100 mb-3">No bookmarks yet</h2>
        <p className="text-zinc-400 mb-8 leading-relaxed">
          Import your Twitter bookmarks to get started. Once imported, use AI to automatically
          categorize and organize them.
        </p>
        <div className="flex flex-col sm:flex-row gap-3 justify-center">
          <Link
            href="/import"
            className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-sm transition-colors"
          >
            <Upload size={16} />
            Import bookmarks
          </Link>
          <Link
            href="/settings"
            className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-medium text-sm transition-colors border border-zinc-700"
          >
            Configure settings
          </Link>
        </div>
      </div>
    </div>
  )
}
