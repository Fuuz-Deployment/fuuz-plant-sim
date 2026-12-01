/*
 * Known, deliberate or upstream deviations from the MTConnect schemas / model. Every other finding fails a test.
 * Each waiver says why it is kept and cites the evidence (PROTOCOL.md source tags S27, S30, S31 in
 * sims/apps/mtconnect-cnc/PROTOCOL.md §1). The tests print how often each waiver matched, and fail on a waiver that
 * no longer matches anything (so a fixed deviation does not keep its excuse).
 *
 *   presets  RegExp on the preset name        backend  'node' | 'cppagent' | undefined (both)
 *   xsd      RegExp on an xmlschema error     model    RegExp on a model finding ("<id> <type>: <problem>")
 */
const HAAS_COMPONENTS = 'Contourcontrol|Linearrotary|Spindles|Pathposition|Toolinformation|Activecodes|Workoffset|Gcodeoffset|Settings|Setting|General|Capability';

export const WAIVERS = [
  {
    id: 'haas-ngc-device-model',
    presets: /^haas-/,
    why: 'The Haas NGC agent publishes a non-conforming 1.2 device model and the simulator copies it on purpose: '
      + 'Haas-invented component elements, extra Description attributes (softwareVersion, netshareHostname, machineType) and '
      + 'assetBufferSize="0" (the 1.2 XSD wants >= 1). Captured VF-4 probe, PROTOCOL.md §4.2 [C: S27].',
    xsd: new RegExp(`Unexpected child with tag 'm:(${HAAS_COMPONENTS})'|'(softwareVersion|netshareHostname|machineType)' attribute not allowed|assetBufferSize='0': value has to be greater or equal than 1`)
  },
  {
    id: 'haas-ngc-observations',
    presets: /^haas-/,
    why: 'Haas data items the 1.2 schema / model do not allow, copied from the captured probe [C: S27]: mfdrate is PATH_FEEDRATE '
      + 'with category EVENT (a SAMPLE type, so <PathFeedrate> lands in <Events>); pockets is STATION and dprint DPRINT (no such '
      + 'types in any version); g54…g59 WORK_OFFSET and workmaterial MATERIAL (both introduced in 1.4, served as 1.2).',
    xsd: /Unexpected child with tag 'm:(PathFeedrate|Station|WorkOffset|Dprint|Material)'/,
    model: /^(mfdrate PATH_FEEDRATE: category EVENT|pockets STATION: not a type|dprint DPRINT: not a type|g5\d WORK_OFFSET: introduced in 1\.4|workmaterial MATERIAL: introduced in 1\.4)/
  },
  {
    id: 'mapps-extension-without-schema',
    presets: /^mori-/,
    why: 'MAPPS publishes custom-schema (x:) items [C: S31], but DMG MORI\'s extension XSD is not public, so the x: elements '
      + 'cannot be validated: the 1.3 Streams schema only admits the Event substitution group in <Events>. The element is '
      + 'correctly in its own namespace (MTConnect Part 1 extensibility); only its schema is missing.',
    xsd: /Unexpected child with tag 'x:[A-Za-z]+'/
  },
  {
    id: 'mapps-program-main',
    presets: /^mori-/,
    why: 'DMGmainprogram1 is PROGRAM subType MAIN, as in the MAPPS-style Devices.xml [C: S30], but MAIN arrived in 1.5 and the '
      + 'preset serves 1.3 [C: S31]. 1.3 has no equivalent subType; dropping it or inventing an x: type are both guesses, so '
      + 'it is reported, not fixed.',
    xsd: /subType='MAIN': value must be one of/,
    model: /^DMGmainprogram1 PROGRAM: subType MAIN introduced in 1\.5/
  },
  {
    id: 'mapps-manufacturer-name',
    presets: /^mori-/,
    why: 'Description manufacturer="DMG MORI" (with a space) comes from the MAPPS-style Devices.xml [C: S30]; the 1.3 XSD types '
      + 'it as NameType (\\c+, no spaces; a plain string from 1.4). Changing the vendor\'s own name is a guess, so it is reported.',
    xsd: /attribute manufacturer='DMG MORI': value doesn't match any pattern/
  },
  {
    id: 'invalid-xpath-error-code',
    why: 'The standard names the bad-path error INVALID_XPATH (SysML model ErrorCodeEnum, introduced 1.0, deprecated 2.6) and '
      + 'cppagent sends it, but every published MTConnectError XSD from 1.2 to 2.0 enumerates INVALID_PATH instead. The '
      + 'schemas and the standard disagree; the simulator follows the standard and the reference agent.',
    xsd: /errorCode='INVALID_XPATH': value must be one of/
  },
  {
    id: 'cppagent-error-header',
    backend: 'cppagent',
    why: 'cppagent 2.8.0.6 (the reference agent, upstream) writes deviceModelChangeTime on the MTConnectError Header, which '
      + 'MTConnectError_2.0.xsd HeaderType does not declare. Not produced by our code.',
    xsd: /MTConnectError\/m:Header: 'deviceModelChangeTime' attribute not allowed/
  }
];

export function makeWaiverLedger() {
  const used = new Map(WAIVERS.map(w => [w.id, 0]));
  const applies = (w, presetName, backend) => (!w.presets || w.presets.test(presetName)) && (!w.backend || w.backend === backend);
  return {
    used,
    /* returns the waiver id or null */
    xsd(presetName, backend, err) {
      const w = WAIVERS.find(x => x.xsd && applies(x, presetName, backend) && x.xsd.test(err));
      if (w) { used.set(w.id, used.get(w.id) + 1); }
      return w?.id || null;
    },
    model(presetName, backend, finding) {
      const w = WAIVERS.find(x => x.model && applies(x, presetName, backend) && x.model.test(finding));
      if (w) { used.set(w.id, used.get(w.id) + 1); }
      return w?.id || null;
    }
  };
}
