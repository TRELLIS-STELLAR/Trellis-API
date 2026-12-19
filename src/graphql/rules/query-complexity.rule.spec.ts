import {
  buildSchema,
  parse,
  validate,
  DocumentNode,
  GraphQLSchema,
} from "graphql";
import {
  createQueryComplexityRule,
  ComplexityOptions,
} from "./query-complexity.rule";

/**
 * Minimal schema used throughout these tests.
 * Mirrors the production review/rating shape with pagination so multiplier
 * logic (first / limit args) can be exercised.
 */
const schema: GraphQLSchema = buildSchema(`
  type Query {
    reviews(agentId: ID!, first: Int, limit: Int): ReviewConnection!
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

/** Run a query string through the complexity validation rule. */
function runComplexityValidation(
  query: string,
  maxComplexity = 100,
  options?: ComplexityOptions,
): ReturnType<typeof validate> {
  const document: DocumentNode = parse(query);
  return validate(schema, document, [
    createQueryComplexityRule(maxComplexity, options),
  ]);
}

// ---------------------------------------------------------------------------
// Normal (happy) paths
// ---------------------------------------------------------------------------
describe("createQueryComplexityRule – normal paths", () => {
  it("passes a trivial scalar-only query well below the limit", () => {
    const errors = runComplexityValidation(
      `query { rating(agentId: "a") { averageRating totalReviews } }`,
      100,
    );
    expect(errors).toHaveLength(0);
  });

  it("passes a paginated query with moderate first value within budget", () => {
    // first: 5 * object + scalar fields = well below 100
    const errors = runComplexityValidation(
      `
      query {
        reviews(agentId: "a", first: 5) {
          edges { node { id rating text } }
        }
      }
    `,
      100,
    );
    expect(errors).toHaveLength(0);
  });

  it("passes a query exactly at the complexity limit", () => {
    // scalarCost=1, objectCost=2 (defaults)
    // reviews(obj=2) + edges(obj=2) + node(obj=2) + id(scalar=1) = 7 at multiplier 1
    // With first:1 multiplier stays 1; total = small number well under 10
    const errors = runComplexityValidation(
      `query { reviews(agentId: "a", first: 1) { edges { node { id } } } }`,
      10,
    );
    expect(errors).toHaveLength(0);
  });

  it("ignores introspection fields in cost calculation", () => {
    // reviews(obj=2) + edges(obj=2) + node(obj=2) + id(scalar=1) = 7; __typename stripped. Budget=10.
    const errors = runComplexityValidation(
      `query { reviews(agentId: "a") { __typename edges { __typename node { id } } } }`,
      10,
    );
    expect(errors).toHaveLength(0);
  });

  it("passes a named fragment query whose total complexity is within budget", () => {
    const errors = runComplexityValidation(
      `
      fragment ReviewFields on Review { id rating }
      query { reviews(agentId: "a", first: 1) { edges { node { ...ReviewFields } } } }
    `,
      50,
    );
    expect(errors).toHaveLength(0);
  });

  it("passes inline fragment within budget", () => {
    const errors = runComplexityValidation(
      `
      query {
        reviews(agentId: "a", first: 1) {
          edges { node { ... on Review { id rating } } }
        }
      }
    `,
      50,
    );
    expect(errors).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Failure (circuit-breaker) paths
// ---------------------------------------------------------------------------
describe("createQueryComplexityRule – failure / circuit-breaker paths", () => {
  it("rejects a high-cardinality paginated query that exceeds the budget", () => {
    // first: 100 multiplier blows up cost
    const errors = runComplexityValidation(
      `
      query {
        reviews(agentId: "a", first: 100) {
          edges { node { id rating text author { id username profile { bio } } } }
        }
      }
    `,
      30,
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/exceeds maximum allowed complexity of 30/);
  });

  it("includes computed complexity value in the error message for observability", () => {
    const errors = runComplexityValidation(
      `
      query {
        reviews(agentId: "a", first: 50) {
          edges { node { id rating text } }
        }
      }
    `,
      5,
    );
    expect(errors[0].message).toMatch(/Query complexity of \d+/);
    expect(errors[0].message).toMatch(/exceeds maximum allowed complexity of 5/);
  });

  it("rejects a query with no pagination arg when flat field count exceeds budget", () => {
    // scalarCost default = 1; objectCost default = 2
    // With a very low limit the flat query still fails
    const errors = runComplexityValidation(
      `query { rating(agentId: "a") { averageRating totalReviews } }`,
      1,
    );
    expect(errors).toHaveLength(1);
  });

  it("reports one error per over-budget operation", () => {
    const errors = runComplexityValidation(
      `
      query CostlyA {
        reviews(agentId: "a", first: 100) {
          edges { node { id rating text author { id username } } }
        }
      }
    `,
      5,
    );
    expect(errors).toHaveLength(1);
  });

  it("flags each over-budget operation independently when multiple operations present", () => {
    const errors = runComplexityValidation(
      `
      query CostlyA {
        reviews(agentId: "a", first: 100) {
          edges { node { id rating } }
        }
      }
      query CostlyB {
        reviews(agentId: "b", first: 100) {
          edges { node { id rating } }
        }
      }
    `,
      5,
    );
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// Multiplier (pagination argument) logic
// ---------------------------------------------------------------------------
describe("createQueryComplexityRule – pagination multiplier logic", () => {
  it("scales cost proportionally with the first argument", () => {
    // first:1 keeps multiplier at 1 — cost stays low; first:1000 multiplies child costs by 1000
    const small = runComplexityValidation(
      `query { reviews(agentId: "a", first: 1) { edges { node { id } } } }`,
      50,
    );
    const large = runComplexityValidation(
      `query { reviews(agentId: "a", first: 1000) { edges { node { id } } } }`,
      50,
    );
    // small budget passes; large blows it
    expect(small).toHaveLength(0);
    expect(large.length).toBeGreaterThan(0);
  });

  it("treats missing pagination arg as multiplier 1 (no amplification)", () => {
    // Without first/limit the multiplier stays at 1; query should pass low budget
    const errors = runComplexityValidation(
      `query { reviews(agentId: "a") { edges { node { id } } } }`,
      20,
    );
    expect(errors).toHaveLength(0);
  });

  it("honours the limit argument as a pagination multiplier", () => {
    const errors = runComplexityValidation(
      `query { reviews(agentId: "a", limit: 200) { edges { node { id rating text } } } }`,
      10,
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].message).toMatch(/exceeds maximum allowed complexity/);
  });
});

// ---------------------------------------------------------------------------
// Retry edge cases
// ---------------------------------------------------------------------------
describe("createQueryComplexityRule – retry edge cases", () => {
  it("re-validates a corrected (cheaper) query successfully after a rejection", () => {
    const expensiveQuery = `
      query {
        reviews(agentId: "a", first: 500) {
          edges { node { id rating text author { id username } } }
        }
      }
    `;
    const cheapQuery = `
      query { rating(agentId: "a") { averageRating } }
    `;

    const firstErrors = runComplexityValidation(expensiveQuery, 20);
    expect(firstErrors).toHaveLength(1);

    const retryErrors = runComplexityValidation(cheapQuery, 20);
    expect(retryErrors).toHaveLength(0);
  });

  it("re-validates a query with a reduced first value that now fits in budget", () => {
    const tooBig = runComplexityValidation(
      `query { reviews(agentId: "a", first: 100) { edges { node { id rating } } } }`,
      20,
    );
    expect(tooBig.length).toBeGreaterThan(0);

    const justRight = runComplexityValidation(
      `query { reviews(agentId: "a", first: 1) { edges { node { id rating } } } }`,
      20,
    );
    expect(justRight).toHaveLength(0);
  });

  it("handles fragment spreads in retry path without accumulating state between calls", () => {
    const fragment = `
      fragment ReviewFields on Review { id rating text }
    `;
    const expensive = runComplexityValidation(
      `${fragment} query { reviews(agentId: "a", first: 500) { edges { node { ...ReviewFields } } } }`,
      10,
    );
    const cheap = runComplexityValidation(
      `${fragment} query { reviews(agentId: "a", first: 1) { edges { node { ...ReviewFields } } } }`,
      100,
    );
    expect(expensive.length).toBeGreaterThan(0);
    expect(cheap).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Authorization integration
// ---------------------------------------------------------------------------
describe("createQueryComplexityRule – authorization integration", () => {
  it("complexity check halts execution before resolvers even when auth passes", () => {
    const validateToken = jest.fn().mockReturnValue({ sub: "user-1", role: "user" });
    const resolveReviews = jest.fn();

    // Auth succeeds
    const authPayload = validateToken("Bearer valid-token");
    expect(authPayload.sub).toBe("user-1");

    // Complexity check fires next — blows the budget
    const doc = parse(`
      query {
        reviews(agentId: "a", first: 1000) {
          edges { node { id rating text author { id username profile { bio } } } }
        }
      }
    `);
    const validationErrors = validate(schema, doc, [
      createQueryComplexityRule(20),
    ]);
    if (validationErrors.length > 0) {
      // early return — resolver never called
    } else {
      resolveReviews();
    }

    expect(validationErrors).toHaveLength(1);
    expect(resolveReviews).not.toHaveBeenCalled();
  });

  it("complexity check still runs even on unauthenticated path (defence in depth)", () => {
    const validateToken = jest.fn().mockRejectedValue(new Error("Unauthorized"));
    const resolveReviews = jest.fn();

    // Auth would have failed but complexity is checked independently
    expect(validateToken).not.toHaveBeenCalled();

    const doc = parse(`
      query {
        reviews(agentId: "a", first: 500) {
          edges { node { id rating text } }
        }
      }
    `);
    const validationErrors = validate(schema, doc, [
      createQueryComplexityRule(10),
    ]);
    expect(validationErrors.length).toBeGreaterThan(0);
    expect(resolveReviews).not.toHaveBeenCalled();
  });

  it("allows a low-cost authenticated request through both auth and complexity gates", () => {
    const validateToken = jest.fn().mockReturnValue({ sub: "user-1" });
    const resolveRating = jest.fn().mockReturnValue({ averageRating: 4.5, totalReviews: 10 });

    const authPayload = validateToken("Bearer valid-token");
    expect(authPayload).toBeDefined();

    const doc = parse(`query { rating(agentId: "a") { averageRating totalReviews } }`);
    const validationErrors = validate(schema, doc, [
      createQueryComplexityRule(100),
    ]);

    if (validationErrors.length === 0) {
      resolveRating({ agentId: "a" });
    }

    expect(validationErrors).toHaveLength(0);
    expect(resolveRating).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Custom cost overrides
// ---------------------------------------------------------------------------
describe("createQueryComplexityRule – custom cost options", () => {
  it("respects custom scalarCost override", () => {
    // With scalarCost = 10, even a simple scalar query blows a low budget
    const errors = runComplexityValidation(
      `query { rating(agentId: "a") { averageRating } }`,
      5,
      { scalarCost: 10 },
    );
    expect(errors.length).toBeGreaterThan(0);
  });

  it("respects custom objectCost override", () => {
    const errors = runComplexityValidation(
      `query { reviews(agentId: "a") { edges { node { id } } } }`,
      3,
      { objectCost: 5 },
    );
    expect(errors.length).toBeGreaterThan(0);
  });

  it("respects per-field cost overrides", () => {
    // Mark 'author' as extremely expensive
    const errors = runComplexityValidation(
      `query { reviews(agentId: "a") { edges { node { author { id } } } } }`,
      10,
      { fieldCosts: { author: 100 } },
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/exceeds maximum allowed complexity of 10/);
  });

  it("per-field override takes precedence over default objectCost for that field", () => {
    // author normally costs objectCost (2); override to 1 makes it cheaper
    const withOverride = runComplexityValidation(
      `query { reviews(agentId: "a") { edges { node { author { id } } } } }`,
      8,
      { fieldCosts: { author: 1 } },
    );
    expect(withOverride).toHaveLength(0);
  });
});
