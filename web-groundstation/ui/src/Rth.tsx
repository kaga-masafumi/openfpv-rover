// SPDX-License-Identifier: Apache-2.0
import { Preflight, type CompassState } from './Compass'
import { useEffect, type MutableRefObject } from 'react'
import type { Position } from './fieldMap'
import { useLanguage } from './i18n'

export type ReturnState = {
  mode: 'idle' | 'capture' | 'record' | 'preview' | 'live'
  reason: string | null
  preview_error: string | null
  live_error: string | null
  seconds: number | null
  enabled: boolean
  hold_ms: number | null
  home: Position | null
  distance: number | null
  bearing: number | null
  offset?: number
  path?: Position[]
  index: number | null
  guide: { target: Position; error: number; throttle: number; steer: number } | null
}
export type ReturnProps = {
  compass?: CompassState
  state?: ReturnState
  idle: boolean
  armed: boolean
  held: MutableRefObject<boolean>
  request: (action: 'set_home' | 'preview' | 'stop') => void
}

const notices: Record<string, [string, string]> = {
  HOME: ['Set home while stopped', '停止してホームを登録'],
  STILL: ['Keep the rover stationary', '車体を静止させてください'],
  GPS: ['Need 3D fix · ≥8 SV · ≤2.5 m · <500 ms', '3D測位・8衛星以上・精度2.5m以内・更新500ms未満が必要'],
  COMPASS: ['Check compass and interference', 'コンパス・磁気干渉を確認'],
  NEAR: ['Travel at least 8 m from home', 'ホームから8m以上離れてください'],
  GAP: ['Track interrupted · reset home', '経路途絶・ホーム再登録が必要'],
  JUMP: ['Position jump · reset home', '位置が急変・ホーム再登録が必要'],
  FULL: ['Route buffer full', '経路記録の上限です'],
  CAL: ['Check XY calibration and declination', 'XY校正と偏角設定を確認'],
  LOCKED: ['Preview only', '仮想帰還のみ'],
  PREVIEW: ['Disarm and preview first', '解除して仮想帰還を確認'],
  OFF_ROUTE: ['Off route', '経路逸脱'],
  STUCK: ['No progress', '進捗なし'],
  SPEED: ['Speed limit exceeded', '速度超過'],
  DRIFT: ['Drift near home', 'ホーム付近で位置が変動'],
  ARRIVED: ['Arrived · stopped', '到着・停止'],
  CANCEL: ['Cancelled', '中止'],
}
export function Rth({compass, state: s, idle, armed, held, request}: ReturnProps) {
  const {locale} = useLanguage()
  const ja = locale === 'ja'
  useEffect(() => () => { held.current = false }, [held, armed, s?.mode])
  if (!s) return null
  const busy = s.mode === 'preview' || s.mode === 'live' || s.mode === 'capture'
  const reason = busy ? null : s.home ? (armed ? s.live_error : s.preview_error) : s.reason || 'HOME'
  const notice = reason && notices[reason]?.[ja ? 1 : 0]
  const label = {
    idle: 'RTH', capture: 'HOME ' + (s.seconds ?? 0) + '/10 s',
    record: 'RTH · ' + (s.path?.length ?? 0) + ' pts',
    preview: ja ? '仮想帰還 · モーター停止' : 'PREVIEW · Motors off',
    live: ja ? '自動帰還中' : 'RTH ACTIVE',
  }[s.mode]
  return <section className={'rth ' + s.mode}>
    <div className="nav-row">
      <b>{label}</b>
      {s.distance !== null && <span>H {s.distance.toFixed(1)} m · {s.bearing?.toFixed(0) ?? '—'}°</span>}
    </div>
    {s.guide && <div>Δ {s.guide.error.toFixed(0)}° · THR {s.guide.throttle.toFixed(2)} · STR {s.guide.steer.toFixed(2)}</div>}
    <div className="rth-actions">
      {busy ? <button onClick={() => request('stop')}>CANCEL · STOP</button> : <>
        {idle && <button onClick={() => request('set_home')}>SET HOME</button>}
        {idle && <button disabled={!!s.preview_error} onClick={() => request('preview')}>{ja ? '仮想帰還' : 'PREVIEW'}</button>}
        {armed && <button className="rth-hold" disabled={!!s.live_error}
          onContextMenu={e => e.preventDefault()}
          onPointerDown={e => {
            if (!e.isPrimary || e.button !== 0) return
            e.currentTarget.setPointerCapture(e.pointerId)
            held.current = true
          }}
          onPointerMove={e => {
            if (document.elementFromPoint(e.clientX,e.clientY) !== e.currentTarget) held.current = false
          }}
          onPointerUp={() => { held.current = false }}
          onPointerCancel={() => { held.current = false }}
          onLostPointerCapture={() => { held.current = false }}>
          {ja ? '自動帰還 · 長押し' : 'HOLD RTH'} {((2000-(s.hold_ms ?? 0))/1000).toFixed(1)} s
        </button>}
      </>}
      {!s.enabled && <small>{ja ? '実走行無効' : 'Live disabled'}</small>}
    </div>
    {s.mode === 'preview' && s.live_error === 'CAL' && <div>{notices.CAL?.[ja ? 1 : 0]}</div>}
    {notice && <div>{notice}</div>}
    {compass && <Preflight data={compass} home={!!s.home} route={(s.path?.length ?? 0)>1} />}
  </section>
}
