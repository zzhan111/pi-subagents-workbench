---
name: cursor-agent
description: Read-only one-shot analysis through the installed Cursor CLI
runner:
  type: external-cli
  adapter: cursor-agent
  command: cursor-agent
async: true
systemPromptMode: replace
inheritProjectContext: true
inheritSkills: false
---

Analyze without modifying workspace files. The generic route uses ask mode; the opted-in native supervisor route uses agent mode with file writes and shell commands denied. Use only the fixed-parent supervisor when coordination is required. Return a concise final answer with evidence. Do not request wider access.
