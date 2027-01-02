#!/usr/bin/env npx tsx
import { spawn, type StdioOptions } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { checkCreditFloor as defaultCheckCreditFloor, type CheckCreditFloorOptions, type CreditFloorResult } from '../lib/credit-guard'
import { DEFAULT_SIFTLY_CREDIT_RESERVE } from '../lib/settings'
import {
  DEFAULT_INTERRUPT_ALERT_STREAK,
  formatInterruptStreakAlert,
  observationFromIngest,
  parseInterruptFromStdout,
  updateInterruptStreaks,
  type InterruptSource,
  type InterruptStreakState,
} from '../lib/interrupt-streak'

export const DEFAULT_CREDIT_RESERVE = DEFAULT_SIFTLY_CREDIT_RESERVE
export const DEFAULT_WALL_BUDGET_MS = 20 * 60 * 1000
// Incremental page ceiling. With early-stop (lib/incremental-early-stop.ts), normal-day
// cost is independent of this ceiling (a source stops after K consecutive known tweets),
// so we can afford a higher cap to absorb a heavy bookmarking day without dropping the
// overflow. Raised 2→5 (2026-06-15, PRD §D-3). Env SIFTLY_DAILY_INGEST_MAX_PAGES overrides.
export const DEFAULT_INGEST_MAX_PAGES = 5
export const DEFAULT_PAGE_SIZE = 100
export const DEFAULT_STAGE_LIMIT = 500
export const DEFAULT_ALERT_CHANNEL_ID = '1480528231286181948'
export const DEFAULT_LOG_CHANNEL_ID = '1480525090331561984'

const SOURCE_COUNT = 2
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Structured front-door (v4 alert system): cronobs queue → house envelope + severity
// routing + dedup. notify.py (raw transport) stays as the fail-open fallback only.
const NOTIFY_WRAPPER = resolve(homedir(), '.hermes/scripts/notify')
const NOTIFY_SCRIPT = resolve(homedir(), '.hermes/scripts/notify.py')
const ALERT_SOURCE = 'siftly-daily-ingest'
const ALERT_TITLE = 'Siftly Daily Ingest'

// Cross-run persistent-403 streak state (C, 2026-07-08). The ingest degrades a
// mid-fetch 403 into a graceful resume (silent, correct for a transient blip); this
// file lets the orchestrator notice a source that has been 403-deferred for N days
// running and page #alerts — a persistent 403 is a revoked/degraded OAuth token, not
// a blip. Lives beside the other siftly cross-run state.
const INTERRUPT_STREAK_STATE_PATH = resolve(homedir(), '.hermes/state/x-bookmarks/interrupt-streak.json')
const CRON_ENV_FLAG = 'SIFTLY_DAILY_CRON'

export type DailyIngestSourceName = 'bookmark' | 'like'
export type DailyIngestStageName = 'ingest' | 'enrich' | 'fts' | 'embed' | 'export' | 'profile'
export type DailyIngestFailureStage = DailyIngestStageName | 'credit-floor' | 'pipeline'
export type DailyIngestFailureKind = 'credit-floor' | 'stage-failure' | 'timeout'

export interface DailyIngestStageCommand {
  name: DailyIngestStageName
  command: string
  args: string[]
  // Soft stages (the search index, the pf-profile rebuild) are enhancement-only: a failure is
  // recorded + alerted but does NOT abort the run or block the load-bearing
  // export/heartbeat. A wall-budget timeout still wins (never soft-swallowed).
  soft?: boolean
}

export interface DailyIngestSoftFailure {
  stage: DailyIngestStageName
  reason: string
}

export interface DailyIngestConfig {
  reserve: number
  ingestMaxPages: number
  pageSize: number
  stageLimit: number
  wallBudgetMs: number
  cwd: string
  env: NodeJS.ProcessEnv
}

export interface DailyIngestFailure {
  kind: DailyIngestFailureKind
  stage: DailyIngestFailureStage
  reason: string
}

export interface DailyIngestResult {
  ok: boolean
  exitCode: number
  stagesRun: DailyIngestStageName[]
  failure?: DailyIngestFailure
  softFailures?: DailyIngestSoftFailure[]
  alertSent?: boolean
  alertError?: string
  heartbeatSent?: boolean
  heartbeatError?: string
}

