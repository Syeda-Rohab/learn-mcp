import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "test/tenancy/**/*.test.ts",
      "test/events/**/*.test.ts",
      "test/security/**/*.test.ts",
    ],
    environment: "node",
  },
});
