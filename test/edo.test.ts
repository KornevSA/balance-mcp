// Тесты тулзов ЭДО (Диадок и Saby, чтение) и документов поставщиков в 1С (запись с подтверждением):
// подменный balance (http-сервер) + перехват обработчиков тулзов, как в onecWrite.test.ts.
// Запуск: npm test (tsc -p tsconfig.test.json && node --test build-test/test/).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";

type Call = { method: string; path: string; body: any; auth: string };
type Out = { status?: number; json?: any; raw?: Buffer; headers?: Record<string, string> };
type Reply = Out | ((c: Call) => Out);

let server: http.Server;
let calls: Call[] = [];
let routes: Record<string, Reply> = {};
let tools = new Map<string, { def: any; h: (a: any, extra: any) => Promise<any> }>();

const ORG_ID = 2;
const UID = "c626c989-afe1-11ec-8f54-00155d00030f";
const NOM = "0b5e8a3c-1111-11ef-8f54-00155d00030f";
const MSG = "1A2B3C4D-0000-4000-8000-00000000000A";
const ENT = "5E6F7A8B-0000-4000-8000-00000000000B";
const extra = { authInfo: { token: "tkn-user" }, requestInfo: { headers: { host: "balance.test", "x-forwarded-proto": "https" } } };

function okEnv(data: any, status = 200): { status: number; json: any } { return { status, json: { ok: true, data } }; }
function errEnv(status: number, code: string, message: string, more: any = {}) { return { status, json: { ok: false, error: { code, message, ...more } } }; }
/** Маршрут: точный путь с query или путь без query (тогда query проверяют по calls). */
function route(method: string, path: string, reply: Reply) { routes[`${method} ${path}`] = reply; }

async function callTool(name: string, args: any) {
  const t = tools.get(name);
  assert.ok(t, `нет тулза ${name}`);
  const parsed = z.object(t!.def.inputSchema).parse(args);
  return t!.h(parsed, extra);
}
const textOf = (r: any) => String(r?.content?.[0]?.text ?? "");
const tokenFrom = (r: any) => r?.structuredContent?.confirm_token as string | undefined;
const query = (c: Call) => new URL("http://x" + c.path).searchParams;
const last = () => calls[calls.length - 1];

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const c: Call = { method: req.method || "", path: (req.url || "").replace(/^\/api\/v1/, ""), body: raw ? JSON.parse(raw) : undefined,
        auth: String(req.headers.authorization || "") };
      calls.push(c);
      const r = routes[`${c.method} ${c.path}`] ?? routes[`${c.method} ${c.path.split("?")[0]}`];
      const out = typeof r === "function" ? r(c) : r;
      if (out?.raw) { res.writeHead(out.status ?? 200, out.headers ?? {}); res.end(out.raw); return; }
      res.writeHead(out?.status ?? (out ? 200 : 404), { "Content-Type": "application/json" });
      res.end(JSON.stringify(out ? out.json : { ok: false, error: { code: "not_found", message: "нет маршрута в тесте: " + c.method + " " + c.path } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  process.env.BALANCE_API_BASE = `http://127.0.0.1:${port}/api/v1`;
  const fake: any = { registerTool: (name: string, def: any, h: any) => tools.set(name, { def, h }) };
  (await import("../src/tools/edo.js")).registerEdoTools(fake);
  (await import("../src/tools/onecWrite.js")).registerOneCWriteTools(fake);
  (await import("../src/tools/onec.js")).registerOneCTools(fake);
});
after(() => { server.close(); });
beforeEach(() => { calls = []; routes = {}; });

// ---------------------------------------------------------------- ЭДО: чтение
const inItem = (status: string, n: string) => ({ message_id: MSG.toLowerCase(), entity_id: ENT.toLowerCase(), direction: "in", type: "UniversalTransferDocument",
  number: n, date: "2026-10-01", total: 12000, vat: 2000, counteragent: { inn: "7700000000", kpp: "770001001", name: "ООО Ромашка", box_id: "b1" },
  state: "signed", status_text: "Подписан", deleted: false, onec: { status, matches: [], counterparties: [] } });

test("list_diadoc_documents: входящие по умолчанию — onec_check=1, types через запятую", async () => {
  route("GET", "/edo/documents", okEnv({ org_id: ORG_ID, direction: "in", from: "2026-07-15", to: null, total_in_diadoc: 3,
    items: [inItem("absent", "1"), inItem("found", "2"), inItem("no_counterparty", "3")], box_id: "x", note: null }));
  const r = await callTool("list_diadoc_documents", { org_id: ORG_ID, types: ["UniversalTransferDocument", "ProformaInvoice"], counteragent_inn: "7700000000" });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].auth, "Bearer tkn-user");
  const q = query(calls[0]);
  assert.equal(q.get("org_id"), String(ORG_ID));
  assert.equal(q.get("direction"), "in");
  assert.equal(q.get("onec_check"), "1", "у входящих проверка в 1С по умолчанию");
  assert.equal(q.get("not_in_onec"), null);
  assert.equal(q.get("types"), "UniversalTransferDocument,ProformaInvoice");
  assert.equal(q.get("counteragent_inn"), "7700000000");
  assert.match(textOf(r), /нет в 1С: 1, уже в 1С: 1, поставщика нет в 1С: 1/);
});

test("list_diadoc_documents: исходящие без проверки 1С, onec_check=false, not_in_onec", async () => {
  route("GET", "/edo/documents", okEnv({ items: [{ direction: "out", balance_doc_id: 5 }, { direction: "out", balance_doc_id: null }], total_in_diadoc: 2 }));
  const out = await callTool("list_diadoc_documents", { org_id: ORG_ID, direction: "out", from: "2026-09-01", to: "2026-09-30", limit: 10 });
  let q = query(calls[0]);
  assert.equal(q.get("direction"), "out");
  assert.equal(q.get("onec_check"), null, "исходящие в 1С не ищутся");
  assert.equal(q.get("from"), "2026-09-01");
  assert.equal(q.get("limit"), "10");
  assert.match(textOf(out), /связаны с документами balance: 1/);

  await callTool("list_diadoc_documents", { org_id: ORG_ID, onec_check: false });
  assert.equal(query(calls[1]).get("onec_check"), null);

  await callTool("list_diadoc_documents", { org_id: ORG_ID, onec_check: false, not_in_onec: true });
  q = query(calls[2]);
  assert.equal(q.get("not_in_onec"), "1");
  assert.equal(q.get("onec_check"), "1", "not_in_onec включает проверку сам");

  calls = [];
  const bad = await callTool("list_diadoc_documents", { org_id: ORG_ID, direction: "out", not_in_onec: true });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 0);
});

test("get_diadoc_document: GUID в нижнем регистре, onec_check=0, строки и статус 1С в тексте", async () => {
  route("GET", `/edo/documents/${MSG.toLowerCase()}/${ENT.toLowerCase()}`, okEnv({ ...inItem("absent", "15"),
    seller: { inn: "7700000000", kpp: "770001001", name: "ООО Ромашка" }, buyer: { inn: "500100732259" },
    lines: [{ line: 1, name: "Услуги связи", quantity: 1, price: 12000, amount: 12000, vat_rate: "20%", vat_amount: 2000, is_service: true }],
    totals: { net: 10000, vat: 2000, total: 12000 }, parse_note: null, onec_kind: "purchase", upd_function: "СЧФДОП" }));
  const r = await callTool("get_diadoc_document", { org_id: ORG_ID, message_id: MSG, entity_id: ENT });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(query(calls[0]).get("org_id"), String(ORG_ID));
  assert.equal(query(calls[0]).get("onec_check"), null);
  assert.match(textOf(r), /Строк: 1; итого 12.000.00/);
  assert.match(textOf(r), /в 1С не найден/);
  assert.match(textOf(r), /поступление/);
  await callTool("get_diadoc_document", { org_id: ORG_ID, message_id: MSG, entity_id: ENT, onec_check: false });
  assert.equal(query(calls[1]).get("onec_check"), "0");
});

test("get_edo_status и ошибка Диадока с кодом", async () => {
  route("GET", "/edo/status", okEnv({ provider: "diadoc", configured: true, sync_enabled: true, sync_days: 21, last_run_at: "2026-10-13 10:00:00",
    last_error: null, boxes: [{ org_id: 1, organization: "ИП Корнев", box: "ИП", api_ok: true }, { org_id: 3, organization: "НотиСенд", api_ok: false, note: "нет подписки" }] }));
  const s = await callTool("get_edo_status", {});
  assert.match(textOf(s), /Диадок: подключён/);
  assert.match(textOf(s), /org 3 «НотиСенд»: нет доступа к API — нет подписки/);
  route("GET", "/edo/documents", errEnv(402, "diadoc_no_api_subscription", "У ящика нет доступа к API Диадока", { request_id: "mcp-e" }));
  const r = await callTool("list_diadoc_documents", { org_id: 3 });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /diadoc_no_api_subscription/);
  assert.match(textOf(r), /mcp-e/);
});

