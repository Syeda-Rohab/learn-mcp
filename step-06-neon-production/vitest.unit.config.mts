import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/sales.unit.test.ts"],
    environment: "node",
  },
});
