import { createPortal } from 'react-dom'
import { Rth, type ReturnProps } from './Rth'
import { FieldMap } from './FieldMap'
import { useEffect, useState } from 'react'
import { useLanguage } from './i18n'
import './navigation.css'

type Maybe = number | null
type GPS = {
  connected: boolean
  fix_valid: boolean
  fix_type: Maybe
  satellites: Maybe
  lat_deg: Maybe
  lon_deg: Maybe
  msl_m: Maybe
  speed_mps: Maybe
  course_deg: Maybe
  horizontal_accuracy_m: Maybe
  vertical_accuracy_m: Maybe
  utc: string | null
  update_ms: Maybe
}
type Sample = {
  boot: number
  seq: number
  rover_ms: number
  gps: GPS
  rx_ms: Maybe
  pvt_hz: Maybe
  uart: boolean
  rx_bytes: number
  ubx_hz: Maybe
  pvt_count: number
  diag: {
    ms: number
    tow: number
    sv: number
    epoch: string
    type: number
    valid: number
    frames: number
  } | null
  ubx_frames: number
  ubx_errors: number
  pwm: number[]
  mag_raw: number[] | null
  magnetic_deg: Maybe
  mag_status: string
  mag_ms: Maybe
  calibration: string
}
type Snapshot = { sample: Sample | null; age_ms: Maybe; recording: string | null; failed: boolean }
type Point = { lat: number; lon: number; time: number; boot: number; gap: boolean }
type Raster = { url: string; north: number; west: number; south: number; east: number }
const api = '/api/v1/navigation'
const num = (v: Maybe | undefined, digits = 1, unit = '') => (v == null ? '—' : v.toFixed(digits) + unit)

