// Event stream adapted from Pi `packages/ai/src/utils/event-stream.ts` @ ae9450dc.
// Copyright (c) 2025 Mario Zechner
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

import type { AssistantMessage, ModelStreamEvent } from "../types.ts";

export class EventStream<T, R = T> implements AsyncIterable<T> {
  private queue: T[] = [];
  private waiting: ((value: IteratorResult<T>) => void)[] = [];
  private done = false;
  private settled = false;
  private finalResultPromise: Promise<R>;
  private resolveFinalResult!: (result: R) => void;
  private rejectFinalResult!: (reason?: unknown) => void;
  private isComplete: (event: T) => boolean;
  private extractResult: (event: T) => R;

  constructor(isComplete: (event: T) => boolean, extractResult: (event: T) => R) {
    this.isComplete = isComplete;
    this.extractResult = extractResult;
    this.finalResultPromise = new Promise((resolve, reject) => {
      this.resolveFinalResult = (result: R) => {
        this.settled = true;
        resolve(result);
      };
      this.rejectFinalResult = (reason?: unknown) => {
        this.settled = true;
        reject(reason);
      };
    });
    // Prevent unhandled promise rejection if finalResultPromise rejects
    // but the consumer only consumes the stream via async iteration without calling .result()
    this.finalResultPromise.catch(() => {});
  }

  push(event: T): void {
    if (this.done) return;

    if (this.isComplete(event)) {
      this.done = true;
      try {
        this.resolveFinalResult(this.extractResult(event));
      } catch (err) {
        this.rejectFinalResult(err);
      }
    }

    const waiter = this.waiting.shift();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      this.queue.push(event);
    }
  }

  end(result?: R): void {
    this.done = true;
    if (result !== undefined) {
      if (!this.settled) {
        this.resolveFinalResult(result);
      }
    } else if (!this.settled) {
      this.rejectFinalResult(new Error("Stream ended without a terminal message"));
    }
    while (this.waiting.length > 0) {
      const waiter = this.waiting.shift();
      if (waiter) {
        waiter({ value: undefined, done: true });
      }
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.queue.length > 0) {
        yield this.queue.shift() as T;
      } else if (this.done) {
        return;
      } else {
        const result = await new Promise<IteratorResult<T>>((resolve) =>
          this.waiting.push(resolve),
        );
        if (result.done) return;
        yield result.value;
      }
    }
  }

  result(): Promise<R> {
    return this.finalResultPromise;
  }
}

export class ModelEventStream extends EventStream<ModelStreamEvent, AssistantMessage> {
  constructor() {
    super(
      (event) => event.type === "turn_end" || event.type === "error",
      (event) => {
        if (event.type === "turn_end") {
          return event.message;
        }
        if (event.type === "error") {
          const error = new Error(event.error.message);
          if (event.error.httpStatus !== undefined) {
            Object.assign(error, { httpStatus: event.error.httpStatus });
          }
          throw error;
        }
        throw new Error("Unexpected event type for final result");
      },
    );
  }
}

export function createModelEventStream(): ModelEventStream {
  return new ModelEventStream();
}
