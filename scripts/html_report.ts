/**
 * html_report.ts — render a brief's _render_input.json as a self-contained,
 * dark-mode HTML page with EMBEDDED tweet cards (avatar, name, @handle, FULL
 * untruncated text, inline media) and link-cards for non-tweet stories.
 *
 * Tweets are hydrated via react-tweet's getTweet (same lib the web app uses), so
 * t.co image/video links in the text become real inline media — no naked URLs,
 * no truncation. Fail-safe per item: if a tweet won't hydrate, fall back to a
 * link-card from the render-input fields. Never throws; always emits a page.
 *
 * Usage: tsx scripts/html_report.ts --in <_render_input.json> --out <page.html> [--title "..."]
 * Output: a complete <!doctype html> document on disk.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- react-tweet's Tweet/mediaDetails
   are structurally loose (media variants, blue-verified, conversation_count vary by source);
   render-input items are heterogeneous JSON. Concrete shapes are guarded at each use. */
import { readFileSync, writeFileSync } from 'node:fs'
import { getTweet } from 'react-tweet/api'
import type { Tweet } from 'react-tweet/api'
import { translateToEnglish } from '../lib/translate'

type Item = Record<string, any>
type DeltaStatus = 'new' | 'moved' | 'resolved' | 'unchanged'
type DeltaMeta = { status?: DeltaStatus; from?: string; to?: string; detail?: string }

function arg(name: string, def = ''): string {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def
}

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function deltaLabel(raw: unknown): string {
  const candidate = raw && typeof raw === 'object' ? raw as Record<string, any> : {}
  const delta: DeltaMeta = candidate._delta && typeof candidate._delta === 'object'
    ? candidate._delta : candidate
  const status = delta.status
  if (status !== 'new' && status !== 'moved' && status !== 'resolved') return ''
  const label = status[0].toUpperCase() + status.slice(1)
  let detail = ''
  if (status === 'moved') {
    if (delta.from && delta.to) detail = `${delta.from} → ${delta.to}`
    else detail = delta.detail || delta.from || ''
  } else if (status === 'resolved' && delta.from) {
    detail = delta.from
  }
  return `<div class="delta-tag delta-${status}"><strong>${label}</strong>${detail ? ` <span>· ${esc(detail)}</span>` : ''}</div>`
}

function deltaSummaryHtml(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return ''
  const delta = raw as Record<string, any>
  const counts = delta.counts && typeof delta.counts === 'object' ? delta.counts : null
  if (!counts) return ''
  const n = (key: string): number => {
    const value = Number(counts[key])
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0
  }
  const unchanged = n('unchanged')
  const noun = unchanged === 1 ? 'item' : 'items'
  const lead = delta.previous_date ? 'Since yesterday'
    : delta.gap ? 'No consecutive baseline' : 'Baseline started'
  return `<div class="delta-summary"><strong>${lead}</strong><span>${n('new')} new · ${n('moved')} moved · ${n('resolved')} resolved · ${unchanged} unchanged ${noun} collapsed</span></div>`
}

