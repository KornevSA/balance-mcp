import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { balanceCall } from "../balanceClient.js";
import { deliverFile } from "../fileTransfer.js";
import { fetchExternalFile, FETCH_MAX_BYTES } from "../safeFetch.js";
import { tokenOf, qs, ok, fail, publicBaseOf } from "./util.js";
import { CFG } from "../config.js";

// Синхронно с FilesController::ALLOWED_EXT (balance api/v1).
const ALLOWED_EXT = ["png","jpg","jpeg","gif","pdf","zip","rar","7z",
  "doc","docx","xls","xlsx","ppt","pptx","rtf","odt","ods","txt","csv"];

// Расширение по MIME — когда ни URL, ни Content-Disposition имени не дали.
const MIME_EXT: Record<string, string> = {
  "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif",
  "application/zip": "zip", "text/plain": "txt", "text/csv": "csv",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
};

export function registerClientFileTools(server: McpServer) {
  server.registerTool("list_customer_files", {
    title: "Файлы контрагента",
    description: "Список файлов (вложений) контрагента. Только метаданные; байты — через get_customer_file.",
    inputSchema: {
      customer_id: z.number().int().positive(),
      limit: z.number().optional(),
      offset: z.number().optional(),
    },
  }, async (a, extra) => {
    const { customer_id, ...q } = a;
    const env = await balanceCall(tokenOf(extra), "GET", `/customers/${customer_id}/files` + qs(q));
    if (!env.ok) return fail(env.error.message);
    return ok(`Файлов: ${env.data?.pagination?.total ?? env.data?.items?.length ?? 0}`, env.data);
  });

  server.registerTool("get_customer_file", {
    title: "Скачать файл контрагента",
    description:
      "Получить файл контрагента по file_id (из list_customer_files). Возвращает ВРЕМЕННУЮ ссылку " +
      "(30 минут), по которой файл открывается/скачивается в браузере — её можно отдать человеку " +
      "или скачать самому. Текстовые файлы дополнительно приходят содержимым.",
    inputSchema: { file_id: z.number().int().positive() },
  }, async (a, extra) => {
    return await deliverFile(tokenOf(extra), `/files/${a.file_id}/content`, `file_${a.file_id}`, extra);
  });

  server.registerTool("upload_customer_file", {
    title: "Сохранить файл контрагенту",
    description:
      "Сохранить в «Файлы контрагента» НЕБОЛЬШОЕ содержимое, которое СОСТАВИЛИ ВЫ САМИ (текст, CSV), — " +
      "передав его в base64 по customer_id. " +
      "Готовый файл у вас на диске (docx, pdf, xlsx, собранный скриптом) сюда не передавайте: его base64 " +
      "пришлось бы воспроизвести символ в символ — долго, а одна ошибка даёт битый файл. Для него — " +
      "create_customer_file_upload_url (загрузка curl -T мимо модели). " +
      "НЕ ГОДИТСЯ и для файла пользователя: вложение в чате и файл на его диске приходят вам как извлечённый " +
      "текст, а не как байты, — для него create_customer_upload_link; для файла по " +
      "http(s)-ссылке — upload_customer_file_from_url. " +
      "Допустимые типы: pdf, doc(x), xls(x), ppt(x), txt, csv, rtf, odt/ods, изображения, архивы. " +
      "Скачать потом — get_customer_file по возвращённому file_id.",
    inputSchema: {
      customer_id: z.number().int().positive(),
      filename: z.string().describe("Имя файла с расширением, напр. «акт-2026.pdf»"),
      content_base64: z.string().describe("Содержимое файла в base64"),
      document_name: z.string().optional().describe("Отображаемое имя в карточке (по умолчанию = filename)"),
      mime: z.string().optional(),
    },
  }, async (a, extra) => {
    const { customer_id, ...body } = a;
    const env = await balanceCall(tokenOf(extra), "POST", `/customers/${customer_id}/files`, body);
    if (!env.ok) {
      // Самая частая причина провала — попытка протащить готовый файл через
      // content_base64. Подсказываем рабочий путь прямо в ошибке.
      return fail(
        `${env.error.message}\n` +
        "Если это готовый файл у вас на диске — не гоните его через base64: create_customer_file_upload_url " +
        "и загрузка curl -T. Если это файл ПОЛЬЗОВАТЕЛЯ (вложение в чате, файл на его диске) — его байты " +
        "вам недоступны: create_customer_upload_link и ссылку человеку, либо " +
        "upload_customer_file_from_url, если файл лежит по публичной http(s)-ссылке."
      );
    }
    return ok(`Файл сохранён контрагенту #${customer_id}: #${env.data?.file_id} ${env.data?.name}`, env.data);
  });

  server.registerTool("upload_customer_file_from_url", {
    title: "Сохранить файл контрагенту по URL",
    description:
      "Скачать файл по ПУБЛИЧНОМУ http(s)-URL на стороне сервера и сохранить в «Файлы контрагента» — " +
      "содержимое НЕ передаётся через модель, поэтому размер не проблема (лимит 25 МБ). " +
      "Используйте вместо upload_customer_file, когда файл доступен по ссылке. Качает сервер balance, " +
      "поэтому сеть вашего окружения тут не нужна. " +
      "Внутренние/приватные адреса запрещены. Файл у вас на диске — create_customer_file_upload_url; " +
      "файл есть только у пользователя (вложение в чате, его диск) — create_customer_upload_link.",
    inputSchema: {
      customer_id: z.number().int().positive(),
      url: z.string().describe("Публичный http(s)-URL файла"),
      filename: z.string().optional()
        .describe("Имя файла с расширением; по умолчанию — из Content-Disposition или URL"),
      document_name: z.string().optional().describe("Отображаемое имя в карточке (по умолчанию = filename)"),
    },
  }, async (a, extra) => {
    let got;
    try {
      got = await fetchExternalFile(a.url);
    } catch (e: any) {
      return fail(`Не удалось скачать файл: ${e?.message || e}`);
    }

    // Имя: аргумент → Content-Disposition → последний сегмент URL → по MIME.
    let name = (a.filename || got.filename || "").trim();
    if (!name) {
      const seg = decodeURIComponent(new URL(got.finalUrl).pathname.split("/").pop() || "");
      if (seg && seg.includes(".")) name = seg;
    }
    if (!name) {
      const ext = MIME_EXT[got.contentType];
      if (ext) name = `файл.${ext}`;
    }
    const ext = name.split(".").pop()?.toLowerCase() || "";
    if (!name || !ALLOWED_EXT.includes(ext)) {
      return fail(
        `Не удалось определить допустимое имя файла (получилось «${name || "?"}», Content-Type ${got.contentType}). ` +
        `Передайте filename явно с одним из расширений: ${ALLOWED_EXT.join(", ")}.`
      );
    }

    const env = await balanceCall(tokenOf(extra), "POST", `/customers/${a.customer_id}/files`, {
      filename: name,
      content_base64: got.buffer.toString("base64"),
      document_name: a.document_name,
      mime: got.contentType,
    });
    if (!env.ok) return fail(env.error.message);
    const kb = Math.round(got.buffer.length / 1024);
    return ok(
      `Файл скачан (${kb} КБ) и сохранён контрагенту #${a.customer_id}: #${env.data?.file_id} ${env.data?.name}`,
      { ...env.data, source_url: got.finalUrl, size_bytes: got.buffer.length }
    );
  });

  server.registerTool("create_customer_file_upload_url", {
    title: "Загрузить свои файлы в карточку контрагента",
    description:
      "Ссылки, по которым вы загружаете в «Файлы контрагента» файлы, собранные САМИ (они у вас на " +
      "диске: docx, pdf, xlsx и т. п.), — МИМО аргументов вызова, печатать base64 не нужно. " +
      "Сохраняйте в Balance, когда об этом просил человек; если не просил — сначала спросите.\n\n" +
      "Как: 1) вызовите с именами файлов — на каждый вернётся одноразовая ссылка; " +
      "2) загрузите каждый файл командой curl -sS -T \"<путь к файлу>\" \"<ссылка>\" — curl напечатает " +
      "JSON с file_id, size_bytes и sha256, сверьте их с файлом (sha256sum); 3) дальше file_id можно " +
      "прикрепить к договору (attach_file_to_contract) или документу (attach_file_to_document). " +
      "Необязательный заголовок -H \"X-Content-SHA256: <sha256 файла>\" — balance сам сверит и при " +
      "несовпадении файл не сохранит (422).\n\n" +
      "Ссылка принимает один файл под заданным именем и действует час. До 10 файлов за вызов. " +
      "Допустимые типы: " + ALLOWED_EXT.join(", ") + "; до 100 МБ.\n\n" +
      "Если curl не соединяется (код 000, 403, обрыв TLS, отказ прокси), у вашего окружения нет сети " +
      "до этого домена. Если у файла есть «запасной адрес» — загрузите по нему (тот же приём, грузить по " +
      "одному из адресов, не по обоим). Не прошли оба — скажите человеку, что домен нужно добавить в " +
      "разрешённые для окружения, и не пытайтесь передать файл через base64. Файл, который есть только " +
      "у пользователя (вложение в чате, его диск), — create_customer_upload_link.",
    inputSchema: {
      customer_id: z.number().int().positive(),
      files: z.array(z.object({
        file_name: z.string().min(1).max(255)
          .describe("Имя файла с расширением, под которым он ляжет в карточку, напр. «Договор 68539 — ответы на правки.docx»"),
      })).min(1).max(10).describe("Файлы, которые нужно загрузить: по ссылке на каждый"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (a, extra) => {
    // Расширения проверяем до первой ссылки: иначе часть ссылок заведётся, а часть — нет.
    const bad = a.files
      .map((f) => f.file_name.trim())
      .filter((n) => !ALLOWED_EXT.includes(n.includes(".") ? n.split(".").pop()!.toLowerCase() : ""));
    if (bad.length) {
      return fail(`Недопустимое имя файла (нужно расширение из списка ${ALLOWED_EXT.join(", ")}): ` +
        bad.map((n) => `«${n}»`).join(", "));
    }

    const base = publicBaseOf(extra);
    if (!base) return fail("Не удалось определить публичный адрес balance для ссылки загрузки.");

    // Приёмник на другом домене (upload-relay/): тот же одноразовый токен и тот же ответ,
    // он пересылает PUT на balance. Если настроен — он основной адрес, прямая ссылка
    // запасная (почему — в config.ts). Токен — 48 hex, иначе приёмник его не примет.
    const relayOf = (path: string): string | undefined => {
      const token = new URL(path, "http://x").searchParams.get("t") || "";
      return CFG.uploadRelayBase && /^[0-9a-f]{48}$/.test(token) ? `${CFG.uploadRelayBase}/${token}` : undefined;
    };

    const uploads: any[] = [];
    let customerName = "";
    let expiresAt = "";
    for (const f of a.files) {
      const env = await balanceCall(tokenOf(extra), "POST", `/customers/${a.customer_id}/upload-links`, {
        file_name: f.file_name.trim(), ttl_hours: 1,
      });
      if (!env.ok) {
        const done = uploads.length
          ? ` Ссылки на ${uploads.map((u) => `«${u.file_name}»`).join(", ")} уже созданы и сами истекут через час.`
          : "";
        return fail(`Не удалось создать ссылку для «${f.file_name}»: ${env.error.message}.${done}`);
      }
      customerName = String(env.data?.customer_name ?? customerName);
      expiresAt = String(env.data?.expires_at ?? expiresAt);
      const path = String(env.data?.path || "");
      const direct = base + path;
      const relay = relayOf(path);
      uploads.push({
        file_name: env.data?.file_name ?? f.file_name.trim(),
        link_id: env.data?.link_id,
        url: relay ?? direct,
        ...(relay ? { fallback_url: direct } : {}),
      });
    }

    const hasFallback = uploads.some((u) => u.fallback_url);
    const lines = [
      `Ссылки на загрузку в «Файлы контрагента» «${customerName}» (#${a.customer_id}): действуют час ` +
        `(до ${expiresAt} по часам balance), каждая — на один файл.`,
      "",
    ];
    for (const u of uploads) {
      lines.push(`— «${u.file_name}»`);
      lines.push(`  curl -sS -T "<путь к файлу ${u.file_name}>" "${u.url}"`);
      if (u.fallback_url) {
        lines.push(`  запасной адрес: curl -sS -T "<путь к файлу ${u.file_name}>" "${u.fallback_url}"`);
      }
    }
    lines.push(
      "",
      "Ответ curl — JSON с file.file_id, size_bytes и sha256: сверьте с файлом. file_id — для " +
        "attach_file_to_contract / attach_file_to_document.",
      hasFallback
        ? "Грузите по первой ссылке. Запасной адрес — только если первая вернула код 000, 403 или ошибку " +
            "соединения. Не прошли оба — у окружения нет сети до этих доменов: скажите человеку, base64 не нужен."
        : "Если curl не соединяется (000, 403, отказ прокси) — у окружения нет сети до balance: скажите " +
            "человеку, что домен нужно разрешить; base64 не нужен.",
    );
    return ok(lines.join("\n"), { customer_id: a.customer_id, customer_name: customerName, expires_at: expiresAt, uploads });
  });

  server.registerTool("create_customer_upload_link", {
    title: "Ссылка загрузки файлов для человека",
    description:
      "Создать ВРЕМЕННУЮ ссылку, по которой человек загрузит файлы в «Файлы контрагента» " +
      "через браузер — байты идут напрямую в balance, минуя модель. Так принимают файл, который " +
      "есть только у пользователя (вложение в чате, файл на его диске): протащить содержимое через " +
      "content_base64 модель физически не может. Полученную ссылку отдайте пользователю. " +
      "Для файла, который вы собрали сами и он у вас на диске, — create_customer_file_upload_url (curl -T). " +
      "По умолчанию действует 72 часа, до 10 файлов.",
    inputSchema: {
      customer_id: z.number().int().positive(),
      ttl_hours: z.number().int().min(1).max(168).optional().describe("Срок жизни в часах, по умолч. 72"),
      max_files: z.number().int().min(1).max(50).optional().describe("Максимум файлов, по умолч. 10"),
    },
  }, async (a, extra) => {
    const { customer_id, ...body } = a;
    const env = await balanceCall(tokenOf(extra), "POST", `/customers/${customer_id}/upload-links`, body);
    if (!env.ok) return fail(env.error.message);
    const base = publicBaseOf(extra);
    const url = base ? base + String(env.data?.path || "") : String(env.data?.path || "");
    return ok(
      `Ссылка загрузки файлов для «${env.data?.customer_name}» (#${customer_id}), ` +
      `действует до ${env.data?.expires_at}, максимум ${env.data?.max_files} файлов — отдайте её пользователю:\n${url}`,
      { ...env.data, url }
    );
  });

  server.registerTool("rename_customer_file", {
    title: "Переименовать файл контрагента",
    description:
      "Изменить ОТОБРАЖАЕМОЕ имя файла контрагента (file_id из list_customer_files, " +
      "list_document_files или ответа upload_customer_file). Само содержимое и ссылка на " +
      "скачивание не меняются. " +
      "Имя общее: один файл может быть виден и в «Файлах контрагента», и сразу на нескольких " +
      "документах, к которым он прикреплён, — новое имя увидят везде. " +
      "Годится, чтобы дать осмысленное название отчёту или скану вместо имени из формы загрузки. " +
      "Длиннее 300 символов обрезается.",
    inputSchema: {
      file_id: z.number().int().positive(),
      name: z.string().min(1).describe("Новое отображаемое имя, напр. «Детализация к УПД за август 2026»"),
    },
  }, async (a, extra) => {
    const env = await balanceCall(tokenOf(extra), "PATCH", `/files/${a.file_id}`, { document_name: a.name });
    if (!env.ok) return fail(env.error.message);
    return ok(`Файл #${a.file_id} переименован: ${env.data?.document_name}`, env.data);
  });
}