// ---------------------------------------------------------------- Saby: чтение
const SDOC = "4AC90234-2931-4697-B493-5E1A955EC100";
const SATT = "01A114CF-BDB1-7626-9290-BC4AE335A763";
const sabyItem = (status: string, n: string) => ({ provider: "saby", document_id: SDOC.toLowerCase(), attachment_id: SATT.toLowerCase(),
  external_id: `saby:${SDOC.toLowerCase()}:${SATT.toLowerCase()}`, direction: "in", doc_type: "ДокОтгрВх", type: "УпдСчфДоп", function: "СЧФДОП",
  number: n, date: "2026-09-30", total: 5718774, vat: 1029331, counteragent: { inn: "7805733652", kpp: "780701001", name: "БК, ООО" },
  state: "signed", status_text: "Выполнение завершено успешно", deleted: false,
  onec: { status, matches: status === "found" ? [{ id: UID, kind_name: "Поступление", number: "0000-000047", date: "2026-09-30", amount: 5718774,
    by: "incoming_number", incoming_number: "1639" }] : [], counterparties: [] } });

test("list_saby_documents: входящие для 1С — direction=in, проверка в 1С по умолчанию, строки с отметкой «в 1С»", async () => {
  route("GET", "/edo/documents", okEnv({ provider: "saby", org_id: 3, organization: "Нотисенд, ООО", from: "2026-08-01", to: null,
    items: [sabyItem("found", "1639"), { ...sabyItem("absent", "1700"), attachment_id: null }], has_more: false, note: null, complete: true }));
  const r = await callTool("list_saby_documents", { org_id: 3, direction: "in", from: "2026-08-01", counteragent_inn: "7805733652" });
  assert.equal(r.isError, undefined, textOf(r));
  const q = query(calls[0]);
  assert.equal(q.get("provider"), "saby");
  assert.equal(q.get("org_id"), "3");
  assert.equal(q.get("direction"), "in");
  assert.equal(q.get("onec_check"), "1");
  assert.equal(q.get("from"), "2026-08-01");
  assert.equal(q.get("counteragent_inn"), "7805733652");
  assert.match(textOf(r), /Saby org 3 «Нотисенд, ООО», входящие/);
  assert.match(textOf(r), /входящих нет в 1С: 1, уже в 1С: 1/);
  assert.match(textOf(r), /Вх\. УПД № 1639 от 2026-09-30 на 5.718.774.00 — БК, ООО ИНН 7805733652; Выполнение завершено успешно — уже есть в 1С: .*0000-000047.*входящий № 1639/);
  assert.match(textOf(r), /\(вложения ещё нет\)/);
  assert.match(textOf(r), new RegExp(`document_id ${SDOC.toLowerCase()}`));

  await callTool("list_saby_documents", { org_id: 3, not_in_onec: true, onec_check: false });
  assert.equal(query(calls[1]).get("not_in_onec"), "1");
  assert.equal(query(calls[1]).get("direction"), "in", "not_in_onec — только входящие");
  assert.equal(query(calls[1]).get("onec_check"), "1", "not_in_onec включает проверку сам");
  await callTool("list_saby_documents", { org_id: 3, direction: "in", onec_check: false });
  assert.equal(query(calls[2]).get("onec_check"), null);

  calls = [];
  const bad = await callTool("list_saby_documents", { org_id: 3, from: "2026-09-01", to: "2026-08-01" });
  assert.equal(bad.isError, true);
  const bad2 = await callTool("list_saby_documents", { org_id: 3, direction: "out", not_in_onec: true });
  assert.equal(bad2.isError, true);
  assert.equal(calls.length, 0);
});

const CDOC = "89E504D2-0AFD-4B49-A3E3-F8185A5A6C95";
const CATT = "36B4AB15-595E-432F-A4E2-075C2E4D20B5";
const contractItem = {
  provider: "saby", document_id: CDOC.toLowerCase(), attachment_id: CATT.toLowerCase(), direction: "out", doc_type: "ДоговорДок",
  doc_type_name: "Договор, доп. соглашение", group: "contract", type: "", title: "Лицензионный_договор_6_ИП_Струповец_Интер_01_11_2026.docx",
  doc_title: "Договор № 58 от 13.11.2026", attachment_names: ["Лицензионный_договор_6_ИП_Струповец_Интер_01_11_2026.docx"],
  number: "58", date: "2026-11-13", ref_number: "6", ref_date: "2026-11-01", total: null, vat: null,
  counteragent: { inn: "780268937816", kpp: "", name: "ИП Струповец Даниил Александрович" }, grounds: "", state: "signed",
  status_text: "Выполнение завершено успешно", deleted: false, balance_doc_id: null, match: "number",
  customers: [{ customer_id: 51730, name: "ИП Струповец Даниил Александрович", inn: "780268937816", kpp: "", same_kpp: false }],
};

