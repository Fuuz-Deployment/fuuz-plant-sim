---
title: Wrap-up
minutes: 2
check: self.read
---
Claude is connected to the tenant, answers questions from its data, and saved a calculation back into it.

## What you learned

- The Fuuz extension holds the API key in secret storage and serves it to Claude through a local proxy. No key in
  settings files, chats or repositories.
- Claude works as the API user. Its policies decide what Claude can read and change, and "my" has to be spelled out.
- Ask for read-only answers first, read every tool call before you allow it, and have Claude show changes before it
  saves them.
- Keep useful answers as tenant artifacts (a saved script), not only in a chat.

## Go further

- Ask Claude to compare your times with everyone's: "the median minutes per course across all learners".
- Course 11, **Enterprise meets plant floor**, has Claude build data models and flows that join SAP orders with
  production counts from the plant floor.
