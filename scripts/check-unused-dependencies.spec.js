const {
  analyzeDependencies,
  extractPackageName,
  extractSpecifiers,
} = require("./check-unused-dependencies");

describe("unused dependency checker", () => {
  it("normalizes scoped and subpath specifiers to bare package names", () => {
    expect(extractPackageName("ioredis")).toBe("ioredis");
    expect(extractPackageName("dotenv/config")).toBe("dotenv");
    expect(extractPackageName("@nestjs/common/decorators")).toBe(
      "@nestjs/common",
    );
    expect(extractPackageName("./local")).toBeNull();
    expect(extractPackageName("../parent")).toBeNull();
    expect(extractPackageName("node:crypto")).toBeNull();
    expect(extractPackageName("src/config/quota.config")).toBeNull();
  });

  it("extracts ES, side-effect, dynamic, and CommonJS imports while ignoring comments", () => {
    const source = `
      // import fake from "commented-out";
      /* const x = require("block-commented"); */
      import Redis from "ioredis";
      import "dotenv/config";
      export { Foo } from "@nestjs/core";
      const mod = require("semver/functions/lt");
      const dyn = import("helmet");
    `;

    expect([...extractSpecifiers(source)].sort()).toEqual([
      "@nestjs/core",
      "dotenv",
      "helmet",
      "ioredis",
      "semver",
    ]);
  });

  it("flags unused dependencies, Node built-in shadowing, and duplicate redis client", () => {
    const pkg = {
      dependencies: {
        ioredis: "^5.9.3",
        redis: "^5.12.1",
        crypto: "^1.0.1",
        path: "^0.12.7",
        "class-sanitizer": "^1.0.1",
        "@types/bcrypt": "^6.0.0",
        bcrypt: "^6.0.0",
      },
      devDependencies: {},
    };

    const result = analyzeDependencies(pkg, new Set(["ioredis", "bcrypt"]));
    expect(result.builtinShadowing).toEqual([
      "crypto (in dependencies)",
      "path (in dependencies)",
    ]);
    expect(result.duplicateRedisDriver).toBe(true);
    expect(result.unused).toEqual(["class-sanitizer", "redis"]);
  });

  it("passes when all declared runtime dependencies are used or implicitly required", () => {
    const pkg = {
      dependencies: {
        ioredis: "^5.9.3",
        passport: "^0.7.0",
        "@types/bcrypt": "^6.0.0",
        bcrypt: "^6.0.0",
      },
      devDependencies: {
        jest: "^29.7.0",
      },
    };

    const result = analyzeDependencies(pkg, new Set(["ioredis", "bcrypt"]));
    expect(result.builtinShadowing).toEqual([]);
    expect(result.duplicateRedisDriver).toBe(false);
    expect(result.unused).toEqual([]);
  });
});
