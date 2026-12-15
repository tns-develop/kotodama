# 01. 今できること

`420601c`（2026-12-14）時点で kotodama ができることを、使う流れに沿ってまとめる。行番号はこの時点のもの。

## ひとことで

ホットキーなどで録音を始めて話すと、話している間に区切りごとの文字起こしと LLM による表記の補正が進む。止めると、前面アプリのカーソル位置に貼られる。テキストを選んでから録音すると、話した内容が「書き換えの指示」になる。

## 使用実績（`latency.jsonl`、2026-12-08〜12-14）

このログは、貼り付けまで成功した録音だけを記録する（[`latency.ts:74`](../../src/main/latency.ts#L74)、呼び出しは [`recording.ts:474`](../../src/main/recording.ts#L474)）。失敗やキャンセルの回数は分からない。

| 項目 | 値 |
| --- | --- |
| 回数 | 59 回（通常の入力 51 回、音声編集 8 回） |
| 録音の長さ（通常の入力） | 中央値 12.8 秒、90% 点 23.8 秒、最長 53.9 秒 |
| 貼った文字数（通常の入力） | 中央値 66 文字、90% 点 134 文字、最大 264 文字 |
| 停止から貼り付けまで（今の設定「品質優先」17 回） | 中央値 1.4 秒、最大 3.1 秒 |
| 停止から貼り付けまで（音声編集 8 回） | 中央値 2.0 秒、最大 3.6 秒 |
| ホットキーから「聞き取り中」まで | 中央値 0.33 秒、90% 点 0.47 秒 |
| 文字起こしの接続が開くまで | 中央値 0.96 秒、最大 14.8 秒（1 件） |
| 1 回の録音の区切り数 | 中央値 2、最大 9 |
| 文字起こしした音声の合計 | 16.3 分（料金は約 $0.28） |

いま使っている設定（`config.json`）は、文字起こし `gpt-live-transcribe`・遅延 `medium`、LLM 補正 ON（GPT-6 Luna (low)、品質優先、Priority ON）、音声編集 ON、Control ダブルタップ ON。用語・表記ルールは空欄。

## 1. 起動と常駐

| できること | 詳細 | 場所 |
| --- | --- | --- |
| メニューバー（トレイ）に常駐 | macOS では Dock に出さない。メニューは「状態」「録音を開始／停止」「設定…」「終了」の 4 つ | [`tray.ts:67`](../../src/main/tray.ts#L67)、[`index.ts:87`](../../src/main/index.ts#L87) |
| 多重起動の防止 | 2 つ目を起動すると、代わりに設定画面が開く | [`index.ts:72`](../../src/main/index.ts#L72) |
| トレイアイコンの差し替え | `resources/trayTemplate.png` を置けば使う。なければ黒丸を生成 | [`tray.ts`](../../src/main/tray.ts) |
| 社内プロキシの証明書 | OS の証明書ストアも信頼する | [`index.ts`](../../src/main/index.ts) 冒頭 |
| 初回の貼り付けを速く | 起動 2 秒後にキー送出のライブラリを先読みする | [`keyboard.ts`](../../src/main/keyboard.ts) |

ログイン時の自動起動はない。

## 2. 録音を始める

| できること | 詳細 | 場所 |
| --- | --- | --- |
| ホットキー | 既定は macOS が `Cmd+Shift+R`、Windows はなし。設定画面で「キーを録音」して変えられる。登録に失敗すると前のキーに戻す | [`hotkeys.ts`](../../src/main/hotkeys.ts) |
| 修飾キーで開始 | macOS は Control のダブルタップ（400ms 以内）、Windows は Alt+Ctrl の同時押し。アクセシビリティ権限が要る | [`global-keys.ts:83`](../../src/main/global-keys.ts#L83) |
| トレイから開始 | メニューの「録音を開始」 | [`tray.ts:74`](../../src/main/tray.ts#L74) |
| 開始前の確認 | API キーがなければエラーを出して設定画面を開く。マイク権限がなければエラー | [`recording.ts:224`](../../src/main/recording.ts#L224) |
| 選択テキストの検出 | 音声編集が ON なら、Cmd/Ctrl+C を送って選択の有無を調べる（中央値 0.12 秒）。詳しくは「5. 音声編集」 | [`selection.ts:50`](../../src/main/selection.ts#L50) |
| 素早い開始 | マイクの起動と文字起こしの接続を並行して進める。接続前の音声は貯めておき、つながったらまとめて送る。最初の音声が届いた時点で「聞き取り中」と開始音 | [`recording.ts`](../../src/main/recording.ts)、[`realtime.ts`](../../src/main/realtime.ts) |
| ピルの表示位置 | マウスカーソルの少し右下に出す（開始時だけ配置） | [`windows.ts:102`](../../src/main/windows.ts#L102) |

## 3. 録音中

| できること | 詳細 | 場所 |
| --- | --- | --- |
| 区切りごとの文字起こし | 音量を見て、発話 0.3 秒以上のあとに無音が 0.6 秒続いたら区切る（約 -40 dBFS 以上を発話とみなす）。区切りごとに文字起こしが確定する | [`vad.ts:12-16`](../../src/main/vad.ts#L12-L16) |
| 録音中の補正 | 区切りが確定したらすぐ LLM 補正を始める。直前の区切りを最大 100 文字まで参考として渡す | [`transcript-pipeline.ts:211`](../../src/main/transcript-pipeline.ts#L211)、[`post-process.ts:87`](../../src/main/post-process.ts#L87) |
| 途中経過の表示 | ピルに、区切りをつないだ全文を表示する。4 行を超えると省略する | [`OverlayView.tsx`](../../src/renderer/src/views/OverlayView.tsx)、[`styles.css:133`](../../src/renderer/src/styles.css#L133) |
| 中断 | Esc で中断する（貼らない）。停止後の処理中でも中断できる | [`recording.ts:265`](../../src/main/recording.ts#L265) |
| 長すぎる録音の確認 | 2 分たつと「続けますか？」を出し、20 秒応答がなければ止めて貼る | [`recording.ts:71-72`](../../src/main/recording.ts#L71-L72) |
| 止め方 | ホットキー、Control 1 回（macOS）、Alt+Ctrl（Windows）、トレイ | [`recording.ts`](../../src/main/recording.ts) |
| マイクの選択 | 設定で選べる。選んだマイクが見つからなければ OS 既定に切り替え、設定を消す | [`audio.ts`](../../src/renderer/src/audio.ts)、[`WorkerView.tsx`](../../src/renderer/src/views/WorkerView.tsx) |

## 4. 停止してから貼るまで

| できること | 詳細 | 場所 |
| --- | --- | --- |
| 必要なときだけ確定を頼む | 最後の区切りのあとに発話があるときだけ確定を頼む。区切りの無音中に止めれば、文字起こしの待ちはほぼない | [`recording.ts:389`](../../src/main/recording.ts#L389) |
| 補正の待ち方 | 「品質優先」は補正 1 回につき最大 3.5 秒、「速さ優先」は最大 1 秒待つ。間に合わない区切りは、ルール辞書だけで直した文を使う | [`recording.ts:60`](../../src/main/recording.ts#L60) |
| ルール辞書 | 定番の誤変換を 4 件だけ持つ（年のため→念のため など）。常に、LLM なしで直す | [`post-process.ts:17`](../../src/main/post-process.ts#L17) |
| 区切りのつなぎ方 | 境目が日本語ならそのまま、英字どうしなら半角スペースを入れる | [`transcript-pipeline.ts`](../../src/main/transcript-pipeline.ts) |
| 貼り付け | クリップボードに書いて Cmd/Ctrl+V を送る。貼った文はクリップボードに残る（もう一度貼れる） | [`text-injector.ts:14`](../../src/main/text-injector.ts#L14) |
| 終了の合図 | 成功したときだけ終了音を鳴らす。エラーはピルに 6 秒表示する | [`WorkerView.tsx`](../../src/renderer/src/views/WorkerView.tsx)、[`recording.ts:214`](../../src/main/recording.ts#L214) |
| 保険 | 停止後 8 秒たっても文字起こしが確定しなければ、セッションを終える | [`recording.ts:65`](../../src/main/recording.ts#L65) |

## 5. 音声編集（選択テキストの書き換え）

| できること | 詳細 | 場所 |
| --- | --- | --- |
| 自動で切り替え | 録音開始時に選択があれば編集モードになる。専用のホットキーはない | [`recording.ts`](../../src/main/recording.ts) |
| 対象の上限 | 6,000 文字。超えると通常の入力になる | [`selection.ts:13`](../../src/main/selection.ts#L13) |
| エディタの行コピーを除外 | VS Code 系は選択なしの Cmd+C で行をコピーするので、その印があれば選択なしとみなす | [`selection.ts`](../../src/main/selection.ts) |
| 書き換え | 話した内容を指示として LLM で書き換える。言い直しの文なら、それを新しい本文にする | [`voice-edit.ts:31`](../../src/main/voice-edit.ts#L31) |
| 失敗しても壊さない | 書き換えに失敗したら貼らない（選択範囲は元のまま） | [`recording.ts`](../../src/main/recording.ts) |
| 表示 | ピルの上に「選択中: …」（先頭 24 文字） | [`OverlayView.tsx`](../../src/renderer/src/views/OverlayView.tsx) |

## 6. LLM 補正の中身

- 同音異義語、誤変換、送り仮名、最低限の句読点を直す。言い回しや文体は変えない（[`post-process.ts:33`](../../src/main/post-process.ts#L33)）。
- 話者はエンジニアとみなし、製品名は公式表記（リアクト→React）、略語は英字（API）、識別子は英数字で書く。定着したカタカナ語（デプロイ）はそのまま。
- 設定の「用語・表記ルール」（最大 2,000 文字）を、組み込みのルールの後ろに付ける（[`post-process.ts:70`](../../src/main/post-process.ts#L70)）。補正と音声編集の両方で使う。
- モデルは GPT-6 Luna (low)（既定）、Luna (none)、GPT-5.6 Luna (medium)、GPT-5.4 nano から選ぶ（[`models.ts:16`](../../src/shared/models.ts#L16)）。Priority 処理も選べる。
- 失敗・時間切れでも入力は止めず、ルール辞書だけで直した文を使う。

## 7. 設定画面

左のサイドバーでカテゴリを切り替える。「保存」を押すまで反映しない。

| カテゴリ | 項目（既定値） |
| --- | --- |
| 一般 | API キー（暗号化して保存）、効果音（ON） |
| 音声認識 | マイク（システム既定）、モデル（`gpt-live-transcribe`。ほかに `gpt-realtime-whisper`）、言語ヒント（`ja`。1 つだけ）、遅延／精度（`minimal`） |
| AI補正 | LLM で文脈補正（OFF）、補正の待ち方（品質優先）、音声編集（ON）、モデル（Luna (low)）、Priority（OFF）、用語・表記ルール（空） |
| ホットキー | ホットキー（macOS `CommandOrControl+Shift+R`）、Control ダブルタップ／Alt+Ctrl（ON） |
| 権限（macOS のみ） | マイクとアクセシビリティの状態、システム設定を開く、再起動、権限のリセット |

ほかに、未保存の変更の表示、API キー未設定や権限不足の印、「すべて初期値に戻す」がある。

## 8. macOS の権限

- 配布ビルドでは、起動時に足りない権限を順に案内する（マイク → アクセシビリティ）。許可後に再起動が要るときは知らせる（[`permissions.ts`](../../src/main/permissions.ts)）。
- 許可がオンなのに効かないときのために、権限をリセットして再起動する機能がある。

## 9. 配布

- タグ `v*` を push すると、GitHub Actions が macOS（arm64、ad-hoc 署名の dmg）と Windows（x64 の exe）を作り、GitHub Releases に置く（[`release.yml`](../../.github/workflows/release.yml)）。
- 手元のビルドは自己署名の証明書で署名し、作り直しても macOS の許可が外れないようにしている。
- Windows の実機確認はまだ（[`dist-verification-plan.md`](../dist-verification-plan.md)）。

## 10. 計測

録音が成功するたびに、停止からの各段階の時刻、補正ごとの結果（間に合った・打ち切った・失敗）、区切りの統計、設定を `userData/latency.jsonl` に 1 行足す（[`latency.ts`](../../src/main/latency.ts)）。音声と文字は記録しない。
