# Distribution snapshots make the resolver inputs repeatable even on a cold runner.
# Refresh the two apt archives together in a monthly fixture PR and run the linux-packages system suite.
# The snapshot mirrors can be slow or briefly fail: apt retries each fetch with
# backoff, image.mjs retries a failed build, and CI caches the built images.
ARG APT_SNAPSHOT=20261201T000000Z
FROM node:24-bookworm@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f AS node
FROM node AS builder
ARG APT_SNAPSHOT
RUN rm -f /etc/apt/sources.list.d/debian.sources \
 && echo "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${APT_SNAPSHOT} bookworm main" > /etc/apt/sources.list \
 && apt-get -o Acquire::Retries=6 -o APT::Update::Error-Mode=any update \
 && apt-get -o Acquire::Retries=6 install -y --no-install-recommends fakeroot rpm

FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b AS deb
ARG APT_SNAPSHOT
COPY --from=node /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN rm -f /etc/apt/sources.list.d/ubuntu.sources \
 && for suite in noble noble-updates noble-security; do \
      echo "deb [check-valid-until=no] https://snapshot.ubuntu.com/ubuntu/${APT_SNAPSHOT}/ $suite main universe"; \
    done > /etc/apt/sources.list \
 && echo 'Acquire::Retries "6";' > /etc/apt/apt.conf.d/80fixture-retries \
 && apt-get -o APT::Update::Error-Mode=any update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends trash-cli

FROM fedora:44@sha256:15da97ed9aa94dd3d92c3925eb89520f6c80e07ea7ee24cba848d1f8b6912b3e AS rpm
# Fedora's GA Everything tree is frozen. Keep the shipped key and signature policy.
RUN rm -f /etc/yum.repos.d/*.repo \
 && printf '%s\n' '[fedora]' 'name=Fedora 44 GA' \
    'baseurl=https://dl.fedoraproject.org/pub/fedora/linux/releases/44/Everything/$basearch/os/' \
    'enabled=1' 'gpgcheck=1' 'gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-fedora-44-$basearch' \
    'retries=3' > /etc/yum.repos.d/fedora.repo \
 && dnf install -y --setopt=install_weak_deps=False util-linux
