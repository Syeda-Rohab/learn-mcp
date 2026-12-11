import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/tenancy/**/*.test.ts", "test/events/**/*.test.ts"],
    environment: "node",
  },
});
