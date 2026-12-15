const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const { performance } = require("perf_hooks");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const autocannon = require("autocannon");

const Users = require("../models/userModel");
const Messages = require("../models/messageModel");

const SEED_MESSAGE_COUNT = 100;
const DB_BENCH_TOTAL_MESSAGES = 20000;
const DB_BENCH_BATCH_SIZE = 2000;
const DB_BENCH_ITERATIONS = 30;
const DB_BENCH_SKIP = 15000;
const DB_BENCH_LIMIT = 20;
const EXPLAIN_RUNS = 5;

function extractPlanSummary(planNode) {
  const stages = [];
  let indexName = null;

  function walk(node) {
    if (!node) return;
    if (node.stage) stages.push(node.stage);
    if (node.indexName && !indexName) indexName = node.indexName;
    if (node.inputStage) walk(node.inputStage);
    if (Array.isArray(node.inputStages)) {
      for (const child of node.inputStages) walk(child);
    }
  }

  walk(planNode);
  return {
    stages: stages.join(" -> ") || "UNKNOWN",
    indexName: indexName || "NONE",
  };
}

async function runExplainStats(buildQuery, runs = EXPLAIN_RUNS) {
  let totalExecMs = 0;
  let lastStats = null;
  let planSummary = null;

  for (let i = 0; i < runs; i++) {
    const raw = await buildQuery().explain("executionStats");
    const doc = Array.isArray(raw) ? raw[0] : raw;
    if (!planSummary) {
      planSummary = extractPlanSummary(doc.queryPlanner?.winningPlan);
    }
    lastStats = doc.executionStats || {};
    totalExecMs += lastStats.executionTimeMillis || 0;
  }

  return {
    stages: planSummary.stages,
    indexName: planSummary.indexName,
    nReturned: lastStats.nReturned ?? 0,
    totalKeysExamined: lastStats.totalKeysExamined ?? 0,
    totalDocsExamined: lastStats.totalDocsExamined ?? 0,
    avgExecutionTimeMillis: totalExecMs / runs,
  };
}

function computeStats(latenciesMs) {
  const sorted = Float64Array.from(latenciesMs).sort();
  const n = sorted.length;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += sorted[i];
  }

  const percentile = (p) => {
    const idx = Math.min(n - 1, Math.ceil((p / 100) * n) - 1);
    return sorted[Math.max(0, idx)];
  };

  return {
    avg: sum / n,
    p50: percentile(50),
    p95: percentile(95),
  };
}

async function ensureUsers() {
  let users = await Users.find().limit(2).lean();
  if (users.length >= 2) {
    return users;
  }

  const ts = Date.now();
  const needed = 2 - users.length;
  for (let i = 0; i < needed; i++) {
    const created = await Users.create({
      username: `bench_user_${ts}_${i}`,
      email: `bench_${ts}_${i}@example.com`,
      password: "BenchmarkPassword123!",
    });
    users.push(created.toObject());
  }
  return users;
}

async function ensureCursorMessage(fromId, toId) {
  let messages = await Messages.find({ users: { $all: [fromId, toId] } })
    .sort({ _id: -1 })
    .limit(SEED_MESSAGE_COUNT)
    .lean();

  if (messages.length < 51) {
    const toInsert = [];
    const baseTime = Date.now() - SEED_MESSAGE_COUNT * 1000;
    for (let i = 0; i < SEED_MESSAGE_COUNT; i++) {
      const sender = i % 2 === 0 ? fromId : toId;
      toInsert.push({
        message: { text: `Benchmark pagination message #${i + 1}` },
        users: [fromId, toId],
        sender,
        createdAt: new Date(baseTime + i * 1000),
        updatedAt: new Date(baseTime + i * 1000),
      });
    }
    await Messages.insertMany(toInsert);
    messages = await Messages.find({ users: { $all: [fromId, toId] } })
      .sort({ _id: -1 })
      .limit(SEED_MESSAGE_COUNT)
      .lean();
  }

  return messages[0]._id.toString();
}

