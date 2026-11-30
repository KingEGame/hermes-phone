# Hermes Phone — канбан 1-в-1 с Hermes Desktop + действия

Дата: 2026-11-29 · Ветка `hermes-phone-bridge` · План: `.hermes/plans/2026-11-29-plan-kanban-parity.md`
Заменяет «read-only» из `2026-11-19-phone-kanban-ui-design.md` (решение владельца 2026-11-29: вид 1-в-1 + действия).

## Задача

Доска на телефоне должна выглядеть и вести себя как плагин канбана Hermes Desktop: видно, что работает сейчас, что
застряло и почему, что ждёт ревью, последние сводки и фидбек; с телефона можно оставить комментарий (фидбек агенту),
сменить статус / разблокировать, создать карточку.

## Текущее состояние (факт)

- Сервер `server/phone_bridge/boards.py`: собственная read-only проекция `kanban.db` → поля `id,title,status,assignee,
  priority,created_at,updated_at,parent/child/comment_count`; деталь: body, result, last_failure_error, block_kind,
  last_run, comments, parents/children. НЕТ: `latest_summary`, `current_run_started_at`, `last_heartbeat_at`,
  `progress`, `warnings`/diagnostics, events, runs, worker log, attachments.
- Приложение: `TasksScreen`, `TaskDetailScreen`, `components/kanban/{BoardHeader,Column,TaskCard}.tsx`,
  `kanban/{format,lane}.ts` — свой дизайн, отличный от десктопа.
- Эталон десктопа: `~/.hermes/hermes-agent/apps/desktop/src/plugins/kanban/` — `board.tsx` (Card/CardFooter/Column,
  lanes by profile, collapse rail), `ui.tsx` (arcState, RunClock, Avatar, StatusMenu, PriorityGlyph, Callout,
  LOCKED_COLUMNS = review/running/scheduled), `drawer.tsx` (TaskDrawer: MetaRow, Diagnostics, Description,
  Attachments, LinkChips, FeedTabs Comments/Activity/Runs/Log, CommentComposer с requeue), `types.ts` COLUMN_META
  (тоны: scheduled `#a78bfa`, ready `#60a5fa`, running `#34d399`, blocked `#f87171`, review `#fbbf24`, triage/done —
  tertiary text), `kanban.css` (бегущая конусная дуга по рамке у running, 2.2 с; amber 6 с при stale > 120 с), `i18n.ts`
  (есть русские строки — брать оттуда).
- Бэкенд десктопа: `~/.hermes/hermes-agent/plugins/kanban/dashboard/plugin_api.py` — `_read_board`, `get_task`,
  `_task_dict` поверх `hermes_cli.kanban_db` (`latest_summary`, `current_run_started_ats`, diagnostics, progress).
- CLI для записи: `hermes kanban [--board] comment|unblock|block|promote|assign|create|archive|request-changes|...`.

## Контракт

### Чтение — тот же payload, что у десктопа
`GET /v1/kanban?board=` и `GET /v1/kanban/{board}/{tid}` отдают поля десктопа. Источник — публичные функции
`hermes_cli.kanban_db` (как делает `plugin_api.py`), открытые read-only; при несовместимости — fail-soft на текущую
проекцию `boards.py` (старые поля сохраняются: старый APK не ломается). Новые поля карточки: `latest_summary` (≤200),
`block_kind`, `current_run_started_at`, `last_heartbeat_at`, `progress{done,total}`, `warnings{count}`,
`link_counts{parents,children}`. Деталь: + `events[]`, `runs[]` (profile, outcome/status, started/ended, summary),
`diagnostics[]`, `attachments[]` (метаданные). `GET /v1/kanban/{board}/{tid}/log?tail=` — хвост лога воркера (≤64 KB).

**Как реализовано (P1, `server/phone_bridge/boards_desktop.py`).** Страница и деталь = старая проекция `boards.py` +
поля десктопа, посчитанные публичными функциями `hermes_cli.kanban_db`/`kanban_diagnostics` на read-only соединении
(`mode=ro`, `query_only`; `kanban_db.connect()` не вызывается — он мигрирует). Флаг `desktop: true|false` на странице и
в детали: `false` = Hermes не импортируется / схема неизвестна → ровно старый payload. Коллизии имён решены в пользу
старого APK: `created_at` остаётся ISO-строкой, эпоха десктопа — `created_at_ts` (так же у комментариев). Страница
дополнительно: `now`, `tenants`, `assignees`, `latest_event_id`. Карточка списка: `body` ≤200 (`body_truncated`),
`latest_summary` ≤200, `warnings` — бейдж `{count,kinds,latest_at,highest_severity}` или `null`; полный список
диагностик — только в детали. Деталь: `events` (новейшие ≤200), `runs` (≤100), `diagnostics`, `attachments` (без
`stored_path`), `links`, `link_tasks`, `child_results`, `degraded[]` (секции, которые не удалось прочитать). Не
отдаются: `claim_lock`, абсолютные пути вложений и лога. Лог: `<board>/logs/<tid>.log`, `tail` по умолчанию 16 KB,
максимум 64 KB, обрезка по границе строки, `exists:false` для карточки без запусков, симлинк за пределы `logs/` — не читается.

