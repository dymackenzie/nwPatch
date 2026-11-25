---
kind: design
opens_pr: false
gate: design-check
---

# Design

The reporter expects something to look different ("lights should be behind this shelf", "the backboard should be higher").

The bot doesn't fix these directly. Triage marks them `design`, and the design check compares the reporter's screenshot with the section's frame from the frame pack:

- The frame shows what the reporter asks for: the build is wrong. The item becomes a `site-bug` with that frame as its reference, and the site-bug playbook runs.
- The build already matches the frame: it's a design change, so it becomes an `opinion` for the leads.
- No frame for that section (or no phone frames for a phone report): `opinion`, unless a designer posts a frame in the ticket thread.
- Matching the frame needs art the repo doesn't have (a texture, an illustration): tagged `needs-art` and sent to the designers in the digest. The agent can't draw it.

When a lead presses Fix it anyway on one of these, the agent gets the site-bug playbook with this note: the change was asked for by a lead, and the frame (if any) is still the reference.