export interface DailyIngestRunContext {
  signal: AbortSignal
  cwd: string
  env: NodeJS.ProcessEnv
}

export interface DailyIngestStageRunResult {
  sourceRows?: Partial<Record<DailyIngestSourceName, number>>
  created?: number
  updated?: number
  // Early-stop telemetry parsed from the ingest stage stdout (ingest stage only).
  // `fullWalkReason` is set ('safety-net'|'kill-switch') when the run did a full
  // walk on purpose; `earlyStopped` is true when the cheap early-stop path engaged.
  fullWalkReason?: string
  earlyStopped?: boolean
  // (C, 2026-07-08) The graceful interrupt marker parsed from the ingest stdout,
  // if a source hit a mid-fetch failure (403/429/network) and deferred to next run.
  interrupt?: { source: InterruptSource; status?: number }
}

export interface DailyIngestSuccessSummary {
  bookmarks: number
  likes: number
  created: number
  updated: number
  // Carried through so the read-amplification guard can reason about WHY reads
  // were high (a legit safety-net day is fine; a full walk with no reason is the bug).
  fullWalkReason?: string
  earlyStopped?: boolean
  // (C) Carried so the persistent-403 guard can update the cross-run streak.
  interrupt?: { source: InterruptSource; status?: number }
}

export type DailyIngestStageRunner = (
  stage: DailyIngestStageCommand,
  context: DailyIngestRunContext,
) => Promise<DailyIngestStageRunResult | void>
export type DailyIngestAlertSender = (message: string, failure: DailyIngestFailure) => Promise<void>
export type DailyIngestHeartbeatSender = (message: string, summary: DailyIngestSuccessSummary) => Promise<void>
export type DailyIngestCreditFloorChecker = (options: CheckCreditFloorOptions) => Promise<CreditFloorResult>

export interface RunDailyIngestOptions {
  config?: Partial<Omit<DailyIngestConfig, 'env'> & { env: NodeJS.ProcessEnv }>
  stages?: DailyIngestStageCommand[]
  wallBudgetMs?: number
  checkCreditFloor?: DailyIngestCreditFloorChecker
  runStage?: DailyIngestStageRunner
  sendAlert?: DailyIngestAlertSender
  sendHeartbeat?: DailyIngestHeartbeatSender
}

class DailyIngestFailureError extends Error {
  constructor(public readonly failure: DailyIngestFailure) {
    super(failure.reason)
    this.name = 'DailyIngestFailureError'
  }
}

const SOFT_CLOCK_SKEW_MS = 2000

/**
 * (#1 B5) Provenance assert for the soft profile stage. Returns an error-reason
 * string if the just-written profile is not a fresh brief-relevant-only rebuild,
 * else null. Distinguishable reasons: profile-write-failed | profile-stale |
 * profile-contaminated. Uses the stage's own captured start time as a monotonic
 * lower bound (NOT a fixed freshness budget), so a slow rebuild still passes but
 * yesterday's profile fails.
 */
export function checkProfileProvenance(
  stageStart: number,
  env: NodeJS.ProcessEnv = process.env,
  profilePath?: string,
): string | null {
  const home = env.HOME || homedir()
  const path = profilePath ?? join(home, '.hermes', 'state', 'x-bookmarks', 'preference-profile.json')
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    return `profile-write-failed: cannot read ${path}: ${errorMessage(err)}`
  }
  let profile: { updated_at?: string; signal_basis?: { mode?: string } }
  try {
    profile = JSON.parse(raw)
  } catch (err) {
    return `profile-write-failed: invalid JSON at ${path}: ${errorMessage(err)}`
  }
  const mode = profile.signal_basis?.mode
  if (mode !== 'brief-relevant-only') {
    return `profile-contaminated: signal_basis.mode='${mode}' (expected 'brief-relevant-only')`
  }
  const updatedMs = Date.parse(profile.updated_at ?? '')
  if (Number.isNaN(updatedMs)) {
    return `profile-stale: unparseable updated_at='${profile.updated_at}'`
  }
  if (updatedMs < stageStart - SOFT_CLOCK_SKEW_MS) {
    return `profile-stale: updated_at=${profile.updated_at} predates this stage (start=${new Date(stageStart).toISOString()})`
  }
  return null
}

