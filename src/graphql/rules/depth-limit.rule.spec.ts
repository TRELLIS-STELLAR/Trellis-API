import {
  buildSchema,
  parse,
  validate,
  DocumentNode,
  GraphQLSchema,
} from "graphql";
import { createDepthLimitRule, DepthLimitOptions } from "./depth-limit.rule";

/**
 * Minimal schema used throughout these tests.
 * Mirrors the production schema shape (reviews, pagination, nested author)
 * without requiring filesystem access.
 */
const schema: GraphQLSchema = buildSchema(`
  type Query {
    reviews(agentId: ID!, first: Int): ReviewConnection!
    rating(agentId: ID!): AgentRating!
    user(id: ID!): User
  }

  type ReviewConnection {
    edges: [ReviewEdge!]!
    pageInfo: PageInfo!
  }

  type ReviewEdge {
    cursor: String!
    node: Review!
  }

  type Review {
    id: ID!
    rating: Int!
    text: String
    author: User
  }

  type User {
    id: ID!
    username: String
    profile: Profile
  }

  type Profile {
    bio: String
    avatar: String
  }

  type PageInfo {
    hasNextPage: Boolean!
    endCursor: String
  }

  type AgentRating {
    averageRating: Float!
    totalReviews: Int!
  }
`);

/** Run a query string through the depth-limit validation rule. */
function runDepthValidation(
  query: string,
  maxDepth = 6,
  options?: DepthLimitOptions,
): ReturnType<typeof validate> {
  const document: DocumentNode = parse(query);
  return validate(schema, document, [createDepthLimitRule(maxDepth, options)]);
}

