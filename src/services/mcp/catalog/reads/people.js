'use strict';

// People, their groups, devices and accesses, directories, storage. See ../index.js for the form of a row.
// Who there is and what they may is `read`; when somebody was there or did something, dates of birth, phone numbers,
// e-mail addresses and places are `personal`.

const { f } = require('../fields');

const USER = f('id username display_name role language created_at updated_at enabled totp_enabled self_service_enabled self_enroll_enabled must_change_password password_changed_at disabled_reason system_account '
  + 'peer_count token_count passkey_count open_invites has_password has_portal_pin');
const TOKEN = f('id name peer_id user_id created_at expires_at enrolled device_usage device_role machine_binding_enabled machine_bound_at', { scopes: [1] });
const GROUP = f('id name description color kind parentId path depth source endsAt archived archivedAt readOnly memberCount totalMemberCount createdAt updatedAt', { childIds: [1] });
const DEVICE = f('id name hostname ip enabled platform client_version product expires_at');
const DIRECTORY = f('id kind name enabled loginEnabled provision deprovision selfEnroll intervalMin fullSyncHours hasSecret lastSyncAt lastFullSyncAt lastRunMode lastStatus lastError createdAt updatedAt', {
  config: f('host port security baseDn'), stats: f('linked active disabled groups openConflicts') });
const SUMMARY = f('users groups create conflicts enable disable skipped linked created updated enabled disabled groupChanges errors warnings mode');
const TARGET = f('id kind label display encrypted failing createdAt updatedAt needsSecret', { check: f('at error free total'), usedBy: [f('kind plugin area label')] });

