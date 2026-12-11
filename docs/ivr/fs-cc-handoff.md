# Calls coming back from fs-cc into an ENRS flow

The Contact Center (fs-cc) decides what happens **inside** a queue: position
announcements, how long a caller waits, retries, and the final step when nobody
answers (`cc_overflow.lua`, configured per queue in fs-cc under
**Queues → When nobody answers**). ENRS decides what happens **before** the queue
(Queue check / Queue Wait) and can also take the caller **after** fs-cc gives up.

## Before the queue (ENRS)
```
Inbound number → Queue check (queue, Queue full at = 10)
   Agent available          → Transfer to the queue number
   Queue full               → Say "We are very busy…" → Gather "press 1 for a callback"
   All agents logged out    → Say "We are closed…" → Voicemail
   All agents on break      → Queue Wait (max wait 120 s) → …
   Check failed / _default  → Transfer to the queue anyway, or Voicemail
```
Every branch is wired by the admin on the canvas, so each condition can go anywhere.

## After the queue gives up (fs-cc → ENRS)
1. Bind an ENRS flow to a number (e.g. `7001`) and deploy it. Deploy writes an
   extension `^7001$` in dialplan context `default`.
2. In fs-cc, set the queue's **When nobody answers → final step** to
   **Transfer**, target `7001`, context `default`.
3. When the caller times out of the queue, `cc_overflow.lua` runs
   `transfer 7001 XML default` and the ENRS flow starts on the **same call**.

These channel variables arrive with the call and can be used in Condition nodes:

| Variable | Meaning |
|---|---|
| `cc_queue` | the queue the caller left, e.g. `Sales@ACME` |
| `cc_cancel_reason` | `TIMEOUT` (max wait reached) or `NO_AGENT_TIMEOUT` (no agent logged in long enough) |
| `cc_overflow_result` | `transfer` (set by the fs-cc overflow step, so the flow can tell it came from a queue) |
| `cc_queue_joined_epoch` | when the caller joined the queue (Unix seconds) |
| `caller_id_number` / `caller_id_name` | the caller |

Example: one ENRS flow for every queue's overflow —
```
Condition ${cc_cancel_reason} == NO_AGENT_TIMEOUT → Say "No one is available right now" → Voicemail
Condition ${cc_queue} == Sales@ACME              → Transfer to Support queue
_default                                         → Gather "press 1 for a callback, 2 to leave a message"
```

## Notes
- Use a number that is not an fs-cc queue number, so the transfer does not loop
  back into the same queue.
- A transfer keeps the call; it does not create a new call or a new CDR leg.