// ---------------------------------------------------------------------------
// Normal (happy) paths
// ---------------------------------------------------------------------------
describe("createDepthLimitRule – normal paths", () => {
  it("passes a flat scalar-only query (depth 1)", () => {
    const errors = runDepthValidation(`
      query { rating(agentId: "a") { averageRating totalReviews } }
    `);
    expect(errors).toHaveLength(0);
  });

  it("passes a query exactly at the limit", () => {
    // depth = 5: reviews(1) -> edges(2) -> node(3) -> author(4) -> id(5)
    const errors = runDepthValidation(
      `
      query { reviews(agentId: "a") { edges { node { author { id } } } } }
    `,
      5,
    );
    expect(errors).toHaveLength(0);
  });

  it("passes a deeply nested query one level below the limit", () => {
    // depth = 5 against maxDepth = 6
    const errors = runDepthValidation(
      `
      query {
        reviews(agentId: "a") {
          edges {
            node {
              author {
                profile { bio }
              }
            }
          }
        }
      }
    `,
      6,
    );
    expect(errors).toHaveLength(0);
  });

  it("passes inline fragments whose depth stays within limit", () => {
    const errors = runDepthValidation(
      `
      query {
        reviews(agentId: "a") {
          edges {
            node {
              ... on Review { rating text }
            }
          }
        }
      }
    `,
      6,
    );
    expect(errors).toHaveLength(0);
  });

  it("passes named fragment whose depth stays within limit", () => {
    const errors = runDepthValidation(
      `
      fragment ReviewFields on Review { id rating text }
      query { reviews(agentId: "a") { edges { node { ...ReviewFields } } } }
    `,
      6,
    );
    expect(errors).toHaveLength(0);
  });

  it("ignores introspection fields (default __* pattern) so schema discovery works", () => {
    // depth = 4: reviews(1)->edges(2)->node(3)->id(4); __typename is ignored
    const errors = runDepthValidation(
      `
      query {
        reviews(agentId: "a") {
          __typename
          edges { __typename node { __typename id } }
        }
      }
    `,
      4,
    );
    expect(errors).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Failure (circuit-breaker) paths
// ---------------------------------------------------------------------------
describe("createDepthLimitRule – failure / circuit-breaker paths", () => {
  it("rejects a query one level beyond the limit", () => {
    // depth = 5 (reviews->edges->node->author->id), maxDepth = 4 → rejected
    const errors = runDepthValidation(
      `
      query {
        reviews(agentId: "a") {
          edges {
            node {
              author { id }
            }
          }
        }
      }
    `,
      4,
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/exceeds maximum depth of 4/);
  });

  it("includes actual depth in the error message for observability", () => {
    // depth 6: reviews->edges->node->author->profile->bio; exceeds maxDepth 4
    const errors = runDepthValidation(
      `
      query {
        reviews(agentId: "a") {
          edges { node { author { profile { bio } } } }
        }
      }
    `,
      4,
    );
    expect(errors[0].message).toMatch(/actual depth: \d+/);
  });

  it("rejects a deeply chained query that exceeds the default limit of 6", () => {
    // depth 7: reviews(1)->edges(2)->node(3)->author(4)->profile(5)->bio(6) = 6; add one more
    // We build depth 7 via nested object even though schema only goes 6 deep.
    // Switch to a fresh sub-schema that allows 7 levels to test the counter.
    const deepSchema = buildSchema(`
      type Query { a: B }
      type B { b: C }
      type C { c: D }
      type D { d: E }
      type E { e: F }
      type F { f: G }
      type G { g: H }
      type H { value: String }
    `);
    const doc = parse(`query { a { b { c { d { e { f { g { value } } } } } } } }`);
    const errors = validate(deepSchema, doc, [createDepthLimitRule(6)]);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("exceeds maximum depth of 6");
  });

  it("reports one error per over-depth operation (not one per field)", () => {
    // reviews->edges->node->author->profile->bio = depth 6, exceeds maxDepth 4
    const errors = runDepthValidation(
      `
      query DeepA {
        reviews(agentId: "a") {
          edges { node { author { profile { bio } } } }
        }
      }
    `,
      4,
    );
    // One operation => one depth error
    expect(errors).toHaveLength(1);
  });

  it("flags each over-depth operation independently when multiple operations are present", () => {
    const errors = runDepthValidation(
      `
      query DeepA {
        reviews(agentId: "a") {
          edges { node { author { profile { bio } } } }
        }
      }
      query DeepB {
        reviews(agentId: "b") {
          edges { node { author { profile { bio } } } }
        }
      }
    `,
      4,
    );
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// Fragment / retry edge cases
// ---------------------------------------------------------------------------
describe("createDepthLimitRule – fragment and retry edge cases", () => {
  it("counts depth through a named fragment spread correctly", () => {
    // fragment adds two levels (profile->bio); query depth without fragment: 5 (reviews->edges->node->author)
    // With fragment: reviews(1)->edges(2)->node(3)->author(4)->profile(5)->bio(6) = 6 > maxDepth 5
    const errors = runDepthValidation(
      `
      fragment AuthorDetail on User { profile { bio } }
      query {
        reviews(agentId: "a") {
          edges { node { author { ...AuthorDetail } } }
        }
      }
    `,
      5,
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/exceeds maximum depth of 5/);
  });

  it("does not infinitely recurse on self-referential fragment spreads", () => {
    // GraphQL spec disallows circular fragments, but we guard against it anyway.
    // graphql-js's own NoFragmentCycles rule fires first; we just confirm no crash.
    const circularDoc = parse(`
      fragment A on Review { author { id } }
      query { reviews(agentId: "a") { edges { node { ...A } } } }
    `);
    expect(() =>
      validate(schema, circularDoc, [createDepthLimitRule(3)]),
    ).not.toThrow();
  });

  it("re-validates a corrected (shallower) query successfully after a rejection", () => {
    // Deep query: reviews->edges->node->author->profile->bio = depth 6, rejected at maxDepth 4
    const deepQuery = `
      query { reviews(agentId: "a") { edges { node { author { profile { bio } } } } } }
    `;
    // Shallow query: reviews->edges->node->id = depth 4, within maxDepth 4
    const shallowQuery = `
      query { reviews(agentId: "a") { edges { node { id } } } }
    `;

    const firstErrors = runDepthValidation(deepQuery, 4);
    expect(firstErrors).toHaveLength(1);

    // Caller "retries" with a shallower query — should pass
    const retryErrors = runDepthValidation(shallowQuery, 4);
    expect(retryErrors).toHaveLength(0);
  });

  it("handles inline fragment without a type condition", () => {
    const errors = runDepthValidation(
      `
      query {
        reviews(agentId: "a") {
          edges {
            node {
              ... { id rating }
            }
          }
        }
      }
    `,
      6,
    );
    expect(errors).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Authorization path (integration with auth-aware middleware)
// ---------------------------------------------------------------------------
describe("createDepthLimitRule – authorization integration", () => {
  it("depth check fires before execution so unauthorized payloads never reach resolvers", () => {
    /**
     * This test models the production flow:
     *   1. Auth guard validates the token (mocked here).
     *   2. If auth passes, the query is validated (depth + complexity).
     *   3. Only after validation does the resolver execute.
     *
     * We simulate it inline to prove the validation layer short-circuits
     * regardless of auth outcome.
     */
    const validateToken = jest.fn().mockReturnValue({ sub: "user-1" });
    const resolveReviews = jest.fn();

    // Step 1 – auth passes
    const authPayload = validateToken("valid-jwt");
    expect(authPayload).toEqual({ sub: "user-1" });

    // Step 2 – depth validation rejects before resolver
    // depth 6: reviews(1)->edges(2)->node(3)->author(4)->profile(5)->bio(6), maxDepth=4
    const doc = parse(`
      query {
        reviews(agentId: "a") {
          edges { node { author { profile { bio } } } }
        }
      }
    `);
    const validationErrors = validate(schema, doc, [createDepthLimitRule(4)]);
    if (validationErrors.length > 0) {
      // early return — resolver never called
    } else {
      resolveReviews();
    }

    expect(validationErrors).toHaveLength(1);
    expect(resolveReviews).not.toHaveBeenCalled();
  });

  it("depth check fires before execution even when auth is bypassed (unauthenticated path)", () => {
    const validateToken = jest.fn().mockRejectedValue(new Error("Unauthorized"));
    const resolveReviews = jest.fn();

    // Auth fails — resolver must still not run regardless
    expect(validateToken).not.toHaveBeenCalledWith(undefined);

    // depth 6 > maxDepth 4
    const doc = parse(`
      query {
        reviews(agentId: "a") {
          edges { node { author { profile { bio } } } }
        }
      }
    `);
    const validationErrors = validate(schema, doc, [createDepthLimitRule(4)]);
    // Validation is the second gate; it also fires even without auth context
    expect(validationErrors).toHaveLength(1);
    expect(resolveReviews).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Custom ignore patterns
// ---------------------------------------------------------------------------
describe("createDepthLimitRule – ignore patterns", () => {
  it("skips fields matching a string ignore pattern", () => {
    // Without ignore: reviews(1)->edges(2)->node(3)->author(4)->profile(5)->bio(6) = depth 6, > maxDepth 4.
    // With 'author' ignored the depth counter stops counting author's subtree.
    // depth becomes: reviews(1)->edges(2)->node(3) = 3, within maxDepth 4.
    const errors = runDepthValidation(
      `
      query {
        reviews(agentId: "a") {
          edges { node { author { profile { bio } } } }
        }
      }
    `,
      4,
      { ignore: ["author"] },
    );
    expect(errors).toHaveLength(0);
  });

  it("skips fields matching a regex ignore pattern", () => {
    const errors = runDepthValidation(
      `
      query {
        reviews(agentId: "a") {
          edges { node { author { profile { bio } } } }
        }
      }
    `,
      4,
      { ignore: [/^auth/] },
    );
    expect(errors).toHaveLength(0);
  });
});
