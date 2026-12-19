#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
case "$1:$2" in
	list:) echo '{"status":{}}'; exit 0 ;;
	call:status) ;;
	*) exit 1 ;;
esac

. /usr/share/libubox/jshn.sh
json_init
for chip in /sys/class/hwmon/hwmon*; do
	[ "$(cat "$chip/name" 2>/dev/null)" = nct7802 ] || continue
	for key in fan1_input pwm1 pwm1_enable temp1_input temp2_input temp3_input temp4_input; do
		read -r value 2>/dev/null < "$chip/$key" || continue
		case "$value" in
			''|*[!0-9]*) continue ;;
		esac
		json_add_int "$key" "$value"
	done
	break
done
json_dump
