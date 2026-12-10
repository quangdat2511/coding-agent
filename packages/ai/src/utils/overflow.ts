// Text patterns adapted from Pi `packages/ai/src/utils/overflow.ts` @ 00ba0b0.
// Copyright (c) 2026 Earendil Inc.
// MIT License
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

export interface OverflowErrorInput {
  message: string;
  httpStatus?: number;
  code?: string;
  metadata?: Record<string, unknown>;
}

const OVERFLOW_PATTERNS: readonly RegExp[] = [
  /prompt (?:is )?too long/i, // Anthropic token overflow
  /\brequest_too_large\b/i, // Anthropic request byte-size overflow (HTTP 413)
  /decoded body exceeds \d+ bytes/i, // OpenCode Go request byte-size limit (HTTP 400)
  /prompt exceeds max length/i, // z.ai CN endpoint token overflow
  /context window exceeded/i, // LiteLLM pre-call check
  /input is too long for requested model/i, // Amazon Bedrock
  /exceeds the context window/i, // OpenAI (Completions & Responses API)
  /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i, // OpenAI-compatible proxies (LiteLLM)
  /input token count.*exceeds the maximum/i, // Google (Gemini)
  /maximum prompt length is \d+/i, // xAI (Grok)
  /reduce the length of the messages/i, // Groq
  /maximum context length is \d+ tokens/i, // OpenRouter (most backends)
  /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i, // OpenRouter/Poolside
  /input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i, // Together AI
  /exceeds the limit of \d+/i, // GitHub Copilot
  /exceeds the available context size/i, // llama.cpp server
  /greater than the context length/i, // LM Studio
  /context window exceeds limit/i, // MiniMax
  /exceeded model token limit/i, // Kimi For Coding
  /too large for model with \d+ maximum context length/i, // Mistral
  /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i, // DS4 server
  /model_context_window_exceeded/i, // z.ai non-standard finish_reason surfaced as error text
  /prompt too long; exceeded (?:max )?context length/i, // Ollama explicit overflow error
  /range of input length should be/i, // DashScope / Qwen Token Plan
  /context[_ ]length[_ ]exceeded/i, // Generic fallback
  /too many tokens/i, // Generic fallback
  /token limit exceeded/i, // Generic fallback
  /^(?:[\w -]+ API error \(?413\)?:|413(?:\s|:|$))/i, // Generic HTTP 413
];

const NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /^(Throttling error|Service unavailable):/i, // AWS Bedrock non-overflow errors
  /rate limit/i, // Generic rate limiting
  /too many requests/i, // Generic HTTP 429 style
];

/**
 * Classify whether a provider refusal or mid-stream error represents a context overflow.
 */
export function isContextOverflowError(input: OverflowErrorInput): boolean {
  if (input.httpStatus === 429) {
    return false;
  }

  if (NON_OVERFLOW_PATTERNS.some((pattern) => pattern.test(input.message))) {
    return false;
  }

  // Structured fields first
  if (input.metadata?.error_type === "context_length_exceeded") {
    return true;
  }
  if (input.code === "context_length_exceeded") {
    return true;
  }
  if (
    input.httpStatus === 413 &&
    (input.code === "request_too_large" || /request_too_large/i.test(input.message))
  ) {
    return true;
  }

  // Text patterns from Pi's overflow.ts
  return OVERFLOW_PATTERNS.some((pattern) => pattern.test(input.message));
}
