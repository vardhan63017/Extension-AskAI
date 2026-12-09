import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {
  EXPLANATION_SCHEMA,
  generateExplanation,
  getPublicErrorMessage,
  isOpenRouterApiKeyConfigured,
  MODELS,
} from "./server.js";

const root = new URL("..", import.meta.url);
const manifestPath = new URL("manifest.json", root);
const packagePath = new URL("backend/package.json", root);

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
const contentScript = fs.readFileSync(new URL("content.js", root), "utf8");
const backgroundScript = fs.readFileSync(
  new URL("background.js", root),
  "utf8",
);

test("extension has localhost access permission", () => {
  assert.ok(Array.isArray(manifest.host_permissions));
  assert.ok(manifest.host_permissions.includes("http://localhost:3000/*"));
  assert.equal(manifest.background?.service_worker, "background.js");
  assert.match(contentScript, /chrome\.runtime\s*\.\s*sendMessage/);
  assert.doesNotMatch(contentScript, /fetch\s*\(/);
  assert.match(backgroundScript, /chrome\.runtime\.onMessage/);
  assert.match(backgroundScript, /fetchWithTimeout\(BACKEND_URL/);
});

test("content script resolves callback-based extension messages", async () => {
  let sentMessage;
  const context = {
    chrome: {
      runtime: {
        sendMessage(message, callback) {
          sentMessage = message;
          callback({ answer: "ready" });
        },
      },
    },
    document: { addEventListener() {} },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(contentScript, context);

  const result = await context.sendRuntimeMessage(
    { type: "explain-selected-text" },
    new AbortController().signal,
    100,
  );

  assert.deepEqual(sentMessage, { type: "explain-selected-text" });
  assert.deepEqual({ ...result }, { answer: "ready" });
});

test("content script reports background connection errors and times out", async () => {
  const context = {
    chrome: {
      runtime: {
        lastError: { message: "Receiving end does not exist." },
        sendMessage(_message, callback) {
          callback(undefined);
        },
      },
    },
    document: { addEventListener() {} },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(contentScript, context);

  await assert.rejects(
    context.sendRuntimeMessage({}, new AbortController().signal, 100),
    /Receiving end does not exist/,
  );
  context.chrome.runtime.lastError = undefined;
  context.chrome.runtime.sendMessage = () => {};
  await assert.rejects(
    context.sendRuntimeMessage({}, new AbortController().signal, 5),
    /request timed out/i,
  );
});

test("backend package points to the actual server entry", () => {
  assert.equal(pkg.main, "server.js");
});

test("backend uses a supported OpenRouter model list", () => {
  assert.deepEqual(MODELS, ["particle-ai/particle-1:free", "nvidia/nemotron-3.5-super-vl:free", "nvidia/nemotron-3.5-lightning:free"]);
});

test("OpenRouter API key configuration accepts opaque key formats", () => {
  assert.equal(isOpenRouterApiKeyConfigured("key.with.dots"), true);
  assert.equal(isOpenRouterApiKeyConfigured("   "), false);
  assert.equal(isOpenRouterApiKeyConfigured(undefined), false);
});

test("OpenRouter uses a schema-constrained JSON response", async () => {
  const expected = {
    definition: "World means the Earth or all people and places.",
    example: "Earth is one world.",
    realWorldExample: "People around the world share the same planet.",
    howItWorks: [],
    applications: [],
    advantages: [],
    limitations: [],
    deepDive: "The word can refer to the planet or human society.",
  };
  let request;
  const client = {
    chat: {
      completions: {
        async create(options) {
          request = options;
          return { choices: [{ message: { content: JSON.stringify(expected) } }] };
        },
      },
    },
  };

  const answer = await generateExplanation("world", client);

  assert.deepEqual(answer, expected);
  assert.equal(request.max_tokens, 1536);
  assert.equal(request.temperature, 0.5);
  assert.equal(request.response_format.type, "json_object");
  assert.deepEqual(request.extra_body, { reasoning: { effort: "none" } });
  assert.deepEqual(EXPLANATION_SCHEMA.required, [
    "definition",
    "example",
    "realWorldExample",
    "howItWorks",
    "applications",
    "advantages",
    "limitations",
    "deepDive",
  ]);
  assert.match(request.messages[0].content, /world/);
  assert.deepEqual(Object.keys(answer), EXPLANATION_SCHEMA.required);
});

test("markdown-fenced JSON output is parsed and normalized", async () => {
  const expected = {
    definition: "World means the Earth or all people and places.",
    example: "Earth is one world.",
    realWorldExample: "People around the world share the same planet.",
    howItWorks: [],
    applications: [],
    advantages: [],
    limitations: [],
    deepDive: "The word can refer to the planet or human society.",
  };
  const client = {
    chat: {
      completions: {
        async create() {
          return {
            choices: [
              {
                message: {
                  content: "```json\n" + JSON.stringify(expected) + "\n```",
                },
              },
            ],
          };
        },
      },
    },
  };

  assert.deepEqual(await generateExplanation("world fenced", client), expected);
});

test("invalid structured output is retried", async () => {
  const expected = {
    definition: "Plants use sunlight to make food.",
    example: "A leaf uses sunlight to make sugar.",
    realWorldExample: "Crops grow by using sunlight, water, and air.",
    howItWorks: ["Step one.", "Step two.", "Step three.", "Step four."],
    applications: ["Growing food."],
    advantages: ["It stores energy."],
    limitations: ["It depends on light."],
    deepDive: "The process stores energy in chemical bonds.",
  };
  let calls = 0;
  const client = {
    chat: {
      completions: {
        async create() {
          calls += 1;
          return {
            choices: [{ message: { content: calls === 1 ? "not JSON" : JSON.stringify(expected) } }],
          };
        },
      },
    },
  };

  assert.deepEqual(
    await generateExplanation("Photosynthesis", client),
    expected,
  );
  assert.equal(calls, 2);
});

test("panel renders explanation headings in the requested order", () => {
  const headings = [
    "📌 Selected",
    "📖 Simple Definition",
    "💡 Example",
    "🌍 Real-World Example",
    "⚙️ How It Works",
    "📱 Applications",
    "⭐ Advantages",
    "⚠️ Limitations",
    "🔍 Deep Dive",
  ];
  let previousIndex = -1;

  for (const heading of headings) {
    const index = contentScript.indexOf(heading);
    assert.ok(
      index > previousIndex,
      `${heading} should follow the previous heading`,
    );
    previousIndex = index;
  }
});

test("quota exhaustion does not produce fabricated fallback content", async () => {
  let calls = 0;
  const client = {
    chat: {
      completions: {
        async create() {
          calls += 1;
          throw Object.assign(
            new Error("Rate limit exceeded"),
            { status: 429 },
          );
        },
      },
    },
  };

  await assert.rejects(
    generateExplanation("Plants convert sunlight into energy.", client),
    /Rate limit exceeded/,
  );
  assert.equal(calls, 1);
});

test("quota failures return a clear user-facing message without API details", () => {
  const message = getPublicErrorMessage(
    Object.assign(new Error("private provider details"), { status: 429 }),
  );

  assert.match(message, /daily usage limit/i);
  assert.doesNotMatch(message, /private provider details|API key/i);
});

test("temporary provider outages return a clear user-facing message", () => {
  const message = getPublicErrorMessage(
    Object.assign(new Error("temporary provider details"), { status: 503 }),
  );

  assert.match(message, /temporarily busy/i);
  assert.doesNotMatch(message, /temporary provider details|API key/i);
});
