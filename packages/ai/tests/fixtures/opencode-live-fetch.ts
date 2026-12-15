// Preloaded only by the offline tests of the live OpenCode Go example.
const fixture = process.env.CDA_369_FIXTURE;
let requests = 0;
const originalFetch = globalThis.fetch;

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    if (
      request.url !== "https://opencode.ai/inference/go/openai/v1/chat/completions" ||
      request.headers.get("authorization") !== "Bearer synthetic-opencode-key"
    ) {
      throw new Error("Unexpected OpenCode Go destination or credential");
    }
    const body = (await request.json()) as {
      model: string;
      thinking?: { type: string };
      reasoning_effort?: string;
      messages: { role: string; content?: string; reasoning_content?: string }[];
    };
    const message = body.messages.at(-1);
    const firstInLoop = message?.role === "user";
    const switched =
      firstInLoop &&
      body.model === "deepseek-v4.1-flash" &&
      body.messages.some(({ role }) => role === "assistant");

    if (switched && (fixture === "privacy" || fixture === "reasoning-required")) {
      return Response.json(
        {
          error: {
            code: "invalid_request_error",
            message:
              fixture === "privacy"
                ? "Model unavailable due to workspace privacy regions."
                : "The reasoning_content in thinking mode must be passed back to the API.",
          },
        },
        { status: 400 },
      );
    }

    const off = body.thinking?.type === "disabled";
    if (
      (off && body.reasoning_effort !== undefined) ||
      (body.thinking?.type === "enabled" && body.reasoning_effort !== "max")
    ) {
      throw new Error("Incorrect Thinking Level request");
    }
    const reasoning = `synthetic private reasoning for ${body.model}`;
    if (!firstInLoop && !off && body.messages.at(-2)?.reasoning_content !== reasoning) {
      throw new Error("Expected reasoning to accompany the Tool Result");
    }

    const prefix = /lookup-[a-f0-9]{8}-/.exec(message?.content ?? "")?.[0];
    const id = `gw-fixture-${++requests}`;
    const delta = firstInLoop
      ? {
          ...(!off && { reasoning_content: reasoning }),
          ...(off &&
            fixture === "ignores-off" && {
              reasoning_details: [
                { type: "reasoning.encrypted", index: 0, data: "signed-fixture" },
              ],
            }),
          tool_calls: [
            {
              index: 0,
              id,
              type: "function",
              function: {
                name: "lookup",
                arguments: JSON.stringify({ key: `${prefix}${fixture === "wrong-key" ? 21 : 23}` }),
              },
            },
          ],
        }
      : { content: message?.content };
    const chunks = [
      { id, choices: [{ delta, finish_reason: null }] },
      { id, choices: [{ delta: {}, finish_reason: firstInLoop ? "tool_calls" : "stop" }] },
    ];
    const data = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
    return new Response(`${data}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  },
  { preconnect: originalFetch.preconnect },
);
