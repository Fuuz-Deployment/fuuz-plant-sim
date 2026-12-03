---
title: Check the prerequisites
minutes: 2
page: installedPackages
deepLink: /system/configuration/installedPackages
routeConfirmed: true
check: edi.prereqs
---
This course needs no simulator and no gateway: the EDI files come in as the payload of a flow. It needs the two
order models the Bootcamp 301 package installs, and the **EDI Translation** node (Toolbox, Fuuz), which reads and
writes the files through the EDI service built into Fuuz.

## Steps

1. Click **Check my work**.
2. If it says **Not yet**, do what **How to fix** says, then check again.

## If it does not work

- **BootcampEdiOrder is not deployed**: install the latest Bootcamp 301 package again (Fuuz Packages, Manual
  Installation). Version 0.2.0 or later has the EDI models.
- **Read EDI** fails later with an error that is not about the file (an authorization or service error, not
  `Result.Status`): the EDI service is not enabled for your tenant. Ask your Fuuz administrator.