// X's v2/syndication API returns tweet text with HTML entities ALREADY encoded
// (`&` → `&amp;`, `<` → `&lt;`, `>` → `&gt;`). If we feed that straight into esc()
// the `&` in `&amp;` gets re-encoded to `&amp;amp;` and renders as the literal
// string "&amp;" (Ace caught this on @emollick's "AI &amp; how to use it"). Decode
// X's encoding back to raw chars BEFORE esc() re-encodes cleanly. notify.py already
// does the equivalent for the Discord path; this is the HTML-report twin. `&amp;`
// is decoded LAST so a value like `&amp;lt;` can't collapse into a live `<`.
function decodeXEntities(s: unknown): string {
  return String(s ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0*39;/g, "'").replace(/&#x27;/gi, "'")
    .replace(/&amp;/g, '&')
}

function tweetIdFromUrl(url?: string): string | null {
  const m = /\/status\/(\d+)/.exec(url || '')
  return m ? m[1] : null
}

function fmtCount(n: unknown): string {
  const v = Number(n)
  if (!isFinite(v) || v <= 0) return ''
  if (v >= 1000) return (v / 1000).toFixed(v >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'K'
  return String(v)
}

function videoIdeasHtml(items: unknown): string {
  if (!Array.isArray(items)) return ''
  const cards = items.flatMap((raw: any) => {
    const title = String(raw?.title || '').trim()
    const angle = String(raw?.angle || '').trim()
    const candidateUrl = String(raw?.url || '').trim()
    const url = /^https?:\/\//i.test(candidateUrl) ? candidateUrl : ''
    if (!title || !angle) return []
    const titleHtml = url
      ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(title)}</a>`
      : esc(title)
    const source = url ? `<a class="idea-src" href="${esc(url)}" target="_blank" rel="noopener">Source →</a>` : ''
    return [`<article class="idea"><h3>${titleHtml}</h3><p>${esc(angle)}</p>${source}</article>`]
  })
  return cards.length ? `<div class="ideas">${cards.join('')}</div>` : ''
}

// Turn a tweet's entity-rich text into HTML: @mentions + #hashtags + links become
// anchors; t.co media links are STRIPPED (the media renders inline below instead).
// `overrideText` (a translation) replaces the body text while keeping entity linking.
function renderTweetText(t: Tweet, overrideText?: string): string {
  // Decode X's pre-encoded entities first (raw API text has &amp;/&lt;/&gt;); esc()
  // below re-encodes exactly once. An overrideText (translation) is already raw.
  const text = overrideText ?? decodeXEntities(t.text ?? '')
  // also strip the trailing t.co that points at the tweet's own media/quoted
  const urls = (t.entities?.urls || []) as any[]
  let html = esc(text)
  // strip t.co links that are media (they show inline) — match the raw t.co token
  html = html.replace(/https?:\/\/t\.co\/\w+/g, (m) => {
    // if this t.co is a media link, drop it; otherwise keep as a real anchor
    return `\u0000TCO\u0000${m}\u0000`
  })
  // resolve kept t.co → expanded anchor where we have it
  for (const u of urls) {
    const tco = esc(u.url || '')
    const disp = esc(u.display_url || u.expanded_url || u.url || '')
    const exp = esc(u.expanded_url || u.url || '')
    if (!tco) continue
    html = html.replace(`\u0000TCO\u0000${tco}\u0000`, `<a href="${exp}" target="_blank" rel="noopener">${disp}</a>`)
  }
  // any remaining (media) t.co tokens → removed
  html = html.replace(/\u0000TCO\u0000https?:\/\/t\.co\/\w+\u0000/g, '').replace(/\u0000TCO\u0000|\u0000/g, '')
  // @mentions
  html = html.replace(/(^|[^\w@/])@(\w{1,15})\b/g, (_m, pre, h) =>
    `${pre}<a href="https://x.com/${h}" target="_blank" rel="noopener">@${h}</a>`)
  // #hashtags
  html = html.replace(/(^|[^\w&])#(\w+)/g, (_m, pre, h) =>
    `${pre}<a href="https://x.com/hashtag/${h}" target="_blank" rel="noopener">#${h}</a>`)
  return html.replace(/\n/g, '<br>')
}

function mediaHtml(t: Tweet): string {
  const md = (t as any).mediaDetails as any[] | undefined
  if (!md || !md.length) return ''
  const parts: string[] = []
  for (const m of md) {
    if (m.type === 'photo' && m.media_url_https) {
      parts.push(`<a href="${esc(m.media_url_https)}" target="_blank" rel="noopener" class="media-link"><img class="media" src="${esc(m.media_url_https)}" loading="lazy" alt=""></a>`)
    } else if ((m.type === 'video' || m.type === 'animated_gif')) {
      const poster = m.media_url_https ? ` poster="${esc(m.media_url_https)}"` : ''
      const variants = (m.video_info?.variants || []).filter((v: any) => v.content_type === 'video/mp4')
        .sort((a: any, b: any) => (b.bitrate || 0) - (a.bitrate || 0))
      // Cap at ~1080p: Twitter exposes rungs up to 4K (a single 4K clip is ~200MB+ — far
      // too heavy for a "2-minute coffee read" report). Parse the WxH from the variant URL
      // (…/vid/avc1/<W>x<H>/…) and prefer the highest variant whose height is <=1080; fall
      // back to the smallest available if every rung is >1080 (never leaves us with no src).
      const MAX_H = 1080
      const heightOf = (u: string): number => {
        const mm = /\/(\d+)x(\d+)\//.exec(u || '')
        return mm ? Number(mm[2]) : 0
      }
      const capped = variants.filter((v: any) => { const h = heightOf(v.url); return h > 0 && h <= MAX_H })
      const src = (capped[0]?.url) || (variants[variants.length - 1]?.url) || variants[0]?.url
      if (src) parts.push(`<video class="media video" controls preload="metadata" playsinline${poster}><source src="${esc(src)}" type="video/mp4"></video>`)
      else if (m.media_url_https) parts.push(`<img class="media" src="${esc(m.media_url_https)}" loading="lazy" alt="">`)
    }
  }
  return parts.length ? `<div class="media-wrap${md.length > 1 ? ' grid' : ''}">${parts.join('')}</div>` : ''
}

// Best outbound link on a tweet (skipping self/quoted t.co media), with a clean
// label. Returns null when there's nothing meaningful to surface. X native
// "Articles" (x.com/i/article/...) get a friendly label since they carry no
// display_url worth showing.
function primaryLink(t: Tweet): { href: string; label: string } | null {
  const urls = ((t.entities?.urls || []) as any[]).filter(Boolean)
  for (const u of urls) {
    const exp = String(u.expanded_url || u.url || '')
    if (!exp || /\/\/t\.co\//.test(exp)) continue
    if (/x\.com\/i\/article\//i.test(exp) || /twitter\.com\/i\/article\//i.test(exp)) {
      return { href: exp.replace(/^http:/, 'https:'), label: 'Read the article on X →' }
    }
    const disp = String(u.display_url || exp).replace(/^https?:\/\/(www\.)?/, '')
    return { href: exp.replace(/^http:/, 'https:'), label: `${disp} →` }
  }
  return null
}

// A quoted (quote-tweeted) post rendered as a nested sub-card: author + its text
// (links resolved) + its media + its outbound link. This is what was being
// dropped entirely — a quote-tweet's article/link never reached the report.
// Fail-safe: any missing piece is simply omitted; never throws.
function quotedCard(q: any): string {
  if (!q || typeof q !== 'object') return ''
  const u = q.user || {}
  const handle = esc(u.screen_name || '')
  const name = esc(u.name || handle || 'Quoted post')
  const qUrl = handle && q.id_str ? `https://x.com/${handle}/status/${esc(q.id_str)}` : ''
  // Quoted body text with @/#/link entities resolved; media t.co stripped.
  let textHtml = ''
  try { textHtml = renderTweetText(q as Tweet) } catch { textHtml = esc(String(q.text || '')) }
  const link = primaryLink(q as Tweet)
  // If the body is just the primary link repeated (common for link/article-only
  // quotes — the screenshot case), drop it; the clean q-link CTA below carries it.
  const stripped = textHtml.replace(/<a [^>]*>.*?<\/a>/g, '').replace(/<br>/g, '').trim()
  const bodyIsJustLink = !stripped && /<a /.test(textHtml)
  const bodyHtml = (textHtml.replace(/<br>/g, '').trim() && !bodyIsJustLink) ? `<div class="q-text">${textHtml}</div>` : ''
  let mediaPart = ''
  try { mediaPart = mediaHtml(q as Tweet) } catch { mediaPart = '' }
  const linkRow = link ? `<a class="q-link" href="${esc(link.href)}" target="_blank" rel="noopener">${esc(link.label)}</a>` : ''
  if (!bodyHtml && !mediaPart && !linkRow && !handle) return ''
  const head = handle
    ? `<a class="q-head" href="${qUrl || `https://x.com/${handle}`}" target="_blank" rel="noopener"><span class="q-name">${name}</span> <span class="q-handle">@${handle}</span></a>`
    : ''
  return `<div class="quoted">${head}${bodyHtml}${mediaPart}${linkRow}</div>`
}

function renderCanonicalTweetText(text: string): string {
  // The authenticated gather is the brief's source of truth. Preserve its body
  // byte-for-byte at the text-content layer: hydration may prepend reply context,
  // append whitespace, or replace a source URL with display_url text.
  return esc(text).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>')
}

function tweetCard(t: Tweet, scoreBadge: string, tr?: { text: string; srcLang: string }, delta?: DeltaMeta, canonicalText?: string): string {
  const u = t.user
  const handle = esc(u?.screen_name || '')
  const name = esc(u?.name || handle)
  const avatar = esc(u?.profile_image_url_https || '')
  const verified = u?.verified || (u as any)?.is_blue_verified ? '<span class="verified" title="verified"></span>' : ''
  const url = `https://x.com/${handle}/status/${t.id_str}`
  const likes = fmtCount((t as any).favorite_count)
  const replies = fmtCount((t as any).conversation_count)
  const meta = [likes && `♥ ${likes}`, replies && `💬 ${replies}`].filter(Boolean).join(' &nbsp; ')
  // x.com-parity translation tag: "Translated from French · Show original" — the
  // link opens the original-language post on x.com (Ace's ask, 2026-07-05).
  const trTag = tr && tr.srcLang ? `<div class="tr-tag">Translated from ${esc(tr.srcLang)} · <a href="${url}" target="_blank" rel="noopener">Show original</a></div>` : ''
  const quoted = quotedCard((t as any).quoted_tweet)
  // Render the body once so we can tell whether the primary link already appears
  // inline (a non-media t.co that renderTweetText resolved to an anchor).
  const bodyHtml = tr?.srcLang
    ? renderTweetText(t, tr.text)
    : canonicalText != null
      ? renderCanonicalTweetText(canonicalText)
      : renderTweetText(t, tr?.text)
  const canonicalAttr = canonicalText != null ? ` data-canonical-tweet-id="${esc(t.id_str)}"` : ''
  // Parent's own outbound link (not its media/quoted t.co) — surfaced only when
  // there's no quoted card already carrying a link, AND only when that link is
  // NOT already rendered inline in the body. Otherwise the CTA row duplicates the
  // in-text anchor (the @sama "GPT-5.6 preferred model" case: the openai.com link
  // showed both in-body and as a separate CTA row). 2026-07-12.
  const pLink = quoted ? null : primaryLink(t)
  const linkAlreadyInline = !!(pLink && bodyHtml.includes(`href="${esc(pLink.href)}"`))
  const parentLinkRow = pLink && !linkAlreadyInline ? `<a class="q-link" href="${esc(pLink.href)}" target="_blank" rel="noopener">${esc(pLink.label)}</a>` : ''
  return `<article class="tweet">
  ${deltaLabel(delta)}
  <header class="tw-head">
    ${avatar ? `<img class="avatar" src="${avatar}" alt="" loading="lazy">` : ''}
    <div class="who">
      <a class="name" href="https://x.com/${handle}" target="_blank" rel="noopener">${name} ${verified}</a>
      <a class="handle" href="https://x.com/${handle}" target="_blank" rel="noopener">@${handle}</a>
    </div>
    <a class="bird" href="${url}" target="_blank" rel="noopener" title="Open on X">𝕏</a>
  </header>
  <div class="tw-text"${canonicalAttr}>${bodyHtml}</div>${trTag}
  ${mediaHtml(t)}${parentLinkRow}${quoted}
  <footer class="tw-foot"><span class="eng">${meta}</span>${scoreBadge}<a class="readon" href="${url}" target="_blank" rel="noopener">View on X →</a></footer>
</article>`
}

// Fallback / non-tweet story link-card.
// `tr` = translated SUMMARY override; `trTitle` = translated HEADLINE override.
function linkCard(item: Item, scoreBadge: string, tr?: { text: string; srcLang: string }, trTitle?: { text: string; srcLang: string }): string {
  const title = esc(trTitle?.text ?? (item.title || item.tweet_text || item.text || 'Untitled'))
  const url = esc(item.url || '')
  const src = esc(item.source || '')
  const rawHandle = String(item.authorHandle || '').replace(/^@/, '')
  // Only treat it as an X profile handle when the source is X AND it's a real
  // X handle ([A-Za-z0-9_], no Reddit "u/..." / org-slash names like "palmier-io").
  // Pretty source label (avoid "github · GitHub" redundancy). Reddit u/ handles stay as-is.
  const isXProfile = src.toLowerCase() === 'x' && /^[A-Za-z0-9_]{1,15}$/.test(rawHandle)
  const handle = esc(rawHandle)
  // Story summary: translated if foreign (option B), capped at 300 chars for display.
  const rawSummary = tr?.text ?? (item.summary != null ? String(item.summary) : '')
  const cappedSummary = capText(rawSummary, 300)
  // A single translation tag covers the card — prefer the summary's source language,
  // else the headline's. "Show original" links the story url.
  const trSrc = tr?.srcLang || trTitle?.srcLang || ''
  const trTag = trSrc ? `<div class="tr-tag">Translated from ${esc(trSrc)}${url ? ` · <a href="${url}" target="_blank" rel="noopener">Show original</a>` : ''}</div>` : ''
  const summary = cappedSummary.trim() && cappedSummary.trim() !== String(trTitle?.text ?? item.title)
    ? `<p class="ln-sum">${esc(cappedSummary)}</p>` : ''
  const srcLabel = ({ github: 'GitHub', reddit: 'Reddit', hn: 'HN', perplexity: 'Perplexity' } as Record<string, string>)[src.toLowerCase()] || src
  const who = isXProfile
    ? `<a href="https://x.com/${handle}" target="_blank" rel="noopener">@${handle}</a>`
    : `<span class="src">${esc(srcLabel)}</span>`
  const starsToday = item.stars_today != null ? `+${item.stars_today}★ today` : ''
  const meta = [who, starsToday, item.hn_points != null ? `${item.hn_points} pts` : ''].filter(Boolean).join(' · ')
  const head = url ? `<a href="${url}" target="_blank" rel="noopener">${title}</a>` : title
  return `<article class="link-card">
  ${deltaLabel(item)}
  <h3 class="ln-title">${head}</h3>
  ${summary}${trTag}
  <div class="ln-meta">${meta} ${scoreBadge}</div>
</article>`
}

// Cap a string to ~limit chars at a word boundary (no mid-word cut); add an
// ellipsis only when we actually trimmed. Tweets are NEVER capped (Ace's call);
// only non-tweet story summaries pass through here.
function capText(s: string, limit: number): string {
  const t = (s || '').trim()
  if (t.length <= limit) return t
  const cut = t.slice(0, limit)
  const sp = cut.lastIndexOf(' ')
  return (sp > limit * 0.6 ? cut.slice(0, sp) : cut).trimEnd() + '…'
}

function badge(item: Item): string {
  const s = Number(item.score)
  if (!isFinite(s)) return ''
  // Noir grade pill (mockup .grade): plain "A− · 90", NO colored emoji (keeps the
  // palette gold-only — a green ✅/👍 would break the single-accent rule).
  const letter =
    s >= 93 ? 'A' : s >= 90 ? 'A−' : s >= 87 ? 'B+' :
    s >= 83 ? 'B' : s >= 80 ? 'B−' : s >= 77 ? 'C+' :
    s >= 73 ? 'C' : 'C−'
  return `<span class="badge">${letter} · ${Math.round(s)}</span>`
}

async function renderItem(item: Item): Promise<string> {
  const b = badge(item)
  const id = item.source && String(item.source).toLowerCase() === 'x' ? tweetIdFromUrl(item.url) : null
  if (id) {
    try {
      const t = await getTweet(id)
      if (t && t.user) {
        // react-tweet hydration supplies profile/media metadata, but the authenticated
        // gather is authoritative for the body. Hydration can truncate notes, prepend
        // reply context, append whitespace, or replace source URLs with display text.
        const hydrated = decodeXEntities(t.text || '')
        const storedVerbatim = String(item.tweet_text || '')
        const stored = decodeXEntities(storedVerbatim)
        const base = stored || hydrated
        // Translate foreign tweet body to English (option B: replace + tag). Fail-safe.
        const tr = await translateToEnglish(base)
        const override = tr.translated ? { text: tr.text, srcLang: tr.srcLang }
          : (base !== hydrated ? { text: base, srcLang: '' } : undefined)
        return tweetCard(t, b, override, item._delta, storedVerbatim || undefined)
      }
    } catch { /* fall through to link card */ }
  }
  // non-tweet story: translate BOTH the headline and the summary if foreign. For
  // story-heavy briefs (morning-digest: HN/Reddit/GitHub) the TITLE is the content,
  // so translating only the summary left foreign headlines untranslated.
  const rawTitle = String(item.title || item.tweet_text || item.text || '')
  const [trTitle, trSum] = await Promise.all([
    translateToEnglish(rawTitle),
    translateToEnglish(item.summary != null ? String(item.summary) : ''),
  ])
  return linkCard(
    item,
    b,
    trSum.translated ? { text: trSum.text, srcLang: trSum.srcLang } : undefined,
    trTitle.translated ? { text: trTitle.text, srcLang: trTitle.srcLang } : undefined,
  )
}

// Neon Noir (hermes-home t_2e94115c): no webfont. docs.ace serves strict briefs under a CSP that
// blocks Google Fonts anyway; the page paints in the Neon --sans stack (Geist when installed).
// STYLE below is byte-for-byte the docs.ace re-skin catalogue replacement for this file's former
// Luxe Noir STYLE (hermes-home var/docs-portal/reskin/replacements/brief-report.css), so a new
// brief and a re-skinned archived one carry the same block. The test pins its sha256.
const FONT = ``

const STYLE = `
:root{--bg:#0c070d;--bg2:#150e15;--fg:#f3eaf1;--dim:#907e90;--line:#322732;--gold:#22e4ff;--goldsoft:rgba(34,228,255,.14)}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--fg);font-family:"Geist",system-ui,-apple-system,"Segoe UI",sans-serif;font-size:16px;line-height:1.6;background-image:radial-gradient(ellipse 80% 50% at 50% -10%,rgba(34,228,255,.07),transparent 60%)}
.wrap{max-width:720px;margin:0 auto;padding:54px 30px 100px}
a,a:visited{color:var(--gold);text-decoration:none}
/* header */
.top{display:flex;align-items:center;justify-content:space-between;margin-bottom:46px}
.brand{display:flex;align-items:center;gap:11px}
.brand .dot{width:9px;height:9px;border-radius:50%;background:var(--gold);box-shadow:0 0 14px var(--gold)}
.brand .nm{font-family:"Geist",system-ui,-apple-system,"Segoe UI",sans-serif;font-weight:600;font-size:16px;letter-spacing:.02em}
.top .dt{font-size:12px;letter-spacing:.18em;text-transform:uppercase;color:var(--dim)}
.hero{margin-bottom:38px}
.hero .eyebrow{font-size:11px;letter-spacing:.4em;text-transform:uppercase;color:var(--gold);margin-bottom:14px}
.hero h1{font-family:"Geist",system-ui,-apple-system,"Segoe UI",sans-serif;font-weight:300;font-size:54px;line-height:1.02;letter-spacing:-.02em}
.hero h1 em{font-style:italic;font-weight:400;color:var(--gold)}
/* overview */
.overview{border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:24px 0;margin-bottom:46px}
.overview h2{font-family:"Geist",system-ui,-apple-system,"Segoe UI",sans-serif;font-style:italic;font-weight:400;font-size:15px;color:var(--gold);margin:0 0 12px;border:0;padding:0;letter-spacing:0;text-transform:none}
.overview p{font-size:17px;color:#f3eaf1;margin:0 0 11px;line-height:1.65}
.overview a{color:var(--gold);border-bottom:1px solid var(--goldsoft)}
.overview ul{list-style:none;margin:16px 0 0;padding:0;display:flex;flex-direction:column;gap:9px}
.overview li{font-size:14.5px;color:var(--dim);padding-left:18px;position:relative;line-height:1.5}
.overview li::before{content:"—";position:absolute;left:0;color:var(--gold)}
.overview li strong{color:var(--fg);font-weight:600}
/* deterministic delta layer */
.delta-summary{display:flex;flex-direction:column;gap:4px;margin:-18px 0 38px;padding:15px 17px;border:1px solid var(--line);border-radius:9px;background:var(--bg2);font-size:13px;color:var(--dim)}
.delta-summary strong{color:var(--gold);font-size:10.5px;letter-spacing:.17em;text-transform:uppercase}
.delta-tag{margin:0 0 10px;color:var(--dim);font-size:10.5px;letter-spacing:.12em;text-transform:uppercase}
.delta-tag strong{color:var(--gold);font-weight:600}
.delta-tag span{letter-spacing:.04em;text-transform:none}
/* section labels */
.sec{font-size:11px;letter-spacing:.34em;text-transform:uppercase;color:var(--dim);margin:0 0 22px;display:flex;align-items:center;gap:14px}
.sec::after{content:"";flex:1;height:1px;background:var(--line)}
/* article shell (tweet + link card share this) */
.tweet,.link-card{margin-bottom:34px;padding-bottom:34px;border-bottom:1px solid var(--line)}
.tweet:last-child,.link-card:last-child{border-bottom:none}
/* tweet card — Noir token map (D-5/fold-in 3) */
.tw-head{display:flex;align-items:center;gap:11px;margin-bottom:13px}
.avatar{width:42px;height:42px;border-radius:50%;flex:0 0 auto;background:var(--bg2)}
.who{display:flex;flex-direction:column;min-width:0;line-height:1.3}
.name{font-family:"Geist",system-ui,-apple-system,"Segoe UI",sans-serif;font-weight:600;font-size:15px;color:var(--fg)}
.verified{display:inline-block;width:14px;height:14px;border-radius:50%;background:var(--gold);position:relative;vertical-align:middle;margin-left:1px;flex:0 0 auto}
.verified::after{content:"";position:absolute;left:4.5px;top:2.5px;width:3px;height:6px;border:solid var(--bg);border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}
.handle{color:var(--dim);font-size:13px}
.bird{margin-left:auto;color:var(--gold);font-size:17px;flex:0 0 auto}
.tw-text{font-size:16.5px;color:#f3eaf1;line-height:1.6;white-space:normal;word-wrap:break-word}
.tw-text a{color:var(--gold);border-bottom:1px solid var(--goldsoft)}
.media-wrap{position:relative;margin:14px 0 2px;border-radius:10px;overflow:hidden;border:1px solid var(--line);max-height:300px}
.media-wrap.grid{display:grid;grid-template-columns:1fr 1fr;gap:4px;max-height:320px}
.media{width:100%;height:300px;object-fit:cover;object-position:top;display:block}
.media-wrap.grid .media{height:165px}
.media.video{height:auto;max-height:300px;object-fit:contain;background:#0c070d}
.tw-foot{display:flex;align-items:center;gap:16px;margin-top:14px;padding-top:13px;border-top:1px solid var(--line);color:var(--dim);font-size:12.5px;flex-wrap:wrap}
.tw-foot .eng{color:var(--dim)}
.media-link{display:block}
.tw-foot .readon{margin-left:auto;color:var(--gold);text-transform:uppercase;letter-spacing:.12em;font-size:11px}
.tw-foot .readon:hover{letter-spacing:.18em}
/* score badge / grade pill (mockup .grade) */
.badge{background:var(--bg2);border:1px solid var(--line);border-radius:20px;padding:2px 11px;font-size:11px;color:var(--dim);font-weight:500;letter-spacing:.04em}
/* quoted (quote-tweeted) sub-card — nested, hairline-boxed, same Noir palette */
.quoted{margin:14px 0 2px;padding:14px 16px;border:1px solid var(--line);border-radius:10px;background:rgba(255,255,255,.012)}
.quoted .media-wrap{margin-top:11px}
.q-head{display:flex;align-items:baseline;gap:7px;margin-bottom:7px}
.q-name{font-family:"Geist",system-ui,-apple-system,"Segoe UI",sans-serif;font-weight:600;font-size:13.5px;color:var(--fg)}
.q-handle{font-size:12px;color:var(--dim)}
.q-text{font-size:15px;color:#b5a5b5;line-height:1.55;word-wrap:break-word}
.q-text a{color:var(--gold);border-bottom:1px solid var(--goldsoft)}
.q-link{display:inline-block;margin-top:11px;color:var(--gold);font-size:11.5px;text-transform:uppercase;letter-spacing:.1em}
.q-link:hover{letter-spacing:.15em}
/* link card — Noir story */
.ln-title{font-family:"Geist",system-ui,-apple-system,"Segoe UI",sans-serif;font-weight:400;font-size:25px;line-height:1.18;margin:0 0 10px;letter-spacing:-.01em}
.ln-title a{color:var(--fg)}.ln-title a:hover{color:var(--gold)}
.ln-sum{font-size:16px;color:#b5a5b5;line-height:1.62;margin:0 0 10px}
.ln-meta{color:var(--dim);font-size:13px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;letter-spacing:.02em}
.ln-meta .src{color:var(--gold);text-transform:uppercase;font-size:10px;letter-spacing:.15em}
/* video ideas — compact actionable cards sourced from the selected X pool */
.ideas{display:grid;grid-template-columns:1fr;gap:14px;margin:0 0 42px}
.idea{padding:18px 20px;border:1px solid var(--line);border-radius:10px;background:var(--bg2)}
.idea h3{font-family:"Geist",system-ui,-apple-system,"Segoe UI",sans-serif;font-weight:400;font-size:20px;line-height:1.25;margin:0 0 7px}
.idea h3 a{color:var(--fg)}.idea h3 a:hover{color:var(--gold)}
.idea p{font-size:14.5px;color:#b5a5b5;line-height:1.55;margin:0}
.idea-src{display:inline-block;margin-top:10px;font-size:10.5px;text-transform:uppercase;letter-spacing:.13em;color:var(--gold)}
.tr-tag{display:block;margin-top:6px;font-size:11px;color:var(--dim);font-style:italic;opacity:.85}
.tr-tag a{color:var(--dim);text-decoration:underline;text-underline-offset:2px}
.tr-tag a:hover{color:var(--gold)}
/* footer */
.foot{margin-top:56px;text-align:center;font-size:12px;color:var(--dim);letter-spacing:.04em;line-height:2.1;border-top:1px solid var(--line);padding-top:22px}
`

async function main() {
  const inFile = arg('in')
  const outFile = arg('out')
  const title = arg('title') || 'Brief'
  const data: any = JSON.parse(readFileSync(inFile, 'utf8'))
  const selected: Item[] = (data.selected || []).filter((item: Item) => item?._delta?.status !== 'unchanged')
  const also: Item[] = (data.also || []).filter((item: Item) => item?._delta?.status !== 'unchanged')
  const resolved: Item[] = Array.isArray(data.delta?.resolved) ? data.delta.resolved : []
  const deltaHtml = deltaSummaryHtml(data.delta)
  const overview: string = (data.overview || '').trim()
  const footer: string = (data.footer || '').trim()
  const videoIdeas = Array.isArray(data.video_ideas) ? data.video_ideas : []
  const videosHtml = videoIdeasHtml(videoIdeas)

  // overview is markdown-ish (bold + [text](url) + • bullets) — convert lightly
  function ovHtml(md: string): string {
    const lines = md.split('\n')
    const out: string[] = []
    let inList = false
    for (let ln of lines) {
      ln = ln.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/\[\[(\d+)\]\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">[$1]</a>')
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
      if (/^•\s/.test(ln)) { if (!inList) { out.push('<ul>'); inList = true } out.push(`<li>${ln.replace(/^•\s/, '')}</li>`); continue }
      if (inList) { out.push('</ul>'); inList = false }
      // Header line: detect by the 🗞️/📡 marker, but STRIP the colored emoji from the
      // rendered label so the overview stays gold-mono (Noir: clean italic "The Landscape").
      if (/^🗞️|^📡/.test(ln)) { out.push(`<h2>${ln.replace(/^(🗞️|📡)\uFE0F?\s*/, '').trim()}</h2>`); continue }
      if (ln.trim()) out.push(`<p>${ln}</p>`)
    }
    if (inList) out.push('</ul>')
    return out.join('\n')
  }

  const topHtml = (await Promise.all(selected.map(renderItem))).join('\n')
  const alsoHtml = (await Promise.all(also.map(renderItem))).join('\n')
  const resolvedHtml = (await Promise.all(resolved.map(renderItem))).join('\n')

  // split title into date suffix (e.g. "Morning Digest — Mon, Jun 22" → date). The
  // brand wordmark is the fixed "Siftly"; the brief name lives in the eyebrow.
  const dm = title.split(/\s+[—–-]\s+/)
  const date = dm.slice(1).join(' — ')

  // Noir hero: brief-detect from the title → eyebrow + big italic hero line (fold-in 2).
  const tl = title.toLowerCase()
  const isX = tl.includes('x feed') || tl.includes('x-feed') || tl.includes('timeline')
  const eyebrow = isX ? 'Your X Feed' : 'The Morning Digest'
  const heroLine = isX
    ? 'What your feed was <em>really</em> saying.'
    : 'What moved in <em>AI</em> while you slept.'

  const body = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${esc(title)}</title>${FONT}<style>${STYLE}</style></head>
<body><div class="wrap">
<div class="top"><div class="brand"><span class="dot"></span><span class="nm">Siftly</span></div>${date ? `<span class="dt">${esc(date)}</span>` : ''}</div>
<div class="hero"><div class="eyebrow">${esc(eyebrow)}</div><h1>${heroLine}</h1></div>
${deltaHtml}
${overview ? `<div class="overview">${ovHtml(overview)}</div>` : ''}
${topHtml ? `<div class="sec">Top Stories</div>${topHtml}` : ''}
${alsoHtml ? `<div class="sec">Also Noted</div>${alsoHtml}` : ''}
${resolvedHtml ? `<div class="sec">Resolved Since Yesterday</div>${resolvedHtml}` : ''}
${videosHtml ? `<div class="sec">Video Ideas</div>${videosHtml}` : ''}
${footer ? `<p class="foot">${footer.split('\n').map((l) => esc(l)).join('<br>')}</p>` : ''}
</div></body></html>`

  writeFileSync(outFile, body, 'utf8')
  process.stderr.write(`html_report: wrote ${outFile} (${selected.length} top + ${also.length} also + ${videoIdeas.length} video ideas)\n`)
}

// Entry point: only auto-run when invoked as a script, not when imported by a test.
const _isMain = (() => {
  try { return import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('html_report.ts') || process.argv[1]?.endsWith('html_report.js') }
  catch { return true }
})()
if (_isMain) {
  main().catch((e) => { process.stderr.write(`html_report FATAL: ${e?.message || e}\n`); process.exit(1) })
}

// Exported for unit tests (pure, side-effect-free render helpers).
export { FONT, STYLE, quotedCard, primaryLink, renderTweetText, renderCanonicalTweetText, tweetCard, linkCard, videoIdeasHtml, deltaLabel, deltaSummaryHtml }
