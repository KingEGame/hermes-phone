# Hermes Phone — граф памяти («Память → Граф») в стиле Supermemory

Дата: 2026-11-29 · Ветка `hermes-phone-bridge` · План: `.hermes/plans/2026-11-29-plan-memory-graph.md`

## Задача

Показать ВСЮ память владельца одним большим графом (не по проектам по отдельности): заметки-документы,
извлечённые из них сущности/факты, связи между ними. Визуальный язык — 1-в-1 как у Supermemory
(решение владельца 2026-11-29: WebView + оригинальный пакет `@supermemory/memory-graph`, MIT):
документы — скруглённые карточки, память — шестиугольники; линии разных цветов и стилей; перечёркнутые
устаревшие, X у забытых, зелёная рамка у новых; пинч-зум, пан, фокус на узле, легенда, поповер.

## Текущее состояние (факт, проверено 2026-11-29)

- Экран `MemoryScreen.tsx` («Память»): только поиск по vault, `GET /v1/memory/search` (`server/phone_bridge/memory.py`,
  чтение файлов, без `usage.jsonl`).
- Vault: `~/.local/share/brain/vault` (`$BRAIN_HOME/vault`; тест-оверрайд `PHONE_BRIDGE_MEMORY_ROOT`). 2012 заметок
  (`projects/<p>/sessions/*.md`, `user/*.md`) + `archive/`. Frontmatter (YAML): `id, scope, project, agent, date, pinned,
  essence, claims[{subject,predicate,object,kind,confidence}], entities[{name,type,project,aliases}],
  links[{from,rel,to}], supersedes[str]`. Около 10 100 уникальных сущностей, 2 226 встречаются в ≥2 заметках; ~12 000
  связей (`part_of` 6024, `uses` 3291, `depends_on`, `runs_on`, `replaces` 229, …). `supersedes` — свободный текст,
  не id.
- `react-native-svg` есть; `react-native-webview` НЕТ (новая нативная зависимость → пересборка APK).
- Пакет: `github.com/supermemoryai/supermemory/packages/memory-graph` (MIT). Ключевое: `DEFAULT_COLORS` в
  `src/constants.ts` (bg `#0f1419`, memFill `#0D2034`, memStroke `#3B73B8`, edgeDerives `#FBBF24`,
  edgeUpdates `#9B8AE6` (двойная линия), edgeExtends `#94A3B8` (пунктир), forgotten `#EF4444`, expiring `#F59E0B`,
  recent `#10B981`); рендер `src/canvas/renderer.ts` (hexagon, strikethrough у `isLatest=false`, X у `isForgotten`,
  LOD/стрейд рёбер при отдалении); тач-ввод `src/canvas/input-handler.ts` (есть тесты на пинч); данные —
  `DocumentWithMemories[]` с `memoryEntries[].memoryRelations: Record<id,'updates'|'extends'|'derives'>`.

## Контракт

