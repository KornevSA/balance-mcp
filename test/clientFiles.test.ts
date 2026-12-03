// Тесты тулза create_customer_file_upload_url (свой файл агента → «Файлы контрагента» по curl -T):
// подменный balance (http-сервер) + перехват обработчиков тулзов, как в edo.test.ts.
// Приёмник задан (BALANCE_UPLOAD_RELAY_BASE) — он основной адрес, прямая ссылка запасная.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";

type Call = { method: string; path: string; body: any; auth: string };
type Out = { status?: number; json?: any };
type Reply = Out | ((c: Call) => Out);

let server: http.Server;
let calls: Call[] = [];
let routes: Record<string, Reply> = {};
const tools = new Map<string, { def: any; h: (a: any, extra: any) => Promise<any> }>();

const RELAY = "https://relay.example.test/balance-upload/KEY123";
const T1 = "a".repeat(48);
const T2 = "0123456789abcdef".repeat(3);
const extra = { authInfo: { token: "tkn-user" }, requestInfo: { headers: { host: "balance.test", "x-forwarded-proto": "https" } } };

const okEnv = (data: any, status = 201) => ({ status, json: { ok: true, data } });
const errEnv = (status: number, message: string) => ({ status, json: { ok: false, error: { code: "x", message } } });

async function callTool(name: string, args: any) {
  const t = tools.get(name);
  assert.ok(t, `нет тулза ${name}`);
  return t!.h(z.object(t!.def.inputSchema).parse(args), extra);
}
const textOf = (r: any) => String(r?.content?.[0]?.text ?? "");

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const c: Call = { method: req.method || "", path: (req.url || "").replace(/^\/api\/v1/, ""),
        body: raw ? JSON.parse(raw) : undefined, auth: String(req.headers.authorization || "") };
      calls.push(c);
      const r = routes[`${c.method} ${c.path}`];
      const out = typeof r === "function" ? r(c) : r;
      res.writeHead(out?.status ?? (out ? 200 : 404), { "Content-Type": "application/json" });
      res.end(JSON.stringify(out ? out.json : { ok: false, error: { code: "not_found", message: "нет маршрута: " + c.method + " " + c.path } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  process.env.BALANCE_API_BASE = `http://127.0.0.1:${port}/api/v1`;
  process.env.BALANCE_UPLOAD_RELAY_BASE = `${RELAY}/`; // хвостовой слэш срежет config.ts
  const fake: any = { registerTool: (name: string, def: any, h: any) => tools.set(name, { def, h }) };
  (await import("../src/tools/clientFiles.js")).registerClientFileTools(fake);
});
after(() => { server.close(); });
beforeEach(() => { calls = []; routes = {}; });

/** Ответ balance на POST /customers/68539/upload-links: токены по очереди. */
function linksReply(tokens: string[]) {
  let i = 0;
  return (c: Call) => {
    const t = tokens[i++];
    return okEnv({ link_id: 100 + i, customer_id: 68539, customer_name: "ООО Ромашка", path: `/upload/?t=${t}`,
      expires_at: "2026-12-03 18:00:00", max_files: 1, file_name: c.body?.file_name });
  };
}

test("по ссылке на каждый файл: имя и час жизни уходят в balance, приёмник — основной адрес", async () => {
  routes["POST /customers/68539/upload-links"] = linksReply([T1, T2]);
  const r = await callTool("create_customer_file_upload_url", {
    customer_id: 68539,
    files: [{ file_name: "Договор 68539 - ответы.docx" }, { file_name: "  Приложение.PDF " }],
  });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, "Bearer tkn-user");
  assert.deepEqual(calls[0].body, { file_name: "Договор 68539 - ответы.docx", ttl_hours: 1 });
  assert.deepEqual(calls[1].body, { file_name: "Приложение.PDF", ttl_hours: 1 }, "имя без пробелов по краям");

  const ups = r.structuredContent.uploads;
  assert.equal(ups.length, 2);
  assert.equal(ups[0].url, `${RELAY}/${T1}`);
  assert.equal(ups[0].fallback_url, `https://balance.test/upload/?t=${T1}`);
  assert.equal(ups[1].url, `${RELAY}/${T2}`);
  assert.equal(ups[0].file_name, "Договор 68539 - ответы.docx");

  const text = textOf(r);
  assert.match(text, /ООО Ромашка/);
  assert.ok(text.includes(`curl -sS -T "<путь к файлу Договор 68539 - ответы.docx>" "${RELAY}/${T1}"`), text);
  assert.ok(text.includes(`запасной адрес: curl -sS -T "<путь к файлу Приложение.PDF>" "https://balance.test/upload/?t=${T2}"`), text);
  assert.match(text, /attach_file_to_contract/);
});

test("недопустимое расширение — отказ до первой ссылки", async () => {
  routes["POST /customers/68539/upload-links"] = linksReply([T1, T2]);
  const r = await callTool("create_customer_file_upload_url", {
    customer_id: 68539, files: [{ file_name: "ok.docx" }, { file_name: "script.exe" }, { file_name: "безрасширения" }],
  });
  assert.equal(r.isError, true);
  assert.equal(calls.length, 0, "ни одной ссылки не заведено");
  assert.match(textOf(r), /«script\.exe», «безрасширения»/);
});

test("balance отказал на втором файле — ошибка называет уже созданные ссылки", async () => {
  let n = 0;
  routes["POST /customers/68539/upload-links"] = (c) =>
    ++n === 1 ? linksReply([T1])(c) : errEnv(403, "Контрагент вне вашей зоны видимости");
  const r = await callTool("create_customer_file_upload_url", {
    customer_id: 68539, files: [{ file_name: "a.pdf" }, { file_name: "b.pdf" }],
  });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /«b\.pdf»: Контрагент вне вашей зоны видимости/);
  assert.match(textOf(r), /«a\.pdf» уже созданы и сами истекут через час/);
});

test("токен не в формате balance — приёмник не подставляется, остаётся прямая ссылка", async () => {
  routes["POST /customers/68539/upload-links"] = linksReply(["not-a-hex-token"]);
  const r = await callTool("create_customer_file_upload_url", { customer_id: 68539, files: [{ file_name: "a.xlsx" }] });
  assert.equal(r.isError, undefined, textOf(r));
  const u = r.structuredContent.uploads[0];
  assert.equal(u.url, "https://balance.test/upload/?t=not-a-hex-token");
  assert.equal(u.fallback_url, undefined);
  assert.doesNotMatch(textOf(r), /запасной адрес/);
});
