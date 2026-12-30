# kotodama 引き継ぎ資料（2026-06-17）

次の LLM / 開発者向け。設計の正本は [rule.md](./rule.md)。本書は**実装済みの現状・デバッグで判明した差分・未着手の改善**をまとめる。

---

## 1. プロジェクト概要

| 項目 | 内容 |
| --- | --- |
| **リポジトリ名** | `kotodama` |
| **目的** | ホットキーで録音トグル → 話す → **現在フォーカス中アプリのカーソル位置**に文字起こしを貼り付ける |
| **スタック** | TypeScript + Electron（electron-vite + React） |
| **STT モデル** | OpenAI Realtime API `gpt-realtime-whisper`（$0.017/分、Tier 1 以上必須） |
| **現状** | **MVP 動作確認済み**（macOS、開発モード `npm run dev`）。音声入力→文字起こし→貼り付けまで到達 |

**2026-07 メモ**: OpenAI が `gpt-realtime-2.1` / `gpt-realtime-2.1-mini`（speech-to-speech 音声エージェント）を発表したが、kotodama の transcription 経路（`intent=transcription` + `gpt-realtime-whisper`）は変更なし。2.1 系は将来の voice-to-action 候補であり、現行 STT 本線の差し替え対象ではない。詳細は [rule.md](./rule.md) §1。

**最新コミット（執筆時点）**: `219ed86` — 「とりあえず音声入力できるところまで進んだので一旦コミット」

---

## 2. 設計（rule.md）からの主な差分

rule.md のコード例は **Beta API 時代の記述**が残っている。実装は **GA Realtime API** に合わせてある。

| 項目 | rule.md（旧/参考） | 実装（現行） |
| --- | --- | --- |
| リポジトリ名 | `whisper-anywhere` | **`kotodama`** |
| WebSocket 接続 | renderer 直結 or subprotocol | **main で `ws` + `Authorization` ヘッダ**（セキュア構成） |
| `OpenAI-Beta` ヘッダ | `realtime=v1` を送る例あり | **送らない**（送ると Beta 廃止エラー） |
| `session.update` | フラット `input_audio_format` 等 | **ネスト `audio.input.format` / `audio.input.transcription`** |
| `turn_detection` | 言及少 | **`null` + 手動 `input_audio_buffer.commit`**。gpt-live-transcribe は turn_detection 非対応（`Turn detection is not supported for this transcription model.`）。区間の区切りはアプリ側の無音検出で commit する |
| 音声取得 | renderer | renderer（**PCM を IPC で main へ**） |
| エラー表示 | なし | 端末ログ + 浮遊ピルに `message` 表示 |

---

## 3. アーキテクチャ（セキュア構成）

```
globalShortcut (main)
    → toggleRecording
    → ws 接続 (main/realtime.ts) ← Authorization: Bearer
    → recordingToggle IPC → worker renderer
        → getUserMedia + AudioWorklet → PCM16 24kHz mono
        → audio:pcm IPC → main → input_audio_buffer.append
    → delta/completed 受信
    → completed → text-injector (clipboard + nut.js Cmd/Ctrl+V)
```

### ウィンドウ構成

| ウィンドウ | 役割 | hash |
| --- | --- | --- |
| worker | 非表示。マイク取得・PCM 送信 | （なし） |
| overlay | 録音中の浮遊ピル（delta プレビュー）。録音の外では知らせ（文字起こしし直しの結果など）も出す | `#overlay` |
| settings | 設定（左サイドバーでカテゴリを切り替え） | `#settings` |
| history | 結果の履歴（トレイの「最近の結果」→「履歴を開く…」、設定の「一般」→「履歴を開く…」） | `#history` |

### 主要ファイル

```
src/
├── main/
│   ├── index.ts          # Tray, globalShortcut, IPC 配線
│   ├── recording.ts      # 録音ライフサイクル (startRecording / stopRecording / teardownSession)
│   ├── realtime.ts       # GptRealtimeWhisperAdapter (SttAdapter IF)
│   ├── text-injector.ts  # clipboard + Cmd/Ctrl+V で貼り付け
│   ├── keyboard.ts       # nut.js キー送出の共通化 (text-injector / selection / voice-fix)。送ったキーを直近 1 秒だけ覚える
│   ├── selection.ts      # 選択テキスト検出（音声編集モード判定）
│   ├── voice-edit.ts     # 選択テキストの書き換え・直前に貼った文の直し (gpt-5.4-nano)
│   ├── voice-fix.ts      # 貼ったあとに声で直す（感動 C の試作）。貼った文を覚え、貼ったあとの操作を見て、取り消してから貼り直す
│   ├── global-keys.ts    # uiohook。Control ダブルタップ・Control 1 回（声で直す）・長押し録音・止めるときの Shift・貼ったあとのキーとクリックの知らせ
│   ├── hotkeys.ts / key-match.ts  # ホットキー 4 つ（録音・最後の結果・声で直す・止めて送信）と長押しの登録 / ホットキーの書き方と見えた打鍵の照らし合わせ
│   ├── chat.ts           # Chat Completions 共通呼び出し (post-process / voice-edit)
│   ├── term-learning.ts  # 使うほど言葉を覚える（補正の前後の差から直し方を記録し、辞書の候補にする）
│   ├── front-app.ts      # 前面のアプリ（lsappinfo）とウィンドウ名（AX を JXA から）。macOS だけ
│   ├── project-terms.ts  # 前面のエディタで開いているプロジェクトのファイル名を集め、AI 補正に渡す
│   ├── clipboard-watch.ts / clip-refs.ts  # 録音中のコピーを文に添える（感動 A の試作）
│   ├── history.ts        # 結果の履歴と失敗した録音の音声（safeStorage で暗号化して userData に残す）
│   ├── history-actions.ts  # 履歴から貼る・コピー・文字起こしし直す（トレイ・ホットキー・履歴の画面から）
│   ├── recovery.ts       # 録音中の音声を持つ、WAV にして gpt-transcribe で文字起こしし直す
│   ├── clipboard-snapshot.ts  # クリップボードを全形式で控えて戻す（補強 5）
│   ├── audio-level.ts    # 入力の音量をピルのメーター用に計る（補強 6）
│   ├── app-profiles.ts   # アプリ別の設定を録音に当てはめる・最近録音したアプリ（補強 9。macOS だけ）
│   ├── login-item.ts     # ログイン時に起動（補強 11。配布ビルドだけ）
│   ├── agent-bridge.ts   # Claude Code のフックの窓口（127.0.0.1）・読み上げ・返事を返す（感動 B の試作）
│   ├── store.ts          # safeStorage (APIキー), config.json
│   └── permissions.ts    # マイク / アクセシビリティ案内
├── preload/index.ts      # contextBridge → window.api
├── renderer/
│   ├── index.html        # CSP（blob/worker 許可済み）
│   └── src/
│       ├── App.tsx       # worker / settings / overlay ビュー
│       ├── views/SettingsView.tsx  # 設定画面の枠（読み込み・保存・サイドバー・フッター）
│       ├── views/HistoryView.tsx   # 結果の履歴の画面
│       ├── views/settings/         # 設定画面のカテゴリ別パネル、共通部品、CSS
│       ├── audio.ts      # getUserMedia, AudioContext.resume()
│       └── pcm-worklet.js
└── shared/
    ├── ipc.ts            # IPC チャンネル名・型・DEFAULT_CONFIG
    ├── models.ts         # STT・補正モデルの一覧、モデルごとの項目の違い（language / keywords）
    ├── dictionary.ts     # 用語辞書の型・上限・検査
    ├── learning.ts       # 覚えた言葉の候補の型と、候補を辞書に入れる処理
    ├── project.ts        # プロジェクトのフォルダの検査・上限
    ├── profiles.ts       # アプリ別の設定の型・上限・検査
    └── history.ts        # 履歴の型・件数の選択肢
```

---

## 4. 開発・実行

```bash
npm install
# electron バイナリ未 DL の場合:
node node_modules/electron/install.js
npm run dev
```

- **API キー**: トレイ →「設定…」→ OpenAI API キー保存（`~/Library/Application Support/kotodama/apikey.bin`、safeStorage 暗号化）
- **ホットキー既定**: `Cmd+Shift+R`（`CommandOrControl+Shift+R`）
- **main 変更後は必ず dev 再起動**（HMR は renderer のみ。main/preload は再起動要）

### macOS 権限（開発時）

| 権限 | 用途 | 開発中の許可対象 |
| --- | --- | --- |
| マイク | 音声取得 | **Electron**（システム設定 → プライバシー → マイク） |
| アクセシビリティ | Cmd+V キー送出 | **Electron**（または Terminal / Cursor） |

メニューバーのオレンジマイクが **Cursor** だけ点灯していても、**Electron** 側のマイク許可が別途必要なことがある。

### OpenAI 課金

- **Tier 1** と **Organization budget（例: $20/月）** は別物。
- **`Credit balance` が $0** だと `You exceeded your current quota` で即切断。Billing でクレジット追加が必要。
- Usage が $0 のまま = リクエストが課金対象まで到達していない（接続前エラー or 音声 0 バイト）。

---

## 5. デバッグで遭遇した問題と修正（再発防止）

実装・検証中に実際に起きた事象。同じエラーが出たらここを参照。

### 5-1. Beta API ヘッダ

- **症状**: 一瞬「聞き取り中」の後 `The Realtime Beta API is no longer supported`
- **原因**: `OpenAI-Beta: realtime=v1` を送っていた
- **修正**: `src/main/realtime.ts` からヘッダ削除。GA は `/v1/realtime` + `Authorization` のみ

### 5-2. quota / クレジット不足

- **症状**: `You exceeded your current quota`
- **原因**: Credit balance $0（Tier 1 でも残高ゼロは不可）
- **対処**: platform.openai.com → Billing → Add to credit balance

### 5-3. 音声 0 バイト（buffer too small）

- **症状**: `Expected at least 100ms of audio, but buffer only has 0.00ms`
- **原因（複合）**:
  1. **AudioContext が suspended** — 非表示ウィンドウで `resume()` 未実施 → `audio.ts` で `await ctx.resume()` 追加
  2. **CSP が blob AudioWorklet をブロック** — `index.html` の CSP に `script-src blob:`, `worker-src blob:` 等を追加
  3. **main プロセスが古いまま** — HMR 後も main 未再起動だと修正が効かない → **dev 完全再起動**

### 5-4. エラー内容が見えない

- **症状**: 浮遊ピルは「エラー」のみ、端末にも出ない
- **修正**:
  - `teardownSession` で `console.error('[kotodama] session error:', message)`
  - `unexpected-response` で HTTP 401 等の本文をパース（`realtime.ts`）
  - オーバーレイに `RecordingStatePayload.message` を表示
  - `audio:error` IPC で renderer のマイク/worklet 失敗を main へ転送

### 5-5. その他環境

- エージェントシェルに `ELECTRON_RUN_AS_NODE=1` があると `app.whenReady` が undefined — 通常ターミナルでは問題なし
- `electron install.js` 未実行だと Electron バイナリなしで起動失敗

---

## 6. ログの読み方（`npm run dev` 端末）

```
[kotodama] ready: ... apiKey=set|unset
[kotodama] connecting: model=..., lang=..., delay=...
[kotodama] committing: sent N bytes (~Xms of audio)   # 停止時に commit したとき。48000 byte/sec 目安
[kotodama] latency outcome=ok total=742ms audioEnd=+3 commit=+3 stt=+520 llm=+735 (1/3 cut) paste=+742 tier=priority ...
                                                      # 停止→貼り付けの内訳（T0 からの ms）。commit=skip は区切りの無音中に停止
                                                      # outcome は ok / partial / copied / empty / cancel / error / timeout（貼れなかったセッションも出る）
[kotodama] session error: ...                         # 失敗時の詳細
[kotodama] transcription did not complete in 8000ms after stop, finishing with completed segments
                                                      # 停止後に文字起こしが返らない。確定した区間だけ貼る
[kotodama] rescued to history: 18 chars, audio 4.2s   # 録音中に切れた。途中までの文と音声を履歴に残した
[kotodama] paste skipped: accessibility is not granted, the text is on the clipboard
[kotodama] retranscribed: 4.2s of audio, 31 chars in 2140ms  # 残した音声を文字起こしし直した
[kotodama] voice fix mode: 18 chars to fix             # 貼った文を声で直す録音を始めた（感動 C）
[kotodama] voice fix: replaced the last result (19 chars)  # 取り消してから直した文を貼った（置き換えなかったときはピルに理由）
[kotodama] app profile: Slack                          # アプリ別の設定を当てはめた（補強 9）
[kotodama] send: pressed Enter after the paste         # 止めて送信（補強 8）。送らなかった理由は latency の send=
[kotodama] hold: cancelled before it was confirmed     # 長押しを確定前に離した・ほかのキーを押した（補強 10）
[kotodama] clipboard restore skipped: the clipboard changed after the paste  # 貼ったあとに戻す前に、ほかの中身がコピーされた（補強 5）
[kotodama] agent bridge: listening on 127.0.0.1:47823  # Claude Code の窓口を開いた（感動 B）
[kotodama] agent bridge: prompt #3 (31 chars), waiting 25s for a reply
[kotodama] reply mode: the result goes to the waiting Claude Code hook
[kotodama] agent bridge: replying to prompt #3 (12 chars)  # 返事を返した。返さなければ prompt #3 timeout
```

- **committing が出ない** → main が古い / 停止前に API 側エラーで切断
- **sent 0 bytes** → マイク/worklet/CSP/権限を疑う
- **sent が 4800 以上（≈100ms）** → 音声パイプは OK。以降は STT/貼り付け側

---

## 7. 実装済み機能（フェーズ1 + 一部フェーズ2）

- [x] electron-vite + React + TS 雛形
- [x] globalShortcut 録音トグル、Tray 常駐
- [x] main 側 Realtime WebSocket（GA session.update / append / commit）
- [x] SttAdapter 抽象化（`gpt-realtime-whisper`）
- [x] PCM16 24kHz mono（AudioWorklet）
- [x] safeStorage API キー、設定 UI（model / language / delay / hotkey）
- [x] text-injector（clipboard + nut.js、OS 分岐）
- [x] macOS 権限案内（マイク・アクセシビリティ）
- [x] 浮遊ピル overlay（delta 逐次プレビュー、エラー文言）
- [x] 音声編集モード（選択テキストを音声指示で書き換え / `selection.ts` + `voice-edit.ts`）
- [x] teardownSession（エラー/切断時の後始末統一）
- [x] electron-builder.yml（mac entitlements、NSMicrophoneUsageDescription）
- [ ] **配布ビルドの実機検証**（署名・公証・アイコンはプレースホルダ）— **macOS 実機 E2E 確認済**（2026-06-22）。Windows は [dist-verification-plan.md](./dist-verification-plan.md) フェーズ 2 待ち

---

## 8. 改善したい点（未着手・次の LLM 向け）

優先度はプロダクト判断に委ねる。ユーザー感覚では「動くが UX/品質はまだ粗い」段階。

### ユーザー要望（2026-06-17 追記 → 同日 実装済み）

プロダクトオーナーから挙がった改修候補4件。下表のとおり実装完了（実機での挙動確認は要ユーザー操作）。

