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
      ...process.env, ...(testArchive ? { OPENFPV_RECORDINGS: scratch } : {}), OPENFPV_LISTEN: address + ':18443', OPENFPV_ROVER_IP: fakeRover,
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

test('shows live data, grants one operator, and stops before rearming', async ({ page, context }) => {
  test.skip(testArchive)
  await page.addInitScript(() => {
    let axes = [0, 0, 0, 0]
    const pad = { id: 'Test gamepad', connected: true, index: 0, mapping: 'standard', get axes() { return axes } }
    Object.defineProperty(navigator, 'getGamepads', { value: () => [pad] })
    Object.assign(window, { setTestAxes: (value: number[]) => { axes = value } })
  })
  await page.goto(origin)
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
  const rotate = page.getByRole('button', { name: '180° 回転' })
  const mirror = page.getByRole('button', { name: '左右反転' })
  const defaultRotated = process.env.VITE_OPENFPV_ROTATE_VIDEO === '1'
  const defaultMirrored = process.env.VITE_OPENFPV_MIRROR_VIDEO === '1'
  await expect(rotate).toHaveAttribute('aria-pressed', String(defaultRotated))
  await expect(mirror).toHaveAttribute('aria-pressed', String(defaultMirrored))
  const canvas = page.locator('canvas')
  await expect(canvas).toHaveCSS('transform', videoTransform(defaultRotated, defaultMirrored))
  await rotate.click()
  await expect(mirror).toHaveAttribute('aria-pressed', String(defaultMirrored))
  await expect(canvas).toHaveCSS('transform', videoTransform(!defaultRotated, defaultMirrored))
  await mirror.click()
  await expect(canvas).toHaveCSS('transform', videoTransform(!defaultRotated, !defaultMirrored))
  await page.reload()
  await expect(rotate).toHaveAttribute('aria-pressed', String(!defaultRotated))
  await expect(mirror).toHaveAttribute('aria-pressed', String(!defaultMirrored))
  await expect(page.getByText('LIVE', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: '録画開始' }).click()
  const stopRecording = page.getByRole('button', { name: '録画停止' })
  await expect(stopRecording).toBeVisible()
  await sleep(350)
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

  await expect(page.getByRole('complementary').getByText('-47 dBm')).toBeVisible()
  const snapshot = await context.request.get(origin + '/api/v1/snapshot.jpg')
  expect(await snapshot.body()).toEqual(frame)
  expect((await context.request.get(origin + '/api/v1/status')).headers()['cache-control']).toBe('no-store')
  await login(page, 'wrong-passphrase')
  await expect(page.getByRole('alert')).toContainText('一致しません')
  await login(page)
  await expect(page.getByRole('button', { name: '操縦権を手放す' })).toBeVisible()
  const minimum = page.getByLabel('始動 PWM')
  const curve = page.getByLabel('カーブ')
  await expect(minimum).toBeEnabled()
  await expect(minimum).toHaveValue('0')
  await minimum.press('End')
  await expect(minimum).toHaveValue('35')
  await curve.press('End')
  await expect(curve).toHaveValue('3')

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
  await expect(minimum).toBeDisabled()
  await expect(curve).toBeDisabled()
  await page.evaluate(() => {
    (window as unknown as { setTestAxes(value: number[]): void }).setTestAxes([0, -0.12, 0, 0])
  })
  await expect.poll(() => messages.some(message => message.endsWith(' 35 35'))).toBe(true)
  await page.evaluate(() => {
    (window as unknown as { setTestAxes(value: number[]): void }).setTestAxes([1, 0, 0, 0])
  })
  await expect.poll(() => messages.some(message => message.endsWith(' 35 -35'))).toBe(true)
  clearInterval(stream)
  const hold = page.getByText('ARM 維持中・出力ゼロ指令')
  await expect(hold).toBeVisible()
  const paused = messages.length
  await sleep(2000)
  // Drop only rover replies after zero was acknowledged, not outbound commands.
  acknowledgeDrive = false
  await sleep(2200)
  await expect(hold).toBeVisible()
  acknowledgeDrive = true
  await expect(hold).toBeVisible()
  video(frame)
  await sleep(550)
  await expect(hold).toBeVisible()
  const duringHold = messages.slice(paused).filter(m => m.startsWith('DRIVE '))
  expect(duringHold.length).toBeGreaterThan(2)
  expect(duringHold.every(m => m.endsWith(' 0 0'))).toBe(true)
  await page.evaluate(() => {
    (window as unknown as { setTestAxes(value: number[]): void }).setTestAxes([0, 0, 0, 0])
  })
  await expect(page.getByText('操縦許可', { exact: true })).toBeVisible()
  expect(messages.slice(paused).some(m => /^(STOP|ARM)/.test(m))).toBe(false)
  await page.evaluate(() => {
    (window as unknown as { setTestAxes(value: number[]): void }).setTestAxes([1, 0, 0, 0])
  })
  await expect.poll(() => messages.slice(paused).some(m => m.endsWith(' 35 -35'))).toBe(true)
  const beforeLoss = messages.length
  clearInterval(stream)
  await expect(page.getByText('映像が途切れました')).toBeVisible()
  await expect(hold).toBeVisible()
  await stop.click()
  await expect.poll(() => messages.slice(beforeLoss).includes('STOP')).toBe(true)
  await expect(arm).toBeDisabled()
  expect((await context.request.get(origin + '/api/v1/snapshot.jpg')).status()).toBe(503)
  const stopped = messages.lastIndexOf('STOP')
  await sleep(200)
  expect(messages.slice(stopped + 1).some(message => message.startsWith('DRIVE '))).toBe(false)

  await page.evaluate(() => {
    (window as unknown as { setTestAxes(value: number[]): void }).setTestAxes([0, 0, 0, 0])
  })
  video(frame)
  await expect(arm).toBeEnabled()
  expect(messages.slice(stopped + 1).some(message => message.startsWith('DRIVE '))).toBe(false)
  await arm.click()
  await expect(page.getByText('操縦許可', { exact: true })).toBeVisible()
  acknowledgeDrive = false
  clearInterval(stream)
  await page.waitForFunction(() => document.querySelector('.video-hold') !== null, undefined, { timeout: 2000 })
  const noAck = messages.length
  video(frame)
  await expect.poll(() => messages.slice(noAck).includes('STOP')).toBe(true)
  expect(messages.slice(noAck).filter(m => m.startsWith('DRIVE ')).every(m => m.endsWith(' 0 0'))).toBe(true)
  await expect(page.getByText(/ゼロ指令応答が400 ms途絶/)).toBeVisible()
  acknowledgeDrive = true
  await expect(arm).toBeEnabled()
  await arm.click()
  await expect(page.getByText('操縦許可', { exact: true })).toBeVisible()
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
  const jpeg = await page.evaluate(() => document.createElement('canvas').toDataURL('image/jpeg').split(',')[1])
  video(Buffer.from(jpeg, 'base64'))
  await login(page)
  const denied = await page.evaluate(async () => (await fetch('/api/v1/recordings/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rotated: false, mirrored: false, mic: false }),
  })).status)
  expect(denied).toBe(403)
  await page.getByLabel('車体マイク').check()
  const start = page.waitForResponse(r => r.url().endsWith('/recordings/start'))
  await page.getByRole('button', { name: '録画開始' }).click()
  expect((await start).status()).toBe(202)
  const stop = page.getByRole('button', { name: '録画停止' })
  await expect(stop).toBeEnabled()
  await sleep(1000)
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
  await reader.locator('#archive-pass').fill(passphrase)
  await reader.getByRole('button', { name: '録画一覧を開く' }).click()
  await expect(reader.getByText('ダウンロード', { exact: true })).toBeVisible()
  await reader.close()
  expect(readFileSync(await file.path()).subarray(0, 4).toString('hex')).toBe('1a45dfa3')
})
