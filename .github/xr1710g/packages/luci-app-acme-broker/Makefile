include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-acme-broker
PKG_VERSION:=1.0.0
PKG_RELEASE:=1
PKG_LICENSE:=Apache-2.0
LUCI_TITLE:=ACME DNS challenge broker
LUCI_DEPENDS:=+luci-base +ca-bundle +uhttpd +rpcd
LUCI_PKGARCH:=$(ARCH_PACKAGES)

define Package/luci-app-acme-broker/conffiles
/etc/config/acmebroker
/etc/acmebroker/
/etc/router-tls/
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
