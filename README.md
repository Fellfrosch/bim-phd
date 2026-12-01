# bim-phd

Матрица за оценка на СИМ готовността на проектантски организации. Това е приложение към докторско изследване (УАСГ) за методология за внедряване на СИМ в българската проектантска практика.

Страница: https://fellfrosch.github.io/bim-phd/

## Събиране на данни

Потребителят изпраща оценката си с бутона „Изпрати оценката“. Нищо не се изпраща автоматично.

- **Анонимни отговори** (таблица `assessments`): 10-те оценки, резултат, препоръчана стъпка, дата (без час) и незадължителен контекст (брой служители, профил, роля, местоположение). Без име, имейл или IP.
- **Заявки за консултация** (таблица `contacts`): име, имейл, фирма и копие на оценката. Записват се само при отметнато съгласие. Нямат връзка с таблицата `assessments`. Автоматично се изтриват след 12 месеца.

### Архитектура

| Част | Къде |
|---|---|
| Страница | `index.html` (GitHub Pages) |
| API | Cloudflare Worker `bim-phd-api`, код в `api/worker.js` |
| База | Cloudflare D1 `bim-phd-db`, юрисдикция EU, схема в `api/schema.sql` |

Endpoint: `https://bim-phd-api.petar-ppenchev.workers.dev/submit`. Приема заявки само от `https://fellfrosch.github.io`. Има ограничение от 10 заявки в минута на потребител и скрито поле капан за ботове.

### Изтегляне на данните

CSV файл, който се отваря директно в Excel:

```
https://bim-phd-api.petar-ppenchev.workers.dev/export?table=assessments&token=<EXPORT_TOKEN>
https://bim-phd-api.petar-ppenchev.workers.dev/export?table=contacts&token=<EXPORT_TOKEN>
```

`EXPORT_TOKEN` е тайна на Worker-а и не се пази в хранилището. Данните могат да се разглеждат и в Cloudflare → Storage & Databases → D1 → `bim-phd-db` → Console.

### При промяна на критериите или въпросите

- Смени `SUBMIT_CONFIG.version` в `index.html`, за да се различават старите от новите данни.
- Списъците с отговори за контекста трябва да съвпадат в `index.html` (`CONTEXT_FIELDS`) и `api/worker.js` (`CONTEXT_OPTIONS`). Иначе API-то връща грешка `bad_context`.
