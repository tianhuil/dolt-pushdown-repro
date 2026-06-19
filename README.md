# Dolt Predicate Pushdown Bug: INSERT…SELECT Loses Outer WHERE Pushdown

## Problem

When a predicate is applied to an outer wrapper in an `INSERT…SELECT`, Dolt's query
optimizer **fails to push the predicate into the derived table** — even though the
identical `SELECT` does push it down.

### Demonstration

The pattern from our earlier analysis:

```sql
SELECT * FROM (<complex-view>) AS sub WHERE sub.region = 'West';           -- pushes down
INSERT INTO dest SELECT * FROM (<complex-view>) AS sub WHERE sub.region = 'West';  -- does NOT push down
```

The two query plans (`EXPLAIN FORMAT=TREE`) tell the story:

### SELECT: predicate pushed into the join

```
SubqueryAlias
 └─ Project
     └─ LookupJoin
         ├─ TableAlias(c)
         └─ Filter                                ← PUSHED DOWN
             ├─ (o.region = 'West')
             └─ TableAlias(o) → IndexedTableAccess(orders)
```

The `Filter (o.region = 'West')` is inside the `LookupJoin`, applied **before** the index
lookup on `orders`. Only rows matching one region are fetched.

### INSERT…SELECT: predicate wraps the entire derived table

```
Insert
 └─ Project
     └─ Filter                                    ← OUTSIDE the subquery
         ├─ (sub.region = 'West')
         └─ SubqueryAlias
             └─ Project
                 └─ LookupJoin
                     ├─ TableAlias(c)
                     └─ TableAlias(o) → IndexedTableAccess(orders)  ← no regional filter
```

The `Filter (sub.region = 'West')` wraps **around** the `SubqueryAlias`. The entire join
is evaluated for **all regions**, every row is materialized, and only then is the filter
applied.

## The Quadratic Cost

With N partitions (conferences) and M active ones refreshed per run:

| Variant | Cost per refresh | Total per run |
|---------|:-:|:-:|
| With pushdown | O(N) filtered rows | O(M × N_filtered) |
| Without pushdown | O(all N) full-materialized rows | O(M × N) = O(N²) when M ≈ N |

Every refresh evaluates the full view for **all** partitions and then discards the rows
that don't match. If you have 13 conferences and refresh 6 active ones, that's
6 × 13 = 78 materializations when only 6 are needed. Adding one more conference adds
**6 more** wasted materializations per run, not 1.

The measured impact in our pipeline:

- Single-partition `SELECT`: **0.29 s** (correctly filtered at scan)
- Single-partition `INSERT…SELECT`: **23 s** (materializes 13× more rows than needed)
- Per-wave total (6 partitions): **~80 s → ~0.29 s × 6 = 1.7 s** with fix, a **45×** ratio

## The Fix

Push the filter to where the driving rows are read:

```sql
-- Instead of wrapping the view:
INSERT INTO dest SELECT * FROM view AS v WHERE v.partition = ?;

-- Push the predicate into the driving table:
INSERT INTO dest
SELECT ... FROM driving_table WHERE partition = ?
JOIN ...
```

For windowed views, the filter must go into the source CTE, not the final `WHERE`:
the window function prevents late-stage pushdown through it.

## Running the Repro

```bash
# Generate expected EXPLAIN outputs
pnpm run generate-expected

# Run the test
pnpm run test
```

The test verifies that:
1. The SELECT plan contains `Filter` **after** `SubqueryAlias` in the tree → pushdown works
2. The INSERT…SELECT plan contains `Filter` **before** `SubqueryAlias` → pushdown is lost
3. The cleaned EXPLAIN output matches the saved expected files exactly
