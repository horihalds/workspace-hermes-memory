/**
 * Shared helpers and light types. Plain JS keeps runtime dependencies at zero.
 */

export function getMessageText(msg, maxLength = 500) {
  if (typeof msg !== "object" || msg === null) return null;
  const { role, content } = msg;
  if (typeof role !== "string") return null;
  if (typeof content === "string") return content.slice(0, maxLength);
  if (Array.isArray(content)) {
    const text = content
      .filter((block) => block && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
    return text.length > 0 ? text.slice(0, maxLength) : null;
  }
  return null;
}

export function projectUserMessage(message, types = []) {
  if (!message || typeof message !== "object") return undefined;
  if (message.role === "user") return message;
  if (message.role !== "custom" || !types.includes(message.customType)) return undefined;
  return {
    role: "user",
    content: message.content,
    timestamp: typeof message.timestamp === "number" ? message.timestamp : Date.parse(message.timestamp ?? "") || Date.now(),
  };
}

export function userMessageFromEntry(value, types = []) {
  if (
    !value || typeof value !== "object" ||
    value.type !== "custom_message" ||
    typeof value.customType !== "string" ||
    typeof value.timestamp !== "string" ||
    (typeof value.content !== "string" && !Array.isArray(value.content))
  ) return undefined;
  if (!types.includes(value.customType)) return undefined;
  return {
    role: "user",
    content: value.content,
    timestamp: Date.parse(value.timestamp) || Date.now(),
  };
}