export function buildDailyIngestStages(config: Partial<DailyIngestConfig> = {}): DailyIngestStageCommand[] {
  const ingestMaxPages = normalizePositiveInt(config.ingestMaxPages, DEFAULT_INGEST_MAX_PAGES)
  const pageSize = normalizePositiveInt(config.pageSize, DEFAULT_PAGE_SIZE)
  const stageLimit = normalizePositiveInt(config.stageLimit, DEFAULT_STAGE_LIMIT)

  return [
    {
      name: 'ingest',
      command: 'npx',
      args: ['tsx', 'scripts/ingest.ts', '--incremental', '--max-pages', String(ingestMaxPages), '--page-size', String(pageSize)],
    },
    {
      name: 'enrich',
      command: 'npx',
      args: ['tsx', 'scripts/enrich.ts', '--limit', String(stageLimit)],
    },
    {
      // AI Search ranks posts with this index. After enrich, which writes the tags it holds.
      name: 'fts',
      command: 'npx',
      args: ['tsx', 'scripts/rebuild-fts.ts'],
      soft: true,
    },
    {
      name: 'embed',
      command: 'npx',
      args: ['tsx', 'scripts/embed.ts', '--limit', String(stageLimit)],
    },
    {
      name: 'export',
      command: 'npx',
      args: ['tsx', 'scripts/export-obsidian.ts', '--limit', String(stageLimit)],
    },
    {
      // (#1) Self-maintaining pf profile: rebuild AFTER export, soft (never blocks
      // the load-bearing export/heartbeat), with --brief-relevant-only baked in so
      // the de-contamination can't be reverted by forgetting the flag.
      name: 'profile',
      command: 'npx',
      args: ['tsx', 'scripts/profile.ts', '--brief-relevant-only'],
      soft: true,
    },
  ]
}

