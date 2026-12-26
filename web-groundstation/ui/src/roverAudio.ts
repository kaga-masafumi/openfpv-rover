// Route only the rover's PCM stream into the recording, never to the speakers.
export function attachRoverAudio(stream: MediaStream, key: string, report: (text: string) => void) {
  const context = new AudioContext()
  let socket: WebSocket | undefined
  let timer = 0
  let reconnect = 0
  let activeKey: string | undefined
  let closed = false
  function close() {
    if (closed) return
    closed = true
    window.clearTimeout(reconnect)
    window.clearInterval(timer)
    socket?.close()
    void context.close()
  }
  try {
    const output = context.createMediaStreamDestination()
    for (const track of output.stream.getAudioTracks()) stream.addTrack(track)
    function connect(token: string) {
      if (closed || token !== activeKey) return
      const ws = new WebSocket('wss://' + location.host + '/ws/audio')
      socket = ws
      ws.binaryType = 'arraybuffer'
      ws.onopen = () => { if (!closed && socket === ws) ws.send(token) }
      let previous: number | undefined
      let next = 0
      let received = -Infinity
      report('車体マイク接続中')
      ws.onmessage = ({ data }) => {
        if (closed || ws !== socket || !(data instanceof ArrayBuffer) || data.byteLength !== 644) return
        const view = new DataView(data)
        const sequence = view.getUint32(0, true)
        const delta = previous == null ? 1 : (sequence - previous) >>> 0
        if (delta === 0 || (delta > 0x7fffffff && performance.now() - received < 500)) return
        previous = sequence
        received = performance.now()
        const now = context.currentTime
        next += (delta - 1) * 0.02
        if (next < now || delta > 10) next = now + 0.06
        if (next > now + 0.18) return
        const buffer = context.createBuffer(1, 320, 16000)
        const pcm = buffer.getChannelData(0)
        for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(4 + i * 2, true) / 32768
        const source = context.createBufferSource()
        source.buffer = buffer
        source.connect(output)
        source.start(next)
        next += buffer.duration
      }
      timer = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send('recording')
        report(performance.now() - received < 500 && context.state === 'running'
          ? '車体マイク録音中' : '車体音声なし・映像録画中')
      }, 500)
      ws.onclose = () => {
        if (!closed && socket === ws) {
          window.clearInterval(timer)
          report('車体マイク切断・映像録画中')
          reconnect = window.setTimeout(() => connect(token), 1500)
        }
      }
    }
    function update(token?: string) {
      if (closed || activeKey === token) return
      activeKey = token
      window.clearInterval(timer)
      window.clearTimeout(reconnect)
      socket?.close()
      socket = undefined
      if (token) connect(token)
      else report('車体マイク切断・映像録画中')
    }
    update(key)
    void context.resume().catch(() => {
      if (closed) return
      close()
      report('車体音声を開始できません・映像録画中')
    })
    return { close, update }
  } catch (error) {
    close()
    throw error
  }
}