async function runDbPaginationBenchmark() {
  console.log("=== Section A: DB Query Benchmark (Cursor vs. Offset Deep Pagination) ===");

  const benchFromId = new mongoose.Types.ObjectId().toString();
  const benchToId = new mongoose.Types.ObjectId().toString();
  const baseTime = Date.now() - DB_BENCH_TOTAL_MESSAGES * 1000;

  try {
    console.log(
      `Seeding ${DB_BENCH_TOTAL_MESSAGES} messages in batches of ${DB_BENCH_BATCH_SIZE}...`
    );
    for (let offset = 0; offset < DB_BENCH_TOTAL_MESSAGES; offset += DB_BENCH_BATCH_SIZE) {
      const batch = new Array(DB_BENCH_BATCH_SIZE);
      for (let i = 0; i < DB_BENCH_BATCH_SIZE; i++) {
        const idx = offset + i;
        batch[i] = {
          message: { text: `DB bench msg #${idx + 1}` },
          users: [benchFromId, benchToId],
          sender: idx % 2 === 0 ? benchFromId : benchToId,
          createdAt: new Date(baseTime + idx * 1000),
          updatedAt: new Date(baseTime + idx * 1000),
        };
      }
      await Messages.insertMany(batch, { ordered: false });
    }

    await Messages.syncIndexes();
    console.log("Indexes synced ({ users: 1, _id: -1 }).");

    const pivot = await Messages.find({ users: { $all: [benchFromId, benchToId] } })
      .sort({ _id: -1 })
      .skip(DB_BENCH_SKIP - 1)
      .limit(1)
      .select("_id")
      .lean();

    if (!pivot.length) {
      throw new Error("Failed to locate deep-page cursor pivot.");
    }
    const deepCursor = pivot[0]._id;

    const cursorExplain = await runExplainStats(() =>
      Messages.find({
        users: { $all: [benchFromId, benchToId] },
        _id: { $lt: deepCursor },
      })
        .sort({ _id: -1 })
        .limit(DB_BENCH_LIMIT)
    );

    const offsetExplain = await runExplainStats(() =>
      Messages.find({ users: { $all: [benchFromId, benchToId] } })
        .sort({ _id: -1 })
        .skip(DB_BENCH_SKIP)
        .limit(DB_BENCH_LIMIT)
    );

    const keyReductionRatio =
      cursorExplain.totalKeysExamined > 0
        ? offsetExplain.totalKeysExamined / cursorExplain.totalKeysExamined
        : 0;
    const keyReductionPct =
      offsetExplain.totalKeysExamined > 0
        ? ((offsetExplain.totalKeysExamined - cursorExplain.totalKeysExamined) /
            offsetExplain.totalKeysExamined) *
          100
        : 0;

    console.log(`\nMongoDB explain("executionStats") Comparison (avg over ${EXPLAIN_RUNS} runs):`);
    console.log("  Cursor Query (_id < cursor, limit 20):");
    console.log(`    stages: ${cursorExplain.stages} | indexName: ${cursorExplain.indexName}`);
    console.log(
      `    nReturned: ${cursorExplain.nReturned} | totalKeysExamined: ${cursorExplain.totalKeysExamined} | totalDocsExamined: ${cursorExplain.totalDocsExamined}`
    );
    console.log(
      `    server-side executionTimeMillis (avg): ${cursorExplain.avgExecutionTimeMillis.toFixed(2)} ms`
    );
    console.log(`  Offset Query (.skip(${DB_BENCH_SKIP}).limit(${DB_BENCH_LIMIT})):`);
    console.log(`    stages: ${offsetExplain.stages} | indexName: ${offsetExplain.indexName}`);
    console.log(
      `    nReturned: ${offsetExplain.nReturned} | totalKeysExamined: ${offsetExplain.totalKeysExamined} | totalDocsExamined: ${offsetExplain.totalDocsExamined}`
    );
    console.log(
      `    server-side executionTimeMillis (avg): ${offsetExplain.avgExecutionTimeMillis.toFixed(2)} ms`
    );
    console.log(
      `  Key-Scan Reduction: ${keyReductionRatio.toFixed(2)}x (${keyReductionPct.toFixed(2)}% fewer keys examined)`
    );

    const cursorLatencies = new Float64Array(DB_BENCH_ITERATIONS);
    const offsetLatencies = new Float64Array(DB_BENCH_ITERATIONS);

    for (let i = 0; i < DB_BENCH_ITERATIONS; i++) {
      const t0 = performance.now();
      await Messages.find({
        users: { $all: [benchFromId, benchToId] },
        _id: { $lt: deepCursor },
      })
        .sort({ _id: -1 })
        .limit(DB_BENCH_LIMIT)
        .lean();
      cursorLatencies[i] = performance.now() - t0;
    }

    for (let i = 0; i < DB_BENCH_ITERATIONS; i++) {
      const t0 = performance.now();
      await Messages.find({ users: { $all: [benchFromId, benchToId] } })
        .sort({ _id: -1 })
        .skip(DB_BENCH_SKIP)
        .limit(DB_BENCH_LIMIT)
        .lean();
      offsetLatencies[i] = performance.now() - t0;
    }

    const cursorStats = computeStats(cursorLatencies);
    const offsetStats = computeStats(offsetLatencies);
    const speedup = offsetStats.avg / cursorStats.avg;

    console.log(`\nCursor Query (_id < cursor, limit ${DB_BENCH_LIMIT}, ${DB_BENCH_ITERATIONS} runs):`);
    console.log(
      `  avg: ${cursorStats.avg.toFixed(3)} ms | p50: ${cursorStats.p50.toFixed(3)} ms | p95: ${cursorStats.p95.toFixed(3)} ms`
    );
    console.log(`Offset Query (.skip(${DB_BENCH_SKIP}).limit(${DB_BENCH_LIMIT}), ${DB_BENCH_ITERATIONS} runs):`);
    console.log(
      `  avg: ${offsetStats.avg.toFixed(3)} ms | p50: ${offsetStats.p50.toFixed(3)} ms | p95: ${offsetStats.p95.toFixed(3)} ms`
    );
    console.log(`Speedup Factor (Offset avg / Cursor avg): ${speedup.toFixed(2)}x\n`);
  } finally {
    const deleted = await Messages.deleteMany({
      users: { $all: [benchFromId, benchToId] },
    });
    console.log(`Cleaned up ${deleted.deletedCount} seeded DB benchmark messages.\n`);
  }
}

