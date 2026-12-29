// SPDX-License-Identifier: Apache-2.0
import { useState } from 'react'
import { useLanguage } from './i18n'
import './compass.css'

type Grade = 'Excellent' | 'Good' | 'Fair' | 'Poor'
type Correction = [number, number, number, number]
type Quality = { grade: Grade; cv: number; samples: number; timestamp_ms: number }
export type CompassState = {
  phase: 'idle' | 'rotate' | 'review'
  ready: boolean
  mag: boolean
  gps: boolean
  raw: [number, number, number] | null
  restore: boolean
  seconds: number | null
  notice: string | null
  profile: {
    compass: { calibration: Correction | null; yaw_deg: number; invert_y: boolean }
    verified: boolean
    declination: number | null
    quality: Quality | null
  }
  fit: {
    bins: number[]
    complete: boolean
    direction: number | null
    rotation: number
    samples: number
    calibration: Correction | null
    grade: Grade | null
    cv: number | null
  } | null
}
type Props = { data: CompassState; editable: boolean; send: (request: object) => void }
const messages: Record<string, string> = {
  moving: 'モーター出力を検出しました',
  sensor: '磁場データを確認してください',
  interrupted: '車体または通信の状態が変わりました',
  timeout: '時間切れです。再試行してください',
  invalid: '校正設定を確認してください',
  busy: 'STOP後に保存してください。',
  incomplete: '全方向を測定してください',
  poor: '再校正が必要です',
  write: '保存できません。基地局の保存先を確認してください。',
  saved: '基地局に保存しました',
}
const grades = { Excellent: '優良', Good: '良好', Fair: '要再測定', Poor: '不良' }
const wrap = (n: number) => ((n % 360) + 360) % 360
const signed = (n: number) => wrap(n + 180) - 180
const angle = (n: number | null) => (n === null ? '—' : wrap(n).toFixed(1) + '°')

