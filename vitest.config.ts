import { defineConfig } from "vitest/config";

// One root config; each project maps to a required CI check (build plan section 5).
export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      {
        test: {
          name: "unit",
          include: ["packages/*/src/**/*.test.ts", "packages/decisions/combiner/**/*.test.ts", "services/**/*.test.ts", "sites/*/src/**/*.test.ts", "scripts/**/*.test.ts"],
          exclude: ["**/node_modules/**", "packages/contracts/**", "services/*/workerd/**"]
        }
      },
      {
        test: {
          name: "contracts",
          include: ["packages/contracts/**/*.test.ts"]
        }
      },
      {
        test: {
          name: "conformance",
          include: ["tests/conformance/**/*.test.ts"]
        }
      },
      {
        test: {
          name: "eval",
          include: ["eval/**/*.test.ts"]
        }
      }
    ]
  }
});
