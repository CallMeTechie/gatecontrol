'use strict';

// „Fernwartung per SSH“ on a gateway that cannot do it yet (services/gatewaySsh/gateway.js updateReason, docs/feature-gateway-ssh.md):
// a too old gateway version is fixed by a gateway update; a Pi whose image is older than 1.60.0 lacks the host parts
// (gatecontrol-ssh.path + root script) that the auto-update never renews — the card must not promise "after the next update".

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const gw = require('../src/services/gatewaySsh/gateway');
const K = require('../public/js/gateway-ssh-kit');

const pi = (gateway_version, image_version, caps = ['netwatch']) => ({ gateway_version, capabilities: caps, hardware: { platform: 'rpi-image', image_version } });

describe('gateway ssh: why a gateway cannot do it yet', () => {
  it('the first version with the function is 1.60.0', () => {
    assert.equal(gw.MIN_VERSION, '1.60.0');
  });

  it('a Pi with a current gateway but an image before 1.60.0 needs a new image, not an update (the reported case)', () => {
    assert.equal(gw.modeOf({ platform: 'rpi' }, pi('1.61.1', '1.59.1')), 'update');
    assert.equal(gw.updateReason({ platform: 'rpi' }, pi('1.61.1', '1.59.1')), 'image');
  });

  it('a Pi with an old image and an old gateway: also the image — a gateway update alone would not help', () => {
    assert.equal(gw.updateReason({ platform: 'rpi' }, pi('1.50.0', '1.50.0')), 'image');
  });

  it('a Pi with a current gateway, no capability and an unreadable image version: the host part is missing → image', () => {
    assert.equal(gw.updateReason({ platform: 'rpi' }, pi('1.60.0', null)), 'image');
    assert.equal(gw.updateReason({ platform: 'rpi' }, pi('1.62.0', 'garbage')), 'image');
  });

  it('a Pi with a current image and an old gateway version: a gateway update brings it', () => {
    assert.equal(gw.updateReason({ platform: 'rpi' }, pi('1.59.0', '1.60.0')), 'gateway');
    assert.equal(gw.updateReason({ platform: 'rpi' }, pi('1.59.0', null)), 'gateway');
  });

  it('Proxmox (native, the script comes with the gateway): always the gateway version', () => {
    assert.equal(gw.updateReason({ platform: 'proxmox' }, { gateway_version: '1.59.0', capabilities: [] }), 'gateway');
    assert.equal(gw.updateReason({ platform: 'proxmox' }, { gateway_version: '1.61.0', capabilities: [] }), 'gateway');
  });

  it('a capable gateway, a manual host or a Pi that never reported: no reason', () => {
    assert.equal(gw.updateReason({ platform: 'rpi' }, pi('1.61.1', '1.60.0', ['ssh-remote'])), null);
    assert.equal(gw.updateReason({ platform: 'synology' }, { gateway_version: '1.50.0', capabilities: [] }), null);
    assert.equal(gw.updateReason({ platform: 'rpi' }, {}), null);
  });
});

describe('gateway ssh: a Pi with the host updater (host parts come with the update)', () => {
  const hp = require('../src/services/gatewayHostParts');
  const piHb = (gateway_version, image_version, host_bundle) => ({ ...pi(gateway_version, image_version), hardware: { platform: 'rpi-image', image_version, host_bundle } });
  const HB = { updater: true, version: '1.64.0', ok: true, at: 1765800000000, error: null };

  it('old image, host updater, current gateway: no "new Pi image" — the host parts come with the next update', () => {
    assert.equal(gw.updateReason({ platform: 'rpi' }, piHb('1.64.0', '1.59.1', HB)), 'host');
    assert.equal(gw.upgradeReason('rpi', piHb('1.64.0', '1.55.0', HB), '1.60.0'), 'host');
  });

  it('old image, host updater, old gateway: the gateway update (the host parts follow it)', () => {
    assert.equal(gw.updateReason({ platform: 'rpi' }, piHb('1.59.0', '1.55.0', HB)), 'gateway');
  });

  it('a host_bundle without the updater, or a malformed one, counts as no updater', () => {
    assert.equal(gw.updateReason({ platform: 'rpi' }, piHb('1.64.0', '1.59.1', { updater: false })), 'image');
    assert.equal(gw.updateReason({ platform: 'rpi' }, piHb('1.64.0', '1.59.1', { updater: 'yes' })), 'image');
    assert.equal(gw.updateReason({ platform: 'rpi' }, piHb('1.64.0', '1.59.1', [true])), 'image');
  });

  it('info(): the retrofit command only without the updater; ready from the first gateway with the installer', () => {
    assert.equal(hp.HOST_UPDATER_MIN, '1.64.0');
    const none = hp.info(pi('1.63.0', '1.59.1'));
    assert.deepEqual(none, { updater: false, version: null, ok: null, error: null, retrofit: hp.RETROFIT_COMMAND, retrofitReady: false });
    assert.equal(hp.info(pi('1.64.0', '1.59.1')).retrofitReady, true);
    assert.equal(hp.info(pi(null, '1.59.1')).retrofitReady, false, 'no version → not ready');
    const failed = hp.info(piHb('1.64.0', '1.59.1', { ...HB, ok: false, error: 'checksum: /usr/local/sbin/gatecontrol-start: Prüfsumme passt nicht' }));
    assert.deepEqual(failed, { updater: true, version: '1.64.0', ok: false, error: 'checksum', retrofit: null, retrofitReady: false }, 'only the code, never the path');
    assert.equal(hp.hostBundleOf({ hardware: { host_bundle: { updater: true, version: '1.64', at: -1, error: 'NO CODE' } } }).version, null);
    assert.equal(hp.hostBundleOf({}), null);
  });

  it('the retrofit command: no download, the image of the running gateway, no network, the same text as the handbook', () => {
    const c = hp.RETROFIT_COMMAND;
    assert.doesNotMatch(c, /curl|wget|https?:|ghcr\.io/);
    assert.match(c, /^sudo docker run --rm --pull never --network none --entrypoint cat "\$\(sudo docker inspect -f '\{\{\.Image\}\}' gatecontrol-gateway-gateway-1\)" \/opt\/rpi-host-bundle\/nachruesten /);
    assert.match(c, /sudo python3 -I ~\/gc-nachruesten --nachruesten; rm -f ~\/gc-nachruesten$/);
    const fs = require('node:fs');
    const path = require('node:path');
    for (const f of ['docs/handbuch/06-gateway-aktualisieren.md', 'docs/guide/06-updating-a-gateway.md']) {
      assert.ok(fs.readFileSync(path.join(__dirname, '..', f), 'utf8').includes('   ' + c + '\n'), f);
    }
  });

  it('the view of the card carries the host parts on a Pi only', () => {
    const card = (update) => ({ mode: 'update', allowed: true, key: null, update });
    const c = K.cardState(card({ reason: 'host', minVersion: '1.60.0' }));
    assert.deepEqual([c.kind, c.key], ['update', 'gwp.ssh.state.update_host']);
    assert.deepEqual(K.updateNote(card({ reason: 'host', minVersion: '1.60.0' })), { titleKey: 'gwp.ssh.update_host_t', textKey: 'gwp.ssh.update_host_d', params: { min: '1.60.0' } });
  });
});

