// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, useState } from 'react'
import {
  colors,
  cosine,
  downloadRegion,
  project,
  regionStore,
  unproject,
  world,
  wrap,
  type Position,
  type Region,
} from './fieldMap'
import type { ReturnState } from './Rth'
import { useLanguage } from './i18n'

type Raster = { url: string; north: number; west: number; south: number; east: number }
type Props = {
  rth?: ReturnState
  points: (Position & { gap: boolean })[]
  fix?: Position
  accuracy?: number | null
  course?: number | null
  heading?: number | null
  map: Raster | null
  idle: boolean
  observations?: (Position & {id: string; label: string})[]
  localOnly?: boolean
}

function Tiles({ cx, cy, w, h, zoom }: { cx: number; cy: number; w: number; h: number; zoom: number }) {
  const z = Math.min(zoom, 19),
    n = 2 ** z,
    size = 256 * 2 ** (zoom - z)
  const left = (cx / world + 0.5) * n - w / size / 2,
    top = (cy / world + 0.5) * n - h / size / 2
  const tiles = []
  for (let y = Math.max(0, Math.floor(top)); y < Math.min(n, top + h / size); y++)
    for (let x = Math.floor(left); x < left + w / size; x++) {
      const url = 'https://tile.openstreetmap.org/' + z + '/' + (((x % n) + n) % n) + '/' + y + '.png'
      tiles.push(
        <image
          key={url}
          href={url}
          x={(x - left) * size}
          y={(y - top) * size}
          width={size + 0.35}
          height={size + 0.35}
        />,
      )
    }
  return <g className="osm-tiles">{tiles}</g>
}

