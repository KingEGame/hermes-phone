# Hermes Phone — таб-навигация и deep links

Дата: 2026-11-19 · Ветка `hermes-phone-bridge`
Связанные спеки: `2026-11-19-phone-theming-design.md`

## Задача

Дать постоянный доступ к пяти разделам приложения снизу, не ломая существующую навигацию:
«Главная», «Чаты», «Задачи», «Авто», «Настройки». Каждый таб помнит своё состояние, а deep links
(`hermes-phone://…`) открывают нужный вложенный экран **внутри** нужного таба, а не поверх всего.

## Текущее состояние (факт)

- `apps/mobile/src/navigation/RootNavigator.tsx` — `Tab.Navigator` с 5 табами, у каждого свой
  `NativeStackNavigator`; иконки lucide; `usePalette()` для иконок.
- `apps/mobile/src/navigation/linking.ts` — конфиг `LinkingOptions<RootStackParamList>`.
- `App.tsx` — `ThemeProvider` → `BridgeProvider` → `LockGate` → `RootTabNavigator`;
  `ThemedNavigationContainer` берёт цвета из палитры.
- `tsc --noEmit` проходит без ошибок.
- **Нет** юнит-теста linking-конфига и e2e-проверки переключения табов; поведение hardware back
  из вложенного экрана не проверено.

## Контракт

`RootTabParamList` = `Home | Sessions | Tasks | Cron | Settings` (каждый — свой стек).
Вложенные экраны живут в стеке своего таба:

| Таб | Стек |
|-----|------|
| Главная | Home, Search, Memory, Projects, Project, GitChanges, Mate |
| Чаты | Sessions, Chat, Share, Record |
| Задачи | Tasks, TaskDetail |
| Авто | Cron |
| Настройки | Settings, Pair |

Deep links:

| URL | Куда |
|-----|------|
| `hermes-phone://home` | таб Главная |
| `hermes-phone://sessions` | таб Чаты |
| `hermes-phone://session/<id>` | таб Чаты → Chat |
| `hermes-phone://tasks` | таб Задачи |
| `hermes-phone://tasks/<board>/<taskId>` | таб Задачи → TaskDetail |
| `hermes-phone://cron` | таб Авто |
| `hermes-phone://settings` | таб Настройки → Settings |
| `hermes-phone://pair` | таб Настройки → Pair |
| `hermes-phone://quick/<action>` | таб Главная (Home выполняет действие) |

## Решения

1. Заголовки в табах скрыты на уровне `Tab.Navigator` (`headerShown: false`); шапку рисует стек,
   чтобы не было двойных заголовков.
2. Имена экранов уникальны **в пределах стека**, а не глобально. `Home` встречается только в стеке
   Главной; если появится второй `Home`, linking сломается — это проверяется тестом.
3. `initialRouteName` таба Главной — `Home`; для остальных — первый экран стека.
4. Состояние таба (скролл, черновик в Chat) сохраняется: React Navigation делает это по умолчанию,
   но `unmountOnBlur` не включаем.

## Критерии приёмки

- [ ] Переключение табов не сбрасывает скролл и черновик открытого чата.
- [ ] Каждый из 9 deep links открывает **правильный таб** и вложенный экран; hardware back
  возвращает на корень этого таба, второй back — на таб Главной (Android) / завершает (iOS).
- [ ] `Pair` доступен из Настройки и открывается как вложенный экран, а не модалка поверх табов.
- [ ] Тест: linking-конфиг содержит только существующие имена экранов и маршруты из таблицы.
- [ ] `npx tsc --noEmit` и `npm test` зелёные.

## Риски

- Дублирование имён экранов между стеками ломает deep links — ловится тестом.
- Тяжёлые стеки Главной (6 экранов) могут удерживать данные при переключении табов; при утечке
  памяти — перенос `Projects/Project` в собственный таб (отдельное решение, не в этой волне).