### Сервер: `GET /v1/memory/graph`
Параметры: `project?` (фильтр), `minShared=2` (порог «сущность в ≥N заметках», 1 = все), `archived=1|0` (по умолч. 1 на сервере; приложение по умолчанию шлёт `archived=0`, «Показать забытое» — тумблер: архив = 2 368 заметок, больше живых 2 020, и с ним ответ упирается в 8 МБ и режется),
`limitDocs≤3000`. Ответ — формат, который пакет ест без адаптеров:
```json
{ "available": true,
  "documents": [{ "id": "note:<note id>", "title": "…", "summary": "<essence>", "url": null,
     "documentType": "hermes|claude|cursor|codex|user",
     "createdAt": "<date ISO>", "updatedAt": "…", "spaceContainerTag": "<project|user>",
     "metadata": { "project": "…", "scope": "project|user", "pinned": false, "archived": false, "agent": "…" },
     "memories": [{ "id": "ent:<norm name>@note:<id>", "memory": "<entity name>", "content": "<type · aliases>",
        "spaceId": "<project>", "isLatest": true, "isForgotten": false,
        "createdAt": "…", "memoryRelations": { "<other memory id>": "extends" } }] }],
  "stats": { "documents": 0, "memories": 0, "edges": { "derives": 0, "updates": 0, "extends": 0 } },
  "truncated": false }
```
Поправка реализации (MEMGRAPH-1, сверено с `packages/memory-graph/src/api-types.ts`): пакет читает
`documentType` и `memories` (не `type`/`memoryEntries`, как было в первом наброске). Необязательные поля memory
опускаются, когда равны умолчаниям пакета (`isStatic:false`, `version:1`, `updatedAt` = `createdAt`, пустые
`forgetAfter`/`parentMemoryId`) — иначе ~14k memory раздувают ответ на мегабайты; присутствуют только когда заданы:
`content`, `forgetReason` (причина архивации), `version`/`parentMemoryId`/`rootMemoryId` (у `updates`-новой),
`sourceMetadata {type, rels[]}` (имена rel для поповера). `forgetAfter` никогда не ставится (иначе рамка станет
«скоро забудется»). Связь document→memory пакет рисует сам по вложенности (линия «derives»), поэтому внутри
`memoryRelations` только `updates`/`extends`; `stats.edges.derives` = число этих линий. Заметка без frontmatter-`id`
не заметка. `GET /v1/memory/note` принимает `<note id>`, `note:<id>` и id memory (`ent:…@note:<id>`).

Маппинг vault → Supermemory (единственное место правды — новый чистый модуль `server/phone_bridge/memgraph.py` + тест):

| Vault | Узел/ребро графа | Вид |
|---|---|---|
| заметка (session / user fact) | document | карточка с иконкой агента, цвет кластера = проект |
| сущность, упомянутая в заметке | memory этой заметки (`derives` doc→memory) | шестиугольник, жёлтое ребро |
| та же сущность в других заметках | `extends` между её копиями (цепочка по дате) | серый пунктир — это и склеивает проекты в ОДИН граф |
| `links[]` с rel `replaces`/`supersedes`, claim `kind: decision` с `corrected_to` | `updates` (новое → старое) | фиолетовая двойная линия; старая `isLatest:false` → перечёркнута |
| прочие `links[]` (`part_of`, `uses`, `depends_on`, …) | `extends` между memory одной заметки | пунктир; имя rel — в поповере |
| заметка в `archive/` | `isForgotten: true` у её memory | красная рамка + X |
| `date` за последние 24 ч | — | зелёная рамка «new» (пакет сам) |
| `pinned: true` | `metadata.pinned` | значок в поповере |

Чтение только файлов (как `memory.py`), никакого `brain recall`, никаких записей; кэш в памяти по mtime каталога,
построение в `asyncio.to_thread`. Лимиты: `MAX_NOTES`, `MAX_NOTE_BYTES` из `memory.py`; ответ ≤ ~8 МБ, иначе
`truncated: true` и отсечение по старым датам.

### Сервер: `GET /v1/memory/note?id=<note id>`
Одна заметка для боковой панели: `{id, title, project, date, agent, essence, body (≤200 KB), claims, entities, links}`.
`id` валидируется по индексу заметок (никаких путей от клиента → нет traversal).

### Приложение
- Зависимость `react-native-webview` (Expo-совместимая версия через `npx expo install`).
- Бандл графа: `apps/mobile/web/memory-graph/` (React + `@supermemory/memory-graph`, esbuild → ОДИН
  `apps/mobile/assets/memory-graph.html` с инлайн-JS, без сети). Скрипт `npm run build:graph`; html коммитится,
  тест проверяет, что он есть и не тянет внешние URL.
- `MemoryScreen` получает переключатель «Список | Граф» (поиск остаётся). `MemoryGraphView.tsx`: RN грузит
  `/v1/memory/graph` сам (токен НИКОГДА не уходит в WebView), передаёт JSON через `postMessage`; WebView шлёт назад
  `{type:'node.tap', id}` → нижний лист `MemoryNoteSheet` (`/v1/memory/note`). Фильтр-чипы проектов, поиск подсвечивает
  узлы (пакет: `highlightDocumentIds`), легенда пакета включена, `variant="consumer"`.
