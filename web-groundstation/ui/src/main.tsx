import { CompassPanel, type CompassState } from './Compass'
import type { ReturnState } from './Rth'
import { Navigation } from './Navigation'
import { Observer } from './Observer'
import { Watch } from './Watch'
import { useLanguage, LanguagePicker, LanguageProvider } from './i18n'
import { StrictMode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useVideoRecording } from './recording'
import { armButtons, useArmButton } from './armButton'
import { Library, StationRecord, type ArchiveStatus } from './Archive'
import { Curve, FailsafePanel, type ConfigReply, type Failsafe } from './Settings'
import './style.css'
import { Osd, OsdSettings, useOsdItems } from './Osd'
import { AutonomyDemo } from './AutonomyDemo'

type Control = 'idle' | 'arming' | 'armed' | 'hold' | 'ready' | 'reconnecting' | 'stopping'
type DriveProfile = { start_pwm: number; curve: number }
type Status = {
  failsafe: Failsafe
  archive?: ArchiveStatus | null
  observer_available?: boolean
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
type Tick = { compass?: CompassState; rth?: ReturnState; stop_reason: string | null; video_remaining_ms: number | null; field_key?: string; audio_key?: string; type: 'tick'; tick: number; state: Control; authority: 'manual' | 'ai' | 'stopping'; session: string; generation: number; stop_ack: number | null }
type ControlError = { field_key?: string; type: 'error'; code: 'unauthorized' | 'busy' }
type HandoffReply = { type: 'handoff'; result: 'delegated' | 'rejected'; authority: 'manual' | 'ai' | 'stopping'; session: string; generation: number }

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

const active = (state: Control) => state !== 'idle' && state !== 'stopping'
const controlLabel: Record<Control, string> = {
  hold: 'HOLD・出力ゼロ指令', ready: 'READY・スティック操作待ち', reconnecting: '車体に再接続中',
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
  const { t, decimal } = useLanguage()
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
  const [remaining, setRemaining] = useState<number | null>(null)
  const [control, setControl] = useState<Control>('idle')
  const [authority, setAuthority] = useState<'manual' | 'ai' | 'stopping'>('manual')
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
  const [watchOpen, setWatchOpen] = useState(false)
  const [page, setPage] = useState<'操縦' | '録画' | 'Observer' | '設定' | '自律デモ'>('操縦')
  const piloting = useRef(true)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [axes, setAxes] = useState<ReturnType<typeof input> | null>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [localMs, setLocalMs] = useState(0)
  const [osd, toggleOsd] = useVideoSetting('openfpv-osd', true)
  const orientation = useRef({ rotated, mirrored })
  const [observerNav, setObserverNav] = useState<HTMLDivElement | null>(null)
  const [audioKey, setAudioKey] = useState<string>()
  const [compass,setCompass] = useState<CompassState>()
  const calibrating = !!compass && compass.phase !== "idle"
  const [rth, setRth] = useState<ReturnState>()
  const rthHeld = useRef(false)
  const [showGps,setShowGps] = useState(false)
  const [gpsLog,setGpsLog] = useState(false)
  const [withMic, setWithMic] = useState(false)
  const recording = useVideoRecording(orientation, audioKey)
  const recordFrame = recording.draw
  useEffect(() => {
    const change = () => setFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', change)
    return () => document.removeEventListener('fullscreenchange', change)
  }, [])
  useEffect(() => {
    if (recording.phase !== 'recording') { setLocalMs(0); return }
    const start = performance.now()
    const timer = window.setInterval(() => setLocalMs(performance.now() - start), 500)
    return () => window.clearInterval(timer)
  }, [])

  function save(next: Failsafe) {
    const socket = operator.current
    if (saving || active(liveControl.current) || socket?.readyState !== WebSocket.OPEN) return
    setSaving(true)
    setMessage('')
    socket.send(JSON.stringify({type: 'configure', failsafe: next}))
  }


  useEffect(() => {
    orientation.current = { rotated, mirrored }
  }, [rotated, mirrored])

  function stop(reason = '手動 STOP') {
    rthHeld.current = false
    if (active(liveControl.current)) setStopNote(reason)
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
      if (!piloting.current) setAxes(pad ? input(pad) : null)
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
    let padId: string | null = null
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
      const value = JSON.parse(String(event.data)) as Tick | ControlError | ConfigReply | HandoffReply
      if (value.type === 'configured') {
        setSaving(false)
        setMessage({ saved: '基地局に保存しました。次のARMから適用します。', busy: 'STOP後に保存してください。', invalid: '設定値が範囲外です。', write_error: '保存できません。基地局の保存先を確認してください。' }[value.result])
        setStatus(previous => previous && ({ ...previous, failsafe: value.failsafe }))
        return
      }
      if (value.type === 'handoff') {
        setAuthority(value.authority)
        if (value.result === 'rejected') setError('AIへの権限移譲を拒否しました。操縦状態と映像を確認してください。')
        return
      }
      if (value.field_key) {
        fieldKey.current = value.field_key
        try { sessionStorage.setItem('openfpv-field', value.field_key) } catch { /* memory only */ }
      }
      if (value.type === 'error') {
        retry = false
        setError(value.code === 'busy' ? '別の端末が操縦権を持っています。' : local ? '自動接続の期限が切れました。アプリを開き直してください。' : 'パスフレーズが一致しません。')
        return
      }
      if(value.compass) setCompass(value.compass)
      const snapshot = value.rth
      if (snapshot) setRth(prev => ({...snapshot, path: snapshot.path ? [...(prev?.path ?? []).slice(0,snapshot.offset ?? 0), ...snapshot.path] : prev?.path}))
      if (value.audio_key) setAudioKey(value.audio_key)
      setAccess('operator')
      if (value.state === 'armed' && liveControl.current !== 'armed') setStopNote('')
      if (active(liveControl.current) && !active(value.state)) {
        const stale = performance.now() - drawn.current.at >= 500
        setStopNote(note => note || value.stop_reason || (stale ? '解除時に映像が途切れていました' : '基地局で ARM 解除（原因未特定）'))
      }
      liveControl.current = value.state
      setControl(value.state)
      setAuthority(value.authority ?? 'manual')
      setRemaining(value.video_remaining_ms ?? null)
      setReply(value.stop_ack !== null && value.stop_ack < 1500 && !active(value.state))
      const pad = padIndex.current === null ? gamepad() : selectedGamepad(padIndex.current)
      if (value.state === 'idle') stopping = false
      if (!piloting.current || document.hidden || !document.hasFocus() || !pad || (active(value.state) && pad.id !== padId)) {
        if (active(value.state) && !stopping) {
          stopping = true
          stop('画面またはゲームパッドの接続が変わりました')
        }
        armButton.reset()
        pendingArm.current = null
        return
      }
      padIndex.current = pad.index
      padId = pad.id
      if (value.authority === 'stopping') {
        armButton.reset()
        pendingArm.current = null
        return
      }
      if (armButton.stopPressed(pad, active(value.state))) {
        stopping = true
        stop('ゲームパッドで解除')
        return
      }
      if (value.authority === 'ai') {
        const axes = input(pad)
        if (Math.abs(axes.throttle) > 0.08 || Math.abs(axes.steer) > 0.08 || rthHeld.current) {
          stopping = true
          stop('手動介入')
        } else if (!stopping && socket.bufferedAmount === 0) {
          socket.send(JSON.stringify({type: 'input', tick: value.tick, frame: drawn.current.id, ...axes, arm: false}))
        } else if (!stopping) {
          stopping = true
          stop('操縦データの送信待ちを検出')
        }
        armButton.reset()
        pendingArm.current = null
        return
      }
      if (!active(value.state) && performance.now() - drawn.current.at >= 500) {
        armButton.reset()
        pendingArm.current = null
        return
      }
      const axes = input(pad)
      const eligible = value.state === 'idle' && Math.abs(axes.throttle) <= 0.08 && Math.abs(axes.steer) <= 0.08
      const held = armButton.sample(pad, eligible && armProfile.current !== null
        && socket.bufferedAmount === 0 && !released.current && !stopping)
      const profile = eligible ? (held ? armProfile.current : pendingArm.current) : null
      pendingArm.current = null
      if (stopping) return
      if (socket.bufferedAmount === 0) {
        socket.send(JSON.stringify({ type: 'input', rth_hold: rthHeld.current, tick: value.tick, frame: drawn.current.id, ...axes,
          arm: profile !== null, profile: profile ?? undefined }))
      } else if (active(value.state)) {
        // Drop stale inputs and disarm without giving up the operator connection.
        stopping = true
        stop('操縦データの送信待ちを検出')
      }
    }
    socket.onerror = () => setError('操縦接続を開けませんでした。')
    socket.onclose = () => {
      if (operator.current !== socket) return
      operator.current = null
      setSaving(false)
      setMessage('')
      armButton.reset()
      padIndex.current = null
      pendingArm.current = null
      if (active(liveControl.current)) setStopNote('操縦接続の切断')
      liveControl.current = 'idle'
      setAudioKey(undefined)
      rthHeld.current = false
      setCompass(undefined)
      setRth(undefined)
      setGpsLog(false)
      setShowGps(false)
      if (retry && !released.current) {
        setAccess('connecting')
        setError('操縦接続を復旧中です。復旧後は中立に戻して再度 ARM してください。')
        retryControl.current = window.setTimeout(() => login(true), 900)
      } else {
        setWithMic(false)
        setAccess('viewer')
      }
      setControl('idle')
      setAuthority('manual')
      setRemaining(null)
      setReply(false)
    }
  }

  const visibleControl = access === 'operator' ? control : status?.control ?? 'idle'
  const videoFresh = imageAge < 500
  const selectedProfile = driveProfile ?? status?.drive_profile
  const profile = status && selectedProfile
    ? { ...selectedProfile, start_pwm: Math.min(selectedProfile.start_pwm, status.max_pwm) }
    : null
  const canArm = !calibrating && rth?.mode !== 'preview' && rth?.mode !== 'capture' && page === '操縦' && access === 'operator' && control === 'idle' && videoFresh && !!padName && neutral && profile !== null
  const canDelegateAi = !calibrating && rth?.mode !== 'preview' && rth?.mode !== 'capture' && rth?.mode !== 'live'
    && page === '操縦' && access === 'operator' && control === 'armed' && authority === 'manual'
    && videoFresh && neutral && operator.current?.readyState === WebSocket.OPEN
  useLayoutEffect(() => {
    armProfile.current = canArm && status?.connected ? profile : null
    if (!armProfile.current) armButton.reset()
  })
  const archive = status?.archive
  const isRecording = archive ? !!archive.name : recording.phase === 'recording'
  const signal = status?.rssi_age_ms != null && status.rssi_age_ms < 3000 ? status.rssi_dbm : null
  const pwm = status?.pwm_age_ms != null && status.pwm_age_ms < 3000 ? status.pwm : null

  const idle = visibleControl === 'idle'
  const stopping = authority === 'stopping' || visibleControl === 'stopping'
  const locked = access === 'operator' && !idle && !stopping
  const duration = Math.floor((archive?.elapsed_ms ?? localMs) / 1000)
  const clock = [Math.floor(duration / 3600), Math.floor(duration / 60) % 60, duration % 60]
    .map(n => String(n).padStart(2, '0')).join(':')
  const buttonName = (name: string) => t(name).replace('十字キー', t('十字キー'))
  const notice = stopNote && !active(control) ? t('前回の停止：') + t(stopNote) : ''
  return (
    <main className={'station ' + (page === '操縦' ? 'pilot' : 'subpage')}>
      <header className="top">
        <div className="identity"><span aria-hidden="true" className="mark"><i /><i /><i /></span><h1>OpenFPV <span>Rover</span></h1></div>
        <nav aria-label={t('基地局')}>
          {(['操縦', '録画', 'Observer', '自律デモ', '設定'] as const).filter(name => name !== 'Observer' || status?.observer_available || page === 'Observer').map(name =>
            <button key={name} aria-current={page === name ? 'page' : undefined}
              disabled={saving || calibrating || (locked && name !== '操縦')}
              title={locked && name !== '操縦' ? t('STOP後に移動できます') : undefined}
              onClick={() => {
                if (page === name || (liveControl.current !== 'idle' && liveControl.current !== 'stopping' && name !== '操縦')) return
                piloting.current = name === '操縦'
                armButton.reset()
                pendingArm.current = null
                setMessage('')
                setWatchOpen(false)
                setPage(name)
                window.scrollTo(0, 0)
              }}>{t(name)}</button>)}
        </nav>
        <div className="links">
          {isRecording && <span className="timer">● REC {clock}</span>}
          {stopping && <span className="stop-pending" role="status">{t('STOP応答待ち・再ARM無効')}</span>}
          {stopping && access === 'operator' && <button className="stop stop-retry"
            disabled={operator.current?.readyState !== WebSocket.OPEN} onClick={() => stop('STOP再送')}>{t('STOP再送')}</button>}
          <span className={'status ' + (status?.connected ? 'good' : '')}><i />{status?.connected ? t('ローバー接続中') : t('ローバー未接続')}</span>
        </div>
      </header>
      <div className="console" hidden={page === '設定' || page === 'Observer' || page === '自律デモ'}>
        <section className="feed" aria-label={t('FPV 映像')}>
          <div className={'viewport ' + (videoFresh ? 'live' : '')}>
            <canvas className={(rotated ? 'rotated ' : '') + (mirrored ? 'mirrored' : '')} ref={canvas} width={640} height={480} />
            {rth?.mode === 'live' && <strong className="rth-banner">RTH · {rth.distance?.toFixed(1)} m</strong>}
            {osd && <Osd hidden={osdItems.hidden}
              mode={visibleControl !== 'idle' ? visibleControl : !status ? 'unknown' : !status.connected ? 'offline' : 'idle'}
              signal={status?.connected ? signal : null} motors={status?.connected ? pwm : null}
              age={imageAge} recording={isRecording} operator={access === 'operator'}
            />}
            {visibleControl === 'armed' && remaining !== null && <strong className="video-hold" role="status">{t('VIDEO LOST ・ 操作有効 ・ 停止まで {n} 秒', decimal(remaining / 1000))}</strong>}
            {visibleControl === 'hold' && <strong className="video-hold">{t('HOLD ・ 映像と車体応答を確認中')}</strong>}
            {visibleControl === 'reconnecting' && <strong className="video-hold">{t('RECONNECTING ・ 再接続待ち')}</strong>}
            {visibleControl === 'ready' && <strong className="video-hold">{t('READY ・ スティックを新たに倒すと発進')}</strong>}
            {!videoFresh && <div className="waiting"><p>{Number.isFinite(imageAge) ? t('映像が途切れました') : t('ローバーからの映像を待っています')}</p></div>}
          </div>
          {audioKey && <Navigation key={audioKey} token={audioKey} observerTarget={page === 'Observer' ? observerNav : null} visible={showGps && page==='操縦'} idle={idle} onLog={setGpsLog}
            rth={{state:rth, compass, idle, armed:visibleControl === 'armed', held:rthHeld, request: type => {
              if (type === 'stop') stop()
              else if (operator.current?.readyState === WebSocket.OPEN && operator.current.bufferedAmount === 0)
                operator.current.send(JSON.stringify({type}))
            }}}/>}
        </section>
        <section className="dock">
          <div className="instruments">
            <span className={'status ' + (videoFresh ? 'good' : '')}><i />{videoFresh ? 'LIVE' : t('待機')}</span>
            {page === '操縦' && <>
              <span className={'mode ' + visibleControl} aria-live="polite"><i />{t(controlLabel[visibleControl])}</span>
              <span title={padName} className="pad">{!padName ? t('パッド未接続') : !neutral && idle ? t('スティックを中立へ') : t('パッド接続済み')}</span>
              {armButton.progress > 0 && <progress aria-label={t('ARM 長押し')} max={100} value={armButton.progress} />}
            </>}
          </div>
          <div className="feed-tools">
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
                {recording.phase === 'recording' ? t('録画停止') : recording.phase === 'finishing' ? t('録画を処理中') : t('録画開始')}
              </button>}
            {page === '操縦' && <>
              <button className="gps-toggle" aria-label="GPS"
                disabled={rth?.mode === 'live' || rth?.mode === 'preview' || rth?.mode === 'capture'}
                aria-pressed={!!audioKey && showGps}
                onClick={() => setShowGps(v => !v)}>
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3" />
                  <path d="M12 0v4m0 16v4M0 12h4m16 0h4" />
                </svg>
                GPS{gpsLog?' ●':''}
              </button>
              <button className="secondary expand" title={fullscreen ? t('全画面を終了') : t('全画面')} aria-label={fullscreen ? t('全画面を終了') : t('全画面')}
                onClick={() => {
                  const request = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()
                  request.catch(() => setError('全画面表示を切り替えられませんでした。'))
                }}>
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d={fullscreen ? 'M9 3v6H3m12-6v6h6M9 21v-6H3m12 6v-6h6' : 'M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6'}/>
                </svg>
              </button>
              <button className="arm" disabled={!canArm} onClick={() => { pendingArm.current = profile }}>ARM</button>
              <button className="stop" disabled={access !== 'operator'} onClick={() => stop()}>STOP</button>
            </>}
          </div>
          {page === '録画' && <>
            <h2>{t('録画情報')}</h2>
              <label className="mic-option">
                <input type="checkbox" checked={archive?.name ? archive.mic : withMic} disabled={!audioKey || isRecording || (!archive && !recording.supportsAudio) || recording.phase !== 'idle'}
                  onChange={event => setWithMic(event.target.checked)} />
                {t('車体マイク')}{!archive && !recording.supportsAudio ? t('（非対応）') : !audioKey ? t('（操縦者のみ）') : ''}
              </label>
            <dl>
              <div><dt>{t('録画時間')}</dt><dd>{clock}</dd></div>
              <div><dt>{t('保存先')}</dt><dd>{archive ? t('基地局') : t('ブラウザ')}</dd></div>
              {archive && <div><dt>{t('空き容量')}</dt><dd>{archive.free_bytes == null ? '—' : decimal(archive.free_bytes / 2 ** 30) + ' GiB'}</dd></div>}
            </dl>
            <div className="hint">
            {archive && <>
              <span role="status">{archive.finishing ? t('基地局に保存中…') : archive.name
                ? t('基地局で録画中') + (archive.mic ? archive.sound ? t('・車体マイク録音中') : t('・音声未受信') : '')
                : t(archive.notice) || t('停止時に基地局へ自動保存')}</span>
            </>}
            {recording.download && (
              <a href={recording.download.url} download={recording.download.filename}>{t('録画を保存（WebM）')}</a>
            )}
            {recording.audioStatus && <span role="status">{t(recording.audioStatus)}</span>}
            {recording.message && <span role="status">{t(recording.message)}</span>}
            {!archive && !recording.supported && <span>{t('このブラウザは録画に対応していません。')}</span>}
            </div>
            {!audioKey && archive && <p className="hint">{t('録画の開始には操縦画面で操縦権を取得してください。')}</p>}
          </>}
        </section>
        {page === '操縦' && <div className="access">
          {status && !status.control_available ? <p className="hint">{t('ローバーの接続先を設定してください。')}</p> : access === 'operator' ? <>
            {notice && <span role="status">{notice}</span>}
            {authority === 'ai' && <span role="status">{t('AI停止専用の委譲中')}</span>}
            {control === 'armed' && authority === 'manual' && <button className="secondary handoff" disabled={!canDelegateAi}
              onClick={() => operator.current?.send(JSON.stringify({type: 'delegate_ai', confirmed: true, lease_ms: 1000}))}>
              {t('AIへ1秒だけSTOP専用で委譲')}
            </button>}
            {reply && <span role="status">{t('ローバーから STOP 応答を受信')}</span>}
            {archive?.notice && !archive.name && <span role="status">{t(archive.notice)}</span>}
            {recording.download && <span>{t('録画画面で動画を保存してください')}</span>}
          </>
            : field ? (
              <button className="secondary" disabled={access === 'connecting' || !status?.control_available}
                onClick={() => login(true)}>{access === 'connecting' ? t('操縦権に接続中…') : t('操縦権を取得')}</button>
            ) : (
              <form onSubmit={event => { event.preventDefault(); login() }}>
                <label htmlFor="passphrase">{t('操縦用パスフレーズ')}</label>
                <input id="passphrase" type="password" value={passphrase} onChange={event => setPassphrase(event.target.value)} maxLength={256} autoComplete="off" required />
                <button className="secondary" disabled={access === 'connecting' || !status?.control_available}>{t('操縦権を取得')}</button>
              </form>
            )}
          {showGps && !audioKey && <span role="status">{t('GPSを表示するには操縦権を取得してください。')}</span>}
          {error && <p className="error" role="alert">{t(error)}</p>}
        </div>}
      </div>
      {archive && <div hidden={page !== '録画'}><Library token={audioKey} state={archive} idle={idle && page === '録画'} /></div>}
      {page === 'Observer' && <>
        <div className="observer-mode" role="group" aria-label="Observer">
          <button className="secondary" type="button" aria-pressed={!watchOpen} onClick={() => setWatchOpen(false)}>{t('一問一答')}</button>
          <button className="secondary" type="button" aria-pressed={watchOpen} onClick={() => setWatchOpen(true)}>{t('監視')}</button>
        </div>
        {watchOpen
          ? <Watch token={audioKey} navRef={setObserverNav} rotated={rotated} mirrored={mirrored}
              ready={idle && videoFresh && status?.observer_available === true && status.connected} />
          : <Observer key={audioKey} token={audioKey} navRef={setObserverNav}
              idle={idle && status?.observer_available === true} rotated={rotated} mirrored={mirrored} />}
      </>}
      {page === '自律デモ' && <AutonomyDemo />}
      {page === '設定' && <div className="settings-grid">
        <LanguagePicker />
        {compass && <CompassPanel key={JSON.stringify([compass.phase,compass.profile])}
          data={compass} editable={access==='operator' && idle && !saving && rth?.mode!=='capture' && rth?.mode!=='preview'}
          send={request=>{
            const socket=operator.current
            if (socket?.readyState===WebSocket.OPEN) socket.send(JSON.stringify({type:'compass',request}))
          }}/>}
        {status?.failsafe ? <FailsafePanel key={JSON.stringify(status.failsafe, Object.keys(status.failsafe).sort())} current={status.failsafe}
          editable={access === 'operator' && !active(control)} save={save} message={message} saving={saving} clear={() => setMessage('')} />
          : <section className="panel"><h2>{t('フェイルセーフ')}</h2><p>{t('設定を取得できません。')}</p></section>}
        <section className="panel">
          <h2>{t('操縦')} <small>{t('この端末')}</small></h2>
          <p className="hint">{padName || t('ゲームパッドを接続してボタンを押してください。')}</p>
                <div className="arm-binding">
                  <label htmlFor="arm-button">{t('ARM ボタン')}</label>
                  <select id="arm-button" disabled={active(control)} value={armButton.button}
                    onChange={event => { pendingArm.current = null; armButton.choose(Number(event.target.value)) }}>
                    <option value={-1}>{t('割り当てなし')}</option>
                    {armButtons.map((name, index) => <option key={index} value={index}>{buttonName(name)}</option>)}
                  </select>
                  {armButton.button >= 0 && <>
                    <p className="hint">{t('左スティックを中立にして {n} を0.6秒長押し。離して再度押すと解除', buttonName(armButtons[armButton.button] ?? ''))}</p>

                  </>}
                </div>
                {profile && status && (
                  <fieldset className="drive-profile" disabled={active(control)}>
                    <legend>{t('スロットル設定')}</legend>
                    <label htmlFor="start-pwm">{t('始動 PWM')} <strong>{profile.start_pwm} / {status.max_pwm}</strong></label>
                    <input id="start-pwm" type="range" min={0} max={status.max_pwm} value={profile.start_pwm}
                      onChange={event => updateDriveProfile({ ...profile, start_pwm: event.target.valueAsNumber })} />
                    <label htmlFor="throttle-curve">{t('カーブ')} <strong>{decimal(profile.curve)}</strong></label>
                    <input id="throttle-curve" type="range" min={0.5} max={3} step={0.1} value={profile.curve}
                      onChange={event => updateDriveProfile({ ...profile, curve: event.target.valueAsNumber })} />
                    <Curve start={profile.start_pwm} curve={profile.curve} limit={status.max_pwm} axes={axes} />
                    <p className="hint">{t('1.0 は直線。大きくすると、倒し始めの加速が穏やかになります。')}</p>
                  </fieldset>
                )}
        </section>
        <div className="stack">
          <section className="panel">
            <h2>{t('映像・OSD')} <small>{t('この端末')}</small></h2>
            <div className="feed-tools">
              <button className="secondary" aria-pressed={osd} onClick={toggleOsd}>OSD</button>
              <button className="secondary" aria-pressed={rotated} onClick={toggleRotation}>{t('180° 回転')}</button>
              <button className="secondary" aria-pressed={mirrored} onClick={toggleMirror}>{t('左右反転')}</button>
            </div>
            <OsdSettings {...osdItems} enabled={osd} />
          </section>
          <section className="panel">
            <h2>{t('接続情報')}</h2>
            <dl>
              <div><dt>{t('電波強度')}</dt><dd>{signal === null ? '—' : signal + ' dBm'}</dd></div>
              <div><dt>{t('PWM 左 / 右')}</dt><dd>{pwm ? pwm.join(' / ') : '—'}</dd></div>
              <div><dt>{t('最終受信')}</dt><dd>{status?.frame_age_ms != null ? t('{n} ms 前', String(status.frame_age_ms)) : '—'}</dd></div>
            </dl>
            {access === 'operator' &&
                <button className="secondary" onClick={() => { released.current = true; stop(); operator.current?.close() }}>{t('操縦権を手放す')}</button>
            }
          </section>
        </div>
      </div>}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<StrictMode><LanguageProvider><Groundstation /></LanguageProvider></StrictMode>)
