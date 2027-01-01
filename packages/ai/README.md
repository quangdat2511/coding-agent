# @coding-agent/ai

A unified abstraction layer for interacting with LLMs. This package standardizes the APIs of various LLM providers, providing a consistent interface for managing conversation history and receiving real-time responses through event streaming

## Installation

This package is designed for internal use within the `coding-agent` ecosystem

```json
{
  "dependencies": {
    "@coding-agent/ai": "workspace:*"
  }
}
```

## Quick Start

The following example demonstrates the fundamental workflow: initializing a provider collection, preparing a conversation context, and using the `stream` method to receive real-time updates

```typescript
import { createProviderDirectory, type Context } from "@coding-agent/ai";

// 1. Initialize the collection of built-in providers (OpenAI, Google, ...)
const models = createProviderDirectory();

// 2. Retrieve a specific model by provider ID and model ID
const model = models.getModel("openai", "gpt-4o");
if (!model) throw new Error("Model not found!");

// 3. Initialize the Context
const context: Context = {
  systemPrompt: "You are a helpful coding assistant.",
  messages: [
    {
      role: "user",
      content: [{ type: "text", text: "Hello, could you write a hello world function in TypeScript?" }]
    }
  ]
};

// 4. Start streaming
const stream = models.stream(model, context);

// 5. Iterate through the stream events
for await (const event of stream) {
  switch (event.type) {
    case "content_block_delta":
      if (event.delta.type === "text_delta") {
        // Output the text chunks in real-time
        process.stdout.write(event.delta.text);
      }
      break;

    case "turn_end":
      console.log(`\n[Finished. Stop reason: ${event.message.finishReason.reason}]`);
      break;

    case "error":
      console.error(`\n[Error occurred]: ${event.error.message}`);
      break;
  }
}

// 6. Once finished, retrieve the final message and append it to the context for future turns
const finalMessage = await stream.result();
context.messages.push(finalMessage);
```

## Key Interfaces & Types

These types are exported from `@coding-agent/ai` to ensure type safety across the project

### 1. `Context` and `Message`

The standard structure for passing conversation history to the model.

```typescript
export interface Context {
  systemPrompt?: string;
  messages: Message[];
  tools?: readonly ToolDeclaration[];
}

export type Message = UserMessage | AssistantMessage;

export interface UserMessage {
  role: "user";
  content: string | (TextBlock | ToolResultBlock)[];
}

export interface AssistantMessage {
  role: "assistant";
  content: (TextBlock | ReasoningBlock | ToolCallBlock)[];
  model: string;
  finishReason: FinishReason;
  usage?: Usage;
}
```

### 2. `ModelStream` and `ModelStreamEvent`

When calling `models.stream()`, the returned object is a structural `ModelStream` (`AsyncIterable<ModelStreamEvent> & { result(): Promise<AssistantMessage> }`). It emits the following event sequence:

- **`stream_start`**: Emitted when stream output begins.
- **`content_block_start`**: Emitted at the start of a content block with `index` and the initial `block`.
- **`content_block_delta`**: Emitted with chunk deltas (`text_delta`, or `reasoning_delta` with `streamReasoning`).
- **`content_block_stop`**: Emitted when a content block finishes.
- **`turn_delta`**: Emitted with incremental `usage` and/or `finishReason`.
- **`turn_end`**: Emitted at turn completion with the final, complete `AssistantMessage`.
- **`error`**: Emitted with `{ message: string, code?: string, httpStatus?: number }` if a mid-stream or request error occurs. `httpStatus` carries the last HTTP status when Chat Completions, Anthropic Messages, or Google GenerateContent refuses a request before the stream opens. It is absent for errors inside a successful HTTP stream. The rejection from `.result()` also carries that status when available.

The completed Assistant Message on `turn_end` holds the Reasoning Blocks that can be kept. With `streamReasoning` on, readable reasoning also streams like text: `content_block_start`, its `reasoning_delta` pieces, then `content_block_stop`. Encrypted, redacted and empty blocks send no events, so a block `index` can be missing from the stream. The other way around, reasoning can stream and still be missing from the completed message: a Claude block without a Provider Signature, or a Chat Completions reply that was cut off. When a Chat Completions block has `reasoning_details`, the completed message keeps only their text.