test("list_saby_documents: все документы по умолчанию — без проверки 1С; номер, текст и типы уходят в balance; номер из файла в строке", async () => {
  route("GET", "/edo/documents", okEnv({ provider: "saby", org_id: 2, organization: "Интер, ООО", from: "2026-11-01", to: null,
    items: [contractItem], matched: 1, has_more: false, complete: true, note: null, request_id: "mcp-abc" }));
  const r = await callTool("list_saby_documents", { org_id: 2, number: "6", query: "лицензионный Струповец", doc_type: ["contract", "СчетИсх"], from: "2026-11-01" });
  assert.equal(r.isError, undefined, textOf(r));
  const q = query(calls[0]);
  assert.equal(q.get("direction"), "all");
  assert.equal(q.get("onec_check"), null, "все документы — 1С не проверяем");
  assert.equal(q.get("number"), "6");
  assert.equal(q.get("q"), "лицензионный Струповец");
  assert.equal(q.get("types"), "contract,СчетИсх");
  assert.match(textOf(r), /входящие и исходящие \(2026-11-01 — …\), тип: contract, СчетИсх, номер «6», текст «лицензионный Струповец»: 1\./);
  assert.match(textOf(r), /Исх\. Договор, доп\. соглашение № 58 от 2026-11-13 \(в файле № 6 от 2026-11-01\) — ИП Струповец Даниил Александрович ИНН 780268937816/);
  assert.match(textOf(r), /файл «Лицензионный_договор_6_ИП_Струповец_Интер_01_11_2026\.docx»/);
  assert.match(textOf(r), /клиент balance #51730/);
  assert.match(textOf(r), /request_id: mcp-abc/);

  route("GET", "/edo/documents", okEnv({ provider: "saby", org_id: 2, items: [], matched: 0, complete: false,
    note: "Saby: документы раньше 2026-11-10 типов КоррВх ещё не дочитаны — повторите запрос" }));
  const r2 = await callTool("list_saby_documents", { org_id: 2, direction: "out" });
  assert.equal(query(calls[1]).get("direction"), "out");
  assert.match(textOf(r2), /⚠ Saby: документы раньше 2026-11-10 типов КоррВх ещё не дочитаны/);
  assert.doesNotMatch(textOf(r2), /Ничего не нашлось/, "неполный список — не «ничего нет»");
});

test("get_saby_document: договор — вложения, документооборот, кандидаты, подсказки про файл; УПД — строки и source=saby", async () => {
  const doc = { ...contractItem, attachments: [{ id: CATT.toLowerCase(), type: "", title: contractItem.title, file_name: contractItem.title, ext: "docx",
      direction: "out", service: false, deleted: false, has_original: true, has_pdf: true,
      signatures: [{ side: "our", name: "Коломойцева Полина Андреевна" }, { side: "counteragent", name: "СТРУПОВЕЦ ДАНИИЛ АЛЕКСАНДРОВИЧ" }] }],
    service_attachments: 3, flow: { sent_at: "2026-11-13 13:56:46", delivered_at: "2026-11-13 13:57:03", received_at: null, signed_at: "2026-11-13 14:42:49",
      signed_by: [{ name: "СТРУПОВЕЦ ДАНИИЛ АЛЕКСАНДРОВИЧ", side: "counteragent" }], rejected_at: null, reject_reason: null, revoked_at: null,
      sender_signers: [{ name: "Коломойцева Полина Андреевна", side: "our", by_power_of_attorney: true }] },
    events: [], lines: null, totals: {}, onec_kind: null, parse_note: "не XML УПД", org_id: 2, request_id: "mcp-d1" };
  route("GET", `/edo/documents/${CDOC.toLowerCase()}`, okEnv(doc));
  const r = await callTool("get_saby_document", { org_id: 2, document_id: CDOC });
  assert.equal(r.isError, undefined, textOf(r));
  const t = textOf(r);
  assert.match(t, /^Исходящий Договор, доп\. соглашение № 58 от 2026-11-13 \(в файле № 6 от 2026-11-01\)/);
  assert.match(t, /отправлен 2026-11-13 13:56:46 \(подписал Коломойцева Полина Андреевна \(мы\), по доверенности\); доставлен 2026-11-13 13:57:03; подписан 2026-11-13 14:42:49 — СТРУПОВЕЦ ДАНИИЛ АЛЕКСАНДРОВИЧ/);
  assert.match(t, /Вложения \(1, служебных ещё 3\)/);
  assert.match(t, /\.docx, наше, есть печатная форма, подписи: Коломойцева Полина Андреевна, СТРУПОВЕЦ ДАНИИЛ АЛЕКСАНДРОВИЧ/);
  assert.match(t, new RegExp(`get_saby_file \\(org_id=2, document_id=${CDOC.toLowerCase()}, attachment_id=${CATT.toLowerCase()}`));
  assert.match(t, /save_saby_file/);
  assert.match(t, /клиент balance #51730/);
  assert.doesNotMatch(t, /create_onec_supplier_document/, "исходящий договор — не в 1С");

  const upd = { ...sabyItem("found", "1639"), grounds: "Договор № 10769/09/26 от 01.09.2026", title: "Счет-фактура и УПД № 1639",
    seller: { inn: "7805733652", kpp: "780701001", name: "ООО «БИЗНЕС-КОММУНИКАЦИИ»" }, totals: { net: 4689443, vat: 1029331, total: 5718774 },
    lines: [{ line: 1, name: "Услуги по передаче электронных сообщений", amount: 5708108.28, vat_rate: "22%", vat_amount: 1029331 },
            { line: 2, name: "Неисключительная лицензия на ПО", amount: 10665.72, vat_rate: "без НДС", vat_amount: 0 }], parse_note: null, onec_kind: "purchase",
    attachments: [], flow: {}, customers: [] };
  route("GET", `/edo/documents/${SDOC.toLowerCase()}/${SATT.toLowerCase()}`, okEnv(upd));
  route("GET", `/edo/documents/${SDOC.toLowerCase()}`, okEnv(upd));
  const u = await callTool("get_saby_document", { org_id: 3, document_id: SDOC, attachment_id: SATT });
  assert.equal(query(calls[1]).get("provider"), "saby");
  assert.equal(query(calls[1]).get("onec_check"), null);
  assert.match(textOf(u), /основание: Договор № 10769\/09\/26 от 01\.09\.2026/);
  assert.match(textOf(u), /Строк УПД: 2; итого 5.718.774.00, НДС 1.029.331.00/);
  assert.match(textOf(u), /1\. Услуги по передаче электронных сообщений — 5.708.108.28 \(22%, НДС 1.029.331.00\)/);
  assert.match(textOf(u), /уже есть в 1С/);
  assert.match(textOf(u), new RegExp(`source=saby, document_id=${SDOC.toLowerCase()}, attachment_id=${SATT.toLowerCase()}`));
  await callTool("get_saby_document", { org_id: 3, document_id: SDOC, onec_check: false });
  assert.equal(calls[2].path.split("?")[0], `/edo/documents/${SDOC.toLowerCase()}`);
  assert.equal(query(calls[2]).get("onec_check"), "0");
});

test("get_saby_file: путь файла, форма и временная ссылка; ошибка balance — его текстом", async () => {
  const bytes = Buffer.from("PK\u0003\u0004 docx");
  route("GET", `/edo/documents/${CDOC.toLowerCase()}/${CATT.toLowerCase()}/file`, {
    raw: bytes, headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                           "Content-Disposition": `attachment; filename="x.docx"; filename*=UTF-8''${encodeURIComponent("Лицензионный_договор_6.docx")}` } });
  const r = await callTool("get_saby_file", { org_id: 2, document_id: CDOC, attachment_id: CATT });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(query(calls[0]).get("provider"), "saby");
  assert.equal(query(calls[0]).get("org_id"), "2");
  assert.equal(query(calls[0]).get("form"), "original");
  assert.match(textOf(r), /Файл «Лицензионный_договор_6\.docx»/);
  assert.match(textOf(r), /https:\/\/balance\.test\/mcp\/file\//);
  assert.doesNotMatch(textOf(r), /Содержимое:/, "DOCX (…openxmlformats…) — ZIP, а не текст: байты в ответ не кладём");
  assert.equal(r.structuredContent?.content, undefined);

  route("GET", `/edo/documents/${CDOC.toLowerCase()}/${CATT.toLowerCase()}/file`, {
    raw: Buffer.from("<?xml version=\"1.0\"?><Файл/>"), headers: { "Content-Type": "application/xml", "Content-Disposition": 'attachment; filename="upd.xml"' } });
  const x = await callTool("get_saby_file", { org_id: 2, document_id: CDOC, attachment_id: CATT });
  assert.match(textOf(x), /Содержимое:\n<\?xml/, "сам XML — текст, кладём содержимым");

  route("GET", `/edo/documents/${CDOC.toLowerCase()}/file`, errEnv(404, "saby_no_file", "У вложения Saby не даёт печатную форму — возьмите form=original", { request_id: "mcp-f1" }));
  const e = await callTool("get_saby_file", { org_id: 2, document_id: CDOC, form: "pdf" });
  assert.equal(e.isError, true);
  assert.equal(query(last()).get("form"), "pdf");
  assert.match(textOf(e), /HTTP 404 — У вложения Saby не даёт печатную форму.*\[saby_no_file\], request_id mcp-f1/);
});

test("save_saby_file: тело POST, превью dry_run, сохранено к договору; несколько клиентов — кандидаты", async () => {
  const saved = (dry: boolean, dup = false) => okEnv({ provider: "saby", org_id: 2, dry_run: dry, saved: !dry, duplicate: dup, attached: !dry,
    document: { document_id: CDOC.toLowerCase(), title: "Договор № 58 от 13.11.2026", number: "58", date: "2026-11-13", ref_number: "6", ref_date: "2026-11-01", direction: "out" },
    attachment: { id: CATT.toLowerCase() }, form: "original", customer: { customer_id: 51730, name: "ИП Струповец Даниил Александрович", inn: "780268937816" },
    contract: { contract_id: 9500, number: "6", date: "2026-11-01" }, file_name: "Лицензионный_договор_6_ИП_Струповец_Интер_01_11_2026.docx", warnings: [],
    file: dry ? null : { file_id: 777, name: "Лицензионный_договор_6.docx", download_url: "/api/v1/files/777/content" }, request_id: "mcp-s1" }, dry || dup ? 200 : 201);
  route("POST", `/edo/documents/${CDOC.toLowerCase()}/save`, (c: Call) => saved(!!c.body?.dry_run));
  const p = await callTool("save_saby_file", { org_id: 2, document_id: CDOC, contract_id: 9500, dry_run: true });
  assert.equal(p.isError, undefined, textOf(p));
  assert.deepEqual(calls[0].body, { provider: "saby", org_id: 2, contract_id: 9500, dry_run: true });
  assert.match(textOf(p), /Будет сохранено: «Лицензионный_договор_6_ИП_Струповец_Интер_01_11_2026\.docx» из исходящего «Договор № 58 от 13\.11\.2026» \(в файле № 6 от 2026-11-01\) → клиент #51730 .*договор № 6 от 2026-11-01 \(#9500\)/);
  assert.match(textOf(p), /Ничего не записано/);
  const s = await callTool("save_saby_file", { org_id: 2, document_id: CDOC, contract_id: 9500, name: "Договор 6 подписанный.docx" });
  assert.deepEqual(calls[1].body, { provider: "saby", org_id: 2, contract_id: 9500, name: "Договор 6 подписанный.docx" });
  assert.match(textOf(s), /^Сохранено: .*file_id 777, прикреплён к договору/);
  assert.match(textOf(s), /get_customer_file \(file_id 777\)/);

  route("POST", `/edo/documents/${CDOC.toLowerCase()}/${CATT.toLowerCase()}/save`, errEnv(409, "saby_ambiguous_customer", "Клиентов balance с ИНН 7700000951 несколько — укажите customer_id",
    { candidates: [{ customer_id: 951, name: "ООО Поставщик", kpp: "770001001" }, { customer_id: 952, name: "ООО Поставщик (дубль)", kpp: "770101001" }] }));
  const e = await callTool("save_saby_file", { org_id: 2, document_id: CDOC, attachment_id: CATT, form: "pdf" });
  assert.equal(e.isError, true);
  assert.equal(calls[2].body.form, "pdf");
  assert.match(textOf(e), /Кандидаты: #951 ООО Поставщик КПП 770001001; #952 ООО Поставщик \(дубль\) КПП 770101001/);
});

test("get_edo_status: раздел Saby — синхронизация всех документов как у Диадока, организации с индексом", async () => {
  route("GET", "/edo/status", okEnv({ provider: "diadoc", configured: true, sync_enabled: false, boxes: [],
    providers: { saby: { provider: "saby", installed: true, configured: true, last_error: null, sync_enabled: true, sync_days: 30,
      last_run_at: "2026-11-17 01:00:00", last_stats: { docs: 340, new: 12, matched: 9, more: true },
      organizations: [{ org_id: 3, organization: "ООО \"НотиСенд\"", edo_ok: true, incoming_docs: 1, outgoing_docs: 5, index: { synced_from: "2026-10-18" } },
                      { org_id: 2, organization: "Интер", edo_ok: false, note: "нет ЭДО" }] } } }));
  const s = await callTool("get_edo_status", {});
  assert.match(textOf(s), /Saby: подключён; фоновая синхронизация всех документов: включена \(глубина 30 дн\.\), последний запуск 2026-11-17 01:00:00, прочитано документов 340 \(новых 12\), связано с balance 9, прочитано не всё/);
  assert.match(textOf(s), /org 3 «ООО "НотиСенд"»: документооборот есть, прочитано входящих 1, исходящих 5, полный список — с 2026-10-18/);
  assert.match(textOf(s), /org 2 «Интер»: нет документооборота — нет ЭДО/);
  route("GET", "/edo/status", okEnv({ provider: "diadoc", configured: false, boxes: [],
    providers: { saby: { provider: "saby", installed: true, configured: true, sync_enabled: false, sync_days: 21, organizations: [] } } }));
  const off = await callTool("get_edo_status", {});
  assert.match(textOf(off), /фоновая синхронизация выключена — list_saby_documents дочитывает Saby при запросе/);
});

test("list_onec_documents: вид supplier_invoice", async () => {
  route("GET", "/onec/1/documents", okEnv({ items: [], total: 0, period: {} }));
  const r = await callTool("list_onec_documents", { org_id: 1, from: "2026-10-01", kind: ["purchase", "supplier_invoice"] });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(query(calls[0]).get("kind"), "purchase,supplier_invoice");
});

// ---------------------------------------------------------------- документ поставщика
const cp = { id: UID, name: "ООО Ромашка", inn: "7700000000", kpp: "770001001", by: "inn_kpp", candidates: [], note: null };
const docPreview = { dry_run: true, org_id: ORG_ID, organization: "Интер", kind: "purchase", kind_name: "Поступление (акт, накладная, УПД)",
  source: { type: "diadoc", message_id: MSG.toLowerCase(), entity_id: ENT.toLowerCase(), diadoc_type: "UniversalTransferDocument", title: "УПД № 15", status_text: "Подписан", grounds: "" },
  external_id: `diadoc:${MSG.toLowerCase()}:${ENT.toLowerCase()}`, onec_id: "d0000000-0000-0000-0000-000000000001", counterparty: cp,
  date: "2026-10-01", incoming_number: "15", incoming_date: "2026-10-01", contract: null, totals: { sum: 12000, vat: 2000, source_total: 12000 },
  post: false, upd: true, payload: { items: [{ content: "Услуги связи", quantity: 1, price: 12000, vat_rate: "НДС20", nomenclature_id: NOM }] },
  checks: ["Договор не указан — 1С подставит основной договор контрагента"], warnings: [], result: "absent", will: "create", note: "Будет создан" };

test("документ поставщика из Диадока: превью dry_run → токен → запись без dry_run", async () => {
  route("POST", `/onec/${ORG_ID}/supplier-documents`, (c) => c.body?.dry_run ? okEnv(docPreview) : okEnv({
    ...docPreview, dry_run: false, result: "created", payload: undefined,
    document: { id: docPreview.onec_id, kind: "purchase", kind_name: "Поступление", number: "0000-000123", date: "2026-10-01", amount: 12000, posted: false },
    sent: {} }));
  const args = { org_id: ORG_ID, message_id: MSG, entity_id: ENT, nomenclature_id: NOM };
  const p = await callTool("create_onec_supplier_document", args);
  assert.equal(p.isError, undefined, textOf(p));
  const b0 = calls[0].body;
  assert.equal(b0.dry_run, true);
  assert.equal(b0.source, "diadoc", "источник выводится из message_id");
  assert.equal(b0.message_id, MSG.toLowerCase());
  assert.equal(b0.entity_id, ENT.toLowerCase());
  assert.equal(b0.nomenclature_id, NOM);
  assert.equal(b0.post, false, "post по умолчанию false");
  assert.equal(b0.allow_duplicate, false);
  assert.equal("lines" in b0, false, "строки Диадока не подменяются, если не переданы");
  assert.equal("seller" in b0, false);
  assert.equal("upd" in b0, false);
  assert.equal("vat_included" in b0, false, "vat_included не передан — balance оставит цены с НДС");
  assert.ok(tokenFrom(p));
  assert.match(textOf(p), /Поставщик в 1С: «ООО Ромашка»/);
  assert.match(textOf(p), /Договор не указан/);
  assert.match(textOf(p), /Ничего не записано/);

  // те же поля (source и post явно, регистр GUID другой) — токен подходит
  const r = await callTool("create_onec_supplier_document", { ...args, source: "diadoc", post: false, message_id: MSG.toLowerCase(), confirm: tokenFrom(p) });
  assert.equal(r.isError, undefined, textOf(r));
  const w = last();
  assert.equal(w.body.dry_run, undefined, "запись без dry_run");
  const { dry_run: _dry, ...b0rest } = b0;
  assert.deepEqual(w.body, b0rest, "запись — то же тело, что превью");
  assert.match(textOf(r), /создан в 1С org 2/);
  assert.match(textOf(r), /update_onec_document/);
});

test("документ поставщика: изменили поле после превью — токен не подходит, в balance не ходим", async () => {
  route("POST", `/onec/${ORG_ID}/supplier-documents`, okEnv(docPreview));
  const p = await callTool("create_onec_supplier_document", { org_id: ORG_ID, message_id: MSG, entity_id: ENT, nomenclature_id: NOM });
  calls = [];
  const r = await callTool("create_onec_supplier_document", { org_id: ORG_ID, message_id: MSG, entity_id: ENT, nomenclature_id: NOM, post: true, confirm: tokenFrom(p) });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /не совпал/);
  assert.equal(calls.length, 0);
});

test("документ поставщика: нет номенклатуры у поступления — ошибка без токена, с причиной и проверками", async () => {
  route("POST", `/onec/${ORG_ID}/supplier-documents`, okEnv({ ...docPreview, result: "blocked", will: "nothing",
    blocked: "У поступления каждой строке нужна номенклатура 1С: нет у строк 1", checks: ["Договор не указан — 1С подставит основной договор контрагента"] }));
  const r = await callTool("create_onec_supplier_document", { org_id: ORG_ID, message_id: MSG, entity_id: ENT });
  assert.equal(r.isError, true);
  assert.equal(tokenFrom(r), undefined);
  assert.match(textOf(r), /Создать нельзя: У поступления каждой строке нужна номенклатура/);
  assert.match(textOf(r), /Договор не указан/);
});

test("документ поставщика: уже создан или дубль по входящему номеру — подтверждать нечего", async () => {
  route("POST", `/onec/${ORG_ID}/supplier-documents`, okEnv({ ...docPreview, result: "exists", will: "nothing", payload: undefined, totals: undefined,
    incoming_number: undefined, post: undefined, checks: undefined,
    document: { id: docPreview.onec_id, kind_name: "Поступление", number: "123", date: "2026-10-01", amount: 12000, posted: true }, note: "Этот документ уже создан в 1С из balance" }));
  const r = await callTool("create_onec_supplier_document", { org_id: ORG_ID, message_id: MSG, entity_id: ENT, nomenclature_id: NOM });
  assert.equal(r.isError, undefined);
  assert.equal(tokenFrom(r), undefined);
  assert.match(textOf(r), /Уже создан в 1С: Поступление № 123/);
  assert.match(textOf(r), /Подтверждать нечего/);

  route("POST", `/onec/${ORG_ID}/supplier-documents`, okEnv({ ...docPreview, result: "duplicate", will: "nothing", payload: undefined,
    duplicates: [{ id: UID, kind_name: "Поступление", number: "77", date: "2026-10-02", amount: 12000, posted: true, incoming_number: "15", incoming_date: "2026-10-01" }],
    note: "В 1С уже есть документ поставщика с входящим номером 15 (1) — allow_duplicate: true" }));
  const d = await callTool("create_onec_supplier_document", { org_id: ORG_ID, message_id: MSG, entity_id: ENT, nomenclature_id: NOM });
  assert.equal(tokenFrom(d), undefined);
  assert.match(textOf(d), /входящий № 15 от 2026-10-01/);
  assert.match(textOf(d), /allow_duplicate/);
});

test("документ поставщика вручную: проверки до balance и тело запроса", async () => {
  const base = { org_id: ORG_ID, source: "manual", kind: "supplier_invoice", seller: { inn: "7700000000" }, number: " СЧ-7 ", date: "2026-10-05",
    lines: [{ content: "Хостинг", price: 1000, quantity: 3, vat_rate: "22" }, { content: "Домен", amount: 500, vat_rate: "none" }] };
  let r = await callTool("create_onec_supplier_document", { ...base, kind: undefined });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /нужен kind/);
  r = await callTool("create_onec_supplier_document", { ...base, lines: [{ content: "X", amount: 1, price: 1, vat_rate: "0" }] });
  assert.match(textOf(r), /что-то одно — amount/);
  r = await callTool("create_onec_supplier_document", { org_id: ORG_ID, message_id: MSG, entity_id: ENT, number: "1" });
  assert.match(textOf(r), /не передавайте seller, number, date/);
  r = await callTool("create_onec_supplier_document", { ...base, seller: undefined });
  assert.match(textOf(r), /seller\.inn/);
  assert.equal(calls.length, 0);

  route("POST", `/onec/${ORG_ID}/supplier-documents`, okEnv({ ...docPreview, kind: "supplier_invoice", kind_name: "Счёт от поставщика",
    source: { type: "manual", seller: { inn: "7700000000", kpp: "", name: "" } }, checks: ["Строки счёта будут без номенклатуры"] }));
  const p = await callTool("create_onec_supplier_document", base);
  assert.ok(tokenFrom(p), textOf(p));
  const b = calls[0].body;
  assert.equal(b.source, "manual");
  assert.deepEqual(b.seller, { inn: "7700000000" });
  assert.equal(b.number, "СЧ-7");
  assert.deepEqual(b.lines, [
    { line: 1, content: "Хостинг", quantity: 3, price: 1000, vat_rate: "22" },
    { line: 2, content: "Домен", quantity: 1, amount: 500, vat_rate: "none" },
  ]);
  assert.match(textOf(p), /Источник: данные пользователя \(продавец ИНН 7700000000\)/);

  // запись: balance нашёл дубль по входящему номеру — 409 с дублями
  route("POST", `/onec/${ORG_ID}/supplier-documents`, errEnv(409, "onec_duplicate", "В 1С уже есть документ поставщика с входящим номером СЧ-7",
    { duplicates: [{ id: UID, number: "88" }], request_id: "mcp-d" }));
  const w = await callTool("create_onec_supplier_document", { ...base, confirm: tokenFrom(p) });
  assert.equal(w.isError, true);
  assert.match(textOf(w), /onec_duplicate/);
  assert.match(textOf(w), /Уже в 1С:/);
  assert.match(textOf(w), /"number":"88"/);
});

test("документ поставщика из Saby: source выводится из document_id, тело, превью, токен", async () => {
  const sabyPreview = { ...docPreview, org_id: 3, organization: "НотиСенд",
    source: { type: "saby", document_id: SDOC.toLowerCase(), attachment_id: SATT.toLowerCase(), saby_type: "УпдСчфДоп", title: "УПД № 1639",
      status_text: "Выполнение завершено успешно", grounds: "Договор № 10769/09/26 от 01.09.2026" },
    external_id: `saby:${SDOC.toLowerCase()}:${SATT.toLowerCase()}`, contract: { id: NOM, name: "10769/09/26 от 01.09.2026" },
    checks: ["Договор — из основания документа (№ 10769/09/26 от 01.09.2026): «10769/09/26 от 01.09.2026»"] };
  route("POST", "/onec/3/supplier-documents", (c) => c.body?.dry_run ? okEnv(sabyPreview)
    : okEnv({ ...sabyPreview, dry_run: false, result: "created", payload: undefined, document: { id: UID, kind_name: "Поступление", number: "0000-000050" } }));
  const args = { org_id: 3, document_id: SDOC, attachment_id: SATT, nomenclature_id: NOM };
  const p = await callTool("create_onec_supplier_document", args);
  assert.equal(p.isError, undefined, textOf(p));
  const b0 = calls[0].body;
  assert.equal(b0.source, "saby", "источник выводится из document_id");
  assert.equal(b0.document_id, SDOC.toLowerCase());
  assert.equal(b0.attachment_id, SATT.toLowerCase());
  assert.equal("message_id" in b0, false);
  assert.match(textOf(p), /Источник: Saby — «УПД № 1639» \(УпдСчфДоп\), Выполнение завершено успешно; основание: Договор № 10769\/09\/26/);
  assert.match(textOf(p), /Договор: «10769\/09\/26 от 01\.09\.2026»/);
  assert.match(textOf(p), /из основания документа/);
  const r = await callTool("create_onec_supplier_document", { ...args, source: "saby", document_id: SDOC.toLowerCase(), confirm: tokenFrom(p) });
  assert.equal(r.isError, undefined, textOf(r));
  const { dry_run: _d, ...rest } = b0;
  assert.deepEqual(last().body, rest);

  calls = [];
  let bad = await callTool("create_onec_supplier_document", { org_id: 3, source: "saby", attachment_id: SATT });
  assert.match(textOf(bad), /нужен document_id/);
  bad = await callTool("create_onec_supplier_document", { org_id: 3, document_id: SDOC, number: "1639" });
  assert.match(textOf(bad), /из документа Saby — не передавайте seller, number, date/);
  bad = await callTool("create_onec_supplier_document", { org_id: 3, message_id: MSG, entity_id: ENT, document_id: SDOC });
  assert.match(textOf(bad), /document_id и attachment_id — только для source=saby/);
  bad = await callTool("create_onec_supplier_document", { org_id: 3, source: "saby", document_id: SDOC, message_id: MSG });
  assert.match(textOf(bad), /message_id и entity_id — только для source=diadoc/);
  assert.equal(calls.length, 0);
});

test("документ поставщика вручную: НДС сверху — vat_included=false в теле, итог в превью, токен привязан к флагу", async () => {
  const base = { org_id: ORG_ID, source: "manual", kind: "purchase", onec_counterparty_id: UID, onec_contract_id: UID, number: "2026/07-04",
    date: "2026-07-04", nomenclature_id: NOM, vat_included: false,
    lines: [{ content: "Услуги удаленного доступа к Платформе CloudAI.am", amount: 666000, vat_rate: "22", vat_amount: 146520 }] };
  route("POST", `/onec/${ORG_ID}/supplier-documents`, okEnv({ ...docPreview, source: { type: "manual", seller: { inn: "", kpp: "", name: "" } },
    totals: { sum: 666000, vat: 146520, total: 812520, source_total: null }, vat_included: false,
    payload: { items: [{ content: "Услуги", quantity: 1, price: 666000, vat_rate: "НДС22", vat_amount: 146520, nomenclature_id: NOM }], vat_included: false },
    checks: ["НДС сверху (vat_included=false): цены строк без НДС, 1С добавит НДС к сумме"] }));
  const p = await callTool("create_onec_supplier_document", base);
  assert.equal(p.isError, undefined, textOf(p));
  const b = calls[0].body;
  assert.equal(b.vat_included, false);
  assert.deepEqual(b.lines, [{ line: 1, content: "Услуги удаленного доступа к Платформе CloudAI.am", quantity: 1, amount: 666000, vat_rate: "22", vat_amount: 146520 }]);
  assert.match(textOf(p), /сумма 666.000.00, НДС 146.520.00, всего 812.520.00 — НДС сверху/);
  assert.match(textOf(p), /НДС сверху \(vat_included=false\)/);

  // без флага — другой документ: токен не подходит, в balance не ходим
  calls = [];
  const { vat_included: _v, ...noFlag } = base;
  const bad = await callTool("create_onec_supplier_document", { ...noFlag, confirm: tokenFrom(p) });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 0);

  // ошибка строки говорит о сумме без НДС
  const both = await callTool("create_onec_supplier_document", { ...base, lines: [{ content: "X", amount: 1, price: 1, vat_rate: "22" }] });
  assert.match(textOf(both), /amount \(сумма строки без НДС\)/);
});

// ---------------------------------------------------------------- поставщик и номенклатура
test("поставщик: заводится по ЕГРЮЛ с договором — превью, подтверждение", async () => {
  route("POST", `/onec/${ORG_ID}/suppliers`, (c) => c.body?.dry_run
    ? okEnv({ dry_run: true, org_id: ORG_ID, inn: "7700000000", kpp: null, warnings: [], result: "absent", will: "create",
        counterparty: { result: "absent", will: "create", payload: { external_id: "balance:supplier:7700000000", inn: "7700000000", fill_from_registry: true } },
        contract: { result: "absent", will: "create", note: "Будет заведён договор «С поставщиком» № П-1 от 2026-01-10" } })
    : okEnv({ dry_run: false, result: "done", org_id: ORG_ID, inn: "7700000000", warnings: [],
        counterparty: { id: UID, name: "ООО Ромашка", result: "created" }, contract: { id: NOM, name: "П-1 от 10.01.2026", result: "created" } }));
  const args = { org_id: ORG_ID, inn: "7700000000", contract: { number: "П-1", date: "2026-01-10" } };
  const p = await callTool("create_onec_supplier", args);
  assert.equal(calls[0].body.dry_run, true);
  assert.deepEqual(calls[0].body.contract, { number: "П-1", date: "2026-01-10" });
  assert.equal("kpp" in calls[0].body, false);
  assert.match(textOf(p), /будет заведён по ЕГРЮЛ\/ЕГРИП \(ключ balance:supplier:7700000000\)/);
  assert.match(textOf(p), /договор «С поставщиком» № П-1/);
  assert.ok(tokenFrom(p));
  const r = await callTool("create_onec_supplier", { ...args, confirm: tokenFrom(p) });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(last().body.dry_run, undefined);
  assert.match(textOf(r), /Поставщик «ООО Ромашка» .* заведён в 1С org 2; договор «П-1 от 10\.01\.2026» .* заведён/);
  // другой КПП — другой набор полей
  const bad = await callTool("create_onec_supplier", { ...args, kpp: "770001001", confirm: tokenFrom(p) });
  assert.equal(bad.isError, true);
});

test("поставщик: несколько с ИНН — ошибка с кандидатами; уже есть — подтверждать нечего", async () => {
  route("POST", `/onec/${ORG_ID}/suppliers`, okEnv({ result: "ambiguous", will: "nothing", note: "В 1С 2 контрагента с ИНН 7700000000 — однозначно не выбрать",
    candidates: [{ id: UID, kpp: "770001001" }, { id: NOM, kpp: "770101001" }] }));
  const a = await callTool("create_onec_supplier", { org_id: ORG_ID, inn: "7700000000" });
  assert.equal(a.isError, true);
  assert.match(textOf(a), /однозначно не выбрать/);
  assert.match(textOf(a), /770101001/);
  route("POST", `/onec/${ORG_ID}/suppliers`, okEnv({ org_id: ORG_ID, inn: "7700000000", result: "exists", will: "nothing", warnings: [],
    counterparty: { id: UID, name: "ООО Ромашка", kpp: "770001001", result: "exists" } }));
  const e = await callTool("create_onec_supplier", { org_id: ORG_ID, inn: "7700000000" });
  assert.equal(tokenFrom(e), undefined);
  assert.match(textOf(e), /Уже есть: «ООО Ромашка»/);
});

test("номенклатура: превью с токеном → запись; несколько видов без kind — без токена; уже есть — подтверждать нечего", async () => {
  route("POST", `/onec/${ORG_ID}/nomenclature`, (c) => c.body?.dry_run
    ? okEnv({ dry_run: true, org_id: ORG_ID, name: "Хостинг", result: "absent", will: "create", kinds: ["Услуги"],
        payload: { external_id: "balance:nom:abc", name: "Хостинг", is_service: true } })
    : okEnv({ result: "created", nomenclature: { id: NOM, name: "Хостинг" } }));
  const p = await callTool("create_onec_nomenclature", { org_id: ORG_ID, name: " Хостинг " });
  assert.equal(calls[0].body.name, "Хостинг");
  assert.equal(calls[0].body.is_service, true, "по умолчанию услуга");
  assert.match(textOf(p), /единственный подходящий/);
  const r = await callTool("create_onec_nomenclature", { org_id: ORG_ID, name: "Хостинг", is_service: true, confirm: tokenFrom(p) });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(last().body.dry_run, undefined);
  assert.match(textOf(r), new RegExp(`заведена в 1С org 2: id ${NOM}`));

  route("POST", `/onec/${ORG_ID}/nomenclature`, okEnv({ dry_run: true, result: "absent", will: "create", kinds: ["Услуги", "Услуги связи"],
    payload: { name: "Связь", is_service: true }, note: "Подходящих видов номенклатуры несколько — передайте kind" }));
  const k = await callTool("create_onec_nomenclature", { org_id: ORG_ID, name: "Связь" });
  assert.equal(k.isError, true);
  assert.equal(tokenFrom(k), undefined);
  assert.match(textOf(k), /«Услуги», «Услуги связи»/);

  route("POST", `/onec/${ORG_ID}/nomenclature`, okEnv({ result: "exists", will: "nothing", nomenclature: [{ id: NOM, name: "Связь" }] }));
  const e = await callTool("create_onec_nomenclature", { org_id: ORG_ID, name: "Связь" });
  assert.equal(tokenFrom(e), undefined);
  assert.match(textOf(e), new RegExp(`уже есть .*id ${NOM}`));
});

// ---------------------------------------------------------------- правка документа поставщика
test("правка документа: PUT с dry_run и только переданными полями → PUT без dry_run", async () => {
  const doc = { id: UID, kind: "purchase", kind_name: "Поступление", number: "123", date: "2026-10-01", amount: 12000, posted: true };
  route("PUT", `/onec/${ORG_ID}/documents/${UID}`, (c) => c.body?.dry_run
    ? okEnv({ dry_run: true, org_id: ORG_ID, document: doc, items_before: [{}, {}], accounts_before: null, changes: {}, note: "Документ проведён — после правки будет перепроведён" })
    : okEnv({ dry_run: false, result: "updated", org_id: ORG_ID, before: doc, document: { ...doc, amount: 3000 }, summary: { ...doc, amount: 3000 } }));
  const args = { org_id: ORG_ID, onec_id: UID.toUpperCase(), comment: "по письму",
    items: [{ content: "Хостинг", price: 1000, quantity: 3, vat_rate: "НДС22", nomenclature_id: NOM, accounts: { expense: "26", expense_analytics: ["Хостинг"] } }],
    item_accounts: [{ line: 1, accounts: { vat: "19.04" } }] };
  const p = await callTool("update_onec_document", args);
  assert.equal(p.isError, undefined, textOf(p));
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].path, `/onec/${ORG_ID}/documents/${UID}`);
  assert.deepEqual(calls[0].body, {
    comment: "по письму", dry_run: true,
    items: [{ nomenclature_id: NOM, content: "Хостинг", quantity: 3, price: 1000, vat_rate: "НДС22", accounts: { expense: "26", expense_analytics: ["Хостинг"] } }],
    item_accounts: [{ line: 1, accounts: { vat: "19.04" } }],
  });
  assert.match(textOf(p), /Строки заменяются целиком: было 2, станет 1 на 3.000.00/);
  assert.match(textOf(p), /будет перепроведён/);
  assert.ok(tokenFrom(p));
  const r = await callTool("update_onec_document", { ...args, confirm: tokenFrom(p) });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(last().method, "PUT");
  assert.equal(last().body.dry_run, undefined);
  assert.match(textOf(r), /Изменён в 1С org 2: Поступление № 123 от 2026-10-01 на 3.000.00/);
  // другой комментарий — токен не подходит
  const bad = await callTool("update_onec_document", { ...args, comment: "иначе", confirm: tokenFrom(p) });
  assert.equal(bad.isError, true);
});

