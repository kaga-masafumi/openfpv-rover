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
const testObserver = process.env.OPENFPV_TEST_OBSERVER === '1'
let scratch: string
let app: ChildProcess
let udp: Socket
let messages: string[]
let stream: NodeJS.Timeout | undefined
let invalidateSession = false
let acknowledgeDrive = true
let acknowledgeStop = true
let stopAckDelayMs = 0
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
  if (process.env.TEST_RTH_LIVE === '1') {
    writeFileSync(join(scratch, 'compass.json'), JSON.stringify({
      active: { compass: {yaw_deg: 0, invert_y: false, calibration: [0,0,1,1]}, verified: true,
        declination: 0, quality: {cv: 0.03, grade:'Excellent', samples:120, timestamp_ms:1} },
      previous: null,
    }))
  }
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
    if (name === 'STOP' && acknowledgeStop) {
      if (stopAckDelayMs > 0) setTimeout(() => reply('OK STOP'), stopAckDelayMs)
      else reply('OK STOP')
    }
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
  const mockCodex = join(scratch, 'mock-codex')
  if (testObserver) {
    writeFileSync(mockCodex, `#!/usr/bin/python3
import json, sys
from PIL import Image
for line in sys.stdin:
    req = json.loads(line)
    if 'id' not in req:
        continue
    method = req['method']
    result = {
        'initialize': {},
        'account/read': {'account': {'type': 'chatgpt'}},
        'thread/start': {'thread': {'id': 'mock-thread'}},
        'turn/start': {'turn': {'id': 'mock-turn'}},
    }[method]
    if method == 'turn/start':
        text, img = req['params']['input']
        watch = 'matched' in req['params']['outputSchema']['required']
        assert '青いボールはどこ？' in text['text'] or '鉢植えの観葉植物' in text['text'] or '鉢植えが見えたら記録' in text['text']
        assert '12.3456789' not in text['text'] and '123456789' not in text['text']
        assert 'language ja' in text['text']
        with Image.open(img['path']) as photo:
            if watch:
                assert photo.size == (160, 120), photo.size
            else:
                left, right = photo.getpixel((16, 16)), photo.getpixel((48, 16))
                assert left[0] > 200 and right[2] > 200
    print(json.dumps({'id': req['id'], 'result': result}), flush=True)
    if method == 'turn/start':
        params = {'threadId': 'mock-thread', 'turnId': 'mock-turn'}
        answer = {'answer': '右奥に見えます'}
        if watch:
            answer['matched'] = True
        item = {'type': 'agentMessage', 'text': json.dumps(answer)}
        print(json.dumps({'method': 'item/completed', 'params': {**params, 'item': item}}), flush=True)
        turn = {'id': 'mock-turn', 'status': 'completed'}
        print(json.dumps({'method': 'turn/completed', 'params': {**params, 'turn': turn}}), flush=True)
`, { mode: 0o700 })
  }
  app = spawn(binary, [], {
    env: {
      ...process.env,
      ...(testObserver ? {
        OPENFPV_OBSERVER_WORKER: join(root, '../tools/ai-agent/observer_worker.py'), OPENFPV_OBSERVER_CODEX: mockCodex,
        OPENFPV_OBSERVER_PROFILE: scratch,
      } : {}),
      OPENFPV_RTH: process.env.TEST_RTH_LIVE === '1' ? 'enabled' : '', OPENFPV_DECLINATION_DEG: '0', OPENFPV_COMPASS: '{"calibration":[0,0,1,1]}',
      OPENFPV_STATE_DIR: scratch, ...(testArchive ? { OPENFPV_RECORDINGS: scratch } : {}), OPENFPV_LISTEN: address + ':18443', OPENFPV_ROVER_IP: fakeRover,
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

let videoId = 0
function video(jpeg: Buffer) {
  clearInterval(stream)
  const chunkSize = 1400
  const count = Math.ceil(jpeg.length / chunkSize)
  stream = setInterval(() => {
    const id = videoId++ & 0xffff
    for (let index = 0; index < count; index++) {
      const chunk = jpeg.subarray(index * chunkSize, (index + 1) * chunkSize)
      const frame = Buffer.alloc(16 + chunk.length)
      frame.writeUInt16LE(id, 0)
      frame.writeUInt16LE(index, 2)
      frame.writeUInt16LE(count, 4)
      frame.writeUInt16LE(chunk.length, 6)
      chunk.copy(frame, 16)
      udp.send(frame, 5000, address)
    }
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
  await tabs.last().click()
  for (const [code, name] of Object.entries({
    ja: '設定', 'zh-CN': '设置', ko: '설정', es: 'Ajustes', fr: 'Réglages',
    de: 'Einstellungen', 'pt-BR': 'Configurações', en: 'Settings',
  })) {
    await page.locator('.language select').selectOption(code)
    await expect(page.locator('html')).toHaveAttribute('lang', code)
    await expect(tabs.last()).toHaveText(name)
    for (const index of (testObserver ? [3,2,1,0] : [2,1,0])) {
      await tabs.nth(index).click()
      if (!['ja','zh-CN'].includes(code)) expect((await page.locator('main').innerText()).replace('日本語','').replace('简体中文','')).not.toMatch(/[ぁ-龯]/)
      const overflow = await page.evaluate(() => ({
        ok: document.documentElement.scrollWidth <= innerWidth,
        elements: Array.from(document.querySelectorAll('body *')).map(element => {
          const box = element.getBoundingClientRect()
          return {tag: element.tagName, className: (element as HTMLElement).className, text: element.textContent?.trim().slice(0, 40), right: box.right}
        }).filter(element => element.right > innerWidth + 1).slice(0, 5),
      }))
      expect(overflow.ok, JSON.stringify(overflow.elements)).toBe(true)
    }
    await tabs.last().click()
  }
  await page.locator('.language select').selectOption('fr')
  await page.reload()
  await expect(tabs.last()).toHaveText('Réglages')
  await page.evaluate(() => localStorage.setItem('openfpv-language', 'unsupported'))
  await page.reload()
  await expect(tabs.last()).toHaveText('Settings')
})

test('autonomy demo aligns a simulated heading without sending rover commands', async ({page}) => {
  await page.goto(origin)
  await japanese(page)
  await page.getByRole('button', {name: '自律デモ', exact: true}).click()
  await expect(page.getByText('これは仮想車体のシミュレーションです。実ローバーへ制御指令を送りません。')).toBeVisible()
  await page.getByLabel('初期方位（度）').fill('350')
  await page.getByLabel('目標方位（度）').fill('20')
  await page.getByRole('button', {name: '方位整列を開始', exact: true}).click()
  await expect(page.getByRole('status')).toHaveText('目標方位へ到達しました', {timeout: 5000})
  await expect(page.locator('.autonomy-metrics')).toContainText('20.0°')
  await expect(page.locator('.autonomy-metrics')).toContainText('3')
  expect(messages.some(message => /^(ARM\?|ARM |DRIVE |STOP)/.test(message))).toBe(false)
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
  expect(await trySave(5100)).toBe('invalid')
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

test('STOP-only delegation handles operator intervention, deadlines, proposals and delayed ACKs', async ({page}) => {
  acknowledgeStop = true
  stopAckDelayMs = 0
  await page.addInitScript(() => {
    const send = WebSocket.prototype.send
    const trace = {frame: 0, dropInputs: false, stops: 0}
    Object.assign(window, {trace})
    WebSocket.prototype.send = function(data) {
      if (this.url.endsWith('/ws/control')) {
        Object.assign(window, {testOperator: this})
        const msg = JSON.parse(String(data))
        if (msg.type === 'stop') trace.stops++
        if (msg.type === 'input') {
          trace.frame = msg.frame
          if (trace.dropInputs) return
        }
      }
      send.call(this, data)
    }
    let axes = [0, 0, 0, 0]
    const start = {value: 0, pressed: false}
    const pad = {buttons: {9: start}, id: 'Handoff test gamepad', connected: true, index: 0, mapping: 'standard', get axes() { return axes }}
    Object.assign(window, {
      setTestAxes: (value: number[]) => { axes = value },
      setStart: (pressed: boolean) => Object.assign(start, {pressed, value: Number(pressed)}),
    })
    Object.defineProperty(navigator, 'getGamepads', {value: () => [pad]})
  })
  await page.goto(origin)
  await japanese(page)
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 32
    canvas.height = 24
    return canvas.toDataURL('image/jpeg').split(',')[1]
  })
  video(Buffer.from(jpeg, 'base64'))
  await expect(page.getByText('LIVE', {exact: true})).toBeVisible()
  const handoffButton = page.getByRole('button', {name: 'AIへ1秒だけSTOP専用で委譲', exact: true})
  await expect(handoffButton).toHaveCount(0)
  await login(page)
  const arm = page.getByRole('button', {name: 'ARM', exact: true})
  await expect(arm).toBeEnabled()
  await arm.click()
  await expect(page.getByText('操縦許可', {exact: true})).toBeVisible()
  await expect(handoffButton).toBeEnabled()

  const delegate = (lease_ms: number) => page.evaluate(value => new Promise<{result: string; session: string; generation: number}>(resolve => {
    const socket = (window as unknown as {testOperator: WebSocket}).testOperator
    const receive = (event: MessageEvent) => {
      const response = JSON.parse(String(event.data))
      if (response.type !== 'handoff') return
      socket.removeEventListener('message', receive)
      resolve(response)
    }
    socket.addEventListener('message', receive)
    socket.send(JSON.stringify({type: 'delegate_ai', confirmed: true, lease_ms: value}))
  }), lease_ms)
  await handoffButton.click()
  await expect(page.getByText('AI停止専用の委譲中', {exact: true})).toBeVisible()
  await expect(page.getByRole('button', {name: 'AIへ1秒だけSTOP専用で委譲', exact: true})).toHaveCount(0)
  const delegatedAt = messages.length
  await sleep(180)
  expect(messages.slice(delegatedAt).some(message => message.startsWith('DRIVE '))).toBe(false)

  const beforeIntervention = messages.length
  stopAckDelayMs = 350
  await page.evaluate(() => (window as unknown as {setTestAxes(value: number[]): void}).setTestAxes([0, -0.2, 0, 0]))
  await expect.poll(() => messages.slice(beforeIntervention).includes('STOP')).toBe(true)
  await page.evaluate(() => (window as unknown as {setTestAxes(value: number[]): void}).setTestAxes([0, 0, 0, 0]))
  await expect(page.getByRole('button', {name: 'ARM', exact: true})).toBeDisabled()
  await sleep(150)
  await expect(page.getByRole('button', {name: 'ARM', exact: true})).toBeDisabled()
  await expect.poll(() => page.getByText('AI停止専用の委譲中', {exact: true}).isVisible()).toBe(false)
  await expect(page.getByRole('button', {name: 'ARM', exact: true})).toBeEnabled({timeout: 1500})
  stopAckDelayMs = 0
  expect(messages.slice(beforeIntervention).some(message => message.startsWith('DRIVE '))).toBe(false)

  await page.evaluate(() => (window as unknown as {setTestAxes(value: number[]): void}).setTestAxes([0, 0, 0, 0]))
  await expect(arm).toBeEnabled()
  await arm.click()
  await expect(page.getByText('操縦許可', {exact: true})).toBeVisible()
  // Stay delegated past both the input and drive ACK timeouts, without DRIVE.
  const beforeButton = messages.length
  expect((await delegate(1000)).result).toBe('delegated')
  await sleep(550)
  expect(messages.slice(beforeButton).some(m => /^(STOP|DRIVE|ARM)/.test(m))).toBe(false)
  const sentStops = () => page.evaluate(() => (window as unknown as {trace: {stops: number}}).trace.stops)
  const previousStops = await sentStops()
  stopAckDelayMs = 700
  const pressStart = (pressed: boolean) => page.evaluate(value =>
    (window as unknown as {setStart(value: boolean): void}).setStart(value), pressed)
  await pressStart(true)
  await expect.poll(sentStops, {timeout: 300, intervals: [20]}).toBe(previousStops + 1)
  await pressStart(false)
  await expect.poll(() => messages.slice(beforeButton).includes('STOP')).toBe(true)
  await sleep(560)
  await expect(arm).toBeDisabled()
  await expect(arm).toBeEnabled({timeout: 1500})
  stopAckDelayMs = 0
  await sleep(550) // Drain replies from the bounded automatic retries.

  const rearm = async () => {
    await arm.click()
    await expect(handoffButton).toBeEnabled()
  }
  await rearm()
  const proposal = await delegate(1000)
  expect(proposal.result).toBe('delegated')
  expect(proposal.session).toMatch(/^[0-9]+$/)
  const beforeProposal = messages.length
  await page.evaluate(({session, generation}) => {
    const w = window as unknown as {testOperator: WebSocket; trace: {frame: number}}
    w.testOperator.send(JSON.stringify({type: 'ai_proposal', action: 'stop', id: 'test-stop',
      session, generation, frame: w.trace.frame, expires_in_ms: 300}))
  }, proposal)
  await expect.poll(() => messages.slice(beforeProposal).includes('STOP'), {timeout: 400, intervals: [20]}).toBe(true)
  await expect(arm).toBeEnabled()

  await rearm()
  const beforeSilence = messages.length
  expect((await delegate(1000)).result).toBe('delegated')
  const dropInputs = (drop: boolean) => page.evaluate(value => {
    (window as unknown as {trace: {dropInputs: boolean}}).trace.dropInputs = value
  }, drop)
  await dropInputs(true)
  await expect.poll(() => messages.slice(beforeSilence).includes('STOP'), {timeout: 550, intervals: [20]}).toBe(true)
  await dropInputs(false)
  await expect(arm).toBeEnabled()

  await rearm()
  const beforeVideoLoss = messages.length
  expect((await delegate(1000)).result).toBe('delegated')
  clearInterval(stream)
  await expect.poll(() => messages.slice(beforeVideoLoss).includes('STOP'), {timeout: 650, intervals: [20]}).toBe(true)
  expect(messages.slice(beforeVideoLoss).some(m => m.startsWith('DRIVE '))).toBe(false)
  video(Buffer.from(jpeg, 'base64'))
  await expect(arm).toBeEnabled()

  await rearm()
  const shortLease = messages.length
  expect((await delegate(200)).result).toBe('delegated')
  await expect.poll(() => messages.slice(shortLease).includes('STOP'), {timeout: 550, intervals: [20]}).toBe(true)
  await expect(arm).toBeEnabled()

  await rearm()
  const beforeExpiry = messages.length
  expect((await delegate(1000)).result).toBe('delegated')
  await sleep(850)
  expect(messages.slice(beforeExpiry).some(m => /^(STOP|ARM|DRIVE)/.test(m))).toBe(false)
  await expect.poll(() => messages.slice(beforeExpiry).includes('STOP'), {timeout: 1500}).toBe(true)
  expect(messages.slice(beforeExpiry).some(message => message.startsWith('ARM? '))).toBe(false)

  await expect(arm).toBeEnabled()
  await arm.click()
  await expect(page.getByText('操縦許可', {exact: true})).toBeVisible()
  expect((await delegate(900)).result).toBe('delegated')
  acknowledgeStop = false
  const beforeMissingAck = messages.length
  await page.evaluate(() => (window as unknown as {setTestAxes(value: number[]): void}).setTestAxes([0.2, 0, 0, 0]))
  await expect.poll(() => messages.slice(beforeMissingAck).includes('STOP')).toBe(true)
  await sleep(700)
  await expect(page.getByRole('button', {name: 'ARM', exact: true})).toBeDisabled()
  await expect(page.getByText('STOP応答待ち・再ARM無効', {exact: true})).toBeVisible()
  expect(messages.slice(beforeMissingAck).some(message => message.startsWith('ARM? '))).toBe(false)
  await expect(page.getByRole('button', {name: '設定', exact: true})).toBeEnabled()
  await page.getByRole('button', {name: '設定', exact: true}).click()
  const videoStop = page.locator('#video_stop_ms')
  await expect(videoStop).toBeEnabled()
  await videoStop.focus()
  await page.keyboard.press('ArrowLeft')
  await expect(videoStop).toHaveValue('4900')
  await page.getByRole('button', {name: '基地局に保存', exact: true}).click()
  await expect(page.getByText('基地局に保存しました。次のARMから適用します。', {exact: true})).toBeVisible()
  expect(messages.slice(beforeMissingAck).some(message => message.startsWith('ARM? ') || message.startsWith('DRIVE '))).toBe(false)
  await page.getByRole('button', {name: '自律デモ', exact: true}).click()
  await expect(page.getByText('STOP応答待ち・再ARM無効', {exact: true})).toBeVisible()
  await page.getByRole('button', {name: '操縦', exact: true}).click()
  acknowledgeStop = true
  await page.evaluate(() => (window as unknown as {setTestAxes(value: number[]): void}).setTestAxes([0, 0, 0, 0]))
  const beforeStopRetry = messages.length
  await page.getByRole('button', {name: 'STOP再送', exact: true}).click()
  await expect.poll(() => messages.slice(beforeStopRetry).includes('STOP')).toBe(true)
  await expect(page.getByRole('button', {name: 'ARM', exact: true})).toBeEnabled({timeout: 1500})
  const beforeDisconnect = messages.length
  await page.evaluate(() => (window as unknown as {testOperator: WebSocket}).testOperator.close())
  await expect.poll(() => messages.slice(beforeDisconnect).includes('STOP'), {timeout: 1500}).toBe(true)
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

async function markerOffset(page: Page) {
  return page.locator('.rover-marker').evaluate(marker => {
    const svg = marker.closest('svg')!.getBoundingClientRect()
    const dot = marker.querySelector('circle[r="5"]')!.getBoundingClientRect()
    return Math.hypot(dot.x + dot.width/2 - svg.x - svg.width/2,
      dot.y + dot.height/2 - svg.y - svg.height/2)
  })
}

async function dragMap(page: Page) {
  const map = page.locator('.track')
  await map.scrollIntoViewIfNeeded()
  const box = (await map.boundingBox())!
  await page.mouse.move(box.x + box.width/2, box.y + box.height/2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width/2 + 55, box.y + box.height/2 + 20)
  await page.mouse.up()
}

test('operator navigation separates no fix, course and magnetic heading, expires and exports JSONL', async ({
  page,
}) => {
  test.skip(testArchive)
  await page.goto(origin)
  await japanese(page)
  const path = '/api/v1/navigation'
  for (const suffix of ['', '/logs'])
    expect((await page.request.get(origin + path + suffix)).status()).toBe(403)
  await login(page)
  await page.getByRole('button', { name: 'GPS', exact: true }).click()
  const panel = page.locator('.nav-panel')
  let seq = 0
  let stalled = false
  let disconnected = false
  let fix = false
  const first = messages.length
  const feed = setInterval(() => {
    seq++
    const ms = seq * 100
    const raw = {
      boot: 4,
      seq,
      ms,
      uart: true,
      rx: disconnected ? 1 : ms,
      bytes: 500,
      ubx: seq,
      bad: 0,
      message: 263,
      count: stalled ? 1 : seq,
      diag: stalled ? { ms, frames: seq, tow: 0, epoch: 'repeat', sv: 0, type: 0, flags: 0, valid: 0, invalid_llh: false } : null,
      pvt: disconnected || stalled
        ? null
        : {
            ms,
            tow: ms,
            type: 3,
            ok: fix,
            sv: 12,
            lat: 123456789,
            lon: 100000000 + seq,
            msl: 4321,
            speed: 2000,
            course: 12000000,
            hacc: 1400,
            vacc: 2100,
            utc: [2026, 1, 1, 0, 0, 0],
            valid: 7,
          },
      mag: 'ok',
      mag_ms: ms,
      xyz: [0, -10, 100],
      pwm: [-45, 45],
    }
    udp.send('NAV1 ' + JSON.stringify(raw), 8890, address)
  }, 100)
  try {
    await expect(panel).toContainText('未測位')
    await expect(panel).not.toContainText('12.3456789')
    await panel.getByText('ログ開始').click()
    await expect(panel).toContainText('ログ停止')
    fix = true
    await expect(panel).toContainText('12.3456789')
    await expect(panel).toContainText('120.0°')
    await expect(panel).toContainText('90.0°')
    await expect(panel.locator('svg circle')).toHaveCount(2)
    await expect(panel.locator('svg path[stroke="#64efd8"]')).toHaveAttribute('d', /L/)
    await expect(panel.locator('.map-heading')).toHaveAttribute('transform', 'rotate(90)')
    await expect(panel.locator('.map-course')).toHaveAttribute('transform', 'rotate(120)')
    await dragMap(page)
    await panel.getByText('＋',{exact:true}).click()
    await expect.poll(() => markerOffset(page)).toBeLessThan(1)
    await panel.getByText('地図を拡大').click()
    await dragMap(page)
    await expect.poll(() => markerOffset(page)).toBeGreaterThan(30)
    await panel.getByText('戻る',{exact:true}).click()
    await expect.poll(() => markerOffset(page)).toBeLessThan(1)
    await panel.getByText('地図画像').click()
    await panel.getByLabel('北,西,南,東 (°)').fill('12.346,9.999,12.345,10.001')
    const buffer = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      return canvas.toDataURL().split(',')[1]!
    })
    await panel.locator('input[type=file]').setInputFiles({
      name: 'map.png',
      mimeType: 'image/png',
      buffer: Buffer.from(buffer, 'base64'),
    })
    await expect(panel.locator('svg image')).toHaveAttribute('href', /^blob:/)
    await panel.getByText('ログ停止').click()
    await expect(panel).toContainText('JSONL · 1')
    await panel.getByText('JSONL · 1').click()
    const event = page.waitForEvent('download')
    await panel.getByText(/↓ /).click()
    const log = readFileSync(await (await event).path(), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(log.some((row) => row.gps.fix_valid && row.gps.lat_deg === 12.3456789 && row.pwm[0] === -45)).toBe(
      true,
    )
    expect(log.every((row) => row.gps.fix_valid || row.gps.lat_deg === null)).toBe(true)
    expect(JSON.stringify(await (await page.request.get(origin + '/api/v1/status')).json())).not.toContain(
      '12.3456789',
    )
    stalled = true
    await expect(panel).toContainText('測位更新なし')
    await expect(panel.locator('.rover-marker')).toHaveCount(0)
    await expect(panel).toContainText('SV 0')
    await expect(panel).toContainText('0 · repeat')
    await expect(panel).toContainText('10.0 Hz · 1')
    await expect(panel).not.toContainText('12.3456789')
    await expect(panel).toContainText('90.0°')
    stalled = false
    await expect(panel.locator('.rover-marker')).toBeVisible()
    await expect.poll(() => markerOffset(page)).toBeLessThan(1)
    disconnected = true
    await expect(panel).toContainText('未接続')
    await expect(panel).toContainText('90.0°')
    await expect(panel).not.toContainText('12.3456789')
  } finally {
    clearInterval(feed)
  }
  await expect(panel).toContainText('受信なし')
  await expect(panel).not.toContainText('12.3456789')
  await expect(panel.locator('svg circle')).toHaveCount(0)
  expect(messages.slice(first).some((line) => /^(ARM|DRIVE)/.test(line))).toBe(false)
})

test('map saves one offline area without a fix and only contacts providers on request', async ({ page }) => {
  test.skip(testArchive)
  let downloads = 0,
    tiles = 0
  await page.route('https://overpass-api.de/**', async (route) => {
    downloads++
    const data = new URLSearchParams(route.request().postData()!).get('data')
    expect(data).toContain('way[highway]')
    await route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: {
        elements: [
          {
            tags: { highway: 'primary' },
            geometry: [
              { lat: 51.499, lon: -0.129 },
              { lat: 51.501, lon: -0.125 },
            ],
          },
        ],
      },
    })
  })
  await page.route('https://tile.openstreetmap.org/**', async (route) => {
    tiles++
    await route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    })
  })
  await page.goto(origin)
  await japanese(page)
  await login(page)
  const gps = page.getByRole('button', { name: 'GPS', exact: true })
  await gps.click()
  const panel = page.locator('.nav-panel')
  const settings = panel.locator('.map-source summary')
  await settings.click()
  expect(downloads + tiles).toBe(0)
  await panel.getByLabel('Latitude, Longitude').fill('51.5,-0.127')
  await panel.getByText('地図を保存').click()
  await expect(panel.locator('.saved-area')).toBeVisible()
  await expect(panel.locator('.saved-area path').nth(4)).toHaveAttribute('d', /L/)
  await expect(panel.locator('.track circle')).toHaveCount(0)
  await gps.click()
  await gps.click()
  await expect(panel.locator('.saved-area')).toBeVisible()
  expect(downloads).toBe(1)
  expect(tiles).toBe(0)
  await panel.getByText('地図を拡大').click()
  await expect(panel.locator('.map-expanded')).toBeVisible()
  const area = panel.locator('.saved-area > rect')
  const before = Number(await area.getAttribute('width'))
  await panel.getByText('＋', { exact: true }).click()
  await expect.poll(async () => Number(await area.getAttribute('width'))).toBeCloseTo(before * 2)
  const box = (await panel.locator('.track').boundingBox())!
  await page.mouse.move(box.x + 60, box.y + 60)
  await page.mouse.down()
  await page.mouse.move(box.x + 90, box.y + 60)
  await page.mouse.up()
  await expect(panel.getByText('追従')).toHaveAttribute('aria-pressed', 'false')
  await panel.getByText('追従').click()
  await panel.getByText('戻る', { exact: true }).click()
  await settings.click()
  const online = panel.locator('.map-source input[type=checkbox]')
  await online.check()
  await expect.poll(() => tiles).toBeGreaterThan(0)
  await online.uncheck()
  await panel.getByText('地図を削除').click()
  await expect(panel.locator('.saved-area')).toHaveCount(0)
})

test('RTH preview has no motion authority and live guidance stops on lost GPS', async ({page}) => {
  test.skip(testArchive)
  test.setTimeout(40000)
  const live = process.env.TEST_RTH_LIVE === '1'
  await page.addInitScript(() => {
    const pad = {buttons: {}, id: 'RTH test', connected: true, index: 0, mapping: 'standard', axes: [0,0,0,0]}
    Object.defineProperty(navigator, 'getGamepads', {value: () => [pad]})
  })
  await page.goto(origin)
  await japanese(page)
  const jpeg = await page.evaluate(() => document.createElement('canvas').toDataURL('image/jpeg').split(',')[1])
  video(Buffer.from(jpeg, 'base64'))
  await login(page)
  await page.getByRole('button', {name:'GPS',exact:true}).click()
  const rth = page.locator('.rth')
  const first = messages.length
  let seq = 0, travel = false, east = 0
  const feed = setInterval(() => {
    const ms = ++seq * 100
    const moving = travel && east < 1200
    if (moving) east += 15
    udp.send('NAV1 ' + JSON.stringify({
      boot: 101, seq, ms, uart:true, rx:ms, bytes:seq*100, ubx:seq, bad:0, message:263, count:seq,
      pvt:{ms, tow:ms, type:3,ok:true,sv:12,lat:0,lon:east,msl:0,speed:moving?1500:0,
        course:9000000,hacc:900,vacc:1200,utc:[2026,1,1,0,0,0],valid:7},
      mag:'ok',mag_ms:ms,xyz:[0,100,0],pwm:moving?[22,22]:[0,0],
    }),8890,address)
  },100)
  try {
    await expect(rth).toContainText('SET HOME')
    await sleep(500)
    await rth.getByText('SET HOME').click()
    await expect(rth).toContainText('/10 s')
    await expect(page.locator('.rth-route')).toBeVisible({timeout:13000})
    travel = true
    await rth.getByText('仮想帰還').click({timeout:12000})
    await expect(rth).toContainText('モーター停止')
    await expect(rth).toContainText('THR 0.55')
    expect(messages.slice(first).some(m => /^(ARM|DRIVE)/.test(m))).toBe(false)
    await rth.getByText('CANCEL · STOP').click()
    await page.getByText('地図を拡大').click()
    await dragMap(page)
    await expect.poll(() => markerOffset(page)).toBeGreaterThan(30)
    await page.getByRole('button',{name:'ARM',exact:true}).click()
    await expect(page.locator('.map-expanded')).toHaveCount(0)
    await expect.poll(() => markerOffset(page)).toBeLessThan(1)
    const button = rth.locator('.rth-hold')
    if (!live) {
      await expect(button).toBeDisabled()
      await expect(rth).toContainText('実走行無効')
      return
    }
    await expect(button).toBeEnabled()
    await button.click({delay:300})
    await sleep(300)
    const motion = () => messages.slice(first).some(m => m.startsWith('DRIVE ') && !m.endsWith(' 0 0'))
    expect(motion()).toBe(false)
    await button.hover()
    await page.mouse.down()
    await expect(rth).toContainText('自動帰還中')
    await page.mouse.up()
    await expect.poll(motion).toBe(true)
    clearInterval(feed)
    const index = messages.length
    await expect.poll(() => messages.slice(index).includes('STOP'),{timeout:1500}).toBe(true)
    await sleep(1000)
    const after = messages.slice(index)
    expect(after.slice(after.indexOf('STOP')).some(m => /^(ARM|DRIVE)/.test(m))).toBe(false)
  } finally {
    clearInterval(feed)
    clearInterval(stream)
  }
})

test('compass calibration without GPS blocks ARM, previews and restores station settings', async ({page}) => {
  test.skip(testArchive)
  const start = messages.length
  await page.addInitScript(() => {
    const send = WebSocket.prototype.send
    let frame = 0, tick = 0
    WebSocket.prototype.send = function(data) {
      if (this.url.endsWith('/ws/control') && !('testOperator' in window)) {
        Object.assign(window, {testOperator:this, attemptArm: () => this.send(JSON.stringify({
          type:'input', tick, frame, arm:true, throttle:0, steer:0
        }))})
        this.addEventListener('message', e => {tick = JSON.parse(e.data).tick ?? tick})
      }
      if (this.url.endsWith('/ws/video') && !('testVideo' in window)) {
        Object.assign(window,{testVideo:true})
        this.addEventListener('message', e=>{frame=Number(new DataView(e.data).getBigUint64(0))})
      }
      send.call(this,data)
    }
  })
  await page.goto(origin)
  await japanese(page)
  const jpeg=await page.evaluate(()=>document.createElement('canvas').toDataURL('image/jpeg').split(',')[1])
  video(Buffer.from(jpeg,'base64'))
  await login(page)
  const button=(name:string)=>page.getByRole('button',{name,exact:true})
  await expect(button('GPS')).toBeVisible()
  await button('設定').click()
  const panel=page.locator('.compass')
  let seq=0, rotating=true, moving=false
  const timer=setInterval(()=>{
    const ms=++seq*70
    const a=rotating?2*Math.PI*seq/96:0
    udp.send('NAV1 '+JSON.stringify({
      boot:303,seq,ms,uart:false,rx:0,bytes:0,ubx:0,bad:0,message:0,count:0,pvt:null,
      mag:'ok',mag_ms:ms,xyz:[Math.round(100+600*Math.cos(a)),Math.round(50-300*Math.sin(a)),100],
      pwm:moving?[10,0]:[0,0],
    }),8890,address)
  },70)
  try {
    await button('校正開始').click()
    await expect(button('操縦')).toBeDisabled()
    await expect(button('結果を確認')).toBeDisabled()
    await page.evaluate(()=>{
      const socket=(window as unknown as {testOperator:WebSocket}).testOperator
      socket.send(JSON.stringify({type:'set_home'}))
      socket.send(JSON.stringify({type:'preview'}))
      const target=window as unknown as {attemptArm:()=>void}
      target.attemptArm()
    })
    await expect(button('結果を確認')).toBeEnabled({timeout:13000})
    await button('結果を確認').click()
    rotating=false
    await expect(panel).toContainText('優良')
    await panel.getByLabel('既知の磁気方位').fill('90')
    await sleep(350)
    await button('補正角を計算').click()
    await expect(panel.locator('input[type=number]').first()).toHaveValue('90')
    await panel.getByLabel('磁気偏角').fill('-7.5')
    await panel.getByLabel('時計回り').check()
    await expect(panel).toContainText('82.5°')
    await button('コンパス設定を保存').click()
    await expect(panel).toContainText('基地局に保存しました')
    const saved=()=>JSON.parse(readFileSync(join(scratch,'compass.json'),'utf8')).active
    expect(saved().quality.grade).toBe('Excellent')
    expect(saved().verified).toBe(true)
    expect(saved().declination).toBe(-7.5)
    await button('校正開始').click()
    await expect(button('操縦')).toBeDisabled()
    moving=true
    await expect(panel).toContainText('モーター出力を検出しました')
    moving=false
    expect(saved().verified).toBe(true)
    await button('リセット').click()
    await button('リセットを実行').click()
    await expect(panel).toContainText('品質未確認')
    expect(saved().declination).toBe(null)
    await button('前の設定に戻す').click()
    await button('復元を実行').click()
    await expect(panel).toContainText('優良')
    expect(saved().verified).toBe(true)
    expect(messages.slice(start).some(m=>/^(ARM|DRIVE)/.test(m))).toBe(false)
    await page.setViewportSize({width:390,height:844})
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
  } finally {clearInterval(timer); clearInterval(stream)}
})


test('Observer previews one frame and displays its answer without sending drive commands', async ({page}) => {
  test.skip(!testObserver)
  await page.addInitScript(() => localStorage.setItem('openfpv-video-rotation', '180'))
  await page.goto(origin)
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 32
    const context = canvas.getContext('2d')!
    context.fillStyle = 'blue'
    context.fillRect(0, 0, 32, 32)
    context.fillStyle = 'red'
    context.fillRect(32, 0, 32, 32)
    return canvas.toDataURL('image/jpeg').split(',')[1]
  })
  video(Buffer.from(jpeg, 'base64'))
  await japanese(page)
  await page.getByRole('button', {name: 'Observer', exact: true}).click()
  await expect(page.getByRole('button', {name: '最新画像を取得'})).toBeDisabled()
  await page.getByRole('button', {name: '操縦', exact: true}).click()
  const denied = await page.request.post(origin + '/api/v1/observer/capture', {
    headers: { Origin: origin }, data: { rotated: false, mirrored: false },
  })
  expect(denied.status()).toBe(403)
  await login(page)
  await page.getByRole('button', {name: 'Observer', exact: true}).click()
  const first = messages.length
  await page.getByRole('button', {name: '最新画像を取得'}).click()
  const preview = page.getByRole('img', {name: '送信するカメラ画像'})
  await expect(preview).toBeVisible()
  await expect(preview).toHaveCSS('transform', videoTransform(true, false))
  await page.getByLabel('画像についての質問').fill('青いボールはどこ？')
  const ask = page.getByRole('button', {name: 'この画像で質問する'})
  const submission = page.waitForRequest(origin + '/api/v1/observer/ask')
  await ask.click()
  await expect(page.locator('.observer-answer')).toContainText('右奥に見えます')
  await expect(page.locator('.observer-answer')).toContainText(/質問送信から回答受信まで [0-9.]+ 秒/)
  await expect(ask).toBeDisabled()
  const sent = await submission
  const replay = await page.request.post(sent.url(), {
    headers: { Origin: origin, 'X-OpenFPV-Operator': sent.headers()['x-openfpv-operator'] },
    data: sent.postDataJSON(),
  })
  expect(replay.status()).toBe(410)
  expect(messages.slice(first).some(message => /^(ARM|DRIVE)/.test(message))).toBe(false)
})

