import { useEffect, useReducer, useState } from 'react'
import { useLanguage } from './i18n'

type Phase = 'idle' | 'running' | 'complete' | 'stopped'
type Entry = { frame: number; heading: number; action?: string }
type State = { phase: Phase; heading: number; target: number; actions: number; frames: number; reason: string; entries: Entry[] }
type Event = { type: 'start'; heading: number; target: number } | { type: 'tick' } | { type: 'stop' }

const maxTurnDeg = 10
const toleranceDeg = 2
const maxActions = 18
const initial: State = { phase: 'idle', heading: 350, target: 20, actions: 0, frames: 0, reason: '', entries: [] }

function errorToTarget(target: number, heading: number) {
  return (target - heading + 180 + 360) % 360 - 180
}

function reduce(state: State, event: Event): State {
  if (event.type === 'start') return {
    phase: 'running', heading: event.heading, target: event.target, actions: 0, frames: 0, reason: '', entries: [],
  }
  if (event.type === 'stop') return state.phase === 'running'
    ? { ...state, phase: 'stopped', reason: 'operator' }
    : state
  if (state.phase !== 'running') return state

  const frame = state.frames + 1
  const error = errorToTarget(state.target, state.heading)
  const entry: Entry = { frame, heading: state.heading }
  if (Math.abs(error) <= toleranceDeg) {
    return { ...state, phase: 'complete', frames: frame, reason: 'reached', entries: [...state.entries, entry] }
  }
  if (state.actions >= maxActions) {
    return { ...state, phase: 'stopped', frames: frame, reason: 'limit', entries: [...state.entries, entry] }
  }

  const angle = Math.min(Math.abs(error), maxTurnDeg)
  const direction = error > 0 ? 'right' : 'left'
  const heading = (state.heading + (direction === 'right' ? angle : -angle) + 360) % 360
  return {
    ...state,
    heading,
    actions: state.actions + 1,
    frames: frame,
    entries: [...state.entries, { ...entry, action: direction + ':' + angle }],
  }
}

export function AutonomyDemo() {
  const { t } = useLanguage()
  const [state, dispatch] = useReducer(reduce, initial)
  const [startHeading, setStartHeading] = useState(350)
  const [targetHeading, setTargetHeading] = useState(20)

  useEffect(() => {
    if (state.phase !== 'running') return
    const timer = window.setInterval(() => dispatch({ type: 'tick' }), 650)
    return () => window.clearInterval(timer)
  }, [state.phase])

  return <section className="panel autonomy-demo" aria-labelledby="autonomy-demo-title">
    <h2 id="autonomy-demo-title">{t('自律方位整列デモ')}</h2>
    <p className="hint">{t('これは仮想車体のシミュレーションです。実ローバーへ制御指令を送りません。')}</p>
    <div className="autonomy-inputs">
      <label>{t('初期方位（度）')}
        <input type="number" min="0" max="359" step="1" value={startHeading} disabled={state.phase === 'running'}
          onChange={event => setStartHeading(event.currentTarget.valueAsNumber)} />
      </label>
      <label>{t('目標方位（度）')}
        <input type="number" min="0" max="359" step="1" value={targetHeading} disabled={state.phase === 'running'}
          onChange={event => setTargetHeading(event.currentTarget.valueAsNumber)} />
      </label>
      <button className="secondary" disabled={state.phase === 'running' || !Number.isInteger(startHeading)
        || startHeading < 0 || startHeading > 359 || !Number.isInteger(targetHeading) || targetHeading < 0 || targetHeading > 359}
        onClick={() => dispatch({ type: 'start', heading: startHeading, target: targetHeading })}>
        {t('方位整列を開始')}
      </button>
      {state.phase === 'running' && <button className="stop" onClick={() => dispatch({ type: 'stop' })}>{t('デモを中止')}</button>}
    </div>
    <div className="autonomy-status" role="status" aria-live="polite">
      {state.phase === 'idle' && t('デモ待機中')}
      {state.phase === 'running' && t('方位を確認して旋回しています')}
      {state.phase === 'complete' && t('目標方位へ到達しました')}
      {state.phase === 'stopped' && t(state.reason === 'operator' ? '操作者がデモを中止しました'
        : '旋回上限に達したためデモを停止しました')}
    </div>
    <dl className="autonomy-metrics">
      <div><dt>{t('現在の仮想方位')}</dt><dd>{state.heading.toFixed(1)}°</dd></div>
      <div><dt>{t('目標方位')}</dt><dd>{state.target.toFixed(1)}°</dd></div>
      <div><dt>{t('旋回動作')}</dt><dd>{state.actions}</dd></div>
      <div><dt>{t('方位観測')}</dt><dd>{state.frames}</dd></div>
    </dl>
    <ol className="autonomy-trace" aria-label={t('シミュレーション履歴')}>
      {state.entries.map(entry => <li key={entry.frame}>
        <span>{t('観測')} {entry.frame}: {entry.heading.toFixed(1)}°</span>
        {entry.action && <span>{entry.action.split(':')[0] === 'right' ? t('右へ') : t('左へ')} {entry.action.split(':')[1]}° · {t('仮想旋回')}</span>}
      </li>)}
    </ol>
  </section>
}