| # | 要望 | 対応状況 | 実装内容 |
| --- | --- | --- | --- |
| 1 | **浮遊ピルをマウス位置付近に表示** | ✅ 実装済み | `src/main/index.ts` `showOverlay()` を `screen.getCursorScreenPoint()` + `getDisplayNearestPoint()` でカーソル近傍（少し下・右）に配置、`workArea` で clamp。**録音開始時のみ配置**（常時追従はしない） |
| 2 | **文脈を考慮した漢字変換** | ✅ 実装済み | 新モジュール `src/main/post-process.ts`。**ルール辞書補正（常時・オフライン）** ＋ **任意 LLM 補正（設定 ON/OFF）**。LLM は `gpt-5.4-nano`（Chat Completions、4s タイムアウト、失敗時はルール結果へフォールバック）。`onCompleted` で `injectText` 前に通す。設定 `llmCorrection`（既定 false）追加 |
| 3 | **起動コマンド（ホットキー）を任意に変更** | ✅ 実装済み | `App.tsx` 設定画面に「キーを録音」ボタン（**ウィンドウ全体で keydown 捕捉**→accelerator 変換、Esc でキャンセル）＋簡易バリデーション。`registerHotkey` が成否を返し、`setConfig` 結果（`SetConfigResult.hotkeyOk`）で UI 通知。登録失敗時は直前の有効ホットキーへ復帰。**Control 単独はグローバルホットキー不可**のため、別途「Control ダブルタップ起動」を `uiohook-napi`（`src/main/global-keys.ts`）で実装。設定 `doubleControl`（既定 true）。macOS はアクセシビリティ権限が必要 |
| 4 | **入力文字が増えると途中から見えなくなる** | ✅ 実装済み | `styles.css` `.pill .partial` を折り返し＋ `-webkit-line-clamp: 4`。オーバーレイ窓を 460×200 に拡張、`.overlay` を左上寄せに変更（カーソル基準配置と整合） |

### 追加対応（2026-06-17 第2弾 実装済み）

| 項目 | 実装内容 |
| --- | --- |
| **設定: キャンセル / ESC** | `IPC.closeSettings` 追加（`preload`→`settingsWindow.close()`）。`SettingsView` に「キャンセル」ボタンと ESC ハンドラ。設定は Save までローカル state のみのため閉じれば破棄。キー録音中の ESC は録音キャンセル優先 |
| **設定: 初期値に戻す** | `SettingsView` の `onReset()` で `DEFAULT_CONFIG` へフォームを戻す（自動保存しない・APIキー対象外） |
| **録音中 ESC で中断** | `startRecording` で `globalShortcut.register('Escape', cancelRecording)`、`teardownSession` 冒頭で `unregister('Escape')`。`cancelRecording()` は `commit` を呼ばず `teardownSession('idle')`＝貼り付けなしの中断（best-effort 登録） |
| **起動/終了 効果音** | `WorkerView` の `onState` で前回 state を ref 保持し、`recording` 遷移で開始音 / 正常完了(`recording`\|`finalizing`→`idle`)で終了音を `playSE()` 再生。鳴らす直前に `getConfig()` で `soundEnabled`（既定 true）確認。音源は `src/renderer/public/sounds/{start,stop}.mp3`（ユーザー配置、未配置は無音）。エラー終了時は鳴らさない |
| **トレイアイコン差し替え** | `createTrayIcon()` が `resources/trayTemplate.png`(+@2x) を `nativeImage.createFromPath`＋`setTemplateImage(true)` で読込、空なら `createFallbackTrayIcon()`（従来の黒丸）。`electron-builder.yml` に `extraResources` で `resources/` 同梱。仕様は `resources/README.md` と `README.md` に記載 |

### 音声編集モード（2026-09-02 実装済み）

選択テキストを音声指示で書き換える機能（アクアボイスの Edit Mode 相当）。**専用ホットキーは追加せず**、既存の録音トリガー（`config.hotkey` / Control ダブルタップ）を共用し、録音開始時の選択有無で自動的にモードを切り替える。

| 項目 | 実装内容 |
| --- | --- |
| **選択検出** | 新規 [`src/main/selection.ts`](../src/main/selection.ts) `captureSelectionIfAny()`。`clipboard.clear()` → Cmd/Ctrl+C 送出（[`keyboard.ts`](../src/main/keyboard.ts) `pressWithModifier()` を `text-injector.ts` と共用）→ 100ms 待ち → `clipboard.readText()`。**「コピー前後の差分」ではなくクリア後に何か入ったかで判定**する（選択内容が偶然クリップボードと同一でも検出できる）。選択なし / 6,000文字超 / 例外はすべて `null` を返し、その経路では元のクリップボード内容へ復元する |
| **行コピーの除外（2026-12-08）** | VS Code 系エディタ（Cursor なども）は選択なしの Cmd+C で現在行をコピーするため、ディクテーションのつもりが毎回音声編集モードになっていた（latency.jsonl で 7 件すべて `mode=edit`）。コピー結果が空白だけのとき、またはクリップボードの `org.chromium.web-custom-data`（Chromium 系アプリの独自形式の置き場）に VS Code の印 `"isFromEmptySelection":true`（UTF-16LE）があるときは選択なしとして扱う。macOS では Electron の `clipboard.readBuffer` で読めることを確認済み。Windows の形式名 `Chromium Web Custom MIME Data Format` は未確認。JetBrains など、印を残さないエディタの行コピーはまだ区別できない |
| **書き換え** | 新規 [`src/main/voice-edit.ts`](../src/main/voice-edit.ts) `applyVoiceEdit(original, instruction, apiKey)`。モデルは表記補正と同じ `gpt-5.4-nano`、タイムアウトは翻訳・構造変換を見込んで 8s。指示が「言い直し」の場合は指示内容そのものを新本文として採用するようシステムプロンプトで分岐 |
| **Chat Completions の共通化** | 新規 [`src/main/chat.ts`](../src/main/chat.ts) `requestChatCompletion()`（fetch + `AbortController` タイムアウト + 失敗時 `null`）。`post-process.ts` の表記補正と `voice-edit.ts` の書き換えが共用し、モデル/プロンプト/タイムアウトだけを各呼び出し側が持つ。ログの判別用に `label` を渡す |
| **録音側の統合** | [`recording.ts`](../src/main/recording.ts) に `editOriginalText`（非 null＝編集モード）を追加。`onCompleted` で `editOriginalText` があれば `applyVoiceEdit` → `injectText`、なければ従来の `postProcess` → `injectText`。**書き換え失敗時は貼り付けを行わずエラー表示のみ**（選択範囲を壊さない）。`teardownSession` の末尾（`setState` より後）でクリアし、`finalizing`/`error` 表示までは編集モードのラベルを維持する |
| **置換の仕組み** | Cmd+C は選択状態を変えないため、`injectText` の Cmd/Ctrl+V がそのまま選択範囲の置換になる（OS 標準のペースト挙動）。専用の削除処理は不要 |
| **設定** | `AppConfig.voiceEditEnabled`（既定 `true`）。`loadConfig()` が既定値とマージするため既存 `config.json` の移行処理は不要。設定 UI は `SettingsView.tsx` のチェックボックス（補足 `small` を添えるため `.field` の中に `.field--row` を入れ子にしている。`.field--row` に `display:flex` を追加済み） |
| **オーバーレイ** | `RecordingStatePayload` に `mode` / `selectionPreview` を追加。編集モードでは `recording`→「編集内容を聞き取り中」、`finalizing`→「編集を反映中…」。ピルの上に `.edit-chip`（選択中: …、先頭 24 文字）を表示 |

**ハマり所（この機能特有）**

- **`await` の置き場所**: `recording = true` から `sttSession = adapter.connect(...)` までは**同期で通す**必要がある（間に `await` を挟むと、待っている間に `stopRecording()` が走った場合に後から `sttSession` が復活してセッションが孤立する）。そのため `captureSelectionIfAny()` は `loadConfig()` の直後・`recording = true` の**前**に置いている。
- **多重起動**: 上記の配置により `recording` が `false` のまま 100ms 強待つ区間ができ、その間にホットキー/ダブルタップが再発火すると `startRecording()` が多重に走る。`starting` フラグ（冒頭で `if (recording || starting) return`、早期 return の各分岐で `false` に戻す）で防いでいる。
- **保険タイマーとの競合**: `stopRecording()` が張る「completed が来ない場合の 8s タイムアウト」と書き換えの LLM タイムアウト（8s）が重なると、後処理中に `teardownSession()` が走り、遅れて完了した処理が**次に開始したセッションを終了させてしまう**。`onCompleted` の冒頭で `clearFinalizeTimer()` して保険を解除している。
- **アクセシビリティ権限**: 未許可だと Cmd+C が無反応になり、常に「選択なし」＝通常ディクテーションにフォールバックする（機能が効かないだけで既存動作は壊れない）。
- 全ての録音開始で 1 回コピーが走るため**通常の音声入力も僅かに遅くなる**。気になる場合は設定で OFF にできる。

### 停止→貼り付けの高速化（2026-12-08 実装済み・実機計測待ち）

目標は**録音停止から Cmd+V 送出まで 1 秒以内（できれば 700ms）**。停止後に残る処理を「最後の一区間の STT 確定 ＋ その区間の補正（締切つき）＋ 貼り付け」だけにした。

| 項目 | 実装内容 |
| --- | --- |
| **計測** | 新規 [`latency.ts`](../src/main/latency.ts)。停止時刻 T0 からの相対 ms で `audioEnd / commit / sttDone / llmDone / paste` と区間ごとの補正（ok / cut / failed、適用された service_tier）を記録し、`[kotodama] latency total=...` を 1 行出す。同じ内容を `userData/latency.jsonl` に追記する（配布ビルドでも集計できる） |
| **区間分割** | 新規 [`vad.ts`](../src/main/vad.ts) `SilenceSegmenter`。main に届く PCM の RMS（約 -40 dBFS 以上を発話）を見て、発話 300ms 以上のあとに無音が 600ms 続いたら [`realtime.ts`](../src/main/realtime.ts) が commit する。区間ごとに `completed` が届く。当初は `server_vad` にしたが gpt-live-transcribe が非対応だったため、`turn_detection: null` のままアプリ側で区切る方式にした。コールバックは `item_id` 付き（`onCommitSent / onCommitted / onDelta / onCompleted / onCommitEmpty`）。`...transcription.failed` は空文字で確定扱い（2026-12-15 から、失敗した区間として数え、ピルに出して音声を残す。§8「話した内容を失わない・履歴と再貼り付け」） |
| **区間ごとの補正** | 新規 [`transcript-pipeline.ts`](../src/main/transcript-pipeline.ts)。区間が確定したらすぐ `correctSegment()`（[`post-process.ts`](../src/main/post-process.ts)）を開始する。直前の区間を参考文脈として最大 100 文字渡す。区間は CJK 境界なら空文字、それ以外は半角スペースでつなぐ |
| **補正の締切** | `CORRECTION_DEADLINE_MS = 800`（T0 から）。締切までに返らない補正は中断し、その区間はルール辞書補正の結果を貼る。音声編集モードは LLM の結果がないと貼れないので締切なし（8s）。**2026-12-14 に設定化**（下の「LLM 補正の待ち方の設定」。既定は品質優先。停止から 0.8 秒での打ち切りは廃止し、補正ごとに待つ上限を設けた） |
| **commit の判断** | 250ms 固定待ちを廃止。worker がマイク停止後に `audio:end` を送り、main はそれを受けてすぐ判断する（保険 150ms）。最後の区切り以降に発話（100ms 以上）があるときだけ commit する。区間がまだ無ければ従来どおり全体を commit する。区切りの無音中に停止した場合は commit せず、STT 待ちがほぼゼロになる。音声 100ms 未満で区間もなければ何もせず終了 |
| **確定待ち** | 送った commit の数を数え、`committed` か `input_audio_buffer_commit_empty`（致命的エラーにしない）が返るまで確定待ちに含める。停止直前に区切りの commit が出た場合もその区間を待つ |
| **接続の事前確立** | [`chat.ts`](../src/main/chat.ts) を Node の `fetch` から Electron の `net.fetch`（Chromium の通信層、HTTP/2・OS の証明書とプロキシ）に変更。録音開始時と停止時に `session.defaultSession.preconnect()` で api.openai.com への接続を張る |
| **Priority 処理** | 設定 `llmPriority`（既定 false）。ON で `service_tier: 'priority'` を送る。適用されたかは計測ログの `tier=` で確認する |
| **貼り付け** | `clipboard.writeText` 後の 60ms 待ちを削除（同期書き込みのため）。nut.js は起動 2 秒後に先読み（[`keyboard.ts`](../src/main/keyboard.ts) `warmUpKeyboard()`） |
| **オーバーレイ** | `transcript:delta` / `transcript:completed` を `transcript:text`（区間をつないだ全文で置き換え）に統合。以前の `onCompleted` は全体を置き換えるため、区間が複数あると最後の区間しか出なかった |
| **Esc** | finalizing 中の Esc でも中断できるようにした（補正を中断し、貼り付けない） |
| **多重起動** | finalizing 中は `startRecording()` を弾く（前のセッションの後始末が新しいセッションを止めるのを防ぐ） |
| **開始の待ち短縮（2026-12-08）** | 以前は WebSocket の `open` を待ってからマイクを起動していたため、「接続中」の表示が「接続 ＋ マイク起動」の合計になり、その間の発話は録れなかった。`adapter.connect()` の直後に `sendToggle(true)` してマイクを並行して起動し、**最初の PCM が届いた時点で `recording`**（開始音もここ）にする。接続前の音声は [`realtime.ts`](../src/main/realtime.ts) が貯め、`open` 後に session.update → まとめて 1 回の append で送る。接続前に停止された場合の commit は `open` 後に回す（`commitAfterOpen`、`onCommitSent` は頼まれた時点で 1 回だけ数える）。[`WorkerView.tsx`](../src/renderer/src/views/WorkerView.tsx) はマイク起動中に停止が届いたら、起動し終えた時点で止める（`wantedRef`） |

**未確認・要計測**

- 無音検出の閾値（約 -40 dBFS / 発話 300ms / 無音 600ms）が実際のマイク・部屋で適切か。区切りは `[kotodama] segment commit` のログで確認できる
  - `latency.jsonl` の `vad*` 項目で判断する: `vadAutoCommits`（自動で区切った回数）、`vadNoiseDb` / `vadMedianDb` / `vadSpeechDb`（約 5ms ごとの音量の下位 10% / 中央値 / 上位 10%）、`vadMaxPauseMs`（発話の間の無音の最長）、`vadSpeechPct`（発話と判定した割合）、`vadThresholdDb`（閾値）
  - `vadNoiseDb` が閾値以上なら、雑音を発話と判定していて区切れない（閾値を上げる）。雑音は閾値より十分低いのに `vadMaxPauseMs` < 600 なら、間を空けずに話している（無音の長さを短くするかは文の途中で切れるリスクと比べて決める）
  - 2026-12-08 の初回計測（音声編集モード 2 件、約 20 秒の発話）はどちらも `segments=1` で一度も区切れなかった。統計を足す前の記録なので原因は未確定
  - 2026-12-08 の 2 回目（5 件）は区切れた（`segments` 2〜5）。`vadNoiseDb=-100`（雑音抑制で無音部分はデジタル無音になる）、`vadSpeechDb` -18〜-20、`vadMaxPauseMs` 0.9〜2.9 秒で、閾値 -40 dBFS は余裕がある。区切りの無音中に止めた 3 件は `commitSkipped` で `sttDone` が +2〜+10ms、話している途中で止めた 2 件は +566 / +657ms（delay=medium）