- Цвета — `DEFAULT_COLORS` пакета (владелец хочет «как в Supermemory»); фон тёмный независимо от темы приложения.
- `originWhitelist` только `about:blank`/`file://`, `javaScriptEnabled`, без `allowFileAccessFromFileURLs` к чужим
  путям; навигация WebView наружу запрещена (`onShouldStartLoadWithRequest` → false).

### Поправки по факту сборки бандла (MEMGRAPH-2, сверено с `@supermemory/memory-graph@0.3.0`)
- Источник — `apps/mobile/web/memory-graph/` (`index.tsx`, чистый `protocol.ts`, `build.mjs`, `template.html`,
  `LICENSE.supermemory-memory-graph`), сборка `npm run build:graph` → `assets/memory-graph.html` (~290 КиБ, один файл,
  CSP `default-src 'none'` без `connect-src`). `bundle.test.ts` проверяет офлайновость, CSP, MIT-атрибуцию, протокол,
  палитру и что закоммиченный html байт-в-байт равен свежей сборке.
- Мост (JSON-строка в `postMessage`): RN → страница `{type:'graph.data', data:<ответ /v1/memory/graph>}` (или
  `documents` рядом с `type`), `{type:'graph.filter', projects:string[]|null}` (пусто/null = все; фильтр по
  `metadata.project`/`spaceContainerTag`, связи на скрытые документы срезаются), `{type:'graph.highlight', ids:string[]}`
  (id документов, `[]` снимает); страница → RN `{type:'ready'}`, `{type:'node.tap', id}`, `{type:'error', message}`.
  `window.__memgraph.receive(msg)` / `.out` — отладочный вход/журнал (headless-проверки).
- `node.tap` приходит по кнопке «Открыть» в поповере пакета (тап по узлу выделяет его и открывает поповер; пакет не
  отдаёт «чистый» тап наружу — только `onOpenDocument`). `id` — id документа (`note:<id>`), для узла-memory пакет
  подставляет документ-источник. Подписи поповера локализованы (`labels`), легенда пакета остаётся на английском.
- Как пакет рисует линии на самом деле: документ→memory — «Document source» (slate `#64748B`), `updates` — фиолетовая
  линия со стрелкой и свечением (не двойная), `extends` («Related») — тонкая серая сплошная с малой непрозрачностью
  (не пунктир); жёлтый `derives` пакет рисует только для memory→memory `derives`, которых сервер не шлёт. Устаревший
  memory (`isLatest:false`) — пунктирный контур + диагональ; забытый — красный контур и красный X (при размере > 14 px);
  при отдалении (< 8 px на экране) узлы рисуются точками без перечёркивания и X.
- Производительность (headless Chromium, программный растр, 12 ядер Ryzen 5 7600X; фикстура 2070 док. / 11 900 memory /
  ~25k рёбер): > 6000 узлов пакет не запускает force-симуляцию (статичная раскладка), LOD рёбер/узлов включён. Блокировка
  главного потока после `graph.data`: при CPU ×4 — 3 задачи, максимум 0,54 с, всего 1,2 с; при ×6 — максимум 0,92 с,
  всего 2,0 с. Основное время — растр canvas, не JS, поэтому preSettle в воркере не нужен.
- Скриншоты (фикстурные данные): `docs/superpowers/shots/2026-11-29-memory-graph-*.png`.

## Решения
- WebView вместо порта на Skia — владелец, 2026-11-29 (точность вида важнее нативности).
- Один граф по умолчанию; фильтр проектов — опция, не раздел.
- Порог `minShared=2` по умолчанию: ~2 000 заметок + ~2 200 общих сущностей → читаемо на Pixel 7; «все» — тумблер.

## Критерии приёмки
- `memgraph_test.py`: фикстура-vault (3 проекта, archive, replaces, общая сущность) → ожидаемые documents/рёбра всех
  трёх типов, forgotten/isLatest; `/v1/memory/graph` и `/v1/memory/note` в `smoke_test.py` (401 без токена, 404 на чужой id).