test("правка документа: vat_included уходит в PUT и виден в превью", async () => {
  route("PUT", `/onec/${ORG_ID}/documents/${UID}`, okEnv({ dry_run: true, org_id: ORG_ID,
    document: { id: UID, kind_name: "Поступление", number: "7", date: "2026-07-04", amount: 666000, posted: false }, items_before: [{}], changes: {},
    note: "Документ не проведён — останется непроведённым. «Сумма включает НДС» → нет (НДС сверху): если флаг поменяется, 1С пересчитает НДС строк по текущим ценам" }));
  const p = await callTool("update_onec_document", { org_id: ORG_ID, onec_id: UID, vat_included: false });
  assert.equal(p.isError, undefined, textOf(p));
  assert.deepEqual(calls[0].body, { vat_included: false, dry_run: true });
  assert.match(textOf(p), /Сумма включает НДС: нет — НДС сверху/);
  assert.match(textOf(p), /пересчитает НДС строк/);
  assert.ok(tokenFrom(p));
});

test("правка документа: числовая ставка уходит в balance как есть (нормализует balance)", async () => {
  route("PUT", `/onec/${ORG_ID}/documents/${UID}`, okEnv({ dry_run: true, document: { title: "«Поступление» № 1 от 2026-10-01" }, changes: {} }));
  await callTool("update_onec_document", { org_id: ORG_ID, onec_id: UID, items: [{ price: 10, vat_rate: "22" }] });
  assert.equal(last().method, "PUT");
  assert.equal(last().body.items[0].vat_rate, "22");
});

