import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "test/unit/**/*.test.ts",
      "test/integration/**/*.test.ts",
      "test/tenancy/**/*.test.ts",
      "test/events/**/*.test.ts",
      "test/security/**/*.test.ts",
    ],
    environment: "node",
  },
});