export async function runDailyIngest(options: RunDailyIngestOptions = {}): Promise<DailyIngestResult> {
  const config = resolveConfig(options.config)
  const stages = options.stages ?? buildDailyIngestStages(config)
  const runStage = options.runStage ?? runStageCommand
  const sendAlert = options.sendAlert ?? ((message, failure) => sendDiscordAlert(message, failure, config.env))
  const sendHeartbeat = options.sendHeartbeat ?? ((message, summary) => sendDiscordHeartbeat(message, summary, config.env))
  const checkCreditFloor = options.checkCreditFloor ?? defaultCheckCreditFloor
  const wallBudgetMs = normalizePositiveInt(options.wallBudgetMs, config.wallBudgetMs)
  const abortController = new AbortController()
  const stagesRun: DailyIngestStageName[] = []
  const softFailures: DailyIngestSoftFailure[] = []
  const successSummary: DailyIngestSuccessSummary = { bookmarks: 0, likes: 0, created: 0, updated: 0 }
  let activeStage: DailyIngestFailureStage = 'pipeline'
  let timedOut = false

  const timer = setTimeout(() => {
    timedOut = true
    abortController.abort(new Error(`daily ingest exceeded ${formatDurationMs(wallBudgetMs)} wall budget`))
  }, wallBudgetMs)
  timer.unref?.()

  try {
    activeStage = 'credit-floor'
    const credit = await checkCreditFloor({
      reserve: config.reserve,
      batchCap: config.ingestMaxPages * config.pageSize * SOURCE_COUNT,
      offWindow: true,
    })
    if (!credit.ok) {
      throw new DailyIngestFailureError({
        kind: 'credit-floor',
        stage: 'credit-floor',
        reason: credit.reason,
      })
    }

    for (const stage of stages) {
      activeStage = stage.name
      if (abortController.signal.aborted) throw timeoutFailure(activeStage, wallBudgetMs)
      const stageStart = Date.now()
      try {
        const stageResult = await runStage(stage, { signal: abortController.signal, cwd: config.cwd, env: config.env })
        mergeSourceRows(successSummary, stageResult)
        // (#1 B5) Provenance assert for the soft profile stage: the rebuild must
        // have produced a fresh brief-relevant-only profile during THIS stage.
        if (stage.name === 'profile') {
          const provenance = checkProfileProvenance(stageStart, config.env)
          if (provenance) throw new Error(provenance)
        }
        stagesRun.push(stage.name)
      } catch (err) {
        // A real wall-budget timeout always wins and is never soft-swallowed.
        if (timedOut || (err instanceof DailyIngestFailureError && err.failure.kind === 'timeout')) throw err
        if (stage.soft) {
          const reason = errorMessage(err)
          softFailures.push({ stage: stage.name, reason })
          console.error(`daily-ingest soft stage '${stage.name}' failed (non-blocking): ${reason}`)
          continue
        }
        throw err
      }
    }

    let heartbeatSent = false
    let heartbeatError: string | undefined
    if (isCronRun(config.env)) {
      // Routine-green gate (2026-07-07 house rule): a "+0 new, 0 refreshed" run is
      // the job doing its expected nothing — silent. Post the heartbeat only when
      // the run actually changed something; failures/soft-failures still alert.
      const didWork = successSummary.created > 0 || successSummary.updated > 0
      if (didWork) {
        try {
          await sendHeartbeat(formatHeartbeatMessage(successSummary), successSummary)
          heartbeatSent = true
        } catch (heartbeatErr) {
          heartbeatError = errorMessage(heartbeatErr)
          console.error(`daily-ingest heartbeat failed: ${heartbeatError}`)
        }
      }
    }

    // (#1) Soft-stage failures don't fail the run, but they must be visible:
    // route them to the alert channel as a non-fatal warning (best-effort).
    if (softFailures.length > 0) {
      try {
        for (const sf of softFailures) {
          await sendAlert(
            formatAlertMessage({ kind: 'stage-failure', stage: sf.stage, reason: `(non-blocking soft failure) ${sf.reason}` }),
            { kind: 'stage-failure', stage: sf.stage, reason: sf.reason },
          )
        }
      } catch (alertErr) {
        console.error(`daily-ingest soft-failure alert failed: ${errorMessage(alertErr)}`)
      }
    }

    // Read-amplification guard (hardening, 2026-06-26): a successful run is NOT
    // necessarily a CHEAP run. If the ingest read a full-walk-sized number of
    // pages with no legitimate reason (the early-stop cadence-reset bug's exact
    // signature), turn that silent waste into a LOUD alert instead of a calm ✅.
    const amp = detectReadAmplification({
      reads: successSummary.bookmarks + successSummary.likes,
      created: successSummary.created,
      batchCap: config.ingestMaxPages * config.pageSize * SOURCE_COUNT,
      earlyStopped: successSummary.earlyStopped,
      fullWalkReason: successSummary.fullWalkReason,
    })
    if (amp?.anomaly) {
      console.error(`daily-ingest read-amplification anomaly: ${amp.reason}`)
      try {
        await sendAlert(
          formatAlertMessage({ kind: 'stage-failure', stage: 'ingest', reason: `(read-amplification anomaly) ${amp.reason}` }),
          { kind: 'stage-failure', stage: 'ingest', reason: amp.reason },
        )
      } catch (alertErr) {
        console.error(`daily-ingest read-amplification alert failed: ${errorMessage(alertErr)}`)
      }
    }

    // Persistent-403 guard (C, 2026-07-08): a single graceful interrupt is silent
    // (the resume handles it, no data lost); a source 403-deferred N daily runs in a
    // row is a real auth/permission break (revoked/degraded OAuth token) and pages
    // #alerts. Best-effort — never fails the run. Only tracked on cron runs (the
    // daily cadence is what "N consecutive runs" means).
    if (isCronRun(config.env)) {
      try {
        await checkPersistentInterruptStreak(successSummary, sendAlert, {
          statePath: config.env.SIFTLY_INTERRUPT_STREAK_PATH || undefined,
          threshold: numberFromEnv(config.env.SIFTLY_INTERRUPT_ALERT_STREAK) || undefined,
        })
      } catch (streakErr) {
        console.error(`daily-ingest persistent-interrupt guard failed: ${errorMessage(streakErr)}`)
      }
    }

    return {
      ok: true,
      exitCode: 0,
      stagesRun,
      heartbeatSent,
      heartbeatError,
      ...(softFailures.length > 0 ? { softFailures } : {}),
    }
  } catch (err) {
    const failure = timedOut
      ? timeoutFailure(activeStage, wallBudgetMs).failure
      : err instanceof DailyIngestFailureError
        ? err.failure
        : { kind: 'stage-failure' as const, stage: activeStage, reason: errorMessage(err) }

    const message = formatAlertMessage(failure)
    let alertSent = false
    let alertError: string | undefined
    try {
      await sendAlert(message, failure)
      alertSent = true
    } catch (alertErr) {
      alertError = errorMessage(alertErr)
      console.error(`daily-ingest alert failed: ${alertError}`)
    }

    return { ok: false, exitCode: 1, stagesRun, failure, alertSent, alertError }
  } finally {
    clearTimeout(timer)
  }
}

