import type { Logger } from "pino";
import { getMcpTools, callMcpTool } from "../mcp/client.js";
import { fetchWithRetry } from "./request.js";
import { AppError } from "../errors.js";
import { getConfig, type LlmProviderConfig } from "../config.js";

/** Spoken replies are capped so one answer cannot ramble on TTS. */
const MAX_VOICE_RESPONSE_TOKENS = 200;

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: any[];
}

export interface StreamReplyOptions {
  prompt?: string;
  history?: ChatMessage[];
  onDelta?: (delta: string) => void;
  onPartial?: (fullText: string) => void;
  onFinal: (fullText: string) => void;
  onFirstToken?: () => void;
  onToolCall?: (toolName: string, args: Record<string, unknown>, result: string) => void;
  onError: (err: Error) => void;
  signal?: AbortSignal;
  log: Logger;
  userId?: string;
}

const MAX_TOOL_ROUNDS = 3;

function resolveLlmConfig(): LlmProviderConfig {
  const config = getConfig();
  // Startup validation guarantees the selected provider config is complete;
  // this branch is defensive and unreachable with valid configuration.
  const selected = config.llmProvider === "groq" ? config.groq : config.openai;
  if (selected === undefined) {
    throw new AppError({
      code: "llm_unavailable",
      message: "Language model provider is not configured on the server.",
      retryable: false,
      statusCode: 503,
      component: "llm",
    });
  }
  return selected;
}

export async function streamAssistantReply({
  prompt,
  history = [],
  onDelta,
  onPartial,
  onFinal,
  onFirstToken,
  onToolCall,
  onError,
  signal,
  log,
  userId,
}: StreamReplyOptions): Promise<void> {
  const { apiKey, baseUrl, model } = resolveLlmConfig();

  const systemMessage: ChatMessage = {
    role: "system",
    content:
      "You are a friendly, natural-sounding voice assistant. Your responses are spoken aloud to the user via text-to-speech. Keep answers short and conversational (1-2 sentences max). Never use markdown, asterisks, bullet points, or lists — only plain spoken words. Never say you cannot speak or that you are text-only. You have tools for weather, time, and reminders — use them when relevant.",
  };

  const messages: ChatMessage[] = [systemMessage, ...history];
  if (prompt) {
    messages.push({ role: "user", content: prompt });
  }

  const tools = await getMcpTools();

  async function runStream(msgs: ChatMessage[]): Promise<{
    hasToolCalls: boolean;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
    fullText: string;
  }> {
    const { response, dispose } = await fetchWithRetry(
      `${baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        signal,
        body: JSON.stringify({
          model,
          temperature: 0.7,
          max_tokens: MAX_VOICE_RESPONSE_TOKENS,
          stream: true,
          tools,
          tool_choice: "auto",
          messages: msgs,
        }),
      },
      {
        provider: "LLM",
        timeoutMs: getConfig().llmRequestTimeoutMs,
        signal,
        log,
      }
    );

    if (!response.body) {
      dispose();
      throw new AppError({
        code: "llm_error",
        message: "LLM response body was empty.",
        retryable: true,
        component: "llm",
      });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let fullText = "";
    let isFirstToken = true;

    const toolCallsMap = new Map<number, { id: string; name: string; arguments: string }>();

    try {
      while (true) {
        if (signal?.aborted) break;

        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed === "data: [DONE]") continue;
          if (!trimmed.startsWith("data:")) continue;

          const payload = trimmed.slice(5).trim();
          if (!payload) continue;

          try {
            const parsed = JSON.parse(payload) as {
              choices?: Array<{
                delta?: {
                  content?: string;
                  tool_calls?: Array<{
                    index: number;
                    id?: string;
                    function?: { name?: string; arguments?: string };
                  }>;
                };
                finish_reason?: string;
              }>;
            };

            const choice = parsed.choices?.[0];
            const deltaContent = choice?.delta?.content;
            const deltaToolCalls = choice?.delta?.tool_calls;

            if (deltaToolCalls && Array.isArray(deltaToolCalls)) {
              for (const tc of deltaToolCalls) {
                const idx = tc.index ?? 0;
                const existing = toolCallsMap.get(idx) ?? { id: "", name: "", arguments: "" };
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.name += tc.function.name;
                if (tc.function?.arguments) existing.arguments += tc.function.arguments;
                toolCallsMap.set(idx, existing);
              }
            }

            if (typeof deltaContent === "string" && deltaContent.length > 0) {
              if (isFirstToken) {
                isFirstToken = false;
                onFirstToken?.();
              }
              fullText += deltaContent;
              onDelta?.(deltaContent);
              onPartial?.(fullText);
            }
          } catch (err) {
            log.warn(
              { errorName: err instanceof Error ? err.name : "unknown" },
              "Skipping malformed LLM stream chunk"
            );
          }
        }
      }

      const toolCalls = Array.from(toolCallsMap.values()).filter((t) => t.name.length > 0);
      return {
        hasToolCalls: toolCalls.length > 0,
        toolCalls,
        fullText,
      };
    } finally {
      reader.releaseLock();
      dispose();
    }
  }

  try {
    let round = 0;
    let finalText = "";

    while (round <= MAX_TOOL_ROUNDS) {
      const pass = await runStream(messages);
      if (signal?.aborted) return;

      if (!pass.hasToolCalls || round === MAX_TOOL_ROUNDS) {
        finalText = pass.fullText.trim();
        break;
      }

      round += 1;
      log.info({ toolCount: pass.toolCalls.length, round }, "LLM invoked voice tools");

      const normalizedToolCalls = pass.toolCalls.map((tc, index) => ({
        id: tc.id || `call_${Date.now()}_${round}_${index}`,
        name: tc.name,
        arguments: tc.arguments,
      }));

      messages.push({
        role: "assistant",
        content: pass.fullText || undefined,
        tool_calls: normalizedToolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.arguments,
          },
        })),
      });

      for (const tc of normalizedToolCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = tc.arguments ? (JSON.parse(tc.arguments) as Record<string, unknown>) : {};
        } catch {
          parsedArgs = {};
        }

        let toolResult: string;
        try {
          toolResult = await callMcpTool(tc.name, parsedArgs, { signal, context: { userId } });
        } catch (toolErr) {
          if (signal?.aborted) return;
          const reason = toolErr instanceof Error ? toolErr.message : "tool execution failed";
          log.warn({ tool: tc.name, reason }, "Voice tool failed; returning graceful fallback to LLM");
          toolResult = `Tool ${tc.name} is temporarily unavailable (${reason}). Apologize briefly and answer without it.`;
        }

        onToolCall?.(tc.name, parsedArgs, toolResult);

        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: toolResult,
        });
      }
    }

    onFinal(finalText);
  } catch (err) {
    if (signal?.aborted) {
      log.info("LLM stream aborted");
      return;
    }
    const error = err instanceof Error ? err : new Error("LLM provider request failed");
    onError(error);
  }
}
