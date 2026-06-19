import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";

const SCRIPT_DIR = join(import.meta.dir, "..");
const EXPECTED_DIR = join(SCRIPT_DIR, "expected");
const SETUP_SQL_PATH = join(SCRIPT_DIR, "scripts", "setup.sql");

// Must match the cleaning in scripts/generate-expected.sh
// awk 'NR > 3 && !/^\+/' | sed 's/^| //' | sed 's/ |$//' | sed '/colSet:/d' | sed '/tableId:/d' | sed 's/[[:space:]]*$//'
function cleanPlan(raw: string): string {
  return raw
    .split("\n")
    .filter((_line, idx) => idx >= 3) // NR > 3
    .filter((line) => !line.startsWith("+")) // !/^\+/
    .map((line) => line.replace(/^\| /, "").replace(/ \|$/, "")) // strip borders
    .filter((line) => !line.includes("colSet:") && !line.includes("tableId:")) // remove var ids
    .map((line) => line.trimEnd()) // sed 's/[[:space:]]*$//'
    .join("\n");
}

async function runDoltSql(sql: string, cwd: string): Promise<string> {
  const tmpFile = join(cwd, `_tmp_${Bun.nanoseconds()}.sql`);
  await writeFile(tmpFile, sql, "utf-8");
  try {
    const proc = Bun.spawnSync(["dolt", "sql"], {
      cwd,
      stdin: Bun.file(tmpFile),
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    if (!proc.success) {
      throw new Error(`dolt sql failed: ${stderr}`);
    }
    return stdout;
  } finally {
    await rm(tmpFile, { force: true });
  }
}

async function runExplain(sql: string, cwd: string): Promise<string> {
  const raw = await runDoltSql(sql, cwd);
  return cleanPlan(raw);
}

const INNER = [
  "SELECT o.id, o.region, o.product, o.amount, c.name AS customer",
  "FROM orders o",
  "JOIN customers c ON o.region = c.region AND o.id = c.id",
].join("\n");

describe("Dolt predicate pushdown: SELECT vs INSERT...SELECT", () => {
  let repoDir: string;

  beforeAll(async () => {
    repoDir = await mkdtemp(join(tmpdir(), "pushdown-repro-"));
    const proc = Bun.spawnSync(["dolt", "init"], { cwd: repoDir });
    if (!proc.success) throw new Error("dolt init failed: " + proc.stderr.toString());
    const setup = await readFile(SETUP_SQL_PATH, "utf-8");
    const result = await runDoltSql(setup, repoDir);
  });

  afterAll(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  it("SELECT pushes predicate through the derived table wrapper", async () => {
    const query = [
      "EXPLAIN FORMAT=TREE",
      `SELECT * FROM (${INNER}) AS sub`,
      "WHERE sub.region = 'West';",
    ].join("\n");

    const actual = await runExplain(query, repoDir);
    const expected = await readFile(
      join(EXPECTED_DIR, "select-explain.txt"),
      "utf-8"
    );

    // Filter must be INSIDE SubqueryAlias → pushed to o.region (not sub.region)
    expect(actual).toContain("o.region = 'West'");
    expect(actual).not.toContain("sub.region = 'West'");

    // Filter should appear after SubqueryAlias in the plan tree
    const filterIdx = actual.indexOf("Filter");
    const subqueryIdx = actual.indexOf("SubqueryAlias");
    expect(filterIdx).toBeGreaterThan(subqueryIdx);

    expect(actual).toBe(expected);
  });

  it("INSERT...SELECT loses predicate pushdown", async () => {
    const query = [
      "EXPLAIN FORMAT=TREE",
      `INSERT INTO summary SELECT * FROM (${INNER}) AS sub`,
      "WHERE sub.region = 'West';",
    ].join("\n");

    const actual = await runExplain(query, repoDir);
    const expected = await readFile(
      join(EXPECTED_DIR, "insert-explain.txt"),
      "utf-8"
    );

    // Filter must be OUTSIDE SubqueryAlias → wraps on sub.region
    expect(actual).toContain("sub.region = 'West'");
    expect(actual).not.toContain("o.region = 'West'");

    // Filter should appear BEFORE SubqueryAlias (it wraps, not pushed)
    const filterIdx = actual.indexOf("Filter");
    const subqueryIdx = actual.indexOf("SubqueryAlias");
    expect(subqueryIdx).toBeGreaterThan(filterIdx);

    expect(actual).toBe(expected);
  });

  it("the output files document the structural difference", async () => {
    // Stronger structural assertion: the INSERT plan nests the filter
    // on the OUTSIDE of the SubqueryAlias; the SELECT plan pushes it inside.
    // This is the qualitative difference the output files capture.
    const [insertPlan, selectPlan] = await Promise.all([
      readFile(join(EXPECTED_DIR, "insert-explain.txt"), "utf-8"),
      readFile(join(EXPECTED_DIR, "select-explain.txt"), "utf-8"),
    ]);

    // INSERT plan has Filter wrapping SubqueryAlias
    expect(insertPlan).toMatch(/Filter\n.*sub\.region.*\n.*SubqueryAlias/s);

    // SELECT plan has SubqueryAlias wrapping Filter
    expect(selectPlan).toMatch(/SubqueryAlias[\s\S]*Filter\n.*o\.region/s);
  });
});