- 2026-12-08 の 3 回目（行コピーの除外後、ディクテーション 6 件、gpt-6-luna / delay=medium、Priority OFF 3 件・ON 3 件）: **6 件すべて total=804〜805ms で、締切（800ms）で打ち切って貼っていた**。補正 13 回のうち 7 回が打ち切り、3 件は LLM 補正が 1 区間も間に合っていない。補正 1 回の所要は 0.9〜3 秒（録音中に終わった区間でも最長 2977ms）で、停止前後に確定する最後の区間はほぼ毎回打ち切られる。Priority ON の応答は `service_tier: "fast"` が返った（OFF は `default`）。停止後の STT 待ちは 2〜403ms（区切りの無音中に停止）、区切れなかった 1 件は 739ms。次は補正モデルを速いもの（gpt-5.4-nano など）に替えて、締切内に返る割合を見る
- 2026-12-08 の 4 回目（gpt-5.4-nano、Priority ON、3 件）: 補正 1 回 0.8〜1.5 秒で Luna と大差なく、最後の区間は毎回打ち切り。nano では Priority を送っても `service_tier: "default"` が返った（効いていない）。1 回の補正にかかる時間の大半はモデルの推論より往復と応答開始までの時間とみられる
- 開始側の計測: `startSelectionMs`（ホットキーから選択検出が終わるまで）、`startMicMs`（最初の PCM が届くまで＝「録音中」になるまで）、`startWsOpenMs`（Realtime の接続が開くまで）。いずれもホットキー押下からの ms
- `correctionSpans` は補正ごとの `開始..終了 結果`（停止からの相対 ms。負の値は録音中）
- `mode=edit` の記録には `editChars`（音声編集の対象として取り込んだ文字数）が付く。選択したつもりがないのに edit になっていないかはこれで確認する。音声編集でも応答の `service_tier` を `appliedTier` に残す
- commit 前の差分と commit 後の `item_id` が一致するか。一致しないと `uncommitted segment(s) ignored` の警告が出て、オーバーレイの表示が二重になる
- 区間に分けたことで STT の精度（区間の境目の文脈）が落ちないか
- STT の `delay`（minimal / low / medium）と補正モデル（gpt-6-luna low / gpt-5.4-nano）と Priority の組み合わせごとの p50/p90。結果で既定値を決める
- 60ms 待ち削除後、VS Code / Chrome / Slack / メモ / ターミナルで古い内容が貼られないか

### エンジニア用語寄りの補正と設定画面の固定フッター（2026-12-11 実装済み・実機確認待ち）

| 項目 | 実装内容 |
| --- | --- |
| **技術用語ルール（固定）** | [`post-process.ts`](../src/main/post-process.ts) の `SYSTEM_PROMPT` に【話者と分野】を追加。話者はエンジニアとして、製品・ライブラリ名は公式表記（リアクト→React）、略語は英字（API / CI / PR）、識別子は英数字、定着したカタカナ語（デプロイ・コミット）はそのまま、同音異義語は技術の意味を優先（改修 / 仕様）。音声編集（[`voice-edit.ts`](../src/main/voice-edit.ts)）にも同じ前提を短く入れた。既定文を設定ファイルに書くと後で改善しても既存ユーザーに届かないため、固定部分はコードに置く |
| **追加ルール（設定）** | `AppConfig.correctionCustomPrompt`（既定 `''`）。設定画面の「補正の用語・表記ルール（任意）」で入力する。`withCustomRules()` が system prompt の末尾に【ユーザー指定の用語・表記ルール】として付ける（固定部分より優先）。上限 2000 文字（`CUSTOM_PROMPT_MAX_CHARS`、renderer の `maxLength` と main の切り詰めの両方）。補正と音声編集の両方で使う |
| **設定画面のレイアウト** | `.settings` を 100vh の縦 flex にし、本文（`.settings-body`）だけをスクロールさせる。保存・キャンセル・初期値に戻すと保存結果のメッセージは `.settings-footer` に固定（背景は `Canvas` で本文が透けない）。メッセージはボタンの上の独立した行に出し、種類で色を分ける（ok=緑 / error=赤 / info=グレー）。「保存しました」は 3 秒で消える。設定ウィンドウは縦だけリサイズ可（幅 480 固定、最小高さ 420）。**2026-12-14 に左サイドバー型へ作り直し**（下の「設定画面の左サイドバー化」） |

**未確認・要計測**

- プロンプトが長くなった分、`latency.jsonl` の補正の ok / cut の割合が悪化していないか
- カタカナの一般語（サーバー・ブラウザ）まで英字に変えていないか、技術でない話題の同音異義語を技術用語に寄せすぎていないか
- STT 側の語彙プロンプト（Realtime の `transcription` への指定）は未対応。`gpt-live-transcribe` が受け付けるか未確認で、拒否されると `session.update` ごと失敗するため → 2026-12-15 に公式ガイドで `gpt-live-transcribe` が `keywords` を受け付けると確認し、用語辞書の表記を送るようにした（下の「用語辞書と整える強さ」）

### LLM 補正の待ち方の設定（2026-12-14 実装済み・実機確認待ち）

高速化（2026-12-08）のあと「LLM 補正が効いていない気がする」との指摘があり、`latency.jsonl` を集計した（ディクテーション 32 回、2026-12-08〜12-14）。

- 停止直前に話した最後の区間の補正は 32 回中 20 回が打ち切り。全区間が打ち切り（全文が補正なし）は 10 回で、1 区間だけの短い発話はほぼこれに当たる
- 補正 1 回の所要（gpt-6-luna、Priority ON）は p50 1.2 秒 / p90 2.5 秒 / 最大 3.2 秒。最後の区間は停止の 0.5〜0.9 秒後に確定するので、0.8 秒の締切までに残る時間は 0〜0.3 秒しかなく、原理的に間に合わない
- 締切を過ぎてから補正を始め、すぐ中断した例も 3 回あった（API 料金だけかかる）
- すぐ貼られて補正も効いていたのは、区切りの無音中に停止し、全区間の補正が録音中に終わっていたときだけ

| 項目 | 実装内容 |
| --- | --- |
| **設定** | `AppConfig.correctionWait: 'quality' \| 'fast'`（既定 `quality`）。設定画面「補正の待ち方」。既存の config.json には項目がないので、`loadConfig` の既定値マージで品質優先になる |
| **締切** | 締切 = max(停止 + 800ms（`MIN_CORRECTION_DEADLINE_MS`）, 未完了の補正のうち最後に始まったものの開始 + `CORRECTION_BUDGET_MS[wait]`)（[`recording.ts`](../src/main/recording.ts) `correctionDeadline()`、開始時刻は [`transcript-pipeline.ts`](../src/main/transcript-pipeline.ts) `lastPendingCorrectionStartedAt()`）。補正が全部終われば `finalize()` は締切を待たずに返るので、録音中に補正が済んだときの速さは変わらない |
| **品質優先** | 補正 1 回につき最大 3500ms 待つ（実測の最大 3.2 秒を含む） |
| **速さ優先** | 補正 1 回につき最大 1000ms 待つ。当初は停止から 800ms 固定だったが、最後の区間は停止の約 0.7 秒後に補正が始まるため 0.1 秒ほどしか待てず、毎回打ち切られていた（2026-12-14 の実測）。実測の分布では 1 秒以内に返る補正は約 3 割 |
| **計測** | `latency.jsonl` に `wait`（quality / fast）を追加（ディクテーションで LLM 補正 ON のときだけ） |
| **Luna (none)** | 補正・音声編集のモデルに「GPT-6 Luna (none)」（`gpt-6-luna-none`、推論なし）を追加。[`models.ts`](../src/shared/models.ts) の `CORRECTION_MODELS` は設定に保存する `id` と API に送る `apiModel` を分け、`chatModelParams()` が `model` と `reasoning_effort` / `temperature` を決める。gpt-6-luna の `reasoning_effort` は none / low / medium（既定）/ high / xhigh / max（公式モデルページ）。gpt-5.4-nano は公式で非推奨になっており、料金も Luna より高い |

**未確認・要計測**

- 品質優先での `total` の分布（見込みは通常 2 秒前後、遅いときで 3 秒強）と、`correctionSpans` の最後が `ok` になる割合
- 3.5 秒で足りずに打ち切られる補正がどれくらいあるか
- 2026-12-14 の比較（補正 1 回の所要の中央値）: Luna (none) 1.16 秒（6 回）、Luna (low) 1.20 秒（64 回）、nano 0.96 秒（12 回。同じ日だけで比べると nano 0.85 秒 / Luna (low) 1.18 秒）。none に速さの利点は見えなかったので既定は Luna (low) のまま。理由は [`models.ts`](../src/shared/models.ts) の `DEFAULT_CORRECTION_MODEL` のコメントに残した。none と nano は回数が少ないので、差を詰めたいならもう少し回数を取る
- Luna (none) の補正の質（同音異義語・技術用語）は未検証。音声編集も同じモデルを使うので、書き換えの質が落ちないかも含めて見る

### 設定画面の左サイドバー化（2026-12-14 実装済み・実機確認待ち）

項目が増えて縦に長くなったため、左サイドバーでカテゴリを切り替える形にした。`AppConfig`・保存形式・IPC は変えていない。

| 項目 | 実装内容 |
| --- | --- |
| **カテゴリ** | 一般（API キー・効果音）/ 音声認識（マイク・モデル・言語・delay）/ AI補正（文脈補正・音声編集・両者の共通設定）/ 辞書（2026-12-15 追加）/ ホットキー / 権限（macOS のみ）。一覧は [`SettingsView.tsx`](../src/renderer/src/views/SettingsView.tsx) の `CATEGORIES`、中身は `views/settings/*Panel.tsx` |
| **項目の足し方** | 該当パネルに `SwitchRow` / `SelectRow` / `SettingRow`（[`controls.tsx`](../src/renderer/src/views/settings/controls.tsx)）を足し、`onSave` の `setConfig` に渡す項目にも加える（加え忘れると保存されない） |
| **保存** | 従来どおり「保存」を押すまで反映しない。他カテゴリの変更は見えないので、最後に保存した内容と違えばフッターに「未保存の変更があります」を出す。「すべて初期値に戻す」は全カテゴリが対象（API キーは対象外） |
| **気づかせる表示** | API キー未設定なら「一般」、権限の不足や再起動待ちがあれば「権限」に点を出す。ホットキーのエラーは「ホットキー」へ切り替えて見せる |
| **キー録音** | 状態は `HotkeyPanel` が持つ。カテゴリを切り替えるとパネルごと外れて録音も止まる。録音中の ESC は `preventDefault` で消費し、`SettingsView` 側は `defaultPrevented` を見て閉じない |
| **見た目** | 設定専用の CSS は `views/settings/settings.css`。色は `light-dark()` の変数で持つ。CSP で `data:` の画像が使えないので、アイコンは SVG を直接描く |
| **ウィンドウ** | 720×620、最小 640×440。縦横ともリサイズ可 |

### 用語辞書と整える強さ（2026-12-15 実装済み・実機確認待ち）

[usability-roadmap](./usability-roadmap/README.md) の補強 2「用語辞書」と補強 3「フィラーと言い直しの整理」（詳細は [03-proposals.md](./usability-roadmap/03-proposals.md)）。

| 項目 | 実装内容 |
| --- | --- |
| **辞書のデータ** | `AppConfig.dictionary: DictionaryEntry[]`（既定 `[]`）。1 件は `{ term, misspellings, source }`（書きたい表記 / 誤りやすい書き方 / 語の入口）。型・上限・検査は [`shared/dictionary.ts`](../src/shared/dictionary.ts)。`source` は `manual`（手動）/ `learned`（学習して承認した語、感動 E）/ `project`（プロジェクトから集めた語、感動 D）。`learned` は 2026-12-15 から使う（下の「使うほど言葉を覚える」）。`project` はまだ使っていない（感動 D の最小の実装はファイル名を辞書の語にせず、AI 補正の prompt に別の一覧として渡す。下の「画面に見えている名前で書ける」） |
| **辞書をまとめる場所** | [`recording.ts`](../src/main/recording.ts) の `startRecording()` の 1 か所。ここで決めた配列を STT・置換・補正・音声編集に渡す。感動 D・E の語はここで足す |
| **上限と検査** | 100 件、1 語 40 文字、誤りやすい書き方は 1 件 5 個まで・それぞれ 2 文字以上（1 文字の置換は文を壊す）。`<` `>` 改行は受け付けない（keywords にあると API がセッションの設定ごと拒否する）。表記と誤りやすい書き方の重複は、英字の大文字小文字を区別せずに弾く。登録時（設定画面の `entryError()`）と `loadConfig()`（`sanitizeDictionary()`。手で編集した config.json の不正な語を落とす）で同じ検査を使う |
| **文字起こしのヒント** | `sttKeywordFields()`（[`models.ts`](../src/shared/models.ts)、`sttLanguageFields()` と同じ形）が `session.update` の `audio.input.transcription.keywords` に表記を入れる。対応モデルは許可リストで持ち、今は `gpt-live-transcribe` だけ。`gpt-realtime-whisper` には送らない（公式に対応の記載がない）。送る直前にも `<` `>` 改行を除く。ログは接続時に `connecting: ... keywords=N`、`session.updated` を受けたら応答に載っている数を `session updated: keywords=N` |
| **keywords を拒否されたとき**（2026-12-15 追加） | 語数の上限が分からないので、拒否されても録音を止めない（[`realtime.ts`](../src/main/realtime.ts)）。keywords を送るときだけ、`session.updated` を受けてから貯めた音声を送る（keywords を送らないときは今までどおり open 直後に送る）。応答待ちの間に `error` が来たら、1 回だけ keywords を外してやり直す。ソケットが開いていれば keywords なしの `session.update` を送り直し、拒否と一緒に閉じられたら keywords なしで張り直す（貯めた音声はまだ送っていないので、新しい接続でまとめて送る）。やり直しも拒否されたら今までどおりエラー。2 秒たっても応答がなければ、待たずに音声を送り始める。ログは `keywords rejected, retrying without keywords: <message> (<param>)`、張り直したら `reconnecting without keywords`。あわせて、`close()` のあとにソケットから届くエラー（接続中に Esc で止めたときに ws が出す "closed before the connection was established" など）は知らせないようにした |
| **確実な置換** | `applyRuleDictionary(text, dictionary)`（[`post-process.ts`](../src/main/post-process.ts)）。組み込みの 4 件のあとに「誤りやすい書き方 → 表記」をかける。全部の書き方を長い順に 1 本の正規表現にまとめて 1 回で置換する（置換結果がまた置換される連鎖と、短い語が長い語の一部を先に壊すのを防ぐ）。英字は大文字小文字を区別せず、英数字・`_` の語の途中では置き換えない。区間の確定時にかかるので、LLM 補正が OFF でも打ち切られても効く。ピルの表示も確定した区間は置換後の文にした。音声編集の指示文にはかけない（「クベじゃなくて kube」の意味が変わるため） |
| **用語集** | `withCustomRules(base, customPrompt, dictionary)` が system prompt の末尾に【用語集】（`- kube（クベ、キューブ）`）を付ける。並びは「固定部分 → 追加ルール → 用語集」で、変わりやすい部分ほど後ろ。録音ごとに変わる語（感動 D）を足すときはさらに後ろに置く。表記補正と音声編集の両方で使う |
| **整える強さ** | `AppConfig.correctionLevel: 'notation' \| 'fillers' \| 'rewrite'`（表記だけ / フィラー除去 / 文を整える。既定 `notation`）。`post-process.ts` の `LEVEL_RULES` が、強さごとに【修正すべきこと】の末尾に足す項目と【してはいけないこと】を持つ。**`notation` の prompt は変更前の `SYSTEM_PROMPT` と 1 文字も同じ**（esbuild で書き出して比べた）。強さは設定でまれにしか変わらないので、強さごとに先頭からの文は固定される。フィラーはルール辞書では消さない（「あの」は指示語にもなる）。prompt の例文は、設定画面の例と確認用の例文とは別にした（例文の丸写しで通っても確認にならないため）。音声編集には関係しない |
| **設定画面** | カテゴリ「辞書」（[`DictionaryPanel.tsx`](../src/renderer/src/views/settings/DictionaryPanel.tsx)）: 追加欄（Enter で追加。日本語変換を確定する Enter では追加しない）、一覧（編集・削除。編集中の ESC は設定画面を閉じずに編集だけやめる）、まとめて追加（1 行 1 語、`,` `、` タブ区切り。通らなかった行はエラー文と一緒に欄に残す）。「AI補正」の「文脈補正」に「整える強さ」（LLM 補正が OFF のときは無効表示）。辞書の変更も「保存」で反映する。「すべて初期値に戻す」は辞書を残す。`isSameConfig()` は配列を中身で比べるようにした。**書きかけ**（2026-12-15 追加）: 追加欄・編集中の語・まとめて追加の欄は `SettingsView` が `DictionaryDraft` として持つ（カテゴリを切り替えても消えない）。「保存」のとき `pendingDraftMessage()` が書きかけを見つけたら、辞書の画面に切り替えてエラーを出し、保存しない（追加欄に何か入っている / 編集を開いて変えた / まとめて追加の欄に、まだ追加していない行がある。編集を開いただけ・エラーで残った行だけなら知らせない）。書きかけがある間はフッターに「未保存の変更があります」、サイドバーの「辞書」に印を出す。片付けたらエラーは消える。追加ルールの入力例から「くべ → kube」を外し、決まった語は辞書で登録するよう説明を足した |
| **計測** | `latency.jsonl` に `keywords`（送った語数。0 でも書くので、この項目の有無で実装の前後を分けられる）、`dictTerms`（用語集の語数。LLM を使うときだけ）、`level`（ディクテーションで LLM 補正 ON のときだけ）を足した。2026-12-15 に `keywordsRejected`（拒否されてやり直したとき true。`keywords` は 0 にする）と `startReadyMs`（設定が通り音声を送り始めた時刻。keywords を送ったときの待ちの増え方を `startWsOpenMs` と比べる）を足した |

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る（自動テストはない）
- esbuild で書き出した関数に例文を通し、置換（連鎖しない・長い語が先・英字の境界と大文字小文字・正規表現の記号を含む語）、検査、まとめて追加、`sanitizeDictionary()`、keywords の組み立て（whisper には送らない）、用語集の位置、37 項目がすべて期待どおり
- keywords を拒否されたときの動きを、手元の偽サーバー（`ws`）につないで確かめた。keywords なし（今までどおり open 直後に音声）、keywords が通る（`session.updated` のあとに音声）、拒否してソケットは開いたまま（送り直して録音が続く）、拒否と一緒に閉じる（張り直して、貯めた音声が全部届く）、やり直しも拒否（エラー）、応答なし（上限で先へ進む）、設定が通る前に停止（音声のあとに commit）の 8 場面
- `pendingDraftMessage()` に 16 場面を通した（追加欄・誤りやすい書き方だけ・編集を開いただけ・区切りだけ変えた編集・並びを変えた編集・まとめて追加の未処理・エラーで残った行だけ、など）
- `scripts/check-stt-keywords.mjs` を偽サーバーにつなぎ、拒否後に開いたまま・閉じられる・黙って切り詰め の 3 通りでまとめが正しく出ることを確かめた
- 実装前の待ち時間の基準値（`latency.jsonl` のディクテーション・品質優先 21 回、Luna (low)・Priority ON）: total p50 1405ms / p90 2711ms、補正 1 回 p50 1219ms / p90 2492ms（63 回、打ち切り 0）

