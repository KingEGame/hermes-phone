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
