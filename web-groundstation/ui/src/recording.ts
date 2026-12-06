import { useCallback, useEffect, useRef, useState } from 'react'

const RECORDING_LIMIT = 256 * 1024 * 1024

type Recording = {
  recorder: MediaRecorder
  context: CanvasRenderingContext2D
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

export function useVideoRecording() {
  const [mimeType] = useState(recordingType)
  const [phase, setPhase] = useState<'idle' | 'recording' | 'finishing'>('idle')
  const [download, setDownload] = useState<{ url: string; filename: string } | null>(null)
  const [message, setMessage] = useState('')
  const current = useRef<Recording | null>(null)
  const downloadUrl = useRef<string | null>(null)

  useEffect(() => () => {
    const recording = current.current
    current.current = null
    if (recording) {
      if (recording.recorder.state !== 'inactive') recording.recorder.stop()
      recording.recorder.stream.getTracks().forEach(track => track.stop())
    }
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current)
  }, [])

  function start(source: HTMLCanvasElement, rotated: boolean, mirrored: boolean) {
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
    setMessage('')
    try {
      stream = canvas.captureStream(30)
      const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000 })
      const recording = { recorder, context }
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
        recorder.stream.getTracks().forEach(track => track.stop())
        if (current.current !== recording) return
        current.current = null
        setPhase('idle')
        if (chunks.length === 0) {
          setMessage('録画できた映像がありません。')
          return
        }
        if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current)
        const url = URL.createObjectURL(new Blob(chunks, { type: mimeType }))
        downloadUrl.current = url
        setDownload({ url, filename })
      }
      recorder.start(1000)
      copyFrame(context, source, rotated, mirrored)
      current.current = recording
      setPhase('recording')
    } catch {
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

  const draw = useCallback((source: HTMLCanvasElement, rotated: boolean, mirrored: boolean) => {
    const recording = current.current
    if (recording?.recorder.state === 'recording') copyFrame(recording.context, source, rotated, mirrored)
  }, [])

  return { supported: mimeType !== undefined, phase, download, message, start, stop, draw }
}
