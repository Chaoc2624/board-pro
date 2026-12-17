// Minimal ambient typings for Node's built-in test runner so `bun test`, `orca plugin test`,
// and `bunx tsc --noEmit` all succeed without touching repository-level tsconfig or package files.

declare module 'node:test' {
  export type TestFn = () => void | Promise<void>
  export function describe(name: string, fn: () => void): void
  export function test(name: string, fn: TestFn): void
  export function it(name: string, fn: TestFn): void
}

declare module 'node:assert/strict' {
  interface StrictAssert {
    (value: unknown, message?: string | Error): asserts value
    ok(value: unknown, message?: string | Error): asserts value
    equal<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T
    strictEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T
    notEqual(actual: unknown, expected: unknown, message?: string | Error): void
    deepEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T
    notDeepEqual(actual: unknown, expected: unknown, message?: string | Error): void
    fail(message?: string | Error): never
  }
  const assert: StrictAssert
  export default assert
}
