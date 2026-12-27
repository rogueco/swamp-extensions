---
name: ticket-outcome
description: Format a ticket's outcome using Minto Pyramid Principle, EARS requirements syntax, and Shape Up boundaries (Not doing, Watch out for, Appetite). Use during pre-flight shaping or whenever writing or rewriting a ticket.
---

# Writing a ticket outcome

## Frameworks
- **Minto Pyramid Principle:** Answer first. One-sentence Goal, then 2–4 named groups that together make the goal true, then the criteria under each group.
- **EARS (Easy Approach to Requirements Syntax):** Every criterion is one sentence in one of four patterns:
  - **Ubiquitous:** `The <subject> <result>.`
  - **Event-driven:** `When <event>, <result>.`
  - **State-driven:** `While <state>, <result>.`
  - **Unwanted behaviour:** `If <unwanted case>, <result>.`
- **Shape Up:** Explicit **Not doing** (no-gos), **Watch out for** (rabbit holes), and **Appetite**. Choose a delivery mode separately from size and risks. Use Guided by default, Delegated for routine recommendations or Design Only for investigation. Select unattended Full Delivery only with explicit publication authority for this ticket. It records recommended choices and parks decisions outside the ticket's scope.

## Rules
1. The Goal is one crisp sentence stating what is true when the ticket is done.
2. Each criterion starts with `<Group>: ` so flat trackers preserve grouping. Keep group criteria contiguous.
3. Describe the observable result. Leave mechanisms and unstated thresholds to the Domain Design Note.
4. Keep each criterion on a single line within the project profile's character limit (default 200 chars, max 20 criteria).
5. Run `validate_ticket` before delivery. Correct validation errors and recheck. Treat warnings as advice.
6. If retries, competing writes or late responses can change the outcome, describe a failing sequence under **Watch out for** and pass `orderingRisk=true` to `factory-deliver` regardless of ticket size.
7. Separate changed behaviour from behaviour to preserve. Ask for a failing baseline for new features and bug fixes. For existing behaviour, ask for a guard that passes before and after and catches a deliberate regression. Keep any stricter owner requirement explicit.

## Worked example
- **Goal:** An operator can pause marketing notifications without delaying or dropping security alerts.
- **Criteria:**
  - `Operator control: When the operator pauses marketing notifications, no new marketing messages are queued.`
  - `Operator control: While marketing notifications are paused, the admin panel displays the paused state.`
  - `Security priority: If a security alert is triggered while marketing is paused, it is still dispatched immediately.`
- **Not doing:** Editing email templates or changing retry backoffs.
- **Watch out for:** Shared worker queues between marketing and security lanes.
- **Appetite:** Half a day (Guided delivery).