**未確認・要計測**

- keywords の語数・1 語の長さの上限（公式に記載なし）。`OPENAI_API_KEY=sk-... npm run check:keywords` で調べられる（[`scripts/check-stt-keywords.mjs`](../scripts/check-stt-keywords.mjs)。音声を送らずに session.update だけを 10〜1000 語で送り、拒否・切り詰め・拒否後のソケットの状態を見る。API キーが要るので未実施）。上限が 100 語より小さければ `STT_KEYWORDS_MAX`（models.ts）を下げる
- 実際の API で、拒否のあとソケットが開いたままか（送り直しと張り直しのどちらの道を通るか）。上のスクリプトの「<b>」のケースで分かる
- keywords を送ったときに増える待ち（`startReadyMs - startWsOpenMs`、応答 1 往復ぶんの見込み）。録音してすぐ止める短い発話で、貼り付けが遅れないか
- 日本語の音声で、英字の keywords がどれだけ効くか（誤りやすい書き方を登録せず、LLM 補正 OFF で比べる）
- keywords を送っても `session error` にならないか、`session updated: keywords=N` の数が送った数と同じか（実機）
- 強さごとの結果。「えーと、明日の、なんだろう、レビューは 2 時、いや 3 時からで」が、フィラー除去で「明日のレビューは 2 時、いや 3 時からで」、文を整えるで「明日のレビューは 3 時からです」になるか。文を整えるで、区間の末尾の言いさし（〜で）を「途中で切れている」と見て整えないことがないか
- 補正は区間ごとなので、間を空けた前後をまたぐ言い直しは直らない（仕様）。困るようなら全文をもう一度整える案を検討する（待ち時間が延びる）
- 強さ・用語集で prompt が長くなった分（フィラー除去で +246 文字、文を整えるで +301 文字）、補正の待ち時間が延びていないか。`latency.jsonl` の `level` と `dictTerms` で分けて、上の基準値と比べる
- 誤りやすい書き方の置換が、意図しない所を書き換えていないか（例: 一般語のカタカナを誤りやすい書き方に登録した場合）

### 録音中のコピーを文に添える（感動 A の試作。2026-12-15 実装済み・実機確認待ち）

[usability-roadmap](./usability-roadmap/README.md) の感動 A「「これ」が通じる音声入力」の最小の試作（[04-delight-ideas.md](./usability-roadmap/04-delight-ideas.md) の「最小の試作」）。テキストのコピーだけに対応し、番号は機械的に入れる（LLM なし）。元のアプリに戻す処理と画像は後回し。

