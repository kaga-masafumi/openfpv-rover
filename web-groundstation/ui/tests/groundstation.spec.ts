import { expect, test, type Page } from '@playwright/test'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createSocket, type Socket } from 'node:dgram'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const address = '127.0.0.1'
const origin = 'https://' + address + ':18443'
const fakeRover = '127.0.0.2'
const passphrase = 'test-only-operator-passphrase'
const root = resolve(process.cwd(), '..')

const testArchive = process.env.OPENFPV_TEST_ARCHIVE === '1'
let scratch: string
let app: ChildProcess
let udp: Socket
let messages: string[]
let stream: NodeJS.Timeout | undefined
let invalidateSession = false
let acknowledgeDrive = true
let holdChallenge = false
let answerChallenge: (() => void) | undefined
let failure = ''
const session = 'FA'.repeat(16)

test.beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'openfpv-test-'))
  const cert = join(scratch, 'cert.pem')
  const key = join(scratch, 'key.pem')
  const password = join(scratch, 'operator')
  writeFileSync(password, passphrase)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-noenc', '-days', '1', '-subj', '/CN=OpenFPV test',
    '-addext', 'subjectAltName=IP:' + address, '-keyout', key, '-out', cert], { stdio: 'ignore' })
  messages = []
  udp = createSocket('udp4')
  udp.on('message', (data, remote) => {
    const command = data.toString()
    messages.push(command)
    const reply = (text: string) => udp.send(text + '\n', remote.port, remote.address)
    const [name, request] = command.split(' ')
    if (name === 'PING') reply('PONG')
    if (name === 'STOP') reply('OK STOP')
    if (name === 'ARM?') {
      answerChallenge = () => reply('CHALLENGE ' + request + ' ' + session)
      if (!holdChallenge) answerChallenge()
    }
    if (name === 'ARM') reply('OK ' + command)
    if (name === 'DRIVE' && invalidateSession) {
      invalidateSession = false
      reply('ERR SESSION ' + request + ' ' + command.split(' ')[2])
      return
    }
    if (name === 'DRIVE' && acknowledgeDrive) reply('OK DRIVE ' + session + ' ' + command.split(' ')[2])
  })
  await new Promise<void>(resolve => udp.bind(8888, fakeRover, resolve))
  let binary = join(root, 'target/release/openfpv-groundstation')
  if (testArchive) {
    copyFileSync(binary, join(scratch, 'station'))
    binary = join(scratch, 'station')
    copyFileSync(join(root, 'deploy/record.py'), join(scratch, 'record.py'))
  }
  app = spawn(binary, [], {
    env: {
      ...process.env, OPENFPV_STATE_DIR: scratch, ...(testArchive ? { OPENFPV_RECORDINGS: scratch } : {}), OPENFPV_LISTEN: address + ':18443', OPENFPV_ROVER_IP: fakeRover,
      OPENFPV_TLS_CERT: cert, OPENFPV_TLS_KEY: key, OPENFPV_PASSPHRASE_FILE: password,
      OPENFPV_UI: join(root, 'ui/dist'), OPENFPV_MAX_PWM: '35',
    }, stdio: ['ignore', 'ignore', 'pipe'],
  })
  app.stderr!.on('data', data => { failure += data.toString() })
  await expect.poll(() => {
    if (app.exitCode !== null) throw new Error(failure)
    return messages.includes('PING')
  }).toBe(true)
})

test.afterAll(async () => {
  clearInterval(stream)
  app?.kill('SIGTERM')
  if (app?.exitCode === null) {
    await Promise.race([new Promise<void>(resolve => app.once('exit', () => resolve())), sleep(750)])
  }
  udp?.close()
  if (scratch) rmSync(scratch, { recursive: true, force: true })
})