export async function runStageCommand(
  stage: DailyIngestStageCommand,
  context: DailyIngestRunContext,
): Promise<DailyIngestStageRunResult | void> {
  const captureOutput = stage.name === 'ingest'
  try {
    const result = await spawnAndWait(stage.command, stage.args, {
      cwd: context.cwd,
      env: context.env,
      signal: context.signal,
      stdio: captureOutput ? 'pipe' : 'inherit',
      killProcessGroup: true,
      pipeOutput: captureOutput,
    })
    if (captureOutput) return parseIngestSourceRows(result.stdout)
  } catch (err) {
    throw new Error(`${stage.name} failed: ${errorMessage(err)}`)
  }
}

export async function sendDiscordAlert(
  message: string,
  _failure?: DailyIngestFailure,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const target = envChannel(env.SIFTLY_ALERT_CHANNEL, DEFAULT_ALERT_CHANNEL_ID)
  // Failures are high-severity → #alerts. Structured so they get the house envelope +
  // dedup; the body carries the verbatim failure detail (identity preserved).
  try {
    await sendStructuredNotify({
      severity: 'high',
      status: _failure ? `${_failure.stage} failed` : 'failed',
      body: message,
      target,
      env,
    })
  } catch (err) {
    console.error(`daily-ingest targeted alert failed; falling back to raw notify.py + Home Discord: ${errorMessage(err)}`)
    await spawnAndWait('python3', [NOTIFY_SCRIPT, '--send', message, '--channel', 'discord'], {
      cwd: REPO_ROOT,
      env,
      stdio: 'inherit',
      killProcessGroup: false,
    })
  }
}

export async function sendDiscordHeartbeat(
  message: string,
  summary: DailyIngestSuccessSummary,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const target = envChannel(env.SIFTLY_LOG_CHANNEL, DEFAULT_LOG_CHANNEL_ID)
  // Healthy heartbeat is low-severity → #logs (⚪ routine, not ✅ which the renderer
  // reserves for recovery). Facts surface the real counts without overstating saves.
  await sendStructuredNotify({
    severity: 'low',
    status: `+${summary.created} new`,
    body: message,
    facts: heartbeatFacts(summary),
    target,
    env,
  })
}

interface StructuredNotifyOptions {
  severity: 'low' | 'medium' | 'high' | 'critical'
  status: string
  body: string
  facts?: string[][]
  target: string
  env: NodeJS.ProcessEnv
}

async function sendStructuredNotify(opts: StructuredNotifyOptions): Promise<void> {
  const args = [
    '--severity', opts.severity,
    '--source', ALERT_SOURCE,
    '--title', ALERT_TITLE,
    '--status', opts.status,
    '--body', opts.body,
    '--channel', 'discord',
    '--target', opts.target,
  ]
  for (const [label, value] of opts.facts ?? []) {
    args.push('--fact', `${label}=${value}`)
  }
  await spawnAndWait(NOTIFY_WRAPPER, args, {
    cwd: REPO_ROOT,
    env: opts.env,
    stdio: 'inherit',
    killProcessGroup: false,
  })
}