| 項目 | 実装内容 |
| --- | --- |
| **設定** | `AppConfig.clipboardRefs`（既定 `false`）。設定の「一般」→「録音中のコピー（試作）」。音声編集モードでは働かない |
| **見張り** | 新規 [`clipboard-watch.ts`](../src/main/clipboard-watch.ts) の `ClipboardWatcher`。録音開始（選択検出の後）から停止まで、250ms ごとに `readText()` を前回と比べる。録音開始時の中身・同じ文の再コピー・空白だけ・画像は拾わない。停止時に一度確かめてから止める（間隔より短い、停止直前のコピーも拾う）。「記録しない」印（macOS は `org.nspasteboard.ConcealedType` / `TransientType` / `AutoGeneratedType`、Windows は `ExcludeClipboardContentFromMonitorProcessing`）のあるコピーは拾わない。macOS では、データが空の印も `clipboard.has()` で見分けられることを確かめた（`availableFormats()` には出ない） |
| **どの区間に添えるか** | `TranscriptPipeline.addClip(text, speaking)`（[`transcript-pipeline.ts`](../src/main/transcript-pipeline.ts)）。コピーした時点で最後の commit 以降に発話があれば（`hasUncommittedSpeech`）今の区間（次に commit される区間）に、区切りの無音中なら直前の区間に添える。区間は commit の順番（`ordinal`）で表す。commit の応答（committed / 空振り）は送った順に来るので、i 番目の応答を i 番目の commit とみなす。添える区間が空振り・文字起こし失敗で文がなければ、その前の文のある区間に、前がなければ最初の区間に添える |
| **貼る文** | `finalize()` で、区間の文（LLM 補正の後）の末尾の句読点・閉じ括弧の前に `[n]` を入れ、全文の後ろに空行を挟んで一覧を並べる。1 行のコピーは `[n] 中身`、複数行はコードブロック（中身のバッククォートより長い囲み）。1 回の録音で 9 件、1 件 4,000 文字まで（超えた分は「以下 N 文字を省略」）。何も話していなければ、コピーだけを貼ることはしない。番号と中身は LLM に渡さない（新規 [`clip-refs.ts`](../src/main/clip-refs.ts)） |
| **ピル** | 録音中と確定処理中に「コピー N 件を文に添えます」のチップを出す（IPC `recording:clips`） |
| **計測・ログ** | `latency.jsonl` に `clips`（添えた数。設定が ON のときだけ）。ログは `clip #n: N chars, while speaking` / `in a pause`、印のあるコピーは `clip skipped: marked as private by the copying app` |

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る
- esbuild で書き出した関数に例を通し、23 項目がすべて期待どおり（番号の位置、1 行・複数行・長いコピー・中身に ``` を含むコピーの整形、04 の場面「このエラーなんだけど[1]、この関数の待ち方が原因だと思う[2]。」、話す前のコピー、空振り・文字起こし失敗の区間、停止時の commit の区間、何も話さないとき、9 件の上限、LLM 補正の後に番号が入ること、コピーがないときは今までどおり）
- Electron の中で `ClipboardWatcher` を動かし、録音前の中身・同じ文の再コピー・空白・印つきのコピー・停止後のコピーを拾わず、停止直前のコピーを拾うことを確かめた

**未確認**

- マイクでの体験。話しながらコピーして元の入力欄に戻る流れが自然にできるか、番号の位置（区間の末尾）が意図に合うか
- 停止したときに前面にあるアプリに貼る（試作では開始時のアプリに戻さない）。元の入力欄に戻ってから止める必要がある
- 実際のパスワード管理アプリ（1Password など）が印を付けるか。Windows の印
- Claude Code（VS Code 拡張・端末）や Slack に、複数行とコードブロックを貼ったときの見え方

### 使うほど言葉を覚える（感動 E の最小の実装。2026-12-15 実装済み・実機確認待ち）

[usability-roadmap](./usability-roadmap/README.md) の感動 E（[04-delight-ideas.md](./usability-roadmap/04-delight-ideas.md) の「最小の試作」）。AI 補正の前後の差から直し方を記録し、同じ直し方が 3 回たまったら設定画面の「辞書」に候補として出す。辞書には利用者が承認したものだけが入る。音声編集での直し（「クベじゃなくて kube」）から覚えるのは後回し。

| 項目 | 実装内容 |
| --- | --- |
| **設定** | `AppConfig.termLearning`（既定 `true`）。設定の「辞書」→「使うほど言葉を覚える」。AI 補正が OFF のとき・音声編集では覚えない。辞書には勝手に入れないので既定 ON にした |
| **材料** | `TranscriptPipeline.correctionSamples()`（[`transcript-pipeline.ts`](../src/main/transcript-pipeline.ts)）。補正が間に合った区間の、補正にかけた文（ルール辞書の置換後）と補正後の文。置換後の文と比べるので、辞書に入った語は AI 補正が直さなくなり、自然に数えなくなる。`finishSession()` が貼り付けの後に `learnFromSession()` を呼ぶ（待ち時間に入らない。失敗しても録音には響かせない） |
| **差の取り方** | 新規 [`term-learning.ts`](../src/main/term-learning.ts)。区間ごとに文字単位の差（最長共通部分列。文字数の積が 25 万を超える長い区間は飛ばす）を取り、続けて変わった部分を 1 つの直し方にする。差の端が英字・カタカナで隣の変わらない文字も同じ種類なら、語の続きとして取り込む（「タイプScript → TypeScript」「kubeコントロール → kubectl」。英字の語の中の `.` `-` も含めるが、外側の端には付けない）。漢字・ひらがなは語の切れ目が分からないので取り込まない |
| **覚えない直し方** | 元の表記が 2 文字未満か 16 文字以上、直した後が 41 文字以上、削除だけ（フィラーを消した、など）、直した後にひらがなを含む（言い回しの直し: だけど → ですが）、句読点・括弧・引用符を含む、数字だけへの直し（十五 → 15）、`<` `>` 改行を含む。直した後が `@` で始まるもの（ファイル参照）と、その録音で AI 補正に渡したプロジェクトのファイルへの直し（感動 D。辞書の語にすると、別のプロジェクトでも置き換わるため）も覚えない |
| **回数** | 直し方ごとに「直した回数」と「そのままだった回数」（元の表記が出てきたのに AI 補正が直さなかった回数。辞書の置換と同じ当たり方で数える）を記録する。元の表記の英字の大文字小文字は区別せずにまとめる。候補になるのは、直した回数が 3 回以上（`LEARN_MIN_FIXES`）で、そのままだった回数が直した回数より少なく、保存済みの辞書がまだ扱っていない（どの語の誤りやすい書き方にも入っていない）もの。直した回数の多い順に 30 件まで |
| **記録** | `userData/learned-terms.json`（`{ version: 1, pairs: [{ from, to, fixes, kept, lastFixed, dismissed }] }`）。文そのものは残さない。録音のたびに書くので config.json とは分けた。一時ファイルに書いてから置き換える。300 件を超えたら、直した回数が少なく古いものから消す。読み込み時に形の崩れた記録は落とす |
| **設定画面** | 「辞書」の先頭に「覚えた言葉の候補（N）」（[`DictionaryPanel.tsx`](../src/renderer/src/views/settings/DictionaryPanel.tsx)）。1 件は「kube ← クベ」と、直した回数・そのままだった回数。「辞書に入れる」は `addLearnedCandidate()`（[`shared/learning.ts`](../src/shared/learning.ts)）で、同じ表記の語があればその誤りやすい書き方に足し（入口は変えない）、なければ `source: 'learned'` の語として足す（一覧に「学習」の札）。検査は手で登録するときと同じで、通らない候補は理由を出してボタンを無効にする。語の編集中も無効。ほかの辞書の変更と同じく「保存」で反映する。「外す」はすぐに記録へ反映し、その直し方はもう候補に出さない。保存すると main が辞書の扱う直し方の記録を消す（`forgetLearnedCovered()`。辞書から消したあと、また直されたら候補に戻る）。サイドバーの「辞書」に候補の数を出す。末尾に ON/OFF、記録している直し方の数、「記録を消す」（確認ダイアログあり） |
| **計測・ログ** | `latency.jsonl` に `learnedFixes`（その録音で見つけた直し方の数。覚える設定のときだけ）。ログは `learning: N fix(es) recorded, M candidate(s)`。話した語はログに出さない |
| **共有にしたもの** | 誤りやすい書き方の当たり方（英数字の語の途中では当たらない）を `misspellingPattern()`（[`shared/dictionary.ts`](../src/shared/dictionary.ts)）に移し、置換と「そのままだった回数」で同じものを使う |

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る
- esbuild で書き出した関数に例を通し、差の切り出し 29 例がすべて期待どおり（クベ → kube、タイプScript → TypeScript、kubeコントロール → kubectl、ネクストjs → Next.js、スーパーベースクライアント → Supabase だけ、github → GitHub、エーピーアイ → API、ことだま → Kotodama、ＡＰＩ → API。フィラーの削除・聞く → 聴く・だけど → ですが・十五 → 15・リポジトリー → リポジトリ・句点の追加・「文を整える」の例文・長すぎる区間は覚えない）
- 記録・候補・保存の 37 項目がすべて期待どおり（3 回で候補、そのままだった回数で「以降 → 移行」が候補から外れる、`cubes` の中は数えない、大文字小文字をまとめる、外す、辞書が扱う語の後始末、300 件の上限、読み込みの検査、辞書への入れ方（新しい語・既存の語に足す・5 個の上限・100 件の上限・衝突）、置換の当たり方が変わっていないこと、ファイルに文を残さないこと、記録を消す）
- 補正が失敗・打ち切りの区間は材料にしない、材料の入力はルール辞書の置換後の文であることを、パイプラインに区間を流して確かめた
- 設定画面を偽の API で Electron の中に描き、画面写しで見た。候補 3 件・サイドバーの数・ON/OFF が出る。「辞書に入れる」で既存の kube に「← クベ」が付き、「外す」で記録へ送られ、数が 3 → 1 になり、「保存」で辞書に入る

**未確認**

- 実際の AI 補正の直し方で、使える候補が集まるか（3 回で候補にするのが早すぎないか・遅すぎないか、言い回しの直しが混ざらないか）。とくに「文を整える」で使うとき
- 差の切り出しで拾えない直し方（漢字の語の一部だけが変わる、英字とカタカナが入り組む）がどれくらいあるか
- 「そのままだった回数」で、文脈で書き分ける語（以降 / 移行、回収 / 改修）を見分けられるか
- 実機で learned-terms.json が書けるか（配布ビルドの userData）

### 画面に見えている名前で書ける（感動 D の最小の実装。2026-12-15 実装済み・実機確認待ち）

[usability-roadmap](./usability-roadmap/README.md) の感動 D（[04-delight-ideas.md](./usability-roadmap/04-delight-ideas.md)）。録音を始めたときに前面が VS Code 系のエディタなら、ウィンドウ名から開いているプロジェクトを選び、そのファイル名の一覧を AI 補正に渡す。「レコーディングのティーエス」が「@src/main/recording.ts」と書けるようにする。04 の「最小の試作」（フォルダを 1 つ登録してファイル名だけ渡す）に、ウィンドウ名でのフォルダ選びを足した。関数名と文字起こしのヒント（`keywords`）への受け渡しは後回し。macOS だけ。

| 項目 | 実装内容 |
| --- | --- |
| **設定** | `AppConfig.projectFolders: string[]`（既定 `[]`、10 個まで）と `projectFileMentions`（既定 `true`。`@` 付きのパスで書く）。設定の「AI補正」→「プロジェクトのファイル名（試作）」（[`ProjectFilesGroup.tsx`](../src/renderer/src/views/settings/ProjectFilesGroup.tsx)、macOS だけ表示）。フォルダはダイアログで選び（IPC `project:pickFolder`）、ほかの設定と同じく「保存」で反映する。フォルダごとに渡すファイルの数か使えない理由を出す（IPC `project:inspect`）。同じ名前のフォルダが 2 つあれば、ウィンドウ名で見分けられないと出す。`loadConfig()` で絶対パス以外・重複を落とす（[`shared/project.ts`](../src/shared/project.ts)）。「すべて初期値に戻す」の対象外 |
| **前面のアプリ** | 新規 [`front-app.ts`](../src/main/front-app.ts)。`lsappinfo front` と `lsappinfo info -only bundleid -only pid` で取る（追加の許可なし、約 10ms）。VS Code・Insiders・VSCodium・Cursor・Windsurf のときだけ先へ進む（`EDITOR_BUNDLE_IDS`） |
| **ウィンドウ名** | アクセシビリティの仕組み（AX）で、前面のアプリのフォーカスのあるウィンドウの `AXTitle` を読む。`osascript -l JavaScript` の JXA から `AXUIElementCopyAttributeValue` を呼ぶ（約 70ms）。関数の型を `ObjC.bindFunction` で明示する（明示しないと CF の値の受け渡しで JXA が落ちる例があった）。kotodama がキー送出のために持っているアクセシビリティの許可で読め、許可がなければエラー番号（-25211 / -25204）が返るだけでダイアログは出ない。別のプロセスなので、落ちても kotodama は止まらない。**nut.js の `getWindowTitle` は使わない**: ウィンドウ一覧の名前（`kCGWindowName`）を読むので画面収録の許可が要り、許可がないと nut.js の包み（`permissionCheck.js`）が許可を求めるダイアログを出す |
| **フォルダの選び方** | 新規 [`project-terms.ts`](../src/main/project-terms.ts) の `matchProjectFolder()`。ウィンドウ名を「 — 」（Windows は「 - 」）で区切り、登録したフォルダの名前と一致する部分があればそのフォルダ（未保存の印「●」は除く。部分一致はしない。同じ名前が 2 つなら選ばない）。ウィンドウ名が読めないときは、登録が 1 つだけならそれを使う。読めたのに一致しなければ使わない（別のプロジェクトを開いている） |
| **ファイルの集め方** | `git ls-files`（追跡中と、無視していない新しいファイル）。`-z` と `core.quotepath=false` で日本語のファイル名もそのまま読む。画像・音声・フォント・圧縮・ロックファイル・`.map` などは除く。多いときは 300 件（`PROJECT_FILES_MAX`）まで、作業中の新しいファイル → 最近 200 コミットで変更したもの → 浅い順。5 分ごとに作り直す。git は `/opt/homebrew/bin` `/usr/local/bin` を先に探し、`/usr/bin/git` は `xcode-select -p` が通るときだけ使う（開発ツールがないとインストールのダイアログを出すため） |
| **いつ調べるか** | `startRecording()` で、AI 補正が ON でフォルダを登録しているとき、選択の検出（Cmd+C）より前に並行して始める（開始を待たせない。ピルは `showInactive()` なので前面は変わらない）。3 秒で打ち切る。音声編集には渡さない。`TranscriptPipeline` は区間の補正を始めるときにこの結果を待つ（ふつうは最初の区間が確定する前に終わっている） |
| **AI 補正への渡し方** | `withCustomRules()` の末尾、用語集のさらに後ろに【プロジェクトのファイル】として一覧を付ける（並びは固定部分 → 追加ルール → 用語集 → ファイル。後ろほど録音ごとに変わる）。指示は「ファイルを指していると判断できるときだけ一覧のパスで書く・一覧にないパスを作らない・ファイルを指していない普通の語は変えない・パスに直すのは表記の修正」。プロジェクトがなければ prompt は今までと 1 文字も同じ |
| **ピル** | 聞き取り中と確定処理中に「kotodama のファイル名で書きます」のチップを出す（IPC `recording:project`） |
| **計測・ログ** | `latency.jsonl` に `app`（前面のアプリのバンドル ID）、`project`（`window-title` / `only-folder` / `no-match` / `not-editor` / `no-app` / `files-failed` / `timeout`）、`projectFiles`（渡したファイルの数）。AI 補正 ON でフォルダを登録しているときだけ。ログは `project: kotodama (81 files) via window-title, app=com.microsoft.VSCode`。ウィンドウ名が読めなければ `window title unavailable: AX -25211`。ウィンドウ名そのものは出さない |

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る
- この Mac で、前面のアプリ（VS Code）が取れる。作業中のシェル（アクセシビリティの許可なし）からはウィンドウ名が読めず（AX -25211）、登録が 1 つならそのフォルダのファイル 81 件を渡す。所要 70〜130ms。作業中の新しいファイルが先頭、日本語のファイル名もそのまま
- JXA で CF の値を受け取る書き方（`bindFunction` で `id *`）が正しく動くことを、許可の要らない関数で確かめた
- 関数に例を通し、23 項目が期待どおり（ウィンドウ名からのフォルダ選び 10 通り、設定の検査、353 ファイル（画像とロックファイルを除く）のリポジトリで 300 件に切って作業中・最近変更したものが先・無視したファイルと画像が入らない、prompt の並びと `@` の有無・プロジェクトなしで今までと同じ、学習がファイルへの直しを覚えない）
- 補正は、プロジェクトを調べ終わるまで待ってから始まる（パイプラインに区間を流して確かめた）
- 設定画面を偽の API で描いて画面写しで見た。フォルダの状態（81 件・4,210 件のうち 300 件・git でない）、削除・追加・保存

**未確認**

- kotodama 本体（アクセシビリティの許可あり）から、VS Code のウィンドウ名が読めるか。読めなければ、ログに `window title unavailable` が出て、登録が 1 つのときだけ働く
- AI 補正が、話したファイルを正しいパスに直すか。ファイルを指していない普通の語（「レコーディング」の話）までパスにしないか
- Claude Code（VS Code 拡張・端末版）が、貼った `@src/main/recording.ts` をファイル参照として扱うか
- ファイル名の一覧で prompt が長くなった分（見込みで 81 件なら約 1,000 トークン、300 件なら数千トークン）、補正がどれだけ遅くなるか。`latency.jsonl` の `projectFiles` で分けて比べる

### 話した内容を失わない・履歴と再貼り付け（補強 1・4。2026-12-15 実装済み・実機確認待ち）

[usability-roadmap](./usability-roadmap/README.md) の補強 1 と 4（[03-proposals.md](./usability-roadmap/03-proposals.md)）。失敗したときに、確定した文と音声を捨てずに残し、知らせる。結果は履歴に残し、トレイから貼り直せる。03 の変更内容は 1・4 とも全部入れた（4 の「任意のホットキー」も入れた）。

| 項目 | 実装内容 |
| --- | --- |
| **失敗も記録する** | [`latency.ts`](../src/main/latency.ts) の `report(outcome, error)`。`latency.jsonl` に `outcome`（`ok` / `partial` = 一部の区切りを聞き取れないまま貼った / `copied` = 貼れずクリップボードへ / `empty` = 文がなかった / `cancel` / `error` / `timeout`）と `error`（200 文字まで。`sk-...` は伏せる）を残す。停止前に終わったセッション（中断・録音中のエラー）も書き、停止からの時刻は空になる。ほかに `stage`（終わった段階: `connecting` / `recording` / `finalizing`）、`rescued`（`pasted` = 確定した分を貼った / `history` = 履歴に残した）、`failedSegments`。`outcome` のない古い行は `ok`。待ち時間を集計するときは `outcome` が `ok` の行に絞る。`at`（書いた時刻）は 2026-12-16 から端末の時刻を時差つきで書く（日本の設定なら `2026-12-16T14:11:10.123+09:00`）。それより前の行は UTC（末尾が `Z`）。どちらも `Date.parse` で同じ時刻に戻せる |
| **停止後の 8 秒の保険** | これまでは確定した区切りも貼らずに黙って終えていた。今は [`TranscriptPipeline.giveUp()`](../src/main/transcript-pipeline.ts) で確定待ちをやめ、確定した区間だけで `finalize()` して貼る（補正は締切まで待つ）。ピルに「最後の部分の文字起こしが返りませんでした。確定した分を貼りました（音声は履歴に残しました）」。1 つも確定していなければ「文字起こしが返りませんでした。音声を履歴に残しました」 |
| **接続エラー・切断** | [`recording.ts`](../src/main/recording.ts) の `failSession()`。**録音中**なら、確定した区間の文（補正が済んでいれば補正後）と音声を履歴に残し、貼らない（話している最中なので）。ピルに「接続が切断されました。途中までの文を残しました（トレイの「最近の結果」）」。**確定処理中**（停止後）なら、8 秒を待たずに確定待ちをやめて確定した分を貼る。確定がそろった後のエラーは無視して最後まで貼る（補正と貼り付けは接続を使わない）。終わったセッションの接続から届く遅れのイベントは無視する（`pipeline === sessionPipeline` で確かめる） |
| **区切りの失敗** | `...transcription.failed` は `onSegmentFailed` で受け、空の区間として確定させて数える。ピルに「一部を聞き取れませんでした（音声は履歴に残します）」のチップ。停止後は聞き取れた分を貼り、音声を残す |
| **音声を残す** | 新規 [`recovery.ts`](../src/main/recovery.ts) の `AudioKeeper`。録音中の PCM（24kHz・16bit・mono）をメモリに持つ（24MiB ≒ 8.7 分まで。超えた分は捨てる）。失敗したとき（途中まで・失敗）だけ履歴に渡す。0.3 秒より短ければ残さない |
| **文字起こしし直す** | `transcribeFile()`。WAV の頭（44 バイト）を付け、multipart を自前で組んで `POST /v1/audio/transcriptions` に送る（`gpt-transcribe`、`languages[]`、用語辞書の表記を `keywords[]`、`response_format=json`、120 秒で打ち切り）。結果に辞書の置換と、ディクテーションで AI 補正が ON なら補正（全文 1 回、プロジェクトのファイル名は渡さない）をかけ、履歴を「文字起こしし直し」に書き換えて音声を消す。トレイからなら結果をクリップボードに入れ、ピルに「文字起こしし直しました。⌘V で貼れます」（前面のアプリが変わっているかもしれないので、勝手には貼らない）。音声編集の指示は書き換えに使わず、指示の文だけ残す。新規 [`history-actions.ts`](../src/main/history-actions.ts) |
| **貼る前の許可の確認** | [`text-injector.ts`](../src/main/text-injector.ts) の `pasteOrCopy()`。macOS でアクセシビリティの許可がなければ、キーを送らずクリップボードに入れ、ピルに「アクセシビリティの許可がないので貼れませんでした。⌘V で貼ってください」。録音・トレイ・ホットキーの貼り付けで使う |
| **音声編集の失敗** | 書き換えに失敗したら、話した指示を履歴に残す（これまでは消えていた）。文字起こしが欠けたら（途中まで・区切りの失敗）、欠けた指示で選択範囲を書き換えないよう編集せず、指示と音声を残す |
| **履歴** | 新規 [`history.ts`](../src/main/history.ts)。1 件は日時・モード・録音を始めたときの前面のアプリの名前（`lsappinfo` の `LSDisplayName`。macOS だけ）・文字起こしの生の文・貼った文・結果（貼った / 貼れずクリップボードへ / 途中まで / 失敗 / 文字起こしし直し）・理由・音声の長さ（[`shared/history.ts`](../src/shared/history.ts)）。中断（Esc）と何も話さなかった録音は残さない。`userData/history.bin` に API キーと同じ `safeStorage` で暗号化して書く。音声は `userData/recovery/<id>.bin`（PCM を暗号化）。音声は新しい 3 件・3 日まで（回線が悪いと続けて失敗しやすいので、03 の「直近 1 件」から広げた）。書き終えるまでは音声をメモリにも持つ。一時ファイルに書いてから置き換え、書く順番は呼んだ順。読めない・形の崩れた項目は落とす。OS の暗号化が使えなければ平文では書かず、メモリだけに持つ |
| **設定** | 設定の「一般」→「履歴」（新規 [`HistoryGroup.tsx`](../src/renderer/src/views/settings/HistoryGroup.tsx)）。`AppConfig.historyEnabled`（既定 `true`）、`historyMax`（20 / 50 / 100 / 200、既定 50）、「履歴を開く…」「すべて消す」。OFF にして保存すると、ディスクの履歴と音声を消し、kotodama を終了するまでメモリにだけ持つ（トレイから貼れる・文字起こしし直せる）。ON に戻すとメモリの分を書く |
| **トレイ** | [`tray.ts`](../src/main/tray.ts) に「最近の結果」。新しい 5 件を「12:03  先頭 30 文字」で並べ、選ぶと 150ms 待ってから（メニューが閉じて前のアプリに戻るのを待つ）前面のアプリに貼る。途中までは「途中まで: …」、音声があれば「音声から文字起こしし直す（45 秒）」の行。録音の開始から貼り付けまでの間は押せない（クリップボードを使うので、録音中のコピーの見張りとぶつかる）。末尾に「履歴を開く…」。履歴が変わるたびにメニューを作り直す |
| **履歴の画面** | 新規 [`HistoryView.tsx`](../src/renderer/src/views/HistoryView.tsx)（`#history`、`openHistoryWindow()`）。新しい順に、日時・アプリ・音声編集の印・結果の札・理由・文。「文字起こしの生の文」で切り替え、コピー・削除・音声から文字起こしし直す（失敗したら理由を出す）・すべて消す。履歴が変わると main が送り直す（IPC `history:changed`。設定と履歴の画面にだけ送る） |
| **最後の結果をもう一度貼る** | 設定の「ホットキー」に任意のホットキー（`AppConfig.pasteLastHotkey`、既定は空 = 使わない）。押すと、貼れる文のある最新の履歴を貼る。押した修飾キーが混ざらないよう 350ms 待つ。録音のホットキーと同じキーは保存時に止める。[`hotkeys.ts`](../src/main/hotkeys.ts) は 2 つを登録し、外すのは自分で登録したキーだけにした（これまでは `unregisterAll()` で、録音中に保存すると Escape も外れていた） |
| **ピルの知らせ** | 録音の外で出す知らせ（IPC `overlay:notice`、`showOverlayNotice()`）。文字起こしし直しの途中と結果。5 秒で消す。録音を始めたら消す |

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る
- `recording.ts` を、接続・貼り付け・画面だけ偽物にして動かし、13 場面で、貼った文・履歴・計測ログ・ピルの文を確かめた（35 項目、すべて期待どおり）。ふつうに貼る、停止後 8 秒返らない（確定した分を貼る・音声を残す・`timeout`）、録音中に切断（貼らずに途中までと音声を残す）、接続中の API キーのエラー（履歴なし・キーを伏せる）、確定処理中の切断（8 秒待たずに確定した分を貼る）、確定後のエラー（無視して貼る）、区切りの失敗（チップ・聞き取れた分を貼る）、許可なし（`copied`）、Esc（何も残さない・`cancel`）、無言（`empty`）、接続が開かないまま停止（音声を残す）、音声編集の指示が欠けた（編集しない）・編集の失敗（指示を残す）・成功
- 履歴の保存（30 項目）: 暗号化して書く（平文が見えない）、再起動後に読める、件数と音声の上限・期限、書き換え・削除・すべて消すでファイルも消える、OFF でディスクから消してメモリに残す・ON で書き戻す、壊れたファイル・危ない id を落とす、暗号化が使えないときはメモリだけ、書き終える前でも音声を読める
- 履歴の操作（22 項目）: 最新の貼れる結果を貼る（350ms 待つ）、トレイから貼る（150ms 待つ）、録音中は貼らない、許可がなければ知らせる、文字起こしし直し（辞書・AI 補正・音声を消す・クリップボードと知らせ）、失敗しても音声を残す、画面からはクリップボードを使わない、音声編集の指示は補正しない、2 回押しても 1 回だけ送る
- ファイル文字起こし（19 項目）を手元の偽の API で確かめた: WAV の頭、multipart（モデル・`languages[]`・日本語の `keywords[]`・ファイル）、エラー文（キーを伏せる）、JSON でない応答、接続できない。Electron 本物の `net.fetch` でも、Buffer の本文で 144,795 バイトが壊れずに届いた
- 区切りの管理（確定待ちをやめる・失敗を数える・今ある文）、トレイの行（30 文字・途中まで・文字起こしし直し・5 件・Windows の &）、計測ログ（停止前のエラー・キーを伏せる）を例で確かめた（30 項目）。トレイのメニューを Electron で組み立てられる
- 履歴の画面・設定の「一般」「ホットキー」・ピルを偽の API で描いて画面写しで見た。文字起こしし直し（最中の表示・失敗の理由）、生の文の切り替え、コピー、同じホットキーで保存を止める、件数・ON/OFF・ホットキーの保存

