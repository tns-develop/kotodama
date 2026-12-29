import { useEffect, useState } from 'react'
import './settings/settings.css'
import './translation.css'

/** 選択した英語の訳文。元のアプリの選択を残したまま、並べて読めるように出す */
export function TranslationView() {
  const [text, setText] = useState('')

  useEffect(() => {
    document.title = '日本語訳'
    const off = window.api.onTranslation(setText)
    void window.api.getTranslation().then(setText)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.repeat) window.close()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      off()
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  const pasteKey = window.api.platform === 'darwin' ? '⌘V' : 'Ctrl+V'
  return (
    <div className="translation-view">
      {/* key: 次の訳文が来たら、先頭から読めるようにスクロールを戻す */}
      <main key={text} className="translation-text">
        {text}
      </main>
      <footer className="translation-footer">
        コピー済みです。元の文を書き換えるときは、選択したまま {pasteKey} を押します。
      </footer>
    </div>
  )
}
