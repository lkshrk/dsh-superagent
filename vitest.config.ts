import { defineConfig } from 'vitest/config'
// Share one React instance across DSH client packages and tests.
export default defineConfig({ resolve: { dedupe: ['react', 'react-dom'] }, test: { setupFiles: ['tests/fixtures/sqlite.ts'], include: ['tests/**/*.spec.{ts,tsx}'] } })