**未確認**

- 03 の完了条件: ネットワークを切って録音して止めると、エラーが出て、確定済みの文が履歴に残るか。残した音声から文字起こしし直せるか。失敗が計測ログに残るか
- 03 の完了条件: 3 回話したあと、トレイから 2 回前の結果を選ぶと、前面のアプリに貼られるか（トレイのメニューを閉じたあと、前のアプリに入力が戻るか。Windows は特に未確認）
- 本物の `gpt-transcribe` の応答・精度・待ち時間（API キーで送っていない）。`languages[]` と `keywords[]` を受け付けるか
- 本物の切断（Wi-Fi を切る）で、ws がどのイベントを出し、どの文がピルに出るか
- 本物の `safeStorage` で履歴が読み書きできるか（API キーで使っているので動く見込み）
- 「最後の結果をもう一度貼る」で、350ms より長く修飾キーを押していたときに、別の操作にならないか

### 貼ったあとに声で直す（感動 C の試作。2026-12-15 実装済み・実機確認待ち）

[usability-roadmap](./usability-roadmap/README.md) の感動 C（[04-delight-ideas.md](./usability-roadmap/04-delight-ideas.md)）。声で入力して貼ったあと、選択しなくても「やっぱり 4 時」「もっと短く」と話せば、今貼った文が直る。続けて何度でも直せる。04 で「試して決める」としていた始め方は、ユーザーと相談して「貼った直後の Control 1 回 ＋ 任意のホットキー」にした。貼るたびにピルへ案内は出さない（設定画面の説明だけ）。

| 項目 | 実装内容 |
| --- | --- |
| **直す相手** | 新規 [`voice-fix.ts`](../src/main/voice-fix.ts) の `rememberResult()`。録音で貼った文・トレイやホットキーで履歴から貼った文・直した文を覚え、貼った直後の前面のアプリ（pid）も持つ。選択範囲の書き換え（音声編集）の結果と、貼れなかった文（許可がない）は、直せるが置き換えない印を付けて覚える |
| **始め方** | macOS で Control ダブルタップが ON のとき、貼ってからほかの操作をする前（1 分以内）に Control を 1 回押す。2 回目を待つので 0.4 秒遅れて始まる。Control を押している間にほかのキー（Shift も）を押したら 1 回押しに数えない。ほかに任意のホットキー（`AppConfig.fixHotkey`、既定は空）。ホットキーは期限なしで、録音中に押すと止める。直す相手がない・OFF のときはピルで知らせる。[`global-keys.ts`](../src/main/global-keys.ts) の `setSingleTapHandler()`、[`hotkeys.ts`](../src/main/hotkeys.ts) の `fixTap` / `startFix` |
| **直すモードの録音** | [`recording.ts`](../src/main/recording.ts) の `startFixRecording(text)`。選択の検出（Cmd+C）をせず、覚えた文を `editOriginalText` に入れる。`RecordingMode` に `fix` を足した。ピルは「直す内容を聞き取り中」「直しています…」と「直す文: 先頭 24 文字」。録音中のコピーとプロジェクトのファイル名は使わない |
| **直す指示** | [`voice-edit.ts`](../src/main/voice-edit.ts) の `applyVoiceEdit(..., 'last')`。音声編集とは別の system prompt（`FIX_SYSTEM_PROMPT`）。一部の訂正（「3 時じゃなくて 4 時」）は該当する所だけ直す、編集の指示（「もっと短く」）は全体を書き換える、迷ったら変更を最小にする。音声編集の prompt は変えていない |
| **置き換え** | `deliverFix()`。置き換えてよいときだけ Cmd+Z を送り、80ms 待ってから直した文を貼る。直した文は次に直す相手になる（続けて Control 1 回で直せる） |
| **置き換えてよいか** | 貼ってからほかのキー・クリックがない、前面のアプリ（pid）が貼ったときと同じ、ターミナルではない（Terminal・iTerm2・Warp・kitty・WezTerm・Alacritty・Ghostty・Hyper・Rio・Tabby）、アクセシビリティの許可がある、キーを見張れている、の全部。満たさなければ直した文をクリップボードに入れ、ピルに「直した文をクリップボードに入れました。⌘V で貼れます（理由）」。Windows は前面のアプリが分からず、ターミナルで Ctrl+Z を送ると動いているプログラムが止まるので、いつもクリップボード |
| **ほかの操作の見張り** | `global-keys.ts` の `setActivityListener()`。uiohook の keydown（修飾キーだけの押下は除く）と mousedown。スクロールとマウスの移動は数えない。kotodama のホットキー 3 つ（[`key-match.ts`](../src/main/key-match.ts) で書き方を打鍵に直して照らし合わせる。読めない書き方は数える側）、録音中と後始末から 0.5 秒の Escape、kotodama が 0.3 秒以内に送った Cmd+V / Cmd+Z / Cmd+C（[`keyboard.ts`](../src/main/keyboard.ts) の `wasSentByKotodama()`）は数えない。新しい録音を始めたら置き換えない。キーの中身は照らし合わせにだけ使い、記録もログにも出さない |
| **キーの見張りの動かし方** | フックは、Control ダブルタップか「声で直す」（macOS）のどちらかが ON の間だけ動かす。ダブルタップが OFF でも、声で直すために動く。`applyKeyHook()` が設定に合わせる。権限の確認（[`permissions.ts`](../src/main/permissions.ts)）も両方を見る |
| **失敗したとき** | 指示が欠けた（区切りの失敗・時間切れ）・AI が直せなかった・Esc で中断したときは、貼った文に触らない。録音中に切れたときは、指示と音声だけ履歴に残す（指示を貼れる文にはしない） |
| **履歴と計測** | 履歴は `mode: 'fix'`（画面に「声で直した」）、生の文が指示、文が直した文。置き換えなかったときは「貼れず（クリップボードへ）」と理由。`latency.jsonl` に `mode=fix`、`fixReplaced`、`fixBlocked`（置き換えなかった理由の印） |
| **設定** | `AppConfig.voiceFix`（既定 `true`。始めるのは利用者の操作だけなので ON にした）。設定の「AI補正」→「音声編集」に「貼ったあとに、声で直す（試作）」。「ホットキー」に「直前の結果を声で直す（試作）」（ほかのホットキーと同じキーは保存時に止める） |

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る
- キーの見張り・ホットキー・声で直す部分を、uiohook と nut.js（キー送出）だけ偽物にして動かした（54 項目、すべて期待どおり）。偽の nut.js は、本物と同じく送ったキーを少し遅れて見張りにも届ける。Control 1 回で 0.4 秒後に始まる・2 回ならいつもの録音・Control+Shift は数えない、取り消し → 貼り付けの順、送ったキーで古くならない・続けて直せる、クリック・文字キー・利用者の Cmd+V で置き換えない、kotodama のホットキーと録音中の Escape は数えない、前面のアプリが変わった・ターミナル・アプリが分からない・許可がない・見張れない・選択の書き換え・貼れなかった文、新しい録音のあと、1 分の期限、ホットキーの重なりと戻し方、OFF・ダブルタップ OFF のときの動き
- Windows 向けに組んでも確かめた（5 項目）。Alt+Ctrl はこれまでどおり、見張らない、Ctrl+Z は送らずクリップボード
- 録音の流れを偽物の接続で、直すモードを中心に 11 場面動かした（27 項目）。選択を調べない、AI に直前の文と指示を渡す、届けた文・履歴・計測ログ・ピル、置き換えられないとき、AI の失敗、指示の欠け、録音中の切断、キー送出の失敗、無言、Esc。ログに文の中身が出ない。前からの 13 場面（35 項目）と履歴の操作（23 項目）、履歴の保存（30 項目）も通る
- ピル（直すモード・置き換えなかった知らせ）、設定の「AI補正」「ホットキー」、履歴の「声で直した」を画面写しで見た。同じキー・無効なキーで保存を止める、ON/OFF とキーの保存

**未確認**

- 本物のアプリで、Cmd+Z 1 回で貼った文がちょうど消えるか（VS Code・Claude Code の VS Code 拡張・Chrome・Slack）。消えずに直した文が後ろに足されたり、別の文まで消えたりしないか
- VS Code のターミナル（Claude Code の端末版など）。前面のアプリは VS Code なので置き換えようとするが、取り消しが効かず、直した文が後ろに足される見込み
- 本物の uiohook で、kotodama が送った Cmd+V・Cmd+Z の知らせがどれくらい遅れて届くか（0.3 秒以内として数えない）。globalShortcut で登録したキーも見張りに届くか（届かなくても困らない）
- 「やっぱり 4 時」「もっと短く」「英語にして」で、AI が期待どおりに直すか。一部の訂正で、関係ない所まで変えないか
- Control 1 回が自然か。ゆっくりした 2 回押し（0.4 秒より間が空く）で、直す録音が始まってすぐ止まることがある

### 小さな改善と止め方の追加（補強 5〜11。2026-12-16 実装済み・実機確認待ち）

[usability-roadmap](./usability-roadmap/README.md) の補強 5〜11（[03-proposals.md](./usability-roadmap/03-proposals.md)）。03 の変更内容は全部入れた。03 と変えたところは各行に書いた。

