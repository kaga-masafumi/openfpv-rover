import { useEffect, useRef, useState } from 'react'
import { useLanguage } from './i18n'

type Preview = {
  id: string; url: string; received: Date; deadline: number; rotated: boolean; mirrored: boolean
}
// A captured frame can be up to 500 ms old. Count from request start to
// exclude browser download time from the 30 s server-side validity window.
const previewWindow = 30_000 - 500
const expired = '画像の期限が切れました。撮り直してください。'
const errorText: Record<number, string> = {
  403: '操縦権を取得してください。',
  409: 'ローバーを停止して再試行してください。',
  410: expired,
  429: '別の質問に回答中です。',
  503: '新しい映像がありません。',
  504: '回答が時間内に届きませんでした。',
}

const plantQuestion = '鉢植えの観葉植物は画面の左・中央・右のどこにありますか？鉢の中心で判断し、見えない場合や判断できない場合はそう答えてください。'

export function Observer({ token, idle, rotated, mirrored, navRef }: {
  navRef: (element: HTMLDivElement | null) => void
  token?: string; idle: boolean; rotated: boolean; mirrored: boolean
}) {
  const { t, locale, decimal } = useLanguage()
  const [preview, setPreview] = useState<Preview>()
  const [composing, setComposing] = useState(false)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState<{ question: string; text: string; seconds: number }>()
  const [busy, setBusy] = useState<'capture' | 'ask'>()
  const [error, setError] = useState('')
  const [used, setUsed] = useState(false)
  const [now, setNow] = useState(0)
  const [cancelled, setCancelled] = useState(false)
  const remaining = preview && !used ? Math.max(0, Math.ceil((preview.deadline - now) / 1000)) : 0
  const request = useRef<AbortController | null>(null)
  const imageUrl = useRef<string | null>(null)

  useEffect(() => () => {
    request.current?.abort()
    if (imageUrl.current) URL.revokeObjectURL(imageUrl.current)
  }, [])

  useEffect(() => {
    if (!preview || used || !remaining) return
    const timer = window.setTimeout(() => setNow(performance.now()), 250)
    return () => window.clearTimeout(timer)
  }, [preview, used, now, remaining])

  function cancel() {
    request.current?.abort()
    request.current = null
    setBusy(undefined)
    setCancelled(true)
  }

  async function run(action: 'capture' | 'ask') {
    if (!token || !idle || request.current || (action === 'ask' && (!preview || used || composing || !question.trim()))) return
    const start = performance.now()
    setNow(start)
    if (action === 'ask' && preview && start >= preview.deadline) return
    if (action === 'capture') {
      if (imageUrl.current) URL.revokeObjectURL(imageUrl.current)
      imageUrl.current = null
      setPreview(undefined)
    }
    setCancelled(false)
    const abort = new AbortController()
    request.current = abort
    setBusy(action)
    setError('')
    setAnswer(undefined)
    if (action === 'ask') setUsed(true)
    try {
      const response = await fetch('/api/v1/observer/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-OpenFPV-Operator': token },
        body: JSON.stringify(action === 'capture'
          ? { rotated, mirrored }
          : { id: preview?.id, question: question.trim(), language: locale }),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(action === 'capture' ? 5000 : 80000)]),
      })
      if (!response.ok) {
        if (!abort.signal.aborted) setError(errorText[response.status] ?? '観察に失敗しました。撮り直して再試行してください。')
        return
      }
      if (action === 'capture') {
        const id = response.headers.get('x-openfpv-preview')
        const jpeg = await response.blob()
        if (!id || jpeg.type !== 'image/jpeg' || !jpeg.size) throw new Error()
        if (abort.signal.aborted) return
        if (imageUrl.current) URL.revokeObjectURL(imageUrl.current)
        imageUrl.current = URL.createObjectURL(jpeg)
        setNow(performance.now())
        setPreview({ id, url: imageUrl.current, received: new Date(), deadline: start + previewWindow, rotated, mirrored })
        setUsed(false)
      } else {
        const reply = await response.json()
        if (typeof reply.answer !== 'string' || !reply.answer.trim()) throw new Error()
        if (!abort.signal.aborted) setAnswer({ question: question.trim(), text: reply.answer, seconds: (performance.now() - start) / 1000 })
      }
    } catch {
      if (!abort.signal.aborted) setError('観察に失敗しました。撮り直して再試行してください。')
    } finally {
      if (request.current === abort) {
        setBusy(undefined)
        request.current = null
      }
    }
  }

  return <section className="panel observer-panel">
    <h2>Observer</h2>
    {token && <div ref={navRef} />}
    {!token && <p className="hint">{t('GPSと画像取得には操縦画面で操縦権を取得してください。')}</p>}
    <button className="secondary" type="button" onClick={() => void run('capture')}
      disabled={!token || !idle || !!busy}>
      {t(busy === 'capture' ? '画像を取得中…' : '最新画像を取得')}
    </button>
    {preview && <img className="observer-image" src={preview.url} alt={t('送信するカメラ画像')}
      style={{ transform: `rotate(${preview.rotated ? 180 : 0}deg) scaleX(${preview.mirrored ? -1 : 1})` }} />}
    <form onSubmit={event => { event.preventDefault(); void run('ask') }}>
      {preview && <div className="observer-meta">
        <span>{t('ブラウザ受信 {n}', preview.received.toLocaleTimeString(locale))}</span>
        {!used && <span>{remaining ? t('送信期限まで約{n}秒', String(remaining)) : t(expired)}</span>}
      </div>}
      <div className="observer-meta">
        <label htmlFor="observer-question">{t('画像についての質問')}</label>
        <button type="button" className="secondary plant-example" disabled={!!busy || !!question.trim()}
          onClick={() => setQuestion(t(plantQuestion))}>{t('観葉植物の質問例')}</button>
      </div>
      <textarea id="observer-question" lang={locale}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
        onBlur={() => setComposing(false)} maxLength={500} rows={2} required value={question}
        onChange={event => setQuestion(event.target.value)} disabled={!!busy} />
      {locale === 'ja' && <small className="hint">日本語入力は Windows キー＋Space で Mozc を選び、半角／全角で切り替えます。</small>}
      <p className="hint">{t('送信するとこの画像1枚と質問がOpenAIに送られます。画像は取得から30秒間有効です。')}</p>
      <button className="secondary" disabled={!token || !idle || !!busy || composing || !remaining || used || !question.trim()}>
        {t(busy === 'ask' ? '回答待ち…' : 'この画像で質問する')}
      </button>
    </form>
    {busy === 'ask' && <button type="button" className="secondary" onClick={cancel}>{t('回答待ちを取り消す')}</button>}
    {cancelled && <p role="status">{t('回答待ちを取り消しました。送信済みの画像は取り消せません。')}</p>}
    {error && <p role="alert" className="error">{t(error)}</p>}
    {answer && <div className="observer-answer" role="status"><strong>{answer.question}</strong><p>{answer.text}</p>
      <small>{t('質問送信から回答受信まで {n} 秒', decimal(answer.seconds))}</small>
    </div>}
  </section>
}
