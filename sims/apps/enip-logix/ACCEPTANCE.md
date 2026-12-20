# enip-logix acceptance

Run against the simulator on the host (the fuuz-sim app, or `npm start` / `node src/main.mjs`). Tick each line; note the
client version and anything that differs. Capture a Wireshark trace (filter `enip || cip`) for
every client whose behavior is new to us, and file what it sends that the simulator does not
answer (look for status 0x08 / 0x05 / 0x14 in the Log tab).

## Automated (npm test, native, every run)
- [x] Raw byte-level: encapsulation, CPF offsets, Forward Open sizes / 0x0109 / 0x0100 / 0x0113,
      routing 0x0204 / 0x0312, retries, Read / Write / Fragmented / RMW, 0x55 listing and paging,
      templates, 0xAC, 0x64, 0x8B, PROGRAM / major fault, download, device faults (18 tests)
- [x] st-ethernet-ip 2.7.5 (Node): identity, tag list, reads, writes, Structure, PROGRAM status
- [x] pycomm3 1.2.16: open, info, tag list + UDT definitions, all types, fragmented arrays,
      writes incl. STRING and bits, read-only refusal, clock (needs sims/.venv-test)
- [x] pylogix 1.1.7: device properties, reads, arrays, bits, writes, tag list with programs and
      UDTs, clock; wrong slot with both Python clients
- [ ] libplctag (`list_tags_logix`, `tag_rw2`, or a wrapper): **not available on this machine.**
      It always uses Read Fragmented, `@tags` attrs 2/7/8/1, `@udt` 30-byte check and 0x0109 size
      negotiation; all of these are covered by the raw tests, but run the real tools once.

## Fuuz gateway (EtherNet/IP / Allen-Bradley driver)
- [ ] Gateway (in Docker): device IP 198.18.0.31 (the L83E; the driver always uses port 44818), slot 0
- [ ] Browse (if the driver browses): Line, Motor, Recipe, Conveyor UDTs and both programs appear
- [ ] Subscribe to `Line.Speed`, `Line.GoodCount`, `Motor[2].Amps`, `Recipe.Name`,
      `Program:MainProgram.CycleCount`, `Alarm` (BOOL[64]); values move
- [ ] Write `Line.SpeedSP` and `HMI_Cmd.1`; the simulator's Tags page shows the new values
- [ ] Rename the device: the gateway's controller name (if shown) changes
- [ ] Scenarios: `program-mode`, `major-fault`, `network-flap`, `connection-limit`,
      `wrong-slot`: the gateway reports and recovers as it would with a real controller
- [ ] Power off / on from the Device page: the gateway reconnects on its own
- [ ] Note the connection size it opens (Clients tab) and whether it uses instance ids (Log tab)

## FactoryTalk Optix (RA EtherNet/IP driver)
- [ ] Station route `198.18.0.31\Backplane\0` (L83E) and `198.18.0.32\Backplane\0` (L330ER), both on port 44818
- [ ] Online tag import: UDTs and program tags import; AOI note: none in the presets
- [ ] Controller variables: Vendor, Product code, Catalog number, Controller name, Mode (Remote
      Run / Remote Program / Fault), the four fault booleans follow the scenarios
- [ ] Route `…\Backplane\3`: BadCommunicationError / BadNoCommunication, not a crash

## Ignition (Logix driver, 8.1 / 8.3)
- [ ] Connects, browses, reads by instance id (Log tab shows class 0x6B instance paths)
- [ ] 0xAC polling: add a tag on the Tags page; Ignition rebrowses
- [ ] Identity Request Frequency keeps the connection alive

## Kepware ControlLogix driver
- [ ] Logical Non-Blocking (default) works or falls back to Symbolic without errors
- [ ] Automatic tag generation lists UDT members and program tags

## UDP discovery
- [ ] ListIdentity on UDP 198.18.0.31:44818 and 198.18.0.32:44818 answers with each controller's own IP (a
      broadcast `Discover()` does not reach controllers bound to their own addresses)