- `npm test` зелёный (новые `src/memory/graph.test.ts` — парсер ответа/фильтры — добавлены в скрипт `test`).
- На реальном vault: ответ < 2 с, < 8 МБ; на телефоне граф открывается, пинч/пан/тап по узлу → лист заметки;
  видны все три стиля линий, перечёркнутые и X-узлы (скриншот через adb в отчёт).

## Риски
- Объём: 10k+ узлов тормозит WebView → порог `minShared`, LOD пакета, `truncated`.
- Пакет ориентирован на браузер (DOM/ResizeObserver) — внутри WebView это и есть браузер; проверить тач-жесты на Android.
- Новая нативная зависимость → полная пересборка APK (батчить с другими нативными правками этой волны).


## Поправка 2026-11-29 (после MEMGRAPH-1, `4fa97c8`)
- Текущий пакет ест `DocumentWithMemories{documentType, memories[]}` (`api-types.ts`), а не `type/memoryEntries` из старой доки — сервер сделан правильно, спека выровнена.
- Замер на реальном vault: холодно 1,24 с; `archived=0` → 2 070 документов, 11 900 memories, рёбра derives 11 900 / extends 16 754 / updates 64, 7,3 МБ, без обрезки; `archived=1` → обрезка по 8 МБ.

### Поправки по факту экрана (MEMGRAPH-3)
- `react-native-webview` 13.16.1 (`npx expo install`) — новая нативная зависимость: нужна пересборка APK, `app.json` не менялся. Конфиг-плагина у пакета нет.
- Страница грузится не `.html`-ассетом, а строкой: `build:graph` пишет ещё и `apps/mobile/src/memory/graphHtml.ts` (`GRAPH_HTML`), `<WebView source={{html}}>`. Причина: без expo-updates .html-ассет в release-APK существует только как Android-ресурс, и `expo-asset` не отдаёт его локальным путём; JS-строка едет в бандле всегда. `bundle.test.ts` проверяет, что `.ts` — те же байты, что свежая сборка.
- `MemoryGraphView` сам качает `GET /v1/memory/graph?archived=0` (таймаут 60 с, отмена по `AbortSignal`), тумблер «Показать забытое» → `archived=1`, при `truncated` — плашка «Показаны не все заметки». Токен в WebView не передаётся (тест-охранник читает исходник).
- Чипы проектов — по `metadata.project || spaceContainerTag` (то же правило, что у страницы; тест сверяет с `visibleDocuments`), `user` → «Обо мне», `unsorted` → «Без проекта». Подсветка: id хитов `/v1/memory/search` → `note:<id>` → `graph.highlight`.
- Тап «Открыть» в поповере пакета → `MemoryNoteSheet` (`GET /v1/memory/note`, 404 `MEMORY_NOTE_NOT_FOUND` → «заметки больше нет»).
- WebView: `originWhitelist=['about:blank']`, навигация наружу запрещена (`allowNavigation`), `allowFileAccess*=false`, `domStorage` и кэш выключены, потеря render-процесса Android → перемонтирование.
- Не проверено на телефоне: передача ~7 МБ JSON через `postMessage` и пинч/пан/тап на Android WebView — для этого нужна сборка APK (владелец/релиз).

