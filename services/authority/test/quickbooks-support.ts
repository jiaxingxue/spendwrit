/** A stand-in for Intuit: sign-in tokens and one sandbox company that honours `requestid`. Nothing leaves the process. */
import { base64url } from "../src/ids.js";
import type { QuickBooksConfig } from "../src/quickbooks.js";

export const REALM = "9341450000000001";
export const qboConfig = (): QuickBooksConfig => ({ clientId: "synthetic-client-id", clientSecret: "synthetic-client-secret", tokenKey: base64url(crypto.getRandomValues(new Uint8Array(32))), realm: REALM });

export interface QboCall { method: string; path: string; query: URLSearchParams; authorization: string; body: Record<string, unknown> | null; form: FormData | null; raw: string }
type Entity = Record<string, unknown> & { Id: string };

export const refusal = (status = 400) => Response.json({ Fault: { Error: [{ Message: "Invalid Reference Id", code: "2500" }], type: "ValidationFault" } }, { status });

/** `answer` can replace the reply to a call; it runs before the company sees the call. */
export function fakeIntuit(answer: (call: QboCall) => Response | null | Promise<Response | null> = () => null) {
  const calls: QboCall[] = [];
  const books: Record<string, Entity[]> = { Vendor: [], Account: [{ Id: "33", Name: "Accounts Payable (A/P)", AccountType: "Accounts Payable" }], PurchaseOrder: [], Bill: [], Attachable: [] };
  const byRequest = new Map<string, Response>();
  let issued = 0;
  let nextId = 100;
  /** The refresh token in force: each refresh replaces it, and the old one stops working. */
  let refresh = "";
  /** Access tokens that open the company. */
  const good = new Set<string>();
  const tokens = () => {
    issued += 1;
    refresh = `refresh-${issued}`;
    good.add(`access-${issued}`);
    return Response.json({ token_type: "bearer", access_token: `access-${issued}`, refresh_token: refresh, expires_in: 3600, x_refresh_token_expires_in: 8_726_400 });
  };

  const fetch = async (address: string, init: RequestInit): Promise<Response> => {
    const url = new URL(address);
    const headers = init.headers as Record<string, string>;
    const raw = typeof init.body === "string" ? init.body : "";
    const isToken = url.href === "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
    const base = `/v3/company/${REALM}/`;
    if (!isToken && (url.origin !== "https://sandbox-quickbooks.api.intuit.com" || !url.pathname.startsWith("/v3/company/"))) throw new Error(`unexpected host ${url.href}`);
    const call: QboCall = { method: init.method!, path: isToken ? "token" : url.pathname.slice(base.length), query: url.searchParams, authorization: headers.authorization!, body: !isToken && raw ? (JSON.parse(raw) as Record<string, unknown>) : null, form: init.body instanceof FormData ? init.body : null, raw };
    calls.push(call);
    const replaced = await answer(call);
    if (replaced) return replaced;
    if (isToken) {
      const form = new URLSearchParams(raw);
      if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") !== refresh) return Response.json({ error: "invalid_grant" }, { status: 400 });
      return tokens();
    }
    if (!good.has(call.authorization.replace("Bearer ", "")) || !url.pathname.startsWith(base)) return Response.json({ fault: { error: [{ code: "3200", message: "AuthenticationFailed" }] } }, { status: 401 });
    if (call.path.startsWith("companyinfo/")) return Response.json({ CompanyInfo: { CompanyName: "Sandbox Company" } });
    if (call.path === "query") {
      const [, entity, field, value] = /^select Id from (\w+) where (\w+) = '((?:[^'\\]|\\.)*)' maxresults 1$/.exec(url.searchParams.get("query")!)!;
      const row = books[entity!]!.find((e) => e[field!] === value!.replace(/\\(.)/g, "$1"));
      return Response.json({ QueryResponse: row ? { [entity!]: [{ Id: row.Id }] } : {} });
    }
    if (call.path === "upload") {
      const made = { Id: String(nextId++), file: call.form!.get("file_content_01") };
      books.Attachable!.push(made);
      return Response.json({ AttachableResponse: [{ Attachable: { ...(JSON.parse(await (call.form!.get("file_metadata_01") as File).text()) as object), Id: made.Id } }] });
    }
    const entity = Object.keys(books).find((k) => k.toLowerCase() === call.path)!;
    const requestid = url.searchParams.get("requestid")!;
    const before = byRequest.get(requestid);
    if (before) return before.clone();
    const name = ["DisplayName", "Name"].find((f) => call.body![f]);
    if (name && books[entity]!.some((e) => e[name] === call.body![name])) return refusal();
    const made: Entity = { ...call.body, Id: String(nextId++) };
    if (Array.isArray(made.Line)) made.Line = [...(made.Line as object[]).map((l, i) => ({ ...l, Id: String(i + 1) })), { DetailType: "SubTotalLineDetail" }];
    books[entity]!.push(made);
    const response = Response.json({ [entity]: made });
    byRequest.set(requestid, response.clone());
    return response;
  };
  return { config: qboConfig(), fetch, calls, books, /** Every access token stops working. */ expireAccess: () => good.clear(), creates: () => calls.filter((c) => c.query.has("requestid")).map((c) => c.path) };
}