test("правка документа: нужно хотя бы одно поле; чужой документ — 403", async () => {
  let r = await callTool("update_onec_document", { org_id: ORG_ID, onec_id: UID });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /Нечего менять/);
  r = await callTool("update_onec_document", { org_id: ORG_ID, onec_id: UID, accounts: {} });
  assert.equal(r.isError, true);
  assert.equal(calls.length, 0);

  route("PUT", `/onec/${ORG_ID}/documents/${UID}`, errEnv(403, "onec_not_balance_document", "Через MCP правятся только поступления и счета от поставщика, созданные из MCP"));
  r = await callTool("update_onec_document", { org_id: ORG_ID, onec_id: UID, post: true });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /onec_not_balance_document/);
  assert.equal(calls[0].body.post, true);
});

// ---------------------------------------------------------------- ЭДО: черновики (11.11.2026)
const draftPreview = (over: any = {}) => ({ provider: "saby", provider_name: "СБИС", kind: "upd", kind_name: "УПД", org_id: ORG_ID, organization: "ООО \"Интер\"",
  doc_id: 9002, onec_id: UID, customer_id: 900, number: "957", date: "2026-10-31", total: 12200, vat: 2200, function: "СЧФДОП",
  counteragent: { inn: "7700000001", kpp: "770001001", name: "ООО Клиент", participant_id: "2BEca1" },
  upd: { function: "СЧФДОП", number_from: "счёт-фактура ИН00-0000957", basis: "Договор № 5531 от 01.03.2025", items: [{ line: 1 }] },
  file: { name: "ON_NSCHFDOPPR_x.xml", size: 4096, from: "1С → XML 5.03 balance" }, warnings: ["1С может отправить этот УПД и через Диадок"],
  blockers: [], existing: [], where: "Saby → «Документы» → исходящие", created: false, can_create: true, ...over });

