import { randomUUID } from "node:crypto";
import type { CreateElicitationRequest, CreateElicitationResponse, ElicitationContentValue } from "@agentclientprotocol/sdk/unstable";
import type { V3StreamPart } from "../aisdk/types.ts";

interface Option { label: string; description?: string; value: string }
interface Question {
  key: string;
  otherKey?: string;
  question: string;
  options: Option[];
  multiple: boolean;
}
interface Pending {
  scope: symbol;
  sessionID?: string;
  formID?: string;
  permissionID?: string;
  questions: Question[];
  settle: (response: CreateElicitationResponse) => void;
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function extractChoices(value: Record<string, unknown>): Option[] {
  const schema = isPlainRecord(value.items) ? value.items : value;
  const choices = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(choices)) {
    return choices.flatMap((item) => isPlainRecord(item) && typeof item.const === "string"
      ? [{ value: item.const, label: typeof item.title === "string" ? item.title : item.const,
          description: typeof item.description === "string" ? item.description : undefined }]
      : []);
  }
  return Array.isArray(schema.enum)
    ? schema.enum.flatMap((val) => typeof val === "string" ? [{ value: val, label: val }] : [])
    : [];
}
function parseElicitationQuestions(params: CreateElicitationRequest): Question[] | undefined {
  if (params.mode !== "form") return;
  if (!isPlainRecord(params.requestedSchema) || !isPlainRecord(params.requestedSchema.properties)) return;
  const properties = params.requestedSchema.properties;
  const questions: Question[] = [];
  const consumed = new Set<string>();
  for (const [key, property] of Object.entries(properties)) {
    if (!isPlainRecord(property) || key.endsWith("_other")) continue;
    const choices = extractChoices(property);
    if (!choices.length || new Set(choices.map((o) => o.label)).size !== choices.length) return;
    const otherKey = `${key}_other`;
    const other = properties[otherKey];
    if (other && (!isPlainRecord(other) || other.type !== "string")) return;
    consumed.add(key);
    if (other) consumed.add(otherKey);
    questions.push({
      key, otherKey: other ? otherKey : undefined,
      question: typeof property.title === "string" ? property.title : params.message,
      options: choices, multiple: property.type === "array",
    });
  }
  // Do not accept a partial schema and silently discard fields we cannot render.
  if (!questions.length || Object.keys(properties).some((key) => !consumed.has(key))) return;
  return questions;
}

/** Keep the provider stream open while core concurrently executes its native question tool. */
export class QuestionToolBridge {
  private readonly pending = new Map<string, Pending>();

  async handle(
    params: CreateElicitationRequest,
    enqueue: (part: V3StreamPart) => void,
    scope: symbol,
    sessionID?: string,
  ): Promise<CreateElicitationResponse> {
    const questions = parseElicitationQuestions(params);
    if (!questions) return { action: "decline" };
    const callId = `agy-question-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const settle = (response: CreateElicitationResponse) => {
        if (!this.pending.delete(callId)) return;
        resolve(response);
      };
      this.pending.set(callId, { questions, scope, sessionID, settle });
      try {
        enqueue({
          type: "tool-call", toolCallId: callId, toolName: "question",
          input: JSON.stringify({ questions: questions.map((q, i) => ({
            question: q.question, header: `Question ${i + 1}`,
            options: q.options.map(({ label, description }) => ({ label, description: description ?? "" })),
            multiple: q.multiple, custom: !!q.otherKey,
          })) }),
          providerExecuted: false,
        });
      } catch (error) {
        this.pending.delete(callId);
        reject(error);
      }
    });
  }

  private find(data: unknown): Pending | undefined {
    if (!isPlainRecord(data) || typeof data.id !== "string") return;
    const entry = this.pending.get(data.id);
    if (entry?.sessionID && data.sessionID !== entry.sessionID) return;
    return entry;
  }

  onToolSuccess(data: unknown): void {
    const entry = this.find(data);
    if (!entry || !isPlainRecord(data)) return;
    const answers = isPlainRecord(data.metadata) ? data.metadata.answers : undefined;
    if (!Array.isArray(answers) || answers.length !== entry.questions.length) {
      entry.settle({ action: "cancel" });
      return;
    }
    const content: Record<string, ElicitationContentValue> = {};
    for (const [i, q] of entry.questions.entries()) {
      const selected: unknown = answers[i];
      if (!Array.isArray(selected) || selected.some((v) => typeof v !== "string")) {
        entry.settle({ action: "cancel" });
        return;
      }
      const known = selected.flatMap((label) => q.options.filter((o) => o.label === label).map((o) => o.value));
      const typed = selected.filter((label) => !q.options.some((o) => o.label === label));
      if ((!q.multiple && known.length > 1) || typed.length > 1 || (typed.length && !q.otherKey)) {
        entry.settle({ action: "cancel" });
        return;
      }
      // Empty selection is skipped, never an implicit first-option selection.
      if (known.length) content[q.key] = q.multiple ? known : known[0]!;
      if (q.otherKey && typed.length) content[q.otherKey] = typed[0] as string;
    }
    entry.settle({ action: "accept", content });
  }

  onToolFailed(data: unknown): void {
    this.find(data)?.settle({ action: "cancel" });
  }

  onFormCreated(data: unknown): void {
    if (!isPlainRecord(data) || !isPlainRecord(data.form)) return;
    const form = data.form;
    const tool = isPlainRecord(form.metadata) && isPlainRecord(form.metadata.tool) ? form.metadata.tool : undefined;
    if (!tool || typeof tool.id !== "string" || typeof form.id !== "string") return;
    const entry = this.pending.get(tool.id);
    if (entry && (!entry.sessionID || entry.sessionID === form.sessionID)) entry.formID = form.id;
  }

  // Core's no-message question cancellation is only published as a failed tool
  // after this provider stream ends. Observe the form cancellation to unblock it.
  onFormCancelled(data: unknown): void {
    if (!isPlainRecord(data) || typeof data.id !== "string") return;
    for (const entry of this.pending.values()) {
      if (entry.formID === data.id && (!entry.sessionID || entry.sessionID === data.sessionID)) {
        entry.settle({ action: "cancel" });
      }
    }
  }

  // Permission rejection happens before form.created and may end the step without
  // publishing session.tool.failed until the provider stream finishes.
  onPermissionAsked(data: unknown): void {
    if (!isPlainRecord(data) || typeof data.id !== "string") return;
    const source = isPlainRecord(data.source) ? data.source : undefined;
    if (!source || source.type !== "tool" || typeof source.id !== "string") return;
    const entry = this.pending.get(source.id);
    if (entry && (!entry.sessionID || entry.sessionID === data.sessionID)) {
      entry.permissionID = data.id;
    }
  }

  onPermissionReplied(data: unknown): void {
    if (!isPlainRecord(data) || typeof data.requestID !== "string" || data.reply !== "reject") return;
    for (const entry of this.pending.values()) {
      if (entry.permissionID === data.requestID && (!entry.sessionID || entry.sessionID === data.sessionID)) {
        entry.settle({ action: "cancel" });
      }
    }
  }

  cancelSession(sessionID: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.sessionID === sessionID) entry.settle({ action: "cancel" });
    }
  }

  cancel(scope: symbol): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.scope === scope) entry.settle({ action: "cancel" });
    }
  }

  cancelAll(): void {
    for (const entry of [...this.pending.values()]) {
      entry.settle({ action: "cancel" });
    }
  }
}