### 3. `ToolDeclaration`

Tool definitions use TypeBox 1.x schemas:

```typescript
import { Type } from "typebox";

const tool: ToolDeclaration = {
  name: "get_weather",
  description: "Get current weather for a location",
  parameters: Type.Object({
    location: Type.String(),
  }),
};
```

### 4. `ProviderDirectory` and `Provider`

`ProviderDirectory` is used to manage and initialize multiple AI APIs.

- **`Provider`**: The interface representing a specific platform (e.g., OpenAI, Anthropic). Each Provider has an `.auth` property for credentials, a `getModels()` function to list supported models, and its own `stream()` implementation returning `ModelStream`.
- **`ProviderDirectory`**: Acts as a registry holding all available providers.

```typescript
// Built-in providers include: openai, google, anthropic, openrouter, xai, opencode
const models = createProviderDirectory(); 

// Registering a custom provider
models.setProvider(myCustomProvider);

// Getting a reference to a specific provider
const provider = models.getProvider("anthropic");
```

### 5. `StreamOptions`

Optional parameters passed when initiating a stream.

```typescript
export interface StreamOptions {
  temperature?: number;
  maxTokens?: number;
  apiKey?: string | Promise<string | undefined>;
  baseURL?: string;
  headers?: Record<string, string>;
  maxRetries?: number;
  signal?: AbortSignal;
  // Honoured only where the model declares parallelToolCallControl.
  parallelToolCalls?: boolean;
  // Asks for readable reasoning and streams it. Off by default.
  streamReasoning?: boolean;
}

// Usage:
models.stream(model, context, { temperature: 0.7, maxTokens: 1000 });
```

`streamReasoning` asks only the Claude and Gemini models that the Model Catalog marks with `readableReasoning`. It streams the readable reasoning of any other model that sends some, such as those of OpenRouter, OpenCode Go and Custom Providers. OpenAI and xAI reasoning is still dropped. Gemini can report reasoning tokens and still send no readable reasoning.

With the switch on, a Custom Provider on `chat_completions` also reads reasoning from a field named `reasoning`, which servers such as Ollama and vLLM send. Each chunk gives one field: `reasoning_content` if it is not empty, else `reasoning`, so a server that sends the same text in both shows it once. A Reasoning Block from the `reasoning` field has `textField: "reasoning"` and goes back to a Custom Provider under that name. OpenRouter and OpenCode Go get it as `reasoning_content` when the model id is the same. A block without `textField` goes back as `reasoning_content`. `reasoning_details` still wins over both. OpenRouter and OpenCode Go do not read the `reasoning` field.

`examples/reasoning-tool-loop.ts` runs a live tool loop with the switch on. `examples/reasoning-tool-loop.ts custom <base URL> <model>` runs it against a Custom Provider without a key, for example Ollama at `http://localhost:11434/v1`.

### 6. Declarative Custom Providers

You can instantiate custom endpoints (Ollama, vLLM, DeepSeek, custom OpenAI or Anthropic compatible proxies) declaratively from in-memory configuration objects:

```typescript
import { createCustomProvider, createProviderDirectory } from "@coding-agent/ai";

// Create custom provider pointing to a proxy endpoint with environment variable resolution
const customProvider = createCustomProvider({
  id: "deepseek",
  name: "DeepSeek API",
  variant: "chat_completions",
  baseUrl: "https://api.deepseek.com",
  apiKeyEnv: "DEEPSEEK_API_KEY",
  models: [
    { id: "deepseek-chat", name: "DeepSeek V3" },
    { id: "deepseek-reasoner", name: "DeepSeek R1" },
  ],
});

// Or an Anthropic-compatible proxy with declared Model Cost (USD per 1M tokens)
const anthropicProxy = createCustomProvider({
  id: "anthropic-proxy",
  variant: "messages",
  baseUrl: "https://proxy.example.com",
  apiKeyEnv: "PROXY_API_KEY",
  models: [
    {
      id: "claude-sonnet-5",
      // All four Model Cost keys are required when cost is present; omit cost to leave unpriced
      cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    },
  ],
});

// Or unauthenticated local runner (e.g. Ollama or vLLM)
// If the local runner endpoint does not support parallel tool call control fields,
// override capabilities: { parallelToolCallControl: false } on the model.
const localOllama = createCustomProvider({
  id: "ollama",
  variant: "chat_completions",
  baseUrl: "http://localhost:11434/v1",
  models: [
    {
      id: "llama3",
      capabilities: { parallelToolCallControl: false },
    },
  ],
});

// Register into ProviderDirectory
const directory = createProviderDirectory();
directory.setProvider(customProvider);
directory.setProvider(anthropicProxy);
directory.setProvider(localOllama);
```

