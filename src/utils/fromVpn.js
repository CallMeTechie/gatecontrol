'use strict';

const { BlockList, isIPv4 } = require('node:net');
const config = require('../../config/default');

/** An address of the VPN as Caddy knows it (internalOnlyRanges), without exception for this server itself. */
module.exports = function fromVpn(given) {
  const ip = String(given || '').replace(/^::ffff:/i, '');
  if (!isIPv4(ip)) return false;
  const list = new BlockList();
  for (const r of config.wireguard.internalOnlyRanges) { const [net, bits] = r.split('/'); if (isIPv4(net)) list.addSubnet(net, Number(bits), 'ipv4'); }
  return list.check(ip, 'ipv4');
};
