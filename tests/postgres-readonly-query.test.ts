/**
 * executeReadOnlyQuery 事务顺序回归测试：SET LOCAL 只在事务内生效，
 * 必须先 BEGIN READ ONLY 再设置 statement_timeout / search_path（否则二者均被忽略）。
 * 另覆盖 date 列解析：须为 YYYY-MM-DD 字符串，不得经 JS Date 偏移成前一天。
 */
import { describe, expect, it, vi } from "vitest";

type TypedQuery = { text: string; types?: { getTypeParser: (oid: number, format?: string) => (raw: string) => unknown } };

const queries = vi.hoisted(() => [] as string[]);
/** 模拟库端返回：字段 OID + 原始文本，按 pg 的方式用查询级 types 解析 */
const dbResult = vi.hoisted(() => ({
  fields: [{ name: "n", dataTypeID: 23 }] as Array<{ name: string; dataTypeID: number }>,
  raw: ["1"] as string[],
}));
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost:5432/test" } }));
vi.mock("pg", async (importOriginal) => ({
  types: (await importOriginal<typeof import("pg")>()).types,
  Pool: class {
    on() { return this; }
    async connect() {
      return {
        query: async (query: string | TypedQuery) => {
          queries.push(typeof query === "string" ? query : query.text);
          if (typeof query === "string") return { rows: [], fields: [] };
          const { types: defaults } = await import("pg");
          const types = (query.types ?? defaults) as NonNullable<TypedQuery["types"]>;
          const row = Object.fromEntries(dbResult.fields.map((f, i) =>
            [f.name, types.getTypeParser(f.dataTypeID, "text")(dbResult.raw[i]!)]));
          return { rows: [row], fields: dbResult.fields };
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

  it("date / date[] 列原样返回 YYYY-MM-DD，timestamp / timestamptz 仍为 Date", async () => {
    // 固定 UTC+8：默认解析在该时区会把 2026-12-01 序列化成 2026-11-30T16:00:00.000Z
    vi.stubEnv("TZ", "Asia/Shanghai");
    try {
      dbResult.fields = [
        { name: "d", dataTypeID: 1082 },
        { name: "ds", dataTypeID: 1182 },
        { name: "ts", dataTypeID: 1114 },
        { name: "tz", dataTypeID: 1184 },
        { name: "n", dataTypeID: 23 },
      ];
      dbResult.raw = ["2026-12-01", "{2026-12-01,NULL,2026-12-21}", "2026-12-01 00:00:00", "2026-12-01 00:00:00+08", "7"];
      const { rows } = await executeReadOnlyQuery("postgresql://localhost:5432/test", "SELECT 1");
      expect(rows[0]!.ts).toBeInstanceOf(Date);
      expect(rows[0]!.tz).toBeInstanceOf(Date);
      expect(JSON.parse(JSON.stringify(rows[0]))).toEqual({
        d: "2026-12-01",
        ds: ["2026-12-01", null, "2026-12-21"],
        ts: "2026-11-30T16:00:00.000Z",
        tz: "2026-11-30T16:00:00.000Z",
        n: 7,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
