import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["node_modules/**", "**/node_modules/**", "**/*.test.js", "**/vendor/**"] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.node },
    },
    rules: {
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-empty": ["error", { allowEmptyCatch: true }],
      // New in ESLint 10 recommended; the `let x = fallback; try { x = ... } catch {}`
      // idiom is used deliberately throughout the hooks/scripts.
      "no-useless-assignment": "off",
      "preserve-caught-error": "off",
    },
  },
  {
    files: ["plugins/devops/hooks/**/*.js"],
    ignores: ["plugins/devops/hooks/session-start/ss.mcp.deps.js"],
    languageOptions: { sourceType: "commonjs" },
  },
  {
    files: ["plugins/devops/mcp-server/**/*.js"],
    languageOptions: { sourceType: "module" },
  },
];
