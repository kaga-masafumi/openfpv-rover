import { StrictMode, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useVideoRecording } from './recording'
import './style.css'
import { Osd, OsdSettings, useOsdItems } from './Osd'

type Control = 'idle' | 'arming' | 'armed' | 'stopping'
type DriveProfile = { start_pwm: number; curve: number }
type Status = {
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
type Tick = { type: 'tick'; tick: number; state: Control; stop_ack: number | null }
type ControlError = { type: 'error'; code: 'unauthorized' | 'busy' }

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
  const pendingArm = useRef<DriveProfile | null>(null)
  const liveControl = useRef<Control>('idle')
  const [status, setStatus] = useState<Status | null>(null)
  const [imageAge, setImageAge] = useState(Infinity)
  const [control, setControl] = useState<Control>('idle')
  const [access, setAccess] = useState<'viewer' | 'connecting' | 'operator'>('viewer')
  const [padName, setPadName] = useState('')
  const [neutral, setNeutral] = useState(false)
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
  const recording = useVideoRecording()
  const recordFrame = recording.draw

  useEffect(() => {
    orientation.current = { rotated, mirrored }
  }, [rotated, mirrored])

  function stop() {
    pendingArm.current = null
    if (operator.current?.readyState === WebSocket.OPEN) {
      operator.current.send(JSON.stringify({ type: 'stop' }))
    }
  }

  function updateDriveProfile(next: DriveProfile) {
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
              recordFrame(target, orientation.current.rotated, orientation.current.mirrored)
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
      if (!pad && liveControl.current !== 'idle' && liveControl.current !== 'stopping') stop()
    }, 100)
    const hidden = () => {
      if (document.hidden) {
        drawn.current = { id: 0, at: -Infinity }
        stop()
      }
    }
    const disconnected = (event: GamepadEvent) => {
      if (event.gamepad.index === padIndex.current) {
        stop()
        padIndex.current = null
      }
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') stop()
    }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('blur', stop)
    window.addEventListener('pagehide', stop)
    window.addEventListener('gamepaddisconnected', disconnected)
    window.addEventListener('keydown', keydown)
    return () => {
      window.clearInterval(monitor)
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('blur', stop)
      window.removeEventListener('pagehide', stop)
      window.removeEventListener('gamepaddisconnected', disconnected)
      window.removeEventListener('keydown', keydown)
      const current = operator.current
      operator.current = null
      current?.close()
    }
  }, [])

  function login() {
    if (operator.current || !passphrase) return
    const socket = websocket('/ws/control')
    operator.current = socket
    setError('')
    setReply(false)
    setAccess('connecting')
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: 'login', passphrase }))
      setPassphrase('')
    }
    socket.onmessage = event => {
      const value = JSON.parse(String(event.data)) as Tick | ControlError
      if (value.type === 'error') {
        setError(value.code === 'busy' ? '別の端末が操縦権を持っています。' : 'パスフレーズが一致しません。')
        return
      }
      setAccess('operator')
      liveControl.current = value.state
      setControl(value.state)
      setReply(value.stop_ack !== null && value.stop_ack < 1500 && value.state !== 'armed')
      const pad = padIndex.current === null ? gamepad() : selectedGamepad(padIndex.current)
      if (document.hidden || !document.hasFocus() || !pad || performance.now() - drawn.current.at >= 500) {
        pendingArm.current = null
        return
      }
      padIndex.current = pad.index
      const axes = input(pad)
      const profile = value.state === 'idle' && Math.abs(axes.throttle) <= 0.08 && Math.abs(axes.steer) <= 0.08
        ? pendingArm.current : null
      pendingArm.current = null
      if (socket.bufferedAmount === 0) {
        socket.send(JSON.stringify({ type: 'input', tick: value.tick, frame: drawn.current.id, ...axes,
          arm: profile !== null, profile: profile ?? undefined }))
      } else if (value.state === 'armed' || value.state === 'arming') {
        socket.close()
      }
    }
    socket.onerror = () => setError('操縦接続を開けませんでした。')
    socket.onclose = () => {
      if (operator.current !== socket) return
      operator.current = null
      padIndex.current = null
      pendingArm.current = null
      liveControl.current = 'idle'
      setAccess('viewer')
      setControl('idle')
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
              <button
                className={'secondary ' + (recording.phase === 'recording' ? 'recording' : '')}
                disabled={recording.phase === 'finishing' || (recording.phase === 'idle' && (!videoFresh || !recording.supported))}
                onClick={() => {
                  if (recording.phase === 'recording') recording.stop()
                  else if (canvas.current && performance.now() - drawn.current.at < 500) {
                    recording.start(canvas.current, rotated, mirrored)
                  }
                }}
              >
                {recording.phase === 'recording' ? '録画停止' : recording.phase === 'finishing' ? '録画を処理中' : '録画開始'}
              </button>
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
              age={imageAge} recording={recording.phase === 'recording'} operator={access === 'operator'}
            />}
            {!videoFresh && <div className="waiting"><p>{Number.isFinite(imageAge) ? '映像が途切れました' : 'ローバーからの映像を待っています'}</p></div>}
          </div>
          <div className="feed-footer">
            <span>最終描画 <strong>{Number.isFinite(imageAge) ? Math.round(imageAge) + ' ms 前' : '—'}</strong></span>
            <span>基地局での最終受信 <strong>{status?.frame_age_ms != null ? status.frame_age_ms + ' ms 前' : '—'}</strong></span>
            {recording.download && (
              <a href={recording.download.url} download={recording.download.filename}>録画を保存（WebM）</a>
            )}
            {recording.message && <span role="status">{recording.message}</span>}
            {!recording.supported && <span>このブラウザは録画に対応していません。</span>}
          </div>
        </section>

        <aside className="side">
          <section className="panel">
            <h2>操縦</h2>
            <p className={'mode ' + visibleControl} aria-live="polite"><i />{controlLabel[visibleControl]}</p>
            <div className="actions">
              <button className="arm" disabled={!canArm} onClick={() => { pendingArm.current = profile }}>ARM</button>
              <button className="stop" disabled={access !== 'operator'} onClick={stop}>STOP</button>
            </div>
            {reply && <p className="hint" role="status">ローバーから STOP 応答を受信</p>}
            {status && !status.control_available ? (
              <p className="hint">ローバーの接続先を設定すると操縦できます。</p>
            ) : access === 'operator' ? (
              <div className="operator">
                <p className="hint">{!padName ? 'ゲームパッドを接続してボタンを押してください。' : !neutral && control === 'idle' ? 'スティックを中立に戻してください。' : padName}</p>
                <p className="hint">左スティックで前後進・カーブ・旋回</p>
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
                <button className="secondary" onClick={() => { stop(); operator.current?.close() }}>操縦権を手放す</button>
              </div>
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
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<StrictMode><Groundstation /></StrictMode>)
