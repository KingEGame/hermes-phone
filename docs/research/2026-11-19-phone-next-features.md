# Hermes Phone — следующая волна фич: разведка API

Дата: 2026-11-19. Ветка: `hermes-phone-bridge`. Цель — выбрать, что строить дальше, и на чём именно это
будет стоять. Все ссылки на код — `~/.hermes/hermes-agent` (шлюз) и этот репозиторий.

## Что уже есть в приложении (0.6.0)

Переключение модели на чат, диктовка (нативный `SpeechRecognizer`), палитра `/` из реестра шлюза,
проектные чаты с `cwd`, честный транскрипт (reasoning + toolDetails), клавиатура/центровка.

## Разведка по кандидатам

| # | Фича | Что уже есть в шлюзе | Контракт, на который садимся | Риск |
|---|---|---|---|---|
| 1 | **Кнопки подтверждения (опасные команды)** | `BasePlatformAdapter.send_exec_approval(chat_id, command, session_key, …)` → строит `ExecApprovalPrompt(text, actions=[(label, choice, style)])`, `choice ∈ once/session/always/deny`, зовёт `_send_exec_approval_prompt` (по умолчанию «Not supported» → текстовый фолбэк) — `gateway/platforms/base.py:2894`, dataclass на `:1680` | Адаптер переопределяет `_send_exec_approval_prompt` → WS-событие `approval.request{id,text,command,actions}`; ответ POST `/v1/approvals/{id}` → `tools.approval.resolve_gateway_approval(session_key, choice, request_id=…)` (`tools/approval.py:139`) | Ответ ждёт живой поток агента: таймаут `approvals.timeout`, нужно показывать дедлайн; при офлайн-телефоне карточка должна остаться решаемой с ПК |
| 2 | **Кнопки подтверждения (деструктивный `/new`, `/reset`)** | `send_slash_confirm(chat_id, title, message, session_key, confirm_id, …)` → «once/always/cancel», `gateway/platforms/base.py:2930` | `tools/slash_confirm.py:64 resolve(session_key, confirm_id, choice)` | Лёгкий; текст уже приходит фолбэком — смысл только в UX |
| 3 | **Кнопки в `clarify`** | `send_clarify(chat_id, question, choices, clarify_id, session_key)` (`:2944`) — мультивыбор и «Other» | `tools/clarify_gateway.py:93 resolve_gateway_clarify(clarify_id, response)` | Нужен режим «Other» = отправить текст следующей репликой (`mark_awaiting_text`) |
| 4 | **Stop / Steer во время хода** | `/stop` — `busy_policy=interrupt_then_dispatch`; `/queue [prompt]` (busy_handler=queue); `/steer <prompt>` (busy_handler=steer); `/agents` — `hermes_cli/commands.py:124,138,143,147` | Слать команду обычным сообщением (тип COMMAND) — шлюз сам разрулит busy-путь | Почти нулевой: только UI (кнопка Stop + состояние «в очереди») |
| 5 | **Поиск по всем сессиям** | FTS в state.db: `messages_fts(content,tool_name,tool_calls)` + `messages_fts_trigram` + view `messages_fts_src` — `hermes_state_common.py:785,905` | Новый `GET /v1/search?q=&limit=` (RO-соединение): `MATCH` по обоим индексам, `snippet()`, join sessions | Кириллица: базовый токенайзер режет по словам; триграмма даёт подстроки — использовать оба и дедуплицировать |
| 6 | **Живая лента инструментов** | `live.update{chatId,sessionId,liveId,text,final}` уже идёт (preview/tool progress) | Ничего нового на сервере — только рендер: таймлайн вызовов, свёрнутый по умолчанию | Тексты live-нотисов неструктурированные; парсить «Used X» нельзя — показывать как есть |
| 7 | **Уровень размышлений в выборе модели** | `/model <x> --reasoning <level>`; лестница `none/minimal/low/medium/high/xhigh/max/ultra` — `agent/reasoning_effort.py:25` (провайдер клампит сам) | Расширить `POST /v1/model` полем `reasoning`, UI — сегменты fast/normal/deep в листе модели | Не все модели поддерживают: показывать только при `capabilities.reasoning` |
| 8 | **Крон** | `~/.hermes/cron/jobs.json`: `schedule`, `next_run_at`, `enabled`, `paused_at`, `last_run_at`, `last_status`, `repeat` (`cron/jobs.py:2`); CLI `hermes cron pause|resume|run <id>` (`hermes_cli/subcommands/cron.py:156-164`) | RO-чтение jobs.json → `GET /v1/cron`; pause/resume/run — запуск CLI из плагина в отдельном процессе | Плагин не должен писать в jobs.json руками (файл под advisory-lock); только CLI |
| 9 | **Канбан (read-only)** | `~/.hermes/kanban.db` + `hermes_cli.kanban_db` API | RO-чтение через `kanban_db` → `GET /v1/kanban?board=` | Схема может меняться; отдавать «как есть» и деградировать в пустой список |
| 10 | **Просмотр артефактов из tool-строк** | `toolDetails[{name,args}]` уже в API | `GET /v1/artifact?path=` (текст ≤ 200 КБ с подсветкой на клиенте, картинки как есть), разрешать только пути внутри папок проектов из `projects.db` | Безопасность: строгий realpath-чек (как `/v1/media`), никакого `..` |
| 11 | **Голосовые ответы Hermes** (бонус, не в списке) | Шлюз синтезирует TTS и падает в фолбэк: `[Phone] send_voice fallback: native audio send unavailable …` (лог 02:32) | `BasePlatformAdapter.send_voice` в адаптере → отдать файл как `/v1/media`-ссылку + событие | Стоимость TTS-провайдера; по умолчанию выключено, тумблер в чате |
| 12 | **Виджет на домашний экран** | — | Нативный AppWidget/Glance в отдельном модуле (Expo не умеет) | Дорого: новый native-модуль + обновление из фонового сервиса; отдельный релиз |
| 13 | **Несколько ПК** | Каждый ПК — свой мост, схема одна | Хранилище N пейрингов + переключатель хаба, сокет и REST на активный хаб | Средне; пересекается с настройками и фоновым сервисом |

