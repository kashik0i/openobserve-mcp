import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "$schema": new URL("./src/config/schema.ts", import.meta.url).pathname } },
  test: {
    environment: "node",
    globals: false,
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    testTimeout: 5000,
  },
});
