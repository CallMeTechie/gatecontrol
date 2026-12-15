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
      for (const k of ['gwp.ssh.state.update_image', 'gwp.ssh.update_image_t', 'gwp.ssh.update_image_d', 'gwp.ssh.update_image_d_unknown', 'gwp.ssh.err.image_outdated', 'gwp.ssh.update_d']) {
        assert.ok(typeof d[k] === 'string' && d[k].length > 5, lang + ' ' + k);
      }
      assert.ok(d['gwp.ssh.update_image_d'].includes('{{image}}') && d['gwp.ssh.update_image_d'].includes('{{min}}'), lang);
      assert.ok(d['gwp.ssh.update_d'].includes('{{min}}'), lang);
      assert.ok(!/nächsten Gateway-Update lässt|next gateway update you can/.test(d['gwp.ssh.update_image_d'] + d['gwp.ssh.update_image_d_unknown']), lang);
    }
  });
});
