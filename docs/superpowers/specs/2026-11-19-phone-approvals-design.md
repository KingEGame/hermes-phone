# Hermes Phone — подтверждения, Stop/Steer, живая лента

Дата: 2026-11-19 · Волна 1 «Пульт» · Ветка `hermes-phone-bridge`
Разведка: `docs/research/2026-11-19-phone-next-features.md`

## Задача

Телефон сейчас показывает всё, что делает ПК, но решения принимать может только текстом: опасную команду
подтвердить, деструктивный `/new` разрешить, вопрос агента (`clarify`) ответить — всё это набирается руками
как `/approve`, «1» или «да». Цель волны: тот же набор решений, но кнопками, плюс управление работающим
ходом (`/stop`, `/queue`, `/steer`) и видимая лента инструментов.

Ограничения (из `AGENTS.md`): ядро шлюза не правим; ходим только через публичные хуки адаптера
(`send_exec_approval`, `send_slash_confirm`, `send_clarify`) и их резолверы; тесты герметичны.

## Архитектура

**Сервер (плагин, `server/phone_bridge/approvals.py` + правки `adapter.py`).**

Адаптер держит очередь ожидающих решений `self._pending: dict[str, Pending]`, где

```python
@dataclass
class Pending:
    id: str                 # uuid4 hex, наш идентификатор карточки
    kind: str               # "exec" | "slash" | "clarify"
    session_key: str
    chat_id: str
    title: str
    text: str
    command: str | None
    actions: list[dict]     # [{"label","choice","style"}]
    confirm_id: str | None  # slash/confirm и clarify
    created_at: float
    expires_at: float | None
```

Три переопределения базы кладут запись в очередь и публикуют WS-событие `approval.request`.
Текстовый фолбэк шлюза остаётся страховкой: если к мосту не подключён ни один WS-клиент, хук возвращает
`SendResult(success=False)`, и шлюз присылает свой обычный текст (`/approve`, `/deny`, «1/2/3»).

**Резолв.** `POST /v1/approvals/{id}` `{choice}` — по типу:

| kind | вызов | допустимые choice |
|---|---|---|
| exec | `tools.approval.resolve_gateway_approval(session_key, choice, request_id=None)` | `once`, `session`, `always`, `deny` |
| slash | `await tools.slash_confirm.resolve(session_key, confirm_id, choice)` | `once`, `always`, `cancel` |
| clarify | `tools.clarify_gateway.resolve_gateway_clarify(confirm_id, response)`; для «Other» — `mark_awaiting_text(confirm_id)` и пустой response | любой текст варианта / свободный текст |

Ответы: `200 {ok:true, choice}`, `404 UNKNOWN_APPROVAL`, `409 ALREADY_RESOLVED`, `410 EXPIRED`. После успешного
резолва (и после резолва на другом клиенте — см. ниже) публикуется `approval.resolved {id, choice}`.

**Восстановление после реконнекта.** `GET /v1/pending[?session=<sid>]` отдаёт непогасшие карточки того же
формата, что и WS-событие; приложение дёргает его на `server.hello` и при открытии чата. Карточки старше
`approvals.timeout` (из шлюза, `approval_timeout_seconds()`, дефолт 15 мин) считаются просроченными и в
список не попадают.

**Мультиклиент.** Побеждает первый ответ: и наш REST-резолв, и резолв из другого клиента убирают запись из
очереди. Чужой резолв мы замечаем по событию шлюза (он шлёт ответ в чат) — на каждый `approval.request`
карточка гаснет, когда по этому чату приходит `live.update`/`message.created` с признаком резолва, либо по
своему `GET /v1/pending` при следующем открытии/реконнекте. Отдельный хук в ядро не добавляем.

**Офлайн.** Пока `connection !== 'online'`, кнопки карточки неактивны с подписью «реши на ПК» — резолв
требует живого PС.

**Stop / Steer / Queue.** Серверной части нет: это обычные команды шлюза.
- `POST /v1/chats/{id}/messages` уже принимает текст; приложение шлёт `/stop`, `/queue <prompt>`, `/steer <prompt>`.
- Кнопка Stop видна, когда сессия `working`; дефолт отправки текста во время хода — `/queue` (решение
  пользователя), явная кнопка «Вклиниться» → `/steer`. Обе обёртки — в одном хелпере `composerActionFor(state, mode)`.

**Живая лента.** Данные уже приходят (`live.update`). Приложение группирует live-элементы по `liveId` и
рисует блок под последним сообщением: свёрнутый — последние 3 строки, развёрнутый — таймлайн с временами.
При `final` блок сворачивается в одну строку и растворяется после прихода persisted-сообщения
(существующее поведение `mirror` не меняем).

## Компоненты приложения

- `src/bridge/types.ts` — `ApprovalRequest`, `WsApprovalRequest`, `WsApprovalResolved`.
- `src/bridge/client.ts` — `pendingApprovals(sessionId?)`, `resolveApproval(id, choice)`.
- `src/bridge/mirror.ts` — `approvals` в состоянии: `setApprovals`, `applyApprovalRequest`, `dropApproval`
  (чистые функции, покрыты `bridge.test.ts`).
- `src/components/ApprovalCard.tsx` — карточка: заголовок, команда в моно-блоке, кнопки из `actions`
  (`style: primary|danger`), таймер, состояние «отправляю…»/«разрешено»/«просрочено».
- `src/components/LiveFeed.tsx` — лента инструментов.
- `src/screens/ChatScreen.tsx` — карточка липнет над композером, Stop/Queue/Steer в композере, лента под потоком.

## Ошибки

- Резолвер шлюза бросил исключение → `502 RESOLVE_FAILED` + текст ошибки в теле; карточка остаётся, чтобы
  можно было попробовать ещё раз.
- Запись пропала (шлюз перезапустился) → `404`, карточка гаснет с подписью «истекло».
- Двойной тап по кнопке → `409`, второй ответ не уходит.

## Тестирование

- `server/phone_bridge/approvals_test.py` — юнит: очередь, истечение, типы choice, 409/404 (stdlib unittest).
- `smoke_test.py` — новый блок: фейковый `resolve_gateway_approval` подменяется, хук `_send_exec_approval_prompt`
  публикует WS-событие с `actions`, POST резолвит, повторный POST → 409, `GET /v1/pending` пуст после ответа.
- `bridge.test.ts` — редьюсер карточек (запрос → ответ → гаснет; неизвестный id игнорируется; дедуп по id).
- `chat/slash.test.ts` уже покрывает палитру; новый `composerActionFor` — в `chat/actions.ts` + тест.
- Ручная проверка на телефоне: реальная опасная команда (`rm` в `/tmp`), `/new`, `clarify` с вариантами,
  Stop во время длинного хода, лента инструментов.

## Вне волны

Поиск по сессиям, артефакты, крон/канбан, виджет, мульти-ПК, голосовые ответы — следующие волны по
`docs/research/2026-11-19-phone-next-features.md`.
