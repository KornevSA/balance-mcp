# upload-relay — приёмник загрузки файлов агента на другом домене

`create_customer_file_upload_url` выдаёт агенту ссылку на один файл, и агент грузит его
командой `curl -T` (PUT, тело — файл) прямо в balance: `https://balance.99p.ru/upload/?t=<токен>`.
Облачной среде Claude этот домен недоступен: в разрешённых доменах владелец держит только
`cloudai.am` (так же устроен приёмник чата, `chat/mcp/upload-relay`). Поэтому есть второй
вход на другом домене — `https://cloudai.am/balance-upload/<ключ>/<токен>`. Если он настроен,
в выдаче тулза он основной, а прямая ссылка — запасная. Он ничего не хранит: принимает PUT
и пересылает его на balance как `PUT /upload/?t=<токен>`.

Ставится на тот же сервер, что и приёмник чата: `zonevs-hel01` (45.151.6.53, Хельсинки),
Caddy сайта `cloudai.am`; снаружи 443 держит Xray и отдаёт всё постороннее в Caddy.

## Файлы

| Где | Что |
|---|---|
| `balance-upload.caddy` (здесь) | Шаблон блока Caddy. Вместо ключа — `__RELAY_KEY__` |
| `/etc/caddy/balance-upload.caddy` на сервере | Тот же блок с настоящим ключом, права `640 root:caddy` |
| `/etc/caddy/Caddyfile` на сервере | Одна строка `import balance-upload.caddy` внутри блока `https://cloudai.am` |
| `balance/.env` на проде, `BALANCE_UPLOAD_RELAY_BASE` | `https://cloudai.am/balance-upload/<ключ>` — отсюда balance-mcp берёт адрес приёмника |

## Что пропускает

Только `PUT /balance-upload/<ключ>/<токен>`, где токен — 48 символов `0-9a-f` (формат токена
ссылки balance). Всё остальное под `/balance-upload/` — пустой 404, до balance не доходит. На
balance уходит всегда один и тот же адрес приёма, собранный из токена; строка запроса,
`Cookie`, `Authorization` и заголовки с адресом клиента не передаются. Заголовок
`X-Content-SHA256` (контроль целостности) проходит. Тело — до 101 МБ (balance принимает 100).

Защита двойная:

- **токен** — одноразовая ссылка на один файл, живёт час, хранится в balance хэшем
  (`customer_upload_link`, миграции 081 и 212); её проверяет balance;
- **ключ** — общий секрет приёмника. Без него запрос на balance не уходит вовсе. Ключ виден
  агенту в выдаче тулза, так что это не пароль, а отсечка случайного трафика: сканеры,
  перебор `/balance-upload/*`.

Журнала запросов у Caddy нет. В журнале balance (`log`, событие 765 «Файл загружен в
карточку КА по ссылке») загрузка видна с номером ссылки; адрес клиента в журнале nginx —
адрес финского сервера.

Файл проходит через сервер в открытом виде (TLS заканчивается на Caddy), поэтому доверие к
приёмнику — это доверие к этому серверу.

## Установка и смена ключа

Команды текстом, выполнять на `zonevs-hel01`:

1. Положить шаблон в `/tmp/balance-upload.caddy.tpl`.
2. Сгенерировать ключ и подставить:
   `KEY=$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 28)`,
   `sed "s/__RELAY_KEY__/$KEY/" /tmp/balance-upload.caddy.tpl > /tmp/balance-upload.caddy`.
3. Установить: `sudo install -m 640 -o root -g caddy /tmp/balance-upload.caddy /etc/caddy/balance-upload.caddy`,
   в `/etc/caddy/Caddyfile` внутри блока `https://cloudai.am` рядом с `import chat-upload.caddy`
   добавить строку `import balance-upload.caddy`.
4. Проверить и перечитать: `sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`,
   затем `sudo systemctl reload caddy`.
5. На проде balance записать `BALANCE_UPLOAD_RELAY_BASE=https://cloudai.am/balance-upload/<ключ>`
   в `~/balance/.env` и пересоздать только MCP:
   `docker compose up -d --no-deps --build balance-mcp` (`restart` окружение не перечитывает,
   balance-web не трогать — его пересоздание глушит фоновые выгрузки).

Смена ключа — те же шаги. Уже выданные ссылки на приёмник после неё перестают работать,
прямые (`balance.99p.ru`) — нет.

## Проверка

- `curl -sS -X PUT --data x https://cloudai.am/balance-upload/<ключ>/<48 нулей>` → JSON 410 от
  balance «Ссылка не найдена или указана с ошибкой.»;
- тот же запрос без ключа или с чужим → пустой 404, в журнале balance запроса нет;
- настоящая ссылка из `create_customer_file_upload_url` → 201 с `file_id`, размером и sha256.

Чтобы агент мог грузить файлы, `cloudai.am` должен быть в разрешённых доменах Claude
(Settings → Capabilities → Domain allowlist → Additional allowed domains) — для приёмника чата
он там уже есть с 19.11.2026.
