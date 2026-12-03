---
course: cord
number: 9
courseTitle: Cut the cord
summary: Cut the gateway's internet link for a few minutes while it keeps collecting, restore it, and prove with store and forward that not one second of data was lost.
sims: [opcua-mes, netctl]
packages: [Plant Sim OPC UA MES]
prereqs: [gateway.online, pkg.mes, device.mes, cord.netctl]
title: What you will build
minutes: 3
check: self.read
---
Plant networks lose their internet link: a fiber cut, a firewall change, a provider outage. The machines keep
running. The question is whether the data they produce while the link is down reaches Fuuz afterwards.

**Store and forward** is the gateway's answer. With it on, a subscription keeps collecting while the cloud is
unreachable, buffers the values on the gateway's disk, and sends them in order when the link comes back.

In this drill you:

1. Create the subscription `bootcamp.simsMesOpcua.MesTimeBuffered` on the MES clock, one value a second, with store
   and forward on.
2. Build the Integration flow `bootcampCordRecorder`, which records every value with its MES time.
3. Cut the gateway's internet link with **netctl** for at least two minutes. The plant network stays up.
4. Restore it, and let the course check that every second inside the cut arrived.

The MES clock (`ns=1;s=MES/Info/MesTime`) is ideal for this: it changes every second, so a missing second is a gap
anyone can see.

## What netctl does

netctl runs inside the gateway's network namespace. When you cut the WAN, it drops every packet the gateway sends to
a public address. Traffic to the plant network (`172.30.0.0/16` and other private ranges) keeps flowing, so the
gateway still reads the MES. It looks exactly like a cable cut from the plant floor.
