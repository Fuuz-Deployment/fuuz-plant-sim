---
title: Wrap-up
minutes: 3
check: self.read
---
You received purchase orders in two EDI standards, stored them in one Fuuz schema and answered each with an
acknowledgement built from the stored records.

## What you learned

- Read first, map second: the EDI Translation node turns the file into JSON named by the standard and validates
  it, so the Data Mapper maps fields, not separators.
- Lists in the standard's JSON (loops, repeating segments) are For Each nodes in the mapping, and a qualifier picks
  an entry with a Filter node.
- Map to your own schema. A new standard or partner is a new mapping; the flow, the models and the answer stay.
- Lookup tables hold partner codes (units of measure, functional groups), so a new code is a data change, not a
  code change.
- Upsert on a key built from the partner and the PO number, so a file sent twice does not make two orders.
- Answer from what you stored: the acknowledgement proves the order made it into your system.

## Clean up

Nothing runs on its own here: the flows run only when called. Delete the two `BootcampEdiOrder` records and their lines
if you want to start over.

## Go further

- **Outbound.** An 855 (PO acknowledgement) or 856 / DESADV (ship notice) is the ack flow's shape again: query
  your records, map them to the document's JSON model, and let the EDI Translation node write it.
- **Partner settings.** Keep each partner's ids, standard and mapping in a data model, and have one inbound flow pick
  the mapping.
- **Versions.** When a partner changes its guide, save a new version of its mapping with a new test case; the other
  partners keep theirs.
- **The Ack action.** The EDI Translation node's **Ack** action builds a 997 or CONTRL straight from a read
  interchange, with the segment and element errors a rejection needs (`AK3`/`AK4`, `UCS`/`UCD`). Pass it `$[0]` from
  `Read EDI` and write its `ack[0]` with the Write action. It is a technical acknowledgement of the file as received;
  the flow you built acknowledges what you stored. While this course was written, the Ack action's CONTRL caught an
  `UNT` segment count that was off by one in the sample file.
- **Transport.** Here the file is a payload. In production it arrives by AS2, SFTP or a VAN; the flow after the
  arrival is the same.
