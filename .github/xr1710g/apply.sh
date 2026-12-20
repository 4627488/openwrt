#!/usr/bin/env bash
set -euo pipefail
overlay=$(cd "$(dirname "$0")" && pwd)
revision() {
  git rev-parse --verify "HEAD:$1" 2>/dev/null || echo missing
}

if [[ $1 == packages ]]; then
  for name in luci-app-mlo luci-app-xr1710g-fan luci-app-acme-broker; do
    if [[ -d package/feeds/luci/$name || -d feeds/luci/applications/$name ]]; then
      echo "$name=upstream"
      continue
    fi
    if [[ $name == luci-app-xr1710g-fan &&
          $(revision target/linux/airoha/an7581/base-files/etc/init.d/airoha_fan) != 9f327398ef86d2612b5d22cd155ecddb1aeb289a ]]; then
      echo "::warning::Upstream fan service changed, keeping upstream cooling only"
      continue
    fi
    dst=package/xr1710g/$name
    mkdir -p "$dst"
    cp -R "$overlay/packages/$name/." "$dst/"
    if [[ $name == luci-app-xr1710g-fan ]]; then
      chmod 0755 "$dst/root/etc/init.d/xrfan"
    fi
    git add -f "$dst"
    if [[ $name == luci-app-acme-broker ]]; then
      chmod 0755 "$dst/root/etc/init.d/acmebroker"
      git add -f "$dst/root/etc/init.d/acmebroker"
      mkdir -p "$dst/root/usr/sbin"
      binary="$PWD/$dst/root/usr/sbin/acme-broker"
      (
        cd "$overlay/broker"
        go test -mod=readonly ./...
        CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -mod=readonly -buildvcs=false -trimpath -ldflags="-s -w" -o "$binary" .
      )
    fi
    echo "$name=local"
  done
  exit 0
fi

[[ $1 == drivers ]]
if [[ $2 == true ]]; then
  echo "DRIVER=upstream" >> "$GITHUB_ENV"
  echo "Upstream drivers and network defaults selected"
  exit 0
fi

if [[ $(revision package/kernel/mt76) == d8e65c6ddb26a0c3ff893989cfedc8e709b42306 &&
      $(revision package/kernel/mac80211) == 62557bfb7f5656a40a82d30a70ad1b79b22f5548 &&
      $(revision target/linux/airoha/dts/an7581.dtsi) == ac79517f7993c79cd617b8de6a83aa95d0d063fd &&
      $(revision target/linux/airoha/dts/an7581-gemtek-common.dtsi) == 8455642ffbebb423d4ff2611cd5fc6871b5aabe3 &&
      $(revision target/linux/airoha/dts/an7581-gemtek_xr1710g-ubi.dts) == 4457cf9a9a3bdcb3088a2d7efeaefe7b534748f9 &&
      $(revision target/linux/airoha/dts/an7581-npu-wlan.dtsi) == 19ee4254a9a5dc681e89bc787257cea3dad27e6f &&
      $(revision target/linux/airoha/dts/an7581-npu-mt7996.dtsi) == 24585be6c1dfda6547470c1c35038aa28aa8069f ]]; then
  git apply "$overlay/npu-memory.patch"
  echo "mt76=npu,dual-hif,dfs-cac"
  for patch in 999-xr1710g.patch 999-z1-xr1710g-hif.patch 999-z2-mt7996-dfs.patch; do
    install -Dm644 "$overlay/$patch" "package/kernel/mt76/patches/$patch"
  done
  install -Dm644 "$overlay/411-xr1710g.patch" package/kernel/mac80211/patches/subsys/411-xr1710g.patch
  sed -i 's/^PKG_RELEASE:=1$/PKG_RELEASE:=4/' package/kernel/mt76/Makefile
  sed -i 's/^PKG_RELEASE:=22$/PKG_RELEASE:=23/' package/kernel/mac80211/Makefile
  echo "DRIVER=mt76-npu" >> "$GITHUB_ENV"
else
  echo "::warning::Wireless stack or DTS changed, using upstream driver pending review"
  echo "DRIVER=upstream" >> "$GITHUB_ENV"
fi
if [[ $(revision package/network/config/wifi-scripts) == 645393042644b431595a367c666fc063418b7bf0 ]]; then
  git apply "$overlay/eht320.patch"
  echo "wifi-scripts=eht320"
else
  echo "::warning::Using upstream Wi-Fi defaults"
fi
if [[ $(revision package/network/config/firewall4/Makefile) == 0987281714b3f53743215436550decfffc5c2a2f ]]; then
  echo "firewall4=flow"
  install -Dm644 "$overlay/900-flow.patch" package/network/config/firewall4/patches/900-flow.patch
  sed -i 's/^PKG_RELEASE:=1$/PKG_RELEASE:=2/' package/network/config/firewall4/Makefile
else
  echo "::warning::Using upstream firewall defaults"
fi
if [[ $(revision target/linux/generic/kernel-6.18) == 3d5f0e5bc295790a904c083a6dd4a49f0ab9d40f &&
      $(revision target/linux/airoha/patches-6.18) == 75a6429b756e4c9caac492b8361d5c0809077995 &&
      $(revision target/linux/generic/pending-6.18) == 7dea10911f347cf948ed6fcb02dcf8dc4fc0325f &&
      $(revision target/linux/generic/backport-6.18) == 023e61c4e73e7c9a0927239f18da681686db5154 ]]; then
  echo "airoha=pcs-phy"
  install -Dm644 "$overlay/950-xr1710g-link.patch" target/linux/airoha/patches-6.18/950-xr1710g-link.patch
  git add -f target/linux/airoha/patches-6.18/950-xr1710g-link.patch
else
  echo "::warning::Kernel changed, using upstream PCS and PHY"
fi
git add -f package/kernel/mt76 package/kernel/mac80211 package/network/config/firewall4 package/network/config/wifi-scripts target/linux/airoha/dts