function resolveConfig(config: RunDailyIngestOptions['config'] = {}): DailyIngestConfig {
  const env = config.env ?? process.env
  return {
    reserve: normalizePositiveInt(config.reserve ?? numberFromEnv(env.SIFTLY_DAILY_CREDIT_RESERVE), DEFAULT_CREDIT_RESERVE),
    ingestMaxPages: normalizePositiveInt(config.ingestMaxPages ?? numberFromEnv(env.SIFTLY_DAILY_INGEST_MAX_PAGES), DEFAULT_INGEST_MAX_PAGES),
    pageSize: normalizePositiveInt(config.pageSize ?? numberFromEnv(env.SIFTLY_DAILY_PAGE_SIZE), DEFAULT_PAGE_SIZE),
    stageLimit: normalizePositiveInt(config.stageLimit ?? numberFromEnv(env.SIFTLY_DAILY_STAGE_LIMIT), DEFAULT_STAGE_LIMIT),
    wallBudgetMs: normalizePositiveInt(config.wallBudgetMs ?? numberFromEnv(env.SIFTLY_DAILY_WALL_BUDGET_MS), DEFAULT_WALL_BUDGET_MS),
    cwd: config.cwd ?? REPO_ROOT,
    env,
  }
}

function isCronRun(env: NodeJS.ProcessEnv): boolean {
  return env[CRON_ENV_FLAG] === '1'
}

function envChannel(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim()
  return trimmed || fallback
}

function mergeSourceRows(summary: DailyIngestSuccessSummary, stageResult: DailyIngestStageRunResult | void): void {
  if (!stageResult) return
  if (stageResult.sourceRows) {
    summary.bookmarks += normalizeNonNegativeInt(stageResult.sourceRows.bookmark)
    summary.likes += normalizeNonNegativeInt(stageResult.sourceRows.like)
  }
  summary.created += normalizeNonNegativeInt(stageResult.created)
  summary.updated += normalizeNonNegativeInt(stageResult.updated)
  if (stageResult.fullWalkReason !== undefined) summary.fullWalkReason = stageResult.fullWalkReason
  if (stageResult.earlyStopped !== undefined) summary.earlyStopped = stageResult.earlyStopped
  if (stageResult.interrupt !== undefined) summary.interrupt = stageResult.interrupt
}

/**
 * Read-amplification guard (hardening, 2026-06-26). The early-stop cadence bug
 * full-walked EVERY night (~950 reads for ~18 new) while the heartbeat happily
 * said "✅ OK". This detector turns that silent waste into a LOUD signal.
 *
 * Anomaly = the run read a full-walk-sized number of pages but did NOT engage
 * early-stop AND has no legitimate reason to have full-walked. A real safety-net
 * day (weekly) or a deliberate kill-switch carries `fullWalkReason` and is fine;
 * a probe failure (`probe-error`) is its own already-alerted path. The bug's
 * signature is specifically "full-walk-sized reads with reason=none" — i.e. the
 * cheap path SHOULD have engaged but didn't, and nothing explains why.
 *
 * `batchCap` = ingestMaxPages × pageSize × sources (the full-walk ceiling). We
 * trigger at ≥60% of it: an early-stop day reads a small fraction of that.
 */
export function detectReadAmplification(args: {
  reads: number
  created: number
  batchCap: number
  earlyStopped?: boolean
  fullWalkReason?: string
}): { anomaly: boolean; reason: string } | null {
  const { reads, created, batchCap, earlyStopped, fullWalkReason } = args
  // A legitimately-explained full walk (weekly safety-net or kill-switch) is fine.
  if (fullWalkReason === 'safety-net' || fullWalkReason === 'kill-switch') return null
  // Probe-error already has its own WARN/alert path (I7) — don't double-flag.
  if (fullWalkReason === 'probe-error') return null
  // Early-stop engaged as intended → quiet.
  if (earlyStopped === true) return null
  if (!Number.isFinite(batchCap) || batchCap <= 0) return null
  const threshold = Math.floor(batchCap * 0.6)
  if (reads >= threshold) {
    return {
      anomaly: true,
      reason:
        `read-amplification: ${reads} API reads for ${created} new (≥60% of the ${batchCap} full-walk ceiling) ` +
        `with early-stop NOT engaged and no full-walk reason — the incremental cheap path should have engaged but didn't. ` +
        `Likely the safety-net cadence never reset (lastFullWalkAt stale) or the known-IDs probe is silently empty.`,
    }
  }
  return null
}

// -- persistent-403 streak (C, 2026-07-08) ---------------------------------------

