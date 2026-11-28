import js from "@eslint/js";
import stylistic from "@stylistic/eslint-plugin";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {ignores: ["dist/", "build-test/"]},
  js.configs.recommended,
  // type-aware rules: catch unhandled promises, unsafe `any`, etc.
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.test.json", // covers both src/ and test/
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {"@stylistic": stylistic},
    rules: {
      "eqeqeq": "error",
      "curly": ["error", "all"],
      "no-console": "error", // use the Homebridge logger instead
      "prefer-arrow-callback": "error",
      // describe() and it() from node:test return promises the test runner handles
      "@typescript-eslint/no-floating-promises": ["error", {
        allowForKnownSafeCalls: [{from: "package", package: "node:test", name: ["describe", "it"]}],
      }],
      "@stylistic/quotes": ["error", "double", {avoidEscape: true}],
      "@stylistic/indent": ["error", 2, {SwitchCase: 1}],
      "@stylistic/semi": ["error", "always"],
      "@stylistic/brace-style": "error",
      "@stylistic/comma-spacing": "error",
      "@stylistic/no-multi-spaces": ["error", {ignoreEOLComments: true}],
      "@stylistic/max-len": ["error", 140],
      "@stylistic/member-delimiter-style": "error",
      "@stylistic/lines-between-class-members": ["error", "always", {exceptAfterSingleLine: true}],
    },
  },
  {
    files: ["eslint.config.mjs"],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
