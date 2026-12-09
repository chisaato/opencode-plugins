export type V3FinishUnified =
  | "stop"
  | "length"
  | "content-filter"
  | "tool-calls"
  | "error"
  | "other";

export interface V3FinishReason {
  unified: V3FinishUnified;
  raw: string | undefined;
}

export interface V3Usage {
  inputTokens: {
    total: number | undefined;
    noCache: number | undefined;
    cacheRead: number | undefined;
    cacheWrite: number | undefined;
  };
  outputTokens: {
    total: number | undefined;
    text: number | undefined;
    reasoning: number | undefined;
  };
}

export interface V3TextPart {
  type: "text";
  text: string;
}

export interface V3ReasoningPart {
  type: "reasoning";
  text: string;
}

export interface V3FilePart {
  type: "file";
  filename?: string;
  data: Uint8Array | string | URL;
  mediaType: string;
}

export interface V3ToolCallPart {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  input: unknown;
  providerExecuted?: boolean;
}

export interface V3ToolResultPart {
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  output: {
    type: string;
    value?: unknown;
  };
}

export interface V3ToolApprovalResponsePart {
  type: "tool-approval-response";
  approvalId: string;
  approved: boolean;
}

export type V3PromptMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: Array<V3TextPart | V3FilePart> }
  | {
      role: "assistant";
      content: Array<
        V3TextPart | V3FilePart | V3ReasoningPart | V3ToolCallPart | V3ToolResultPart
      >;
    }
  | { role: "tool"; content: Array<V3ToolResultPart | V3ToolApprovalResponsePart> };

export type V3Prompt = Array<V3PromptMessage>;

export type V3Content =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool-call";
      toolCallId: string;
      toolName: string;
      input: string;
      providerExecuted?: boolean;
    }
  | {
      type: "tool-result";
      toolCallId: string;
      toolName: string;
      result: string | Record<string, unknown>;
      isError?: boolean;
    };

export type V3StreamPart =
  | { type: "stream-start"; warnings: Array<Record<string, unknown>> }
  | { type: "text-start"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  | { type: "reasoning-start"; id: string }
  | { type: "reasoning-delta"; id: string; delta: string }
  | { type: "reasoning-end"; id: string }
  | {
      type: "tool-input-start";
      id: string;
      toolName: string;
      providerExecuted?: boolean;
    }
  | { type: "tool-input-delta"; id: string; delta: string }
  | { type: "tool-input-end"; id: string }
  | {
      type: "tool-call";
      toolCallId: string;
      toolName: string;
      input: string;
      providerExecuted?: boolean;
    }
  | {
      type: "tool-result";
      toolCallId: string;
      toolName: string;
      result: string | Record<string, unknown>;
      isError?: boolean;
    }
  | { type: "finish"; usage: V3Usage; finishReason: V3FinishReason }
  | { type: "error"; error: unknown };

export interface V3GenerateResult {
  content: Array<V3Content>;
  finishReason: V3FinishReason;
  usage: V3Usage;
  warnings: Array<Record<string, unknown>>;
}

export interface V3CallOptions {
  prompt: V3Prompt;
  headers?: Record<string, string | undefined>;
  abortSignal?: AbortSignal;
  providerOptions?: Record<string, unknown>;
}