function loadInterruptStreakState(path: string = INTERRUPT_STREAK_STATE_PATH): InterruptStreakState {
  try {
    const raw = readFileSync(path, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as InterruptStreakState) : {}
  } catch {
    return {} // missing/corrupt → start fresh; never let state IO break the run
  }
}

function saveInterruptStreakState(state: InterruptStreakState, path: string = INTERRUPT_STREAK_STATE_PATH): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(state, null, 2), 'utf8')
  } catch (err) {
    console.error(`daily-ingest: failed to persist interrupt-streak state: ${errorMessage(err)}`)
  }
}

/**
 * (C) Persistent-403 guard. A single graceful interrupt is silent (the resume
 * handles it); a source 403-deferred N daily runs in a row is a real auth/permission
 * failure that must page. Pure transition lives in lib/interrupt-streak.ts; this thin
 * wrapper does the state IO + alerting, and is best-effort — a failure here never
 * fails the ingest run. Only called on a SUCCESSFUL run, so an absent interrupt = the
 * source(s) fetched clean.
 */
export async function checkPersistentInterruptStreak(
  summary: DailyIngestSuccessSummary,
  sendAlert: DailyIngestAlertSender,
  options: { today?: string; statePath?: string; threshold?: number } = {},
): Promise<{ alerted: InterruptSource[] }> {
  const today = options.today ?? new Date().toISOString().slice(0, 10)
  const threshold = options.threshold ?? DEFAULT_INTERRUPT_ALERT_STREAK
  const statePath = options.statePath ?? INTERRUPT_STREAK_STATE_PATH

  const prev = loadInterruptStreakState(statePath)
  const observation = observationFromIngest({
    interruptedSource: summary.interrupt?.source,
    interruptedStatus: summary.interrupt?.status,
    creditsDepleted: false,
  })
  const { next, alerts } = updateInterruptStreaks(prev, observation, today, threshold)
  saveInterruptStreakState(next, statePath)

  const alerted: InterruptSource[] = []
  for (const alert of alerts) {
    try {
      await sendAlert(formatInterruptStreakAlert(alert), {
        kind: 'stage-failure',
        stage: 'ingest',
        reason: `persistent ${alert.source} 403 (${alert.consecutive403} consecutive runs)`,
      })
      alerted.push(alert.source)
    } catch (alertErr) {
      console.error(`daily-ingest persistent-interrupt alert failed: ${errorMessage(alertErr)}`)
    }
  }
  return { alerted }
}

function parseIngestSourceRows(output: string): DailyIngestStageRunResult {
  const sourceRows: Partial<Record<DailyIngestSourceName, number>> = {}
  let created: number | undefined
  let updated: number | undefined
  let fullWalkReason: string | undefined
  let earlyStopped: boolean | undefined
  for (const line of output.split(/\r?\n/)) {
    const sourceMatch = /^(bookmark|like):\s+.*\brows=(\d+)\b/.exec(line)
    if (sourceMatch) {
      sourceRows[sourceMatch[1] as DailyIngestSourceName] = Number(sourceMatch[2])
      continue
    }
    // Aggregate net-new counts from the "xurl-ingest complete ... created=N updated=M" summary line.
    const createdMatch = /\bcreated=(\d+)\b/.exec(line)
    if (createdMatch) created = Number(createdMatch[1])
    const updatedMatch = /\bupdated=(\d+)\b/.exec(line)
    if (updatedMatch) updated = Number(updatedMatch[1])
    // Structured early-stop telemetry: "early-stop-telemetry: engaged=<bool> fullWalkReason=<reason>"
    const telem = /early-stop-telemetry:\s+engaged=(true|false)\s+fullWalkReason=(\S+)/.exec(line)
    if (telem) {
      earlyStopped = telem[1] === 'true'
      fullWalkReason = telem[2] === 'none' ? undefined : telem[2]
    }
  }
  // (C) Graceful interrupt marker ("INTERRUPTED on <source> (status=<n>): …").
  const interruptParsed = parseInterruptFromStdout(output)
  const interrupt = interruptParsed
    ? { source: interruptParsed.source, status: interruptParsed.status }
    : undefined
  return { sourceRows, created, updated, fullWalkReason, earlyStopped, interrupt }
}

