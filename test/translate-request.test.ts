import { test, expect, describe } from "bun:test";
import { anthropicToOpenAIRequest } from "../src/translate/anthropic-openai.js";
import type { AnthropicRequest } from "../src/core/anthropic.js";

describe("anthropicToOpenAIRequest", () => {
  test("hoists string system prompt to a system message", () => {
    const req: AnthropicRequest = {
      model: "x",
      max_tokens: 100,
      system: "You are helpful.",
      messages: [{ role: "user", content: "hi" }],
    };
    const out = anthropicToOpenAIRequest(req);
    expect(out.messages[0]).toEqual({ role: "system", content: "You are helpful." });
    expect(out.messages[1]).toEqual({ role: "user", content: "hi" });
    expect(out.max_tokens).toBe(100);
  });

  test("joins block-array system prompt", () => {
    const req: AnthropicRequest = {
      model: "x",
      max_tokens: 10,
      system: [
        { type: "text", text: "line1" },
        { type: "text", text: "line2" },
      ],
      messages: [{ role: "user", content: "hi" }],
    };
    const out = anthropicToOpenAIRequest(req);
    expect(out.messages[0]).toEqual({ role: "system", content: "line1\nline2" });
  });

  test("maps assistant tool_use to OpenAI tool_calls", () => {
    const req: AnthropicRequest = {
      model: "x",
      max_tokens: 10,
      messages: [
        { role: "user", content: "weather?" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "let me check" },
            { type: "tool_use", id: "tu_1", name: "get_weather", input: { city: "NYC" } },
          ],
        },
      ],
    };
    const out = anthropicToOpenAIRequest(req);
    const assistant = out.messages[1]!;
    expect(assistant.role).toBe("assistant");
    expect(assistant.content).toBe("let me check");
    expect(assistant.tool_calls).toHaveLength(1);
    expect(assistant.tool_calls![0]).toMatchObject({
      id: "tu_1",
      type: "function",
      function: { name: "get_weather", arguments: JSON.stringify({ city: "NYC" }) },
    });
  });

  test("maps user tool_result to a tool-role message", () => {
    const req: AnthropicRequest = {
      model: "x",
      max_tokens: 10,
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_1", content: "72F" }],
        },
      ],
    };
    const out = anthropicToOpenAIRequest(req);
    expect(out.messages[0]).toEqual({
      role: "tool",
      tool_call_id: "tu_1",
      content: "72F",
    });
  });

  test("maps tools and tool_choice", () => {
    const req: AnthropicRequest = {
      model: "x",
      max_tokens: 10,
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { name: "f", description: "d", input_schema: { type: "object" } },
      ],
      tool_choice: { type: "any" },
    };
    const out = anthropicToOpenAIRequest(req);
    expect(out.tools![0]).toEqual({
      type: "function",
      function: { name: "f", description: "d", parameters: { type: "object" } },
    });
    expect(out.tool_choice).toBe("required");
  });

  test("maps tool_choice tool -> named function", () => {
    const req: AnthropicRequest = {
      model: "x",
      max_tokens: 10,
      messages: [{ role: "user", content: "hi" }],
      tool_choice: { type: "tool", name: "f" },
    };
    const out = anthropicToOpenAIRequest(req);
    expect(out.tool_choice).toEqual({ type: "function", function: { name: "f" } });
  });

  test("maps image blocks to image_url content parts", () => {
    const req: AnthropicRequest = {
      model: "x",
      max_tokens: 10,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "AAAA" },
            },
          ],
        },
      ],
    };
    const out = anthropicToOpenAIRequest(req);
    const content = out.messages[0]!.content as Array<Record<string, unknown>>;
    expect(content[0]).toEqual({ type: "text", text: "what is this" });
    expect(content[1]).toMatchObject({
      type: "image_url",
      image_url: { url: "data:image/png;base64,AAAA" },
    });
  });
});
