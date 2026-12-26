import { useLanguage } from './i18n'
import { useState } from 'react'
import './osd.css'

const labels = {
  state: 'ARM 状態', rec: '録画表示', radio: '電波強度',
  sight: 'レティクル', corners: '四隅のガイド', role: '操縦権',
  left: '左 PWM', age: '描画経過時間', right: '右 PWM',
}
type Item = keyof typeof labels
const items = Object.keys(labels) as Item[]
const key = 'openfpv-osd-hidden'

export function useOsdItems() {
  const [hidden, setHidden] = useState<Item[]>(() => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
      return Array.isArray(stored) ? items.filter(item => stored.includes(item)) : []
    } catch {
      return []
    }
  })
  function update(next: Item[]) {
    setHidden(next)
    try {
      localStorage.setItem(key, JSON.stringify(next))
    } catch {
      // Keep the current selection in memory when storage is blocked.
    }
  }
  return { hidden, update }
}

export function OsdSettings({ hidden, update, enabled }: ReturnType<typeof useOsdItems> & { enabled: boolean }) {
  const { t } = useLanguage()
  return <section id="osd-settings" aria-label={t('OSD 表示項目')}>
    <div className="settings-heading">
      <h2>{t('OSD 表示項目')}</h2>
      <button className="secondary" disabled={!hidden.length} onClick={() => update([])}>{t('初期設定に戻す')}</button>
    </div>
    {!enabled && <p className="hint">{t('OSD はオフです。上の OSD ボタンで表示できます。')}</p>}
    <div className="osd-options">
      {items.map(item => <label key={item}>
        <input type="checkbox" checked={!hidden.includes(item)}
          onChange={event => update(event.target.checked ? hidden.filter(id => id !== item) : [...hidden, item])} />
        {t(labels[item])}
      </label>)}
    </div>
  </section>
}

type Props = {
  hidden: Item[]
  mode: 'idle' | 'arming' | 'armed' | 'hold' | 'ready' | 'reconnecting' | 'stopping' | 'offline' | 'unknown'
  signal: number | null
  motors: [number, number] | null
  age: number
  recording: boolean
  operator: boolean
}

function Motor({ side, value }: { side: string; value?: number }) {
  const percent = value == null ? 0 : Math.min(100, Math.abs(value) / 255 * 100)
  return <div className="motor">
    <div><b>{side}</b><span>PWM</span><strong>{value == null ? '–––' : value > 0 ? '+' + value : value}</strong></div>
    <div className="rail"><i className={value != null && value < 0 ? 'reverse' : ''} style={{ width: percent + '%' }} /></div>
  </div>
}

export function Osd({ hidden, mode, signal, motors, age, recording, operator }: Props) {
  const show = (item: Item) => !hidden.includes(item)
  if (hidden.length === items.length) return null
  const live = age < 500
  return <div className={show('corners') ? 'osd corners' : 'osd'} aria-hidden="true">
    <div className="osd-top">
      {show('state') && <div className={'flight-state ' + mode}><i />{mode === 'idle' ? 'DISARMED' : mode === 'unknown' ? 'LINK ?' : mode.toUpperCase()}</div>}
      {show('rec') && recording && <span className="rec">● REC</span>}
      {show('radio') && <div className="radio">
        <div>{[-90, -80, -70, -60, -50].map((limit, index) =>
          <i key={limit} className={signal != null && signal >= limit ? 'lit' : ''} style={{ height: (index + 2) * 15 + '%' }} />)}</div>
        {signal ?? '––'} <small>dBm</small>
      </div>}
    </div>
    {show('sight') && <svg className="sight" viewBox="0 0 180 32" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M1 8h40l8 8h16m50 0h16l8-8h40M80 23l10-8 10 8"/>
      <circle cx="90" cy="7" r="2" fill="currentColor" stroke="none"/>
    </svg>}
    <div className="osd-bottom">
      {show('left') && <Motor side="L" value={motors?.[0]} />}
      <div className="frame-info">
        {show('role') && <b>{operator ? 'PILOT' : 'VIEWER'}</b>}
        {show('age') && <span>{live ? 'FRAME ' + Math.round(age) + ' ms' : Number.isFinite(age) ? 'VIDEO LOST' : 'NO VIDEO'}</span>}
      </div>
      {show('right') && <Motor side="R" value={motors?.[1]} />}
    </div>
  </div>
}
