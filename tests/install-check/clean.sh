#!/bin/bash
# Removes everything prepare.sh started. Usage: clean.sh
docker rm --force --volumes check-server check-world check-acme check-dns 2>/dev/null
docker volume rm check-docker check-containerd 2>/dev/null
docker network rm osinara-install-check 2>/dev/null
exit 0
