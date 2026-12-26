import { attachRoverAudio } from './roverAudio'
import { useCallback, useEffect, useRef, useState } from 'react'

const RECORDING_LIMIT = 256 * 1024 * 1024

type Recording = {
  audio?: ReturnType<typeof attachRoverAudio>
  timer: number
  dirty: boolean
  recorder: MediaRecorder
}

function recordingType() {
  if (typeof MediaRecorder === 'undefined' || !HTMLCanvasElement.prototype.captureStream) return undefined
  return ['video/webm;codecs=vp8', 'video/webm'].find(type => MediaRecorder.isTypeSupported(type))
}

function copyFrame(context: CanvasRenderingContext2D, source: HTMLCanvasElement, rotated: boolean, mirrored: boolean) {
  const { width, height } = context.canvas
  const flipX = rotated !== mirrored
  context.setTransform(flipX ? -1 : 1, 0, 0, rotated ? -1 : 1, flipX ? width : 0, rotated ? height : 0)
  context.drawImage(source, 0, 0, width, height)
}

export function useVideoRecording(
  orientation: { current: { rotated: boolean; mirrored: boolean } }, sessionKey?: string,
) {
  const [mimeType] = useState(recordingType)
  const [audioStatus, setAudioStatus] = useState('')
  const [phase, setPhase] = useState<'idle' | 'recording' | 'finishing'>('idle')
  const [download, setDownload] = useState<{ url: string; filename: string } | null>(null)
  const [message, setMessage] = useState('')
  const current = useRef<Recording | null>(null)
  const downloadUrl = useRef<string | null>(null)

  useEffect(() => () => {
    const recording = current.current
    current.current = null
    if (recording) {
      window.clearInterval(recording.timer)
      recording.audio?.close()
      if (recording.recorder.state !== 'inactive') recording.recorder.stop()
      recording.recorder.stream.getTracks().forEach(track => track.stop())
    }
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current)
  }, [])

  function start(source: HTMLCanvasElement, rotated: boolean, mirrored: boolean, audioKey?: string) {
    if (!mimeType || current.current) return
    const canvas = document.createElement('canvas')
    canvas.width = source.width
    canvas.height = source.height
    const context = canvas.getContext('2d')
    if (!context) {
      setMessage('録画用の映像を準備できませんでした。')
      return
    }

    const chunks: Blob[] = []
    let size = 0
    let stream: MediaStream | undefined
    let audio: Recording['audio']
    setMessage('')
    try {
      stream = canvas.captureStream(20)
      const type = audioKey ? 'video/webm;codecs=vp8,opus' : mimeType
      if (audioKey) audio = attachRoverAudio(stream, audioKey, setAudioStatus)
      const recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 2_500_000 })
      const recording = { recorder, audio, timer: 0, dirty: false }
      const timestamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-')
      const filename = 'openfpv-' + timestamp + 'Z.webm'
      recorder.ondataavailable = event => {
        if (current.current !== recording || event.data.size === 0) return
        chunks.push(event.data)
        size += event.data.size
        if (size >= RECORDING_LIMIT && recorder.state === 'recording') {
          setMessage('保存サイズの上限に達したため、録画を停止しました。')
          setPhase('finishing')
          recorder.stop()
        }
      }
      recorder.onerror = () => {
        if (current.current === recording) setMessage('録画中にエラーが発生しました。')
      }
      recorder.onstop = () => {
        window.clearInterval(recording.timer)
        audio?.close()
        recorder.stream.getTracks().forEach(track => track.stop())
        if (current.current !== recording) return
        current.current = null
        setAudioStatus('')
        setPhase('idle')
        if (chunks.length === 0) {
          setMessage('録画できた映像がありません。')
          return
        }
        if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current)
        const url = URL.createObjectURL(new Blob(chunks, { type }))
        downloadUrl.current = url
        setDownload({ url, filename })
      }
      recorder.start(1000)
      copyFrame(context, source, rotated, mirrored)
      recording.timer = window.setInterval(() => {
        if (!recording.dirty || recorder.state !== 'recording') return
        recording.dirty = false
        const settings = orientation.current
        copyFrame(context, source, settings.rotated, settings.mirrored)
      }, 50)
      current.current = recording
      setPhase('recording')
    } catch {
      audio?.close()
      setAudioStatus('')
      stream?.getTracks().forEach(track => track.stop())
      setMessage('録画を開始できませんでした。')
    }
  }

  function stop() {
    const recorder = current.current?.recorder
    if (recorder?.state !== 'recording') return
    setPhase('finishing')
    recorder.stop()
  }

  const draw = useCallback(() => {
    if (current.current) current.current.dirty = true
  }, [])

  useEffect(() => {
    current.current?.audio?.update(sessionKey)
  }, [sessionKey])

  const supportsAudio = !!mimeType && typeof AudioContext !== 'undefined'
    && MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
  return { supportsAudio, audioStatus, supported: mimeType !== undefined, phase, download, message, start, stop, draw }
}