function video(jpeg: Buffer) {
  const frame = Buffer.alloc(16 + jpeg.length)
  frame.writeUInt16LE(1, 4)
  frame.writeUInt16LE(jpeg.length, 6)
  jpeg.copy(frame, 16)
  let id = 0
  stream = setInterval(() => {
    frame.writeUInt16LE(id++ & 0xffff)
    udp.send(frame, 5000, address)
    udp.send('RSSI -47\nSPD L=0 R=0\n', 8890, address)
  }, 50)
}

async function login(page: Page, secret = passphrase) {
  await page.getByLabel('操縦用パスフレーズ').fill(secret)
  await page.getByRole('button', { name: '操縦権を取得' }).click()
}

function videoTransform(rotated: boolean, mirrored: boolean) {
  if (!rotated && !mirrored) return 'none'
  const horizontal = rotated === mirrored ? 1 : -1
  const vertical = rotated ? -1 : 1
  return 'matrix(' + horizontal + ', 0, 0, ' + vertical + ', 0, 0)'
}

async function japanese(page: Page) {
  await page.getByRole('button', {name: 'Settings', exact: true}).click()
  await page.getByRole('combobox', {name: 'Language'}).selectOption('ja')
  await page.getByRole('button', {name: '操縦', exact: true}).click()
}

test('English default, offline translations and per-browser persistence', async ({page}) => {
  test.skip(testArchive)
  await page.setViewportSize({width: 390, height: 844})
  await page.goto(origin)
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.getByLabel('Operator passphrase')).toBeVisible()
  const tabs = page.locator('nav button')
  await tabs.nth(2).click()
  for (const [code, name] of Object.entries({
    ja: '設定', 'zh-CN': '设置', ko: '설정', es: 'Ajustes', fr: 'Réglages',
    de: 'Einstellungen', 'pt-BR': 'Configurações', en: 'Settings',
  })) {
    await page.locator('.language select').selectOption(code)
    await expect(page.locator('html')).toHaveAttribute('lang', code)
    await expect(tabs.nth(2)).toHaveText(name)
    for (const index of [2,1,0]) {
      await tabs.nth(index).click()
      if (!['ja','zh-CN'].includes(code)) expect((await page.locator('main').innerText()).replace('日本語','').replace('简体中文','')).not.toMatch(/[ぁ-龯]/)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    }
    await tabs.nth(2).click()
  }
  await page.locator('.language select').selectOption('fr')
  await page.reload()
  await expect(tabs.nth(2)).toHaveText('Réglages')
  await page.evaluate(() => localStorage.setItem('openfpv-language', 'unsupported'))
  await page.reload()
  await expect(tabs.nth(2)).toHaveText('Settings')
})

