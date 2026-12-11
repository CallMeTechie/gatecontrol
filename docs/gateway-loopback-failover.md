# Gateway Loopback Failover

## Overview

When a gateway route targets a service running on the gateway host itself (using `127.0.0.1` as `target_lan_host`), that target is relative to the gateway's local network namespace. During failover—when the home gateway becomes unavailable and a sibling gateway begins serving the route—the loopback address becomes invalid: sibling gateways cannot reach the home gateway's localhost.

This feature ensures such routes remain accessible during failover by automatically rewriting the loopback target to the home gateway's actual LAN IP.

## The Loopback Problem

When a route is created with:
- Home gateway: `gateway-1` (LAN IP `10.8.0.1`)
- Service target: `127.0.0.1:8080` (a service running on gateway-1's host)

If gateway-1 becomes unavailable and gateway-2 (a sibling) takes over the route, gateway-2 cannot reach `127.0.0.1` because that refers to gateway-2's localhost, not the service on gateway-1.

## Automatic Failover Resolution

### Pin and Pivot

When a route with loopback target is created on a home gateway, the system sets `original_peer_id` to track the home gateway's identity. This pin remains until explicitly restored or relocated.

### Dynamic Target Rewrite

While the route is served by a non-home sibling gateway:
- The system rewrites the target from `127.0.0.1` to the home gateway's `gateway_meta.lan_ip` (reported via heartbeat).
- **HTTP routes**: The rewrite is communicated via the `X-Gateway-Target` header in caddyConfig (see `src/services/caddyConfig.js`) and applied in `getGatewayConfig` (see `src/services/gateways.js`) — the gateway's proxy forwards to the target of its config.
- **L4/TCP routes** (SSH, RDP): The rewrite is applied in `getGatewayConfig` (see `src/services/gateways.js`).

The same rewrite holds for a pool partner that only stands by: every member of an enabled pool gets the routes pinned to its partners in its config and probes their targets with every heartbeat (reserve check, `gatewayPoolState.js`). For a loopback target it probes the home gateway's LAN IP — what it would forward to after a failover. If that LAN IP is unknown, the partner does not get the route.

### Fail-Closed Design

If the home gateway's LAN IP is unknown (no heartbeat received yet, or gateway offline):
- **HTTP routes**: Return HTTP 502 (maintenance page).
- **L4 routes**: The listener is omitted (no service exposure), preventing misrouting.

### Home Network Without IPv4

A home gateway without a private IPv4 address reports its unique local IPv6 address (ULA, `fc00::/7`) as `telemetry.lan_ip6` (gateway capability `ipv6-lan`). The heartbeat stores it in `gateway_meta.lan_ip` only when there is no RFC 1918 address — never a global or link-local (`fe80::/10`, needs an interface zone) address. The rewrite then uses that ULA:

- Only a serving sibling with the capability `ipv6-lan` gets it in its config pull — an older gateway would put the address into a backend URL without brackets. For an older sibling the route stays fail closed (HTTP: maintenance page, L4: no listener), as with an unknown LAN IP.
- `X-Gateway-Target` carries the address in brackets (`[fd00::10]:8096`).
- Egress `near_peers` (unicast peers of the IPv4 virtual IP) list IPv4 addresses only.

### Automatic Failback

When the home gateway recovers and the route is restored to it, the system nulls `original_peer_id`. The target reverts to `127.0.0.1` automatically.

## Permanent Relocation (Route Migration Modal)

Routes with loopback targets can be permanently moved to a different gateway via a new modal mode:
- **Mode**: "Permanently move to gateway"
- **Input**: A LAN target field that accepts live host search results from LAN discovery or free-form IP entry.
- **Bulk-apply**: Move multiple routes at once.
- **Result**: The route is re-pinned to the new gateway with the specified LAN target. `original_peer_id` is updated and `target_lan_host` is set to the new target.

## Delete Guard

A gateway that is the failover home (`original_peer_id`) of pivoted loopback routes cannot be deleted. The API returns HTTP 409 (Conflict) until all such routes are restored or relocated.

## Reach Check of Every Member

`gatewayPoolState.reserveOf` computes `members[].reserve = { total, checked, reachable, missing }` for **every** member of a pool, the serving one included, from the member's own `route_reachability` (last heartbeat, alive members only). The same rules for all of them:

- Counted in `total`: the switched-on routes of the pool and the switched-on routes pinned to the member's partners (`PARTNER_PINNED`). A switched-off route (`routes.enabled = 0`) is in no gateway config and never counts; a stale entry for it in a heartbeat is ignored.
- Checked (and possibly `missing`): only those of them without `routes.on_demand` ("Nur bei Bedarf" — the target is off on purpose; `dashboardProblems` treats it the same way). An on-demand route stays in `total`: a failover does not lose it. Pinned routes "nur bei Bedarf" get no `pinned_routes[].reserve` verdict either.
- `status: 'partial'` stays a property of the **next standby** (a failover would lose a target).

The page uses one helper for the words (`gateway-pool-kit.js` `stateKey`): `active` / `lb_active` / `standby`, each with `_partial` when `reserveGap` finds a missing target — the pool chip in the gateway head, the pool card of the gateway overview and the member list of the pool page (`gwp.mstate.*`, `gwp.role.*`). "Erreichbarkeit geprüft" on the pool page lists every alive member. `GET /api/v1/gateways` adds `on_demand_route_ids` (reported routes "nur bei Bedarf"): "Routen über dieses Gateway" lists them with the note "nur bei Bedarf" and leaves them out of "x / n erreichbar" and the "Zustand" check (`checkedReach`). The pool's `routes` carry `enabled` and `on_demand`; switched-off ones are listed as "ausgeschaltet" and not counted.

## Cross-LAN Caveat

The automatic rewrite only works if the serving sibling gateway can reach the home gateway's LAN IP on the same LAN segment. If the home gateway's host is completely offline (not just the gateway container), the service is unavailable regardless of target rewriting. This is a fundamental network limitation, not a design flaw.

## Implementation Files

- `src/services/caddyConfig.js` — HTTP route rewrite via `X-Gateway-Target` header.
- `src/services/gateways.js` — L4/TCP route rewrite in `getGatewayConfig`; `original_peer_id` logic.
- Database schema — `routes.original_peer_id` field tracks the home gateway pin.
