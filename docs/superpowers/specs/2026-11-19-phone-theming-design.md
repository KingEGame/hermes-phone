# Hermes Phone — темы: палитры телефона и синхронизация с ПК

Дата: 2026-11-19 · Ветка `hermes-phone-bridge`

## Задача

Телефон должен выглядеть так же, как десктопный Hermes: одна и та же тема по умолчанию, выбор
цветовой схемы в настройках телефона, мгновенное применение без рестарта и синхронизация с ПК в
обе стороны (смена темы на ПК приходит на телефон; выбор на телефоне можно записать на ПК).

## Текущее состояние (факт)

**Уже есть (app-side):**
- `apps/mobile/src/theme/tokens.ts` — spacing/radii/type/weight/lineHeight (тема-инвариантны).
- `apps/mobile/src/theme/palettes/{default,dracula,nord,solarized}.ts` — 4 палитры, тип `Palette`.
- `apps/mobile/src/theme/registry.ts` — `THEMES`, `getTheme`, `isDarkTheme`, метаданные превью.
- `apps/mobile/src/theme/ThemeContext.tsx` — `ThemeProvider`, `useTheme`, `usePalette`
  (палитра + `isDark`), хранение в AsyncStorage (`hermes.phone.theme`), флаг `syncWithPC`.
- `App.tsx` — `ThemeProvider` подключён, `navTheme` и `StatusBar` берутся из палитры.
- `theme/index.ts` экспортирует `colors` = **статическая** default-палитра (временный шим).

**Уже есть (server-side), но НЕ подключено:**
- `server/phone_bridge/theme_sync.py` — чтение `dashboard.theme` из `<hermes home>/config.yaml`,
  `read_pc_theme()`, хелпер для `status.snapshot`/`theme.changed`. Модуль не импортируется адаптером.

**Отсутствует:**
- REST `GET /v1/themes`, `POST /v1/theme` и их маршруты в `adapter.py`.
- WS-кадр `theme.changed` и поле `theme` в `status.snapshot`.
- `apps/mobile/src/theme/pc.ts` — маппинг id темы ПК → ближайшая палитра телефона.
- Клиентский вызов `client.themes()` / `client.setTheme()`.
- UI выбора темы в `SettingsScreen` (сейчас файл в состоянии HEAD: секции Voice/Notifications/
  Automation на месте, темы нет).
- Миграция экранов: Home/Chat/Sessions/Settings/… импортируют статический `colors`, поэтому смена
  темы их не перекрашивает.

## Контракт

**REST**

```
GET /v1/themes
→ 200 {
    "current": "dracula",
    "themes": [
      {"id": "default", "name": "Default", "isDark": false,
       "preview": ["#f4f5f7", "#1e6b4a", "#ffffff"]},
      …
    ],
    "source": "pc"            // "pc" | "phone-fallback"
  }

POST /v1/theme  {"id": "nord"}
→ 200 {"ok": true, "current": "nord"}
→ 400 VALIDATION_ERROR   (пустой/кривой id)
→ 409 THEME_WRITE_FAILED (config.yaml недоступен на запись)
```

**WS**

- `status.snapshot` получает поле `theme` (id текущей темы ПК).
- При смене темы на ПК — кадр `{"type": "theme.changed", "theme": "<id>"}`.
- Частота: поллинг `theme_sync` не чаще 2 с; сравнение по значению, без спама.

**Телефон**

- `useTheme()` — единственный источник палитры для рендера.
- Неизвестный id с ПК → `theme/pc.ts` выбирает ближайшую палитру по `isDark` и акценту;
  приложение никогда не падает и не показывает «пустую» тему.
- `syncWithPC = false` → тема ПК игнорируется, локальный выбор не пишется на ПК.

## Решения

1. Источник истины темы ПК — `dashboard.theme` в `config.yaml` (то, что пишет сам дашборд).
   Плагин не изобретает второй файл и не хранит копию.
2. Запись на ПК идёт через существующий writer дашборда, если он импортируем; иначе — отказ
   `409 THEME_WRITE_FAILED` с честным текстом. Ручная запись YAML из плагина запрещена (тот же
   принцип, что с `cron/jobs.json`).
3. Миграция экранов инкрементальная: `useThemedStyles(fn)` (мемоизация `StyleSheet.create` по
   палитре). Пока экран не мигрирован — он остаётся в default-цветах, и это видно в списке
   «мигрировано/нет» в плане. Полная миграция — не блокер для включения выбора темы.
4. Статический экспорт `colors` остаётся только как фолбэк для нетронутых экранов и удаляется
   последним шагом волны.

## Критерии приёмки

- [ ] `GET /v1/themes` отвечает на живом ПК и на фикстуре; `POST /v1/theme` пишет и отдаёт новое
  значение; битый `config.yaml` → `current: "default"`, не 500.
- [ ] Смена темы на ПК приходит на телефон по WS и применяется без рестарта.
- [ ] Выбор в настройках телефона применяется мгновенно на мигрированных экранах и переживает
  рестарт приложения.
- [ ] Неизвестная тема ПК (`solarized-dark`, `custom-xyz`) → осознанный fallback, не белый экран.
- [ ] `syncWithPC = false` отключает приём темы с ПК.
- [ ] Тесты: `theme_sync` (чтение/запись/деградация), `pc.ts` (маппинг), `ThemeContext` (гидратация).

## Риски

- Статические `StyleSheet.create` не перекрашиваются: до миграции экрана тема применяется
  частично (фон навигатора и мигрированные экраны) — это ожидаемо и описано в UI-подсказке.
- `config.yaml` может быть под блокировкой дашборда: запись должна быть атомарной и с таймаутом.
- Тема ПК может быть кастомной с произвольной палитрой — телефон сопоставляет по id, а не парсит
  YAML-палитру (осознанное ограничение волны).