test('shows live data, grants one operator, and stops before rearming', async ({ page, context }) => {
  test.skip(testArchive)
  test.setTimeout(60000)
  await page.addInitScript(() => {
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function(data) {
      if (this.url.endsWith('/ws/control')) Object.assign(window, { testOperator: this })
      send.call(this, data)
    }
    let axes = [0, 0, 0, 0]
    const start = { value: 0, pressed: false }
    Object.assign(window, { setStart: (pressed: boolean) => Object.assign(start, { pressed, value: Number(pressed) }) })
    const pad = { buttons: { 9: start }, id: 'Test gamepad', connected: true, index: 0, mapping: 'standard', get axes() { return axes } }
    Object.assign(window, { setConnected: (connected: boolean) => { pad.connected = connected } })
    Object.defineProperty(navigator, 'getGamepads', { value: () => [pad] })
    Object.assign(window, { setTestAxes: (value: number[]) => { axes = value } })
  })
  await page.goto(origin)
  await japanese(page)
  expect(await page.evaluate(() => window.isSecureContext)).toBe(true)
  await expect(page.getByRole('button', { name: '録画開始' })).toBeDisabled()
  expect((await context.request.get(origin + '/api/v1/snapshot.jpg')).status()).toBe(503)
  const jpeg = await page.evaluate(() => {
    const sample = document.createElement('canvas')
    sample.width = 32
    sample.height = 24
    const paint = sample.getContext('2d')!
    paint.fillStyle = '#ef2020'
    paint.fillRect(0, 0, 32, 12)
    paint.fillStyle = '#2020ef'
    paint.fillRect(0, 12, 32, 12)
    return sample.toDataURL('image/jpeg').split(',')[1]
  })
  const frame = Buffer.from(jpeg, 'base64')
  video(frame)
  await expect(page.getByText('LIVE', { exact: true })).toBeVisible()
  const nav = (name: string) => page.getByRole('button', { name, exact: true })
  await page.setViewportSize({ width: 1366, height: 768 })
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true)
  await nav('全画面').click()
  await expect(nav('全画面を終了')).toBeVisible()
  await nav('全画面を終了').click()
  await nav('設定').click()
  await expect(page.locator('#video_stop_ms')).toBeDisabled()
  const rotate = page.getByRole('button', { name: '180° 回転' })
  const mirror = page.getByRole('button', { name: '左右反転' })
  const defaultRotated = process.env.VITE_OPENFPV_ROTATE_VIDEO === '1'
  const defaultMirrored = process.env.VITE_OPENFPV_MIRROR_VIDEO === '1'
  await expect(rotate).toHaveAttribute('aria-pressed', String(defaultRotated))
  await expect(mirror).toHaveAttribute('aria-pressed', String(defaultMirrored))
  const canvas = page.locator('canvas')
  await nav('操縦').click()
  await expect(canvas).toHaveCSS('transform', videoTransform(defaultRotated, defaultMirrored))
  await nav('設定').click()
  await rotate.click()
  await expect(mirror).toHaveAttribute('aria-pressed', String(defaultMirrored))
  await nav('操縦').click()
  await expect(canvas).toHaveCSS('transform', videoTransform(!defaultRotated, defaultMirrored))
  await nav('設定').click()
  await mirror.click()
  await nav('操縦').click()
  await expect(canvas).toHaveCSS('transform', videoTransform(!defaultRotated, !defaultMirrored))
  await nav('設定').click()
  await page.reload()
  await nav('設定').click()
  await expect(rotate).toHaveAttribute('aria-pressed', String(!defaultRotated))
  await expect(mirror).toHaveAttribute('aria-pressed', String(!defaultMirrored))
  await nav('操縦').click()
  await expect(page.getByText('LIVE', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: '録画開始' }).click()
  const stopRecording = page.getByRole('button', { name: '録画停止' })
  await expect(stopRecording).toBeVisible()
  await sleep(350)
  await nav('録画').click()
  await stopRecording.click()
  const [saved] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: '録画を保存（WebM）' }).click(),
  ])
  expect(saved.suggestedFilename()).toMatch(/^openfpv-.*\.webm$/)
  const webm = readFileSync(await saved.path())
  expect(webm.subarray(0, 4).toString('hex')).toBe('1a45dfa3')
  const playback = await context.newPage()
  const [red, , blue] = await playback.evaluate(async encoded => {
    const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))], { type: 'video/webm' }))
    const video = document.createElement('video')
    video.muted = true
    try {
      await new Promise<void>((resolve, reject) => {
        video.onerror = () => reject(new Error('The recorded WebM could not be decoded'))
        video.requestVideoFrameCallback(() => resolve())
        video.src = url
        void video.play().catch(reject)
      })
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      const paint = canvas.getContext('2d')!
      paint.drawImage(video, 0, 0)
      return Array.from(paint.getImageData(16, 4, 1, 1).data)
    } finally {
      URL.revokeObjectURL(url)
    }
  }, webm.toString('base64'))
  expect(defaultRotated ? red! - blue! : blue! - red!).toBeGreaterThan(100)
  await playback.close()
  await page.bringToFront()

  await nav('設定').click()
  await expect(page.locator('dd').filter({hasText:'-47 dBm'})).toBeVisible()
  await nav('操縦').click()
  const snapshot = await context.request.get(origin + '/api/v1/snapshot.jpg')
  expect(await snapshot.body()).toEqual(frame)
  expect((await context.request.get(origin + '/api/v1/status')).headers()['cache-control']).toBe('no-store')
  await login(page, 'wrong-passphrase')
  await expect(page.getByRole('alert')).toContainText('一致しません')
  await login(page)
  await expect(nav('ARM')).toBeEnabled()
  const trySave = (ms: number) => page.evaluate(value => new Promise<string>(resolve => {
    const socket = (window as unknown as {testOperator: WebSocket}).testOperator
    const handler = (event: MessageEvent) => {
      const data = JSON.parse(event.data)
      if (data.type !== 'configured') return
      socket.removeEventListener('message', handler)
      resolve(data.result)
    }
    socket.addEventListener('message', handler)
    socket.send(JSON.stringify({ type: 'configure', failsafe: {
      video_stop_ms: value, hold_ack_ms: 1000, resume_percent: 25, auto_rearm: true,
    }}))
  }), ms)
  expect(await trySave(5100)).toBe('invalid')
  await nav('設定').click()
  await expect(nav('操縦権を手放す')).toBeVisible()
  const stopTime = page.locator('#video_stop_ms')
  await stopTime.press('Home')
  await page.locator('.language select').selectOption('en')
  await expect(page.getByText('Video loss timeout', {exact:false})).toBeVisible()
  await expect(stopTime).toHaveValue('500')
  await page.locator('.language select').selectOption('ja')
  await page.locator('#hold_ack_ms').press('Home')
  await page.locator('#resume_percent').press('End')
  await page.getByLabel('通信復旧時に自動で再ARM').uncheck()
  await nav('基地局に保存').click()
  await expect(page.getByText(/次のARMから適用/)).toBeVisible()
  expect(JSON.parse(readFileSync(join(scratch, 'failsafe.json'), 'utf8'))).toEqual({
    video_stop_ms: 500, hold_ack_ms: 400, auto_rearm: false, resume_percent: 50,
  })
  await nav('操縦').click()
  await nav('ARM').click()
  await expect(page.getByText('操縦許可', { exact: true })).toBeVisible()
  clearInterval(stream)
  await expect(page.getByText('HOLD・出力ゼロ指令')).toBeVisible({ timeout: 1800 })
  const manual = messages.length
  invalidateSession = true
  await expect.poll(() => messages.slice(manual).includes('STOP')).toBe(true)
  video(frame)
  await expect(nav('ARM')).toBeEnabled()
  await sleep(400)
  expect(messages.slice(manual).some(m => m.startsWith('ARM? '))).toBe(false)
  await nav('設定').click()
  await expect(stopTime).toHaveValue('500')
  await page.locator('.safety').getByRole('button', {name:'初期値に戻す'}).click()
  await nav('基地局に保存').click()
  await expect(stopTime).toHaveValue('5000')
  await expect(page.getByText(/次のARMから適用/)).toBeVisible()
  const minimum = page.getByLabel('始動 PWM')
  const curve = page.getByLabel('カーブ')
  await expect(minimum).toBeEnabled()
  await expect(minimum).toHaveValue('0')
  await minimum.press('End')
  await expect(minimum).toHaveValue('35')
  await curve.press('End')
  await expect(curve).toHaveValue('3')

  await nav('操縦').click()
  const second = await context.newPage()
  await second.goto(origin)
  await login(second)
  await expect(second.getByRole('alert')).toContainText('別の端末')
  await second.close()
  await page.bringToFront()

  const arm = page.getByRole('button', { name: 'ARM', exact: true })
  const stop = page.getByRole('button', { name: 'STOP', exact: true })
  holdChallenge = true
  await arm.click()
  await expect.poll(() => answerChallenge !== undefined).toBe(true)
  await stop.click()
  await expect(arm).toBeEnabled()
  const length = messages.length
  answerChallenge!()
  await sleep(100)
  expect(messages.slice(length).some(message => message.startsWith('ARM '))).toBe(false)
  holdChallenge = false

  await arm.click()
  await expect(page.getByText('操縦許可', { exact: true })).toBeVisible()
  expect(await trySave(1000)).toBe('busy')
  await expect(nav('設定')).toBeDisabled()
  await expect(nav('録画')).toBeDisabled()
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true)
  await page.evaluate(() => {
    (window as unknown as { setTestAxes(value: number[]): void }).setTestAxes([0, -0.12, 0, 0])
  })
  await expect.poll(() => messages.some(message => message.endsWith(' 35 35'))).toBe(true)
  await page.evaluate(() => {
    (window as unknown as { setTestAxes(value: number[]): void }).setTestAxes([1, 0, 0, 0])
  })
  await expect.poll(() => messages.some(message => message.endsWith(' 35 -35'))).toBe(true)
  clearInterval(stream)
  const setStick = (x: number) => page.evaluate(value => {
    (window as unknown as { setTestAxes(value: number[]): void }).setTestAxes([value, 0, 0, 0])
  }, x)
  const startButton = (pressed: boolean) => page.evaluate(value => {
    (window as unknown as { setStart(value: boolean): void }).setStart(value)
  }, pressed)
  const hold = page.getByText('HOLD・出力ゼロ指令')
  const ready = page.getByText('READY・スティック操作待ち')
  const reconnecting = page.getByText('車体に再接続中', { exact: true })
  const driving = page.getByText('操縦許可', { exact: true })
  const zeroOnly = (index: number) => {
    const drives = messages.slice(index).filter(m => m.startsWith('DRIVE '))
    expect(drives.length).toBeGreaterThan(0)
    expect(drives.every(m => m.endsWith(' 0 0'))).toBe(true)
  }
  const loss = Date.now()
  await expect(page.getByText(/VIDEO LOST ・ 操作有効/)).toBeVisible()
  expect((await context.request.get(origin + '/api/v1/snapshot.jpg')).status()).toBe(503)
  await sleep(Math.max(0, loss + 4100 - Date.now()))
  await expect(driving).toBeVisible()
  await setStick(0.5)
  video(frame)
  await expect(page.getByText(/VIDEO LOST ・ 操作有効/)).toBeHidden()
  await expect(driving).toBeVisible()
  await sleep(250)
  clearInterval(stream)
  await expect(hold).toBeVisible({ timeout: 7000 })
  const paused = messages.length
  await sleep(250)
  acknowledgeDrive = false
  await sleep(2100)
  await expect(hold).toBeVisible()
  acknowledgeDrive = true
  video(frame)
  await expect(ready).toBeVisible()
  await setStick(0.53)
  await sleep(150)
  await setStick(0.25)
  await sleep(200)
  await expect(ready).toBeVisible()
  zeroOnly(paused)
  expect(messages.slice(paused).some(m => /^(STOP|ARM)/.test(m))).toBe(false)
  await setStick(0.5)
  await expect(driving).toBeVisible()
  await expect.poll(() => messages.slice(paused).some(m => m.endsWith(' 35 -35'))).toBe(true)

  // Simulate a dead radio, then require a fresh ARM and zero acknowledgment.
  clearInterval(stream)
  acknowledgeDrive = false
  const lost = messages.length
  await expect(reconnecting).toBeVisible()
  expect(messages.slice(lost).includes('STOP')).toBe(true)
  const retry = messages.length
  acknowledgeDrive = true
  video(frame)
  await expect(ready).toBeVisible()
  expect(messages.slice(retry).some(m => m.startsWith('ARM? '))).toBe(true)
  await setStick(0)
  await sleep(200)
  zeroOnly(retry)
  await setStick(0.7)
  await expect(driving).toBeVisible()
  acknowledgeDrive = false
  clearInterval(stream)
  await expect(reconnecting).toBeVisible()
  await startButton(true)
  await expect(page.getByText('ARM 待ち', { exact: true })).toBeVisible()
  const stopped = messages.length
  acknowledgeDrive = true
  video(frame)
  await setStick(0)
  await sleep(900)
  expect(messages.slice(stopped).some(m => /^(DRIVE|ARM)/.test(m))).toBe(false)
  await startButton(false)
  await sleep(200)
  await startButton(true)
  await expect(driving).toBeVisible()
  await sleep(200)
  await expect(driving).toBeVisible()
  await startButton(false)
  const expired = messages.length
  invalidateSession = true
  await expect.poll(() => messages.slice(expired).some(m => m.startsWith('ARM? '))).toBe(true)
  await expect(ready).toBeVisible()
  const setConnected = (value: boolean) => page.evaluate(connected => {
    (window as unknown as { setConnected(value: boolean): void }).setConnected(connected)
  }, value)
  const beforeUnplug = messages.length
  await setConnected(false)
  await expect.poll(() => messages.slice(beforeUnplug).includes('STOP')).toBe(true)
  await setConnected(true)
  await expect(arm).toBeEnabled()
  await sleep(300)
  expect(messages.slice(beforeUnplug).some(m => m.startsWith('ARM? '))).toBe(false)
  await arm.click()
  await expect(driving).toBeVisible()
  const beforeHide = messages.length
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect.poll(() => messages.slice(beforeHide).includes('STOP')).toBe(true)
  await expect(page.getByText('ローバーから STOP 応答を受信')).toBeVisible()
  await expect(arm).toBeDisabled()
})

