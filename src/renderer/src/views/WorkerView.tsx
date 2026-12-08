import { useEffect, useRef, useState } from 'react'
import { type RecordingState } from '@shared/ipc'
import { startMic, type MicHandle } from '../audio'
import { playSE } from '../lib/sound'

/** 非表示ワーカー。main からの指示でマイクを制御し、PCM を送る。 */
export function WorkerView() {
  const micRef = useRef<MicHandle | null>(null)
  const startingRef = useRef(false)
  /**
   * main が今マイクを動かしたいか。マイクは接続を待たずに起動するので、起動の途中で
   * 停止が届くことがある。そのときは起動し終えた時点で止める
   */
  const wantedRef = useRef(false)
  const prevStateRef = useRef<RecordingState>('idle')
  const [state, setState] = useState<RecordingState>('idle')

  useEffect(() => {
    const offState = window.api.onState((p) => {
      const prev = prevStateRef.current
      // 開始音: recording 遷移時 / 終了音: idle 復帰時
      if (p.state === 'recording' && prev !== 'recording') void playSE('start')
      else if (p.state === 'idle' && (prev === 'recording' || prev === 'finalizing')) void playSE('stop')
      prevStateRef.current = p.state
      setState(p.state)
    })
    const offToggle = window.api.onToggle(async (active) => {
      wantedRef.current = active
      if (active) {
        if (micRef.current || startingRef.current) return
        startingRef.current = true
        try {
          const cfg = await window.api.getConfig()
          const mic = await startMic(
            // 停止後（audio:end の後）に PCM を送らない
            (buf) => {
              if (wantedRef.current) window.api.sendPcm(buf)
            },
            cfg.microphoneDeviceId || undefined
          )
          if (!wantedRef.current) {
            // 起動している間に停止された（停止時の audio:end は送信済み）
            mic.stop()
            return
          }
          micRef.current = mic
          if (mic.usedFallback) {
            // 設定クリア失敗は録音継続を妨げない（次回もフォールバックで動作する）
            try {
              await window.api.setConfig({ microphoneDeviceId: '' })
            } catch (err) {
              console.warn('無効なマイク設定のクリアに失敗:', err)
            }
          }
        } catch (err) {
          const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
          console.error('マイク取得に失敗:', err)
          window.api.reportAudioError(detail)
        } finally {
          startingRef.current = false
        }
      } else {
        micRef.current?.stop()
        micRef.current = null
        // PCM と同じ経路で送るので、main には最後の PCM の後に届く（main はこれを合図に commit する）
        window.api.sendAudioEnd()
      }
    })
    window.api.rendererReady()
    return () => {
      offState()
      offToggle()
    }
  }, [])

  return (
    <div className="worker">
      kotodama worker — <span>{state}</span>
    </div>
  )
}
