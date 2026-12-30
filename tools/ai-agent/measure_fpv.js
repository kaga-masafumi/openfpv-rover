// Run in the ground station's DevTools console with the FPV view visible.
(async function measureFpv(durationSeconds) {
  const canvas = document.querySelector('.feed .viewport > canvas')
  const context = canvas?.getContext('2d')
  if (!context || document.hidden || !canvas.getClientRects().length) {
    throw new Error('Open the ground station FPV view before measuring.')
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 300) {
    throw new Error('Use a measurement duration between 0 and 300 seconds.')
  }

  const originalDraw = context.drawImage
  const originalFetch = window.fetch
  const frames = []
  const rssi = []
  let statusResponses = 0
  let interrupted = false
  let timer
  let collecting = true
  const started = performance.now()

  function drawImage(...args) {
    const result = originalDraw.apply(this, args)
    if (collecting) frames.push(performance.now())
    return result
  }

  function observeStatus(resource, options) {
    const response = originalFetch.call(window, resource, options)
    if (resource === '/api/v1/status' && (!options?.method || options.method === 'GET')) {
      void response.then(async reply => {
        if (!collecting || !reply.ok) return
        const status = await reply.clone().json()
        if (!collecting) return
        statusResponses++
        if (Number.isFinite(status.rssi_dbm) && Number.isFinite(status.rssi_age_ms)
           && status.rssi_age_ms >= 0 && status.rssi_age_ms < 3000) {
          rssi.push(status.rssi_dbm)
        }
      }).catch(() => {})
    }
    return response
  }

  let finish
  const completed = new Promise(resolve => { finish = resolve })
  function interrupt() {
    interrupted = true
    finish()
  }

  context.drawImage = drawImage
  window.fetch = observeStatus
  document.addEventListener('visibilitychange', interrupt)
  window.addEventListener('pagehide', interrupt)
  try {
    timer = setTimeout(finish, durationSeconds * 1000)
    await completed
  } finally {
    collecting = false
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', interrupt)
    window.removeEventListener('pagehide', interrupt)
    if (context.drawImage === drawImage) context.drawImage = originalDraw
    if (window.fetch === observeStatus) window.fetch = originalFetch
  }

  const ended = performance.now()
  const elapsed = (ended - started) / 1000
  const round = value => Number(value.toFixed(2))
  const gaps = frames.slice(1).map((at, i) => at - frames[i]).sort((a, b) => a - b)
  const percentile = (sorted, p) => sorted.length ? round(sorted[Math.ceil(p * sorted.length) - 1]) : null
  rssi.sort((a, b) => a - b)

  const report = {
    valid: !interrupted && canvas.isConnected && canvas.getClientRects().length > 0,
    elapsed_s: round(elapsed),
    canvas_draws: frames.length,
    canvas_draws_per_s: round(frames.length / elapsed),
    longest_no_draw_ms: round(frames.length
      ? Math.max(frames[0] - started, gaps.at(-1) ?? 0, ended - frames.at(-1))
      : ended - started),
    between_draws_ms: {
      p50: percentile(gaps, 0.5),
      p95: percentile(gaps, 0.95),
      p99: percentile(gaps, 0.99),
    },
    status_responses: statusResponses,
    fresh_rssi_samples: rssi.length,
    rssi_dbm: { min: rssi[0] ?? null, p50: percentile(rssi, 0.5), max: rssi.at(-1) ?? null },
  }
  console.log(JSON.stringify(report))
  return report
})(300)