module.exports = {
  'people.list': { route: 'GET /users', effect: 'read', de: 'Personen', en: 'People', out: { users: [USER], current_user_id: 1 } },
  'people.get': { route: 'GET /users/:id', effect: 'read', de: 'Eine Person', en: 'One person', out: { user: USER, tokens: [TOKEN], peers: [f('id name ip')], passkeys: [f('id name created_at')], groups: [f('id name path kind role direct archived')], last_admin: 1, is_self: 1 } },
  'people.profile': { route: 'GET /users/:id/profile', effect: 'personal', de: 'Profil einer Person', en: 'Profile of a person', out: { profile: f('userId displayName username language', { firstName: f('value'), lastName: f('value'), birthday: f('value'), timezone: f('value'), emails: f('count confirmed value'), phones: f('enabled count confirmed') }) } },
  'people.activity': { route: 'GET /users/:id/activity', effect: 'personal', de: 'Aktivitäten einer Person', en: 'Activity of a person', query: { limit: 'int' }, out: { entries: [{ ...f('id event_type severity created_at'), message: 1 }] } },
  'people.delete_impact': { route: 'GET /users/:id/delete-impact', effect: 'read', de: 'Was beim Löschen einer Person wegfällt', en: 'What goes when a person is deleted', out: { impact: { user: f('id username role'), tokens: [f('id name device')], peers: [f('id name ip')], devices: { off: [f('id name ip on addresses claude')], stay: [f('id name ip on addresses claude')], gateways: [f('id name ip on addresses claude')] }, routes: [f('id name onlyThisUser')], lastAdmin: 1 }, is_self: 1 } },
  'people.devices': { route: 'GET /users/:id/devices', effect: 'read', de: 'Geräte einer Person, ohne Standort', en: 'Devices of a person, without the location', out: { devices: [{ key: 1, peer: DEVICE, token: f('id name created_at'), app: 1 }] } },
  'people.device_places': { route: 'GET /users/:id/devices/:peerId', effect: 'personal', de: 'Ein Gerät einer Person mit Standort', en: 'One device of a person with its location', out: { device: { peer: { ...DEVICE, ...f('online last_handshake client_seen_at') }, token: f('id name created_at last_used_at'), push: f('enabled last_seen_at'), locations: [f('id lat lng accuracy captured_at at')] } } },
  'people.portal_devices': { route: 'GET /users/:id/kiosk', effect: 'read', de: 'Portal-Geräte einer Person', en: 'Portal devices of a person', out: { eligible: 1, reason: 1, devices: [f('id name created_at')] } },
  'people.sessions': { route: 'GET /users/:id/sessions', effect: 'personal', de: 'Anmeldungen einer Person', en: 'Sign-ins of a person', out: { sessions: [f('current method since browser os ip expires_at')] } },
  'people.visibility': { route: 'GET /users/:id/visibility', effect: 'read', de: 'Was eine Person sieht', en: 'What a person sees', out: { user: f('id username display_name role'), role: 1, web: 1, services: { visible: [f('id name host reason', { names: [1] })], hidden: 1, total: 1 } } },
  'people.profile_settings': { route: 'GET /users/settings/profile', effect: 'read', de: 'Welche Angaben Profile haben', en: 'Which details profiles have', out: { settings: { ...f('phonesEnabled confirmedOnly placeSearch'), placeSearchUrl: 'origin' } } },
  'people.unassigned_accesses': { route: 'GET /users/unassigned-tokens', effect: 'read', de: 'Zugänge ohne Person', en: 'Accesses without a person', out: { tokens: [TOKEN] } },
  'people.accesses_without_device': { route: 'GET /users/tokens-without-device', effect: 'read', de: 'App-Zugänge ohne Gerät und Geräte deaktivierter Konten', en: 'App accesses without a device, and devices of disabled accounts', out: { tokens: [f('id name user_id user created_at last_used_at')], devices: [f('id name user_id user')], ended: [f('id name user on ended_at')], plain: 1 } },
  'people.api_keys': { route: 'GET /tokens', effect: 'read', de: 'API-Schlüssel und Geräte, ohne Schlüssel', en: 'API keys and devices, without the keys', out: { tokens: [TOKEN], machine_binding: f('licensed mode') } },
  'people.choices': { route: 'GET /principals', effect: 'read', de: 'Personen und Gruppen zur Auswahl', en: 'People and groups to choose from', out: { groups: [f('id label sub kind')], users: [f('id label sub self')] } },
  'people.access_choices': { route: 'GET /access/principals', effect: 'read', de: 'Wer Zugriff bekommen kann', en: 'Who can be given access', out: { groups: [f('id path name kind archived totalMemberCount')], users: [f('id name username enabled')], peers: [f('id name ip userId owner enabled')] } },
  'groups.list': { route: 'GET /groups', effect: 'read', de: 'Personengruppen', en: 'Groups of people', query: { kind: 'word' }, out: { groups: [GROUP], kinds: [1] } },
  'groups.get': { route: 'GET /groups/:id', effect: 'read', de: 'Eine Personengruppe', en: 'One group of people', out: { group: GROUP, members: [f('userId name username role direct source groupId enabled')], roles: [1] } },
  'groups.invites': { route: 'GET /groups/:id/invites', effect: 'read', de: 'Einladungen einer Gruppe, ohne Link', en: 'Invitations of a group, without the link', out: { invites: [f('role createdAt expiresAt maxUses uses active')] } },
  'groups.usage': { route: 'GET /groups/:id/usage', effect: 'read', de: 'Wo eine Gruppe benutzt wird', en: 'Where a group is used', out: { usage: [f('kind label onDelete core id')], defaultSuccessor: f('userId name username role') } },
  'directories.list': { route: 'GET /directories', effect: 'read', de: 'Firmenverzeichnisse', en: 'Company directories', out: { directories: [DIRECTORY] } },
  'directories.get': { route: 'GET /directories/:id', effect: 'read', de: 'Ein Firmenverzeichnis', en: 'One company directory', out: { directory: { ...DIRECTORY, selectedGroups: [f('externalId name')], pendingRun: { id: 1, startedAt: 1, reason: 1, summary: SUMMARY } }, running: 1 } },
  'directories.conflicts': { route: 'GET /directories/:id/conflicts', effect: 'read', de: 'Verzeichnis: Konflikte', en: 'Directory: conflicts', query: { status: ['open', 'all'] }, out: { conflicts: [f('id displayName loginName status createdAt resolvedAt canMerge', { user: f('id username displayName role') })] } },
  'directories.groups': { route: 'GET /directories/:id/groups', effect: 'read', de: 'Verzeichnis: Gruppen', en: 'Directory: groups', find: 'groups', out: { groups: [f('externalId name description selected')] } },
  'directories.runs': { route: 'GET /directories/:id/runs', effect: 'read', de: 'Verzeichnis: Abgleiche', en: 'Directory: runs', query: { limit: 'int' }, out: { runs: [f('id trigger mode status startedAt finishedAt guardReason error', { summary: SUMMARY })], running: 1 } },
  'directories.run': { route: 'GET /directories/:id/runs/:runId', effect: 'read', de: 'Verzeichnis: ein Abgleich', en: 'Directory: one run', out: { run: f('id trigger mode status startedAt finishedAt guardReason error', { summary: SUMMARY, details: { created: [f('userId name username')], conflicts: [f('userId username name')], groupsCreated: [1], groupChanges: [f('group')] } }) } },
  'storage.list': { route: 'GET /storage-targets', effect: 'read', de: 'Speicherziele', en: 'Storage targets', out: { targets: [TARGET], cache: f('cached kept pending limit default') } },
  'storage.get': { route: 'GET /storage-targets/:id', effect: 'read', de: 'Ein Speicherziel', en: 'One storage target', out: { target: TARGET } },
  'storage.usage': { route: 'GET /storage-targets/:id/usage', effect: 'read', de: 'Wer ein Speicherziel benutzt', en: 'Who uses a storage target', out: { areas: [f('plugin pluginName area label count bytes', { here: f('count bytes'), waiting: f('count bytes'), only: f('count bytes') })] } },
  'storage.choices': { route: 'GET /storage-targets/choices', effect: 'read', de: 'Wege zu einem Speicherziel', en: 'Ways to a storage target', out: { peers: [f('id label ip')], routes: [f('id label type gateway internal https')] } },
  'storage.cloud_accounts': { route: 'GET /cloud-accounts', effect: 'read', de: 'Cloud-Konten', en: 'Cloud accounts', out: { apps: { google: f('configured secretSet updatedAt'), microsoft: f('configured secretSet updatedAt') }, connections: [f('id provider connectedAt error plugin pluginName', { user: f('id name') })] } },
};
