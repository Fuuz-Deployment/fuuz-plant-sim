---
title: Save the calculation in the tenant
minutes: 8
page: savedScripts
deepLink: /system/orchestration/savedTransforms
routeConfirmed: true
check: claude.transform
---
An answer in a chat is gone when the chat is. A **saved script** keeps the calculation in the tenant, where a flow or
a screen can use it. Let Claude write it and deploy it.

## Steps

1. Ask Claude:

   ```
   Create a JSONata saved script (saved transform) in Fuuz named bootcampCourseTimes. Input: { "courses": [BootcampCourse rows], "progress": [BootcampProgress rows of one learner] }. Output: one object per course with course, title, estimateMinutes, steps (stepCount), stepsDone (pass or attested), minutes (earliest createdAt to latest checkedAt of the done rows, rounded, null when none is done) and complete. Validate it, show it to me before you save it, then save it active and deploy it.
   ```

2. Read the script Claude shows you before you allow the save. Compare it with **Claude's script looks wrong** below.
3. Click **Open Saved Scripts**. `bootcampCourseTimes` is there with a deployed version.
4. Click **Check my work**.

## Name it exactly

| Record | Field | Value |
|---|---|---|
| Saved script | Name | `bootcampCourseTimes` |
| Saved script | Language | `JSONata` |

## You should see

**Passed**: "bootcampCourseTimes is saved, active and deployed."

## Claude's script looks wrong

A working version, for comparison:

```
(
  $isDone := function($s) { $s = "pass" or $s = "attested" };
  $ms := function($t) { $type($t) = "number" ? $t : $toMillis($t) };
  $all := progress;
  [courses.(
    $c := $;
    $rows := $all[courseId = $c.id];
    $done := $rows[$isDone(status)];
    $start := $min([$rows.$ms(createdAt)]);
    $end := $max([$done.$ms(checkedAt)]);
    {
      "course": $c.id, "title": $c.title, "estimateMinutes": $c.minutes,
      "steps": $c.stepCount, "stepsDone": $count($done),
      "minutes": $count($done) > 0 ? $round(($end - $start) / 60000) : null,
      "complete": $count($done) >= $c.stepCount
    }
  )]
)
```

## If it does not work

- **"There is no saved script named bootcampCourseTimes"**: Claude used another name, or did not save. Ask it to list
  the saved scripts it created.
- **Saved but not deployed**: ask Claude to deploy the latest version of `bootcampCourseTimes`.
