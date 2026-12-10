SHELL := /bin/bash
.SHELLFLAGS := -Eeuo pipefail -c
.ONESHELL:
ifeq ($(filter oneshell,$(.FEATURES)),)
$(error reach build needs GNU make with .ONESHELL support; install it and run again)
endif
REPO_ROOT := $(abspath ../..)
VERSION := $(shell cat VERSION)
HOST_OS := $(shell uname -s | tr '[:upper:]' '[:lower:]')
ifeq ($(HOST_OS),darwin)
HOST_OS := macos
endif
HOST_ARCH := $(shell uname -m)
ifneq ($(filter arm64 aarch64,$(HOST_ARCH)),)
HOST_ARCH := aarch64
endif
PLATFORM := $(HOST_OS)-$(HOST_ARCH)
ifneq ($(filter package,$(MAKECMDGOALS)),)
ifeq ($(filter $(PLATFORM),linux-x86_64 linux-aarch64 macos-x86_64 macos-aarch64),)
$(error reach package: unsupported platform $(PLATFORM))
endif
endif
ARCHIVE := reach-$(VERSION)-$(PLATFORM).tar.gz
TAR := $(shell if tar --sort=name --version >/dev/null 2>&1; then printf tar; elif gtar --sort=name --version >/dev/null 2>&1; then printf gtar; fi)
TOOLS := maddr magrep mcom mrep mbnc mdate mdeliver mdirs mflag mgenmid mhdr mlist mmime mmkdir mpick mquote mscan msed mseq mshow msort mthread museragent

.PHONY: all deps net test package
all: deps net

net:
	cd net
	cargo build --release --locked $(if $(RUST_TARGET),--target $(RUST_TARGET),)
	cp target/$(if $(RUST_TARGET),$(RUST_TARGET)/,)release/reach-net ../lib/reach-net
	cp target/$(if $(RUST_TARGET),$(RUST_TARGET)/,)release/reach-codex-wake ../lib/reach-codex-wake

deps:
	SOURCE_DATE_EPOCH="$$(git -C "$(REPO_ROOT)" show -s --format=%ct HEAD)" GIT_CEILING_DIRECTORIES="$(abspath vendor)" $(MAKE) -C vendor/mblaze all CFLAGS='-O2 -fstack-protector-strong -D_FORTIFY_SOURCE=2 -ffile-prefix-map=$(CURDIR)=.'
	mkdir -p vendor/bin
	for tool in $(TOOLS); do
		test -e "vendor/mblaze/$$tool"
		ln -sfn "../mblaze/$$tool" "vendor/bin/$$tool"
	done

test: deps net
	bash "$(REPO_ROOT)/tests/apps/reach/run.sh"

package: deps net
	[[ "$(VERSION)" =~ ^[0-9]+[.][0-9]+([.][0-9]+)?$$ ]]
	[[ -n "$(TAR)" ]] || { printf 'reach package: needs GNU tar; install it and run again.\n' >&2; exit 1; }
	command -v sha256sum >/dev/null || { printf 'reach package: needs sha256sum; install it and run again.\n' >&2; exit 1; }
	stage="$$(mktemp -d)"
	trap 'rm -r -- "$$stage"' EXIT
	mkdir -p "$$stage/vendor/bin"
	cp -a bin lib guide spec opencode VERSION NOTICE "$$stage/"
	cp "$(REPO_ROOT)/LICENSE" "$$stage/LICENSE"
	for tool in $(TOOLS); do cp -L "vendor/bin/$$tool" "$$stage/vendor/bin/$$tool"; done
	epoch="$$(git -C "$(REPO_ROOT)" show -s --format=%ct HEAD)"
	mkdir -p dist
	$(TAR) --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$$epoch" -C "$$stage" -cf - LICENSE NOTICE VERSION bin guide lib spec opencode vendor | gzip -n >"dist/$(ARCHIVE)"
	(cd dist && sha256sum "$(ARCHIVE)" >"$(ARCHIVE).sha256")
