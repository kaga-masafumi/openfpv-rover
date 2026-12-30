import { useEffect, useRef, useState } from 'react'
import { FieldMap } from './FieldMap'
import { useLanguage } from './i18n'

const sessionMs = 10 * 60_000
const intervalMs = 2_000
const cooldownMs = 30_000
const reviewMs = 120_000
const historyKey = 'openfpv-observations-v1'
const historyLimit = 24

type Fix = [number, number]
type Candidate = { frame: number; time: number; location: Fix | null }
type Entry = {
  id: string; time: number; location: Fix | null; mission: string; answer: string; matched: boolean
  height: number; imageBytes: number; elapsedMs: number; thumbnail: string
}
type Session = {
  mission: string; height: number; limit: number; expires: number; sent: number; lastSent: number
  imageBytes: number; language: string; rotated: boolean; mirrored: boolean
}
type Mode = 'off' | 'running' | 'paused'
type Props = { token?: string; ready: boolean; rotated: boolean; mirrored: boolean; navRef: (el: HTMLDivElement | null) => void }

function restore(): Entry[] {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(historyKey) ?? '[]')
    if (Array.isArray(entries)) return entries.slice(0, historyLimit).filter((row): row is Entry =>
      typeof row?.id === 'string' && Number.isFinite(row.time) && typeof row.answer === 'string' &&
      typeof row.mission === 'string' && typeof row.thumbnail === 'string' &&
      row.thumbnail.startsWith('data:image/jpeg;base64,') &&
      (row.location === null || (Array.isArray(row.location) && row.location.length === 2 && row.location.every(Number.isFinite))))
  } catch { /* The browser can disable local storage. */ }
  return []
}

function changed(before: Uint8ClampedArray, after: Uint8ClampedArray) {
  // Remove a uniform exposure shift before counting changed pixels.
  const offsets = [0, 0, 0]
  const pixels = before.length / 4
  for (let i = 0; i < before.length; i += 4) {
    for (let c = 0; c < 3; c++) offsets[c]! += (after[i + c]! - before[i + c]!) / pixels
  }
  let count = 0
  for (let i = 0; i < before.length; i += 4) {
    if (offsets.some((offset, c) => Math.abs(after[i + c]! - before[i + c]! - offset) >= 26)) count++
  }
  return count / pixels >= 0.08
}

async function thumbnail(blob: Blob, session: Session) {
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    const scale = Math.min(160 / bitmap.width, 120 / bitmap.height, 1)
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    ctx.translate(canvas.width / 2, canvas.height / 2)
    if (session.rotated) ctx.rotate(Math.PI)
    if (session.mirrored) ctx.scale(-1, 1)
    ctx.drawImage(bitmap, -canvas.width / 2, -canvas.height / 2, canvas.width, canvas.height)
    return { pixels: ctx.getImageData(0, 0, canvas.width, canvas.height).data, url: canvas.toDataURL('image/jpeg', 0.76) }
  } finally {
    bitmap.close()
  }
}

