# Hermes Phone — канбан-доска на телефоне (read-only)

Дата: 2026-11-19 · Ветка `hermes-phone-bridge`

## Задача

Показать на телефоне доски задач ПК: колонки по статусам, карточки, детали карточки с описанием,
последним прогоном, комментариями и связями. Только чтение — действия остаются на ПК.

## Текущее состояние (факт)

**Сервер (готов):**
- `server/phone_bridge/boards.py` — read-only доступ к
  `<hermes home>/kanban/boards/<slug>/kanban.db` (`mode=ro`, `PRAGMA query_only`), `list_boards`,
  `current_board`, `resolve_board`, `read_board`, `read_task`; деградация битой доски в пустой
  список; 404 для отсутствующей.
- Маршруты в `adapter.py`: `GET /v1/kanban` (`?board=`, `?status=`, `?limit=`) и
  `GET /v1/kanban/{board}/{task_id}` (основной маршрут — `/v1/kanban/{board}/{tid}`).
- Тесты: `boards_test.py` (юнит), `smoke_test.py` (REST на фикстуре, скрытие archived).

**Приложение (готово):**
- `bridge/client.ts` — `kanban({board,status})`, `kanbanTask(board, taskId)`; типы `KanbanPage`,
  `KanbanTaskDetail`.
- `screens/TasksScreen.tsx` — заголовок доски, колонки, ошибка/пусто, pull-to-refresh.
- `screens/TaskDetailScreen.tsx` — тело, последний прогон, комментарии, родители/дети.
- `components/kanban/{BoardHeader,Column,TaskCard}.tsx`; `BoardHeader` уже содержит переключатель
  досок (показывается при `boards.length > 1`).
- `kanban/format.ts` — `STATUS_ORDER`, `groupByStatus`, `totalCards` + тест.
- Таб «Задачи» подключён в `RootNavigator`.

**Отсутствует:**
- E2E-прогон приложения против фикстурных досок (сейчас только серверный smoke).
- Явная политика обновления: при возврате в таб и после смены доски данные должны
  перезапрашиваться, а не показывать кэш прошлой доски.
- Проверка поведения на большом числе карточек и на доске с незнакомой схемой.

## Контракт

```
GET /v1/kanban?board=<slug>&status=<status>&limit=<n>
→ {boards:[{slug,name,archived,task_count}], board, status, items:[…], counts:{status:n}, columns:[…]}

GET /v1/kanban/{board}/{taskId}
→ {board, task:{id,title,status,assignee,priority,created_at,updated_at,parent_count,child_count,
                body,body_truncated,created_by,result,last_failure_error,block_kind,completion_contract},
   last_run:{summary,outcome,status,ended_at}|null, comments:[…], parents:[…], children:[…], columns:[…]}
```

`destroyed`/архивные карточки по умолчанию скрыты; `?status=archived` показывает архив.

## Решения

1. Никаких мутаций с телефона: ни claim, ни complete, ни comment. Это зафиксировано в шапке
   `boards.py` и в тексте экрана.
2. Битая доска = пустой список, отсутствующая = 404. Телефон не должен показывать 500 на экране
   «Задачи».
3. Обновление: при фокусе таба — тихий refetch (без спиннера, если данные уже есть); ручной
   refresh — с индикатором. WebSocket-события для канбана не вводятся в этой волне.
4. `limit` по умолчанию 300, максимум 1000; колонки рендерятся плоским списком карточек.

## Критерии приёмки

- [ ] E2E: фикстурная доска (2 доски, карточки в разных статусах, архивная, битая) → приложение
  показывает колонки, скрывает архив, переключает доску без остатков прошлой.
- [ ] Тап по карточке открывает детали; back сохраняет позицию скролла колонки.
- [ ] Битая доска → пустые колонки + баннер, без падения.
- [ ] Пустой ПК (нет досок) → пустое состояние с объяснением, где их создают.
- [ ] `npm test`, `smoke_test.py` зелёные.

## Риски

- Схема `kanban.db` может меняться (её пишет диспетчер): чтение уже деградирует в пустой список,
  но новые поля не должны ломать `SELECT` — все колонки перечислены явно.
- Большие доски (1000+ карточек): ограничение `limit` и виртуализация списка обязательны.
