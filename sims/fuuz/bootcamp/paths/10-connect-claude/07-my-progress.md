---
title: Ask about your progress
minutes: 8
check: claude.progress
---
Every time you click **Check my work**, the course viewer writes one `BootcampProgress` row per step for you:

| Field | Holds |
|---|---|
| `id` | `<userId>__<course>__<step>`: one row per learner and step, updated on every check |
| `userId` | your Fuuz user id |
| `courseId`, `stepId` | the course (`erp`) and the step (`erp__pull-flow`) |
| `status` | `pass`, `fail`, `warn`, `attest` (waiting for Mark as done) or `attested` |
| `detail` | what the check said |
| `createdAt` | when you first checked the step |
| `checkedAt` | when you last checked it |

Claude cannot tell who is typing: it works as the API user. So the first prompt finds **you** by your email.

## Steps

1. Replace `you@example.com` with the email you sign in to Fuuz with, then ask:

   ```
   Find the Fuuz user with the email you@example.com and give me their user id. Use that id as my user id from now on.
   ```

2. Ask for your progress:

   ```
   From BootcampProgress, show my progress per course: steps passed or attested out of the course's stepCount (from BootcampCourse), in course number order. Mark a course complete when every step is passed or attested.
   ```

3. Ask how long each course took you:

   ```
   For each course I started, work out how long it took me: from the earliest createdAt to the latest checkedAt of my BootcampProgress rows with status pass or attested. Show it in minutes next to the course's estimated minutes, and say which courses took me longer than the estimate.
   ```

4. Ask what is still failing:

   ```
   Which of my steps have the status fail or warn? For each, give the course, the step title (from BootcampStep) and what the check said (detail).
   ```

5. Check **Mark as done**.

## You should see

A table per course, your minutes beside the estimates, and the steps that still fail with the check's message.

## Read the times with care

`createdAt` is when you **first clicked Check my work** on a step, not when you opened the course. A course you
read for an hour before your first check looks faster than it was. A course you came back to the next day looks
slower. Ask Claude to point out courses with long gaps between checks.

## If it does not work

- **No rows**: you have not checked a step yet, or the user id is wrong. Ask Claude for the id again and compare it
  with the start of the ids in `BootcampProgress`.
- **Claude reports the API user's progress**: it used the user it runs as. Repeat step 1.
