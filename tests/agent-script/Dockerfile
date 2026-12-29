# A freshly installed computer for tests/agent-script/run.sh: systemd as PID 1, one of wget and curl, with or without
# sudo — and on purpose no openssh-server, nftables or tmux (agent.sh has to bring them).
ARG BASE=debian:12
FROM ${BASE}
ARG PACKAGES="wget"
COPY extra-ca.crt /usr/local/share/gc-extra-ca.crt
COPY prepare.sh /prepare.sh
RUN sh /prepare.sh ${PACKAGES}
STOPSIGNAL SIGRTMIN+3
CMD ["/lib/systemd/systemd"]
