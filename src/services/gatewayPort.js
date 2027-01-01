'use strict';

// The port GateControl reaches the web addresses of a gateway at. Whatever answers there gets all of them, so it is neither the one of
// the management of the gateway nor one that belongs to another service.

const gateways = () => require('./gateways');
// ssh, telnet, ftp, mail, dns, file sharing, databases, remote desktop, docker
const OTHERS = new Set([20, 21, 22, 23, 25, 53, 69, 110, 111, 123, 135, 137, 138, 139, 143, 161, 389, 445, 465, 514, 548, 587, 631, 636, 873, 993, 995, 1433, 2049, 2375, 2376, 3306, 3389, 5432, 5900, 6379, 9100, 11211, 27017]);

/** → null | 'management_port' | 'system_port' */
function refusal(port, apiPort) {
  if (Number(port) === (Number(apiPort) || gateways().DEFAULT_API_PORT)) return 'management_port';
  return OTHERS.has(Number(port)) ? 'system_port' : null;
}

module.exports = { refusal };