test("create_edo_draft: по умолчанию СБИС — превью, токен, черновик с теми же полями", async () => {
  route("POST", "/edo/drafts", (c) => c.body.dry_run
    ? okEnv(draftPreview())
    : okEnv(draftPreview({ created: true, draft: { id: 17, state: "draft", link: "https://online.sbis.ru/opendoc.html?guid=1" } })));
  const p = await callTool("create_edo_draft", { doc_id: 9002 });
  assert.equal(p.isError, undefined, textOf(p));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { provider: "saby", doc_id: 9002, dry_run: true, source: "MCP" });
  const tok = tokenFrom(p);
  assert.ok(tok, "в превью есть токен");
  assert.match(textOf(p), /СБИС \(Saby\): УПД № 957 от 2026-10-31/);
  assert.match(textOf(p), /номер — счёт-фактура ИН00-0000957/);
  assert.match(textOf(p), /⚠ 1С может отправить/);
  const r = await callTool("create_edo_draft", { doc_id: 9002, confirm: tok });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, { provider: "saby", doc_id: 9002, dry_run: false, source: "MCP" });
  assert.match(textOf(r), /Черновик #17 положен/);
  assert.match(textOf(r), /https:\/\/online\.sbis\.ru/);
});

test("create_edo_draft: токен от СБИС не подходит к Диадоку — balance не зовётся", async () => {
  route("POST", "/edo/drafts", okEnv(draftPreview()));
  const p = await callTool("create_edo_draft", { doc_id: 9002 });
  calls = [];
  const r = await callTool("create_edo_draft", { doc_id: 9002, provider: "diadoc", confirm: tokenFrom(p) });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /Токен подтверждения/);
  assert.equal(calls.length, 0);
});

