import { StrictMode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useVideoRecording } from './recording'
import { armButtons, useArmButton } from './armButton'
import { Library, StationRecord, type ArchiveStatus } from './Archive'
import './style.css'
import { Osd, OsdSettings, useOsdItems } from './Osd'

type Control = 'idle' | 'arming' | 'armed' | 'stopping'
type DriveProfile = { start_pwm: number; curve: number }
type Status = {
  archive?: ArchiveStatus | null
  control_available: boolean
  connected: boolean
  control: Control
  max_pwm: number
  drive_profile: DriveProfile
  frame_age_ms: number | null
  rssi_dbm: number | null
  rssi_age_ms: number | null
  pwm: [number, number] | null
  pwm_age_ms: number | null
}
type Tick = { stop_reason: string | null; video_hold: boolean; field_key?: string; audio_key?: string; type: 'tick'; tick: number; state: Control; stop_ack: number | null }
type ControlError = { field_key?: string; type: 'error'; code: 'unauthorized' | 'busy' }

function websocket(path: string) {
  return new WebSocket('wss://' + location.host + path)
}

function gamepad() {
  if (!window.isSecureContext || !navigator.getGamepads) return undefined
  return Array.from(navigator.getGamepads()).find(pad => pad?.connected && pad.mapping === 'standard')
}

function selectedGamepad(index: number | null) {
  if (index === null || !window.isSecureContext || !navigator.getGamepads) return undefined
  const pad = navigator.getGamepads()[index]
  return pad?.connected && pad.mapping === 'standard' ? pad : undefined
}

function input(pad: Gamepad) {
  return { throttle: -(pad.axes[1] ?? 0), steer: pad.axes[0] ?? 0 }
}

const drivePreference = 'openfpv-drive-profile'

function savedDriveProfile(): DriveProfile | null {
  try {
    const raw = localStorage.getItem(drivePreference)
    if (raw === null) return null
    const { start_pwm, curve } = JSON.parse(raw) as DriveProfile
    if (Number.isInteger(start_pwm) && start_pwm >= 0 && start_pwm <= 255
      && typeof curve === 'number' && curve >= 0.5 && curve <= 3) {
      return { start_pwm, curve }
    }
  } catch {
    // Fall back to the station's settings when storage is unavailable.
  }
  return null
}

const controlLabel: Record<Control, string> = {
  idle: 'ARM 待ち', arming: 'ARM 確認中', armed: '操縦許可', stopping: 'STOP 要求済み',
}

function useVideoSetting(key: string, defaultValue: boolean, enabledValue = '1') {
  const [enabled, setEnabled] = useState(() => {
    try {
      const preference = localStorage.getItem(key)
      return preference === null ? defaultValue : preference === enabledValue
    } catch {
      return defaultValue
    }
  })

  function toggle() {
    const next = !enabled
    setEnabled(next)
    try {
      localStorage.setItem(key, next ? enabledValue : '0')
    } catch {
      // The current tab can still change the display when storage is unavailable.
    }
  }

  return [enabled, toggle] as const
}

