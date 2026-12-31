import type { ReactNode } from 'react'

type NoticeTone = 'good' | 'warn' | 'bad' | 'info'

const BADGE_TONE: Record<NoticeTone, string> = {
  good: 'bg-emerald-500/10 border-emerald-500/40 text-emerald-400',
  warn: 'bg-amber-500/10 border-amber-500/40 text-amber-400',
  bad: 'bg-red-500/10 border-red-500/40 text-red-400',
  info: 'bg-indigo-500/10 border-indigo-500/40 text-indigo-400',
}

export function NoticeBadge({ tone, children }: { tone: NoticeTone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex items-center justify-center w-5 h-5 rounded-md border text-xs leading-none shrink-0 ${BADGE_TONE[tone]}`}
    >
      {children}
    </span>
  )
}

/** House notice: a plain panel with a neutral border. The status colour is only on the badge. */
export function Notice({
  tone,
  icon,
  action,
  className = '',
  children,
}: {
  tone: NoticeTone
  icon: ReactNode
  action?: ReactNode
  className?: string
  children: ReactNode
}) {
  return (
    <div
      className={`flex items-start gap-3 p-3.5 rounded-xl bg-zinc-800/60 border border-zinc-700 text-sm text-zinc-200 text-left ${className}`}
    >
      <NoticeBadge tone={tone}>{icon}</NoticeBadge>
      <div className="min-w-0 flex-1 break-words">{children}</div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </div>
  )
}