### Поправки по факту MEMGRAPH-4 (вся память + зум, console, раскладка)
Решение владельца 2026-11-29: граф НЕ урезать — на экране вся память (замер живого vault, `archived=0`: 2 203 заметки, 12 834 факта, 31 082 ребра), смотреть её зумом.
- **Цвет:** `variant="console"` (холст пакета `GraphCanvas`): синие шестиугольники, карточки заметок, красные/зелёные рамки; `consumer` красил по компонентам связности `memoryRelations`, а хабы (hermes, Mate, node1 — 200+ заметок) склеивали 82–100 % узлов в один цвет. Тест `bundle.test.ts` запрещает `variant:"consumer"` в сборке.
- **Страница собрана из экспортов пакета, а не целиком `MemoryGraph`:** целый компонент нельзя починить без правки пакета — его раскладка кладёт заметки на одну золотую спираль (≈100 ед. между соседями), а факты — на кольца радиусом 260+ вокруг заметки, так что факт оказывается среди чужих заметок; при >6 000 узлов (`DENSE_GRAPH_STATIC_THRESHOLD`) пакет вообще не запускает силовую симуляцию (поэтому «дать симуляции дойти в фоне» невозможно — доходить нечему, 12 pre-settle тиков из `densePreSettleTicks` в этом режиме не выполняются). Страница берёт у пакета отрисовку/хит-тест/пан/пинч (`GraphCanvas`, `ViewportState`, `useGraphData`, `DEFAULT_COLORS`) и сама ставит позиции узлов: `web/memory-graph/layout.ts`. Пакет не форкнут и не пропатчен. Его поповер/легенда/кнопки не экспортируются — в `GraphView.tsx` свои: «−/+/Fit» и % зума, легенда, карточка выбранного узла («Открыть заметку» → `node.tap`).
- **Раскладка (`layout.ts`, чистая, детерминированная, тест `layout.test.ts`):** «ячейка» = заметка + кольца её фактов (радиус 56 + 46·k, слот 42; ячейка 60–150 ед.); ячейки проекта пакуются по спирали жадно без перекрытий, затем релаксация (60 проходов, притяжение к заметкам, с которыми есть общий факт, + разведение перекрытий по сетке); проекты — «острова», упакованные теми же кругами с зазором 170 ед. на спирали, растянутой по пропорции экрана (портрет заполняется, а не оставляет пустые полосы). Замер на живом графе: все факты внутри ячейки своей заметки (0 из 12 834 дальше), `extends` внутри проекта p50 445 / p90 1 020 ед. (при пакетной спирали по дате было p50 1 674 / p90 4 206), через проекты — один мост на пару проектов (1 525 линий на 18 181 `extends`), раскладка ~0,2 с на рабочем столе.
- **Сервер (`memgraph._chain_shared_entities`):** общая сущность связывается цепочкой между соседними по дате заметками ВНУТРИ проекта + по одному мосту на пару соседних проектов (новейшая копия → новейшая копия). Раньше цепочка шла по всему vault по дате: соседи были из разных проектов, и линии пересекали экран. Сумма рёбер на сущность прежняя (n−1), меняется только кто с кем соединён.
- **Подписи (пакет их не рисует):** слой-оверлей на отдельном canvas — названия островов («Mate · 695 заметок · 3282 факта») при виде «вся память», заголовки заметок от ≈0,22 зума, названия фактов от ≈0,5 (наружу кольца, чтобы соседи не делили место); тонкая окружность вокруг каждой ячейки показывает, чьи это факты; выбранное выделяет свою ячейку и приглушает остальное; подписи не рисуются под кнопками и карточкой и не режутся краем экрана.
- **Жесты:** пинч двумя пальцами (якорь — середина пальцев), перетаскивание одним — делает пакет; двойной тап (в пакете на тач его нет: `touchstart` делает `preventDefault`, `dblclick` не приходит) — свой `TapTracker` (`view.ts`), ×2,2 к точке; −/+ — ×1,6 к центру; Fit — вся память. На стороне RN: `scalesPageToFit={false}`, `setBuiltInZoomControls={false}`, `setDisplayZoomControls={false}`, `textZoom={100}`, `scrollEnabled={false}`; страница `user-scalable=no`, `touch-action:none`; родителя-ScrollView у WebView нет (охранник в `graph.test.ts`).
- **Замеры (headless Chrome 412×860, живой граф, до первого кадра с «вся память» / до готовой раскладки — раскладка статична, поэтому «успокоение» = её конец): ×1 CPU 0,39 с / 0,22 с; ×4 1,6 с / 0,9 с; ×6 2,3 с / 1,3 с.
- **Не проверено:** пинч/двойной тап на живом Android WebView (в headless Chrome — реальные touch-события через CDP, но не WebView APK); экран зависит от пересборки APK (новая нативная зависимость `react-native-webview` из MEMGRAPH-3 + этот бандл).
