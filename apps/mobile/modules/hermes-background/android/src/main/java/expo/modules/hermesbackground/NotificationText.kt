package expo.modules.hermesbackground

/**
 * What a reply notification may show — the native mirror of `notificationBody()` in
 * `src/settings/prefs.ts`. The service posts notifications while no React code is running, so the
 * rule has to live here too; the JS tests own the edge cases and `prefs.test.ts` checks that this
 * file still says the same placeholder and the same cap.
 *
 * The rule is privacy over convenience: the reply's own words only reach the card when the user
 * asked for previews AND the phone is not locked behind an app lock. Everything else is the
 * neutral [PLACEHOLDER] — "Hermes replied".
 */
internal object NotificationText {
  const val PLACEHOLDER = "Hermes replied"
  const val MAX = 160

  /** First readable line of the reply, markdown removed, capped at [max]. */
  fun firstLine(content: String, max: Int = MAX): String {
    for (raw in content.replace("\r\n", "\n").replace('\r', '\n').split('\n')) {
      val line = plain(raw)
      if (line.isEmpty()) continue
      return if (line.length > max) line.substring(0, max - 1).trimEnd() + "…" else line
    }
    return ""
  }

  /** The body of the card: a preview line, or the placeholder when previews are off or hidden. */
  fun replyPreview(content: String, preview: Boolean, locked: Boolean): String {
    if (!preview || locked) return PLACEHOLDER
    return firstLine(content).ifEmpty { PLACEHOLDER }
  }

  // Same markers as `stripMarkdown` in src/settings/prefs.ts: unwrap emphasis (so `check_session`
  // survives), drop the syntax, keep the words.
  private val LEADING = listOf(
    Regex("^\\s*#{1,6}\\s+"), // # heading
    Regex("^\\s*>\\s?"), // > quote
    Regex("^\\s*[-*+]\\s+"), // - bullet
    Regex("^\\s*\\d+[.)]\\s+"), // 1. ordered item
    Regex("^\\s*([-*_])\\1{2,}\\s*$"), // --- rule
  )
  private val LINK_TEXT = Regex("!?\\[([^\\]]*)\\]\\([^)]*\\)")
  private val BOLD_STAR = Regex("\\*\\*([^*]+)\\*\\*")
  private val BOLD_UNDER = Regex("__([^_]+)__")
  private val STRIKE = Regex("~~([^~]+)~~")
  private val ITALIC_STAR = Regex("\\*([^*]+)\\*")
  private val ITALIC_UNDER = Regex("(^|\\s)_([^_]+)_(?=\\s|$)")
  private val SPACES = Regex("\\s+")

  fun plain(line: String): String {
    var s = line
    for (marker in LEADING) s = s.replace(marker, "")
    s = s.replace(LINK_TEXT, "$1")
    s = s.replace(BOLD_STAR, "$1")
    s = s.replace(BOLD_UNDER, "$1")
    s = s.replace(STRIKE, "$1")
    s = s.replace(ITALIC_STAR, "$1")
    s = s.replace(ITALIC_UNDER, "$1$2")
    s = s.replace("`", "")
    return s.replace(SPACES, " ").trim()
  }
}
