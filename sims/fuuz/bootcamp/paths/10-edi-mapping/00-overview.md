---
course: edi
number: 10
courseTitle: "Extra credit: EDI mapping (X12 and EDIFACT)"
summary: Turn a customer's X12 850 and EDIFACT ORDERS purchase orders into Fuuz order records with Data Mappings and data flows, and answer each with a 997 or CONTRL acknowledgement built from the stored records.
sims: []
packages: [Bootcamp 301]
prereqs: [edi.models]
title: What you will build
minutes: 3
check: self.read
---
Extra credit. This course builds on course 6 (Data mapping); do that one first.

A customer, ACME Buyer, sends purchase orders by EDI. Some of its plants use ANSI X12 (the 850 purchase order),
others UN/EDIFACT (the ORDERS message). Both say the same thing: PO 4500012345, ship to DET01, 120 x BRK-4410-A at
18.50 and 48 cases of BRK-5520-C at 96.00. Your plant wants one kind of order record, whatever the standard, and the
customer wants an acknowledgement for every file.

The work splits into four moves, which is how most EDI integrations are built:

1. **Raw to structure.** An EDI file is text: segments, elements and separators. The Fuuz **EDI Translation** node,
   action Read, validates it and turns it into JSON, every segment and element named by the standard.
2. **Structure to Fuuz schema.** A Data Mapping turns that 850 (or ORDERS) JSON into order rows.
3. **ETL.** A data flow runs both and upserts the order and its lines into `BootcampEdiOrder` and
   `BootcampEdiOrderLine` (the Bootcamp 301 package installs those two models).
4. **Response.** A second flow queries the stored order, maps it to the acknowledgement's fields with a second
   Data Mapping, has the EDI Translation node (action Write) turn it into a 997 or CONTRL, and saves it on the order.

You build:

| Record | What it is |
|---|---|
| Data mapping `bootcampEdiX12850ToOrder` | X12 850 JSON to order rows, with the test case `acmeSample` |
| Data mapping `bootcampEdiOrderToAck` | Stored order to acknowledgement fields, with the test case `acmeOrderAck` |
| System flow `bootcampEdiAck` | Order id in, 997 or CONTRL out, saved on the order |
| System flow `bootcampEdiX12Inbound` | X12 file in, order and lines stored, acknowledgement out |
| Data mapping `bootcampEdiOrdersToOrder` | EDIFACT ORDERS JSON to the same order rows |
| System flow `bootcampEdiEdifactInbound` | A copy of the X12 flow with the EDIFACT mapping |

Lab B (EDIFACT) is short on purpose: the Fuuz side stays the same, only the input mapping changes.

The sample files are made up for this course (ACME partner ids, two lines each). They use only the segments the
course needs; a real trading partner's implementation guide asks for more.
