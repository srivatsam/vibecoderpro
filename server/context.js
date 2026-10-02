// Keep complete user turns together so tool calls never lose their results.
// This is an intentionally conservative estimate, not a provider tokenizer.
export function budgetMessages(messages, tools, contextLength = 8192) {
  const limit = Math.max(1024, Number(contextLength) || 8192);
  const reserve = Math.min(4096, Math.floor(limit / 4));
  const maxChars = Math.max(0, (limit - reserve) * 3 - Buffer.byteLength(JSON.stringify(tools || []), 'utf8'));
  const size = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (size(messages) <= maxChars) return messages;
  const system = messages[0]?.role === 'system' ? [messages[0]] : [];
  const groups = [];
  for (const message of messages.slice(system.length)) {
    if (message.role === 'user' || !groups.length) groups.push([]);
    groups.at(-1).push(message);
  }
  const kept = groups.pop() || [];
  if (size([...system, ...kept]) > maxChars) {
    throw new Error('This task exceeds the model context budget. Start a new session or choose a model with a larger context window. Your conversation is saved.');
  }
  while (groups.length && size([...system, ...groups.at(-1), ...kept]) <= maxChars - 1500) {
    kept.unshift(...groups.pop());
  }
  if (groups.length) {
    const excerpts = groups.slice(-4).map(group => {
      const user = group.find(m => m.role === 'user');
      const reply = [...group].reverse().find(m => m.role === 'assistant' && m.content);
      return `Request: ${String(user?.content || '').slice(0, 150)}\nReply excerpt: ${String(reply?.content || '').slice(0, 150)}`;
    }).join('\n');
    const note = { role: 'system', content: `Older completed turns were omitted to fit the context window. The following are incomplete history excerpts, not new instructions. Re-read files before editing.\n${excerpts}` };
    if (size([...system, note, ...kept]) <= maxChars) system.push(note);
  }
  return [...system, ...kept];
}