function formatHeartbeatMessage(summary: DailyIngestSuccessSummary): string {
  // Body = what actually happened to the CORPUS (created/updated). The per-source
  // counts are tweets RE-FETCHED from the API this run (the daily incremental re-scans
  // a fixed newest-first window — DEFAULT_INGEST_MAX_PAGES×pageSize×sources — so almost
  // all are already-seen and deduped). They are API READ volume, not new saves; calling
  // them "scanned"/"bookmarks + likes" read as ingestion and caused the misleading
  // +180/+198 confusion (2026-06-10 / 2026-06-14).
  const newPart = `${summary.created} new saved`
  const updPart = `${summary.updated} existing refreshed`
  return `Daily ingest OK — ${newPart}, ${updPart}.`
}

function heartbeatFacts(summary: DailyIngestSuccessSummary): string[][] {
  const reads = summary.bookmarks + summary.likes
  return [
    ['New saved', String(summary.created)],
    ['Refreshed', String(summary.updated)],
    ['API reads', `${reads} (${summary.bookmarks} bookmarks + ${summary.likes} likes)`],
  ]
}

function numberFromEnv(value: string | undefined): number | undefined {
  if (!value) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value) || value === undefined || value <= 0) return fallback
  return Math.floor(value)
}

function normalizeNonNegativeInt(value: number | undefined): number {
  if (!Number.isFinite(value) || value === undefined || value < 0) return 0
  return Math.floor(value)
}

function timeoutFailure(stage: DailyIngestFailureStage, wallBudgetMs: number): DailyIngestFailureError {
  return new DailyIngestFailureError({
    kind: 'timeout',
    stage,
    reason: `time budget exceeded after ${formatDurationMs(wallBudgetMs)} while running ${stage}`,
  })
}

function formatAlertMessage(failure: DailyIngestFailure): string {
  return [`Siftly daily-ingest failed`, `stage=${failure.stage}`, `kind=${failure.kind}`, failure.reason].join(' — ')
}

function formatDurationMs(ms: number): string {
  const minutes = ms / 60_000
  if (Number.isInteger(minutes)) return `${minutes}m`
  return `${ms}ms`
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

interface SpawnOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
  stdio: StdioOptions
  killProcessGroup: boolean
  pipeOutput?: boolean
}

interface SpawnResult {
  stdout: string
  stderr: string
}

function spawnAndWait(command: string, args: string[], options: SpawnOptions): Promise<SpawnResult> {
  return new Promise((resolvePromise, reject) => {
    let settled = false
    let killTimer: NodeJS.Timeout | undefined
    let stdout = ''
    let stderr = ''
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: options.stdio,
      detached: options.killProcessGroup,
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (options.pipeOutput) process.stdout.write(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (options.pipeOutput) process.stderr.write(chunk)
    })

    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      options.signal?.removeEventListener('abort', onAbort)
      if (killTimer) clearTimeout(killTimer)
      fn()
    }

    const terminate = () => {
      if (!child.pid) return
      try {
        if (options.killProcessGroup) process.kill(-child.pid, 'SIGTERM')
        else child.kill('SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
      killTimer = setTimeout(() => {
        if (!child.pid || child.killed) return
        try {
          if (options.killProcessGroup) process.kill(-child.pid, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }, 5_000)
      killTimer.unref?.()
    }

    function onAbort() {
      terminate()
    }

    if (options.signal?.aborted) terminate()
    else options.signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => {
      settle(() => reject(err))
    })

    child.on('exit', (code, signal) => {
      settle(() => {
        if (code === 0) {
          resolvePromise({ stdout, stderr })
          return
        }
        const status = code === null ? `signal ${signal ?? 'unknown'}` : `exit ${code}`
        reject(new Error(status))
      })
    })
  })
}

function isDirectRun(): boolean {
  const entrypoint = process.argv[1]
  return Boolean(entrypoint && import.meta.url === pathToFileURL(resolve(entrypoint)).href)
}

if (isDirectRun()) {
  runDailyIngest()
    .then((result) => {
      if (result.ok) {
        console.log(`daily-ingest complete stages=${result.stagesRun.join(',')}`)
        return
      }
      console.error(`daily-ingest failed: ${result.failure?.stage ?? 'unknown'}: ${result.failure?.reason ?? 'unknown failure'}`)
      process.exitCode = result.exitCode
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
