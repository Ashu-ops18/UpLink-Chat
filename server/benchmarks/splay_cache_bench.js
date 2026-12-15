const path = require("path");
const { pathToFileURL } = require("url");
const { performance } = require("perf_hooks");

const NUM_CONVERSATIONS = 1000;
const WARMUP_LOOKUPS = 1000;
const NUM_LOOKUPS = 100000;
const ZIPF_EXPONENT = 1.1; // Skew parameter: higher = stronger hot-conversation locality

/**
 * Build a Zipfian CDF over `n` items (ranks 1..n) and return a sampler.
 */
function createZipfSampler(n, exponent) {
  const cdf = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += 1 / Math.pow(i + 1, exponent);
    cdf[i] = sum;
  }
  for (let i = 0; i < n; i++) {
    cdf[i] /= sum;
  }

  return function sampleIndex() {
    const r = Math.random();
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cdf[mid] < r) lo = mid + 1;
      else hi = mid;
    }
    return lo;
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
    p99: percentile(99),
  };
}

async function main() {
  const splayModuleUrl = pathToFileURL(
    path.resolve(__dirname, "../../public/src/utils/SplayTree.js")
  ).href;
  const { default: SplayTree } = await import(splayModuleUrl);

  // Generate synthetic conversation/contact objects matching SplayTree's expected shape
  const contacts = Array.from({ length: NUM_CONVERSATIONS }, (_, i) => ({
    _id: `conv_${String(i).padStart(5, "0")}`,
    username: `user_${i}`,
  }));
  const contactById = new Map(contacts.map((c) => [c._id, c]));

  // Pre-generate 100,000 Zipfian lookup keys so RNG overhead is excluded from timing
  const sampleZipf = createZipfSampler(NUM_CONVERSATIONS, ZIPF_EXPONENT);
  const zipfKeys = new Array(NUM_LOOKUPS);
  for (let i = 0; i < NUM_LOOKUPS; i++) {
    zipfKeys[i] = contacts[sampleZipf()]._id;
  }

  // Pre-generate 100,000 uniform/cold lookup keys
  const coldKeys = new Array(NUM_LOOKUPS);
  for (let i = 0; i < NUM_LOOKUPS; i++) {
    coldKeys[i] = contacts[Math.floor(Math.random() * NUM_CONVERSATIONS)]._id;
  }

  // Untimed JIT warmup pass (1,000 lookups) on a throwaway tree and linear scan
  const warmupTree = new SplayTree();
  for (let i = 0; i < WARMUP_LOOKUPS; i++) {
    const key = zipfKeys[i];
    if (warmupTree.access(key) === null) {
      const fallback = contactById.get(key);
      if (fallback) warmupTree.insert(fallback);
    }
    for (let j = 0; j < contacts.length; j++) {
      if (contacts[j]._id === coldKeys[i]) break;
    }
  }

  // 1. Benchmark SplayTree with Zipfian (hot-conversation) access pattern
  // Start with a cold cache so initial misses populate the tree and subsequent hits splay to root.
  const splayTree = new SplayTree();
  const zipfLatencies = new Float64Array(NUM_LOOKUPS);
  let hits = 0;
  let misses = 0;

  for (let i = 0; i < NUM_LOOKUPS; i++) {
    const key = zipfKeys[i];
    const t0 = performance.now();
    const node = splayTree.access(key);
    if (node !== null) {
      hits++;
    } else {
      misses++;
      const fallback = contactById.get(key);
      if (fallback) splayTree.insert(fallback);
    }
    zipfLatencies[i] = performance.now() - t0;
  }

  // 2. Benchmark cold/uncached lookups (linear scan without temporal locality caching)
  const coldLatencies = new Float64Array(NUM_LOOKUPS);
  for (let i = 0; i < NUM_LOOKUPS; i++) {
    const key = coldKeys[i];
    const t0 = performance.now();
    let found = null;
    for (let j = 0; j < contacts.length; j++) {
      if (contacts[j]._id === key) {
        found = contacts[j];
        break;
      }
    }
    coldLatencies[i] = performance.now() - t0;
    if (!found) throw new Error(`Unexpected missing contact: ${key}`);
  }

  const zipfStats = computeStats(zipfLatencies);
  const coldStats = computeStats(coldLatencies);
  const hitRate = (hits / NUM_LOOKUPS) * 100;
  const speedup = coldStats.avg / zipfStats.avg;

  console.log("=== Splay Tree Cache Benchmark (100,000 Lookups) ===");
  console.log(`Conversations: ${NUM_CONVERSATIONS} | Zipf exponent: ${ZIPF_EXPONENT}`);
  console.log(`Cache Hits: ${hits} | Cache Misses: ${misses} | Hit Rate: ${hitRate.toFixed(2)}%`);
  console.log("");
  console.log("Zipfian (SplayTree Hot-Conversation) Latency (ms):");
  console.log(`  avg: ${zipfStats.avg.toFixed(6)} ms`);
  console.log(`  p50: ${zipfStats.p50.toFixed(6)} ms`);
  console.log(`  p95: ${zipfStats.p95.toFixed(6)} ms`);
  console.log(`  p99: ${zipfStats.p99.toFixed(6)} ms`);
  console.log("");
  console.log("Cold / Uncached Lookup Latency (ms):");
  console.log(`  avg: ${coldStats.avg.toFixed(6)} ms`);
  console.log(`  p50: ${coldStats.p50.toFixed(6)} ms`);
  console.log(`  p95: ${coldStats.p95.toFixed(6)} ms`);
  console.log(`  p99: ${coldStats.p99.toFixed(6)} ms`);
  console.log("");
  console.log(`Speedup Factor (Cold avg / Zipfian avg): ${speedup.toFixed(2)}x`);
}

main().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