### Запись — только через CLI ПК (как `/v1/cron`)
`POST /v1/kanban/{board}/{tid}/comment {body}` → `hermes kanban --board B comment TID --body …`;
`POST …/{tid}/status {to}` → `unblock|block|promote|archive|complete` по таблице; цели из `LOCKED_COLUMNS` → 409;
`POST /v1/kanban/{board}/tasks {title, body?, assignee?, priority?, parent?}` → `hermes kanban create`.
Аргументы — списком в `create_subprocess_exec` (без shell), таймаут 30 с, ответ `{ok, stdout_tail}`; WS
`kanban.changed {board, taskId}` после успеха. Опционально «комментарий + перезапуск» как у десктопа (requeue).

**Как реализовано (P2, `server/phone_bridge/kanban_actions.py`).** Ответ каждого действия: `{ok, stdout_tail, code,
timedOut, taskId, board, action}` — `ok` = код выхода CLI, `stdout_tail` (≤2000) — его же слова; отказ CLI = 200 с
`ok:false`, а не 5xx (как у `/v1/cron`). Запрос: `{body, requeue?}` для комментария, `{to, note?}` для статуса,
`{title, body?, assignee?, priority?, parent?(строка|список), triage?}` для создания.
- Комментарий: `hermes kanban --board B comment --author phone TID -- <текст>` (≤8000). `requeue:true` — только для
  карточки в `running` (иначе 409): после комментария `hermes kanban reclaim TID`.
- Статус (таблица по текущему статусу карточки, читается read-only): `blocked|scheduled → ready` = `unblock`,
  `review → ready` = `reopen-review`, `todo → ready` = `promote`, `→ blocked` = `block`, `→ done` = `complete`,
  `→ archived` = `archive`; `note` (≤2000) идёт как `--reason=`/`--result=`/после `--`. Цели `review|running|scheduled` =
  409 `KANBAN_STATUS_LOCKED` (без чтения доски и без запуска CLI); `todo|triage` и переходы без глагола CLI
  (`triage → ready`, из `done`/`archived`, кроме `done → archived`) = 409 `KANBAN_STATUS_UNSUPPORTED`; тот же статус =
  409 `KANBAN_NO_CHANGE`; неизвестное слово = 400. Правила графа (открытые родители и т.п.) решает сам CLI — его отказ
  приходит как `ok:false`.
- Создание: `hermes kanban --board B create --json --created-by=phone … -- <title>`; `taskId` берётся из JSON CLI.
- `GET /v1/kanban/assignees[?board=]`: `hermes kanban assignees --json` → `{ok, items:[{name,onDisk,counts}]}`.
- Безопасность: id (доска, карточка, исполнитель, parent) — по строгому шаблону (без ведущего `-`), свободный текст —
  `--opt=<текст>` или после `--`; NUL запрещён; дочернему процессу не передаются `HERMES_KANBAN_*` и
  `HERMES_DELEGATED_CHILD_CONTEXT` (иначе CLI отказывает/метит в чужую доску); `HERMES_HOME` — домашняя папка моста;
  при `PHONE_BRIDGE_KANBAN_DIR` (тесты) CLI получает `HERMES_KANBAN_HOME` на то же дерево. Аудит в лог — действие, доска,
  карточка, устройство, исход; текст комментария/тела в лог не пишется. WS `kanban.changed {board, taskId, action}` — всем
  телефонам, только после `ok:true`.

### Приложение (повторяет десктоп)
- Колонки: точка-тон, ЗАГЛАВНАЯ метка, счётчик; горизонтальный скролл, ширина колонки ~85% экрана со снапом;
  свёрнутая колонка = узкая рейка (вертикальная метка + счётчик). Running по исполнителям (lanes by profile).
- Карточка: левый бордюр 2 px тона колонки; заголовок 2 строки; сводка (`latest_summary || body`) 2 строки; футер —
  аватар-инициалы (цвет профиля), «работает · 34s» (тикает), «нет heartbeat» amber, `block_kind` красным, «не
  запустится» (ready без исполнителя), ↑приоритет amber, `progress N/M`, 💬 счётчик, ссылки, ⚠ warnings, короткий id.
  Бегущая дуга вокруг рамки у running (react-native-svg/Animated: штрих по периметру скруглённого прямоугольника).
- Деталь (TaskDrawer как нижний лист/экран): StatusMenu (цветная кнопка), мета-строки, Callout диагностик, описание
  (markdown), вложения, чипы родителей/детей, вкладки Комментарии/Активность/Прогоны/Лог, композер комментария.
- Новая карточка: FAB «+» на колонке (не в locked), форма title/body/assignee (`/assignees`)/priority.
- Тексты из `i18n.ts` десктопа (ru). Палитра — темы приложения (`usePalette`) + тоны колонок десктопа.

## Решения
- Действия через CLI — тот же подход, что `cronjobs.py`: ПК остаётся единственным писателем `kanban.db`.
- Payload строим теми же функциями, что десктоп, а не копией SQL: паритет держится сам при обновлениях Hermes.

## Критерии приёмки
- `boards_test.py` расширен: новые поля на фикстуре; CLI-маршруты на фейковом `hermes` в PATH (args, 409 на locked,
  таймаут); `smoke_test.py` — новые роуты под auth.
- `npm test` зелёный: `src/kanban/arc.test.ts` (arcState/stale/RunClock), `src/kanban/actions.test.ts`.
- Живое: на телефоне доска `hermes-phone` — у running бежит дуга и тикает время; блокированная показывает причину;
  комментарий с телефона появляется в `hermes kanban show <id>` и на десктопе; разблокировка переводит в ready.
  Тест-карточку после проверки архивировать.

## Риски
- `hermes_cli.kanban_db` — не стабильный API: обернуть в try/except, fallback на `boards.py`.
- Запись с телефона = управление агентами удалённо: только авторизованные устройства, лог действия (без текста тела).