export function FieldMap({ rth, points, fix, accuracy, course, heading, map, idle, observations = [], localOnly = false }: Props) {
  const { t } = useLanguage()
  const svg = useRef<SVGSVGElement>(null)
  const [size, resize] = useState<[number, number]>([320, 200])
  const [w, h] = size
  const [zoom, setZoom] = useState(19)
  const [pan, setPan] = useState<Position>()
  const [expanded, expand] = useState(false)
  const [region, setRegion] = useState<Region | null>(null)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const [online, setOnline] = useState(false)
  const [tilesFailed, failTiles] = useState(false)
  const abort = useRef<AbortController | null>(null)
  const drag = useRef<{ id: number; left: number; top: number } | null>(null)
  useEffect(() => {
    const view = svg.current!
    const observer = new ResizeObserver(() => resize([view.clientWidth, view.clientHeight]))
    observer.observe(view)
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      changeZoom(-Math.sign(e.deltaY))
    }
    view.addEventListener('wheel', wheel, { passive: false })
    let active = true
    regionStore()
      .then((r) => {
        if (active) setRegion(r)
      })
      .catch(() => {
        if (active) setError(true)
      })
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
      abort.current?.abort()
      observer.disconnect()
      view.removeEventListener('wheel', wheel)
    }
  }, [])
  useEffect(() => {
    if (!idle) {
      expand(false)
      abort.current?.abort()
    }
  }, [idle])
  useEffect(() => {
    if (map) setOnline(false)
  }, [map])
  function changeZoom(delta: number) {
    setZoom((z) => Math.max(14, Math.min(22, z + delta)))
  }
  // A manual center belongs only to the expanded, disarmed map.
  const expandedNow = expanded && idle
  const manualCenter = expandedNow ? pan : undefined
  useEffect(() => {
    if (!expandedNow) {
      drag.current = null
      setPan(undefined)
    }
  }, [expandedNow])
  const target = manualCenter ?? fix ?? points.at(-1) ?? region?.center
  const { x: cx, y: cy } = project(target ?? { lat: 0, lon: 0 })
  const unit = world / (256 * 2 ** zoom)
  const meters = unit * cosine(Math.min(85, Math.abs(target?.lat ?? 0)))
  const xy = (p: Position) => {
    const { x, y } = project(p)
    return [w / 2 + wrap(x - cx) / unit, h / 2 + (y - cy) / unit] as const
  }
  const [x, y] = fix ? xy(fix) : [0, 0]
  const [rx, ry] = region ? xy(region.center) : [0, 0]
  const half = region ? 500 / cosine(region.center.lat) / unit : 0
  const [x0, y0] = map ? xy({ lat: map.north, lon: map.west }) : [0, 0]
  const [x1, y1] = map ? xy({ lat: map.south, lon: map.east }) : [0, 0]
  const step = 10 ** Math.floor(Math.log10(meters * 85))
  const scale = step / meters
  const tiles = !localOnly && online && !!target && !map && !tilesFailed
  const offline = region && !tiles && !map ? region : null
  async function update(remove = false) {
    setBusy(true)
    setError(false)
    const controller = new AbortController()
    abort.current = controller
    try {
      const parts = input.split(',').map((v) => Number(v.trim() || NaN))
      const p = input.trim() ? { lat: parts[0]!, lon: parts.length === 2 ? parts[1]! : NaN } : target
      if (!remove && !p) throw Error()
      const data = remove ? null : await downloadRegion(p!, controller.signal)
      if (controller.signal.aborted) return
      setRegion(await regionStore(data))
      if (controller.signal.aborted) return
      if (data) {
        setOnline(false)
        setZoom(16)
        setPan(undefined)
        setInput('')
      } else setPan(undefined)
    } catch {
      if (!controller.signal.aborted) setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className={'field-map' + (expandedNow ? ' map-expanded' : '')}>
      <div className="map-tools">
        <button onClick={() => changeZoom(-1)} disabled={zoom <= 14}>
          −
        </button>
        <button onClick={() => changeZoom(1)} disabled={zoom >= 22}>
          ＋
        </button>
        <button aria-pressed={!manualCenter} disabled={!expandedNow} onClick={() => setPan(undefined)}>
          {t('追従')}
        </button>
        {idle && (
          <button aria-pressed={expandedNow} onClick={() => expand(!expanded)}>
            {expandedNow ? t('戻る') : t('地図を拡大')}
          </button>
        )}
      </div>
      <svg
        ref={svg}
        className="track"
        aria-label="GPS"
        onErrorCapture={(e) => {
          if ((e.target as Element).closest('.osm-tiles')) failTiles(true)
        }}
        onPointerDown={(e) => {
          if (!expandedNow || !target || e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { id: e.pointerId, left: cx + e.clientX * unit, top: cy + e.clientY * unit }
        }}
        onLostPointerCapture={() => {
          drag.current = null
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (expandedNow && d && d.id === e.pointerId)
            setPan(unproject(d.left - e.clientX * unit, d.top - e.clientY * unit))
        }}
      >
        <defs>
          <pattern
            id="nav-grid"
            x={w / 2}
            y={h / 2}
            width={scale}
            height={scale}
            patternUnits="userSpaceOnUse"
          >
            <path d={'M0 ' + scale + 'V0H' + scale} stroke="#638a9e" opacity=".34" fill="none" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#nav-grid)" />
        {tiles && <Tiles cx={cx} cy={cy} w={w} h={h} zoom={zoom} />}
        {map && target && (
          <image
            href={map.url}
            x={x0}
            y={y0}
            width={x1 - x0}
            height={y1 - y0}
            preserveAspectRatio="none"
            opacity=".85"
          />
        )}
        {offline && (
          <g className="saved-area">
            <rect
              x={rx - half}
              y={ry - half}
              width={2 * half}
              height={2 * half}
              stroke="#73a8b8"
              strokeDasharray="5 4"
              fill="#122937"
            />
            <clipPath id="map-limits">
              <rect x={rx - half} y={ry - half} width={2 * half} height={2 * half} />
            </clipPath>
            <g clipPath="url(#map-limits)">
              <g transform={'translate(' + rx + ' ' + ry + ') scale(' + 1 / unit + ')'}>
                {offline.layers.map((path, i) => (
                  <path
                    key={i}
                    d={path}
                    fill={i < 3 ? colors[i] : 'none'}
                    stroke={colors[i]}
                    strokeWidth={i === 4 ? 4 : i === 3 ? 2 : 1}
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
              </g>
            </g>
          </g>
        )}
        <path
          stroke="#64efd8"
          strokeWidth="3"
          fill="none"
          strokeLinejoin="round"
          d={points
            .map((p, i) => {
              const [px, py] = xy(p)
              return (!i || p.gap ? 'M' : 'L') + px.toFixed(1) + ' ' + py.toFixed(1)
            })
            .join(' ')}
        />
        {observations.map(marker => {
          const [px, py] = xy(marker)
          return <g key={marker.id} transform={`translate(${px - 11} ${py - 15})`}>
            <circle r="9" fill="#136b60" stroke="#9bffec" />
            <text y="3.5" textAnchor="middle" fontSize="10" fill="white">{marker.label}</text>
          </g>
        })}
        {rth?.home && <g className="rth-route">
          <polyline points={rth.path?.slice(0, rth.index == null ? undefined : rth.index + 1).map(p => xy(p).join(',')).join(' ')}
            fill="none" stroke="#ffd381" strokeWidth="3" strokeDasharray="5 4" />
          <g transform={'translate(' + xy(rth.home).join(' ') + ')'}>
            <circle r={3 / meters} fill="#ffd38122" stroke="#ffd381" />
            <text textAnchor="middle" y="5" stroke="#101d29" strokeWidth="3" paintOrder="stroke" fill="#ffd381">H</text>
          </g>
          {rth.guide && <g transform={'translate(' + xy(rth.guide.target).join(' ') + ')'}>
            <circle r="7" stroke="#ff995e" strokeWidth="3" fill="#101d29" />
            <path d="M-10 0H10M0 -10V10" stroke="white" />
          </g>}
        </g>}
        {fix && (
          <g className="rover-marker" transform={'translate(' + x + ' ' + y + ')'}>
            {accuracy != null && (
              <circle r={accuracy / meters} fill="#40cfff22" stroke="#77cfff" strokeDasharray="4 3" />
            )}
            {course != null && (
              <path
                className="map-course"
                transform={'rotate(' + course + ')'}
                d="M0 -36 L6 -25 H2 V-17 H-2 V-25 H-6 Z"
                fill="#ffd27a"
                stroke="#402f15"
              />
            )}
            <circle r="5" fill="#6bdfcd" stroke="white" strokeWidth="2" />
            {heading != null && (
              <path
                className="map-heading"
                transform={'rotate(' + heading + ')'}
                d="M0 -19 L9 9 L0 5 L-9 9 Z"
                fill="#64efd8"
                stroke="#102730"
                strokeWidth="2"
              />
            )}
          </g>
        )}
        <g fill="white" fontSize="12" stroke="#101d29" paintOrder="stroke" strokeWidth="3">
          <text x={w - 38} y="19">
            ↑ N
          </text>
          <text x="10" y={h - 15}>
            {step} m
          </text>
        </g>
        <path d={'M10 ' + (h - 11) + 'v4h' + scale + 'v-4'} stroke="white" fill="none" strokeWidth="2" />
      </svg>
      {(tiles || offline) && (
        <div className="attribution">
          <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
            © OpenStreetMap contributors
          </a>
        </div>
      )}
      {idle && !map && !localOnly && (
        <details className="map-source">
          <summary>OpenStreetMap · {online ? 'Online' : region ? 'Offline' : t('地図設定')}</summary>
          <p>{t('オンライン表示は閲覧範囲を、保存は指定範囲を外部に送信します。')}</p>
          <label>
            <input
              type="checkbox"
              checked={online}
              onChange={(e) => {
                failTiles(false)
                setOnline(e.target.checked)
              }}
            />{' '}
            Online · tile.openstreetmap.org
          </label>
          <p>Offline · overpass-api.de · 1 km × 1 km</p>
          <input
            aria-label="Latitude, Longitude"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={
              target ? target.lat.toFixed(5) + ', ' + target.lon.toFixed(5) : 'Latitude, Longitude'
            }
          />
          <button disabled={busy || (!input && !target)} onClick={() => update()}>
            {busy ? '…' : region ? t('地図を置換') : t('地図を保存')}
          </button>
          {region && (
            <>
              <button
                onClick={() => {
                  setOnline(false)
                  expand(true)
                  setPan(region.center)
                  setZoom(16)
                  svg.current?.scrollIntoView({ block: 'nearest' })
                }}
              >
                {t('保存範囲')}
              </button>
              <button disabled={busy} onClick={() => update(true)}>
                {t('地図を削除')}
              </button>
              <p>{new Date(region.saved).toLocaleString()}</p>
            </>
          )}
        </details>
      )}
      {(error || (online && tilesFailed)) && <p role="alert">{t('地図を読み込めません')}</p>}
    </div>
  )
}
