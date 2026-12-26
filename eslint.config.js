import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/.wrangler/**", "**/coverage/**", "**/playwright-report/**", "**/test-results/**", "sites/*/runtime/vendor/**",
    // Build output of sites/buyer/scripts/build.mjs (git-ignored copies of protected sources).
    "sites/*/public/runtime/**", "sites/*/public/actions/**", "sites/*/public/site-actions.js", "sites/verifier/public/verify.js"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2023, sourceType: "module" },
    rules: {
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error"
    }
  },
  {
    // CI scripts: plain Node ESM, no dependencies (Tier C, under .github/).
    files: [".github/scripts/**/*.mjs"],
    languageOptions: {
      globals: { process: "readonly", console: "readonly", URL: "readonly", fetch: "readonly", Buffer: "readonly" }
    }
  }
);
