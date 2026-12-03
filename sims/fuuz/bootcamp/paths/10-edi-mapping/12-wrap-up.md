---
title: Wrap-up
minutes: 3
check: self.read
---
You received purchase orders in two EDI standards, stored them in one Fuuz schema and answered each with an
acknowledgement built from the stored records.

## What you learned

- Parse first, map second: the Data Mapper maps JSON, so a parser turns the file into JSON once, for every partner.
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
  your records, map them to the document's fields, write the segments.
- **Partner settings.** Keep each partner's ids, standard and mapping in a data model, and have one inbound flow pick
  the mapping.
- **Versions.** When a partner changes its guide, save a new version of its mapping with a new test case; the other
  partners keep theirs.
- **The EDI Translation node.** Fuuz also has a native **EDI Translation** node (Toolbox, Fuuz). It reads X12 and
  EDIFACT into a JSON model of the standard (every segment and element named, the file validated), writes that model
  back to EDI, and builds 997 and CONTRL acknowledgements. Try it on the sample files and compare its JSON with
  Parse EDI's.
- **Transport.** Here the file is a payload. In production it arrives by AS2, SFTP or a VAN; the flow after the
  arrival is the same.
