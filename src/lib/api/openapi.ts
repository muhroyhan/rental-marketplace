import { z } from "zod";
import {
  checkoutBody,
  disputeMessageBody,
  disputeOpenBody,
  listItemsQuery,
  listNotificationsQuery,
  listOrdersQuery,
  searchQuery,
  withdrawalBody,
} from "./v1-schemas";

/**
 * The `/api/v1` OpenAPI document, GENERATED from the same Zod schemas the routes validate with.
 *
 * Not hand-written, and deliberately so: a hand-maintained spec is a second description of the
 * contract that drifts the first time a parameter changes, and the drift is invisible until a
 * client trusts the stale half. Here `z.toJSONSchema()` reads the exact objects
 * `lib/api/parse.ts` enforces, so "the spec says X but the server does Y" is not a state this
 * can reach — `openapi.test.ts` pins that by round-tripping payloads through both.
 *
 * Better Auth ships an `open-api` plugin, which documents Better Auth's OWN endpoints only
 * (review R1.3). It is unrelated to this document and is not enabled.
 */

/**
 * Every endpoint, declared once.
 *
 * A registry rather than a hand-written `paths` object so that adding a route means adding one
 * entry, not editing a document that can silently fall behind. The contract test walks this
 * same list, so an endpoint that exists but is undeclared shows up as a failure rather than as
 * an omission nobody notices.
 */
type EndpointSpec = {
  method: "get" | "post";
  path: string;
  summary: string;
  /** Bearer token required. The public catalogue deliberately omits this. */
  auth?: boolean;
  query?: z.ZodType;
  body?: z.ZodType;
  pathParams?: string[];
  /** Fase 15: only `/checkout` demands it — see `lib/api/idempotency.ts`. */
  idempotencyKey?: boolean;
};

export const V1_ENDPOINTS: readonly EndpointSpec[] = [
  {
    method: "get",
    path: "/items",
    summary: "Daftar item yang dipublikasikan",
    query: listItemsQuery,
  },
  {
    method: "get",
    path: "/items/{slug}",
    summary: "Detail satu item",
    pathParams: ["slug"],
  },
  {
    method: "get",
    path: "/search",
    summary: "Pencarian item (FTS + trigram + radius PostGIS)",
    query: searchQuery,
  },
  {
    method: "get",
    path: "/orders",
    summary: "Daftar order milik pemegang token",
    auth: true,
    query: listOrdersQuery,
  },
  {
    method: "get",
    path: "/orders/{orderId}",
    summary: "Detail order milik pemegang token",
    auth: true,
    pathParams: ["orderId"],
  },
  {
    method: "get",
    path: "/notifications",
    summary: "Inbox notifikasi pemegang token",
    auth: true,
    query: listNotificationsQuery,
  },
  {
    method: "post",
    path: "/notifications/{notificationId}/read",
    summary: "Tandai satu notifikasi sudah dibaca",
    auth: true,
    pathParams: ["notificationId"],
  },
  {
    method: "post",
    path: "/checkout",
    summary: "Ubah cart menjadi order (butuh header Idempotency-Key)",
    auth: true,
    body: checkoutBody,
    idempotencyKey: true,
  },
  {
    method: "post",
    path: "/withdrawals",
    summary: "Ajukan penarikan dana",
    auth: true,
    body: withdrawalBody,
  },
  {
    method: "post",
    path: "/disputes",
    summary: "Buka dispute atas order line yang sudah dikembalikan",
    auth: true,
    body: disputeOpenBody,
  },
  {
    method: "post",
    path: "/disputes/{disputeId}/messages",
    summary: "Kirim pesan ke thread dispute",
    auth: true,
    body: disputeMessageBody,
    pathParams: ["disputeId"],
  },
];

/**
 * OpenAPI 3.1 is JSON Schema 2020-12 compatible, which is the dialect `z.toJSONSchema` emits,
 * so the output drops straight in.
 *
 * `io: "input"` because a request contract describes what the caller SENDS, not what the
 * handler ends up holding. For the `z.coerce.number()` fields here the two happen to be
 * identical — both emit `type: "integer"`, which is the right thing for a query parameter
 * anyway, since OpenAPI describes the logical type and leaves `?limit=20` serialization
 * implied. The distinction starts to matter the moment a schema grows a `.transform()` or a
 * default, and picking the correct side now costs nothing.
 */
function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" }) as Record<string, unknown>;
}

/** Flatten an object schema into OpenAPI `parameters`, one per property. */
function queryParameters(schema: z.ZodType): unknown[] {
  const json = jsonSchemaOf(schema);
  const properties = (json.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((json.required as string[] | undefined) ?? []);

  return Object.entries(properties).map(([name, propertySchema]) => ({
    name,
    in: "query",
    required: required.has(name),
    schema: propertySchema,
  }));
}

function pathParameter(name: string) {
  return { name, in: "path", required: true, schema: { type: "string", minLength: 1 } };
}

const idempotencyHeader = {
  name: "Idempotency-Key",
  in: "header",
  required: true,
  schema: { type: "string", maxLength: 200 },
  description:
    "Kunci unik per percobaan. Kirim ulang kunci YANG SAMA jika request timeout — respons " +
    "asli akan diputar ulang, bukan dieksekusi dua kali.",
};

const errorResponse = {
  description: "Kesalahan",
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["code", "message"],
            properties: { code: { type: "string" }, message: { type: "string" } },
          },
        },
      },
    },
  },
};

const okResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: { type: "object" } } },
});

export function buildOpenApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};

  for (const endpoint of V1_ENDPOINTS) {
    const parameters: unknown[] = [
      ...(endpoint.pathParams ?? []).map(pathParameter),
      ...(endpoint.query ? queryParameters(endpoint.query) : []),
      ...(endpoint.idempotencyKey ? [idempotencyHeader] : []),
    ];

    const operation: Record<string, unknown> = {
      summary: endpoint.summary,
      responses: { "200": okResponse("Berhasil"), default: errorResponse },
    };
    if (parameters.length > 0) operation.parameters = parameters;
    if (endpoint.auth) operation.security = [{ bearerAuth: [] }];
    if (endpoint.body) {
      operation.requestBody = {
        required: true,
        content: { "application/json": { schema: jsonSchemaOf(endpoint.body) } },
      };
    }

    paths[endpoint.path] ??= {};
    paths[endpoint.path][endpoint.method] = operation;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "RentHub API",
      version: "1.0.0",
      description:
        "Amounts are decimal STRINGS, not numbers — rupiah are bigint server-side and JSON " +
        "numbers would lose precision above 2^53. A resource that is not yours answers 404, " +
        "not 403, so ids cannot be enumerated.",
    },
    servers: [{ url: "/api/v1" }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "The Better Auth session token. Revoked by signing out or by an admin ban; " +
            "expires with the session.",
        },
      },
    },
    paths,
  };
}

/** Query schemas keyed by path — the contract test walks these without a second hardcoded list. */
export const V1_QUERY_SCHEMAS = {
  "/items": listItemsQuery,
  "/search": searchQuery,
  "/orders": listOrdersQuery,
  "/notifications": listNotificationsQuery,
} as const;

/** Body schemas keyed by path, same purpose. */
export const V1_BODY_SCHEMAS = {
  "/checkout": checkoutBody,
  "/withdrawals": withdrawalBody,
  "/disputes": disputeOpenBody,
  "/disputes/{disputeId}/messages": disputeMessageBody,
} as const;