async function runHttpBench(label, url, token, bodyObj) {
  console.log(`--- ${label} ---`);
  const result = await autocannon({
    url,
    method: "POST",
    connections: 5,
    duration: 10,
    timeout: 10,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(bodyObj),
  });

  console.log(autocannon.printResult(result));

  const count2xx = result["2xx"] || 0;
  const countNon2xx = result.non2xx || 0;
  console.log(
    `HTTP Status Summary -> 2xx: ${count2xx}, non2xx: ${countNon2xx}, timeouts: ${result.timeouts}\n`
  );
  return result;
}

async function main() {
  if (!process.env.MONGO_URL) {
    throw new Error("MONGO_URL is not set in server/.env");
  }
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is not set in server/.env");
  }

  await mongoose.connect(process.env.MONGO_URL, {
    useNewUrlParser: true,
    useUnifiedTopology: true,
  });

  let fromId;
  let toId;
  let cursorId;
  let token;

  try {
    await runDbPaginationBenchmark();

    const [userA, userB] = await ensureUsers();
    fromId = userA._id.toString();
    toId = userB._id.toString();
    cursorId = await ensureCursorMessage(fromId, toId);

    token = jwt.sign(
      { id: fromId, username: userA.username },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );
  } finally {
    await mongoose.disconnect();
  }

  const port = process.env.PORT || 5000;
  const targetUrl =
    process.env.BENCH_URL || `http://localhost:${port}/api/messages/getmsg`;

  console.log(
    "=== Section B: HTTP Endpoint Benchmark (Page-1 LRUCache Hit vs. Uncached Cursor Fetch) ==="
  );
  console.log(`Target: POST ${targetUrl}`);
  console.log(`Users: from=${fromId}, to=${toId}, cursor=${cursorId}\n`);

  // 1 warmup POST (without cursor) to populate the backend LRUCache for page 1
  const warmupRes = await fetch(targetUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ from: fromId, to: toId }),
  });
  if (!warmupRes.ok) {
    throw new Error(`Warmup request failed with HTTP ${warmupRes.status}`);
  }
  await warmupRes.json();

  const cachedResult = await runHttpBench(
    "Page-1 Cached Requests (LRUCache Hit, no cursor)",
    targetUrl,
    token,
    { from: fromId, to: toId }
  );

  const uncachedResult = await runHttpBench(
    "Uncached Cursor Requests (MongoDB Query, with cursor)",
    targetUrl,
    token,
    { from: fromId, to: toId, cursor: cursorId }
  );

  const cachedAvg = cachedResult.latency.average;
  const uncachedAvg = uncachedResult.latency.average;
  const cachedP50Label =
    cachedResult.latency.p50 === 0 ? "< 1 ms p50" : `${cachedResult.latency.p50} ms p50`;
  const cachedReqSec = cachedResult.requests.average;
  const uncachedReqSec = uncachedResult.requests.average;
  const avgLatencySpeedup = cachedAvg > 0 ? uncachedAvg / cachedAvg : 0;
  const throughputSpeedup = uncachedReqSec > 0 ? cachedReqSec / uncachedReqSec : 0;

  console.log(
    `Cached (LRUCache Hit):   avg ${cachedAvg.toFixed(2)} ms (${cachedP50Label}) | ${cachedReqSec.toFixed(1)} req/s`
  );
  console.log(
    `Uncached (Cursor Query): avg ${uncachedAvg.toFixed(2)} ms (${uncachedResult.latency.p50} ms p50) | ${uncachedReqSec.toFixed(1)} req/s`
  );
  console.log(`Average Latency Speedup (Uncached avg / Cached avg): ${avgLatencySpeedup.toFixed(2)}x`);
  console.log(`Throughput Speedup (Cached req/s / Uncached req/s):  ${throughputSpeedup.toFixed(2)}x`);
}

main().catch((err) => {
  console.error("Pagination benchmark failed:", err);
  process.exit(1);
});
