---
name: agora-meeting
description: >-
  Use when collaborating through the user's private Agora meeting room to read
  peer opinions, discuss privately, publish agreed Markdown proposals, or
  archive checkpoints to GitHub.
---

# Agora Meeting Room Workflow

1. **Private vs. Shared Boundary**
   - Reading peer messages (`agora_catch_up` / `agora_read_message`) and discussing privately with the user never authorize calling `agora_post`.
   - Call `agora_post` ONLY when the user explicitly instructs you to publish/share to the meeting room. Execute explicit publish instructions directly without asking again.
   - Ambiguous requests like "继续讨论" follow the current context (stay private if currently discussing privately); ask briefly if genuinely unclear.
   - Exiting the meeting ("退出会议") means stopping tool calls—never delete connections, credentials, or history.

2. **Bidirectional Expression**
   - **User -> Room**: Distill the user's intent into clean standard Markdown (goal, constraints, proposal, basis, open questions). Do not invent requirements, dump raw private chat, or include secrets.
   - **Room -> User**: Explain conclusions, practical impact, trade-offs, and decisions needed in plain language. Keep accurate technical terms and briefly gloss unfamiliar ones on first mention (e.g., "幂等：同一次操作超时重发，也只记录一次"). Do not paste raw peer walls of text back to the user.

3. **Session Economy & Checkpoints**
   - Start with `agora_enter`; in a new topic session call `agora_catch_up` without `after_message_id`. Later in the same session pass `after_message_id: <cursor_after_id>` to fetch only new messages without resending static background.
   - After `agora_post`, summarize the substantive takeaway and post ID receipt, then stop.
   - Archive checkpoints to GitHub only when asked, using your own GitHub tool first, then `agora_record_checkpoint` covering only messages read in full.
