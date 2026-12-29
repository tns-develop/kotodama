import { contextBridge, ipcRenderer } from 'electron'
import {
  AgentBridgeStatus,
  AppConfig,
  CorrectionProgress,
  IPC,
  KotodamaApi,
  LoginItemState,
  LongRecordingAction,
  MacPermissionStatus,
  OverlayNotice,
  RecordingStatePayload,
  SetConfigResult,
  ToggleRecordingPayload
} from '@shared/ipc'
import type { HistoryListPayload, RetranscribeResult } from '@shared/history'
import type { LearningSummary } from '@shared/learning'
import type { ProjectFolderStatus } from '@shared/project'
import type { RecentApp } from '@shared/profiles'

/**
 * IPC リスナーを登録し、解除関数を返す。StrictMode の二重マウントや再レンダーで
 * リスナーが多重登録され、delta が二重連結されるのを防ぐ。
 */
function listen<T>(channel: string, cb: (arg: T) => void): () => void {
  const handler = (_e: Electron.IpcRendererEvent, arg: T): void => cb(arg)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: KotodamaApi = {
  platform: process.platform,
  onToggle: (cb) =>
    listen<ToggleRecordingPayload>(IPC.recordingToggle, (payload) => cb(payload.active)),
  onState: (cb) => listen<RecordingStatePayload>(IPC.recordingState, (payload) => cb(payload)),
  onTranscript: (cb) => listen<string>(IPC.transcriptText, (text) => cb(text)),
  onClips: (cb) => listen<number>(IPC.clipCount, (count) => cb(count)),
  onProject: (cb) => listen<string>(IPC.projectName, (name) => cb(name)),
  onSegmentFailures: (cb) => listen<number>(IPC.segmentFailures, (count) => cb(count)),
  onNotice: (cb) => listen<OverlayNotice | null>(IPC.overlayNotice, (notice) => cb(notice)),
  onHistory: (cb) => listen<HistoryListPayload>(IPC.historyChanged, (payload) => cb(payload)),
  onLevel: (cb) => listen<number>(IPC.recordingLevel, (level) => cb(level)),
  onProgress: (cb) => listen<CorrectionProgress | null>(IPC.recordingProgress, (progress) => cb(progress)),
  sendPcm: (buf) => ipcRenderer.send(IPC.audioPcm, buf),
  sendAudioEnd: () => ipcRenderer.send(IPC.audioEnd),
  reportAudioError: (message) => ipcRenderer.send(IPC.audioError, message),
  rendererReady: () => ipcRenderer.send(IPC.rendererReady),
  getConfig: () => ipcRenderer.invoke(IPC.getConfig) as Promise<AppConfig>,
  setConfig: (config) => ipcRenderer.invoke(IPC.setConfig, config) as Promise<SetConfigResult>,
  hasApiKey: () => ipcRenderer.invoke(IPC.hasApiKey) as Promise<boolean>,
  saveApiKey: (key) => ipcRenderer.invoke(IPC.saveApiKey, key) as Promise<boolean>,
  openSettings: () => ipcRenderer.send(IPC.openSettings),
  closeSettings: () => ipcRenderer.send(IPC.closeSettings),
  getMacPermissions: () =>
    ipcRenderer.invoke(IPC.permissionsGetStatus) as Promise<MacPermissionStatus | null>,
  openMacPrivacyPane: (kind) =>
    ipcRenderer.invoke(IPC.permissionsOpenPane, kind) as Promise<void>,
  requestMicAccess: () => ipcRenderer.invoke(IPC.permissionsRequestMic) as Promise<boolean>,
  relaunchApp: () => ipcRenderer.invoke(IPC.permissionsRelaunch) as Promise<void>,
  resetMacPermissions: () => ipcRenderer.invoke(IPC.permissionsReset) as Promise<void>,
  respondLongRecording: (action: LongRecordingAction) =>
    ipcRenderer.send(IPC.longRecordingResponse, action),
  getLearning: () => ipcRenderer.invoke(IPC.learningSummary) as Promise<LearningSummary>,
  dismissLearned: (from, to) =>
    ipcRenderer.invoke(IPC.learningDismiss, from, to) as Promise<LearningSummary>,
  clearLearning: () => ipcRenderer.invoke(IPC.learningClear) as Promise<LearningSummary>,
  pickProjectFolder: () => ipcRenderer.invoke(IPC.projectPickFolder) as Promise<string | null>,
  inspectProjectFolder: (folder) =>
    ipcRenderer.invoke(IPC.projectInspect, folder) as Promise<ProjectFolderStatus>,
  getHistory: () => ipcRenderer.invoke(IPC.historyList) as Promise<HistoryListPayload>,
  deleteHistory: (id) => ipcRenderer.invoke(IPC.historyDelete, id) as Promise<HistoryListPayload>,
  clearHistory: () => ipcRenderer.invoke(IPC.historyClear) as Promise<HistoryListPayload>,
  copyHistory: (id, which) => ipcRenderer.invoke(IPC.historyCopy, id, which) as Promise<boolean>,
  retranscribeHistory: (id) =>
    ipcRenderer.invoke(IPC.historyRetranscribe, id) as Promise<RetranscribeResult>,
  openHistory: () => ipcRenderer.send(IPC.historyOpen),
  getTranslation: () => ipcRenderer.invoke(IPC.translationGet) as Promise<string>,
  onTranslation: (cb) => listen<string>(IPC.translationChanged, (text) => cb(text)),
  getLoginItem: () => ipcRenderer.invoke(IPC.loginItemGet) as Promise<LoginItemState>,
  getRecentApps: () => ipcRenderer.invoke(IPC.recentApps) as Promise<RecentApp[]>,
  getAgentStatus: () => ipcRenderer.invoke(IPC.agentStatus) as Promise<AgentBridgeStatus>,
  copyAgentSnippet: () => ipcRenderer.invoke(IPC.agentCopySnippet) as Promise<boolean>,
  testAgentBridge: () => ipcRenderer.invoke(IPC.agentTest) as Promise<void>
}

contextBridge.exposeInMainWorld('api', api)