function Dial({ data, heading }: { data: CompassState; heading: number | null }) {
  const f = data.fit
  const sign = data.profile.compass.invert_y ? -1 : 1
  const yaw = data.profile.compass.yaw_deg
  const covered = f?.bins.filter((n) => n >= 3).length ?? 0
  const progress = Math.floor(100 * Math.min(covered / 12, (f?.samples ?? 0) / 50))
  return (
    <div className="compass-dial">
      <svg viewBox="-112 -112 224 224" aria-hidden="true">
        <circle r="83" fill="#081a22" stroke="#314854" />
        {Array.from({ length: 12 }, (_, i) => (
          <g key={i} transform={'rotate(' + (yaw + sign * i * 30) + ')'}>
            <path
              d="M-17 -72 A74 74 0 0 1 17 -72"
              stroke={(f?.bins[i] ?? 0) >= 3 ? '#61e8ba' : '#344951'}
              strokeWidth="9"
              fill="none"
            />
            {data.phase==='rotate' && f?.direction === i && <circle cy="-60" r="4" fill="#ffd381" />}
          </g>
        ))}
        {data.phase !== 'rotate' && heading !== null && (
          <path d="M0 -59 L10 -15 L0 -21 L-10 -15Z" fill="#61e8ba" transform={'rotate(' + heading + ')'} />
        )}
        <g fill="#cde2e3" textAnchor="middle" fontSize="13">
          {f && f.rotation!==0 && data.phase==='rotate' && <text y="35" fontSize="25">{sign*f.rotation>0?'↻':'↺'}</text>}
          <text y="-92">N</text>
          <text x="98" y="5">
            E
          </text>
          <text y="101">S</text>
          <text x="-98" y="5">
            W
          </text>
          <text fontSize="20" fontWeight="bold" y="6" stroke="#081a22" strokeWidth="4" paintOrder="stroke">
            {data.phase === 'rotate' ? progress + '%' : angle(heading)}
          </text>
        </g>
      </svg>
      {f && (
        <div>
          {covered} / 12 · {f.samples} / 50 · {data.seconds} s
        </div>
      )}
    </div>
  )
}
export function CompassPanel({ data: s, editable, send }: Props) {
  const { t, locale } = useLanguage()
  const p = s.profile,
    f = s.fit,
    rotating = s.phase === 'rotate',
    review = s.phase === 'review'
  const [yaw, setYaw] = useState(String(Math.round(signed(p.compass.yaw_deg)*1e6)/1e6))
  const [invert, setInvert] = useState(p.compass.invert_y)
  const [decl, setDecl] = useState(p.declination?.toString() ?? '')
  const [reference, setReference] = useState('')
  const [verified, setVerified] = useState(!f && p.verified)
  const [confirm, setConfirm] = useState<'reset' | 'restore'>()
  const [bx, by, sx, sy] = f?.calibration ?? p.compass.calibration ?? [0, 0, 1, 1]
  const x = s.raw ? (s.raw[0] - bx) * sx : 0
  const y = s.raw ? (s.raw[1] - by) * sy * (invert ? -1 : 1) : 0
  const base = Math.hypot(x, y) > 0 ? (Math.atan2(-y, x) * 180) / Math.PI : null
  const magnetic = base !== null && yaw !== '' ? base + Number(yaw) : null
  const valid =
    yaw !== '' &&
    Math.abs(Number(yaw)) <= 180 &&
    Math.abs(Number(decl)) <= 180 &&
    Math.abs(Number(decl) * 10 - Math.round(Number(decl) * 10)) < 1e-6
  const acceptable = !f || (review && f.cv !== null && f.cv <= 0.1)
  const grade = f ? f.grade : p.quality?.grade
  const cv = f ? f.cv : p.quality?.cv
  const change = (v: string) => {
    setYaw(v)
    setVerified(false)
  }
  const action = (action: string) => {
    setConfirm(undefined)
    send({ action })
  }
  return (
    <section className="panel compass">
      <h2>
        {t('センサー校正')} <small>QMC5883L</small>
      </h2>
      <div className="compass-grid">
        <div>
          <Dial data={s} heading={magnetic} />
          <div className="compass-angles">
            <span>
              {t('磁気方位（水平）')} <strong>{angle(magnetic)}</strong>
            </span>
            <span>
              {t('真方位')}{' '}
              <strong>{angle(decl && magnetic !== null && valid ? magnetic + Number(decl) : null)}</strong>
            </span>
          </div>
        </div>
        <div className="compass-fields">
          <b>{t('水平回転校正')}</b>
          <p className="hint">
            {t('モーター電源を切り、金属から離れ、車体を水平に保って15〜30秒で一周させます。')}
          </p>
          {f && <p className="hint">{t('各区間3点以上、合計50点以上。100点以上を推奨します。')}</p>}
          {grade && cv != null && (
            <strong className={cv > 0.1 ? 'warn' : ''}>
              {t(grades[grade])} · CV {(cv * 100).toFixed(1)}%
            </strong>
          )}
          {!f && p.quality && (
            <small>
              {new Date(p.quality.timestamp_ms).toLocaleString(locale)} · n = {p.quality.samples}
            </small>
          )}
          {!f && !p.quality && <small>{t('品質未確認')}</small>}
          {!s.ready && <span className="hint">{t('磁場データとモーター停止を確認してください')}</span>}
          <div className="compass-buttons">
            <button disabled={!editable || !s.ready} onClick={() => action('start')}>
              {t(f ? '再測定' : '校正開始')}
            </button>
            {rotating && (
              <button disabled={!f?.complete} onClick={() => action('finish')}>
                {t('結果を確認')}
              </button>
            )}
            {f && (
              <button className="secondary" onClick={() => action('cancel')}>
                {t('中止')}
              </button>
            )}
          </div>
          {review && !acceptable && <span className="warn">{t('再校正が必要です')}</span>}
          {s.notice && (
            <span role="status" className={s.notice === 'saved' ? '' : 'warn'}>
              {t(messages[s.notice] ?? '校正設定を確認してください')}
            </span>
          )}
        </div>
        {!rotating && (
          <fieldset className="compass-fields" disabled={!editable || !acceptable}>
            <legend>{t('取り付け方向')}</legend>
            <div className="compass-buttons">
              {[0, 90, 180, 270].map((n) => (
                <button
                  key={n}
                  aria-pressed={yaw !== '' && wrap(Number(yaw)) === n}
                  onClick={() => change(String(n === 270 ? -90 : n))}
                >
                  {n}°
                </button>
              ))}
            </div>
            <label>
              {t('補正角')} (°)
              <input
                type="number"
                min="-180"
                max="180"
                step="1"
                value={yaw}
                onChange={(e) => change(e.target.value)}
              />
            </label>
            <label>
              {t('Y軸反転')}
              <input
                type="checkbox"
                checked={invert}
                onChange={(e) => {
                  setInvert(e.target.checked)
                  setVerified(false)
                }}
              />
            </label>
            <label>
              {t('既知の磁気方位')} (°)
              <input
                type="number"
                min="0"
                max="359"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
              />
            </label>
            <button
              disabled={
                base === null || reference === '' || Number(reference) < 0 || Number(reference) >= 360
              }
              onClick={() => change(String(Math.round(signed(Number(reference) - base!))))}
            >
              {t('補正角を計算')}
            </button>
            <label>
              {t('時計回りに方位が増え、正面の向きを確認済み')}
              <input
                type="checkbox"
                checked={verified}
                disabled={!s.ready && !verified}
                onChange={(e) => setVerified(e.target.checked)}
              />
            </label>
            <label>
              {t('磁気偏角')} (°)
              <input
                type="number"
                placeholder="—"
                step="0.1"
                min="-180"
                max="180"
                value={decl}
                onChange={(e) => setDecl(e.target.value)}
              />
            </label>
            <small>{t('東偏は正、西偏は負。空欄は未設定です。')}</small>
          </fieldset>
        )}
      </div>
      {!rotating && (
        <>
          <p className="hint">{t('保存・復元・リセットでホームと往路が消去されます。')}</p>
          <div className="compass-buttons">
            <button
              disabled={!editable || !valid || !acceptable}
              onClick={() =>
                send({
                  action: 'save',
                  candidate: review,
                  yaw_deg: Number(yaw),
                  invert_y: invert,
                  declination: decl === '' ? null : Number(decl),
                  verified,
                })
              }
            >
              {t('コンパス設定を保存')}
            </button>
            {!f && !confirm && (
              <>
                <button
                  className="secondary"
                  disabled={!editable || !s.restore}
                  onClick={() => setConfirm('restore')}
                >
                  {t('前の設定に戻す')}
                </button>
                <button className="secondary" disabled={!editable} onClick={() => setConfirm('reset')}>
                  {t('リセット')}
                </button>
              </>
            )}
            {confirm && (
              <>
                <button disabled={!editable} onClick={() => action(confirm)}>
                  {t(confirm === 'reset' ? 'リセットを実行' : '復元を実行')}
                </button>
                <button className="secondary" onClick={() => setConfirm(undefined)}>
                  {t('中止')}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </section>
  )
}

export function Preflight({ data: s, home, route }: { data: CompassState; home: boolean; route: boolean }) {
  const { t } = useLanguage()
  const p = s.profile
  const checks: [string, boolean][] = [
    ['GPS', s.gps],
    ['QMC', s.mag],
    [t('水平回転校正'), !!p.quality && p.quality.cv <= 0.1],
    [t('取り付け方向'), p.verified],
    [t('磁気偏角'), p.declination !== null],
    ['HOME', home],
    [t('往路'), route],
  ]
  return (
    <details className="preflight">
      <summary>
        RTH · {t('事前確認')} {checks.filter(([, ok]) => ok).length}/{checks.length}
      </summary>
      {checks.map(([name, ok]) => (
        <div className="nav-row" key={name}>
          {name}
          <span className={ok ? 'valid' : ''}>{ok ? '✓' : '—'}</span>
        </div>
      ))}
    </details>
  )
}