export function Navigation({
  token,
  visible,
  observerTarget,
  idle,
  onLog,
  rth,
}: {
  token: string
  visible: boolean
  observerTarget: HTMLDivElement | null
  idle: boolean
  rth: ReturnProps
  onLog: (value: boolean) => void
}) {
  const { t } = useLanguage()
  const [mapOpen, setMapOpen] = useState(false)
  useEffect(() => { if (!observerTarget) setMapOpen(false) }, [observerTarget])
  const [data, setData] = useState<Snapshot>()
  const [points, setPoints] = useState<Point[]>([])
  const [files, setFiles] = useState<string[]>([])
  const [error, setError] = useState(false)
  const [map, setMap] = useState<Raster | null>(null)
  const [bounds, setBounds] = useState('')
  const [mapError, setMapError] = useState(false)
  const [pending, setPending] = useState(false)
  const headers = { 'x-openfpv-operator': token }
  const recording = data?.recording
  const watching = visible || !!observerTarget
  useEffect(
    () => () => {
      if (map) URL.revokeObjectURL(map.url)
    },
    [map],
  )
  useEffect(() => {
    if (!watching && !recording) return
    const abort = new AbortController()
    let next = 0,
      expiry = 0,
      magExpiry = 0,
      diagExpiry = 0,
      gpsExpiry = 0
    let gap = true
    function clear() {
      gap = true
      setData((prev) => prev && { ...prev, sample: null })
    }
    clear()
    async function poll() {
      const begin = performance.now()
      try {
        const res = await fetch(api, {
          headers,
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(900)]),
        })
        if (!res.ok) throw Error()
        const status: Snapshot = await res.json()
        if (abort.signal.aborted) return
        const s = status.sample
        const age = (status.age_ms ?? 0) + performance.now() - begin
        window.clearTimeout(expiry)
        window.clearTimeout(magExpiry)
        window.clearTimeout(diagExpiry)
        window.clearTimeout(gpsExpiry)
        if (s) {
          const p = s.gps
          const remaining = 1000 - age
          const gpsLife = 1200 - s.rover_ms + (p.update_ms ?? s.rx_ms ?? 0) - age
          const magLife = 250 - s.rover_ms + (s.mag_ms ?? 0) - age
          if (remaining <= 0) status.sample = null
          else {
            expiry = window.setTimeout(clear, remaining)
            function expireField(change: Partial<Sample>, delay: number) {
              if (delay <= 0) {
                Object.assign(s!, change)
                return 0
              }
              return window.setTimeout(
                () =>
                  setData((old) =>
                    old?.sample?.boot === s?.boot && old?.sample?.seq === s?.seq && old?.sample
                      ? { ...old, sample: { ...old.sample, ...change } }
                      : old,
                  ),
                delay,
              )
            }
            if (s.diag) diagExpiry = expireField({ diag: null }, 1200 - s.rover_ms + s.diag.ms - age)
            if (p.connected)
              gpsExpiry = expireField(
                {
                  gps: {
                    ...p,
                    connected: false,
                    fix_valid: false,
                    fix_type: null,
                    satellites: null,
                    lat_deg: null,
                    lon_deg: null,
                    msl_m: null,
                    speed_mps: null,
                    course_deg: null,
                    horizontal_accuracy_m: null,
                    vertical_accuracy_m: null,
                    utc: null,
                    update_ms: null,
                  },
                  pvt_hz: null,
                  ubx_hz: null,
                },
                gpsLife,
              )
            if (s.mag_status === 'ok')
              magExpiry = expireField({ mag_raw: null, magnetic_deg: null, mag_status: 'stale' }, magLife)
          }
          if (
            status.sample &&
            gpsLife > 0 &&
            p.fix_valid &&
            p.lat_deg != null &&
            p.lon_deg != null &&
            p.update_ms != null
          ) {
            const point = { lat: p.lat_deg, lon: p.lon_deg, time: p.update_ms, boot: s.boot, gap }
            setPoints((prev) => {
              const last = prev.at(-1)
              if (last?.boot !== point.boot) return [point]
              if (last.time >= point.time) return prev
              return [...prev.slice(-999), { ...point, gap: point.gap || point.time - last.time > 1200 }]
            })
            gap = false
          } else gap = true
        } else gap = true
        setData(status)
        onLog(!!status.recording)
      } catch {
        if (!abort.signal.aborted) clear()
      }
      if (!abort.signal.aborted) next = window.setTimeout(poll, watching ? 180 : 900)
    }
    void poll()
    return () => {
      abort.abort()
      window.clearTimeout(next)
      window.clearTimeout(expiry)
      window.clearTimeout(magExpiry)
      window.clearTimeout(diagExpiry)
      window.clearTimeout(gpsExpiry)
    }
  }, [token, watching, !!recording, onLog])
  useEffect(() => {
    if (!visible) return
    const c = new AbortController()
    fetch(api + '/logs', { headers, signal: c.signal })
      .then(async (r) => {
        if (r.ok) setFiles(await r.json())
      })
      .catch(() => {})
    return () => c.abort()
  }, [visible, token, recording])
  async function request(file?: string) {
    setPending(true)
    setError(false)
    try {
      const url = file ? api + '/logs/' + encodeURIComponent(file) : api + (recording ? '/stop' : '')
      const res = await fetch(url, { headers, method: file ? 'GET' : 'POST' })
      if (!res.ok) throw Error()
      if (file) {
        const a = document.createElement('a')
        a.href = URL.createObjectURL(await res.blob())
        a.download = file
        a.click()
        setTimeout(() => URL.revokeObjectURL(a.href), 60000)
      }
    } catch {
      setError(true)
    } finally {
      setPending(false)
    }
  }
  function loadMap(file?: File) {
    const [north, west, south, east] = bounds.split(',').map((x) => Number(x.trim() || NaN))
    if (
      !file ||
      !['image/jpeg', 'image/png'].includes(file.type) ||
      file.size > 16000000 ||
      north == null ||
      south == null ||
      west == null ||
      east == null ||
      !(90 >= north && north > south && south >= -90 && 180 >= east && east > west && west >= -180)
    ) {
      setMapError(true)
      return
    }
    setMapError(false)
    setMap({ url: URL.createObjectURL(file), north, west, south, east })
  }
  if (!watching) return null
  const s = data?.sample,
    g = s?.gps
  const fix = !s
    ? t('受信なし')
    : !g?.connected
      ? t('未接続')
      : g.update_ms == null
        ? t('測位更新なし')
        : g.fix_valid
          ? t('測位有効')
          : t('未測位')
  const mapView = (<>
      <FieldMap
        rth={rth.state}
        points={points}
        map={map}
        idle={idle}
        fix={
          g?.fix_valid && g.lat_deg != null && g.lon_deg != null
            ? { lat: g.lat_deg, lon: g.lon_deg }
            : undefined
        }
        accuracy={g?.horizontal_accuracy_m}
        course={g?.course_deg}
        heading={s?.magnetic_deg}
      />
      <div className="nav-coord">
        {num(g?.lat_deg, 7)} , {num(g?.lon_deg, 7)}
      </div>
  </>)
  if (observerTarget) {
    return createPortal(
      <aside className="observer-nav" aria-label="GPS">
        <div className="observer-meta">
          <strong className={g?.fix_valid ? 'valid' : ''}>GPS · {fix}</strong>
          <span>SV {g?.satellites ?? s?.diag?.sv ?? '—'}{recording && ' · LOG ●'}</span>
        </div>
        <div className="observer-meta">
          <span>{t('推定精度')} H {num(g?.fix_valid ? g.horizontal_accuracy_m : null, 1, ' m')}</span>
          <span>{t('磁気方位（水平）')} {num(s?.magnetic_deg, 1, '°')}</span>
        </div>
        <details className="observer-map" onToggle={e => setMapOpen(e.currentTarget.open)}>
          <summary>{t('地図と現在地')}</summary>
          {mapOpen && mapView}
        </details>
        <small>{t('現在の測位情報は画像と一緒に送信されません。')}</small>
      </aside>,
      observerTarget,
    )
  }
  return (
    <aside className="nav-panel">
      <div className="nav-row">
        <b>GPS</b>
        <strong className={g?.fix_valid ? 'valid' : ''}>{fix}</strong>
        <span>
          SV {g?.satellites ?? s?.diag?.sv ?? '—'} · PVT {num(s?.pvt_hz, 1, ' Hz')}
        </span>
      </div>
      <Rth {...rth} />
      {mapView}
      <div className="nav-row">
        <span>{t('対地速度')}</span>
        <strong>{num(g?.speed_mps, 2, ' m/s')}</strong>
      </div>
      <div className="nav-row">
        <span>{t('進行方位')} · COG</span>
        <strong className="course">{num(g?.course_deg, 1, '°')}</strong>
      </div>
      <div className="nav-row">
        <span>{t('磁気方位（水平）')}</span>
        <strong className="valid">
          {num(s?.magnetic_deg, 1, '°')} {s?.calibration}
        </strong>
      </div>
      <div className="nav-row">
        <span>{t('推定精度')} H / V</span>
        <strong>
          {num(g?.horizontal_accuracy_m)} / {num(g?.vertical_accuracy_m)} m
        </strong>
      </div>
      <div className="nav-row">
        <span>MSL</span>
        <strong>{num(g?.msl_m, 1, ' m')}</strong>
      </div>
      <div className="nav-row">
        <span>UTC</span>
        <strong>{g?.utc ?? '—'}</strong>
      </div>
      <div className="nav-row">
        <span>XYZ · {s?.mag_status ?? '—'}</span>
        <strong>{s?.mag_raw?.join(' / ') ?? '—'}</strong>
      </div>
      <div className="nav-row">
        <span>UBX RX · PVT #</span>
        <strong>
          {num(s?.ubx_hz, 1, ' Hz')} · {s?.pvt_count ?? '—'}
        </strong>
      </div>
      <div className="nav-row">
        <span>iTOW (ms)</span>
        <strong>
          {s?.diag?.tow ?? '—'} · {s?.diag?.epoch ?? '—'}
        </strong>
      </div>
      <div className="nav-row">
        <span>RX · UBX · ERR</span>
        <strong>{s ? [s.rx_bytes, s.ubx_frames, s.ubx_errors].join(' · ') : '—'}</strong>
      </div>
      <div className="nav-row">
        <span>PWM L / R</span>
        <strong>{s?.pwm.join(' / ') ?? '—'}</strong>
      </div>
      <div className="nav-row">
        <button disabled={pending || (!s && !recording)} onClick={() => request()}>
          {recording ? t('ログ停止') : t('ログ開始')}
        </button>
        <button disabled={!points.length} onClick={() => setPoints([])}>
          {t('軌跡を消去')}
        </button>
      </div>
      {(data?.failed || error) && <p role="alert">{t('ログエラー')}</p>}
      {idle && (
        <>
          <details>
            <summary>{t('地図画像')}</summary>
            <label>
              {t('北,西,南,東')} (°)
              <input
                value={bounds}
                placeholder="35.01,139,35,139.01"
                onChange={(e) => setBounds(e.target.value)}
              />
            </label>
            <input type="file" accept="image/png,image/jpeg" onChange={(e) => loadMap(e.target.files?.[0])} />
            {mapError && <p role="alert">PNG / JPEG · ≤16 MB · N,W,S,E</p>}
            {map && <button onClick={() => setMap(null)}>× {t('地図画像')}</button>}
          </details>
          <details>
            <summary>JSONL · {files.length}</summary>
            {files.map((f) => (
              <button key={f} title={f} disabled={pending} onClick={() => request(f)}>
                ↓ {new Date(Number(f.slice(4, 17))).toLocaleString()}
              </button>
            ))}
          </details>
        </>
      )}
    </aside>
  )
}