| 項目 | 実装内容 |
| --- | --- |
| **5. クリップボードを控えて戻す** | 新規 [`clipboard-snapshot.ts`](../src/main/clipboard-snapshot.ts)。文字・HTML・RTF・画像・ブックマークを控える（画像は `image/` の形式があるときだけ読む）。[`selection.ts`](../src/main/selection.ts) の `captureSelectionIfAny()` は、Cmd+C の前に控え、選択がなければ全形式を戻す（これまでは文字だけ戻していたので、画像が消えていた）。音声編集を Esc・エラーで終えたときも、クリップボードに選択の文が残っていれば控えた中身に戻す |
| **5. 貼ったあとに戻す** | `AppConfig.restoreClipboard`（既定 OFF。設定の「一般」→「クリップボード」）。ON なら [`text-injector.ts`](../src/main/text-injector.ts) の `injectText()` が貼る前に控え、0.7 秒後に戻す。戻す前にほかの中身がコピーされていたら（貼った文でなくなっていたら）戻さない。音声編集では、選択を調べる前の中身に戻す。次の貼り付け・録音の開始の前に、待っている戻しを先に済ませる（録音中のコピーの見張りが、戻した中身を拾わないように）。Finder でコピーしたファイルとアプリ独自の形式は戻せない（Electron の `clipboard.write` が扱えない。ファイルは名前の文字に戻る） |
| **6. ピルの表示** | [`OverlayView.tsx`](../src/renderer/src/views/OverlayView.tsx)・[`styles.css`](../src/renderer/src/styles.css)。途中の文は 4 行を超えたら末尾を見せる（下端に寄せ、上端を薄くする）。90 文字を超えたら文字を少し小さくする。聞き取り中は経過時間（0:12）と音量のメーター（5 本）。停止後は「補正中 1/3」（待つ区切りの数。待たない区切りは数えない） |
| **6. 音量** | 新規 [`audio-level.ts`](../src/main/audio-level.ts)。03 は `vad.ts` の値を使う案だったが、vad.ts は無音の区切りを決める専用なので、PCM から RMS を別に計る。-60〜-10 dB を 0〜1 にし、100ms ごとの最大を送る。ピルにだけ送る（`windows.ts` の `sendToOverlay()`、IPC `recording:level`）。進み具合は IPC `recording:progress` |
| **7. 短い発話は補正を待たない** | [`transcript-pipeline.ts`](../src/main/transcript-pipeline.ts) の `isQuickSegment()`。15 文字以下で、カタカナ（半角・長音を含む）・英字・数字（全角を含む）を含まない区切りは、停止後に補正を待たず、辞書の置換だけで貼る。補正が先に終わっていれば補正後の文を使う。整える強さが「表記だけ」以外なら、フィラー（えーと など）を含む区切りも待つ。`AppConfig.quickShortSegments`（既定 ON。設定の「AI補正」）。`latency.jsonl` に `quickSkipped`（待たなかった区切りの数） |
| **8. 止めて送信** | 止めるときに Shift を押していれば（Control 1 回で止める・長押しのキーを離す）、または「止めて送信」のホットキー（`AppConfig.sendHotkey`、既定は空。待機中に押すと録音を始める）で止めると、貼ったあと 120ms 待って Enter（[`keyboard.ts`](../src/main/keyboard.ts) の `pressEnter()`、nut.js の `Key.Return`）を送る。送るのは「アプリ別」で「止めて送信を許す」を ON にしたアプリだけで、送る直前に前面のアプリがまだそのアプリかを確かめる。聞き取れなかった部分がある・貼れなかった・音声編集のときは送らない。送らなかった理由はピルに出す（3.5 秒）。送ったあとは声で直す（感動 C）の置き換えをしない。`latency.jsonl` に `send`（`sent` / `not-allowed` / `app-changed` / `incomplete` など）。前面のアプリが分かるのは macOS だけなので、ホットキーの欄も macOS だけ出す |
| **9. アプリ別の設定** | 新規 [`shared/profiles.ts`](../src/shared/profiles.ts)・[`app-profiles.ts`](../src/main/app-profiles.ts)、設定の「アプリ別」（新規 [`AppProfilesPanel.tsx`](../src/renderer/src/views/settings/AppProfilesPanel.tsx)。macOS だけ）。バンドル ID ごとに、名前・整える強さ・言語・AI 補正に足す指示（500 文字まで）・止めて送信を許すか。30 件まで。録音を始めたときの前面のアプリで選び（300ms 待って分からなければふだんの設定）、そのセッションの設定だけ書き換える。指示は「（Slack で使うとき）口語のまま」の形でふだんの指示の前に足し、AI 補正と音声編集に渡す。追加は「最近録音したアプリから」（kotodama を起動してから録音したアプリ。メモリだけ、12 件）か、バンドル ID を打つ。ピルにアプリ名のチップ。`latency.jsonl` に `profile` |
| **10. 長押し録音** | [`global-keys.ts`](../src/main/global-keys.ts) の `setHoldKey()`。`AppConfig.holdKey`（右 Option / 右 Command。既定は使わない。macOS だけ。設定の「ホットキー」）。押した時点でマイクの起動と接続を始め、0.3 秒押し続けたら確定してピルを出す。離したら止める。確定前に離した・ほかのキーを押した（Option+文字など）ときは、マイクを止めて何も残さない（計測ログにも履歴にも）。確定前は、ピル・状態・選択の検出・Esc の登録・読み上げの停止・前の文を古くする処理をしない。選択範囲の書き換えには使えない（押しているキーが Cmd+C に混ざるため、選択を調べない）。API キーがない・マイクの許可がないときのエラーは、確定してから出す（Option+文字のたびに出さない）。キーの押しっぱなしの繰り返しは数えない |
| **11. ログイン時に起動** | 新規 [`login-item.ts`](../src/main/login-item.ts)。`AppConfig.launchAtLogin`（既定 OFF。設定の「一般」→「起動」）。配布ビルドの macOS・Windows だけ `app.setLoginItemSettings({ openAtLogin })` を呼ぶ（開発中に登録すると Electron 本体が入るので登録しない）。設定画面には OS 側の状態を出す（システム設定で外したら OFF に見える）。保存したとき、OS 側と違うときだけ呼ぶ。macOS で許可待ち（`requires-approval`）なら案内を出す。登録できなければ保存時にエラー |

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る
- 新しい部分を関数とスタブで 97 項目: 短い区切りの判定（カタカナ・英字・数字・フィラー・強さ）と待ち方・進み具合、音量の計算と間引き、アプリ別の設定の検査（重複・長さ・件数）と当てはめ、クリップボードの控えと戻し（文字・HTML・RTF・画像を持つ偽のクリップボードで。戻す前に書き換えられたら戻さない・次の貼り付けの前に先に戻す）、選択の検出で全形式を戻す、ログイン項目（開発中は登録しない・許可待ち・登録できない）、設定の検査、ホットキー 4 つの登録と重なり
- キーの見張りを偽の uiohook で 15 項目: 止めるときの Shift、長押しの確定・取り消し（短く押した・ほかのキー）・繰り返し・右 Command・フックを止めたときの後始末
- 録音の流れを偽の接続で 58 項目: アプリ別の設定（強さ・言語・指示・チップ・計測）、止めて送信（許したアプリだけ・前面が変わった・聞き取れなかった・貼れなかった・Enter の失敗・ピルの文）、長押し（確定前は何も出さない・取り消しで何も残さない・開始の途中で離した・確定してから貼る・Shift で送信・ほかの録音中は無視・API キーがないときは確定してからエラー）、音量はピルにだけ送る、クリップボードを戻す相手（音声編集は選択を調べる前の中身・Esc で戻す・ほかのコピーがあれば戻さない・録音の開始で先に戻す）。前からの試験（録音 35・直すモード 27・失敗からの回復 19・声で直す 54・Windows 5・履歴の操作 23・履歴の保存 30・区切りの管理 30 項目）も通る
- ピル（長い文の末尾・メーター・経過時間・補正中 1/3・チップ・送らなかった理由）と設定の「一般」「AI補正」「アプリ別」（候補から追加・重複のエラー・打って追加・外す）「ホットキー」（同じキーのエラー）を画面写しで見た。保存した値も確かめた

**未確認**

- 03 の完了条件（5）: 画像をコピー → 選択なしで録音して Esc → 画像がクリップボードに残っているか。本物のクリップボードで、HTML・画像を戻せるか。0.7 秒で、貼り付けに戻した中身が入らないか（重いアプリ）
- 03 の完了条件（6）: 30 秒話し続けても最新の言葉が見えるか。マイクを指でふさぐとメーターが止まるか
- 7: 短い文で同音異義語の誤りが目立たないか（既定 ON にしたので、気になれば OFF）。待ち時間がどれだけ縮むか（`quickSkipped` で分けて比べる）
- 8: 貼った直後（120ms 後）の Enter で、貼り付けの反映前に送られないか（Slack・Claude Code の VS Code 拡張・Chrome）。Shift を押したまま止めるのが自然か
- 9: 本物のアプリのバンドル ID で当てはまるか。指示の効き方
- 10: 右 Option・右 Command が uiohook で左右を区別して届くか（keycode 3640・3676）。日本語キーボードの「かな」「英数」とぶつからないか。押した時点で接続を始めるので、Option+文字を打つたびに STT の接続を張っては閉じる（料金は音声の分だけの見込み）
- 11: 自己署名・ad-hoc 署名のビルドで、macOS のログイン項目に登録できるか。Windows でも登録されるか

### Claude Code の知らせに声で返事する（感動 B の試作。2026-12-16 実装済み・実機確認待ち）

[usability-roadmap](./usability-roadmap/README.md) の感動 B（[04-delight-ideas.md](./usability-roadmap/04-delight-ideas.md)）。Claude Code の作業が終わると、kotodama が最後の返答の 1 文目を読み上げ、ピルに出す。返事を待つ間（既定 25 秒）に録音を始めると、その録音は貼らずに Claude Code に返り、Claude Code が作業を続ける。返事しなければ、そのまま終わる。既定 OFF。

| 項目 | 実装内容 |
| --- | --- |
| **窓口** | 新規 [`agent-bridge.ts`](../src/main/agent-bridge.ts)。`127.0.0.1:47823` だけで待ち受ける HTTP。合言葉（48 桁の 16 進）とポートは `userData/agent-bridge.json`（0600）に置く。断る要求: `Authorization: Bearer <合言葉>` が合わない（比べるのは `timingSafeEqual`）、`Origin` がある（ブラウザのページから）、`Host` が `127.0.0.1:<port>`・`localhost:<port>` でない（DNS rebinding）、本文が 1MB を超える、JSON でない。ポートが使われていたら、設定画面に「ポート 47823 がほかのアプリに使われています」 |
| **フック** | 04 の「`http` フックで 127.0.0.1 に送れるか」は確かめず、`command` フックで curl を呼ぶ形にした（設定画面の「Claude Code」に設定例を出し、「コピー」で入れられる）。設定例に合言葉は書き込まない。フックが実行のたびに `agent-bridge.json` から合言葉とポートを `sed` で読み（ホームの下なら `$HOME/...` で書く）、`curl` に渡す。Stop は `curl -sf -m 120 ... /claude/stop || true`（フックの timeout 130）、Notification は `-m 5 ... >/dev/null || true`。ファイルがない（窓口を一度も ON にしていない）ときは curl も呼ばずに終わり、kotodama が起動していない・合言葉が合わないときも何も出さずに終わる（Claude Code は普通に止まる）。設定ファイルに合言葉が残らず、ポートを変えても入れ直さなくてよい |
| **知らせ（Stop）** | `last_assistant_message` からマークダウン・コード・表・見出しを外し、1 文目を 80 文字までにして、macOS の `say -v Kyoko`（なければ既定の声。`execFile` で渡すのでシェルを通らない）で読み上げ、ピルに「Claude Code（プロジェクト名）」と文、返事の案内、残り秒数を出す。プロジェクト名は `cwd` の末尾。録音中に届いたら読み上げず、録音が終わってから出す。新しい知らせが来たら、前の知らせには `{}` を返す |
| **返事** | 返事を待つ間に録音を始める（Control ダブルタップ・ホットキー・長押し、どれでもよい）と、`RecordingMode` が `reply` になる。選択は調べず、アプリ別の設定も使わない。AI 補正はディクテーションと同じ。止めると貼らずに `{"decision":"block","reason":"<返事>"}` をフックに返す。ピルは「Claude Code（kotodama）への返事を聞き取り中」→「Claude Code（kotodama）に返しました」。録音を始めたら読み上げを止める。履歴は `mode: 'reply'`（画面に「Claude Code に返事」） |
| **返事の待ち方** | `AppConfig.agentReplySeconds`（15 / 25 / 45 秒、既定 25）。録音中は締切を止める。Esc・聞き取れなかったときは返事を返さず（欠けた返事で作業を続けさせない）、残りの時間（最短 8 秒）だけまた待つ。1 つの知らせは 110 秒で必ず `{}` を返す（curl の 120 秒より前）。そのとき録音中なら、返事はクリップボードに入れて「Claude Code が待つのをやめていました。返事はクリップボードに入れました」。Claude Code 側で止めた（curl が切れた）ときも知らせを消す |
| **通知（Notification）** | 「許可待ちです」などを読み上げてピルに 6 秒出すだけ。答えない（許可の確認に声で答えない。04 のリスクのとおり）。返事を待っている知らせがあれば、そちらを出したままにする |
| **設定** | 設定の「Claude Code」（新規 [`AgentPanel.tsx`](../src/renderer/src/views/settings/AgentPanel.tsx)）。`AppConfig.agentBridge`（既定 OFF）、`agentSpeak`（読み上げ。既定 ON）、`agentReplySeconds`。窓口の状態、フックの設定例と「コピー」（合言葉が入らないので、窓口が OFF でも出す）、「試す」（Claude Code の代わりに知らせを出す。返事はピルに出すだけで、どこにも送らない） |
| **ログ** | 返答や返事の中身は出さない（長さだけ）。`agent bridge: prompt #N (31 chars), waiting 25s for a reply` / `replying to prompt #N (12 chars)` / `prompt #N timeout` など |

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る
- 窓口を本物の HTTP で動かした（新しい部分の 97 項目の一部）: 合言葉・Origin・Host・大きすぎる本文・JSON でない要求を断る、知らせ → 返事で `block` と `reason` が返る、返事がなければ締切で `{}`、新しい知らせで前の知らせに `{}`、curl が切れたら知らせを消す、録音中の締切の止め方と、やめたときの待ち直し、通知は答えないこと、要約（マークダウン・見出し・コード・長い文）、合言葉のファイルが 0600
- 設定例のコマンドそのものをシェルで動かした（6 項目と、偽の `HOME` で 12 項目）: 返事があれば `{"decision":"block",...}` を出す（bash と sh）、返事がなければ `{}`、Notification は何も出さない、合言葉が違う・kotodama が止まっている・合言葉のファイルがないときは何も出さずに 0 で終わる、返事の中の `"`・`$HOME`・バッククォートがそのまま渡る、1 行に詰めた JSON でも読める、ホームの外の変わった名前のフォルダ（`"`・`$`・バッククォート入り）でも読める
- 録音の流れを偽の接続で: 返事の録音は貼らずに返す、選択を調べない、聞き取れなかったら返さず待ち直す、待つのをやめられていたらクリップボードへ、接続が切れたら返さずにエラー表示のあとで知らせを出し直す、知らせがなければふつうに貼る
- ピル（知らせ・残り秒数・返事の聞き取り中・返した）と設定の「Claude Code」（ON・OFF・ポートのエラー）を画面写しで見た。`say -v '?'` に Kyoko があることを確かめた（音は鳴らしていない）

**未確認**

- 本物の Claude Code（VS Code 拡張と端末版）で、Stop フックの `block` と `reason` が効いて作業が続くか。フックの出力の形をそのまま受け取るか
- 返事を待つ間（最大 25 秒）、Claude Code が動いたままに見えることが邪魔にならないか
- 要約が 1 文目で足りるか（長い返答・表から始まる返答・英語の返答）。Kyoko の読み上げが聞き取りやすいか
- 続けて返事をしたときの動き（Claude Code の `stop_hook_active` が付いた 2 回目以降の Stop でも、また知らせる作り。止めたければ返事をしない）
- ポート 47823 がほかのアプリとぶつからないか（変えるときは `agent-bridge.json` の `port` を書き換えて kotodama を再起動する。フックは実行のたびにポートを読むので、入れ直さなくてよい）

### 前面の様子を計測ログに残す（Windows で貼っても入らない件の調べ。2026-12-16 実装済み・実機確認待ち）

Windows の端末で「声で入力したのに、どこにも入らない」ことがあった。`latency.jsonl` では毎回 `outcome: ok`（Ctrl+V は送っている）だったので、録音の前後でフォーカスがどこにあったかを残し、いつ・どこへ動いたかを見られるようにする。

| 項目 | 実装内容 |
| --- | --- |
| **調べる時点** | 録音を始めたとき（選択の検出の Cmd+C・Ctrl+C より前）、止めたとき、貼った直後（通常の貼り付けと、声で直すときの貼り付け）。新規 [`focus-probe.ts`](../src/main/focus-probe.ts) の `probeFocus()`。録音と貼り付けは待たせず、[`LatencyTrace.waitFor()`](../src/main/latency.ts) で計測ログを書く前に待つ（最大 2 秒。過ぎたらその項目なしで書く。`at` は待つ前の時刻） |
| **計測ログの項目** | `focusStart` / `focusStop` / `focusPaste`。`focusMoved` は、始めたときと貼った直後で前面のウィンドウ（Windows ではフォーカスのある部品も）が違えば `true`、同じなら `false`、比べられなければ書かない。調べられなかったときは `?理由`: `?starting`（Windows の PowerShell を用意している途中）、`?unavailable`（起動できない）、`?timeout`（1 秒で答えがない）、`?helper-stopped`、`?query-failed`、`?unknown`（macOS で前面のアプリが分からない）。始めたときか貼った直後を調べられなかった回は、`focusError` に Windows の PowerShell が止まった理由（PowerShell のエラーの末尾。200 文字まで）を残す（Windows の配布ビルドではログを見られないため） |
| **Windows** | 書式は `プロセス名:前面のウィンドウのクラス名>フォーカスのある部品のクラス名`。メニューを開いていれば末尾に ` menu`。例: VS Code なら `Code:Chrome_WidgetWin_1>Chrome_RenderWidgetHostHWND`。部品がなければ `>-`、前面のウィンドウがなければ `(none)`。PowerShell（`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`、窓なし、`-EncodedCommand`）を 1 つ常駐させ、C# で `GetForegroundWindow`・`GetWindowThreadProcessId`・`GetGUIThreadInfo`・`GetClassName` を呼ぶ。1 行（問い合わせの番号）を受けるたびに「番号<TAB>結果」を 1 行返す。起動の 4 秒後に用意を始める（C# の組み立てに数秒かかる）。用意できる前に調べたときは `?starting`（遅れて調べた結果は、いつの様子か分からないので残さない）。落ちたら、次に調べるときに起動し直す（3 回まで）。kotodama が終わると標準入力が閉じて終わる |
| **macOS** | 前面のアプリのバンドル ID（lsappinfo。録音を始めたときは、履歴用に調べた結果を使う）。pid で比べる。アプリの中の部品は見ない |
| **読まないもの** | ウィンドウ名（ファイル名や文書の名前が入る）。UI Automation・AX でアプリの中の部品を読むこと（Chromium 系のアプリが読み上げ向けの処理を始めることがあるため） |

