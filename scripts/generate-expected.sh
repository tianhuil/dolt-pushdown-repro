#!/bin/bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_DIR"

# Fresh init
rm -rf .dolt
dolt init

# Load setup
dolt sql < scripts/setup.sql

# Helper: clean EXPLAIN output for deterministic comparison
# Strips table formatting, colSet, tableId, and trailing whitespace
clean_plan() {
  awk 'NR > 3 && !/^\+/' \
    | sed 's/^| //' \
    | sed 's/ |$//' \
    | sed '/colSet:/d' \
    | sed '/tableId:/d' \
    | sed 's/[[:space:]]*$//'
}

INNER="SELECT o.id, o.region, o.product, o.amount, c.name AS customer
FROM orders o
JOIN customers c ON o.region = c.region AND o.id = c.id"

SELECT_QUERY="EXPLAIN FORMAT=TREE
SELECT * FROM ($INNER) AS sub
WHERE sub.region = 'West';"

INSERT_QUERY="EXPLAIN FORMAT=TREE
INSERT INTO summary
SELECT * FROM ($INNER) AS sub
WHERE sub.region = 'West';"

echo "=== Generating expected SELECT explain output ==="
echo "$SELECT_QUERY" | dolt sql 2>&1 | clean_plan > expected/select-explain.txt

echo "=== Generating expected INSERT explain output ==="
echo "$INSERT_QUERY" | dolt sql 2>&1 | clean_plan > expected/insert-explain.txt

echo "=== Done ==="
echo ""
echo "--- select-explain.txt ---"
cat expected/select-explain.txt
echo ""
echo "--- insert-explain.txt ---"
cat expected/insert-explain.txt