test('Observer expires previews, discards cancelled replies and clears stale frames', async ({page}) => {
  test.skip(!testObserver)
  test.setTimeout(55_000)
  await page.goto(origin)
  await japanese(page)
  await login(page)
  await page.getByRole('button', {name: 'Observer', exact: true}).click()
  const first = messages.length
  const image = await page.evaluate(() => document.createElement('canvas').toDataURL('image/jpeg').split(',')[1])
  video(Buffer.from(image, 'base64'))
  const capture = page.getByRole('button', {name: '最新画像を取得'})
  const ask = page.getByRole('button', {name: 'この画像で質問する'})
  const preview = page.getByRole('img', {name: '送信するカメラ画像'})
  await capture.click()
  await expect(page.getByText(/ブラウザ受信/)).toBeVisible()
  await expect(page.getByText(/送信期限まで約/)).toBeVisible()
  await page.getByLabel('画像についての質問').fill('試験')
  await expect(ask).toBeEnabled()
  await expect(page.getByText(/画像の期限が切れました/)).toBeVisible({timeout: 33000})
  await expect(ask).toBeDisabled()
  await capture.click()
  await expect(ask).toBeEnabled()
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/v1/observer/ask', async route => {
    await wait
    await route.fulfill({json: {answer: '古い回答'}})
  })
  await ask.click()
  await page.getByRole('button', {name: '回答待ちを取り消す'}).click()
  await expect(page.getByText(/回答待ちを取り消しました/)).toBeVisible()
  await expect(ask).toBeDisabled()
  release()
  await capture.click()
  await expect(ask).toBeEnabled()
  await expect(page.locator('.observer-answer')).toHaveCount(0)
  clearInterval(stream)
  await sleep(700)
  await capture.click()
  await expect(page.getByText('新しい映像がありません。')).toBeVisible()
  await expect(preview).toHaveCount(0)
  expect(messages.slice(first).some(message => /^(ARM|DRIVE)/.test(message))).toBe(false)
})