function Groundstation() {
  const canvas = useRef<HTMLCanvasElement>(null)
  const drawn = useRef({ id: 0, at: -Infinity })
  const operator = useRef<WebSocket | null>(null)
  const padIndex = useRef<number | null>(null)
  const armButton = useArmButton()
  const armProfile = useRef<DriveProfile | null>(null)
  const pendingArm = useRef<DriveProfile | null>(null)
  const liveControl = useRef<Control>('idle')
  const [status, setStatus] = useState<Status | null>(null)
  const [imageAge, setImageAge] = useState(Infinity)
  const [videoHold, setVideoHold] = useState(false)
  const [control, setControl] = useState<Control>('idle')
  const fieldKey = useRef('')
  const [field, setField] = useState(location.hash.startsWith('#field='))
  const retryControl = useRef(0)
  const released = useRef(false)
  const [access, setAccess] = useState<'viewer' | 'connecting' | 'operator'>('viewer')
  const [padName, setPadName] = useState('')
  const [neutral, setNeutral] = useState(false)
  const [stopNote, setStopNote] = useState('')
  const [reply, setReply] = useState(false)
  const [error, setError] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [driveProfile, setDriveProfile] = useState(savedDriveProfile)
  const [rotated, toggleRotation] = useVideoSetting(
    'openfpv-video-rotation', import.meta.env.VITE_OPENFPV_ROTATE_VIDEO === '1', '180',
  )
  const [mirrored, toggleMirror] = useVideoSetting(
    'openfpv-video-mirror', import.meta.env.VITE_OPENFPV_MIRROR_VIDEO === '1',
  )
  const osdItems = useOsdItems()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [osd, toggleOsd] = useVideoSetting('openfpv-osd', true)
  const orientation = useRef({ rotated, mirrored })
  const [audioKey, setAudioKey] = useState<string>()
  const [withMic, setWithMic] = useState(false)
  const recording = useVideoRecording(orientation, audioKey)
  const recordFrame = recording.draw

  useEffect(() => {
    orientation.current = { rotated, mirrored }
  }, [rotated, mirrored])

  function stop(reason = '手動 STOP') {
    if (liveControl.current === 'armed' || liveControl.current === 'arming') setStopNote(reason)
    armButton.reset()
    pendingArm.current = null
    if (operator.current?.readyState === WebSocket.OPEN) {
      operator.current.send(JSON.stringify({ type: 'stop' }))
    }
  }

  function updateDriveProfile(next: DriveProfile) {
    armButton.reset()
    pendingArm.current = null
    setDriveProfile(next)
    try {
      localStorage.setItem(drivePreference, JSON.stringify(next))
    } catch {
      // The current tab can still use the setting.
    }
  }

  useEffect(() => {
    let disposed = false
    let retry = 0
    let socket: WebSocket
    const connect = () => {
      socket = websocket('/ws/video')
      socket.binaryType = 'arraybuffer'
      const current = socket
      const request = () => {
        if (!disposed && current.readyState === WebSocket.OPEN) current.send('next')
      }
      current.onopen = request
      current.onmessage = async event => {
        if (disposed || current !== socket) return
        if (event.data instanceof ArrayBuffer && event.data.byteLength > 8) {
          try {
            const id = Number(new DataView(event.data).getBigUint64(0))
            const bitmap = await createImageBitmap(new Blob([event.data.slice(8)], { type: 'image/jpeg' }))
            if (disposed || current !== socket || current.readyState !== WebSocket.OPEN) {
              bitmap.close()
              return
            }
            const target = canvas.current
            const context = target?.getContext('2d')
            if (target && context) {
              if (target.width !== bitmap.width || target.height !== bitmap.height) {
                target.width = bitmap.width
                target.height = bitmap.height
              }
              context.drawImage(bitmap, 0, 0)
              if (!document.hidden) drawn.current = { id, at: performance.now() }
            }
            bitmap.close()
            if (target && context) {
              recordFrame()
            }
          } catch {
            // A corrupt JPEG cannot advance the frame acknowledged by the operator.
          }
        }
        request()
      }
      current.onclose = () => {
        if (disposed) return
        drawn.current = { id: 0, at: -Infinity }
        retry = window.setTimeout(connect, 1000)
      }
    }
    connect()
    return () => {
      disposed = true
      window.clearTimeout(retry)
      socket.close()
    }
  }, [recordFrame])

  useEffect(() => {
    const abort = new AbortController()
    let next = 0
    const poll = async () => {
      try {
        const response = await fetch('/api/v1/status', { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]) })
        if (!response.ok) throw new Error(String(response.status))
        setStatus(await response.json() as Status)
      } catch {
        if (!abort.signal.aborted) setStatus(null)
      }
      if (!abort.signal.aborted) next = window.setTimeout(poll, 500)
    }
    void poll()
    return () => {
      abort.abort()
      window.clearTimeout(next)
    }
  }, [])

  useEffect(() => {
    const monitor = window.setInterval(() => {
      const pad = padIndex.current === null ? gamepad() : selectedGamepad(padIndex.current)
      setPadName(pad?.id ?? '')
      const axes = pad && input(pad)
      setNeutral(!!axes && Math.abs(axes.throttle) <= 0.08 && Math.abs(axes.steer) <= 0.08)
      setImageAge(performance.now() - drawn.current.at)
      if (!pad && liveControl.current !== 'idle' && liveControl.current !== 'stopping') stop('ゲームパッド未検出')
    }, 100)
    const blur = () => stop('操縦画面からフォーカスが外れました')
    const hidden = () => {
      if (document.hidden) {
        drawn.current = { id: 0, at: -Infinity }
        stop('操縦画面が非表示になりました')
      }
    }
    const disconnected = (event: GamepadEvent) => {
      if (event.gamepad.index === padIndex.current) {
        stop('ゲームパッド切断')
        padIndex.current = null
      }
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') stop()
    }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('blur', blur)
    window.addEventListener('pagehide', blur)
    window.addEventListener('gamepaddisconnected', disconnected)
    window.addEventListener('keydown', keydown)
    return () => {
      window.clearInterval(monitor)
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('blur', blur)
      window.removeEventListener('pagehide', blur)
      window.removeEventListener('gamepaddisconnected', disconnected)
      window.removeEventListener('keydown', keydown)
      window.clearTimeout(retryControl.current)
      const current = operator.current
      operator.current = null
      current?.close()
    }
  }, [])

  useEffect(() => {
    const ticket = /^#field=([a-f0-9]{32})$/.exec(location.hash)?.[1]
    const timer = window.setTimeout(() => {
      if (ticket) history.replaceState(null, '', location.pathname)
      else {
        try { fieldKey.current = sessionStorage.getItem('openfpv-field') ?? '' } catch { /* memory only */ }
      }
      if (ticket || fieldKey.current) {
        setField(true)
        login(true, ticket)
      }
    }, 0)
    return () => window.clearTimeout(timer)
  }, [])

  function login(local = false, ticket?: string) {
    if (operator.current || (!local && !passphrase)) return
    window.clearTimeout(retryControl.current)
    released.current = false
    let retry = local
    let stopping = false
    const socket = websocket('/ws/control')
    operator.current = socket
    setError('')
    setReply(false)
    setAccess('connecting')
    socket.onopen = () => {
      const auth = ticket ? { type: 'field_login', ticket }
        : local ? { type: 'field_resume', key: fieldKey.current } : { type: 'login', passphrase }
      socket.send(JSON.stringify(auth))
      setPassphrase('')
    }
    socket.onmessage = event => {
      const value = JSON.parse(String(event.data)) as Tick | ControlError
      if (value.field_key) {
        fieldKey.current = value.field_key
        try { sessionStorage.setItem('openfpv-field', value.field_key) } catch { /* memory only */ }
      }
      if (value.type === 'error') {
        retry = false
        setError(value.code === 'busy' ? '別の端末が操縦権を持っています。' : local ? '自動接続の期限が切れました。アプリを開き直してください。' : 'パスフレーズが一致しません。')
        return
      }
      if (value.audio_key) setAudioKey(value.audio_key)
      setAccess('operator')
      if (value.state === 'armed' && liveControl.current !== 'armed') setStopNote('')
      if (liveControl.current === 'armed' && value.state !== 'armed') {
        const stale = performance.now() - drawn.current.at >= 500
        setStopNote(note => note || value.stop_reason || (stale ? '解除時に映像が途切れていました' : '基地局で ARM 解除（原因未特定）'))
      }
      liveControl.current = value.state
      setControl(value.state)
      setVideoHold(value.video_hold)
      setReply(value.stop_ack !== null && value.stop_ack < 1500 && value.state !== 'armed')
      const pad = padIndex.current === null ? gamepad() : selectedGamepad(padIndex.current)
      if (document.hidden || !document.hasFocus() || !pad || (value.state !== 'armed' && performance.now() - drawn.current.at >= 500)) {
        armButton.reset()
        pendingArm.current = null
        return
      }
      padIndex.current = pad.index
      const axes = input(pad)
      const eligible = value.state === 'idle' && Math.abs(axes.throttle) <= 0.08 && Math.abs(axes.steer) <= 0.08
      const held = armButton.sample(pad, eligible && armProfile.current !== null
        && socket.bufferedAmount === 0 && !released.current && !stopping)
      const profile = eligible ? (held ? armProfile.current : pendingArm.current) : null
      pendingArm.current = null
      if (value.state === 'idle') stopping = false
      if (stopping) return
      if (socket.bufferedAmount === 0) {
        socket.send(JSON.stringify({ type: 'input', tick: value.tick, frame: drawn.current.id, ...axes,
          arm: profile !== null, profile: profile ?? undefined }))
      } else if (value.state === 'armed' || value.state === 'arming') {
        // Drop stale inputs and disarm without giving up the operator connection.
        stopping = true
        stop('操縦データの送信待ちを検出')
      }
    }
    socket.onerror = () => setError('操縦接続を開けませんでした。')
    socket.onclose = () => {
      if (operator.current !== socket) return
      operator.current = null
      armButton.reset()
      padIndex.current = null
      pendingArm.current = null
      if (liveControl.current === 'armed') setStopNote('操縦接続の切断')
      liveControl.current = 'idle'
      setAudioKey(undefined)
      if (retry && !released.current) {
        setAccess('connecting')
        setError('操縦接続を復旧中です。復旧後は中立に戻して再度 ARM してください。')
        retryControl.current = window.setTimeout(() => login(true), 900)
      } else {
        setWithMic(false)
        setAccess('viewer')
      }
      setControl('idle')
      setVideoHold(false)
      setReply(false)
    }
  }

  const visibleControl = access === 'operator' ? control : status?.control ?? 'idle'
  const videoFresh = imageAge < 500
  const selectedProfile = driveProfile ?? status?.drive_profile
  const profile = status && selectedProfile
    ? { ...selectedProfile, start_pwm: Math.min(selectedProfile.start_pwm, status.max_pwm) }
    : null
  const canArm = access === 'operator' && control === 'idle' && videoFresh && !!padName && neutral && profile !== null
  useLayoutEffect(() => {
    armProfile.current = canArm && status?.connected ? profile : null
    if (!armProfile.current) armButton.reset()
  })
  const archive = status?.archive
  const isRecording = archive ? !!archive.name : recording.phase === 'recording'
  const signal = status?.rssi_age_ms != null && status.rssi_age_ms < 3000 ? status.rssi_dbm : null
  const pwm = status?.pwm_age_ms != null && status.pwm_age_ms < 3000 ? status.pwm : null

  return (
    <main className="station">
      <header className="top">
        <div className="identity"><span aria-hidden="true" className="mark"><i /><i /><i /></span><h1>OpenFPV <span>Rover</span></h1></div>
        <span className={'status ' + (status?.connected ? 'good' : '')}><i />{status?.connected ? 'ローバー接続中' : 'ローバー未接続'}</span>
      </header>

      <div className="workspace">
        <section className="feed" aria-label="FPV 映像">
          <div className="feed-title">
            <h2>FPV 映像</h2>
            <div className="feed-tools">
              <span className={'status ' + (videoFresh ? 'good' : '')}><i />{videoFresh ? 'LIVE' : '待機'}</span>
              {archive ? <StationRecord state={archive} token={audioKey} live={videoFresh}
                rotated={rotated} mirrored={mirrored} mic={withMic} /> : <button
                className={'secondary ' + (recording.phase === 'recording' ? 'recording' : '')}
                disabled={!status || recording.phase === 'finishing' || (recording.phase === 'idle' && (!videoFresh || !recording.supported))}
                onClick={() => {
                  if (recording.phase === 'recording') recording.stop()
                  else if (canvas.current && performance.now() - drawn.current.at < 500) {
                    recording.start(canvas.current, rotated, mirrored, withMic ? audioKey : undefined)
                  }
                }}
              >
                {recording.phase === 'recording' ? '録画停止' : recording.phase === 'finishing' ? '録画を処理中' : '録画開始'}
              </button>}
              <label className="mic-option">
                <input type="checkbox" checked={archive?.name ? archive.mic : withMic} disabled={!audioKey || isRecording || (!archive && !recording.supportsAudio) || recording.phase !== 'idle'}
                  onChange={event => setWithMic(event.target.checked)} />
                車体マイク{!archive && !recording.supportsAudio ? '（非対応）' : !audioKey ? '（操縦者のみ）' : ''}
              </label>
              <button className="secondary" aria-pressed={osd} onClick={toggleOsd}>OSD</button>
              <button className="secondary" aria-expanded={settingsOpen} aria-controls="osd-settings"
                onClick={() => setSettingsOpen(open => !open)}>OSD 設定</button>
              <button className="secondary" aria-pressed={rotated} onClick={toggleRotation}>180° 回転</button>
              <button className="secondary" aria-pressed={mirrored} onClick={toggleMirror}>左右反転</button>
            </div>
          </div>
          {settingsOpen && <OsdSettings {...osdItems} enabled={osd} />}
          <div className={'viewport ' + (videoFresh ? 'live' : '')}>
            <canvas className={(rotated ? 'rotated ' : '') + (mirrored ? 'mirrored' : '')} ref={canvas} width={640} height={480} />
            {osd && <Osd hidden={osdItems.hidden}
              mode={visibleControl !== 'idle' ? visibleControl : !status ? 'unknown' : !status.connected ? 'offline' : 'idle'}
              signal={status?.connected ? signal : null} motors={status?.connected ? pwm : null}
              age={imageAge} recording={isRecording} operator={access === 'operator'}
            />}
            {videoHold && <strong className="video-hold" role="status">HOLD ・ 映像復帰後にスティックを中立へ</strong>}
            {!videoFresh && <div className="waiting"><p>{Number.isFinite(imageAge) ? '映像が途切れました' : 'ローバーからの映像を待っています'}</p></div>}
          </div>
          <div className="feed-footer">
            <span>最終描画 <strong>{Number.isFinite(imageAge) ? Math.round(imageAge) + ' ms 前' : '—'}</strong></span>
            <span>基地局での最終受信 <strong>{status?.frame_age_ms != null ? status.frame_age_ms + ' ms 前' : '—'}</strong></span>
            {archive && <>
              <a href="#recordings">基地局の録画一覧 ↓</a>
              <span role="status">{archive.finishing ? '基地局に保存中…' : archive.name
                ? '基地局で録画中' + (archive.mic ? archive.sound ? '・車体マイク録音中' : '・音声未受信' : '')
                : archive.notice || '停止時に基地局へ自動保存'}</span>
            </>}
            {recording.download && (
              <a href={recording.download.url} download={recording.download.filename}>録画を保存（WebM）</a>
            )}
            {recording.audioStatus && <span role="status">{recording.audioStatus}</span>}
            {recording.message && <span role="status">{recording.message}</span>}
            {!archive && !recording.supported && <span>このブラウザは録画に対応していません。</span>}
          </div>
        </section>

        <aside className="side">
          <section className="panel">
            <h2>操縦</h2>
            <p className={'mode ' + visibleControl} aria-live="polite"><i />{videoHold ? 'ARM 維持中・出力ゼロ指令' : controlLabel[visibleControl]}</p>
            <div className="actions">
              <button className="arm" disabled={!canArm} onClick={() => { pendingArm.current = profile }}>ARM</button>
              <button className="stop" disabled={access !== 'operator'} onClick={() => stop()}>STOP</button>
            </div>
            {stopNote && control !== 'armed' && <p className="hint" role="status">前回の停止：{stopNote}</p>}
            {reply && <p className="hint" role="status">ローバーから STOP 応答を受信</p>}
            {status && !status.control_available ? (
              <p className="hint">ローバーの接続先を設定すると操縦できます。</p>
            ) : access === 'operator' ? (
              <div className="operator">
                <p className="hint">{!padName ? 'ゲームパッドを接続してボタンを押してください。' : !neutral && control === 'idle' ? 'スティックを中立に戻してください。' : padName}</p>
                <p className="hint">左スティックで前後進・カーブ・旋回</p>
                <div className="arm-binding">
                  <label htmlFor="arm-button">ARM ボタン</label>
                  <select id="arm-button" disabled={control !== 'idle'} value={armButton.button}
                    onChange={event => { pendingArm.current = null; armButton.choose(Number(event.target.value)) }}>
                    <option value={-1}>割り当てなし</option>
                    {armButtons.map((name, index) => <option key={index} value={index}>{name}</option>)}
                  </select>
                  {armButton.button >= 0 && <>
                    <p className="hint">左スティックを中立にして {armButtons[armButton.button]} を0.6秒長押し</p>
                    <progress aria-label="ARM 長押し" max={100} value={armButton.progress} />
                  </>}
                </div>
                {profile && status && (
                  <fieldset className="drive-profile" disabled={control !== 'idle'}>
                    <legend>スロットル設定</legend>
                    <label htmlFor="start-pwm">始動 PWM <strong>{profile.start_pwm} / {status.max_pwm}</strong></label>
                    <input id="start-pwm" type="range" min={0} max={status.max_pwm} value={profile.start_pwm}
                      onChange={event => updateDriveProfile({ ...profile, start_pwm: event.target.valueAsNumber })} />
                    <label htmlFor="throttle-curve">カーブ <strong>{profile.curve.toFixed(1)}</strong></label>
                    <input id="throttle-curve" type="range" min={0.5} max={3} step={0.1} value={profile.curve}
                      onChange={event => updateDriveProfile({ ...profile, curve: event.target.valueAsNumber })} />
                    <p className="hint">1.0 は直線。大きくすると、倒し始めの加速が穏やかになります。</p>
                  </fieldset>
                )}
                <button className="secondary" onClick={() => { released.current = true; stop(); operator.current?.close() }}>操縦権を手放す</button>
              </div>
            ) : field ? (
              <button className="secondary" disabled={access === 'connecting' || !status?.control_available}
                onClick={() => login(true)}>{access === 'connecting' ? '操縦権に接続中…' : '操縦権を取得'}</button>
            ) : (
              <form onSubmit={event => { event.preventDefault(); login() }}>
                <label htmlFor="passphrase">操縦用パスフレーズ</label>
                <input id="passphrase" type="password" value={passphrase} onChange={event => setPassphrase(event.target.value)} maxLength={256} autoComplete="off" required />
                <button className="secondary" disabled={access === 'connecting' || !status?.control_available}>操縦権を取得</button>
              </form>
            )}
            {error && <p className="error" role="alert">{error}</p>}
          </section>
          <section className="panel">
            <h2>テレメトリ</h2>
            <dl>
              <div><dt>電波強度</dt><dd>{signal === null ? '—' : signal + ' dBm'}</dd></div>
              <div><dt>PWM 左 / 右</dt><dd>{pwm ? pwm.join(' / ') : '—'}</dd></div>
            </dl>
          </section>
        </aside>
      </div>
      {archive && <Library token={audioKey} state={archive} idle={visibleControl === 'idle'} />}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<StrictMode><Groundstation /></StrictMode>)