test('station archive records, plays and downloads over HTTPS', async ({ page }) => {
  test.skip(!testArchive, 'Requires Python GStreamer with VP8 and Opus')
  await page.goto(origin)
  await japanese(page)
  const jpeg = await page.evaluate(() => document.createElement('canvas').toDataURL('image/jpeg').split(',')[1])
  video(Buffer.from(jpeg, 'base64'))
  await login(page)
  const denied = await page.evaluate(async () => (await fetch('/api/v1/recordings/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rotated: false, mirrored: false, mic: false }),
  })).status)
  expect(denied).toBe(403)
  const navigate = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await navigate('録画')
  await expect(page.getByText(/GiB/)).toBeVisible()
  await page.getByLabel('車体マイク').check()
  const start = page.waitForResponse(r => r.url().endsWith('/recordings/start'))
  await page.getByRole('button', { name: '録画開始' }).click()
  expect((await start).status()).toBe(202)
  const stop = page.getByRole('button', { name: '録画停止' })
  await expect(stop).toBeEnabled()
  await navigate('操縦')
  await expect(stop).toBeEnabled()
  await navigate('設定')
  await page.locator('.language select').selectOption('de')
  await expect(page.locator('.timer')).toBeVisible()
  await page.locator('.language select').selectOption('ja')
  await sleep(1000)
  await navigate('録画')
  await expect(page.locator('.timer')).not.toHaveText('● REC 00:00:00')
  await stop.click()
  await expect(page.getByRole('button', { name: '再生' }), failure).toBeVisible({ timeout: 12000 })
  await page.getByRole('button', { name: '再生' }).click()
  await expect.poll(() => page.locator('video').evaluate(v => v.videoWidth)).toBe(300)
  const download = page.waitForEvent('download')
  await page.getByText('ダウンロード', { exact: true }).click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/\.webm$/)
  const reader = await page.context().browser()!.newPage({ ignoreHTTPSErrors: true })
  await reader.goto(origin)
  await japanese(reader)
  await reader.getByRole('button', {name:'録画',exact:true}).click()
  await reader.locator('#archive-pass').fill(passphrase)
  await reader.getByRole('button', { name: '録画一覧を開く' }).click()
  await expect(reader.getByText('ダウンロード', { exact: true })).toBeVisible()
  await reader.close()
  expect(readFileSync(await file.path()).subarray(0, 4).toString('hex')).toBe('1a45dfa3')
})