test('Observer keeps GPS live during a plant question and omits telemetry from the request', async ({page}) => {
  test.skip(!testObserver)
  await page.setViewportSize({width: 390, height: 844})
  await page.addInitScript(() => localStorage.setItem('openfpv-video-rotation', '180'))
  await page.goto(origin)
  await japanese(page)
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 32
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = 'blue'
    ctx.fillRect(0, 0, 32, 32)
    ctx.fillStyle = 'red'
    ctx.fillRect(32, 0, 32, 32)
    return canvas.toDataURL('image/jpeg').split(',')[1]
  })
  video(Buffer.from(jpeg, 'base64'))
  await login(page)
  await page.getByRole('button', {name: 'Observer', exact: true}).click()
  const panel = page.locator('.observer-nav')
  let seq = 0, fix = false, satellites = 8
  const first = messages.length
  const feed = setInterval(() => {
    const ms = ++seq * 100
    udp.send('NAV1 ' + JSON.stringify({
      boot: 301, seq, ms, uart:true, rx:ms, bytes:seq*100, ubx:seq, bad:0, message:263, count:seq,
      pvt:{ms,tow:ms,type:3,ok:fix,sv:satellites,lat:123456789,lon:100000000,msl:0,speed:0,
        course:0,hacc:1400,vacc:2000,utc:[2026,1,1,0,0,0],valid:7},
      mag:'ok',mag_ms:ms,xyz:[0,-10,100],pwm:[0,0],
    }),8890,address)
  },100)
  try {
    await expect(panel).toContainText('未測位')
    await page.getByRole('button', {name:'最新画像を取得'}).click()
    await page.getByRole('button', {name:'観葉植物の質問例'}).click()
    await expect(page.getByLabel('画像についての質問')).toHaveValue(/鉢の中心/)
    fix = true
    await expect(panel).toContainText('測位有効')
    await expect(panel).toContainText('1.4 m')
    // The compass calibration test can leave a calibrated heading in this station.
    const nav = await page.waitForResponse(origin + '/api/v1/navigation')
    const heading = (await nav.json()).sample.magnetic_deg
    expect(Number.isFinite(heading)).toBe(true)
    await expect(panel).toContainText(heading.toFixed(1) + '°')
    await expect(panel).not.toContainText('12.3456789')
    const details = panel.getByText('地図と現在地', {exact:true})
    await details.click()
    await expect(panel.locator('.nav-coord')).toContainText('12.3456789')
    await expect(panel.locator('.field-map')).toBeVisible()
    await details.click()
    await expect(panel.locator('.field-map')).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    const sent = page.waitForRequest(origin + '/api/v1/observer/ask')
    await page.getByRole('button', {name:'この画像で質問する'}).click()
    expect(Object.keys((await sent).postDataJSON()).sort()).toEqual(['id','language','question'])
    await expect(page.locator('.observer-answer')).toContainText('右奥に見えます')
    satellites = 11
    await expect(panel).toContainText('SV 11')
    clearInterval(feed)
    await expect(panel).toContainText('受信なし')
    await expect(panel).not.toContainText('1.4 m')
    await expect(panel).not.toContainText('°')
    await expect(page.locator('.observer-answer')).toBeVisible()
    expect(messages.slice(first).some(message => /^(ARM|DRIVE)/.test(message))).toBe(false)
  } finally { clearInterval(feed); clearInterval(stream) }
})

