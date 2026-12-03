// Конфигурация из окружения. Все URL без хвостового слэша.
function trim(u: string): string { return u.replace(/\/+$/, ""); }

/**
 * Необязательный публичный адрес: пусто или абсолютный http(s)-адрес.
 * С опечаткой сервер не стартует: иначе агенты получали бы ссылку, по которой их
 * не пустят, и поломка выглядела бы как отказ сети. Упавший контейнер видно в docker ps.
 */
function optionalUrl(value: string | undefined, name: string): string {
  const url = trim((value || "").trim());
  if (!url) return "";
  try {
    const { protocol, host } = new URL(url);
    if ((protocol === "https:" || protocol === "http:") && host) return url;
  } catch {
    // сообщение ниже — общее для обоих случаев
  }
  console.error(`[balance-mcp] FATAL: ${name}=${JSON.stringify(url)} — нужен абсолютный http(s)-адрес или пусто`);
  process.exit(1);
}

export const CFG = {
  port: parseInt(process.env.PORT || "8080", 10),

  // Внутренний (docker-сеть) базовый URL balance API — токен пользователя не уходит наружу.
  balanceApiBase: trim(process.env.BALANCE_API_BASE || "http://web/api/v1"),

  // Публичный issuer/endpoints OAuth (их видит браузер Claude).
  oauthPublic: trim(process.env.BALANCE_OAUTH_PUBLIC || "http://localhost:8080"),

  // Внутренний адрес balance для introspection (без TLS-hairpin).
  oauthInternal: trim(process.env.BALANCE_OAUTH_INTERNAL || "http://web"),

  // Канонический URL этого MCP-ресурса (audience). Должен совпадать с тем, что
  // вписывают в «Add custom connector», и с MCP_RESOURCE в balance.
  publicUrl: trim(process.env.PUBLIC_URL || "http://localhost:8088/mcp"),

  // Confidential-клиент самого MCP для аутентификации на /oauth/introspect.
  introspectClientId: process.env.MCP_INTROSPECTION_CLIENT_ID || "",
  introspectClientSecret: process.env.MCP_INTROSPECTION_CLIENT_SECRET || "",

  // Куда кэшировать само-зарегистрированного introspection-клиента (volume на проде).
  introspectStore: process.env.MCP_INTROSPECT_STORE || "/data/introspect-client.json",

  // Порог инлайна файла (base64) в ответе тулза.
  inlineMaxBytes: parseInt(process.env.MCP_INLINE_MAX_BYTES || String(5 * 1024 * 1024), 10),

  // Временные ссылки на файлы (`/mcp/file/<token>`), см. downloadStore.ts.
  // TTL — сколько живёт ссылка; linkMaxBytes — потолок одного файла;
  // linkStoreMaxBytes — общий потолок памяти под все живые ссылки.
  linkTtlMs: parseInt(process.env.MCP_LINK_TTL_MIN || "30", 10) * 60 * 1000,
  linkMaxBytes: parseInt(process.env.MCP_LINK_MAX_BYTES || String(64 * 1024 * 1024), 10),
  linkStoreMaxBytes: parseInt(process.env.MCP_LINK_STORE_MAX_BYTES || String(256 * 1024 * 1024), 10),

  // Текстовые файлы (txt/csv/json/xml) не крупнее этого отдаём ещё и текстом в
  // ответе тулза — модель читает содержимое без похода по ссылке.
  textInlineMaxBytes: parseInt(process.env.MCP_TEXT_INLINE_MAX_BYTES || String(32 * 1024), 10),

  // DaData (ЕГРЮЛ) — авто-резолв наименования/реквизитов контрагента по ИНН.
  // Пустой токен = резолвер выключен (find_or_create_customer требует name).
  dadataToken: process.env.DADATA_TOKEN || "",
  // Форма наименования из ЕГРЮЛ: "full" (полное с ОПФ) или "short". По умолчанию full.
  dadataNameForm: (process.env.DADATA_NAME_FORM || "full").toLowerCase() === "short" ? "short" : "full",

  // Приёмник загрузки файлов на другом домене (upload-relay/), который пересылает
  // PUT на balance как /upload/?t=<токен>. Значение — адрес вместе с ключом приёмника,
  // например https://cloudai.am/balance-upload/<ключ>; токен дописывается в конец.
  //
  // Если задан, create_customer_file_upload_url отдаёт приёмник ОСНОВНЫМ адресом, а
  // прямую ссылку на balance — запасной: в разрешённых доменах облачной среды Claude
  // у владельца только cloudai.am, balance.99p.ru туда не добавлен. Пусто — ссылка одна, прямая.
  uploadRelayBase: optionalUrl(process.env.BALANCE_UPLOAD_RELAY_BASE, "BALANCE_UPLOAD_RELAY_BASE"),
};
