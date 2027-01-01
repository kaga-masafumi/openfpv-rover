import { useLanguage } from './i18n'
import { useState } from 'react'

export type Failsafe = { video_stop_ms: number; hold_ack_ms: number; hold_enabled: boolean; auto_rearm: boolean; resume_percent: number }
export type ConfigReply = { type: 'configured'; result: 'saved' | 'busy' | 'invalid' | 'write_error'; failsafe: Failsafe }
const defaults: Failsafe = { video_stop_ms: 5000, hold_ack_ms: 3000, hold_enabled: false, auto_rearm: false, resume_percent: 15 }
const ranges = [
  ['video_stop_ms', '帰還走行中の映像断タイムアウト', 500, 5000, 100, '実走行の帰還モードに適用します。手動操縦中は映像断だけでは停止しません。'],
  ['hold_ack_ms', 'HOLD中の応答待ち', 400, 3000, 100, '車体が最初のゼロ指令を受理した後の応答を待ちます。'],
  ['resume_percent', '復帰時のスティック操作量', 10, 50, 1, 'READY から再発進するために必要な新しい操作量です。'],
] as const

export function FailsafePanel({ current, editable, saving, message, save, clear }: {
  current: Failsafe; editable: boolean; saving: boolean; message: string
  save: (next: Failsafe) => void; clear: () => void
}) {
  const { t, decimal } = useLanguage()
  const [draft, setDraft] = useState<Failsafe | null>(null)
  const values = draft ?? current
  const change = (next: Failsafe) => { clear(); setDraft(next) }
  return <section className="panel safety">
    <h2>{t('フェイルセーフ')} <small>{t('基地局共通')}</small></h2>
    <fieldset disabled={!editable || saving}>
      <label className="switch"><input type="checkbox" checked={!!values.hold_enabled}
        onChange={e => change({ ...values, hold_enabled: e.target.checked, auto_rearm: e.target.checked && values.auto_rearm })} />{t('HOLD・READYを使う')}</label>
      <p className="hint">{t('オフの場合は、車体応答が途絶えたらSTOPし、手動ARMを待ちます。')}</p>
      {ranges.map(([id, title, min, max, step, help]) =>
        <div className="slider" key={id}>
          <label htmlFor={id}>{t(title)}<strong>{id === 'resume_percent' ? values[id] + ' %' : decimal(values[id] / 1000) + ' ' + t('秒')}</strong></label>
          <input type="range" id={id} min={min} max={max} step={step} value={values[id]} disabled={id !== 'video_stop_ms' && !values.hold_enabled}
            onChange={e => change({ ...values, [id]: e.target.valueAsNumber })} />
          <p className="hint">{t(help)}</p>
        </div>)}
      <div>
        <label className="switch"><input type="checkbox" checked={!!values.hold_enabled && values.auto_rearm} disabled={!values.hold_enabled}
          onChange={e => change({ ...values, auto_rearm: e.target.checked })} />{t('通信復旧時に自動で再ARM')}</label>
        <p className="hint">{values.hold_enabled && values.auto_rearm ? t('同じ操縦接続で車体を再ARMし、スティックの操作を待ちます。') : t('車体のARM失効後は、手動でARMしてください。')}</p>
      </div>
      <div className="save-row">
        <button className="secondary" onClick={() => change(defaults)}>{t('初期値に戻す')}</button>
        <button className="arm" disabled={!draft} onClick={() => save(values)}>{saving ? t('保存中…') : t('基地局に保存')}</button>
      </div>
    </fieldset>
    <p role="status" className="hint">{!editable ? t('保存には操縦権と未ARMの状態が必要です。') : t(message) || (draft ? t('未保存です。画面を離れると変更は破棄されます。') : t('操作入力の途絶は250 ms、車体の監視タイマーは500 msで固定です。'))}</p>
  </section>
}

export function Curve({ start, curve, limit, axes }: {
  start: number; curve: number; limit: number; axes: { steer: number; throttle: number } | null
}) {
  const { t } = useLanguage()
  const pwm = (x: number) => x <= 0.08 ? 0 : Math.round(start + (limit - start) * ((x - 0.08) / 0.92) ** curve)
  const y = (x: number) => 94 - 86 * pwm(x) / Math.max(1, limit)
  const x = Math.min(1, Math.abs(axes?.throttle ?? 0))
  return <div className="chart">
    <svg viewBox="0 0 260 106" role="img" aria-label={t('直進時のスティック入力と目標PWM')}>
      <path stroke="#344753" strokeWidth="1" d="M8 8V94H252 M8 51H252 M130 8V94 M252 8V94" fill="none"/>
      <polyline fill="none" stroke="var(--mint)" strokeWidth="2.5" points={Array.from({length:101},(_,i) => (8 + i * 2.44) + ',' + y(i / 100)).join(' ')} />
      {axes && <circle cx={8 + x * 244} cy={y(x)} r="4" fill="white" />}
    </svg>
    <p className="hint">{t('直進時の目標 PWM')}　{pwm(x)} / {limit}</p>
    <p>{axes ? t('前後') + ' ' + Math.round(axes.throttle * 100) + '%　' + t('左右') + ' ' + Math.round(axes.steer * 100) + '%' : t('ゲームパッド未接続')}</p>
  </div>
}