test('GPS stays visible before login and Japanese IME composition works before capture', async ({page}) => {
  test.skip(!testObserver)
  await page.setViewportSize({width:1366,height:768})
  await page.goto(origin)
  await japanese(page)
  const gps = page.getByRole('button', {name:'GPS',exact:true})
  await expect(gps).toBeInViewport({ratio:1})
  await gps.click()
  await expect(page.getByText('GPSを表示するには操縦権を取得してください。')).toBeVisible()
  await expect(page.locator('.nav-panel')).toHaveCount(0)
  await login(page)
  await expect(page.locator('.nav-panel')).toBeInViewport()
  await expect(page.getByRole('button', {name:'STOP',exact:true})).toBeInViewport({ratio:1})
  await gps.click()
  await page.getByRole('button', {name:'Observer',exact:true}).click()
  const input = page.getByLabel('画像についての質問')
  await expect(input).toBeInViewport({ratio:1})
  const session = await page.context().newCDPSession(page)
  const requests: string[] = []
  page.on('request', r => { if (r.url().includes('/observer/')) requests.push(r.url()) })
  await input.focus()
  await session.send('Input.imeSetComposition', {text:'にほんご', selectionStart:4, selectionEnd:4})
  await session.send('Input.insertText', {text:'日本語'})
  await expect(input).toHaveValue('日本語')
  await page.keyboard.press('Enter')
  await expect(input).toHaveValue('日本語\n')
  await expect(page.getByRole('button', {name:'この画像で質問する'})).toBeDisabled()
  expect(requests).toEqual([])
})