export function Watch({ token, ready, rotated, mirrored, navRef }: Props) {
  const { t, locale, decimal } = useLanguage()
  const [mission, setMission] = useState('')
  const [height, setHeight] = useState(240)
  const [limit, setLimit] = useState(5)
  const [consent, setConsent] = useState(false)
  const [mode, setMode] = useState<Mode>('off')
  const [status, setStatus] = useState('')
  const [history, setHistory] = useState(restore)
  const [storageError, setStorageError] = useState(false)
  const [showMap, setShowMap] = useState(false)
  const [notice, setNotice] = useState<Entry>()
  const session = useRef<Session | null>(null)
  const cancel = useRef<AbortController | null>(null)
  const historyRef = useRef(history)
  const [selected, select] = useState<string>()
  const [usage, setUsage] = useState({ sent: 0, imageBytes: 0 })

  function halt(next: Mode, message: string) {
    cancel.current?.abort()
    if (next === 'off') setConsent(false)
    setMode(next)
    setStatus(message)
  }

  function start() {
    if (!token || !ready || !mission.trim() || !consent || document.hidden) return
    session.current = {
      mission: mission.trim(), height, limit, expires: Date.now() + sessionMs,
      sent: 0, lastSent: -Infinity, imageBytes: 0, language: locale, rotated, mirrored,
    }
    setNotice(undefined)
    setUsage({ sent: 0, imageBytes: 0 })
    setMode('running')
  }

  useEffect(() => {
    const run = session.current
    if (mode !== 'running' || !run) return
    if (!token || !ready) {
      setMode('paused')
      setStatus('映像または操縦接続を確認してから再開してください。')
      return
    }
    const abort = new AbortController()
    cancel.current = abort
    const pause = (message: string) => {
      abort.abort()
      setMode('paused')
      setStatus(message)
    }
    const finish = () => {
      abort.abort()
      setMode('off')
      setConsent(false)
      setStatus('監視の上限に達しました。')
    }
    const hidden = () => { if (document.hidden) pause('画面が非表示になり、監視を一時停止しました。') }
    document.addEventListener('visibilitychange', hidden)
    const expiry = window.setTimeout(finish, Math.max(0, run.expires - Date.now()))
    const headers = { 'Content-Type': 'application/json', 'X-OpenFPV-Operator': token }
    let timer = 0
    let previousFrame: number | undefined
    let baseline: Uint8ClampedArray | undefined
    let consecutive = 0

    async function tick(active: Session) {
      if (abort.signal.aborted) return
      if (document.hidden || !ready) {
        pause('映像または操縦接続を確認してから再開してください。')
        return
      }
      if (Date.now() >= active.expires || active.sent >= active.limit) {
        finish()
        return
      }
      try {
        const capture = await fetch('/api/v1/observer/capture', {
          method: 'POST', headers: { ...headers, 'X-OpenFPV-Watch': '1' },
          body: JSON.stringify({ rotated: active.rotated, mirrored: active.mirrored }),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]),
        })
        if (!capture.ok) throw Error()
        const id = capture.headers.get('x-openfpv-preview')
        const meta = JSON.parse(capture.headers.get('x-openfpv-observation') ?? 'null') as Candidate | null
        if (!id || !meta || !Number.isSafeInteger(meta.frame) || !Number.isFinite(meta.time)) throw Error()
        const image = await thumbnail(await capture.blob(), active)
        if (abort.signal.aborted) return
        if (previousFrame === meta.frame) {
          pause('映像が更新されないため、監視を一時停止しました。')
          return
        }
        previousFrame = meta.frame
        consecutive = baseline && (baseline.length !== image.pixels.length || changed(baseline, image.pixels))
          ? consecutive + 1 : 0
        const since = performance.now() - active.lastSent
        if (since >= cooldownMs && (!baseline || consecutive >= 2 || since >= reviewMs)) {
          if (document.hidden || Date.now() >= active.expires) return
          baseline = image.pixels
          const started = performance.now()
          active.lastSent = started
          active.sent++
          setUsage({ sent: active.sent, imageBytes: active.imageBytes })
          setStatus('AIの回答を待っています。')
          const res = await fetch('/api/v1/observer/ask', {
            method: 'POST', headers,
            body: JSON.stringify({ id, question: active.mission, language: active.language, watch_height: active.height }),
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(80_000)]),
          })
          if (!res.ok) throw Error()
          const result: { answer: string; matched: boolean; image_bytes: number } = await res.json()
          if (abort.signal.aborted) return
          if (typeof result.answer !== 'string' || typeof result.matched !== 'boolean' ||
            !Number.isSafeInteger(result.image_bytes) || result.image_bytes <= 0) throw Error()
          const entry: Entry = {
            id, time: meta.time, location: meta.location, mission: active.mission, answer: result.answer,
            matched: result.matched, height: active.height, imageBytes: result.image_bytes,
            elapsedMs: performance.now() - started, thumbnail: image.url,
          }
          active.imageBytes += entry.imageBytes
          setUsage({ sent: active.sent, imageBytes: active.imageBytes })
          const entries = [entry, ...historyRef.current].slice(0, historyLimit)
          historyRef.current = entries
          setHistory(entries)
          if (entry.matched) setNotice(entry)
          try { localStorage.setItem(historyKey, JSON.stringify(entries)); setStorageError(false) }
          catch { setStorageError(true) }
          if (active.sent >= active.limit) {
            finish()
            return
          }
        }
        setStatus('映像の変化を確認中です。')
      } catch {
        if (!abort.signal.aborted) pause('映像またはAI応答が途切れたため、監視を一時停止しました。')
        return
      }
      if (!abort.signal.aborted) timer = window.setTimeout(() => void tick(active), intervalMs)
    }

    void tick(run)
    return () => {
      abort.abort()
      window.clearTimeout(expiry)
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [mode, ready, token])

  function exportHistory() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(history, null, 2)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'openfpv-observations.json'
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 5000)
  }

  const findings = history.filter(entry => entry.matched && entry.location)
  const markers = findings.map((entry, index) => ({
    id: entry.id, lat: entry.location![0], lon: entry.location![1], label: String(index + 1),
  }))
  const focus = markers.find(marker => marker.id === selected) ?? markers[0]

  return <section className="panel observer-panel watch-panel">
    <h2>{t('映像の監視')}</h2>
    {token && <div ref={navRef} />}
    {!token && <p className="hint">{t('操縦権を取得してください。')}</p>}
    <label htmlFor="watch-mission">{t('観察条件')}</label>
    <textarea id="watch-mission" rows={2} maxLength={500} value={mission} disabled={mode !== 'off'}
      placeholder={t('例　画面に鉢植えが見えたら記録する')}
      onChange={event => setMission(event.target.value)} />
    <div className="observer-meta">
      <label>{t('送信画像のサイズ')} <select value={height} disabled={mode !== 'off'} onChange={e => setHeight(Number(e.target.value))}>
        <option value={120}>160 × 120</option><option value={240}>320 × 240</option><option value={480}>640 × 480</option>
      </select></label>
      <label>{t('最大照会回数')} <select value={limit} disabled={mode !== 'off'} onChange={e => setLimit(Number(e.target.value))}>
        <option value={1}>1</option><option value={3}>3</option><option value={5}>5</option><option value={10}>10</option>
      </select></label>
    </div>
    <label className="watch-consent"><input type="checkbox" checked={consent} disabled={mode !== 'off'}
      onChange={event => setConsent(event.target.checked)} />
      {t('開始時と変化時、定期確認時に静止画と条件をOpenAIへ送ることを許可します。')}
    </label>
    <p className="hint">{t('最長10分、照会は30秒以上の間隔で行います。観察履歴とGPSはこのブラウザに保存されます。')}</p>
    <div className="observer-meta">
      {mode === 'off' && <button className="secondary" type="button" disabled={!ready || !token || !mission.trim() || !consent}
        onClick={start}>{t('監視開始')}</button>}
      {mode === 'running' && <button className="secondary" type="button"
        onClick={() => halt('paused', '監視を一時停止しました。')}>{t('一時停止')}</button>}
      {mode === 'paused' && <button className="secondary" type="button" disabled={!ready || !token}
        onClick={() => setMode('running')}>{t('監視を再開')}</button>}
      {mode !== 'off' && <button className="secondary" type="button"
        onClick={() => halt('off', '監視を終了しました。')}>{t('監視終了')}</button>}
      <span>{t('照会 {n} 件', String(usage.sent))} · {decimal(usage.imageBytes / 1024)} KiB</span>
    </div>
    {status && <p role="status">{t(status)}</p>}
    {notice && <p className="watch-match" role="status">{t('条件に一致')} · {notice.answer}</p>}
    <div className="observer-meta">
      <h3>{t('観察履歴')}</h3>
      <button className="secondary" type="button" disabled={!history.length} onClick={exportHistory}>{t('JSONを保存')}</button>
    </div>
    {storageError && <p role="alert">{t('履歴の保存に失敗しました。JSONを保存してください。')}</p>}
    {!!markers.length && <details className="observer-map" onToggle={event => setShowMap(event.currentTarget.open)}>
      <summary>{t('発見地点の地図')}</summary>
      {showMap && <FieldMap points={[]} map={null} idle={true} fix={focus} observations={markers} localOnly />}
      <small>{t('マーカーは観察時のローバーの位置です。')}</small>
      <div className="watch-points">
        {markers.map(marker => <button key={marker.id} className="secondary" aria-pressed={marker.id === focus?.id}
          onClick={() => select(marker.id)}>{marker.label}</button>)}
      </div>
    </details>}
    {history.map(entry => <article className="watch-entry" key={entry.id}>
      <img src={entry.thumbnail} alt={t('観察時の画像')} />
      <div>
        <small>{new Date(entry.time).toLocaleString(locale)} · {entry.matched ? t('条件に一致') : t('一致を確認できず')}</small>
        <p>{entry.answer}</p>
        <small>{entry.location ? entry.location.map(value => value.toFixed(6)).join(', ') : t('位置情報なし')}</small>
        <small>{t('送信画像の高さ')} ≤ {entry.height} px · {decimal(entry.imageBytes / 1024)} KiB · {decimal(entry.elapsedMs / 1000)} s</small>
      </div>
    </article>)}
  </section>
}
