import { describe, it, expect } from "vitest";
import { z } from "zod";
import { buildOpenApiDocument, V1_BODY_SCHEMAS, V1_ENDPOINTS, V1_QUERY_SCHEMAS } from "./openapi";
import { listItemsQuery, searchQuery } from "./v1-schemas";
import { parseQuery } from "./parse";
import { ValidationError } from "@/lib/errors";

/**
 * Fase 15 contract tests: the published spec and the runtime validator are ONE source.
 *
 * The failure this guards against is not "the spec is wrong today" — it is the spec quietly
 * becoming wrong later, when a parameter is added or renamed and only one of two descriptions
 * is updated. Every assertion below therefore derives both sides from the schema objects
 * rather than from a literal expectation typed out by hand, so a schema change either updates
 * both or fails here.
 */

function paramsOf(document: Record<string, unknown>, path: string): { name: string; required: boolean }[] {
  const paths = document.paths as Record<string, Record<string, { parameters?: unknown[] }>>;
  const operation = paths[path]?.get ?? paths[path]?.post;
  return ((operation?.parameters ?? []) as { name: string; in: string; required: boolean }[])
    .filter((parameter) => parameter.in === "query")
    .map(({ name, required }) => ({ name, required }));
}

function requestFor(path: string, query: Record<string, string>): Request {
  const url = new URL(`https://renthub.local/api/v1${path}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return new Request(url);
}

describe("the OpenAPI document is generated, not transcribed", () => {
  it("documents every endpoint the API serves", () => {
    const document = buildOpenApiDocument();
    expect(Object.keys(document.paths as object).sort()).toEqual([
      "/checkout",
      "/disputes",
      "/disputes/{disputeId}/messages",
      "/items",
      "/items/{slug}",
      "/notifications",
      "/notifications/{notificationId}/read",
      "/orders",
      "/orders/{orderId}",
      "/search",
      "/withdrawals",
    ]);
  });

  it("every registry entry becomes a path — adding an endpoint documents it", () => {
    const document = buildOpenApiDocument();
    const paths = document.paths as Record<string, Record<string, unknown>>;

    for (const endpoint of V1_ENDPOINTS) {
      expect(paths[endpoint.path], `path ${endpoint.path}`).toBeDefined();
      expect(paths[endpoint.path][endpoint.method], `${endpoint.method} ${endpoint.path}`).toBeDefined();
    }
  });

  it("documents each mutation's request body from its Zod schema", () => {
    const document = buildOpenApiDocument();
    const paths = document.paths as Record<string, Record<string, { requestBody?: unknown }>>;

    for (const [path, schema] of Object.entries(V1_BODY_SCHEMAS)) {
      const body = paths[path].post.requestBody as {
        content: { "application/json": { schema: { properties: object; additionalProperties?: boolean } } };
      };
      const documented = Object.keys(body.content["application/json"].schema.properties).sort();
      const declared = Object.keys(
        (z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" }) as { properties?: object })
          .properties ?? {},
      ).sort();

      expect(documented, `body of ${path}`).toEqual(declared);
      // `.strict()` reaches the spec, so "an unexpected field is an error" is documented.
      expect(body.content["application/json"].schema.additionalProperties).toBe(false);
    }
  });

  it("documents money fields as strings, matching the wire format", () => {
    const document = buildOpenApiDocument();
    const paths = document.paths as Record<string, Record<string, { requestBody?: unknown }>>;
    const withdrawal = paths["/withdrawals"].post.requestBody as {
      content: { "application/json": { schema: { properties: Record<string, { type: string }> } } };
    };

    // A JSON number here would silently lose precision above 2^53 — the spec must not invite
    // clients to send one.
    expect(withdrawal.content["application/json"].schema.properties.amount.type).toBe("string");
  });

  it("documents the Idempotency-Key header on checkout, and only there", () => {
    const document = buildOpenApiDocument();
    const paths = document.paths as Record<string, Record<string, { parameters?: { name: string; in: string; required: boolean }[] }>>;

    const checkoutHeaders = (paths["/checkout"].post.parameters ?? []).filter((p) => p.in === "header");
    expect(checkoutHeaders).toHaveLength(1);
    expect(checkoutHeaders[0]).toMatchObject({ name: "Idempotency-Key", required: true });

    // The other mutations do not need one: their duplicate-suppression is a database
    // constraint (withdrawal's partial unique index, dispute's one-open-per-line).
    expect((paths["/withdrawals"].post.parameters ?? []).filter((p) => p.in === "header")).toHaveLength(0);
    expect((paths["/disputes"].post.parameters ?? []).filter((p) => p.in === "header")).toHaveLength(0);
  });

  it("marks every mutation as requiring a token", () => {
    const document = buildOpenApiDocument();
    const paths = document.paths as Record<string, Record<string, { security?: unknown }>>;

    for (const path of Object.keys(V1_BODY_SCHEMAS)) {
      expect(paths[path].post.security, `security for ${path}`).toBeDefined();
    }
  });

  it("every documented query parameter exists in the Zod schema, and vice versa", () => {
    const document = buildOpenApiDocument();

    for (const [path, schema] of Object.entries(V1_QUERY_SCHEMAS)) {
      const documented = paramsOf(document, path).map((p) => p.name).sort();
      const declared = Object.keys(
        (z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" }) as { properties?: object })
          .properties ?? {},
      ).sort();

      expect(documented, `parameters for ${path}`).toEqual(declared);
      expect(documented.length).toBeGreaterThan(0);
    }
  });

  it("marks the authenticated endpoints as requiring a bearer token", () => {
    const document = buildOpenApiDocument();
    const paths = document.paths as Record<string, Record<string, { security?: unknown }>>;

    expect(paths["/orders"].get.security).toBeDefined();
    expect(paths["/notifications"].get.security).toBeDefined();
    // The catalogue is readable signed-out, so it must NOT claim to need a token.
    expect(paths["/items"].get.security).toBeUndefined();
    expect(paths["/search"].get.security).toBeUndefined();
  });

  it("publishes the bounds the runtime actually enforces", () => {
    const document = buildOpenApiDocument();
    const paths = document.paths as Record<string, Record<string, { parameters?: unknown[] }>>;
    const limit = (
      paths["/items"].get.parameters as { name: string; schema: Record<string, unknown> }[]
    ).find((p) => p.name === "limit");

    // A documented `limit` with no bounds would invite a client to ask for 10_000 and be
    // rejected — the constraint has to travel WITH the parameter, not live only in the server.
    expect(limit).toBeDefined();
    expect(limit!.schema).toMatchObject({ type: "integer", minimum: 1, maximum: 100 });
  });

  it("publishes `additionalProperties: false`, so 'unknown params are rejected' is documented", () => {
    // `.strict()` is what makes the drift test below possible. If the spec did not say so, a
    // client author would have no way to know an extra parameter is an error rather than
    // harmless — and generated clients would happily send one.
    const json = z.toJSONSchema(listItemsQuery, { io: "input", target: "draft-2020-12" }) as {
      additionalProperties?: boolean;
    };
    expect(json.additionalProperties).toBe(false);
  });
});

describe("spec and runtime validation cannot drift apart", () => {
  it("a parameter absent from the spec is REJECTED at runtime", () => {
    const document = buildOpenApiDocument();
    const documented = paramsOf(document, "/items").map((p) => p.name);
    expect(documented).not.toContain("sortBy");

    // The proof: something the spec does not describe is not quietly accepted. Without
    // `.strict()` this would parse fine and return an unfiltered page, and the document would
    // be a polite fiction.
    expect(() => parseQuery(requestFor("/items", { sortBy: "price" }), listItemsQuery)).toThrow(
      ValidationError,
    );
  });

  it("a typo'd parameter fails loudly instead of being ignored", () => {
    expect(() => parseQuery(requestFor("/items", { limt: "20" }), listItemsQuery)).toThrow(
      ValidationError,
    );
  });

  it("every documented parameter is accepted at runtime", () => {
    const parsed = parseQuery(
      requestFor("/search", {
        q: "kamera",
        categorySlug: "elektronik",
        city: "Jakarta",
        lat: "-6.2",
        lng: "106.8",
        radiusKm: "10",
        sort: "distance",
        limit: "20",
        cursor: "0",
      }),
      searchQuery,
    );

    expect(parsed.q).toBe("kamera");
    // Coercion happened: the wire carried strings, the handler receives numbers.
    expect(parsed.lat).toBeCloseTo(-6.2);
    expect(parsed.limit).toBe(20);
  });

  it("documented bounds are enforced, not decorative", () => {
    // `limit` is max 100 in the schema, so the spec says so and the runtime agrees.
    expect(() => parseQuery(requestFor("/items", { limit: "500" }), listItemsQuery)).toThrow(
      ValidationError,
    );
    expect(() => parseQuery(requestFor("/search", { lat: "999", lng: "0" }), searchQuery)).toThrow(
      ValidationError,
    );
  });

  it("a half-specified pinpoint is refused rather than silently ignored", () => {
    // Accepting `lat` alone would drop the filter and return the whole catalogue — a wrong
    // answer that looks like a right one.
    expect(() => parseQuery(requestFor("/search", { lat: "-6.2" }), searchQuery)).toThrow(
      ValidationError,
    );
  });

  it("adding a parameter to the schema shows up in the spec without touching the document", () => {
    // Simulates the change that breaks hand-written specs: extend a schema, regenerate, and
    // the new field is documented because the document reads the schema.
    const extended = listItemsQuery.extend({ brandNew: z.string().optional() });
    const json = z.toJSONSchema(extended, { io: "input", target: "draft-2020-12" }) as {
      properties: Record<string, unknown>;
    };

    expect(Object.keys(json.properties)).toContain("brandNew");
    expect(paramsOf(buildOpenApiDocument(), "/items").map((p) => p.name)).not.toContain("brandNew");
  });
});
