# A fresh rented server for the installer: Ubuntu with systemd, curl, one ordinary user and nothing else.
FROM ubuntu:24.04
RUN apt-get update -qq \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
      ca-certificates curl dbus iproute2 iptables openssl procps sudo systemd systemd-sysv >/dev/null \
    && rm -f /lib/systemd/system/multi-user.target.wants/* /etc/systemd/system/*.wants/* \
    && useradd --create-home --shell /bin/bash person \
    && echo 'person ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/person
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
