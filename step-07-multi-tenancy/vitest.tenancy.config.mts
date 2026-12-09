import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/tenancy/**/*.test.ts"],
    environment: "node",
  },
});
