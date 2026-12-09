/**
 * executeReadOnlyQuery 事务顺序回归测试：SET LOCAL 只在事务内生效，
 * 必须先 BEGIN READ ONLY 再设置 statement_timeout / search_path（否则二者均被忽略）。
 */
import { describe, expect, it, vi } from "vitest";

const queries = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost:5432/test" } }));
vi.mock("pg", () => ({
  Pool: class {
    on() { return this; }
    async connect() {
      return {
        query: async (sql: string) => {
          queries.push(sql);
          return { rows: [{ n: 1 }], fields: [{ name: "n" }] };
        },
        release: () => undefined,
      };
    }
    async end() { /* 空实现 */ }
  },
}));

import { executeReadOnlyQuery } from "@/lib/server/connectors/postgres";

describe("executeReadOnlyQuery", () => {
  it("先开启只读事务，再设置超时与 search_path，最后执行查询", async () => {
    await executeReadOnlyQuery("postgresql://localhost:5432/test", "SELECT 1 AS n", { schema: "data", timeoutMs: 20_000 });
    expect(queries.slice(0, 4)).toEqual([
      "BEGIN READ ONLY",
      "SET LOCAL statement_timeout = 20000",
      'SET LOCAL search_path = "data", public',
      "SELECT 1 AS n",
    ]);
    expect(queries[4]).toBe("COMMIT");
  });
});
