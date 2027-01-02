#!/bin/sh
# Takes away the firewall rules of src/services/localServices.js: the jumps into the chain GC_LOCAL and the chain. Nothing else is touched.
#
# The container shares the host's network, so its rules would outlive one that was killed. They are cleared when the container starts
# (entrypoint.sh; the server sets them again) and when the server stops. Missing rules, chain or iptables are no error.
for ipt in iptables ip6tables; do
  command -v "$ipt" >/dev/null 2>&1 || continue
  for port in 3310 4822; do
    n=0
    while [ "$n" -lt 8 ] && "$ipt" -w 5 -D OUTPUT -o lo -p tcp -m tcp --dport "$port" -j GC_LOCAL 2>/dev/null; do n=$((n + 1)); done
  done
  "$ipt" -w 5 -F GC_LOCAL 2>/dev/null && "$ipt" -w 5 -X GC_LOCAL 2>/dev/null
done
exit 0