test("create_edo_draft: блокеры — ошибка без токена; Диадок и источник 1С уходят в тело", async () => {
  route("POST", "/edo/drafts", okEnv(draftPreview({ provider: "diadoc", can_create: false,
    blockers: ["Клиент в Диадоке не наш контрагент (приглашение отправлено, ответа нет) — черновик не кладём"] })));
  const r = await callTool("create_edo_draft", { provider: "diadoc", org_id: ORG_ID, onec_id: UID.toUpperCase() });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /не наш контрагент/);
  assert.equal(tokenFrom(r), undefined);
  assert.deepEqual(calls[0].body, { provider: "diadoc", org_id: ORG_ID, onec_id: UID, dry_run: true, source: "MCP" });
});

test("create_edo_draft: doc_id вместе с onec_id или без источника — отказ без вызова balance", async () => {
  const a = await callTool("create_edo_draft", { doc_id: 1, org_id: ORG_ID, onec_id: UID });
  const b = await callTool("create_edo_draft", { provider: "saby" });
  assert.equal(a.isError, true);
  assert.equal(b.isError, true);
  assert.equal(calls.length, 0);
});

test("create_edo_draft: договор balance — kind, contract_id и реквизиты уходят в тело, токен привязан к ним", async () => {
  const preview = draftPreview({ kind: "contract", kind_name: "Договор", doc_id: null, onec_id: null, file_id: 9101, contract_id: 9101,
    number: "5531/26", date: "2026-03-01", total: 120000, vat: null, function: null, upd: null, need_signature: true,
    contract: { contract_id: 9101, number: "5531/26", date: "2026-03-01" },
    file: { name: "Договор 5531-26.docx", size: 20480, from: "файл balance #9101 (договор 9101)" }, warnings: [] });
  route("POST", "/edo/drafts", (c) => c.body.dry_run ? okEnv(preview)
    : okEnv({ ...preview, created: true, draft: { id: 21, state: "draft", link: "https://online.sbis.ru/opendoc.html?guid=2" } }));
  const p = await callTool("create_edo_draft", { contract_id: 9101, total: 120000 });
  assert.equal(p.isError, undefined, textOf(p));
  assert.deepEqual(calls[0].body, { provider: "saby", contract_id: 9101, total: 120000, dry_run: true, source: "MCP" });
  assert.match(textOf(p), /Договор № 5531\/26 от 2026-03-01/);
  assert.match(textOf(p), /Договор 5531-26\.docx/);
  const tok = tokenFrom(p);
  const other = await callTool("create_edo_draft", { contract_id: 9101, total: 99, confirm: tok });
  assert.equal(other.isError, true, "другая сумма — токен не подходит");
  assert.equal(calls.length, 1);
  const r = await callTool("create_edo_draft", { contract_id: 9101, total: 120000, confirm: tok });
  assert.equal(r.isError, undefined, textOf(r));
  assert.deepEqual(calls[1].body, { provider: "saby", contract_id: 9101, total: 120000, dry_run: false, source: "MCP" });
  assert.match(textOf(r), /Черновик #21 положен/);
});

test("create_edo_draft: произвольный документ в Диадок — need_signature и org_id в теле", async () => {
  route("POST", "/edo/drafts", okEnv(draftPreview({ provider: "diadoc", kind: "document", kind_name: "Документ", doc_id: null, onec_id: null,
    file_id: 9108, number: "", date: "2026-11-13", total: null, vat: null, function: null, upd: null, need_signature: true, warnings: [],
    file: { name: "Акт приёма-передачи.pdf", size: 1024, from: "файл balance #9108 (клиента)" } })));
  const p = await callTool("create_edo_draft", { provider: "diadoc", kind: "document", file_id: 9108, org_id: ORG_ID, need_signature: true });
  assert.equal(p.isError, undefined, textOf(p));
  assert.deepEqual(calls[0].body, { provider: "diadoc", kind: "document", file_id: 9108, org_id: ORG_ID, need_signature: true, dry_run: true, source: "MCP" });
  assert.match(textOf(p), /Документ № — от 2026-11-13/);
  assert.match(textOf(p), /Подпись получателя: запрошена/);
});

test("create_edo_draft: файл без kind, реквизиты без файла, файл вместе с doc_id — отказ без вызова balance", async () => {
  const a = await callTool("create_edo_draft", { file_id: 9105 });
  const b = await callTool("create_edo_draft", { doc_id: 9001, number: "1" });
  const c = await callTool("create_edo_draft", { doc_id: 9001, file_id: 9105, kind: "letter" });
  assert.equal(a.isError, true);
  assert.match(textOf(a), /укажите kind/);
  assert.equal(b.isError, true);
  assert.equal(c.isError, true);
  assert.equal(calls.length, 0);
});

test("delete_edo_draft: превью DELETE ?dry_run=1, затем DELETE с токеном", async () => {
  const dr = { id: 17, provider: "saby", kind_name: "УПД", number: "957", date: "2026-10-31", counteragent: { name: "ООО Клиент", inn: "7700000001" }, state: "draft" };
  route("DELETE", "/edo/drafts/17", (c) => c.path.includes("dry_run=1")
    ? okEnv({ dry_run: true, draft: dr, already_gone: false })
    : okEnv({ dry_run: false, deleted: true, already_gone: false, draft: { ...dr, state: "deleted" } }));
  const p = await callTool("delete_edo_draft", { draft_id: 17 });
  assert.equal(p.isError, undefined, textOf(p));
  assert.equal(calls[0].method, "DELETE");
  assert.equal(calls[0].path, "/edo/drafts/17?dry_run=1");
  const r = await callTool("delete_edo_draft", { draft_id: 17, confirm: tokenFrom(p) });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(calls[1].path, "/edo/drafts/17");
  assert.match(textOf(r), /удалён/);
  const bad = await callTool("delete_edo_draft", { draft_id: 18, confirm: tokenFrom(p) });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 2);
});