## Выводы (grounded)

1. Три «кнопочных» сценария (1–3) — это **три переопределения в адаптере** против уже существующих контрактов;
   текстовые фолбэки шлюза работают и сейчас, значит фича чисто про UX и про «работать без ПК».
   Самый ценный — `send_exec_approval`: без него телефон физически не может разрешить опасную команду.
2. Stop/Steer — не серверная работа: `/stop`, `/steer`, `/queue`, `/agents` уже в реестре и проходят через
   существующий путь сообщений с типом COMMAND (`busy_policy` у них выставлен). Нужен только UI-состояние.
3. Поиск — единственная фича, где нужен новый эндпоинт с SQL по FTS. Данные уже индексируются; запрос
   read-only, ничего не пишем.
4. Крон/канбан — только чтение + CLI для действий; писать в `jobs.json` из плагина нельзя (advisory-lock).
5. Виджет и мульти-ПК — отдельные волны: виджет требует нового native-модуля и пересборки, мульти-ПК
   перекраивает пейринг.
6. Голосовые ответы — дешёвый бонус к волне 1 (адаптер уже получает `send_voice` и падает в фолбэк).

## Предлагаемый порядок

- **Волна 1 «Пульт»**: approvals (exec + slash + clarify), Stop/Steer/Queue, живая лента инструментов.
  Ни одного нового native-модуля; один APK.
- **Волна 2 «Навигация»**: поиск по сессиям, артефакты из tool-строк, reasoning-уровень в листе модели.
- **Волна 3 «Автоматизация»**: крон (list + pause/resume/run), канбан read-only.
- **Волна 4 «Оболочка»**: виджет, мульти-ПК, голосовые ответы (если не влезли в волну 1).