test('Watch requires consent, respects its budget and records a local finding', async ({page}) => {
  test.skip(!testObserver)
  await page.goto(origin)
  await japanese(page)
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 240
    return canvas.toDataURL('image/jpeg').split(',')[1]
  })
  video(Buffer.from(jpeg, 'base64'))
  await login(page)
  await page.getByRole('button', {name:'Observer', exact:true}).click()
  await page.getByRole('button', {name:'監視', exact:true}).click()
  let seq = 0
  const push = () => {
    const ms = ++seq * 100
    udp.send('NAV1 ' + JSON.stringify({
      boot: 404, seq, ms, uart:true, rx:ms, bytes:seq*100, ubx:seq, bad:0, message:263, count:seq,
      pvt:{ms,tow:ms,type:3,ok:true,sv:9,lat:123456789,lon:100000000,msl:0,speed:0,
        course:0,hacc:1400,vacc:2000,utc:[2026,1,1,0,0,0],valid:7},
      mag:'ok',mag_ms:ms,xyz:[0,-10,100],pwm:[0,0],
    }),8890,address)
  }
  const feed = setInterval(push, 200)
  const asks: Record<string, unknown>[] = []
  page.on('request', request => {
    if (request.url().endsWith('/observer/ask')) asks.push(request.postDataJSON())
  })
  const first = messages.length
  try {
    await expect(page.locator('.observer-nav')).toContainText('測位有効')
    await page.getByLabel('観察条件').fill('鉢植えが見えたら記録')
    await page.getByLabel('送信画像のサイズ').selectOption('120')
    await page.getByLabel('最大照会回数').selectOption('1')
    const start = page.getByRole('button', {name:'監視開始', exact:true})
    await expect(start).toBeDisabled()
    expect(asks).toHaveLength(0)
    await page.getByRole('checkbox', {name:/静止画と条件/}).check()
    await start.click()
    await expect(page.getByText('監視の上限に達しました。')).toBeVisible()
    const card = page.locator('.watch-entry')
    await expect(card).toContainText('条件に一致')
    await expect(page.locator('.watch-match')).toContainText('右奥に見えます')
    await expect(card).toContainText('12.345679, 10.000000')
    await expect(card.locator('img')).toBeVisible()
    await page.getByText('発見地点の地図').click()
    await expect(page.locator('.field-map')).toBeVisible()
    expect(asks).toHaveLength(1)
    expect(Object.keys(asks[0]!).sort()).toEqual(['id','language','question','watch_height'])
    expect(asks[0]!.watch_height).toBe(120)
    expect(messages.slice(first).some(message => /^(ARM|DRIVE)/.test(message))).toBe(false)
    await page.reload()
    await page.getByRole('button', {name:'Observer', exact:true}).click()
    await page.getByRole('button', {name:'監視', exact:true}).click()
    await expect(card).toContainText('右奥に見えます')
    expect(asks).toHaveLength(1)
  } finally { clearInterval(feed); clearInterval(stream) }
})

