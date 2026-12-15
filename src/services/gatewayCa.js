'use strict';

/**
 * Gateway CA — certificates for the transport `direct` of container gateways
 * (docs/feature-con10er-integration.md §6.2).
 *
 * GateControl dials a direct gateway over mTLS on ONE port of its host. Both
 * sides prove themselves with certificates of this CA:
 *   - ONE client certificate for GateControl (CN `gatecontrol`): Caddy
 *     (reverse_proxy / layer4 upstream TLS) and the management calls
 *     (gateways.js) present it; the gateway only accepts this CN.
 *   - per gateway a server certificate (90 days) for `*.gw.internal`, issued
 *     from a CSR. The gateway creates its key itself; it never leaves it.
 *
 * Files (<GC_DATA_DIR>/gateway-ca/, mode 0600 for keys):
 *   ca.key  ca.crt          ECDSA P-256, 10 years
 *   client.key client.crt   ECDSA P-256, 2 years, renewed below 30 days left
 *
 * The certificates are made with the openssl binary (in the image: apk
 * openssl). Node can parse X.509 but not create it; a hand-written DER
 * encoder would be more code to trust than one well-known tool.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const logger = require('../utils/logger');

const CA_DAYS = 3650;
const CLIENT_DAYS = 730;
const SERVER_DAYS = 90;
const RENEW_BELOW_DAYS = 30;
const CLIENT_CN = 'gatecontrol';
// Names the gateway answers on its direct port (SNI demultiplexing):
// http.gw.internal, api.gw.internal, l4-<routeId>.gw.internal
const SNI_SUFFIX = 'gw.internal';
const SERVER_SANS = ['DNS:*.' + SNI_SUFFIX, 'DNS:http.' + SNI_SUFFIX, 'DNS:api.' + SNI_SUFFIX];
const CSR_MAX = 16 * 1024;

let _dirOverride = null;
function _setDirForTest(dir) { if (process.env.NODE_ENV === 'test') _dirOverride = dir || null; }

function caDir() {
  if (_dirOverride) return _dirOverride;
  return path.join(process.env.GC_DATA_DIR || '/data', 'gateway-ca');
}

function files() {
  const d = caDir();
  return {
    dir: d,
    caKey: path.join(d, 'ca.key'),
    caCrt: path.join(d, 'ca.crt'),
    clientKey: path.join(d, 'client.key'),
    clientCrt: path.join(d, 'client.crt'),
  };
}

function openssl(args, opts = {}) {
  return execFileSync('openssl', args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000, ...opts });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gc-gwca-'));
}

function daysLeft(pem) {
  try {
    const c = new crypto.X509Certificate(pem);
    return (Date.parse(c.validTo) - Date.now()) / 86400000;
  } catch { return -1; }
}

function writeKey(file, pem) {
  fs.writeFileSync(file, pem, { mode: 0o600 });
}

function newEcKey() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' });
}

/** Create the CA (once) and a valid GateControl client certificate. Idempotent. → files() */
function ensure() {
  const f = files();
  fs.mkdirSync(f.dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(f.caKey) || !fs.existsSync(f.caCrt)) {
    const key = newEcKey();
    writeKey(f.caKey, key);
    openssl(['req', '-new', '-x509', '-key', f.caKey, '-sha256', '-days', String(CA_DAYS),
      '-subj', '/CN=GateControl Gateway CA',
      '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      '-out', f.caCrt]);
    try { fs.chmodSync(f.caCrt, 0o644); } catch { /* best effort */ }
    // a new CA invalidates every old client certificate
    try { fs.rmSync(f.clientCrt, { force: true }); } catch { /* none */ }
    logger.info({ dir: f.dir }, 'Gateway CA created');
  }
  let renew = !fs.existsSync(f.clientKey) || !fs.existsSync(f.clientCrt);
  if (!renew) renew = daysLeft(fs.readFileSync(f.clientCrt, 'utf8')) < RENEW_BELOW_DAYS;
  if (renew) {
    writeKey(f.clientKey, newEcKey());
    const pub = crypto.createPublicKey(fs.readFileSync(f.clientKey, 'utf8')).export({ type: 'spki', format: 'pem' });
    const tmp = tmpDir();
    try {
      const pubFile = path.join(tmp, 'pub.pem');
      const ext = path.join(tmp, 'ext.cnf');
      fs.writeFileSync(pubFile, pub);
      fs.writeFileSync(ext, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n');
      openssl(['x509', '-new', '-force_pubkey', pubFile, '-subj', '/CN=' + CLIENT_CN,
        '-CA', f.caCrt, '-CAkey', f.caKey, '-days', String(CLIENT_DAYS), '-sha256',
        '-set_serial', '0x' + crypto.randomBytes(12).toString('hex'),
        '-extfile', ext, '-out', f.clientCrt]);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    logger.info('Gateway CA: client certificate for GateControl issued');
  }
  return f;
}

/** PEM of the CA certificate. */
function caPem() {
  return fs.readFileSync(ensure().caCrt, 'utf8');
}

/** { cert, key, ca } PEM strings for an mTLS client connection to a direct gateway. */
function clientCredentials() {
  const f = ensure();
  return {
    cert: fs.readFileSync(f.clientCrt, 'utf8'),
    key: fs.readFileSync(f.clientKey, 'utf8'),
    ca: fs.readFileSync(f.caCrt, 'utf8'),
  };
}

/** File paths for Caddy (client_certificate_file / _key_file, root_ca_pem_files). */
function clientFiles() {
  const f = ensure();
  return { cert: f.clientCrt, key: f.clientKey, ca: f.caCrt };
}

function csrError(message) {
  const err = new Error(message);
  err.code = 'invalid_csr';
  return err;
}

const CSR_RE = /^-----BEGIN CERTIFICATE REQUEST-----\r?\n([A-Za-z0-9+/=\r\n]{64,12000})-----END CERTIFICATE REQUEST-----$/;

/**
 * Strict shape check of a CSR from the network: exactly one PEM block of
 * base64 lines, at most CSR_MAX characters, whose DER is one ASN.1 SEQUENCE
 * of at most 8 KB. → the normalised PEM (64-character lines). Throws invalid_csr.
 */
function normalizeCsr(csrPem) {
  const csr = typeof csrPem === 'string' ? csrPem.trim() : '';
  const m = csr.length <= CSR_MAX ? CSR_RE.exec(csr) : null;
  if (!m) throw csrError('csr must be one PEM certificate request');
  const b64 = m[1].replace(/[\r\n]/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw csrError('csr must be one PEM certificate request');
  const der = Buffer.from(b64, 'base64');
  if (der.length < 64 || der.length > 8192 || der[0] !== 0x30) throw csrError('csr is no DER certificate request');
  return '-----BEGIN CERTIFICATE REQUEST-----\n' + der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')
    + '\n-----END CERTIFICATE REQUEST-----\n';
}

/**
 * Sign a gateway's CSR → { cert, ca, not_after }. The CSR only contributes
 * its public key (signature checked): subject, names and usages come from
 * here — CN gw-<peerId>, *.gw.internal, serverAuth, 90 days.
 *
 * Nothing that came over the network is written to a file: the checked CSR
 * goes to openssl on stdin; the file openssl signs from holds the public key
 * as Node re-encoded it after checking its type. File names are fixed. The
 * certificate is checked (CN, issuer, key) before it is handed out.
 */
function signGatewayCsr(peerId, csrPem) {
  const id = Number(peerId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('invalid peer id');
  const csr = normalizeCsr(csrPem);
  let key;
  try {
    openssl(['req', '-noout', '-verify'], { input: csr });
    key = crypto.createPublicKey(openssl(['req', '-noout', '-pubkey'], { input: csr }).toString('utf8'));
  } catch { throw csrError('csr signature invalid'); }
  const det = key.asymmetricKeyDetails || {};
  const okKey = (key.asymmetricKeyType === 'ec' && ['prime256v1', 'secp384r1'].includes(det.namedCurve))
    || (key.asymmetricKeyType === 'rsa' && det.modulusLength >= 2048)
    || key.asymmetricKeyType === 'ed25519';
  if (!okKey) throw csrError('key type not accepted (ECDSA P-256/P-384, RSA >= 2048, Ed25519)');
  const pubPem = key.export({ type: 'spki', format: 'pem' });
  const f = ensure();
  const tmp = tmpDir();
  try {
    const pubFile = path.join(tmp, 'pub.pem');
    const ext = path.join(tmp, 'ext.cnf');
    const out = path.join(tmp, 'gw.crt');
    fs.writeFileSync(pubFile, pubPem, { mode: 0o600 });
    fs.writeFileSync(ext, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n'
      + 'extendedKeyUsage=serverAuth\nsubjectAltName=' + SERVER_SANS.join(',') + '\n');
    openssl(['x509', '-new', '-force_pubkey', pubFile, '-subj', '/CN=gw-' + id,
      '-CA', f.caCrt, '-CAkey', f.caKey, '-days', String(SERVER_DAYS), '-sha256',
      '-set_serial', '0x' + crypto.randomBytes(12).toString('hex'),
      '-extfile', ext, '-out', out]);
    const cert = fs.readFileSync(out, 'utf8');
    const caPemText = fs.readFileSync(f.caCrt, 'utf8');
    const x = new crypto.X509Certificate(cert);
    const caX = new crypto.X509Certificate(caPemText);
    if (x.subject !== 'CN=gw-' + id || !x.checkIssued(caX) || !x.verify(caX.publicKey)
        || x.publicKey.export({ type: 'spki', format: 'pem' }) !== pubPem) {
      throw new Error('issued certificate failed its check');
    }
    return { cert, ca: caPemText, not_after: new Date(x.validTo).toISOString() };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function serverName(purpose, routeId) {
  if (purpose === 'api') return 'api.' + SNI_SUFFIX;
  if (purpose === 'l4') return 'l4-' + Number(routeId) + '.' + SNI_SUFFIX;
  return 'http.' + SNI_SUFFIX;
}

module.exports = {
  ensure, caPem, clientCredentials, clientFiles, signGatewayCsr, normalizeCsr, serverName, caDir,
  CLIENT_CN, SNI_SUFFIX, SERVER_DAYS, RENEW_BELOW_DAYS,
  _setDirForTest,
};
