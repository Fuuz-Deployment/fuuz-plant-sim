/*
 * The OPC UA simulators' "trust any client certificate" (the simulators' default), without writing the certificates
 * to the server's certificate store. Shared by every node-opcua simulator; no node-opcua dependency here: the caller
 * passes its own node-opcua's StatusCodes.
 *
 *   const cm = trustAnyClientCertificate(new OPCUACertificateManager({ rootFolder: pkiDir }), opcua.StatusCodes);
 *
 * Why not node-opcua's automaticallyAcceptUnknownCertificate: it accepts an unknown certificate by writing it into
 * pki/trusted/certs, one file per certificate it has ever seen. node-opcua-pki watches that folder with chokidar, which
 * (chokidar 4, fs.watch per file) holds one open file per watched file on macOS and one handle on Windows. A client
 * that makes a new certificate per connection (a test harness, a re-provisioned gateway) so grew pki/trusted and the
 * simulator's open files without bound: omron-nx went 30 -> 173 open files on macOS and 377 -> 477 handles on Windows
 * in the 2026-12-21 soaks. Here the verdict is made in memory and nothing is written:
 *   - a certificate the store does not know (BadCertificateUntrusted), or whose CRL is missing
 *     (BadCertificateRevocationUnknown), is accepted, as automaticallyAcceptUnknownCertificate accepts it;
 *   - every other verdict is the store's own: one in pki/trusted is Good, a bad signature, an expired certificate or an
 *     incomplete chain is refused with its status, as before;
 *   - untrustUnknownCertificate is turned off, so a trust-status lookup does not file the certificate in pki/rejected.
 * A certificate an operator put in pki/trusted keeps working. One in pki/rejected is accepted, as the old auto mode
 * accepted it (by moving it to pki/trusted), and stays where it is.
 */

/* the parts of node-opcua's OPCUACertificateManager used here */
export interface ClientCertificateStore {
  untrustUnknownCertificate: boolean;
  verifyCertificate(certificate: Buffer | Buffer[], options?: { acceptCertificateWithValidIssuerChain?: boolean }): Promise<string>;
}

/* the verdicts accepted when any client certificate is trusted */
export const ACCEPTED_UNKNOWN: readonly string[] = ['BadCertificateUntrusted', 'BadCertificateRevocationUnknown'];

/* the status a store verdict maps to: Good for an accepted unknown certificate, else the verdict's own status code */
export function trustAnyVerdict(verdict: string, statusCodes: object): unknown {
  const codes = statusCodes as Record<string, unknown>;
  const name = ACCEPTED_UNKNOWN.includes(verdict) ? 'Good' : verdict;
  return codes[name] ?? codes['BadCertificateInvalid'];
}

type Callback = (err: Error | null, status?: unknown) => void;

/* make cm trust any client certificate in memory (see above); returns cm. checkCertificate keeps both of node-opcua's
   forms: a promise (the secure channel), or a callback as its last argument. statusCodes: node-opcua's StatusCodes */
export function trustAnyClientCertificate<M extends ClientCertificateStore>(cm: M, statusCodes: object): M {
  cm.untrustUnknownCertificate = false;
  const check = async (chain: Buffer | Buffer[]): Promise<unknown> => trustAnyVerdict(await cm.verifyCertificate(chain, { acceptCertificateWithValidIssuerChain: true }), statusCodes);
  const checkCertificate = (chain: Buffer | Buffer[], callback?: Callback): Promise<unknown> | undefined => {
    const p = check(chain);
    if (typeof callback === 'function') { p.then(s => callback(null, s), (e: Error) => callback(e)); return undefined; }
    return p;
  };
  Object.defineProperty(cm, 'checkCertificate', { value: checkCertificate, configurable: true, writable: true });
  return cm;
}
