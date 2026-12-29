/**
 * Russian texts of the board. The wording follows the desktop plugin's `i18n.ts` (the `en` bundle is
 * the source — the desktop has no Russian bundle of its own, so the phrases below are translated
 * from it key by key; a key here has the same name as there). Pure data: unit-tested for coverage
 * so a column the dispatcher adds never renders as an empty header.
 */

export type ColumnName =
  | 'triage'
  | 'todo'
  | 'scheduled'
  | 'ready'
  | 'running'
  | 'blocked'
  | 'review'
  | 'done'
  | 'archived';

export const COLUMN_NAMES: readonly ColumnName[] = [
  'triage',
  'todo',
  'scheduled',
  'ready',
  'running',
  'blocked',
  'review',
  'done',
  'archived',
];

export const ru = {
  title: 'Канбан',
  col: {
    triage: { label: 'Триаж', help: 'Сырые идеи — специфицирующий агент доводит их до спеки.' },
    todo: { label: 'Очередь', help: 'Ждёт зависимостей или не назначена.' },
    scheduled: { label: 'По расписанию', help: 'Ждёт наступления назначенного времени.' },
    ready: { label: 'К запуску', help: 'Зависимости выполнены — назначьте профиль, и диспетчер запустит карточку.' },
    running: { label: 'В работе', help: 'Взята воркером — над ней работает агент. Ставит диспетчер.' },
    blocked: { label: 'Заблокировано', help: 'Воркер попросил ввод от человека.' },
    review: { label: 'Ревью', help: 'Агент-ревьюер проверяет работу. Ставит диспетчер.' },
    done: { label: 'Выполнено', help: 'Выполнено; зависимые дочерние карточки становятся готовыми.' },
    archived: { label: 'Архив', help: 'Скрыта из обычного вида доски.' },
  },
  locked: {
    review: 'В «Ревью» карточку переводит диспетчер, когда её берёт агент-ревьюер.',
    running: '«В работе» ставит диспетчер, когда воркер берёт карточку.',
    scheduled: '«По расписанию» требует времени пробуждения — его задают агенты; сюда не перенести.',
  },
  arcRunning: 'Сейчас над этим работает агент.',
  arcStale: 'Взята, но больше 2 минут нет heartbeat воркера — диспетчер заберёт её обратно.',
  reviewChecking: 'Агент-ревьюер проверяет выполненную работу.',
  attachedTip: (name: string) => `${name} назначен — диспетчер передаст карточку на следующем такте (≤1 мин).`,
  orchestratorTip: (name: string) => `${name} (оркестратор) возьмёт карточку на следующем такте и напишет спеку.`,
  autoAssignTip: (name: string) =>
    `Автоматически уйдёт «${name}» (kanban.default_assignee) на следующем такте диспетчера.`,
  wontRun: 'не запустится',
  wontRunTip:
    'Готовые карточки запускаются, только когда назначен профиль. Откройте карточку и задайте исполнителя либо настройте исполнителя по умолчанию в настройках оркестрации.',
  noHeartbeat: 'нет heartbeat',
  working: 'работает',
  empty: 'Пусто',
  noCards: 'Нет карточек',
  unassigned: 'без исполнителя',
  expand: (label: string) => `Развернуть «${label}»`,
  collapse: (label: string) => `Свернуть «${label}»`,
  groupRunning: 'Группировать «В работе» по профилям',
  noTasks: 'На этой доске нет задач',
  blockKindTip: (kind: string) =>
    kind === 'needs_input'
      ? 'Воркер попросил ввод от человека.'
      : kind === 'capability'
        ? 'Воркер упёрся в ограничение, которое не может обойти.'
        : kind === 'transient'
          ? 'Воркер упал на временной ошибке.'
          : 'Воркер сообщил о зависимости, которую нужно дождаться.',
  // Phone-only chrome (no desktop twin): the header, errors and board states.
  refresh: 'Обновить',
  retry: 'Повторить',
  boardCount: (n: number) => `${n}`,
  allArchived: 'Все доски на ПК в архиве.',
  allArchivedHint: 'Верните одну из архива на ПК — и она появится здесь.',
  noBoards: 'На ПК нет досок задач.',
  noBoardsHint: 'Доски создаются на ПК (hermes kanban) и появляются здесь.',

  // ── card detail (desktop `drawer.tsx`) ─────────────────────────────────────
  close: 'Закрыть',
  taskActions: 'Действия с карточкой',
  copyTaskId: 'Скопировать id карточки',
  copyTitle: 'Скопировать заголовок',
  copiedId: (id: string) => `Скопировано: ${id}`,
  copiedTitle: 'Заголовок скопирован',
  archive: 'В архив',
  archiveConfirm: 'Убрать карточку с доски? Она уйдёт в архив на ПК.',
  doneConfirm: 'Отметить карточку выполненной?',
  moveTo: (label: string) => `Перенести в «${label}»`,
  statusMenuTitle: 'Статус карточки',
  moved: (label: string) => `Перенесено в «${label}»`,
  statusRefused: 'ПК не перенесла карточку',
  statusLockedHere: 'Сюда карточку не перенести',
  statusUnsupported: 'Из этого статуса так перенести нельзя — это делают агенты или ПК.',
  statusNoChange: 'Карточка уже в этом статусе.',
  readyUnassignedTitle: 'Готова, но без исполнителя — эта карточка не запустится.',
  readyUnassignedBody:
    'Диспетчер берёт только готовые карточки с назначенным профилем. Назначьте исполнителя на ПК (или задайте исполнителя по умолчанию в настройках оркестрации) — и она запустится в течение минуты.',
  diagnosticsN: (n: number) => `Диагностика · ${n}`,
  unblockAction: 'Разблокировать',
  commandCopied: 'Команда скопирована',
  unblockedMessage: (id: string) => `Разблокировано: ${id}. Карточка готова к следующему такту.`,
  description: 'Описание',
  noDescription: 'Описания пока нет.',
  result: 'Результат',
  latestSummary: 'Последняя сводка',
  blockedBy: 'Ждёт',
  blocks: 'Блокирует',
  assignee: 'Исполнитель',
  metaPriority: 'Приоритет',
  metaTenant: 'Тенант',
  metaCreatedBy: 'Создал',
  metaCreated: 'Создана',
  metaWorkerPid: 'PID воркера',
  blockReason: 'Вид блокировки',
  blockRecurrences: 'Повторов блокировки',
  consecutiveFailures: 'Подряд сбоев',
  lastFailureError: 'Последний сбой',
  workspace: 'Рабочая папка',
  model: 'Модель',
  copied: 'Скопировано',
  attachments: (n: number) => `Вложения · ${n}`,
  noAttachments: 'Вложений нет.',
  attachmentsHint: 'Файлы лежат на ПК — на телефоне видны только имена.',
  comments: (n: number) => `Комментарии · ${n}`,
  activity: (n: number) => `Активность · ${n}`,
  runs: (n: number) => `Прогоны · ${n}`,
  workerLog: 'Лог воркера',
  workerLogTail: 'Лог воркера · хвост',
  logTruncated: 'Показан только конец лога.',
  noComments: 'Комментариев пока нет.',
  commentsHelpRunning:
    'Карточка в работе. Заметка попадёт в текущий ход воркера за несколько секунд — без блокировки и разблокировки. «Перезапуск с заметкой» запускает карточку заново, заметка будет в контексте.',
  commentsHelp:
    'Комментарии добавляются в ветку карточки. Когда воркер берёт карточку, он читает их как часть контекста.',
  send: 'Отправить',
  comment: 'Комментировать',
  messageWorker: 'Написать работающему воркеру…',
  addComment: 'Добавить комментарий…',
  deliveredLive: 'Дойдёт до работающего воркера за несколько секунд.',
  requeueWithNote: 'Перезапуск с заметкой',
  requeueConfirm: 'Перезапустить карточку с этой заметкой? Текущий прогон воркера будет прерван.',
  notePosted: 'Заметка отправлена — воркер перезапущен',
  commentPosted: 'Комментарий добавлен',
  commentFailed: 'ПК не приняла комментарий',
  someone: 'кто-то',
  noEvents: 'Событий нет.',
  noRuns: 'Прогонов нет.',
  noLog: 'Лога нет — карточка ещё не запускалась.',
  evtCreated: (where: string, assignee: string) =>
    `создана${where ? ` в «${where}»` : ''}${assignee ? ` · исполнитель ${assignee}` : ''}`,
  evtMovedTo: (col: string) => `перенесена в «${col}»`,
  evtParentReopened: (parent: string) => `родитель ${parent} открыт заново`,
  evtAssignedTo: (assignee: string) => `назначен ${assignee}`,
  evtUnassigned: 'исполнитель снят',
  evtCommentBy: (author: string) => `комментарий: ${author}`,
  evtClaimedReview: 'взята агентом-ревьюером',
  evtClaimedWorker: 'взята воркером',
  evtWorkerStarted: 'воркер запущен',
  evtCompleted: 'выполнена',
  evtBlocked: 'заблокирована — нужен ввод человека',
  evtUnblocked: (col: string) => `разблокирована → ${col || 'К запуску'}`,
  evtReclaimed: 'забрана обратно — вернулась в очередь',
  evtSpecified: 'спеку написал агент триажа',
  evtPromoted: 'зависимости выполнены — стала готовой',
  evtScheduled: 'отложена на потом',
  evtArchived: 'в архиве',
  evtReprioritized: (priority: string) => `приоритет ${priority}`,

  // ── new card (desktop `board.tsx` create dialog) ───────────────────────────
  newTask: 'Новая карточка',
  newTaskIn: (label: string) => `Новая карточка: ${label}`,
  titlePlaceholder: 'Заголовок',
  titlePlaceholderTriage: 'Сырая идея — спеку допишет агент триажа',
  descPlaceholder: 'Описание (необязательно)',
  priority: 'Приоритет',
  parkedOption: 'без исполнителя (не запустится)',
  parent: 'Родитель (ждёт его завершения)',
  noParent: '— без родителя —',
  creating: 'Создаю…',
  createTask: 'Создать',
  cancel: 'Отмена',
  asTriage: 'Сырая идея (триаж)',
  asTriageHint: 'Агент триажа перепишет её в нормальную карточку.',
  assigneesFailed: 'Список профилей не загрузился — карточку можно создать и без исполнителя.',
  created: (id: string) => `Карточка создана: ${id}`,
  createFailed: 'ПК не создала карточку',
  titleRequired: 'Нужен заголовок.',
  titleTooLong: 'Заголовок длиннее 300 символов.',
  bodyTooLong: 'Описание длиннее 20 000 символов.',
  priorityInvalid: 'Приоритет — целое число.',
  priorityRange: 'Приоритет вне допустимого диапазона.',
  timedOut: 'ПК не ответила за 30 секунд.',
  cliRefused: 'ПК отказала',
} as const;

export type KanbanText = typeof ru;

/** Column header text; a column this build has never heard of keeps the dispatcher's own word. */
export function columnLabel(name: string, k: KanbanText = ru): string {
  const col = (k.col as Record<string, { label: string; help: string }>)[name];
  return col?.label ?? name;
}

export function columnHelp(name: string, k: KanbanText = ru): string {
  const col = (k.col as Record<string, { label: string; help: string }>)[name];
  return col?.help ?? '';
}

export function lockedReason(name: string, k: KanbanText = ru): string {
  return (k.locked as Record<string, string>)[name] ?? '';
}