Each model can optionally declare `cost` (`{ input, output, cacheRead, cacheWrite }` in USD per 1M
tokens, finite numbers `>= 0`); omitting `cost` leaves the model unpriced (`model.cost === undefined`).
Declared rates flow through `ProviderDirectory.getModel()` onto `Model.cost`. Both `messages` and
`chat_completions` compute `usage.cost` from declared Model Cost on normalized Usage.
The built-in Google `generate_content` adapter likewise computes Usage Cost from catalog Model Cost.
OpenRouter and OpenCode also keep `usage.cost` from the wire as `totalFromProvider`, including `0`
and totals for models without Model Cost; OpenCode's `opencode.list_cost` stays in `raw`.
`ProviderDirectory.setProvider` replaces any previously registered provider
matching the same `id`; built-in provider catalogs have no separate Model Cost override option.

Both `chat_completions` and `messages` Custom Providers report `httpStatus` for HTTP refusals before the stream opens.


## Running Examples

A runnable streaming example is available under `examples/stream.ts`. It demonstrates real-time completions across supported providers:

```bash
# Run with auto-detected provider or default
bun run example

# Or specify provider, model, and custom prompt
bun run example google gemini-3.6-flash "Explain TypeScript advantages"
bun run example openai gpt-4o "Explain monorepo architecture"

# Run custom provider example (e.g. local Ollama / vLLM / custom proxy)
bun run example:custom
bun run example:custom http://localhost:11434/v1 llama3 "Explain event loop"
```

## Conformance Test Suite & Fixture Recording

`packages/ai` includes a recorded-fixture conformance test suite under `tests/conformance.test.ts`. This suite tests all provider adapters against pre-recorded SSE (Server-Sent Events) fixtures to guarantee that every adapter conforms to the `ModelResponseStream` contract without making live network calls or consuming API credits.

### Fixture Locations

Fixtures are stored under `packages/ai/tests/fixtures/<family>/`:
- `anthropic/`: Fixtures for Anthropic Messages API.
- `openai/`: Fixtures for OpenAI Chat Completions-compatible streaming.
- `openrouter/`: Fixtures for the OpenRouter provider (Chat Completions-compatible).
- `google/`: Fixtures for Google's `generate_content` API.
- `xai/`: Fixtures for providers delivering whole tool arguments (e.g. xAI).
- `opencode/`: Fixtures recorded from the OpenCode Go gateway with
  `examples/opencode-record-fixtures.ts`. The text and usage values of `text-streaming.txt` and
  `usage-totals.txt` are edited to the values the shared cases assert, and
  `tool-call-malformed-args.txt` is hand-written.

Each family provides standard test scenarios:
- `text-streaming.txt`: Basic streaming text chunks.
- `tool-call.txt`: Complete tool call with JSON arguments.
- `tool-call-malformed-args.txt`: Tool call with invalid JSON arguments (verifies raw preservation).
- `finish-reason-length.txt` / `finish-reason-max-tokens.txt`: Max tokens finish reason.
- `usage-totals.txt`: Token usage reporting.

`anthropic/` and `google/` also hold `reasoning-asked.txt` and `reasoning-not-asked.txt`, recorded with `streamReasoning` on and off for `tests/stream-reasoning.test.ts`.

### Refreshing Fixtures

To record or update a fixture:
1. Make a live streaming request outside CI using `curl -N --raw` or by using `withCapturingFixtureFetch` / a local fetch interceptor.
2. Save the raw wire SSE output into the appropriate `.txt` file in `packages/ai/tests/fixtures/<family>/`.
3. Verify that the conformance suite passes:
   ```bash
   bun test tests/conformance.test.ts
   ```


