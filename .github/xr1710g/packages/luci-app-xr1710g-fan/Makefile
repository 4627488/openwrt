include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-xr1710g-fan
PKG_VERSION:=1.0.0
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-or-later

LUCI_TITLE:=XR1710G automatic fan control
LUCI_DEPENDS:=+luci-base +rpcd +jshn

define Package/luci-app-xr1710g-fan/conffiles
/etc/config/xrfan
endef

include $(TOPDIR)/feeds/luci/luci.mk