test('Watch skips duplicate scenes, reacts to change and pauses when video stops', async ({page}) => {
  test.skip(!testObserver)
  await page.goto(origin)
  await japanese(page)
  test.setTimeout(65_000)
  async function scene(change: boolean) {
    const jpeg = await page.evaluate(change => {
      const canvas = document.createElement('canvas')
      canvas.width = 320
      canvas.height = 240
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = 'white'
      ctx.fillRect(0, 0, 320, 240)
      if (change) {
        ctx.fillStyle = 'black'
        ctx.fillRect(0, 0, 160, 240)
      }
      return canvas.toDataURL('image/jpeg').split(',')[1]
    }, change)
    video(Buffer.from(jpeg, 'base64'))
  }
  await scene(false)
  await login(page)
  await page.getByRole('button', {name:'Observer', exact:true}).click()
  await page.getByRole('button', {name:'監視', exact:true}).click()
  await page.getByLabel('観察条件').fill('鉢植えが見えたら記録')
  await page.getByLabel('送信画像のサイズ').selectOption('120')
  await page.getByRole('checkbox', {name:/静止画と条件/}).check()
  const count = page.locator('.watch-entry')
  let attempts = 0
  page.on('request', request => {
    if (request.url().endsWith('/observer/ask')) attempts++
  })
  const sample = () => page.waitForResponse(r => r.url().endsWith('/observer/capture') && r.ok())
  try {
    await page.getByRole('button', {name:'監視開始', exact:true}).click()
    await expect(count).toHaveCount(1)
    await sleep(31_000)
    await sample()
    await expect(page.getByText('映像の変化を確認中です。')).toBeVisible()
    expect(attempts).toBe(1)
    await scene(true)
    await sleep(250)
    await sample()
    await sample()
    await expect(count).toHaveCount(2)
    clearInterval(stream)
    await sleep(650)
    await expect(page.getByRole('button', {name:'監視を再開'})).toBeVisible({timeout:7000})
    await scene(true)
    await expect(page.getByRole('button', {name:'監視を再開'})).toBeEnabled()
    expect(attempts).toBe(2)
    await page.getByRole('button', {name:'監視終了'}).click()
    await expect(page.getByText('監視を終了しました。')).toBeVisible()
    await sleep(2500)
    expect(attempts).toBe(2)
  } finally { clearInterval(stream) }
})
