# 02. 足りないこと

困る場面ごとにまとめる。各項目は「事実」（コード・計測ログ・公式資料で確かめたこと）と「推測」を分けた。行番号は `420601c` 時点のもの。変更案は [03-proposals.md](./03-proposals.md) と [04-delight-ideas.md](./04-delight-ideas.md)。

## 1. 話した内容を失う・失ったことに気づけない

**場面**: 1 分近く話した AI への指示が、回線の乱れで消える。消えたことにも気づきにくい。

事実:

- 停止後 8 秒たっても文字起こしが確定しないと、エラーを出さずにセッションを終える。確定済みの区切りも貼らない（[`recording.ts:355`](../../src/main/recording.ts#L355)）。成功したときと同じく、ピルは静かに消える。
- 録音中に接続エラーや切断が起きると、確定済みの区切りも含めてすべて捨てる（[`recording.ts:315`](../../src/main/recording.ts#L315)、[`318`](../../src/main/recording.ts#L318)、後始末で `pipeline.abort()`）。
- 音声はどこにも保存しない。録り直す以外に取り戻す手段がない。
- 音声編集で書き換えに失敗すると、話した指示も消える（選択範囲を壊さないために貼らない）。
- 文字起こしに失敗した区切り（`...transcription.failed`）は空文字として扱い、知らせずに抜け落ちる（[`realtime.ts`](../../src/main/realtime.ts)）。
- 計測ログは貼り付けまで成功したときだけ書く（[`recording.ts:474`](../../src/main/recording.ts#L474)）。失敗の回数が分からない。
- 貼る前にアクセシビリティ権限を確かめていない。確認用の `ensureAccessibilityAccess()` はあるが、どこからも呼ばれていない（[`permissions.ts:77`](../../src/main/permissions.ts#L77)）。権限がないと、貼り付けは無反応になる。
- 接続が開くまで 14.8 秒かかった録音が 1 件ある（2026-12-14 01:45）。このときは停止の約 2 秒後に接続が開き、貼り付けまで 6.0 秒かかった。

推測:

- 回線が悪い場所では、8 秒の保険に引っかかって、無言で消える録音が出ているかもしれない。失敗を記録していないので確かめられない。

## 2. 正しく書けない

**場面**: 製品名・社内用語・ファイル名が毎回崩れる。考えながら話すと「えーと」「なんだろう」が残る。

事実:

- 確実に直す仕組みはルール辞書の 4 件だけで、利用者が足す場所がない（[`post-process.ts:17`](../../src/main/post-process.ts#L17)）。
- 用語を伝える手段は、LLM 補正に渡す自由記述の「用語・表記ルール」だけ。いまの設定では空欄で、使われていない。
- LLM 補正が締切に間に合わなかった区切りは、ルール辞書だけで直る。このとき用語は直らない。
- 文字起こしモデルへの用語のヒントは送っていない。[`handover.md`](../handover.md) では「受け付けるか未確認」としていた。OpenAI の公式ガイドには、`gpt-live-transcribe` が `prompt`（録音の場面の説明）と `keywords`（製品名・略語などの語の配列）を受け付けると書かれている。`keywords` に `<` `>` や改行があると、セッションの設定ごと拒否される。
- 言語ヒントは 1 つしか入れられない。入力値をそのまま 1 要素の配列にして送る（[`models.ts:40`](../../src/shared/models.ts#L40)、[`SpeechPanel.tsx:54`](../../src/renderer/src/views/settings/SpeechPanel.tsx#L54)）。公式ガイドでは `languages` に複数の言語（例: `["en", "fr"]`）を渡せる。
- LLM 補正のルールは、話し言葉を書き言葉に直すことや言い回しを変えることを禁じている（[`post-process.ts:48-52`](../../src/main/post-process.ts#L48-L52)）。フィラー（えーと、あのー）や言い直しは残る。

推測:

- `["ja,en"]` のように入れると、未対応の言語コードとして拒否され、録音がエラーになるとみられる（公式ガイドに、未対応のコードは拒否されるとある）。
- 自由記述の欄は、思いついたときにすぐ足せないので使われにくい。

## 3. 待たされる・見えない

**場面**: 長めに話すと、ピルで最新の言葉が見えない。一言だけでも数秒待つことがある。

事実:

- ピルは 4 行を超えると後ろを省略する（[`styles.css:133`](../../src/renderer/src/styles.css#L133)）。最新の言葉ほど見えなくなる。ピルの幅（460px）と文字の大きさ（13px）から、約 88 文字で 4 行が埋まる見積もりで、通常の入力 51 回のうち 14 回は貼った文がこれを超えていた。
- 経過時間と入力の音量は表示していない。マイクが音を拾っているかは、文字が出てくるまで分からない。
- 19 文字の入力（音声 4.9 秒）で、停止から貼り付けまで 2.7 秒かかった例がある。この間ほぼすべてが LLM 補正の待ちだった（品質優先）。
- 品質優先の 17 回では、停止から貼り付けまで中央値 1.4 秒、最大 3.1 秒。補正の打ち切りは 42 回中 0 回で、補正の質と待ち時間を引き換えにしている。

## 4. 手間が残る

**場面**: 貼る場所を間違えた。スクショをコピーしてから話したら画像が消えた。チャットで話し終えたあと、結局 Enter を押しに手を戻す。

事実:

- 履歴がない。前の結果は、クリップボードに残る 1 件だけ。
- 録音開始時の選択検出は、クリップボードを空にしてから Cmd/Ctrl+C を送る。選択がなければテキストだけを戻す（[`selection.ts:51-70`](../../src/main/selection.ts#L51-L70)）。そのため、画像や書式つきの内容は、選択がないだけで消える。Esc で中断しても戻らない。
- 貼ったあとクリップボードに結果を残すのは、意図して入れた動作（コミット `2764e34`「音声入力した内容をクリップボードに残す」）。
- ログイン時の自動起動がない（`setLoginItemSettings` を使っていない）。
- 録音は「押して始め、押して止める」だけ。押している間だけ録音する方式はない。
- 貼ったあとに Enter を送る機能はない。
- アプリによって整え方を変える仕組みはない（ターミナル、チャット、メールで同じ扱い）。

確かめたこと:

- macOS では、前面のアプリ名とバンドル ID を、追加の権限なしで約 4ms で取れた（`lsappinfo`）。Windows は未確認。
- キーの押下と解放は、すでに使っている `uiohook-napi` で受け取れる。押している間だけ録音する方式に使える。

## 5. 他社製品との比較

2026-12-15 に公式ページなどで確認した範囲。「記載なし」は、読んだページに書かれていなかったという意味で、機能がないとは限らない。

| 機能 | kotodama | Aqua Voice | superwhisper | Wispr Flow | Typeless / Willow |
| --- | --- | --- | --- | --- | --- |
| 用語の登録 | 自由記述のルールだけ | 辞書あり（Pro で最大 800 語。第三者の記事による） | 語彙（認識のヒント）と置換 | 辞書（手動登録、誤りの置換） | 自動または手動で覚える |
| 画面の内容を使う | 選択テキストだけ（音声編集） | Deep Context（画面から名前・技術用語を拾う。macOS は画面収録の許可） | 選択テキスト、前面の入力欄とウィンドウ名、クリップボード | IDE に見えている変数名・関数名・クラス名 | 記載なし |
| 履歴 | なし | 編集の履歴（元の文・結果・話した内容） | 音声・文字起こし・AI の結果を保存し、別のモードで処理し直せる | 記載なし | Typeless は端末内に保存 |
| 選択を声で書き換え | あり | あり（選択がなければ通常の入力） | 選択テキストを文脈に使う | Command Mode | Typeless はあり |
| フィラー除去・言い直し | なし | 記載なし | モードの指示次第 | あり（「2 時…やっぱり 3 時」を直す） | 記載なし |
| アプリ別の切り替え | なし | 記載なし | モードをアプリ・サイトで自動で切り替え | Styles（英語のみ） | アプリに合わせて口調を変える |
| 押している間だけ録音 | なし | あり（キーを押している間に話す） | 記載なし | あり（押さずに話す方式も） | 記載なし |
| ファイル名を参照に変える | なし | 記載なし | 記載なし | Cursor と Windsurf のチャットだけ | 記載なし |

kotodama が先に進んでいる点もある。区切りごとに録音中から補正を進める仕組み、エンジニア向けの表記ルール、音声編集での VS Code 系エディタの行コピーの除外、計測ログによる調整。

## 出典（2026-12-15 確認）

OpenAI:

- Realtime transcription（`prompt`・`keywords`・`languages`・`delay`）: https://developers.openai.com/api/docs/guides/realtime-transcription
- gpt-live-transcribe（$0.017/分）: https://developers.openai.com/api/docs/models/gpt-live-transcribe
- gpt-transcribe（$0.0045/分、録音ファイルの文字起こし）: https://developers.openai.com/api/docs/models/gpt-transcribe
- Speech to text（ファイルは 25MB まで、対応形式）: https://developers.openai.com/api/docs/guides/speech-to-text

他社製品:

- Aqua Voice Edit Mode: https://aquavoice.com/guide/edit-mode
- Aqua Voice Deep Context: https://aquavoice.com/guide/deep-context
- superwhisper のモードの切り替え: https://superwhisper.com/docs/modes/switching-modes
- superwhisper の履歴: https://superwhisper.com/docs/get-started/history.md
- superwhisper の語彙と置換: https://superwhisper.com/docs/get-started/interface-vocabulary.md
- superwhisper の文脈: https://superwhisper.com/docs/common-issues/context.md
- Wispr Flow の概要: https://docs.wisprflow.ai/articles/2772472373-what-is-flow
- Wispr Flow の機能: https://wisprflow.ai/features
- Wispr Flow の辞書: https://docs.wisprflow.ai/articles/4052411709-teach-flow-your-words-with-the-dictionary
- Wispr Flow と IDE: https://docs.wisprflow.ai/articles/6434410694-use-flow-with-cursor-vs-code-and-other-ides
- Typeless: https://www.typeless.com/
- Willow: https://willowvoice.com/
- Aloud: https://aloud.sh/
- Raycast の Dictate to AI（9to5Mac の記事）: https://9to5mac.com/2026/11/06/raycast-combines-voice-dictation-and-screen-awareness-in-new-ai-feature/
- Aqua Voice の辞書の上限（第三者の記事）: https://usevoicy.com/blog/aqua-voice-review/

Claude Code:

- フック（Stop、Notification、PermissionRequest）: https://code.claude.com/docs/en/hooks
