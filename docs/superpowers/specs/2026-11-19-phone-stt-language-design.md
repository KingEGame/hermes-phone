# Hermes Phone — язык диктовки (русский / английский / авто)

Дата: 2026-11-19 · Ветка `hermes-phone-bridge`

## Задача

Диктовка в композере должна понимать русский и английский по выбору пользователя, а не только
язык телефона. Выбор — в настройках, применяется сразу, переживает рестарт и действует и на
обычную диктовку, и на wake word.

## Текущее состояние (факт)

**Уже есть:**
- `apps/mobile/modules/hermes-speech/` — нативный модуль (Kotlin `SpeechRecognizer`,
  `EXTRA_LANGUAGE` / `EXTRA_LANGUAGE_PREFERENCE` / `EXTRA_PREFER_OFFLINE`), JS-обёртка
  `HermesSpeech.start(language)` и `startLocal(language)`.
- `apps/mobile/src/speech/language.ts` — `SttLanguage = 'auto' | 'ru-RU' | 'en-US'`,
  `STT_LANGUAGES`, `parseSttLanguage`, `sttLanguageTag`, `currentSttLanguageTag` + юнит-тест.
- `apps/mobile/src/speech/store.ts` — `loadSttLanguage` / `saveSttLanguage` (AsyncStorage
  `stt.language`).
- `apps/mobile/src/speech/useSttLanguage.ts` — хук для экранов.
- `ChatScreen` — `useSttLanguage()` и `HermesSpeech.start(sttLanguageTag(sttRef.current))` для
  микрофона композера.

**Отсутствует:**
- Селектор языка в `SettingsScreen` (три кнопки «Русский / English / Авто»).
- Передача языка в wake word: `useWakeWord` вызывает `HermesSpeech.startLocal()` без аргумента.
- Проверка, что смена языка применяется к следующему utterance без перезапуска экрана.

## Контракт

- Ключ хранения: `AsyncStorage['stt.language']`, значения `auto | ru-RU | en-US`, дефолт `auto`.
- `auto` → `HermesSpeech.start(null)` / `startLocal(null)` — движок берёт локаль телефона.
- Иной тег → передаётся как BCP-47 (`ru-RU`, `en-US`), движок сам решает, есть ли модель.
- Настройка читается синхронно через `currentSttLanguageTag()` в момент старта микрофона
  (колбэки распознавателя не ждут React-рендера).

## Решения

1. Настройка живёт в `speech/`, а не в `BridgeProvider`: это свойство телефона, а не ПК.
2. Настройка не меняет системную локаль и не требует прав.
3. Wake word использует тот же тег: фраза «Привет, Гермес» и так русская, но при выборе `en-US`
   пользователь получает предсказуемое поведение движка, а не скрытую подмену.
4. В UI показываем подсказку про движок: если у провайдера нет модели выбранного языка, придёт
   `onError` с `unavailable` / `no-match` — экран настроек объясняет это заранее.

## Критерии приёмки

- [ ] В настройках есть выбор из трёх вариантов; выбранный подсвечен; выбор сохраняется.
- [ ] Следующий запуск микрофона использует выбранный тег (проверяется юнит-тестом
  `currentSttLanguageTag()` после `saveSttLanguage()` и e2e/ручной проверкой).
- [ ] Wake word стартует с выбранным языком (`startLocal(tag)`).
- [ ] `auto` возвращает `null` и не ломает текущее поведение.
- [ ] Ошибка движка для выбранного языка показывает понятный текст, приложение не падает.
- [ ] `npm test` зелёный (`speech/language.test.ts` + новый тест store/UI-логики).

## Риски

- Провайдер распознавания может игнорировать `EXTRA_LANGUAGE` (старые прошивки) — тогда поведение
  останется системным; это не считается багом приложения, но должно быть сказано в подсказке.
- Переключение языка на лету во время записи не поддерживается (нативный `SpeechRecognizer`
  фиксирует intent на старте) — смена применяется со следующего utterance, это ожидаемо.
