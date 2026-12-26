import { useEffect, useState } from 'react'

export type ArchiveStatus = {
  name: string | null
  finishing: boolean
  mic: boolean
  sound: boolean
  notice: string
}

const api = '/api/v1/recordings'
type Clip = [string, number]
const date = (name: string) => new Date(Number(name.split('-')[1])).toLocaleString('ja-JP', { hour12: false })

export function StationRecord({ state, token, live, rotated, mirrored, mic }: {
  state: ArchiveStatus; token?: string; live: boolean; rotated: boolean; mirrored: boolean; mic: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function toggle() {
    if (!token || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch(api + (state.name ? '/stop' : '/start'), {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OpenFPV-Operator': token },
        body: JSON.stringify({ rotated, mirrored, mic }), signal: AbortSignal.timeout(5000),
      })
      if (res.status === 403) setError('録画操作が拒否されました。操縦権と接続先を確認してください。')
      else if (res.status === 503) setError('録画を開始できません。映像の受信と基地局の録画設定を確認してください。')
      else if (res.status === 409) setError('録画中または保存中です。')
      else if (!res.ok) setError('録画操作に失敗しました（HTTP ' + res.status + '）')
    } catch {
      setError('録画状態を確認してください')
    } finally {
      window.setTimeout(() => setBusy(false), 650)
    }
  }
  return <>
    <button className={'secondary' + (state.name ? ' recording' : '')}
      disabled={busy || !token || state.finishing || (!state.name && !live)} onClick={toggle}>
      {state.finishing ? '保存中…' : state.name ? '録画停止' : '録画開始'}
    </button>
    {!token && <span className="hint">録画には操縦権が必要です</span>}
    {error && <span className="error" role="alert">{error}</span>}
  </>
}

export function Library({ token, state, idle }: { token?: string; state: ArchiveStatus; idle: boolean }) {
  const [reader, setReader] = useState(false)
  const [password, setPassword] = useState('')
  const access = !!token || reader
  async function unlock() {
    try {
      const response = await fetch(api + '/unlock', { method: 'POST', body: password })
      if (!response.ok) throw new Error()
      setReader(true)
      setFailed(false)
      setPassword('')
    } catch { setFailed(true) }
  }
  const [clips, setClips] = useState<Clip[]>([])
  const [playing, setPlaying] = useState('')
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!idle || !access) setPlaying('')
  }, [idle, access])
  useEffect(() => {
    if (!access) { setClips([]); return }
    const abort = new AbortController()
    setFailed(false)
    void fetch(api, { headers: token ? { 'X-OpenFPV-Operator': token } : {}, signal: abort.signal })
      .then(res => { if (!abort.signal.aborted && res.status === 403) setReader(false); if (!res.ok) throw new Error(); return res.json() })
      .then(data => { if (!abort.signal.aborted) setClips(data) })
      .catch(() => { if (!abort.signal.aborted) setFailed(true) })
    return () => abort.abort()
  }, [token, access, state.name, state.notice, revision])

  return <section className="panel library" id="recordings">
    <div className="clip-row">
      <h2>基地局の録画 {access && <small>{clips.length} 件</small>}</h2>
      {access && <button className="secondary" onClick={() => setRevision(n => n + 1)}>更新</button>}
    </div>
    {!access ? <form onSubmit={event => { event.preventDefault(); void unlock() }}>
      <label htmlFor="archive-pass">操縦権を取らずに録画を見る（30分間）</label>
      <input id="archive-pass" type="password" value={password} placeholder="操縦用パスフレーズ"
        autoComplete="off" required maxLength={256} onChange={event => setPassword(event.target.value)} />
      <button className="secondary">録画一覧を開く</button>
      {failed && <p className="error">パスフレーズと接続を確認してください。</p>}
    </form> : <>
      {failed ? <p role="alert">録画一覧を取得できませんでした。</p>
        : !clips.length && <p className="hint">録画を停止すると、ここに自動保存されます。</p>}
      {playing && idle && <div>
        <div className="clip-row"><span>{date(playing)}</span><button className="secondary" onClick={() => setPlaying('')}>閉じる</button></div>
        <video key={playing} controls autoPlay playsInline src={api + '/' + playing} />
      </div>}
      <div className="clips">{clips.map(([name, size]) => <div className="clip-row" key={name}>
        <span>{date(name)} <small>{(size / 1048576).toFixed(1)} MiB</small></span>
        <button className="secondary" disabled={!idle} onClick={() => setPlaying(name)}>再生</button>
        <a href={api + '/' + name + '?download'} download={name}>ダウンロード</a>
      </div>)}</div>
    </>}
  </section>
}