test("list_edo_drafts: фильтры в query, строки со ссылкой у лежащих", async () => {
  route("GET", "/edo/drafts", okEnv({ items: [{ id: 3, provider: "diadoc", kind_name: "Счёт", number: "777001", date: "2026-11-11", state: "draft",
    counteragent: { name: "ООО Клиент", inn: "7700000001" }, doc_id: 9001, link: null }] }));
  const r = await callTool("list_edo_drafts", { doc_id: 9001, state: "draft" });
  assert.equal(r.isError, undefined, textOf(r));
  const q = query(calls[0]);
  assert.equal(q.get("doc_id"), "9001");
  assert.equal(q.get("state"), "draft");
  assert.match(textOf(r), /#3 Диадок: Счёт № 777001/);
});

// ---------------------------------------------------------------------------------------------------------------
// Клиенты как контрагенты: статус и приглашение к ЭДО
// ---------------------------------------------------------------------------------------------------------------

const CID = 32971;
const invitePreview = { dry_run: true, organization: "ООО \"Интер\"", customer_name: "НОТИСЕНД", inn: "7017463828", status: "not_invited",
  status_name: "клиент в Диадоке есть, приглашение не отправлялось", message: "Приглашаем", warnings: [], result: "ready", will: "invite" };

test("приглашение к ЭДО: превью с токеном → отправка без dry_run; другой текст — токен не подходит", async () => {
  route("POST", `/customers/${CID}/edo/invite`, okEnv(invitePreview));
  const p = await callTool("invite_customer_to_edo", { customer_id: CID, org_id: ORG_ID });
  assert.equal(p.isError, undefined);
  assert.equal(last().body.dry_run, true);
  assert.equal(last().body.org_id, ORG_ID);
  const ct = tokenFrom(p);
  assert.ok(ct);
  assert.match(textOf(p), /Ничего не отправлено/);

  const bad = await callTool("invite_customer_to_edo", { customer_id: CID, org_id: ORG_ID, message: "иначе", confirm: ct });
  assert.equal(bad.isError, true);

  route("POST", `/customers/${CID}/edo/invite`, okEnv({ ...invitePreview, dry_run: false, result: "invited", pending: false }));
  const r = await callTool("invite_customer_to_edo", { customer_id: CID, org_id: ORG_ID, confirm: ct });
  assert.equal(r.isError, undefined);
  assert.equal(last().body.dry_run, undefined);
  assert.match(textOf(r), /приглашение отправлено/);
});

test("приглашение к ЭДО: уже партнёр — токена нет", async () => {
  route("POST", `/customers/${CID}/edo/invite`, okEnv({ ...invitePreview, status: "accepted", status_name: "приглашение принято",
    result: "exists", will: "nothing", note: "Клиент уже партнёр в Диадоке — приглашать не нужно" }));
  const p = await callTool("invite_customer_to_edo", { customer_id: CID, org_id: ORG_ID });
  assert.equal(tokenFrom(p), undefined);
  assert.match(textOf(p), /уже партнёр/);
});

test("статус клиента в Диадоке: GET, а refresh — POST …/refresh", async () => {
  const items = [{ org_id: 1, organization: "ИП Корнев", status: "accepted", status_name: "приглашение принято", accepted_at: "2025-02-11 11:39:22" }];
  route("GET", `/customers/${CID}/edo`, okEnv({ customer_id: CID, items }));
  let r = await callTool("get_customer_edo_status", { customer_id: CID });
  assert.equal(last().method, "GET");
  assert.match(textOf(r), /с 2025-02-11/);
  route("POST", `/customers/${CID}/edo/refresh`, okEnv({ customer_id: CID, items }));
  r = await callTool("get_customer_edo_status", { customer_id: CID, refresh: true });
  assert.equal(last().method, "POST");
  assert.equal(last().path, `/customers/${CID}/edo/refresh`);
});

test("статус клиента в Диадоке: способ доставки из карточки — предупреждение или название", async () => {
  const items = [{ org_id: 2, organization: "ООО \"Интер\"", status: "accepted", status_name: "приглашение принято" }];
  route("GET", `/customers/${CID}/edo`, okEnv({ customer_id: CID, items,
    delivery: { id: 1, name: "Email", is_diadoc: false, warning: "Партнёры в Диадоке, но в карточке способ доставки «Email»" } }));
  let r = await callTool("get_customer_edo_status", { customer_id: CID });
  assert.match(textOf(r), /⚠ Партнёры в Диадоке, но в карточке способ доставки «Email»/);
  route("GET", `/customers/${CID}/edo`, okEnv({ customer_id: CID, items, delivery: { id: 4, name: "Диадок (авт.)", is_diadoc: true, warning: null } }));
  r = await callTool("get_customer_edo_status", { customer_id: CID });
  assert.match(textOf(r), /Способ доставки в карточке: Диадок \(авт\.\)/);
  assert.doesNotMatch(textOf(r), /⚠/);
});

test("приглашение без org_id: организации выбирает balance — org_id в тело не уходит, пункты по каждой", async () => {
  const items = [
    { ...invitePreview, org_id: 1, organization: "ИП Корнев", organization_inn: "701734385637", status: "accepted",
      status_name: "приглашение принято", result: "exists", will: "nothing", note: "Клиент уже партнёр в Диадоке — приглашать не нужно" },
    { ...invitePreview, org_id: 2, organization_inn: "7017351722" },
  ];
  route("POST", `/customers/${CID}/edo/invite`, okEnv({ customer_id: CID, dry_run: true, targets: [], items }));
  const p = await callTool("invite_customer_to_edo", { customer_id: CID });
  assert.equal(p.isError, undefined, textOf(p));
  assert.equal("org_id" in last().body, false);
  assert.equal(last().body.dry_run, true);
  const ct = tokenFrom(p);
  assert.ok(ct);
  assert.match(textOf(p), /ИП Корнев.*уже партнёр/);
  assert.match(textOf(p), /ИНН 7017351722.*будет отправлено приглашение/);

  // токен выдан без org_id — с org_id он не подходит
  const bad = await callTool("invite_customer_to_edo", { customer_id: CID, org_id: ORG_ID, confirm: ct });
  assert.equal(bad.isError, true);

  route("POST", `/customers/${CID}/edo/invite`, okEnv({ customer_id: CID, dry_run: false, targets: [],
    items: [items[0], { ...items[1], dry_run: false, result: "invited", pending: false }] }));
  const r = await callTool("invite_customer_to_edo", { customer_id: CID, confirm: ct });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal("org_id" in last().body, false);
  assert.match(textOf(r), /ИНН 7017351722.*приглашение отправлено/);
});

const acceptPreview = { dry_run: true, org_id: 1, organization: "ИП Корнев", organization_inn: "701734385637", customer_id: CID,
  customer_name: "ООО \"ИНТЕР\"", inn: "7017351722", status: "invites_me", status_name: "клиент сам приглашает нас — приглашение нужно принять",
  message_from_customer: "Приглашаем к обмену", warnings: [], result: "ready", will: "accept" };

test("приём приглашения клиента: превью с токеном → приём без dry_run", async () => {
  route("POST", `/customers/${CID}/edo/accept`, okEnv({ customer_id: CID, dry_run: true, items: [acceptPreview], statuses: [] }));
  const p = await callTool("accept_customer_edo_invitation", { customer_id: CID });
  assert.equal(p.isError, undefined, textOf(p));
  assert.equal(last().body.dry_run, true);
  assert.equal("org_id" in last().body, false);
  const ct = tokenFrom(p);
  assert.ok(ct);
  assert.match(textOf(p), /будет принято; клиент пишет: «Приглашаем к обмену»/);
  assert.match(textOf(p), /Ничего не принято/);

  route("POST", `/customers/${CID}/edo/accept`, okEnv({ customer_id: CID, dry_run: false,
    items: [{ ...acceptPreview, dry_run: false, result: "accepted", status: "invites_me" }], statuses: [] }));
  const r = await callTool("accept_customer_edo_invitation", { customer_id: CID, confirm: ct });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(last().body.dry_run, undefined);
  assert.match(textOf(r), /приглашение клиента принято/);
});

test("приём приглашения: приложен документ на подпись или приглашения нет — токена нет", async () => {
  route("POST", `/customers/${CID}/edo/accept`, okEnv({ customer_id: CID, dry_run: true, statuses: [], items: [{ ...acceptPreview,
    result: "needs_signature", will: "nothing", note: "К приглашению приложен документ — откройте его в Диадоке" }] }));
  let p = await callTool("accept_customer_edo_invitation", { customer_id: CID, org_id: 1 });
  assert.equal(last().body.org_id, 1);
  assert.equal(tokenFrom(p), undefined);
  assert.match(textOf(p), /приложен документ/);

  route("POST", `/customers/${CID}/edo/accept`, okEnv({ customer_id: CID, dry_run: true, items: [], statuses: [],
    note: "Входящих приглашений от клиента нет ни в одном нашем ящике" }));
  p = await callTool("accept_customer_edo_invitation", { customer_id: CID });
  assert.equal(tokenFrom(p), undefined);
  assert.match(textOf(p), /Входящих приглашений от клиента нет/);
});