describe('gateway ssh card: the note says what really helps', () => {
  const v = (update) => ({ mode: 'update', allowed: true, key: null, update });

  it('image: own tag, the image version and the first version — never "after the next update"', () => {
    const c = K.cardState(v({ reason: 'image', minVersion: '1.60.0', imageVersion: '1.59.1' }));
    assert.deepEqual([c.kind, c.key], ['update', 'gwp.ssh.state.update_image']);
    assert.deepEqual(K.updateNote(v({ reason: 'image', minVersion: '1.60.0', imageVersion: '1.59.1' })),
      { titleKey: 'gwp.ssh.update_image_t', textKey: 'gwp.ssh.update_image_d', params: { min: '1.60.0', image: '1.59.1' } });
    assert.equal(K.updateNote(v({ reason: 'image', minVersion: '1.60.0', imageVersion: null })).textKey, 'gwp.ssh.update_image_d_unknown');
  });

  it('gateway: the update note with the first version', () => {
    assert.equal(K.cardState(v({ reason: 'gateway', minVersion: '1.60.0' })).key, 'gwp.ssh.state.update');
    assert.deepEqual(K.updateNote(v({ reason: 'gateway', minVersion: '1.60.0' })), { titleKey: 'gwp.ssh.update_t', textKey: 'gwp.ssh.update_d', params: { min: '1.60.0' } });
    assert.equal(K.updateNote({ mode: 'update' }).titleKey, 'gwp.ssh.update_t', 'an older server answer without update');
  });

  it('texts in both languages; the image note does not promise that an update brings it', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    for (const lang of ['de', 'en']) {
      const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/i18n', lang + '.json'), 'utf8'));
      for (const k of ['gwp.ssh.state.update_image', 'gwp.ssh.update_image_t', 'gwp.ssh.update_image_d', 'gwp.ssh.update_image_d_unknown', 'gwp.ssh.err.image_outdated', 'gwp.ssh.update_d',
        'gwp.ssh.state.update_host', 'gwp.ssh.update_host_t', 'gwp.ssh.update_host_d', 'gwhp.failed', 'gwhp.retrofit_t', 'gwhp.retrofit_d', 'gwhp.retrofit_first', 'gwhp.copy',
        'gwr.fw.host_t', 'gwr.fw.host_d', 'gwr.fw.reason.service_outdated_host']) {
        assert.ok(typeof d[k] === 'string' && d[k].length > 5, lang + ' ' + k);
      }
      assert.ok(d['gwp.ssh.update_image_d'].includes('{{image}}') && d['gwp.ssh.update_image_d'].includes('{{min}}'), lang);
      assert.ok(d['gwp.ssh.update_d'].includes('{{min}}'), lang);
      assert.ok(d['gwp.ssh.update_host_d'].includes('{{min}}') && d['gwhp.failed'].includes('{{error}}'), lang);
      assert.ok(d['gwr.fw.host_d'].includes('{{version}}') && d['gwr.fw.reason.service_outdated_host'].includes('{{version}}'), lang);
      assert.ok(!/nächsten Gateway-Update lässt|next gateway update you can/.test(d['gwp.ssh.update_image_d'] + d['gwp.ssh.update_image_d_unknown']), lang);
    }
  });
});