**読み方**

- 何も入らなかった回で、`focusStart` と `focusPaste` が同じ VS Code（`focusMoved: false`）: VS Code の中でフォーカスが動いた（差分を開いた・確認を出したなど）。VS Code の中は部品のクラスがどこでも同じなので、これ以上は見分けられない
- `focusPaste` が `Kotodama:...`: kotodama 自身が前に出ていた（トレイのメニューを開いたあとなど）
- 末尾に ` menu`: 貼った時点でメニューを開いていた（Alt でアプリのメニューにフォーカスが移ったなど）
- `focusStop` と比べると、話している間に動いたか、止めてから貼るまでに動いたかが分かる

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る
- PowerShell の代わりに同じ受け答えをする偽物で、Node 側を 31 項目: 用意できる前は `?starting`、powershell.exe を絶対パスで窓なしに起動、`-EncodedCommand` の台本が戻せて C# の `"\t"` と here-string の閉じが崩れていない、答えの読み取り（VS Code・メニュー・部品なし・前面なし・失敗）、1 秒の時間切れ、同時の問い合わせを番号で取り違えない、落ちたら `?helper-stopped` で次に起動し直す、起動の失敗は 3 回までで理由（PowerShell のエラーの末尾）を `focusProbeError()` で返す、終了時に自分で止めたときは理由を残さず、起動し直さない、macOS は渡した前面のアプリを使う、Linux は項目を書かない
- `LatencyTrace` の待ち方: 待つものがなければすぐ書く、調べものが終わってから項目つきで書く（`at` は待つ前の時刻）、終わらなければ 2 秒で見切る、失敗した調べもの・二重の `report` でも 1 行だけ書く

**未確認**

- Windows の実機で、PowerShell が起動して C# が組み立てられるか（手元に C# の組み立てがなく、試していない）。会社の端末などで PowerShell や `Add-Type` が止められていると `?unavailable` になる（計測ログの `focusError` に PowerShell のエラーの末尾が残る）
- 常駐する PowerShell のメモリ（数十 MB の見込み）と、起動時の組み立ての重さ
- 管理者として動くアプリが前面のとき、プロセス名が取れるか（取れなければ `?:` になる）
- macOS の実機の録音（動いている Kotodama を止めないため、試していない）

### 何も話さずに止めたら文を整える（2026-12-23 実装済み・実機確認待ち）

選択した文（音声編集）・直前に貼った文（声で直す）があるときに、何も話さずに止めると、設定の指示で文を整える。これまでは何も起きずに終わっていた。

| 項目 | 実装内容 |
| --- | --- |
| **指示なしの判定** | [`recording.ts`](../src/main/recording.ts) の `finishSession()`。無音（発話の検出なし・自動の区切りなし）なら文字起こしに送らず、すぐ整える。文字起こしが空・フィラーだけ（`hasNoInstruction()`）でも整える。区切りの失敗・時間切れは、話した指示が欠けたおそれがあるので今までどおりエラー |
| **整えない場合** | 長い録音の確認に応答がなく自動で止まったとき（置き忘れ）、2 秒以上録音して音声が 1 つも届いていないとき（マイクの不調）、Esc |
| **整形** | [`voice-edit.ts`](../src/main/voice-edit.ts) の `applyFormat()`。prompt は、変えられない土台（本文だけ返す・選んだ文に答えない・実行しない）と、設定で変えられる指示に分けた。元の文の前後の空白・改行は付け直す |
| **改行を残す** | 2026-12-25 追加。3 行を選んで整えると行がつながることがあったため。prompt で「元の改行と空行を残す」と指示したうえで、[`line-breaks.ts`](../src/main/line-breaks.ts) の `restoreLineBreaks()` が元の文と結果を 1 文字ずつ対応づけ、消えた改行・空行を戻す（LLM が足した改行は残す。CRLF も元に合わせる）。戻すのは初期値の指示のときだけ（変えた指示は、行をまとめる指示かもしれない）。文が書き換わって対応する文字がない所は戻せない |
| **貼らない場合** | 結果が元と同じ（「直すところはありませんでした」と知らせる）、LLM の失敗、初期値の指示で長さ（空白を除く）が元の 0.7 倍未満か 1.5 倍 + 40 文字超。指示を変えているときは、要約や翻訳で長さが変わるので調べない |
| **設定** | `AppConfig.formatOnSilence`（既定 `true`）と `silentFormatPrompt`（既定 `''` = 初期値を使う）。初期値は [`format.ts`](../src/shared/format.ts)。空・初期値と同じ文は `''` で保存する。設定の「AI補正」→「音声編集」で書き換え、「初期値に戻す」で戻す |
| **履歴** | `raw` に整える前の文を入れる。履歴の画面の「文字起こしの生の文」から取り出せる |
| **計測ログ** | `format`: `silent` / `unchanged` / `skipped-auto-stop` / `skipped-no-audio`。指示を変えていれば `formatCustom: true`（中身は残さない） |
| **AI への指示に整える** | 音声編集と直すモードの prompt に【AI への指示に整えるとき】を足した。目的・背景・やること・条件に組み直し、書かれていない項目は省く |
| **時間切れ** | 音声編集・直すモード・整形の上限を、元の文が 1,000 文字を超えた分だけ延ばす（1,000 文字ごとに 4 秒、最大 30 秒）。これまでは一律 8 秒 |

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る
- 接続・貼り付け・LLM を偽物にして録音の流れを 36 項目（上の分岐、クリップボードの戻し、履歴、計測ログ、整形中の Esc、ターミナルではクリップボードに入れる）
- 設定画面をブラウザで開き、初期値の表示・空にする・書き換えて保存・初期値に戻すを確かめた

**未確認**

- 本物の LLM での整形と「AI への指示にして」の質、待ち時間
- マイクを使った実機の動き。小さい声の指示（約 -40 dB 未満）は無音とみなして整形になる

### 選択した英語を日本語に訳す（2026-12-29 実装済み・実機確認待ち）

英語をコピーして翻訳サイトに貼る手間をなくすため。英語の文を選んで録音を始め、何も話さずに止めると、整える代わりに日本語に訳す。

| 項目 | 実装内容 |
| --- | --- |
| **英語の判定** | [`translate.ts`](../src/main/translate.ts) の `isEnglishText()`。LLM は使わず、URL とメールアドレスを除いて、日本語の文字が英字の 1 割以下なら英語とみなす。フランス語など英字の言語も訳す |
| **訳す場合** | 選択した文（`edit`）だけ。直すモードでは今までどおり整える（声で英語にして貼った文を、日本語に戻さないように）。指示を話したときも今までどおり書き換える。設定の指示（`silentFormatPrompt`）を変えていても、英語なら訳す |
| **見せ方** | 貼らずに、訳文のウィンドウ（`showTranslationWindow()`、[`TranslationView.tsx`](../src/renderer/src/views/TranslationView.tsx)）に出し、クリップボードに入れる。Web ページや PDF には貼れず、チャットやターミナルでは入力欄に訳文が入ってしまうため。ウィンドウはアクティブにしないので、選択したまま ⌘V で置き換えられる。次の訳文は同じウィンドウに出る |
| **閉じ方** | ウィンドウの外でマウスのボタンを押したら閉じる（2026-12-29 追加）。アクティブではなく `blur` が来ないので、[`global-keys.ts`](../src/main/global-keys.ts) の `setClickListener()` で画面全体のクリックを、出している間だけ見張る。中のクリック・文字の選択・端をつかんだサイズ変更（外側 6px まで）・スクロールでは閉じない |
| **出さない場合** | LLM の失敗、訳に日本語が 1 文字もない（コードやパスだけ。「訳すところはありませんでした」と知らせる）、Esc、整形と同じ置き忘れ・マイクの不調 |
| **設定** | `AppConfig.translateEnglish`（既定 `true`）。`formatOnSilence` が OFF なら働かない |
| **履歴** | `outcome: 'translated'`。`raw` に原文、`text` に訳文 |
| **計測ログ** | `format: 'translate'`、outcome は `copied` |

**確かめたこと**

- `npm run typecheck` と `npm run build` が通る
- 文字起こし・LLM・クリップボードを偽物にした Electron で、判定 11 件と録音の流れ 19 項目（ウィンドウの表示、貼らないこと、履歴、失敗、Esc、日本語の整形・話した指示・直すモードが変わっていないこと、設定の ON/OFF）、設定画面からの保存

**未確認**

- 本物の LLM での訳の質と待ち時間
- 実機で、フルスクリーンのアプリの上に出るか、選択したまま ⌘V で置き換わるか。Windows での動き
- 6,000 文字を超える選択は、音声編集と同じ上限で通常の音声入力になり、訳さない

### UX

- **delta プレビューの精度**: 現状は delta を連結表示。確定前テキストの扱い（差分更新 vs 全文置換）は API イベント次第で要調整
- **push-to-talk**（押している間だけ録音）— 2026-12-16 に macOS だけ入れた（§8「小さな改善と止め方の追加」の 10）。Windows は未対応
- **設定画面**: API キー変更 UX、接続テストボタン、エラー履歴の表示
- **トレイアイコン**: `resources/trayTemplate.png` で差し替え可能（未配置時は従来の黒丸を実行時生成）。正式アイコン素材の用意は別途

### 技術

- **completed 方式のみ**: 区間ごとに確定・補正し、停止後に一括貼り付け。話しながら逐次貼り付けは未実装
- **WebSocket 再接続**の明示的ポリシー（ネットワーク瞬断）。2026-12-15 から、切れたら途中までの文と音声を履歴に残す（§8「話した内容を失わない・履歴と再貼り付け」）。録音中につなぎ直して続けることはしない
- **GA イベント名**: 接尾辞 `endsWith` で吸収中。公式ドキュメントと突合して固定名にしてもよい
- **Electron 42 / vite 7**: electron-vite 5 は vite 8 非対応。package.json は vite ^7 固定
- **README の `npm run rebuild`**: nut.js は N-API プリビルトで rebuild 不要な環境あり（"No native modules found" は正常なことも）

### rule.md 更新候補

- Beta ヘッダ・旧 session.update 例の削除 or 「GA では不可」注記
- セキュア構成（main ws）を正とするデータフロー図への差し替え
- CSP / AudioContext.resume の注意（非表示 renderer）

### 配布

- **配布ビルド実機検証**（進捗・手順・記録）: [dist-verification-plan.md](./dist-verification-plan.md) — macOS PASS / Windows 待ち
- **次工程（GHA + GitHub Releases）**: [release-ci-handover.md](./release-ci-handover.md) ← **次セッションはここから**
- **macOS UX（2026-06-22）**: 表示名 `Kotodama`。権限案内は [`permissions.ts`](../src/main/permissions.ts) + 設定「macOS 権限」
- 署名・公証・正式アイコンは未着手

---

## 9. Realtime API 接続メモ（実装の正）

```ts
// src/main/realtime.ts
const REALTIME_URL = 'wss://api.openai.com/v1/realtime?intent=transcription'
// headers: { Authorization: `Bearer ${apiKey}` } のみ（OpenAI-Beta なし）

// session.update（接続 open 直後）
{
  type: 'session.update',
  session: {
    type: 'transcription',
    audio: {
      input: {
        format: { type: 'audio/pcm', rate: 24000 },
        transcription: {
          model: 'gpt-realtime-whisper',
          language: 'ja',  // 任意
          delay: 'minimal', // minimal|low|medium|high|xhigh
          keywords: ['kube', 'Supabase'] // 任意。用語辞書の表記。gpt-live-transcribe のときだけ送る（< > 改行を含むと設定ごと拒否）
        },
        turn_detection: null // gpt-live-transcribe は turn_detection 非対応
      }
    }
  }
}

// keywords を送ったときは session.updated を受けてから音声を送る。拒否されたら keywords を外して 1 回だけやり直す
// 送信: input_audio_buffer.append (base64 PCM16)
// 区間: アプリ側の無音検出（vad.ts）で input_audio_buffer.commit（→ committed → 区間ごとに completed）
// 停止: 最後の区切り以降に発話があるときだけ input_audio_buffer.commit（空なら input_audio_buffer_commit_empty）
// 受信: *input_audio_transcription.delta / *input_audio_transcription.completed
```

---

## 10. クイックスタート（次のセッション用）

1. [rule.md](./rule.md) — プロダクトゴール・背景
2. **本書** — 現状・落とし穴
3. **配布・CI 続き** → [release-ci-handover.md](./release-ci-handover.md)（GHA + GitHub Releases）
4. **実機検証記録** → [dist-verification-plan.md](./dist-verification-plan.md)
5. [README.md](../README.md) — コマンド一覧
6. 変更時の触りどころ:
   - 接続/STT → `src/main/realtime.ts`
   - 録音ライフサイクル → `src/main/recording.ts`（`startRecording` / `stopRecording` / `teardownSession`）
   - 音声編集モード → `src/main/selection.ts`（選択検出）, `src/main/voice-edit.ts`（書き換え）, `recording.ts` の `editOriginalText` 分岐
   - 貼ったあとに声で直す → `src/main/voice-fix.ts`（直す相手・置き換えてよいか・取り消して貼る）, `src/main/global-keys.ts`（Control 1 回・ほかの操作の見張り）, `recording.ts` の `startFixRecording`
   - 結果の履歴・失敗した録音の音声 → `src/main/history.ts`, `src/main/history-actions.ts`, `src/main/recovery.ts`
   - アプリ別の設定・止めて送信 → `src/main/app-profiles.ts`, `src/shared/profiles.ts`, `recording.ts` の `sendEnterIfAllowed`
   - 長押し録音 → `src/main/global-keys.ts`（`setHoldKey`）, `recording.ts` の `onHold*`
   - クリップボードを戻す → `src/main/clipboard-snapshot.ts`, `text-injector.ts`, `selection.ts`
   - Claude Code への返事 → `src/main/agent-bridge.ts`, `recording.ts` の `finishReply`
   - 音声 → `src/renderer/src/audio.ts`, `pcm-worklet.js`
   - UI → `src/renderer/src/App.tsx`
   - IPC/型 → `src/shared/ipc.ts`

---

## 11. 参考リンク（GA）

- [Realtime transcription](https://developers.openai.com/api/docs/guides/realtime-transcription)
- [Realtime and audio（Beta→GA migration）](https://developers.openai.com/api/docs/guides/realtime)
- [gpt-realtime-whisper](https://developers.openai.com/api/docs/models/gpt-realtime-whisper)
- [gpt-realtime-2.1](https://developers.openai.com/api/docs/models/gpt-realtime-2.1)（音声エージェント用。STT 本線には使わない）
- [Community: gpt-realtime-2.1 / 2.1-mini](https://community.openai.com/t/new-realtime-models-on-the-api-gpt-realtime-2-1-and-gpt-realtime-2-1-mini/1385896)
