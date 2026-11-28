/**
 * Simulates VS Code agent-mode rapid-fire requests to test the
 * request queue, tool capping, and 429 backoff improvements.
 */
import { callGeminiBackend } from "./src/proxy/gemini-oauth-backend.js";
import { freshAccessToken } from "./src/providers/refresh.js";
import { prisma } from "./src/db/client.js";
import { loadConfig } from "./src/config.js";

const config = loadConfig();

async function getToken() {
  const cred = await prisma.providerCredential.findFirst({
    where: { provider: "gemini", status: "active", revokedAt: null },
  });
  if (!cred) throw new Error("No active Gemini credential");
  const token = await freshAccessToken(cred, config.tokenEncryptionKey);
  return { token, projectId: cred.projectId ?? "" };
}

// Generate 100 dummy tools (simulating VS Code agent mode)
function makeTools(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    type: "function",
    function: {
      name: `vscode_tool_${i}`,
      description: `VS Code built-in tool number ${i}. Handles file operations, code analysis, debugging, refactoring, and test assistance for the development workflow.`,
      parameters: {
        type: "object",
        properties: {
          input: { type: "string", description: "The input parameter for this tool operation" },
          filePath: { type: "string", description: "Path to the file to operate on" },
          options: {
            type: "object",
            properties: {
              flag1: { type: "boolean" },
              flag2: { type: "string" },
              recursive: { type: "boolean" },
              maxDepth: { type: "number" },
            },
          },
        },
        required: ["input"],
      },
    },
  }));
}

async function test(label: string, fn: () => Promise<void>) {
  const start = Date.now();
  try {
    await fn();
    console.log(`✅ ${label} (${Date.now() - start}ms)`);
  } catch (error) {
    console.log(`❌ ${label} (${Date.now() - start}ms): ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main() {
  const { token, projectId } = await getToken();
  console.log("Token obtained. Running tests...\n");

  // Test 1: Simple request (like playground)
  await test("Simple request (no tools, no stream)", async () => {
    const result = await callGeminiBackend(token, projectId, {
      model: "gemini-3.8-flash",
      messages: [{ role: "user", content: "say hello in 3 words" }],
      reasoning_effort: "medium",
    });
    if (result.status !== 200) throw new Error(`Status ${result.status}: ${JSON.stringify(result.errorBody)}`);
    console.log(`   Response: "${result.completion!.content.slice(0, 80)}"`);
  });

  // Test 2: Request with 100 tools (VS Code style, non-streaming)
  await test("100 tools, non-streaming (tool cap should kick in)", async () => {
    const result = await callGeminiBackend(token, projectId, {
      model: "gemini-3.8-flash",
      messages: [{ role: "user", content: "What tools do you have? Just say how many." }],
      reasoning_effort: "medium",
      tools: makeTools(100),
    });
    if (result.status !== 200) throw new Error(`Status ${result.status}: ${JSON.stringify(result.errorBody)}`);
    console.log(`   Response: "${result.completion!.content.slice(0, 120)}"`);
  });

  // Test 3: Streaming with 135 tools (VS Code agent mode)
  await test("135 tools, streaming (VS Code agent mode)", async () => {
    const deltas: string[] = [];
    const result = await callGeminiBackend(token, projectId, {
      model: "gemini-3.8-flash",
      messages: [{ role: "user", content: "say OK" }],
      reasoning_effort: "medium",
      tools: makeTools(135),
      stream: true,
    }, (delta) => deltas.push(delta));
    if (result.status !== 200) throw new Error(`Status ${result.status}: ${JSON.stringify(result.errorBody)}`);
    console.log(`   Streamed ${deltas.length} deltas, content: "${result.completion!.content.slice(0, 80)}"`);
  });

  // Test 4: Rapid-fire burst (3 requests as fast as possible, simulating agent loop)
  console.log("\n--- Burst test: 3 sequential requests (agent loop simulation) ---");
  for (let i = 0; i < 3; i++) {
    await test(`Burst request ${i + 1}/3`, async () => {
      const result = await callGeminiBackend(token, projectId, {
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: `Burst test ${i + 1}: say OK` }],
        reasoning_effort: "medium",
        tools: makeTools(80),
        stream: true,
      });
      if (result.status !== 200) throw new Error(`Status ${result.status}: ${JSON.stringify(result.errorBody)}`);
      console.log(`   Response: "${result.completion!.content.slice(0, 60)}"`);
    });
  }

  // Test 5: Parallel requests (worst case: 2 concurrent calls)
  console.log("\n--- Parallel test: 2 concurrent requests ---");
  const start = Date.now();
  const [r1, r2] = await Promise.all([
    callGeminiBackend(token, projectId, {
      model: "gemini-3.8-flash",
      messages: [{ role: "user", content: "Parallel test A: say hello" }],
      reasoning_effort: "medium",
      tools: makeTools(50),
    }),
    callGeminiBackend(token, projectId, {
      model: "gemini-3.8-flash",
      messages: [{ role: "user", content: "Parallel test B: say world" }],
      reasoning_effort: "medium",
      tools: makeTools(50),
    }),
  ]);
  console.log(`Parallel results (${Date.now() - start}ms):`);
  console.log(`  A: status=${r1.status} content="${r1.completion?.content.slice(0, 60)}"`);
  console.log(`  B: status=${r2.status} content="${r2.completion?.content.slice(0, 60)}"`);
  if (r1.status !== 200 || r2.status !== 200) console.log("  ⚠️ One or both parallel requests failed!");
  else console.log("  ✅ Both parallel requests succeeded!");

  console.log("\n=== All tests complete ===");
  process.exit();
}

main().catch((e) => { console.error(e); process.exit(1); });
